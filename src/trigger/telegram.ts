import { createOpenAI } from "@ai-sdk/openai";
import { webhooks } from "@trigger.dev/sdk";
import { chat } from "@trigger.dev/sdk/ai";

/**
 * Telegram Bot API updates we care about. With `allowed_updates = ["message"]` on the
 * webhook, every delivery carries a `message`; the field stays optional so a delivery of
 * any other kind is a no-op instead of a crash.
 */
type TelegramUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    from?: { id: number; is_bot: boolean; first_name: string };
    chat: { id: number; type: string };
  };
};

type TelegramHandle = { chatId: number };

/**
 * The Telegram webhook endpoint: a Trigger.dev-hosted URL that verifies each delivery
 * before it reaches the agent.
 *
 * Telegram authenticates with a static token in `X-Telegram-Bot-Api-Secret-Token`
 * (https://core.telegram.org/bots/api#setwebhook), which is the `shared-secret` scheme
 * read from a header. The token is the value passed to `setWebhook` as `secret_token`
 * and stored on the endpoint as its signing secret.
 */
export const telegramEndpoint = webhooks.endpoint.define({
  id: "telegram",
  source: webhooks.custom<TelegramUpdate>(
    {
      scheme: "shared-secret",
      placement: "header",
      fieldName: "x-telegram-bot-api-secret-token",
      // Telegram retries a delivery that never got a 2xx, so its own `update_id` is
      // the deduplication key.
      idempotencyField: { from: "body", name: "update_id" },
    },
    {
      setupPrompt:
        "Call the Telegram Bot API setWebhook with this URL, allowed_updates=[\"message\"], and a secret_token equal to the endpoint's signing secret.",
    },
  ),
});

// Telegram rejects text longer than 4096 characters per message.
const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

function splitForTelegram(text: string): string[] {
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += TELEGRAM_MAX_MESSAGE_LENGTH) {
    chunks.push(text.slice(index, index + TELEGRAM_MAX_MESSAGE_LENGTH));
  }
  return chunks.length > 0 ? chunks : [text];
}

async function sendTelegramMessage(chatId: number, text: string): Promise<number> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN is not set");
  }

  let firstMessageId: number | undefined;

  for (const chunk of splitForTelegram(text)) {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: chunk }),
    });

    if (!response.ok) {
      throw new Error(`Telegram sendMessage failed with status ${response.status}`);
    }

    const body = (await response.json()) as { ok: boolean; result?: { message_id: number } };
    if (!body.ok || !body.result) {
      throw new Error("Telegram sendMessage returned ok=false");
    }

    firstMessageId ??= body.result.message_id;
  }

  // `splitForTelegram` always returns at least one chunk, so a message was sent.
  return firstMessageId as number;
}

/**
 * Telegram as a chat frontend for the agent: one durable session per Telegram chat, so a
 * message continues the same conversation and the reply is posted back to that chat.
 */
export const telegramChannel = chat.channels.custom({
  id: "telegram",
  endpoint: telegramEndpoint,
  key: "{event.message.chat.id}",
  // The handle is what lets a later turn (one not started by a Telegram delivery) answer
  // into the same chat.
  bind: (event) => (event.message ? { chatId: event.message.chat.id } : null),
  inbound: (event) => {
    const message = event.message;
    // An empty inbound message runs no turn, which is what a photo, sticker or join
    // update must be.
    if (!message?.text) {
      return "";
    }
    return {
      message: message.text,
      externalUserId: message.from ? String(message.from.id) : undefined,
      externalMessageId: String(message.message_id),
    };
  },
  outbound: (reply) => (reply.text ? { text: reply.text } : null),
  send: async (message, ctx) => {
    const chatId = ctx.handle?.chatId;
    if (chatId === undefined) {
      throw new Error("Telegram channel delivered a turn with no bound chat id");
    }
    return { ref: String(await sendTelegramMessage(chatId, message.text)) };
  },
});

const openai = createOpenAI({
  baseURL: process.env.KODEKLOUD_BASE_URL ?? "https://api.ai.kodekloud.com/v1",
  apiKey: process.env.KODEKLOUD_API_KEY,
});

/**
 * The Telegram agent. Conversation memory is the built-in transcript storage
 * (`defaultStorage`, the session snapshot in Trigger.dev's object store), so there is no
 * database: each turn is replayed from the transcript of its session, which the connector
 * keys by Telegram chat id.
 */
export const telegramAgent = chat.agent({
  id: "telegram-agent",
  channels: [telegramChannel],
  run: async ({ messages, signal, streamText }) =>
    // `streamText` is the SDK-managed one from the run argument, never the one from `ai`.
    streamText({
      model: openai(process.env.KODEKLOUD_MODEL ?? "tencent/hy4-flash"),
      messages,
      abortSignal: signal,
    }),
});
