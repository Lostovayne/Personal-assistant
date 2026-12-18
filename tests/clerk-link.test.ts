import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildConnectMessage,
  frontendApiUrlFromPublishableKey,
  pollDeviceToken,
  requestDeviceAuthorization,
  resolveClerkUserIdFromTokens,
  verifyAccessToken,
} from "../src/trigger/clerk-link.ts";

type FetchCall = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: unknown } };

function fakeFetch(responses: Array<{ status?: number; json: unknown }>) {
  const calls: FetchCall[] = [];
  let i = 0;
  const fetchFn = async (url: unknown, init?: FetchCall["init"]) => {
    calls.push({ url: String(url), init });
    const next = responses[Math.min(i, responses.length - 1)];
    i += 1;
    return {
      ok: (next?.status ?? 200) < 300,
      status: next?.status ?? 200,
      json: async () => next?.json,
    } as Response;
  };
  return { calls, fetchFn: fetchFn as typeof fetch };
}

test("frontendApiUrlFromPublishableKey decodes the FAPI host from the key", () => {
  assert.equal(
    frontendApiUrlFromPublishableKey("pk_test_ZXhhbXBsZS5hY2NvdW50cy5kZXYk"),
    "https://example.accounts.dev",
  );
});

test("requestDeviceAuthorization posts client_id and scope to the device endpoint", async () => {
  const { calls, fetchFn } = fakeFetch([
    {
      json: {
        device_code: "dc_1",
        user_code: "BCDF-GHJK",
        verification_uri: "https://example.accounts.dev/device",
        verification_uri_complete: "https://example.accounts.dev/device?user_code=BCDF-GHJK",
        expires_in: 600,
        interval: 5,
      },
    },
  ]);
  const out = await requestDeviceAuthorization({
    frontendApiUrl: "https://example.accounts.dev",
    clientId: "client_123",
    scope: "openid profile email",
    fetchFn,
  });
  assert.equal(out.user_code, "BCDF-GHJK");
  assert.equal(calls[0]?.url, "https://example.accounts.dev/oauth/device_authorization");
  assert.equal(calls[0]?.init?.method, "POST");
  const body = new URLSearchParams(String(calls[0]?.init?.body));
  assert.equal(body.get("client_id"), "client_123");
  assert.equal(body.get("scope"), "openid profile email");
});

test("buildConnectMessage contains the verification link and the short code", () => {
  const msg = buildConnectMessage({
    user_code: "BCDF-GHJK",
    verification_uri: "https://example.accounts.dev/device",
    verification_uri_complete: "https://example.accounts.dev/device?user_code=BCDF-GHJK",
    expires_in: 600,
  });
  assert.match(msg, /Connect your account/);
  assert.match(msg, /BCDF-GHJK/);
  assert.match(msg, /https:\/\/example\.accounts\.dev\/device\?user_code=BCDF-GHJK/);
});

test("pollDeviceToken waits through authorization_pending then returns the tokens", async () => {
  const { fetchFn } = fakeFetch([
    { status: 400, json: { error: "authorization_pending" } },
    { status: 400, json: { error: "authorization_pending" } },
    { json: { access_token: "at_123", id_token: "it_456" } },
  ]);
  const waits: number[] = [];
  const out = await pollDeviceToken({
    frontendApiUrl: "https://example.accounts.dev",
    clientId: "client_123",
    deviceCode: "dc_1",
    expiresInSeconds: 600,
    intervalSeconds: 5,
    fetchFn,
    wait: async (seconds) => {
      waits.push(seconds);
    },
  });
  assert.deepEqual(out, { outcome: "authorized", accessToken: "at_123", idToken: "it_456" });
  assert.deepEqual(waits, [5, 5]);
});

test("pollDeviceToken increases the interval on slow_down", async () => {
  const { fetchFn } = fakeFetch([
    { status: 400, json: { error: "slow_down" } },
    { json: { access_token: "at_123" } },
  ]);
  const waits: number[] = [];
  const out = await pollDeviceToken({
    frontendApiUrl: "https://example.accounts.dev",
    clientId: "client_123",
    deviceCode: "dc_1",
    expiresInSeconds: 600,
    intervalSeconds: 5,
    fetchFn,
    wait: async (seconds) => {
      waits.push(seconds);
    },
  });
  assert.equal(out.outcome, "authorized");
  assert.deepEqual(waits, [10]);
});

test("pollDeviceToken stops on access_denied and expired_token", async () => {
  for (const [error, outcome] of [
    ["access_denied", "denied"],
    ["expired_token", "expired"],
  ] as const) {
    const { fetchFn } = fakeFetch([{ status: 400, json: { error } }]);
    const out = await pollDeviceToken({
      frontendApiUrl: "https://example.accounts.dev",
      clientId: "client_123",
      deviceCode: "dc_1",
      expiresInSeconds: 600,
      intervalSeconds: 5,
      fetchFn,
      wait: async () => {},
    });
    assert.equal(out.outcome, outcome);
  }
});

test("pollDeviceToken times out when the device code lifetime passes with only pending replies", async () => {
  const { fetchFn } = fakeFetch([{ status: 400, json: { error: "authorization_pending" } }]);
  const waits: number[] = [];
  const out = await pollDeviceToken({
    frontendApiUrl: "https://example.accounts.dev",
    clientId: "client_123",
    deviceCode: "dc_1",
    expiresInSeconds: 12,
    intervalSeconds: 5,
    fetchFn,
    wait: async (seconds) => {
      waits.push(seconds);
    },
  });
  assert.equal(out.outcome, "timeout");
  assert.ok(waits.length >= 2);
});

test("verifyAccessToken reads the Clerk user id from the verify response", async () => {
  const { calls, fetchFn } = fakeFetch([{ json: { active: true, sub: "user_abc" } }]);
  const userId = await verifyAccessToken({ secretKey: "sk_test_x", accessToken: "at_123", fetchFn });
  assert.equal(userId, "user_abc");
  assert.equal(calls[0]?.url, "https://api.clerk.com/oauth_applications/access_tokens/verify");
  assert.equal(calls[0]?.init?.headers?.Authorization, "Bearer sk_test_x");
});

function fakeJwt(sub: string) {
  const seg = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return seg({ alg: "none" }) + "." + seg({ sub }) + ".sig";
}

test("resolveClerkUserIdFromTokens prefers verify, then id token sub, then access token sub", async () => {
  const idToken = fakeJwt("user_from_id_token");
  const accessToken = fakeJwt("user_from_access_token");
  const verified = await resolveClerkUserIdFromTokens({
    accessToken,
    idToken,
    verify: async () => "user_verified",
  });
  assert.equal(verified, "user_verified");

  const fromIdToken = await resolveClerkUserIdFromTokens({
    accessToken,
    idToken,
    verify: async () => null,
  });
  assert.equal(fromIdToken, "user_from_id_token");

  const fromAccess = await resolveClerkUserIdFromTokens({
    accessToken,
    verify: async () => null,
  });
  assert.equal(fromAccess, "user_from_access_token");
});
