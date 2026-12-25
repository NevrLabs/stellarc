# STELLARC HANDOVER — read this first

You are taking over the Stellarc gateway + console work. Everything below is verified fact, not plan.

## Live state (as of handover)

| Endpoint | Status |
|---|---|
| https://stellarc.app/mcp | 401 RFC-8707 challenge (gateway healthy) |
| https://stellarc.app/ | 200 — Linear-dark console shell (vanilla JS, temporary) |
| https://auth.stellarc.app/health | 200 {"status":"ready"} (prod issuer) |
| https://stellarc.nevr.cloud/mcp | 401 challenge (staging gateway) |
| https://stellarc-auth.nevr.cloud/health | 200 (staging issuer) |
| Maple OTel | BOTH sources healthy: `stellarc-gateway-prod` (src_ywt7Y4qgdVaG6EiSUFW5Ff), `stellarc-gateway-staging` (src_jySctD1xHzk4nA3fLDcsLX) — audit logs flow worker → CF Access → maple-ingest |

## Deploy setup

- GitHub Actions `deploy.yml` on branch `feat/deploy-workerd` (open PR #563, base `effect/v4`).
- **Production** = top-level configs in `deploy/{gateway,auth}/wrangler.jsonc`, deployed on dispatch `-f environment=production` or push to main (main is currently a Rust implementation with NO common ancestor — owner said do stellarc.app first; branch reconciliation pending).
- **Staging** = `env.staging`, deployed on every push to the branch.
- CF account `423aa7be7e8c3fa6fe4100a8faab599f` (NevrLabs, since 2026-12-25). Repo secret `CLOUDFLARE_API_TOKEN` = account-owned token `stellarc-gha-deploy` (expires 2027-12-21).
- Debug helpers on main: `debug-tail.yml` (wrangler tail from Actions — THE way to read worker exceptions; the CF MCP proxy 405s the tail API and telemetry query returns 0 events) and `debug-env.yml` (dump deployed bindings).

## Open branches / PRs

- `feat/deploy-workerd` — the deploy lane, everything runs from here (PR #563 → effect/v4).
- `feat/agent-console` — product branch, PR #569: spec (`docs/spec/agent-console.md`) + slice 1 (`/dashboard/gateway` route + `/manage` fetchers in `apps/stellarc-ui`) + the new vanilla console shell (`apps/stellarc-gateway/src/console.{html,css}` — Linear-dark appbar/sidebar/content, deployed live).

## The product direction (owner's words)

Owner rejected the vanilla shell as a stopping point. Wanted, verbatim: Linear design system with the sidebar, AG-UI protocol, T3-Code-like metaharness capability, multica-like machine and agents management, composable agents. The right vehicle: **`apps/stellarc-ui`** — a full Linear-style tracker already in-repo (Radix + Tailwind v4 + TanStack Router/Query + Tiptap + Cal Sans/PaperMono). Serve it from the gateway origin (same-origin session cookies for `/manage/*`), replace console.* entirely.

Slices (spec in `docs/spec/agent-console.md`): 1 control plane ✓ (needs React-native rewrite + same-origin hosting), 2 AG-UI run streaming (SSE: RUN_STARTED → TEXT_MESSAGE/TOOL_CALL/STATE_DELTA → RUN_FINISHED), 3 machines fleet (`gw_machine`, workerd self-registration), 4 composable agents (delegation-derived agents + composer).

## Credentials (all 0600 on this host)

- `~/.config/noov/stellarc-prod-db.env` — prod owner/runtime DSNs (gc-01 db `stellarc`), STELLARC_AUTH_SECRET (prod), GATEWAY_AUTH_SECRET, OIDC client pair (`_XVDcl-WzNvwsJJK1RouEw`), owner sign-in `aisal.wardana@noovoleum.com` + password (works at auth.stellarc.app sign-in form).
- `~/.config/noov/stellarc-staging-gateway-client.env` — staging client pair (4XFOt2…), GATEWAY_AUTH_SECRET, CF Access service-token pair (client id f45bb9f4dc826e37afbd908f1b2ea5b7.access).
- `~/.config/noov/argocd-token` etc. — unrelated.
- gc-01 PG: docker `stellarc-pg`, 69.161.221.143:5432, TLS self-signed (IP-SAN). DBs: `stellarc` (prod, provisioned), `stellarc_staging` (staging, provisioned). Roles per env: `<x>_owner_prod/stage` (LOGIN owner), `gw/auth_runtime_prod/stage` (guard matrices — see `deploy/provision-runtime-roles.sql`).
- Executor (MCP proxy for CF API with full OAuth): session DEAD — refresh token rotated out (400). Re-auth Executor before any CF API work outside Actions; or do CF API calls via GitHub Actions with the repo token (proven pattern: `debug-tail.yml`, `set-otlp-headers.yml`, `debug-env.yml` on main).

## Root causes already fixed (do not re-litigate)

1. Hyperdrive ids swapped between configs (top-level gateway prod carried the STAGING id → prod read the staging DB → "Installation OIDC binding mismatch"). Prod gateway id = 2e7836a6 (gateway-prod), staging = f8083857; auth prod = 77c7d652, staging = 119cf85d.
2. Shared DB logins can NEVER pass the least-privilege guards (`assertRuntimeDatabase` / `assertAuthRuntimeDatabase`) — dedicated per-app runtime roles are mandatory (template: `deploy/provision-runtime-roles.sql`).
3. Route patterns must carry `/*` (bare-host routes 522).
4. Universal SSL covers only ONE level under the zone: auth.stellarc.app OK, auth.stellarc.nevr.cloud impossible (hence stellarc-auth.nevr.cloud).
5. Worker exceptions outside the fetch try/catch = bare workerd 1101 with no body; wrangler tail from Actions is the only working evidence channel (worker.ts diag try/catches were deployed and reverted twice — the prod exception WAS caught by handler-level catch eventually: it was bindIdentity mismatch).
6. bun/node are compute-blocked on Terminus — run builds/migrations on gc-01 via `docker run --rm --network host -v $PWD:/w -w /w oven/bun:1` (repo tarball already at gc-01:~/stellarc-prod). fxbuilder SSH relay is flaky.

## Next steps for you (in order)

1. **UI hosting**: build `apps/stellarc-ui`, serve the dist from the gateway worker (Workers Assets or inline text imports), route `/` to it, delete console.*. Kill the vanilla shell.
2. **Console pages in React**: port the vanilla shell's panels (status/agents/credentials/delegations/approvals) into stellarc-ui routes using its existing components; the fetchers exist (`src/fetchers/gateway.ts`).
3. **AG-UI**: add `@ag-ui/client` to stellarc-ui; gateway: SSE run endpoint emitting the event grammar (see spec §AG-UI); wire the existing ai-chat-bubble.
4. **Machines + composable agents**: per spec slices 3–4 (`gw_machine`, placement, derived agents).
5. Branch reconciliation: owner wants main → production. main is unrelated Rust. Propose: merge #563 → effect/v4, fast-forward or replace main with effect/v4 (owner approval needed for the history rewrite).
