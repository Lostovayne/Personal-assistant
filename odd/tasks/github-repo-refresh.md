# GitHub repo refresh — work-unit commits, remote metadata, professional README

Objective: codify work-unit commits, improve the GitHub remote (description + topics), and rewrite README.md professionally. Branch: docs/github-repo-refresh. Delivery: work-unit commits, fast-forwarded to main and pushed. Test runner: npm test / npm run build (docs-only, structural checks).

## Specs

**S1** — User request, verbatim:

> quiero que desde ahora como regla hagas work unit commit de nuestros cambios cuando abarcan una seccion o funcionalidad en vez de esperar a tener muchos cambios agrupados asi por pequeños trabajos vamos haciendo commit , tambien requiero que mejores mucho nuestro repositorio remoto  , agrega la descripcion del repo remoto en github , luego le agregas los topics correspondientes a lo que usamos en este proyecto , una vez listo eso trabajas en el readme mejorandolo a un nivel profesional

## Tasks

| ID | Specs | Route | Commit | State |
| --- | --- | --- | --- | --- |
| T1 | S1 | inline: work-unit commit rule in AGENTS.md | pending | pending |
| T2 | S1 | inline: GitHub description + topics via gh | n/a (remote metadata) | pending |
| T3 | S1 | inline: professional README rewrite, preserving verified Telegram/webhook facts | pending | pending |
| T4 | S1 | inline: verify (build/test/routes/readback), commit per unit, push to main | pending | pending |

## Log

- L1: User request above (S1), 2026-12-14. Preserve pre-existing unrelated WIP (package.json @daytona/sdk + scripts/daytona-hello.ts): never staged in these commits.
