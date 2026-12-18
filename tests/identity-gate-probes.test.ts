import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { secretMatches, forwardToTriggerWebhook, createDefaultGateDeps } from "../src/telegram-gate.ts";
import { createMemoryChannelStore } from "../src/identity.ts";

type Calls = { forwarded: Array<{update: any; clerkUserId: string}>; links: Array<{telegramUserId: string; chatId: number}> };
function mk(seed?: Array<{platform:string;externalUserId:string;clerkUserId:string}>, secret: string | undefined = "s3cret") {
  const calls: Calls = { forwarded: [], links: [] };
  const store = createMemoryChannelStore(seed);
  const app = createApp({
    store,
    forwardToTrigger: async (u, c) => { calls.forwarded.push({update: u, clerkUserId: c}); },
    triggerLink: async (a) => { calls.links.push(a); },
    telegramWebhookSecret: () => secret,
  });
  return { app, calls, store };
}
const priv = (fromId: number|string = 1234, chatId: number|string = 1234): any => ({
  update_id: 77,
  message: { message_id: 5, date: 0, text: "hola", from: { id: fromId, is_bot: false, first_name: "X" }, chat: { id: chatId, type: "private" } },
});
const post = (app: any, body: unknown, token: string | null = "s3cret", raw?: string) => app.request("/telegram/webhook", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token === null ? {} : { "x-telegram-bot-api-secret-token": token }) },
  body: raw ?? JSON.stringify(body),
});

test("P1 no secret header -> 401, nothing forwarded/linked", async () => {
  const { app, calls } = mk([{ platform: "telegram", externalUserId: "1234", clerkUserId: "user_abc" }]);
  const res = await post(app, priv(), null);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { ok: false, error: "unauthorized" });
  assert.equal(calls.forwarded.length + calls.links.length, 0);
});

test("P2 wrong secret -> 401", async () => {
  const { app, calls } = mk([{ platform: "telegram", externalUserId: "1234", clerkUserId: "user_abc" }]);
  for (const bad of ["s3cre", "s3cretX", "S3CRET", "x", "s3cret s3cret"]) {
    const res = await post(app, priv(), bad);
    assert.equal(res.status, 401);
  }
  assert.equal(calls.forwarded.length + calls.links.length, 0);
});

test("P3 no configured secret fails closed -> 401 even with matching header", async () => {
  const { app, calls } = mk([], undefined);
  const res = await post(app, priv(), "undefined");
  assert.equal(res.status, 401);
  assert.equal(calls.forwarded.length + calls.links.length, 0);
});

test("P4 linked private sender -> 200 forwarded:true, exact forward payload, no link task", async () => {
  const { app, calls } = mk([{ platform: "telegram", externalUserId: "1234", clerkUserId: "user_abc" }]);
  const res = await post(app, priv());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, forwarded: true });
  assert.equal(calls.links.length, 0);
  assert.equal(calls.forwarded.length, 1);
  const u = calls.forwarded[0]!.update;
  assert.equal(u.clerk_user_id, "user_abc");
  assert.equal(calls.forwarded[0]!.clerkUserId, "user_abc");
  assert.equal(u.update_id, 77);
  assert.equal(u.message.text, "hola");
  assert.equal(u.message.from.id, 1234);
});

test("P5 attacker-supplied clerk_user_id in linked update is overwritten by DB value", async () => {
  const { app, calls } = mk([{ platform: "telegram", externalUserId: "1234", clerkUserId: "user_real" }]);
  const body = { ...priv(), clerk_user_id: "user_attacker" };
  const res = await post(app, body);
  assert.equal(res.status, 200);
  assert.equal(calls.forwarded[0]!.update.clerk_user_id, "user_real");
  assert.equal(calls.forwarded[0]!.clerkUserId, "user_real");
});

test("P6 unlinked private sender -> 200 linking, never forwarded, forged clerk_user_id ignored", async () => {
  const { app, calls } = mk([]);
  const res = await post(app, { ...priv(555, 555), clerk_user_id: "user_forged" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, linking: true });
  assert.equal(calls.forwarded.length, 0);
  assert.deepEqual(calls.links, [{ telegramUserId: "555", chatId: 555 }]);
});

test("P7 linked sender in group/supergroup/channel -> ignored, no forward, no link", async () => {
  for (const type of ["group", "supergroup", "channel"]) {
    const { app, calls } = mk([{ platform: "telegram", externalUserId: "1234", clerkUserId: "user_abc" }]);
    const u = priv(); u.message.chat.type = type;
    const res = await post(app, u);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, ignored: true });
    assert.equal(calls.forwarded.length, 0);
    assert.equal(calls.links.length, 0);
  }
});

test("P8 non-message / senderless / malformed chat updates are ignored", async () => {
  const { app, calls } = mk([{ platform: "telegram", externalUserId: "1234", clerkUserId: "user_abc" }]);
  const noFrom = priv(); delete noFrom.message.from;
  const noChat = priv(); delete noChat.message.chat;
  const badChatId = priv(); badChatId.message.chat.id = "abc";
  const bodies = [noFrom, noChat, badChatId, { update_id: 1, edited_message: priv().message }, { update_id: 2 }, { update_id: 3, callback_query: { from: { id: 1234 } } }];
  for (const body of bodies) {
    const res = await post(app, body);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, ignored: true });
  }
  assert.equal(calls.forwarded.length + calls.links.length, 0);
});

test("P9 string ids from Telegram JSON are normalized", async () => {
  const { app, calls } = mk([{ platform: "telegram", externalUserId: "1234", clerkUserId: "user_abc" }]);
  const res = await post(app, priv("1234", "1234"));
  assert.equal(res.status, 200);
  assert.equal(calls.forwarded[0]!.update.clerk_user_id, "user_abc");
});

test("P10 invalid JSON with valid secret -> 400, no side effects", async () => {
  const { app, calls } = mk([]);
  const res = await post(app, null, "s3cret", "{not json");
  assert.equal(res.status, 400);
  assert.equal(calls.forwarded.length + calls.links.length, 0);
});

test("P11 forward error -> 502 forward_failed; link error -> 502 link_failed", async () => {
  const app1 = createApp({ store: createMemoryChannelStore([{platform:"telegram",externalUserId:"1234",clerkUserId:"user_abc"}]), forwardToTrigger: async () => { throw new Error("x"); }, triggerLink: async () => {}, telegramWebhookSecret: () => "s3cret" });
  const r1 = await post(app1, priv());
  assert.equal(r1.status, 502); assert.deepEqual(await r1.json(), { ok: false, error: "forward_failed" });
  const app2 = createApp({ store: createMemoryChannelStore(), forwardToTrigger: async () => {}, triggerLink: async () => { throw new Error("y"); }, telegramWebhookSecret: () => "s3cret" });
  const r2 = await post(app2, priv());
  assert.equal(r2.status, 502); assert.deepEqual(await r2.json(), { ok: false, error: "link_failed" });
});

test("P12 baseline routes unchanged", async () => {
  const { app } = mk();
  const root = await app.request("/");
  assert.equal(root.status, 200); assert.equal(await root.text(), "Hello Hono!");
  const marco = await app.request("/marco");
  assert.equal(marco.status, 200); assert.equal(await marco.text(), "polo");
  assert.equal((await app.request("/nope")).status, 404);
});

test("P13 secretMatches semantics", () => {
  assert.equal(secretMatches("abc", "abc"), true);
  assert.equal(secretMatches("abc", "abd"), false);
  assert.equal(secretMatches("abcd", "abc"), false);
  assert.equal(secretMatches("", ""), false);
  assert.equal(secretMatches(undefined, "abc"), false);
  assert.equal(secretMatches("abc", undefined), false);
});

test("P14 forwardToTriggerWebhook posts to Trigger URL with secret header and clerk_user_id body", async () => {
  const prevUrl = process.env.TRIGGER_TELEGRAM_WEBHOOK_URL;
  const prevSec = process.env.TRIGGER_TELEGRAM_WEBHOOK_SECRET;
  process.env.TRIGGER_TELEGRAM_WEBHOOK_URL = "https://trigger.example/webhooks/telegram";
  process.env.TRIGGER_TELEGRAM_WEBHOOK_SECRET = "trigger_s3cret";
  try {
    const seen: any[] = [];
    const okFetch = (async (url: any, init: any) => { seen.push({ url: String(url), init }); return { ok: true, status: 200 } as Response; }) as unknown as typeof fetch;
    await forwardToTriggerWebhook({ update_id: 9, clerk_user_id: "user_abc" }, okFetch);
    assert.equal(seen[0].url, "https://trigger.example/webhooks/telegram");
    assert.equal(seen[0].init.method, "POST");
    assert.equal(seen[0].init.headers["x-telegram-bot-api-secret-token"], "trigger_s3cret");
    assert.deepEqual(JSON.parse(seen[0].init.body), { update_id: 9, clerk_user_id: "user_abc" });
    const badFetch = (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    await assert.rejects(() => forwardToTriggerWebhook({ update_id: 9 }, badFetch), /500/);
    delete process.env.TRIGGER_TELEGRAM_WEBHOOK_SECRET;
    await assert.rejects(() => forwardToTriggerWebhook({ update_id: 9 }, okFetch), /not set/);
  } finally {
    if (prevUrl === undefined) delete process.env.TRIGGER_TELEGRAM_WEBHOOK_URL; else process.env.TRIGGER_TELEGRAM_WEBHOOK_URL = prevUrl;
    if (prevSec === undefined) delete process.env.TRIGGER_TELEGRAM_WEBHOOK_SECRET; else process.env.TRIGGER_TELEGRAM_WEBHOOK_SECRET = prevSec;
  }
});

test("P15 createDefaultGateDeps returns callable deps without opening a DB connection", async () => {
  const deps = createDefaultGateDeps();
  assert.equal(typeof deps.store.findClerkUserId, "function");
  assert.equal(typeof deps.store.upsertLink, "function");
  assert.equal(typeof deps.forwardToTrigger, "function");
  assert.equal(typeof deps.triggerLink, "function");
});


