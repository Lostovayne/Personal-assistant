# Personal Assistant

> A personal AI assistant on Telegram — a durable Trigger.dev `chat.agent` built with the Vercel AI SDK, with proactive live web lookups for prices, availability, news, listings, and page reads.

Telegram is the chat frontend. Deliveries land on a Hono gate (Railway) that verifies the Telegram webhook secret, looks the sender up in `channel_identifiers`, and either forwards the update to the Trigger webhook with the sender's Clerk user id attached or — for strangers — starts a Clerk device-authorization linking task instead of running the agent. Conversation memory is the agent's built-in transcript storage, one durable session per Clerk user, so a linked user's history follows their Clerk account rather than a single chat.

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
    TG[Telegram chat] -->|message update| GATE[Hono gate on Railway<br/>secret check + channel_identifiers lookup]
    GATE -->|linked: forward + clerk_user_id| WH[Trigger webhook<br/>shared-secret verification]
    GATE -->|stranger: start link task| LINK[clerk-link-telegram task<br/>Clerk device authorization]
    LINK -->|save link row| DB[(Neon Postgres)]
    GATE --> DB
    WH --> AG[telegram-agent<br/>chat.agent, session keyed by Clerk user]
    AG --> M[Model via AI SDK<br/>OpenAI-compatible endpoint]
    AG -->|live lookups| WEB[Web search / scrape / crawl / research]
    AG -->|reply, split at 4096 chars| TG
    AG -.->|transcript per Clerk user| ST[(Trigger.dev session storage)]
    AG -.->|sandbox named pa-<clerkUserId>-...| SB[Daytona workspace]
```

| Path | Role |
| --- | --- |
| `src/app.ts` | Hono app: `/`, `/marco`, and the `/telegram/webhook` identity gate |
| `src/telegram-gate.ts` | Gate logic: private-only parsing, secret check, link lookup, forward to Trigger / trigger linking |
| `src/identity.ts` | `channel_identifiers` store (Drizzle + in-memory): find a sender's Clerk user, save a link |
| `src/schema.ts` / `src/db.ts` | Drizzle schema (`channel_identifiers`) and the Postgres pool |
| `src/index.ts` | Serves the Hono app locally (`PORT`, default 3000) |
| `src/trigger/telegram.ts` | Webhook endpoint, Telegram channel (session keyed by `clerk_user_id`), system prompt, and the `telegram-agent` |
| `src/trigger/clerk-link.ts` | `clerk-link-telegram` task: Clerk device authorization, polling for approval, saving the link row |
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
| `DATABASE_URL` | Yes (linking) | — | Neon Postgres (pooled) for the `channel_identifiers` row the link task saves and reads |
| `CLERK_PUBLISHABLE_KEY` | Yes (linking) | — | Derives the Clerk Frontend API URL that hosts the device authorization endpoints |
| `CLERK_SECRET_KEY` | Yes (linking) | — | Verifies the OAuth access token issued after the user approves the device flow |
| `CLERK_OAUTH_CLIENT_ID` | Yes (linking) | — | Public OAuth app (`personal-assistant Telegram`) used for the device authorization grant; must belong to the same Clerk instance as the keys above |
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

## Deploying the identity gate (order matters)

Telegram must hit the Hono gate on Railway before Trigger, and the Telegram webhook switch is the **last** step: until it happens the bot keeps delivering straight to Trigger. Two different secrets are in play and must never be reused for each other:

- `TELEGRAM_WEBHOOK_SECRET` — Telegram → Railway (the `secret_token` registered with `setWebhook`, checked by the Hono route).
- `TRIGGER_TELEGRAM_WEBHOOK_SECRET` — Railway → Trigger (must equal the `telegram` endpoint signing secret in Trigger, checked by Trigger on every forwarded delivery).

1. **Neon (database).** Apply the schema to the production database so `channel_identifiers` exists: `npx drizzle-kit push` with `DATABASE_URL_UNPOOLED` pointing at the production branch (local-only variable, not a runtime one).
2. **Clerk (production instance + OAuth app).** The linked app currently has only a development instance configured, and the OAuth app created for this feature lives there. For production traffic: create the production instance, then create the `personal-assistant Telegram` OAuth application in it with the Clerk CLI — public client, `device_authorization_grant_enabled: true`, scopes `openid profile email`, consent screen enabled, no redirect URIs (the device flow does not use them):

   ```bash
   npx clerk@latest api /oauth_applications --instance prod \
     -d '{"name":"personal-assistant Telegram","scopes":"openid profile email","consent_screen_enabled":true,"device_authorization_grant_enabled":true,"public":true}'
   ```

   The returned `client_id` becomes `CLERK_OAUTH_CLIENT_ID` for the production Trigger environment (and must match the instance of the publishable/secret keys set alongside it).

3. **Trigger (vars + deploy).** Set the worker variables (see the env table above, including `DATABASE_URL`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_OAUTH_CLIENT_ID`), then deploy: `npx trigger.dev deploy`. On the telegram endpoint (Webhooks page), make sure the signing secret is set — its value is what Railway needs as `TRIGGER_TELEGRAM_WEBHOOK_SECRET` — and copy the endpoint's **Webhook URL**.
4. **Railway (vars + deploy).** Set `DATABASE_URL`, `TELEGRAM_WEBHOOK_SECRET`, `TRIGGER_TELEGRAM_WEBHOOK_URL` (step 3), `TRIGGER_TELEGRAM_WEBHOOK_SECRET` (step 3), and `TRIGGER_SECRET_KEY` (keep the existing Railway production value — never overwrite it with the local one). Deploy the Hono service.
5. **Smoke-test the gate without switching Telegram.** With a known Telegram user id: (a) no link row → `curl -X POST https://<railway>/telegram/webhook -H "x-telegram-bot-api-secret-token: $TELEGRAM_WEBHOOK_SECRET" -d '{"update_id":1,"message":{"message_id":1,"date":0,"text":"hi","from":{"id":<id>,"is_bot":false,"first_name":"T"},"chat":{"id":<id>,"type":"private"}}}'` returns `{"ok":true,"linking":true}` and the link task posts the connect link/code to that chat; (b) insert a `channel_identifiers` row for the test id, repeat, and expect `{"ok":true,"forwarded":true}` with the reply arriving in Telegram.
6. **Switch the Telegram webhook (last, right after the Trigger deploy).** Direct deliveries have no `clerk_user_id` to key a session on, so do not leave a gap between steps 3 and 6:

   ```bash
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -d "url=https://<railway>/telegram/webhook" \
     -d "secret_token=$TELEGRAM_WEBHOOK_SECRET" \
     -d 'allowed_updates=["message"]' \
     -d "drop_pending_updates=true"
   ```

7. **Verify.** `getWebhookInfo` shows the Railway URL and no `last_error_message`; send the bot a message from an unlinked account and approve the Clerk device flow with Google — the bot replies "Connected", and the next message reaches the agent with its conversation and sandbox scoped to that Clerk user.

### Webhook security notes

- The gate's two secrets are independent: compromising the Telegram→Railway secret does not let a caller forge a Clerk user id at Trigger, and vice versa. Rotate by registering the new value on both sides together (for the Trigger secret: endpoint Settings tab, then update Railway `TRIGGER_TELEGRAM_WEBHOOK_SECRET`; for the Telegram secret: update Railway, then re-run `setWebhook`).
- The `clerk_user_id` attached to forwarded updates is only trusted because Trigger verifies the endpoint secret on every delivery: never expose `TRIGGER_TELEGRAM_WEBHOOK_SECRET` or the Trigger webhook URL beyond Railway.
- Do not move any secret into a URL as a query parameter: it would be stored by Telegram, served back by `getWebhookInfo` to anyone holding the bot token, and written into proxy and access logs along the path. Keep it in the header, where Telegram puts it.
## Stack

TypeScript · Node.js 22+ · [Hono](https://hono.dev) · [Trigger.dev](https://trigger.dev) (`chat.agent`, webhooks) · [Vercel AI SDK](https://ai-sdk.dev) · [Firecrawl](https://firecrawl.dev) · Zod