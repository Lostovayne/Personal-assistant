# Personal Assistant

> A personal AI assistant on Telegram — a durable Trigger.dev `chat.agent` built with the Vercel AI SDK, with proactive live web lookups for prices, availability, news, listings, and page reads.

Telegram is the chat frontend. A Trigger.dev-hosted webhook verifies each delivery, routes it to the `telegram-agent`, and the agent posts its answer back into the same chat. Conversation memory is the agent's built-in transcript storage — one durable session per Telegram chat — so there is no database to run.

## Features

- **Durable Telegram conversations** — one session per chat id; Trigger.dev replays the transcript into every turn, so a chat continues where it left off.
- **Proactive live web lookup** — the agent searches, scrapes, maps, and crawls the web on its own for current facts (prices, deals, flights and hotels, restaurant availability, weather, listings, job postings, page contents), cites its sources, and never presents remembered data as if it were just checked. Tool results are capped and deep research is credit-capped (`src/trigger/firecrawl-tools.ts`).
- **Signed webhook delivery** — Telegram authenticates with a shared-secret header; Trigger.dev verifies every delivery before the agent sees it, and the Telegram `update_id` is the idempotency key against retries.
- **Files in and out** — documents and photos (with or without a caption) start a turn: the file rides along as a model-visible file part, and the agent can import it into a workspace, work on it, and send the finished file back as a Telegram document/photo. Updates with neither text nor file (stickers, joins) still run nothing.
- **Computer workspace and desktop** — the agent can create a disposable cloud computer, run shell commands and code there, and drive its desktop environment (mouse, keyboard, screenshots) for GUI tasks such as signing or editing a document (`src/trigger/daytona-tools.ts`).
- **Chat-safe replies** — plain chat text in the user's language, split at Telegram's 4096-character limit.

## Architecture

```mermaid
flowchart LR
    TG[Telegram chat] -->|message update| WH[Trigger.dev webhook<br/>shared-secret verification]
    WH --> AG[telegram-agent<br/>chat.agent]
    AG --> M[Model via AI SDK<br/>OpenAI-compatible endpoint]
    AG -->|live lookups| WEB[Web search / scrape / crawl / research]
    AG -->|reply, split at 4096 chars| TG
    AG -.->|transcript per chat id| ST[(Trigger.dev session storage)]
```

| Path | Role |
| --- | --- |
| `src/app.ts` | Hono app: `/`, `/marco`, and a temporary `/test/ai` diagnostic route |
| `src/index.ts` | Serves the Hono app locally (`PORT`, default 3000) |
| `src/trigger/telegram.ts` | Webhook endpoint, Telegram channel, system prompt, and the `telegram-agent` |
| `src/trigger/firecrawl-tools.ts` | Bounded live-web tools exposed to the agent |
| `src/trigger/daytona-tools.ts` | Workspace/computer-use tools: sandbox lifecycle, exec/code, files, desktop input, screenshots |
| `src/trigger/telegram-files.ts` | Owned synthetic file URLs; resolves Telegram file_ids to bytes internally |
| `src/trigger/attachments.ts` | Bounded in-memory registry of files to deliver back to the chat |
| `src/trigger/generate-text.ts` | Helper behind the temporary `/test/ai` route |
| `trigger.config.ts` | Trigger.dev project config (Node 24 runtime, retries, task dirs) |
| `tests/` | Node test suite (`tsx --test`) |

## Quick start

**Prerequisites:** Node.js >= 22.12, npm, a Trigger.dev project, a Telegram bot token (from [@BotFather](https://t.me/BotFather)), a model API key, and optionally a Firecrawl API key for live lookups.

```bash
npm install
cp .env.example .env   # fill in your keys — never commit .env
npm run build          # type-check (tsc, emits to dist/)
npm test               # test suite
npm run dev            # Hono server on http://localhost:3000
```

To run the Telegram agent locally against a real webhook, start the Trigger.dev dev server instead and follow [Registering the webhook with Telegram](#registering-the-webhook-with-telegram):

```bash
npx trigger.dev dev
```

Use the Trigger.dev CLI version matching the installed `@trigger.dev/sdk`: a mismatched CLI is rejected by the deploy.

## Environment variables

Read by the Trigger.dev worker, so they belong in the Trigger.dev environment (dashboard for deployed workers, your local dotenv file for `trigger dev`). See [`.env.example`](.env.example) for a template.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Yes | — | Bot token from @BotFather; used to post replies |
| `KODEKLOUD_API_KEY` | Yes | — | Model API key (OpenAI-compatible endpoint) |
| `KODEKLOUD_BASE_URL` | No | `https://api.ai.kodekloud.com/v1` | Model endpoint base URL |
| `KODEKLOUD_MODEL` | No | `tencent/hy4-flash` | Model id |
| `FIRECRAWL_API_KEY` | For live lookups | — | Enables web search/scrape/crawl/research; without it the web tools reply that lookup is unavailable and the bot answers from the conversation alone |
| `DAYTONA_API_KEY` | For workspace tasks | — | Enables the workspace/computer-use tools (file work, commands, desktop); without it those tools reply that the workspace is unavailable |
| `PORT` | No | `3000` | Local Hono server port (`npm run dev`) |

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Hono server with reload (`tsx watch src/index.ts`) |
| `npm run build` | Type-check and emit to `dist/` (`tsc`) |
| `npm test` | Test suite (`tsx --test tests/*.test.ts`) |
| `npm run check:routes` | List Hono routes via the Hono CLI |
| `npm start` | Run the built server (`node dist/src/index.js`) |

> `check:routes` passes `-e ai -e @ai-sdk/openai -e @trigger.dev/sdk`: the Hono CLI bundles the app for ESM, and those packages `require()` Node builtins when imported, which the bundle cannot resolve. Add `-e <package>` for any new runtime dependency that fails with `Dynamic require of "..." is not supported`.

## Registering the webhook with Telegram

Telegram needs an HTTPS URL, so the endpoint must be deployed (or served by `trigger dev`) first.

1. Deploy the tasks, or run `npx trigger.dev dev`, and wait for the CLI to scan the `telegram` endpoint.
2. Read the endpoint's **Webhook URL**. It is stable per endpoint, and you can get it from the project's **Webhooks** page or, without opening the dashboard, through the Trigger.dev MCP server (`list_webhook_endpoints`, environment `prod`).
3. Make sure the endpoint has a signing secret, and keep the exact value. Either use **Generate secret** on the endpoint's Settings tab (copy the value it shows), or let the CLI generate one and save it to your env file:

   ```bash
   npx trigger.dev webhooks generate-secret telegram
   ```

   The CLI stores it as `TRIGGER_TELEGRAM_WEBHOOK_SECRET`. Every delivery is rejected while the endpoint has no secret, and a `secret_token` that does not match it is rejected just as strictly.
4. Register the URL with Telegram. `setWebhook` supersedes whatever URL the bot had before, so an older webhook does not need to be deleted first:

   ```bash
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -d "url=<webhook url from step 2>" \
     -d "secret_token=$TRIGGER_TELEGRAM_WEBHOOK_SECRET" \
     -d 'allowed_updates=["message"]' \
     -d "drop_pending_updates=true"
   ```

   Substitute the dashboard value from step 3 if that is the path you took: the variable only exists after the CLI generated the secret. Sending an empty `secret_token` still returns `ok: true` and still registers the webhook, and then every delivery is rejected as unauthorized.
5. Confirm what Telegram has stored:

   ```bash
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"
   ```

   Check `url`, that `pending_update_count` drains, and that `last_error_message` is absent.
6. Send the bot a direct message. The delivery appears on the endpoint's **Deliveries** tab, the run is under the `telegram-agent` task, and the answer arrives in the Telegram chat.

### Webhook security notes

- The webhook signing secret is not read at runtime: this app never compares it. It lives on the endpoint inside Trigger.dev, which verifies every delivery before the agent sees it. `TRIGGER_TELEGRAM_WEBHOOK_SECRET` in the env file exists for one purpose only: passing it to `setWebhook` as `secret_token`. Editing it in the env file changes nothing; rotating the secret in Trigger.dev requires registering the new value with Telegram again.
- The `shared-secret` header scheme is the path in use, and it works: a delivery carrying `x-telegram-bot-api-secret-token` verifies against the endpoint's signing secret and reaches `telegram-agent`. If deliveries come back rejected as unauthorized, the cause is a mismatch between the two secrets, not the scheme. Set the same value on the endpoint and in the `setWebhook` call, then register the URL again.
- Do not move the secret into the URL as a query parameter: it would be stored by Telegram, served back by `getWebhookInfo` to anyone holding the bot token, and written into proxy and access logs along the path. Keep it in the header, where Telegram puts it.

## Stack

TypeScript · Node.js 22+ · [Hono](https://hono.dev) · [Trigger.dev](https://trigger.dev) (`chat.agent`, webhooks) · [Vercel AI SDK](https://ai-sdk.dev) · [Firecrawl](https://firecrawl.dev) · Zod