import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConnectMessage, frontendApiUrlFromPublishableKey, pollDeviceToken, requestDeviceAuthorization, resolveClerkUserIdFromTokens, verifyAccessToken } from "../src/trigger/clerk-link.ts";
import { createSandboxTools, sandboxOwnerPrefix, scopedSandboxName } from "../src/trigger/daytona-tools.ts";
import { parseTelegramInbound, scopedSandboxTools, telegramChannel } from "../src/trigger/telegram.ts";
import { sandboxTools } from "../src/trigger/daytona-tools.ts";

function seq(responses: Array<{ status?: number; json?: unknown; throws?: boolean }>) {
  const calls: Array<{ url: string; init: any }> = [];
  let i = 0;
  const fetchFn = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    const next = responses[Math.min(i, responses.length - 1)]!;
    i += 1;
    if (next.throws) throw new Error("network down");
    return { ok: (next.status ?? 200) < 300, status: next.status ?? 200, json: async () => next.json } as Response;
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

test("L1 device authorization: endpoint, form body, error status throws", async () => {
  const { calls, fetchFn } = seq([{ json: { device_code: "d", user_code: "U-C", verification_uri: "https://fapi.dev/device", expires_in: 600, interval: 5 } }]);
  const out = await requestDeviceAuthorization({ frontendApiUrl: "https://fapi.dev", clientId: "oa_1", scope: "openid profile email", fetchFn });
  assert.equal(calls[0]!.url, "https://fapi.dev/oauth/device_authorization");
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(calls[0]!.init.headers["Content-Type"], "application/x-www-form-urlencoded");
  const form = new URLSearchParams(String(calls[0]!.init.body));
  assert.equal(form.get("client_id"), "oa_1");
  assert.equal(form.get("scope"), "openid profile email");
  assert.equal(out.user_code, "U-C");
  const { fetchFn: bad } = seq([{ status: 400, json: { error: "invalid_client" } }]);
  await assert.rejects(() => requestDeviceAuthorization({ frontendApiUrl: "https://fapi.dev", clientId: "oa_1", scope: "openid", fetchFn: bad }), /400/);
});

test("L2 poll: pending -> authorized returns tokens", async () => {
  const { calls, fetchFn } = seq([{ status: 400, json: { error: "authorization_pending" } }, { json: { access_token: "at", id_token: "it" } }]);
  const waits: number[] = [];
  const out = await pollDeviceToken({ frontendApiUrl: "https://fapi.dev", clientId: "oa_1", deviceCode: "d1", expiresInSeconds: 600, intervalSeconds: 5, fetchFn, wait: async (s) => { waits.push(s); } });
  assert.deepEqual(out, { outcome: "authorized", accessToken: "at", idToken: "it" });
  assert.deepEqual(waits, [5]);
  assert.equal(calls[0]!.url, "https://fapi.dev/oauth/token");
  const form = new URLSearchParams(String(calls[0]!.init.body));
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(form.get("device_code"), "d1");
  assert.equal(form.get("client_id"), "oa_1");
});

test("L3 poll: denied / expired / timeout outcomes", async () => {
  const { fetchFn: denied } = seq([{ status: 400, json: { error: "access_denied" } }]);
  assert.equal((await pollDeviceToken({ frontendApiUrl: "https://f", clientId: "c", deviceCode: "d", expiresInSeconds: 600, intervalSeconds: 5, fetchFn: denied, wait: async () => {} })).outcome, "denied");
  const { fetchFn: expired } = seq([{ status: 400, json: { error: "expired_token" } }]);
  assert.equal((await pollDeviceToken({ frontendApiUrl: "https://f", clientId: "c", deviceCode: "d", expiresInSeconds: 600, intervalSeconds: 5, fetchFn: expired, wait: async () => {} })).outcome, "expired");
  const { fetchFn: pending } = seq([{ status: 400, json: { error: "authorization_pending" } }]);
  const waits: number[] = [];
  const t = await pollDeviceToken({ frontendApiUrl: "https://f", clientId: "c", deviceCode: "d", expiresInSeconds: 600, intervalSeconds: 5, fetchFn: pending, wait: async (s) => { waits.push(s); } });
  assert.equal(t.outcome, "timeout");
  assert.equal(waits.length, 120);
  assert.equal(waits.reduce((a, b) => a + b, 0), 600);
});

test("L4 poll: network error keeps polling until authorization; non-retryable error throws", async () => {
  const { fetchFn } = seq([{ throws: true }, { json: { access_token: "at" } }]);
  const waits: number[] = [];
  const out = await pollDeviceToken({ frontendApiUrl: "https://f", clientId: "c", deviceCode: "d", expiresInSeconds: 600, intervalSeconds: 5, fetchFn, wait: async (s) => { waits.push(s); } });
  assert.equal(out.outcome, "authorized");
  assert.deepEqual(waits, [5]);
  const { fetchFn: bad } = seq([{ status: 400, json: { error: "invalid_client" } }]);
  await assert.rejects(() => pollDeviceToken({ frontendApiUrl: "https://f", clientId: "c", deviceCode: "d", expiresInSeconds: 600, intervalSeconds: 5, fetchFn: bad, wait: async () => {} }), /invalid_client/);
});

test("L5 connect message contains title, link and short code", () => {
  const msg = buildConnectMessage({ user_code: "ABCD-EFGH", verification_uri: "https://x/device", verification_uri_complete: "https://x/device?user_code=ABCD-EFGH" });
  assert.match(msg, /^Connect your account/);
  assert.ok(msg.includes("https://x/device?user_code=ABCD-EFGH"));
  assert.ok(msg.includes("ABCD-EFGH"));
});

test("L6 publishable key decoding for test and live keys; empty rejected", () => {
  const enc = (host: string) => Buffer.from(host + "$").toString("base64");
  assert.equal(frontendApiUrlFromPublishableKey("pk_test_" + enc("a.clerk.accounts.dev")), "https://a.clerk.accounts.dev");
  assert.equal(frontendApiUrlFromPublishableKey("pk_live_" + enc("clerk.example.com")), "https://clerk.example.com");
  assert.throws(() => frontendApiUrlFromPublishableKey("pk_test_" + Buffer.from("$").toString("base64")));
});

test("L7 verifyAccessToken passes bearer key and extracts sub; non-ok throws", async () => {
  const { calls, fetchFn } = seq([{ json: { sub: "user_abc" } }]);
  assert.equal(await verifyAccessToken({ secretKey: "sk_x", accessToken: "at_1", fetchFn }), "user_abc");
  assert.equal(calls[0]!.url, "https://api.clerk.com/oauth_applications/access_tokens/verify");
  assert.equal(calls[0]!.init.headers.Authorization, "Bearer sk_x");
  assert.deepEqual(JSON.parse(calls[0]!.init.body), { access_token: "at_1" });
  const { fetchFn: bad } = seq([{ status: 401, json: {} }]);
  await assert.rejects(() => verifyAccessToken({ secretKey: "sk_x", accessToken: "at", fetchFn: bad }), /401/);
});

test("L8 resolveClerkUserIdFromTokens falls back to unverified jwt sub when verify throws or returns null", async () => {
  const seg = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const idToken = seg({ alg: "RS256" }) + "." + seg({ sub: "user_from_id" }) + ".sig";
  const fromFallback = await resolveClerkUserIdFromTokens({ accessToken: "not-a-jwt", idToken, verify: async () => { throw new Error("no secret"); } });
  assert.equal(fromFallback, "user_from_id");
  await assert.rejects(() => resolveClerkUserIdFromTokens({ accessToken: "garbage", verify: async () => null }), /could not resolve/);
});

test("L9 session key is the Clerk user, bind and surface carry it", () => {
  assert.equal((telegramChannel as any).key, "{body.clerk_user_id}");
  const ev: any = { update_id: 1, clerk_user_id: "user_abc", message: { message_id: 1, date: 0, text: "hi", from: { id: 42, is_bot: false, first_name: "A" }, chat: { id: 42, type: "private" } } };
  assert.deepEqual((telegramChannel as any).bind(ev), { chatId: 42, clerkUserId: "user_abc" });
  assert.deepEqual((telegramChannel as any).surface({ handle: { chatId: 42, clerkUserId: "user_abc" } }), { chatId: 42, clerkUserId: "user_abc" });
  assert.notEqual(scopedSandboxTools("user_a"), scopedSandboxTools("user_b"));
  assert.equal(scopedSandboxTools(undefined), sandboxTools);
  assert.equal(scopedSandboxTools(""), sandboxTools);
});

test("L10 parseTelegramInbound private-only, empty for stickers, file-only still runs", () => {
  const base = (extra: any, type = "private") => ({ update_id: 1, message: { message_id: 1, date: 0, from: { id: 1, is_bot: false, first_name: "A" }, chat: { id: 1, type }, ...extra } }) as any;
  assert.equal(parseTelegramInbound(base({ text: "hi" }, "group")), "");
  assert.equal(parseTelegramInbound(base({ text: "" })), "");
  assert.equal(parseTelegramInbound(base({ sticker: { file_id: "s" } })), "");
  const photo = parseTelegramInbound(base({ photo: [{ file_id: "small" }, { file_id: "big" }] }));
  assert.notEqual(photo, "");
  assert.equal((photo as any).externalUserId, "1");
});

test("L11 owner scope naming: prefix, sanitize, and cross-owner spoof impossible", () => {
  assert.equal(sandboxOwnerPrefix("user_abc"), "pa-user_abc-");
  assert.equal(scopedSandboxName("user_abc"), "pa-user_abc-workspace");
  assert.equal(scopedSandboxName("user_abc", "pa-user_xyz-workspace"), "pa-user_abc-pa-user_xyz-workspace");
  assert.equal(scopedSandboxName("user_abc", "  "), "pa-user_abc-workspace");
  assert.equal(scopedSandboxName("user_abc", "a/b..c"), "pa-user_abc-a-b-c");
});

class FakeSandbox {
  executed: string[] = [];
  uploaded: string[] = [];
  deleted = false;
  state = "started";
  constructor(public id: string, public name: string) {}
  fs = {
    listFiles: async () => [{ name: "f", path: "f", size: 1, isDir: false }],
    downloadFile: async () => Buffer.from("hello"),
    uploadFile: async (_: Buffer, p: string) => { this.uploaded.push(p); },
  };
  process = {
    executeCommand: async (c: string) => { this.executed.push(c); return { exitCode: 0, result: "ok" }; },
    codeRun: async (c: string) => { this.executed.push(c); return { exitCode: 0, result: "ok" }; },
  };
  computerUse: any = {
    start: async () => ({}), stop: async () => ({}), getStatus: async () => ({}),
    mouse: { click: async () => ({}), move: async () => ({}), drag: async () => ({}), scroll: async () => ({}) },
    keyboard: { type: async () => {}, press: async () => {}, hotkey: async () => {} },
    screenshot: { takeFullScreen: async () => ({ screenshot: "aGk=", sizeBytes: 2 }) },
  };
}
function clientFor(sandboxes: FakeSandbox[]) {
  const created: any[] = [];
  return {
    created,
    client: {
      v0: {
        create: async (p: any) => { created.push(p); const s = new FakeSandbox("new-" + created.length, p.name ?? ""); sandboxes.push(s); return s; },
        get: async (id: string) => { const s = sandboxes.find((x) => x.id === id); if (!s) throw new Error("404"); return s; },
        list: async function* () { for (const s of sandboxes) yield s; },
        delete: async (s: FakeSandbox) => { s.deleted = true; },
        start: async () => {}, stop: async () => {},
      },
    },
  };
}
const run = (tool: any, input: any) => tool.execute(input, { toolCallId: "t", messages: [] });

test("L12 owner-scoped tools refuse every operation on another owner's sandbox", async () => {
  const mine = new FakeSandbox("sb-mine", "pa-user_a-workspace");
  const theirs = new FakeSandbox("sb-theirs", "pa-user_b-workspace");
  const legacy = new FakeSandbox("sb-legacy", "work");
  const { client } = clientFor([mine, theirs, legacy]);
  const t = createSandboxTools(client as any, { ownerScope: "user_a" });
  for (const [tool, input] of [
    [t.sandboxExec, { sandboxId: "sb-theirs", command: "id" }],
    [t.sandboxCodeRun, { sandboxId: "sb-theirs", code: "1" }],
    [t.sandboxListFiles, { sandboxId: "sb-theirs", path: "." }],
    [t.sandboxReadText, { sandboxId: "sb-theirs", path: "f" }],
    [t.sandboxWriteText, { sandboxId: "sb-theirs", path: "f", content: "x" }],
    [t.sandboxExportFile, { sandboxId: "sb-theirs", path: "f" }],
    [t.sandboxDelete, { sandboxId: "sb-theirs" }],
    [t.computerScreenshot, { sandboxId: "sb-theirs" }],
    [t.sandboxExec, { sandboxId: "sb-legacy", command: "id" }],
  ] as Array<[any, any]>) {
    const out: any = await run(tool, input);
    assert.equal(out.error, "Workspace not found.");
  }
  assert.deepEqual(mine.executed, []);
  assert.deepEqual(theirs.executed, []);
  assert.equal(theirs.deleted, false);
  const ok: any = await run(t.sandboxExec, { sandboxId: "sb-mine", command: "ls" });
  assert.equal(ok.exitCode, 0);
  assert.deepEqual(mine.executed, ["ls"]);
  const list: any = await run(t.sandboxList, {});
  assert.deepEqual(list.sandboxes.map((s: any) => s.sandboxId), ["sb-mine"]);
  const create: any = await run(t.sandboxCreate, { name: "doc" });
  assert.equal(create.name, "pa-user_a-doc");
});

test("L13 unscoped tools keep baseline behavior (shared, no prefix, all listed)", async () => {
  const mine = new FakeSandbox("sb-mine", "work");
  const theirs = new FakeSandbox("sb-theirs", "pa-user_b-workspace");
  const { client, created } = clientFor([mine, theirs]);
  const t = createSandboxTools(client as any);
  const list: any = await run(t.sandboxList, {});
  assert.equal(list.sandboxes.length, 2);
  await run(t.sandboxCreate, {});
  assert.equal("name" in created[0]!, false);
  const ok: any = await run(t.sandboxExec, { sandboxId: "sb-theirs", command: "ls" });
  assert.equal(ok.exitCode, 0);
});

