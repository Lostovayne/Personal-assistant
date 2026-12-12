```
npm install
npm run dev
```

```
open http://localhost:3000
```

## Checks

```
npm run build        # tsc, emits to dist/
npm run check:routes # Hono CLI route listing
```

`check:routes` passes `-e ai -e @ai-sdk/openai -e @trigger.dev/sdk`: the Hono CLI
bundles the app for ESM, and those packages `require()` Node builtins when they
are imported, which the bundle cannot resolve. Add `-e <package>` for any new
runtime dependency that fails with `Dynamic require of "..." is not supported`.

## Telegram AI bot

Telegram is a chat frontend for a Trigger.dev chat agent. Telegram calls a Trigger.dev-hosted
webhook endpoint, the endpoint verifies the delivery and routes it to the `telegram-agent` chat
agent, and the agent posts its answer back into the same Telegram chat
(`src/trigger/telegram.ts`).

Conversation memory is the agent's built-in transcript storage: Trigger.dev keeps one session
snapshot per Telegram chat and replays it into every turn, so there is no database to run. The
session is keyed by the Telegram chat id, so a chat continues where it left off.

### Environment

Read by the Trigger.dev worker, so they belong in the Trigger.dev environment (dashboard, or your
local dotenv file for `trigger dev`):

- `TELEGRAM_BOT_TOKEN`: bot token from @BotFather.
- `KODEKLOUD_API_KEY`: KODEKLOUD API key.
- `KODEKLOUD_BASE_URL`: default `https://api.ai.kodekloud.com/v1`.
- `KODEKLOUD_MODEL`: default `tencent/hy4-flash`.
- `FIRECRAWL_API_KEY`: live web lookup for the agent (search, scrape, crawl,
  deep research). Without it the web tools reply that the lookup is
  unavailable and the bot keeps answering from the conversation alone.
  Set it in the Trigger.dev environment for deployed workers, not only
  locally. Tool results are capped and deep research is credit-capped.

The agent picks the web tools itself from the system prompt in
`src/trigger/telegram.ts` (tools in `src/trigger/firecrawl-tools.ts`): live
prices, availability, news, listings, and page reads are looked up
proactively; the underlying provider is never named to the user.

The webhook signing secret is not read at runtime: this app never compares it. It lives on the
endpoint inside Trigger.dev, which verifies every delivery before the agent sees it.
`webhooks generate-secret` additionally stores a copy in the env file as
`TRIGGER_TELEGRAM_WEBHOOK_SECRET`, and that copy exists for one purpose only: passing it to
`setWebhook` as `secret_token`. Editing it in the env file changes nothing; rotating the secret in
Trigger.dev requires registering the new value with Telegram again.

### Registering the webhook with Telegram

Telegram needs an HTTPS URL, so the endpoint must be deployed (or served by `trigger dev`) first.

1. Deploy the tasks, or run `npx trigger.dev dev`, and wait for the CLI to scan the `telegram`
   endpoint. Use the CLI version that matches the installed `@trigger.dev/sdk`: a mismatched CLI is
   rejected by the deploy.
2. Read the endpoint's **Webhook URL**. It is stable per endpoint, and you can get it from the
   project's **Webhooks** page or, without opening the dashboard, through the Trigger.dev MCP
   server (`list_webhook_endpoints`, environment `prod`).
3. Make sure the endpoint has a signing secret, and keep the exact value. Either use **Generate
   secret** on the endpoint's Settings tab (copy the value it shows), or let the CLI generate one
   and save it to your env file:

   ```
   npx trigger.dev webhooks generate-secret telegram
   ```

   The CLI stores it as `TRIGGER_TELEGRAM_WEBHOOK_SECRET`. Every delivery is rejected while the
   endpoint has no secret, and a `secret_token` that does not match it is rejected just as
   strictly.
4. Register the URL with Telegram. `setWebhook` supersedes whatever URL the bot had before, so an
   older webhook does not need to be deleted first:

   ```
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -d "url=<webhook url from step 2>" \
     -d "secret_token=$TRIGGER_TELEGRAM_WEBHOOK_SECRET" \
     -d 'allowed_updates=["message"]' \
     -d "drop_pending_updates=true"
   ```

   Substitute the dashboard value from step 3 if that is the path you took: the variable only
   exists after the CLI generated the secret. Sending an empty `secret_token` still returns
   `ok: true` and still registers the webhook, and then every delivery is rejected as
   unauthorized.

5. Confirm what Telegram has stored:

   ```
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"
   ```

   Check `url`, that `pending_update_count` drains, and that `last_error_message` is absent.
6. Send the bot a direct message. The delivery appears on the endpoint's **Deliveries** tab, the
   run is under the `telegram-agent` task, and the answer arrives in the Telegram chat.

A text message starts a turn; other updates (photos, stickers, joins) are acknowledged and run
nothing. Replies are split at Telegram's 4096-character limit.

The `shared-secret` header scheme is the path in use, and it works: a delivery carrying
`x-telegram-bot-api-secret-token` verifies against the endpoint's signing secret and reaches
`telegram-agent`. If deliveries come back rejected as unauthorized, the cause is a mismatch
between the two secrets, not the scheme. Set the same value on the endpoint and in the
`setWebhook` call, then register the URL again.

Do not move the secret into the URL as a query parameter: it would be stored by Telegram, served
back by `getWebhookInfo` to anyone holding the bot token, and written into proxy and access logs
along the path. Keep it in the header, where Telegram puts it.
