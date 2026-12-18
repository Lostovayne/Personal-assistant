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
  /**
   * Billing gate for already-linked senders: true only when the Clerk user
   * has an active subscription item for the Pro plan. Optional so existing
   * callers/tests forward as before; production deps always set it. Unlinked
   * senders are never checked — they keep the linking flow.
   */
  hasActiveProPlan?: (clerkUserId: string) => Promise<boolean>;
  /** Sends the "Pro plan required" message with the Account Portal link. */
  sendTelegramMessage?: (chatId: number, text: string) => Promise<void>;
  /** Hosted Account Portal billing URL (the /user page); resolved from the publishable key when omitted. */
  accountPortalBillingUrl?: string;
};

export type TelegramGateResult =
  | { status: 200; body: { ok: true; forwarded: true } }
  | { status: 200; body: { ok: true; linking: true } }
  | { status: 200; body: { ok: true; billingRequired: true } }
  | { status: 200; body: { ok: true; ignored: true } }
  | { status: 502; body: { ok: false; error: string } };

/** The B2C paid plan slug linked senders must actively hold. */
export const PRO_PLAN_SLUG = "pro";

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
    // Subscription gate (Hono side only): a linked sender without an active
    // Pro plan never reaches the agent — they get the Account Portal billing
    // link instead. Unlinked senders skip this entirely (linking flow below).
    if (deps.hasActiveProPlan) {
      let isPro: boolean;
      try {
        isPro = await deps.hasActiveProPlan(clerkUserId);
      } catch {
        return { status: 502, body: { ok: false, error: "billing_check_failed" } };
      }
      if (!isPro) {
        try {
          if (!deps.sendTelegramMessage) {
            throw new Error("sendTelegramMessage dep not configured");
          }
          const billingUrl = deps.accountPortalBillingUrl ?? resolveAccountPortalBillingUrl();
          await deps.sendTelegramMessage(sender.chatId, buildBillingRequiredMessage(billingUrl));
        } catch {
          return { status: 502, body: { ok: false, error: "billing_message_failed" } };
        }
        return { status: 200, body: { ok: true, billingRequired: true } };
      }
    }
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

/**
 * True when a Clerk billing-subscription payload carries an *active* item for
 * the given plan slug. Accepts the snake_case and camelCase item-list fields
 * the Backend API has shipped; anything else (free plan, past_due, missing)
 * is not the plan.
 */
export function hasActivePlanSlug(payload: unknown, slug: string): boolean {
  const root = payload as {
    subscription_items?: unknown;
    subscriptionItems?: unknown;
    items?: unknown;
  } | null;
  const items = root?.subscription_items ?? root?.subscriptionItems ?? root?.items;
  if (!Array.isArray(items)) return false;
  return items.some((item) => {
    const entry = item as { plan?: { slug?: unknown }; status?: unknown } | null;
    return entry?.plan?.slug === slug && entry?.status === "active";
  });
}

/**
 * The hosted Account Portal URL for the instance, billing tab included: the
 * accounts host encoded in the publishable key serves /user. Decoded the same
 * way the Clerk link task derives the Frontend API host from the key.
 */
export function resolveAccountPortalBillingUrl(
  publishableKey: string | undefined = process.env.CLERK_PUBLISHABLE_KEY,
): string {
  const match = publishableKey?.match(/^pk_(?:test|live)_(.+)$/);
  if (!match) throw new Error("CLERK_PUBLISHABLE_KEY not set or malformed");
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const host = decoded.split("$")[0]?.trim();
  if (!host || !/^[a-z0-9.-]+$/i.test(host) || !host.includes(".")) {
    throw new Error("could not decode Clerk accounts host from publishable key");
  }
  return "https://" + host + "/user";
}

export function buildBillingRequiredMessage(billingUrl: string): string {
  return (
    "Your Telegram account is already linked to Clerk, but access to this agent requires the Pro plan. " +
    "Please update your subscription in the billing section of your account: " +
    billingUrl
  );
}

/**
 * Production Pro check: the user's billing subscription from the Clerk
 * Backend API. A 404 (no subscription at all) means no Pro plan; any other
 * failure throws so the gate answers 502 and Telegram retries.
 */
export async function fetchClerkHasActiveProPlan(
  clerkUserId: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (!secretKey) throw new Error("CLERK_SECRET_KEY not set");
  const response = await fetchFn(
    "https://api.clerk.com/v1/users/" + encodeURIComponent(clerkUserId) + "/billing/subscription",
    {
      headers: {
        Authorization: "Bearer " + secretKey,
        "Clerk-API-Version": "2026-05-12",
      },
    },
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error("Clerk billing subscription lookup failed with status " + response.status);
  }
  return hasActivePlanSlug(await response.json(), PRO_PLAN_SLUG);
}

/** Send a plain Telegram message via the Bot API. */
export async function sendTelegramMessage(
  chatId: number,
  text: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not set");
  const response = await fetchFn("https://api.telegram.org/bot" + token + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  if (!response.ok) {
    throw new Error("Telegram sendMessage failed with status " + response.status);
  }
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
    hasActiveProPlan: (clerkUserId) => fetchClerkHasActiveProPlan(clerkUserId),
    sendTelegramMessage: (chatId, text) => sendTelegramMessage(chatId, text),
  };
}
