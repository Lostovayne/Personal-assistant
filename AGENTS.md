## Hono CLI

Run `npx hono --help` first, and use the CLI instead of a dev server.

## Work-unit commits (standing rule)

Commit by completed section or functionality, not by accumulated batch:

- As soon as a section/functionality is finished and its checks pass, make ONE work-unit commit for it — do not wait for more changes to pile up.
- Each work-unit commit carries only its own files: the behavior, its tests, and its docs together. Never stage unrelated work-in-progress into it; leave pre-existing unrelated changes untouched.
- Use a Conventional Commit subject (`feat:`, `fix:`, `docs:`, `chore:`...) and never add `Co-Authored-By` or AI attribution.
- If a unit grows past roughly 400 authored changed lines, split it at a coherent behavior boundary before committing.
- Committing is not publishing: push, PR creation, and merge remain explicit user decisions unless the user asked for them.

<!-- TRIGGER.DEV SKILLS START -->
## Trigger.dev agent skills

This project has Trigger.dev agent skills installed in `.agents/skills/`. Before writing or changing Trigger.dev code (background tasks, scheduled tasks, realtime, or chat.agent AI agents), load the most relevant skill: `trigger-authoring-chat-agent`, `trigger-authoring-tasks`, `trigger-chat-agent-advanced`, `trigger-cost-savings`, `trigger-getting-started`, `trigger-realtime-and-frontend`.
<!-- TRIGGER.DEV SKILLS END -->

## Railway environment variable sync rule

Never override Railway's `TRIGGER_SECRET_KEY` with our local value when syncing environment variables via the `use-railway` skill. `TRIGGER_SECRET_KEY` is production-only and must always be excluded from sync.

## Database schema (Drizzle)

Do not use Drizzle migrations (`drizzle-kit generate` / `migrate`). Prefer `drizzle-kit push` to apply the schema in `src/schema.ts` directly to the database.
