# Telegram ↔ Clerk identity linking

Objective: Gate the Telegram agent behind Clerk identity via the prepared `channel_identifiers` table — linked Telegram senders are forwarded by Hono to Trigger with their Clerk user ID attached; strangers get a Clerk device-authorization connect reply and a Trigger task saves the link row on approval; conversation and sandbox are scoped to the Clerk user. Private chats only. No deploy, no Telegram webhook switch in this feature.
Branch: `feat/telegram-clerk-identity` · Delivery: work-unit commits per section (project AGENTS.md standing rule), no push/PR. Test runner: `npm test` (tsx --test), `npm run build` (tsc), Hono CLI.

## Specs

- S1: "Telegram should hit a Hono route first, not Trigger directly. Hono looks up the sender's Telegram ID in the database. If it's there, it forwards the message to the Trigger webhook with their Clerk user ID attached. If not, the agent doesn't run."
- S2: "Strangers get a "Connect your account" reply with a Clerk link and a short code, using Clerk's device authorization flow. Create the OAuth app with the Clerk CLI."
- S3: "They open it, sign in with Google and approve."
- S4: "A Trigger.dev task waits for the approval and saves the row: Telegram user 1234 belongs to Clerk user_abc."
- S5: "After that, their conversation and sandbox are scoped to their Clerk user."
- S6: "Private chats only. Don't deploy or change the Telegram webhook yet. When you're done, tell me every environment variable Railway and Trigger need, and the order to deploy and switch the webhook over without breaking the bot."
- S7 (context): "Right now our Telegram webhook lets anyone talk to the agent, and everyone shares the same history and sandbox." / "We prepared @src/db/schema.ts with a `channel_identifiers` table to fix this." (Actual path in repo: `src/schema.ts`, DB pool in `src/db.ts`.)

## Tasks

- T1 Research (Clerk device flow, Trigger channels/run surface, Hono gate) + this doc + branch — inline — done
- T2 Schema hardening (unique platform+external_user_id) + DB lookup/upsert helpers + tests — inline — done (RED module-not-found → GREEN 6/6 in tests/identity.test.ts)
- T3 Hono gate route: verify Telegram secret, private-only, lookup, forward linked with clerk_user_id + Trigger secret header, stranger triggers link task — inline — done (tests/telegram-gate.test.ts 11/11; build + check:routes pass)
- T4 Trigger link task: device authorization, connect message, durable poll, token verify, save row, connected message + tests — inline — done (tests/clerk-link.test.ts 9/9; build passes)
- T5 Channel scoping: clerk_user_id on update type, session key, bind/surface, private-only inbound, per-turn scoped sandbox tools in run() — inline — done (tests/telegram-clerk-scope.test.ts)
- T6 Daytona owner scoping in createSandboxTools + tests — inline — done (tests/daytona-owner-scope.test.ts 6/6, existing daytona tests still pass)
- T7 Create Clerk OAuth app via Clerk CLI (device_authorization_grant_enabled, public, openid/profile/email, consent on) — inline — done: oa_3Nd4IbcuMlln3S2UO9IfDv95lD1 in dev instance ins_3Ncdnxc5oTFS2T3V6w4Q9QRBtmK (client public, device grant on; redirect_uris omitted - API rejects empty string; client_id in local .env as CLERK_OAUTH_CLIENT_ID)
- T8 Docs: README flow/env/deploy order, .env.example — inline — done (gate architecture, Railway vs Trigger env split, 7-step deploy order with webhook switch last)
- T9 Full verification: npm test, build, Hono CLI route checks — inline

## Log

- L1 (user, verbatim images): "Right now our Telegram webhook lets anyone talk to the agent, and everyone shares the same history and sandbox. We prepared @src/db/schema.ts with a `channel_identifiers` table to fix this. Here's the flow I want: - Telegram should hit a Hono route first, not Trigger directly. Hono looks up the sender's Telegram ID in the database. If it's there, it forwards the message to the Trigger webhook with their Clerk user ID attached. If not, the agent doesn't run. - Strangers get a "Connect your account" reply with a Clerk link and a short code, using Clerk's device authorization flow. Create the OAuth app with the Clerk CLI. - They open it, sign in with Google and approve. - A Trigger.dev task waits for the approval and saves the row: Telegram user 1234 belongs to Clerk user_abc. - After that, their conversation and sandbox are scoped to their Clerk user. Private chats only. Don't deploy or change the Telegram webhook yet. When you're done, tell me every environment variable Railway and Trigger need, and the order to deploy and switch the webhook over without breaking the bot. Use the Clerk, Trigger, AI SDK, Hono, Neon and Firecrawl skills to research."
- L2 Research evidence: Clerk POST /oauth/device_authorization (public client, client_id, scope) → device_code/user_code/verification_uri_complete/expires_in=600/interval=5; poll POST /oauth/token grant_type=urn:ietf:params:oauth:grant-type:device_code (authorization_pending/slow_down/access_denied/expired_token); verify via POST https://api.clerk.com/oauth_applications/access_tokens/verify with CLERK_SECRET_KEY. FAPI URL = base64-decode publishable key suffix. OAuth app create body includes device_authorization_grant_enabled + public + scopes + consent_screen_enabled (clerk api ls /oauth_applications). Zero OAuth apps exist yet; CLI logged in + linked (app_3NcdntQCNlO4jZsAUiXM6lXVzTX, dev ins_3Ncdnxc5oTFS2T3V6w4Q9QRBtmK, prod not configured). Trigger: channel key is string template {event.…}; surface() merges into run() channel; per-turn tools can be rebuilt in run(). wait.for({seconds}) durably pauses tasks. Webhook URL is copied from Trigger dashboard Webhooks page (per environment), so Railway gets it as env var.
- L3 T2 done: uniqueIndex on (platform, external_user_id) replaces plain index; src/identity.ts exports ChannelIdentifierStore with createDrizzleChannelStore (select + insert onConflictDoUpdate) and createMemoryChannelStore for tests. Committed with prepared schema/db/drizzle config/deps.
- L4 T3 done: POST /telegram/webhook (401 on bad TELEGRAM_WEBHOOK_SECRET, timing-safe compare); src/telegram-gate.ts handleTelegramWebhook forwards linked senders to TRIGGER_TELEGRAM_WEBHOOK_URL with clerk_user_id attached + TRIGGER_TELEGRAM_WEBHOOK_SECRET header, strangers trigger clerk-link-telegram (idempotencyKeyTTL 15m), non-private/no-sender ignored 200, forward/link failures 502 for Telegram retry.
- L5 T4+T7 done: src/trigger/clerk-link.ts task clerk-link-telegram (device request -> Telegram connect message -> wait.for poll -> verify/resolve user id -> upsert row -> Connected message; denied/expired notify + exit; already-linked no-op). OAuth app created via CLI in dev instance; production instance not configured (deploy order in final report must create/init it there too).
- L6 T5+T6 done: session key {event.clerk_user_id} (SDK normalizes to {body.clerk_user_id}); bind/surface carry clerkUserId; parseTelegramInbound drops non-private; run() builds per-turn owner-scoped sandbox tools from channel.clerkUserId; sandboxCreate names pa-<clerkUserId>-..., withSandbox/list refuse other owners sandboxes. Suites so far 50/50.
- L7 T8 done.
- Next: T9 full verification (npm test, build, Hono CLI routes/diff), final Engram mirror + session save.
