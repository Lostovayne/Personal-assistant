import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildBillingRequiredMessage,
  handleTelegramWebhook,
  hasActivePlanSlug,
  parsePrivateSender,
  resolveAccountPortalBillingUrl,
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


test("linked Pro sender is forwarded to Trigger as before", async () => {
  const { calls, deps } = makeDeps();
  await deps.store.upsertLink("telegram", "1234", "user_abc");
  let checkedFor: string | undefined;
  deps.hasActiveProPlan = async (clerkUserId) => {
    checkedFor = clerkUserId;
    return true;
  };
  deps.sendTelegramMessage = async () => {
    throw new Error("must not send billing message to Pro users");
  };
  const result = await handleTelegramWebhook(privateUpdate(), deps);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, forwarded: true });
  assert.equal(checkedFor, "user_abc");
  assert.equal(calls.forwarded.length, 1);
  assert.equal(calls.links.length, 0);
});

test("linked sender without Pro gets the Account Portal billing link and is never forwarded", async () => {
  const { calls, deps } = makeDeps();
  await deps.store.upsertLink("telegram", "1234", "user_abc");
  const sent: Array<{ chatId: number; text: string }> = [];
  deps.hasActiveProPlan = async () => false;
  deps.accountPortalBillingUrl = "https://primary-example.clerk.accounts.dev/user";
  deps.sendTelegramMessage = async (chatId, text) => {
    sent.push({ chatId, text });
  };
  const result = await handleTelegramWebhook(privateUpdate(), deps);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, billingRequired: true });
  assert.equal(calls.forwarded.length, 0);
  assert.equal(calls.links.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.chatId, 1234);
  assert.match(sent[0]?.text ?? "", /https:\/\/primary-example\.clerk\.accounts\.dev\/user/);
});

test("billing check failure surfaces as 502 and forwards nothing", async () => {
  const { calls, deps } = makeDeps();
  await deps.store.upsertLink("telegram", "1234", "user_abc");
  deps.hasActiveProPlan = async () => {
    throw new Error("clerk billing api down");
  };
  const result = await handleTelegramWebhook(privateUpdate(), deps);
  assert.equal(result.status, 502);
  assert.equal(calls.forwarded.length, 0);
});

test("unlinked sender keeps the linking flow and never hits the billing check", async () => {
  const { calls, deps } = makeDeps();
  let checked = false;
  deps.hasActiveProPlan = async () => {
    checked = true;
    return false;
  };
  const result = await handleTelegramWebhook(privateUpdate(), deps);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, linking: true });
  assert.equal(checked, false);
  assert.deepEqual(calls.links, [{ telegramUserId: "1234", chatId: 1234 }]);
});

test("hasActivePlanSlug only counts an active item for the requested slug", () => {
  const payload = {
    subscription_items: [
      { plan: { slug: "free_user" }, status: "active" },
      { plan: { slug: "pro" }, status: "active" },
    ],
  };
  assert.equal(hasActivePlanSlug(payload, "pro"), true);
  assert.equal(hasActivePlanSlug(payload, "enterprise"), false);
  const pastDue = { items: [{ plan: { slug: "pro" }, status: "past_due" }] };
  assert.equal(hasActivePlanSlug(pastDue, "pro"), false);
  assert.equal(hasActivePlanSlug(null, "pro"), false);
  assert.equal(hasActivePlanSlug({}, "pro"), false);
});

test("resolveAccountPortalBillingUrl decodes the /user portal URL from a publishable key", () => {
  const host = "primary-example.clerk.accounts.dev";
  const key = "pk_test_" + Buffer.from(host + "$").toString("base64");
  assert.equal(resolveAccountPortalBillingUrl(key), "https://" + host + "/user");
  assert.throws(() => resolveAccountPortalBillingUrl(undefined));
  assert.throws(() => resolveAccountPortalBillingUrl("pk_test_not-base64-$"));
});

test("billing required message carries the portal link", () => {
  assert.match(buildBillingRequiredMessage("https://x.clerk.accounts.dev/user"), /\/user/);
});

test("existing routes still answer", async () => {
  const { deps } = makeDeps();
  const app = createApp(deps);
  assert.equal((await app.request("/")).status, 200);
  assert.equal((await app.request("/marco")).status, 200);
});
