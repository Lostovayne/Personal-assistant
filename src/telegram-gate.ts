import { timingSafeEqual } from "node:crypto";
import { tasks } from "@trigger.dev/sdk";
import { createDrizzleChannelStore, type ChannelIdentifierStore } from "./identity.js";

/**
 * The Hono-side gate between Telegram and the Trigger.dev agent.
 *
 * Telegram delivers updates to the Hono route (authenticated with the
 * Telegram webhook secret). For a private-chat sender that is already linked
 * to a Clerk user, the update is forwarded to the Trigger webhook endpoint
 * with the Clerk user id attached and re-authenticated with the Trigger
 * endpoint secret, so Trigger still verifies every delivery. A sender with
 * no link never reaches the agent: a Trigger task starts the Clerk device
 * linking flow instead.
 */
export type TelegramGateDeps = {
  store: ChannelIdentifierStore;
  forwardToTrigger: (forwardedUpdate: Record<string, unknown>, clerkUserId: string) => Promise<void>;
  triggerLink: (args: { telegramUserId: string; chatId: number }) => Promise<void>;
};

export type TelegramGateResult =
  | { status: 200; body: { ok: true; forwarded: true } }
  | { status: 200; body: { ok: true; linking: true } }
  | { status: 200; body: { ok: true; ignored: true } }
  | { status: 502; body: { ok: false; error: string } };

type GateUpdate = {
  message?: {
    from?: { id?: number | string };
    chat?: { id?: number | string; type?: string };
  };
};

/**
 * The sender of a private-chat message update, or null for everything else
 * (groups, channels, service updates, anonymous senders). Private chats only:
 * a group message must not link, forward, or start an agent turn.
 */
export function parsePrivateSender(
  update: unknown,
): { telegramUserId: string; chatId: number } | null {
  const message = (update as GateUpdate | null)?.message;
  const fromId = message?.from?.id;
  const chat = message?.chat;
  if (fromId === undefined || fromId === null || !chat || chat.type !== "private") {
    return null;
  }
  const chatId = Number(chat.id);
  if (!Number.isFinite(chatId)) return null;
  return { telegramUserId: String(fromId), chatId };
}

export function secretMatches(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function handleTelegramWebhook(
  update: unknown,
  deps: TelegramGateDeps,
): Promise<TelegramGateResult> {
  const sender = parsePrivateSender(update);
  if (!sender) {
    return { status: 200, body: { ok: true, ignored: true } };
  }

  const clerkUserId = await deps.store.findClerkUserId("telegram", sender.telegramUserId);
  if (clerkUserId) {
    const forwarded = {
      ...(update as Record<string, unknown>),
      clerk_user_id: clerkUserId,
    };
    try {
      await deps.forwardToTrigger(forwarded, clerkUserId);
    } catch {
      // Telegram retries non-2xx deliveries; the Trigger endpoint dedupes on
      // update_id, so a retry after a partial forward is safe.
      return { status: 502, body: { ok: false, error: "forward_failed" } };
    }
    return { status: 200, body: { ok: true, forwarded: true } };
  }

  try {
    await deps.triggerLink(sender);
  } catch {
    return { status: 502, body: { ok: false, error: "link_failed" } };
  }
  return { status: 200, body: { ok: true, linking: true } };
}

/** POST the update to the Trigger webhook endpoint, authenticated with the endpoint secret. */
export async function forwardToTriggerWebhook(
  forwardedUpdate: Record<string, unknown>,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const url = process.env.TRIGGER_TELEGRAM_WEBHOOK_URL;
  const secret = process.env.TRIGGER_TELEGRAM_WEBHOOK_SECRET;
  if (!url || !secret) {
    throw new Error("TRIGGER_TELEGRAM_WEBHOOK_URL / TRIGGER_TELEGRAM_WEBHOOK_SECRET not set");
  }
  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
    },
    body: JSON.stringify(forwardedUpdate),
  });
  if (!response.ok) {
    throw new Error("Trigger webhook forward failed with status " + response.status);
  }
}

/**
 * Start the Clerk linking task in Trigger. The idempotency key (with a TTL
 * covering the 10-minute device code life) collapses a stranger's repeated
 * messages into one pending link task instead of one code per message.
 */
export async function triggerClerkLink(args: { telegramUserId: string; chatId: number }): Promise<void> {
  await tasks.trigger(
    "clerk-link-telegram",
    { telegramUserId: args.telegramUserId, chatId: args.chatId },
    {
      idempotencyKey: "clerk-link-telegram-" + args.telegramUserId,
      idempotencyKeyTTL: "15m",
    },
  );
}

/** Production deps. The DB store is created lazily so importing the app never opens a pool. */
export function createDefaultGateDeps(): TelegramGateDeps {
  let storePromise: Promise<ChannelIdentifierStore> | undefined;
  const getStore = () => {
    storePromise ??= import("./db.js").then(({ db }) => createDrizzleChannelStore(db));
    return storePromise;
  };
  return {
    store: {
      findClerkUserId: async (platform, externalUserId) =>
        (await getStore()).findClerkUserId(platform, externalUserId),
      upsertLink: async (platform, externalUserId, clerkUserId) =>
        (await getStore()).upsertLink(platform, externalUserId, clerkUserId),
    },
    forwardToTrigger: (forwardedUpdate) => forwardToTriggerWebhook(forwardedUpdate),
    triggerLink: (args) => triggerClerkLink(args),
  };
}
