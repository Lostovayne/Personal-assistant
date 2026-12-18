import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleTelegramWebhook,
  parsePrivateSender,
  type TelegramGateDeps,
} from "../src/telegram-gate.ts";
import { createMemoryChannelStore } from "../src/identity.ts";
import { createApp } from "../src/app.ts";

function privateUpdate(fromId = 1234, chatId = 1234) {
  return {
    update_id: 77,
    message: {
      message_id: 5,
      date: 0,
      text: "hola",
      from: { id: fromId, is_bot: false, first_name: "Deus" },
      chat: { id: chatId, type: "private" },
    },
  };
}

function makeDeps() {
  const calls = { forwarded: [] as Array<{ update: unknown; clerkUserId: string }>, links: [] as Array<{ telegramUserId: string; chatId: number }> };
  const deps: TelegramGateDeps = {
    store: createMemoryChannelStore(),
    forwardToTrigger: async (update, clerkUserId) => {
      calls.forwarded.push({ update, clerkUserId });
    },
    triggerLink: async (args) => {
      calls.links.push(args);
    },
  };
  return { calls, deps };
}

test("parsePrivateSender accepts a private chat sender", () => {
  assert.deepEqual(parsePrivateSender(privateUpdate()), { telegramUserId: "1234", chatId: 1234 });
});

test("parsePrivateSender rejects group chats", () => {
  const u = privateUpdate();
  u.message.chat.type = "group";
  assert.equal(parsePrivateSender(u), null);
});

test("parsePrivateSender rejects updates with no sender", () => {
  const u = privateUpdate();
  delete (u.message as { from?: unknown }).from;
  assert.equal(parsePrivateSender(u), null);
});

test("linked sender is forwarded to Trigger with the Clerk user id attached", async () => {
  const { calls, deps } = makeDeps();
  await deps.store.upsertLink("telegram", "1234", "user_abc");
  const result = await handleTelegramWebhook(privateUpdate(), deps);
  assert.equal(result.status, 200);
  assert.equal(calls.links.length, 0);
  assert.equal(calls.forwarded.length, 1);
  assert.equal(calls.forwarded[0]?.clerkUserId, "user_abc");
  assert.equal((calls.forwarded[0]?.update as { clerk_user_id?: string }).clerk_user_id, "user_abc");
  assert.equal((calls.forwarded[0]?.update as { update_id?: number }).update_id, 77);
});

test("stranger sender starts Clerk linking and is not forwarded to the agent", async () => {
  const { calls, deps } = makeDeps();
  const result = await handleTelegramWebhook(privateUpdate(), deps);
  assert.equal(result.status, 200);
  assert.equal(calls.forwarded.length, 0);
  assert.deepEqual(calls.links, [{ telegramUserId: "1234", chatId: 1234 }]);
});

test("group chat is ignored entirely: no lookup side effects, no agent, no linking", async () => {
  const { calls, deps } = makeDeps();
  await deps.store.upsertLink("telegram", "1234", "user_abc");
  const u = privateUpdate();
  u.message.chat.type = "supergroup";
  const result = await handleTelegramWebhook(u, deps);
  assert.equal(result.status, 200);
  assert.equal(calls.forwarded.length, 0);
  assert.equal(calls.links.length, 0);
});

test("forward failure surfaces as 502 so Telegram retries", async () => {
  const { deps } = makeDeps();
  await deps.store.upsertLink("telegram", "1234", "user_abc");
  deps.forwardToTrigger = async () => {
    throw new Error("trigger webhook down");
  };
  const result = await handleTelegramWebhook(privateUpdate(), deps);
  assert.equal(result.status, 502);
});

test("link trigger failure surfaces as 502 so Telegram retries", async () => {
  const { deps } = makeDeps();
  deps.triggerLink = async () => {
    throw new Error("trigger api down");
  };
  const result = await handleTelegramWebhook(privateUpdate(), deps);
  assert.equal(result.status, 502);
});

test("Hono route rejects a wrong Telegram secret with 401", async () => {
  const { deps } = makeDeps();
  const app = createApp({ ...deps, telegramWebhookSecret: () => "s3cret" });
  const res = await app.request("/telegram/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-telegram-bot-api-secret-token": "wrong" },
    body: JSON.stringify(privateUpdate()),
  });
  assert.equal(res.status, 401);
});

test("Hono route forwards a linked sender when the secret matches", async () => {
  const { calls, deps } = makeDeps();
  await deps.store.upsertLink("telegram", "1234", "user_abc");
  const app = createApp({ ...deps, telegramWebhookSecret: () => "s3cret" });
  const res = await app.request("/telegram/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-telegram-bot-api-secret-token": "s3cret" },
    body: JSON.stringify(privateUpdate()),
  });
  assert.equal(res.status, 200);
  assert.equal(calls.forwarded.length, 1);
});

test("existing routes still answer", async () => {
  const { deps } = makeDeps();
  const app = createApp(deps);
  assert.equal((await app.request("/")).status, 200);
  assert.equal((await app.request("/marco")).status, 200);
});
