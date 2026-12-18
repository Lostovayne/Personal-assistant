import { task, wait } from "@trigger.dev/sdk";
import { db } from "../db.js";
import { createDrizzleChannelStore } from "../identity.js";
import { sendTelegramMessage } from "./telegram.js";

/**
 * Clerk device-authorization linking (RFC 8628) for Telegram senders with no
 * account linked yet.
 *
 * The task asks Clerk for a device code, posts the verification link and the
 * short user code to the Telegram chat, then durably polls the token
 * endpoint (wait.for between polls) until the user approves in the browser,
 * denies, or the code expires. On approval it resolves the Clerk user id
 * from the issued tokens and saves the channel_identifiers row, so the next
 * Telegram message from this sender is forwarded to the agent scoped to
 * that Clerk user.
 */
export type DeviceAuthorization = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
};

export type DeviceTokenPollResult =
  | { outcome: "authorized"; accessToken: string; idToken?: string }
  | { outcome: "denied" }
  | { outcome: "expired" }
  | { outcome: "timeout" };

type FetchFn = typeof fetch;

/** The Clerk Frontend API URL is encoded in the publishable key (base64 host, "$"-terminated). */
export function frontendApiUrlFromPublishableKey(publishableKey: string): string {
  const encoded = publishableKey.replace(/^pk_(test|live)_/, "");
  const host = Buffer.from(encoded, "base64").toString("utf8").replace(/\$$/, "").trim();
  if (!host) throw new Error("could not decode Clerk frontend API URL from publishable key");
  return "https://" + host;
}

export async function requestDeviceAuthorization(args: {
  frontendApiUrl: string;
  clientId: string;
  scope: string;
  fetchFn?: FetchFn;
}): Promise<DeviceAuthorization> {
  const fetchFn = args.fetchFn ?? fetch;
  const body = new URLSearchParams({ client_id: args.clientId, scope: args.scope });
  const response = await fetchFn(args.frontendApiUrl + "/oauth/device_authorization", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!response.ok) {
    throw new Error("Clerk device authorization request failed with status " + response.status);
  }
  return (await response.json()) as DeviceAuthorization;
}

export function buildConnectMessage(device: {
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
}): string {
  const link = device.verification_uri_complete ?? device.verification_uri;
  return [
    "Connect your account",
    "",
    "Open this link and enter this code to sign in with Google and approve:",
    link,
    "Code: " + device.user_code,
    "",
    "It expires in 10 minutes. Once you approve, this chat is linked automatically - just send your next message.",
  ].join("\n");
}

export async function pollDeviceToken(args: {
  frontendApiUrl: string;
  clientId: string;
  deviceCode: string;
  expiresInSeconds: number;
  intervalSeconds: number;
  fetchFn?: FetchFn;
  wait: (seconds: number) => Promise<void>;
}): Promise<DeviceTokenPollResult> {
  const fetchFn = args.fetchFn ?? fetch;
  let interval = Math.max(1, args.intervalSeconds);
  let elapsed = 0;

  const pause = async (): Promise<boolean> => {
    if (elapsed + interval > args.expiresInSeconds) return false;
    await args.wait(interval);
    elapsed += interval;
    return true;
  };

  for (;;) {
    let body: { access_token?: string; id_token?: string; error?: string } | undefined;
    try {
      const form = new URLSearchParams({
        client_id: args.clientId,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: args.deviceCode,
      });
      const response = await fetchFn(args.frontendApiUrl + "/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      body = (await response.json()) as typeof body;
      if (response.ok && body?.access_token) {
        return { outcome: "authorized", accessToken: body.access_token, idToken: body.id_token };
      }
    } catch {
      // Network failure: keep polling on the same interval until the code expires.
      if (!(await pause())) return { outcome: "timeout" };
      continue;
    }

    if (body?.error === "access_denied") return { outcome: "denied" };
    if (body?.error === "expired_token") return { outcome: "expired" };
    if (body?.error === "slow_down") interval += 5;
    if (body?.error === "authorization_pending" || body?.error === "slow_down") {
      if (!(await pause())) return { outcome: "timeout" };
      continue;
    }
    throw new Error("Clerk device token poll failed: " + (body?.error ?? "unknown error"));
  }
}

function pickClerkUserId(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const data = record.data as Record<string, unknown> | undefined;
  for (const candidate of [record.sub, record.user_id, record.userId, data?.sub, data?.user_id, data?.userId]) {
    if (typeof candidate === "string" && candidate) return candidate;
  }
  return undefined;
}

/** Verify an OAuth access token against Clerk and read the user id it was issued to. */
export async function verifyAccessToken(args: {
  secretKey: string;
  accessToken: string;
  fetchFn?: FetchFn;
}): Promise<string | null> {
  const fetchFn = args.fetchFn ?? fetch;
  const response = await fetchFn("https://api.clerk.com/oauth_applications/access_tokens/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + args.secretKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ access_token: args.accessToken }),
  });
  if (!response.ok) {
    throw new Error("Clerk access token verification failed with status " + response.status);
  }
  return pickClerkUserId(await response.json()) ?? null;
}

function decodeJwtSub(token: string): string | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: unknown };
    return typeof parsed.sub === "string" && parsed.sub ? parsed.sub : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the Clerk user id for an approved device flow. Verification with
 * the secret key is authoritative; the id token / access token sub claims
 * are the fallback (both were just issued by Clerk's token endpoint over
 * TLS in this same flow).
 */
export async function resolveClerkUserIdFromTokens(args: {
  accessToken: string;
  idToken?: string;
  verify: (accessToken: string) => Promise<string | null>;
}): Promise<string> {
  const verified = await args.verify(args.accessToken).catch(() => null);
  if (verified) return verified;
  const fromIdToken = args.idToken ? decodeJwtSub(args.idToken) : undefined;
  if (fromIdToken) return fromIdToken;
  const fromAccessToken = decodeJwtSub(args.accessToken);
  if (fromAccessToken) return fromAccessToken;
  throw new Error("could not resolve the Clerk user id from the issued tokens");
}

const DEVICE_SCOPE = "openid profile email";

const CONNECTED_MESSAGE =
  "Connected. This Telegram account is now linked to your Clerk account - send your next message and we are good to go.";

export const clerkLinkTask = task({
  id: "clerk-link-telegram",
  maxDuration: 900,
  run: async (payload: { telegramUserId: string; chatId: number }) => {
    const publishableKey = process.env.CLERK_PUBLISHABLE_KEY;
    const clientId = process.env.CLERK_OAUTH_CLIENT_ID;
    const secretKey = process.env.CLERK_SECRET_KEY;
    if (!publishableKey || !clientId || !secretKey) {
      throw new Error("CLERK_PUBLISHABLE_KEY / CLERK_OAUTH_CLIENT_ID / CLERK_SECRET_KEY not set");
    }

    const store = createDrizzleChannelStore(db);
    const alreadyLinked = await store.findClerkUserId("telegram", payload.telegramUserId);
    if (alreadyLinked) {
      // A retry after a failed confirmation lands here; resend it so the
      // user is not left thinking the link never completed.
      await sendTelegramMessage(payload.chatId, CONNECTED_MESSAGE);
      return { status: "already-linked" as const, clerkUserId: alreadyLinked };
    }

    const frontendApiUrl = frontendApiUrlFromPublishableKey(publishableKey);
    const device = await requestDeviceAuthorization({
      frontendApiUrl,
      clientId,
      scope: DEVICE_SCOPE,
    });
    await sendTelegramMessage(payload.chatId, buildConnectMessage(device));

    const poll = await pollDeviceToken({
      frontendApiUrl,
      clientId,
      deviceCode: device.device_code,
      expiresInSeconds: device.expires_in,
      intervalSeconds: device.interval,
      wait: (seconds) => wait.for({ seconds }),
    });

    if (poll.outcome === "denied") {
      await sendTelegramMessage(
        payload.chatId,
        "Connection denied. Send any message and I will show the connect link again.",
      );
      return { status: "denied" as const };
    }
    if (poll.outcome === "expired" || poll.outcome === "timeout") {
      await sendTelegramMessage(
        payload.chatId,
        "The connect code expired. Send any message and I will show a new one.",
      );
      return { status: "expired" as const };
    }

    const clerkUserId = await resolveClerkUserIdFromTokens({
      accessToken: poll.accessToken,
      idToken: poll.idToken,
      verify: (accessToken) => verifyAccessToken({ secretKey, accessToken }),
    });

    await store.upsertLink("telegram", payload.telegramUserId, clerkUserId);
    await sendTelegramMessage(payload.chatId, CONNECTED_MESSAGE);
    return { status: "linked" as const, clerkUserId };
  },
});
