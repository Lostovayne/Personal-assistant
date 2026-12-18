import { Hono } from "hono";
import {
  createDefaultGateDeps,
  handleTelegramWebhook,
  secretMatches,
  type TelegramGateDeps,
} from "./telegram-gate.js";

export type AppDeps = TelegramGateDeps & {
  telegramWebhookSecret?: () => string | undefined;
};

export function createApp(deps: AppDeps = createDefaultGateDeps()) {
  const app = new Hono();

  app.get("/", (c) => {
    return c.text("Hello Hono!");
  });

  app.get("/marco", (c) => {
    return c.text("polo");
  });

  // Telegram webhook entry point. Telegram authenticates with the shared
  // secret token header (set via setWebhook secret_token); only verified
  // private-chat senders proceed to lookup / forward / linking.
  app.post("/telegram/webhook", async (c) => {
    const expectedSecret =
      deps.telegramWebhookSecret?.() ?? process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!secretMatches(c.req.header("x-telegram-bot-api-secret-token"), expectedSecret)) {
      return c.json({ ok: false, error: "unauthorized" }, 401);
    }

    let update: unknown;
    try {
      update = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "invalid_json" }, 400);
    }

    const result = await handleTelegramWebhook(update, deps);
    if (result.status === 502) {
      return c.json(result.body, 502);
    }
    return c.json(result.body, 200);
  });

  return app;
}

const app = createApp();

export default app;
