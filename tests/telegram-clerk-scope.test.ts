import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clerkUserIdFromSurface,
  parseTelegramInbound,
  scopedSandboxTools,
  telegramChannel,
  type TelegramUpdate,
} from "../src/trigger/telegram.ts";
import { sandboxTools } from "../src/trigger/daytona-tools.ts";

function updateWith(overrides: {
  chatType?: string;
  clerkUserId?: string;
}) {
  const update: TelegramUpdate = {
    update_id: 1,
    message: {
      message_id: 10,
      date: 0,
      text: "hola",
      from: { id: 5, is_bot: false, first_name: "Deus" },
      chat: { id: 99, type: overrides.chatType ?? "private" },
    },
  };
  if (overrides.clerkUserId) update.clerk_user_id = overrides.clerkUserId;
  return update;
}

test("group chat messages run no turn even when they carry text", () => {
  assert.equal(parseTelegramInbound(updateWith({ chatType: "group" })), "");
  assert.equal(parseTelegramInbound(updateWith({ chatType: "supergroup" })), "");
  assert.equal(parseTelegramInbound(updateWith({ chatType: "channel" })), "");
});

test("private chat message still runs a turn", () => {
  const out = parseTelegramInbound(updateWith({ clerkUserId: "user_abc" }));
  assert.notEqual(out, "");
});

test("the durable session is keyed by the attached Clerk user id", () => {
  assert.match((telegramChannel as { key: string }).key, /clerk_user_id/);
});

test("bind carries the Clerk user id with the chat handle", () => {
  const bind = (telegramChannel as unknown as {
    bind: (event: TelegramUpdate) => { chatId: number; clerkUserId?: string } | null;
  }).bind;
  assert.deepEqual(bind(updateWith({ clerkUserId: "user_abc" })), {
    chatId: 99,
    clerkUserId: "user_abc",
  });
});

test("surface exposes the Clerk user id to run()", () => {
  const surface = (telegramChannel as unknown as {
    surface: (ctx: unknown) => Record<string, unknown>;
  }).surface;
  assert.deepEqual(
    surface({ handle: { chatId: 99, clerkUserId: "user_abc" } }),
    { chatId: 99, clerkUserId: "user_abc" },
  );
});

test("clerkUserIdFromSurface only accepts a non-empty string clerkUserId", () => {
  assert.equal(clerkUserIdFromSurface(undefined), undefined);
  assert.equal(clerkUserIdFromSurface({}), undefined);
  assert.equal(clerkUserIdFromSurface({ clerkUserId: "user_abc" }), "user_abc");
  assert.equal(clerkUserIdFromSurface({ clerkUserId: 123 }), undefined);
  assert.equal(clerkUserIdFromSurface({ clerkUserId: "" }), undefined);
});

test("scopedSandboxTools falls back to the static tools without a Clerk user", () => {
  assert.equal(scopedSandboxTools(undefined), sandboxTools);
});

test("scopedSandboxTools builds owner-scoped tools for a Clerk user", () => {
  const scoped = scopedSandboxTools("user_abc");
  assert.notEqual(scoped, sandboxTools);
  assert.equal(typeof scoped.sandboxCreate.execute, "function");
});
