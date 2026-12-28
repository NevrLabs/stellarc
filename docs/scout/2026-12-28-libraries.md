# Scout: libraries — 2026-12-28 (NEVR-1350)

**Window**: W0 `2026-12-25T01:03:58Z` → W1 `2026-12-28T01:03:56Z` (72h — the 12-26 and 12-27 beats ran design and competitors, so this window is triple-length).

**Census base**: `origin/main @ 369df69f` — main moved past `347a8a5a` (the 12-25 base) on **51 in-window merges** (213 commits): the kaneo-sql strangler chain (#607–#618) and the auth catalog wave (#620–#651). Census re-pinned per the default-branch law: 17 manifests, **178 external names (91 live / 87 dead-only)** — **−2 live names vs 12-25 (93/87/180)**, the fold era's first live-name removals: root dropped `drizzle-orm 0.45.4` + `@better-auth/drizzle-adapter 1.7.31` (the kaneo-sql exit; auth + persistence now ride `@effect/sql-pg 4.2.1`).

**Branch**: `scout/2026-12-28-libraries` off `origin/dev @ 0e7dbb6d`.

**Vehicles**: **#587** (the fold-chain rider, NEVR-1296/1311) OPEN + **DIRTY** — `mergeable_state=dirty` against main @ 369df69f (the 51 in-window merges rewrote the very files the rider touches), untouched since 12-25T02:32Z (day 3), 235+/138− over 7 files, **0 approvals**; **#562** (the weekly deps vehicle) stale since 12-23 (day 5) — every pin it stages has since moved; queue **116 open** (91 main / 21 dev / 1 deploy-workerd / 1 effect/v4 / 2 agent) with **zero approvals and zero changes-requested** (search-verified: `review:approved` → 0, `review:changes_requested` → 0).

## Headlines

1. **drizzle exits the live census.** The kaneo-sql chain finished in-window: root no longer pins `drizzle-orm` or `@better-auth/drizzle-adapter`; the better-auth store and the kaneo tables ride `@effect/sql-pg` now. Upstream is a dead lane for Stellarc: 0.45.4 stands (since 11-13), the 1.0 line last tagged `1.0.0-rc.6` 11-20, 0 in-window trunk commits (pushed_at 12-25 = branch work; the pushed_at≠trunk law holds), and the 1.0 Effect-integration dist-tags (`effect`, `effect3`, `drizzle-effect`, `effect-validator`) are moot for us. The exit is done; drizzle drops to dead-lane watch only.

2. **hono 5 is npm latest, patching weekly; the 4 line is frozen.** `5.0.6` (12-26 04:10Z) — the third 5.x patch inside the window (5.0.4 12-21, 5.0.5 12-22); v5 GA'd 12-08. The 4 line's last tag is `4.13.28` (12-22, dual-tagged with 5.0.5) and it is security-only until 2027-04. v5 is ESM-only (inert for us — root is `"type": "module"`), roughly half the size, **runtime adapters split out** (`@hono/bun` 1.0.3), `defineHandler()`, JSX Signals, agent-first tooling (Hono CLI 1.0, starter templates, skills). Our surface, grep-verified: **293 import sites** — `hono/http-exception` 147, `hono` 60, `hono/client` 41, `hono-openapi` 39 (needs 1.6.1→1.7.0 with the major), `hono/bun` 2 (the adapter split), factory/ws/cors 4. **The weekly vehicle #562 already stages the v5 major** (hono 5.0.3 + `@hono/bun` 1.0.2 + hono-openapi 1.6.1) and went stale before review. A migration-treatment major, never a rider row.

3. **The effect 4.3.0 minor is readable in the open train — it is the UI kit's minor.** Train **#12261 "Version Packages"** (open, updated 12-27T01:13Z) + **#11339 "Release queue: minor"** (open, updated 12-27T01:10Z): the changesets declare the content — `create-effect-ui`, `combobox-enter-release`, `controlled-field-reset-composition`, `calendar-step-button-focus`, `agui-unique-message-ids`, `atom-batch-remount` + `atom-batch-stale-read` (the #12324 fix, **merged 12-27T00:45Z**), plus correctness: `cookies-expires-utc`, `cookies-max-age-overflow`, `context-merge-no-copy`/`-shared-base`, `cloudflare-host-runtimes`, `cluster-defecting-entity-stall`, `channel-run-into-pubsub-array-void`. 24 in-window commits (Menu submenu focus #12411, popup/Dialog outside-press #12435, **VirtualList scroll-cost independent of list length #12472**, Markdown positions + reference links, PubSub/FiberSet/FiberMap close fixes, two reverts). #12410 (second atom fix) and #12412 (sql-pg SCRAM channel binding) still open. No tag: **4.2.2 stands** (repo 18,063★, pushed 12-28T00:22Z). Suite scope at 4.2.2 = **47 packages**: the v4 renumbering now covers `ai-*` (openai, anthropic, openrouter, bedrock, cloudflare, openai-compat, typesafe), `chat-*` (slack, discord, teams, telegram, whatsapp), 12 `sql-*` adapters (incl. `sql-sqlite-react-native`), `atom-{react,solid,vue}`, `ui-{native,opentui,devtools}`, `platform-{bun,node,deno,cloudflare,browser}` — `@effect/atom` and `@effect/ui` themselves still 404, the core names unpublished while their bindings ship. For Stellarc: `chat-*` is the future notification/agent-channel surface; `ui-native` + `atom-react` is the Effect-native UI lane the cross-platform-ui beat should pick up.

4. **The rider went dirty — the fold chain needs a rebase before its next push.** #587 is 51 merges behind main and `mergeable_state=dirty`; the auth-catalog + kaneo-sql wave rewrote `package.json`/`bun.lock` and the root deps the rider touches. The 12-28 refresh brief therefore leads with re-derive-then-refresh. Queue context: 116 open PRs, zero approvals, zero changes-requested — the review gate, not the pin flow, is the fold chain's real bottleneck.

5. **Security: quiet; the npm bulk advisory endpoint is broken (day 4+).** The listing endpoint's page 1 (sorted published desc) tops out at 12-23 — nothing in-window touching any of the 91 live names. The bulk endpoint (POST `/-/npm/v1/security/advisories/bulk`) still 400s "Invalid request payload input" on every payload including single-pair probes, broken since ~12-24. Fallback held: `gh api advisories` listing + per-GHSA probes.

## In-window movers (live pins) — the rider

| pin | location | from → to | published | content | verdict |
|---|---|---|---|---|---|
| `postgres` | root + apps/stellarc-gateway | 4.3.0 → **4.4.0** | 12-26 | `cancel()` on a transaction's `sql`/reserved connection cancels every unfinished query; `target_session_attrs: any` (libpq parity + PGTARGETSESSIONATTRS override); v3.4.12 same-day (SCRAM off the event loop, unterminated-name hardening) | ADOPT — rider row |
| `knip` | root devDeps | 6.58.0 → **6.59.0** | 12-27 | 6.58: Rolldown/Danger `--config` flags, JSONC rc parsing; 6.59: Next.js client-only/server-only ignore, Tauri/Stencil `--config`, Tauri hook working dirs | ADOPT — rider row |
| `@fontsource-variable/geist` + `geist-mono` | apps/web | 5.3.1 → **6.0.1** | 6.0.0 12-25, 6.0.1 12-27 | the v6 font-packaging major + a two-day patch; self-hosted variable fonts, no runtime surface beyond the CSS import | ADOPT — rider row |
| `nodemailer` (target line) | root | 10.6.11 → **11.4.1** | 11.2.0/11.2.1 12-25, 11.3.0/11.3.1/11.4.0 12-26, 11.4.1 12-27 | the 11 major's post-GA patch run — six publishes in three days; the address-parser rewrite (a value is an address only when whole) is the reason we want it: `@kaneo/email` sends to user-entered invite addresses | ADOPT — weekly vehicle (#562 refresh), migration treatment |
| `hono` (target line) | root (holds 4.13.28) | 5.0.3 → **5.0.6** | 12-26 | patches on the v5 line; GA 12-08 | ADOPT via #562 refresh — headline 2 |

Root `effect`/`@effect/platform-bun`/`@effect/sql-pg` sit at 4.2.1 on main; the rider's 4.2.2 bump is still unmerged — no new effect npm publish to chase (4.2.2 is current).

## Standing watches (re-checked)

| item | npm latest (date) | repo signal | note |
|---|---|---|---|
| effect | 4.2.2 (12-23) | Effect-TS/effect 18,063★, pushed 12-28T00:22Z | train armed for 4.3.0 — headline 3 |
| Bun | 1.5.0 (12-18) | oven-sh/bun 97,597★, pushed 12-28T00:39Z = branch work | no 1.5.1; NEVR-1215 rides 1.5.0 |
| ACP | 2.16.1 (12-24) | agentclientprotocol/typescript-sdk 279★, pushed 12-26T13:13Z | no 2.17; watch carries |
| MCP | `@modelcontextprotocol/sdk` 1.32.3 (12-17); **2.x on npm**: `@modelcontextprotocol/server` 2.6.0 (12-17) | modelcontextprotocol, pushed 12-24T16:11Z | correction to the 12-25 record: the 2.x line ships on npm as `server` + `server-legacy`, not releases-only; the SDK rename is the actual 2.x migration surface |
| @tanstack/db | rc.1.10 (12-16) | TanStack/db 4,021★, pushed 12-26T19:06Z | no release; 1.0 GA watch |
| Zero | 1.13.0 (12-11); canary 1.14.0-canary.7 (12-23) | rocicorp/zero | quiet |
| better-auth | 1.7.32 (12-23); 1.8.0-beta.13 (12-07) | 31,237★, pushed 12-27T04:14Z | no release in-window; 1.8 GA watch |
| @sentry/node + @sentry/effect | 11.29.0 (12-21) | — | quiet, 0 in-window publishes |
| TypeScript | 7.1.2 (12-17) | — | **the 7.2.0-dev dailies stalled at 12-17 — 11 days, the first dailies gap on record** |
| vite | 8.4.6 (12-24); 8.5.0-beta.0 (12-24) | — | no new beta in-window; 8.4.6 rides #587 |
| vitest | 5.1.2 (11-25); 5.2.0-beta.3 (12-16) | — | quiet |
| recharts | 3.11.3 (11-29) | recharts/recharts 27,979★, pushed 12-27 | **40 in-window trunk commits — 3.12 forming hard**; decision parked at the apps/web chart surface |
| jazz-tools | 2.0.0-beta.11 (12-17) | jazz-tools | burst collapsed 24→3 in-window commits; REJECT holds |
| @electric-sql/client | 1.5.28 (09-09) | electric-sql, pushed 12-22 | 0 in-window commits; NEVR-335 executing |
| @livestore/livestore | 0.5.1 (11-23) | livestorejs | quiet |
| virtua | 0.56.1 (12-18) | inokawa/virtua | quiet |
| @automerge/automerge-repo | 3.0.0 (12-18) | — | GA'd pre-window; quiet |
| @tiptap/* | 3.35.3 (12-18); blocknote 0.59.0 (12-22) | — | dead-lane pins (stellarc-ui); prosemirror-view 1.46.0 (12-27) unpinned |
| @a2a-js/sdk | 1.3.0 (09-29) | — | quiet; no consumer |
| @playwright/test | 1.66.1 (12-17); 1.67.0-alpha dailies (12-25/26/27) | — | the 1.67 watch arms |

## Not riders

- Dead-lane movers (stellarc-ui only, no live pin): `@tanstack/react-query` 5.108.10 (12-25) / 5.108.11 (12-27) + devtools, `i18next` 27.2.17 (12-25), `react-i18next` 18.0.5 (12-25), `@hookform/resolvers` 7.0.30/7.0.31 (12-27).
- The radix wave: every `@radix-ui/react-*` + `radix-ui` shipped an rc burst (12-25 05:47–05:52Z), stables (12-25 21:30+), and another rc at the window edge (12-28T01:11Z) — the design beat owns it; dead-lane for libraries.
- `croner` dev-tags only (`11.2.2-dev.0/1`, 12-25) — no stable; the 11.2.1 rider row stands as-is.
- `turbo` 2.11.18-canaries (12-25) — canary line only.
- `@playwright/test` 1.67.0-alpha dailies — pre-release line, watch.

## Proposals

1. **ADOPT — the 12-28 rider refresh on #587, rebase first.** The rider is DIRTY against main @ 369df69f: re-derive onto main, then set knip 6.59.0, postgres 4.4.0 (root + gateway), `@fontsource-variable/geist` + `geist-mono` 6.0.1 (apps/web), keeping the branch's existing set (effect 4.2.2 family, better-auth 1.7.32 family, ACP 2.16.1, tanstack, aws, vite 8.4.6). Ready-to-file brief posted on this issue; Talos files.
2. **ADOPT — refresh the weekly vehicle #562 (the majors lane).** Stale five days, every staged pin moved: hono 5.0.3→5.0.6 (+ `@hono/bun` 1.0.3, hono-openapi 1.7.0), nodemailer 10.6.8→**11.4.1** (the 11 major, migration treatment), bun 1.5.0 (stays), better-auth 1.7.31→1.7.32, aws-sdk 3.1194→3.1197, octokit 5.0.7 (stays), knip 6.57→6.59. Ready-to-file brief posted on this issue; Talos files.
3. **WATCH re-arm (no vehicle).** effect 4.3.0 (the UI-kit minor — fold on tag, the changesets are the preview), ACP 2.17, MCP 2.7 + the `@modelcontextprotocol/server` rename, TanStack/db 1.0 GA, better-auth 1.8, Zero 1.14, Bun 1.5.1, hono 4-line EOL (2027-04), TS 7.2 (the dailies gap), recharts 3.12.

## Method & verification

- Census: manifest walk at `origin/main @ 369df69f` (git worktree off `origin/dev @ 0e7dbb6d`); external-pin extraction (deps/devDeps/overrides/peers/optional, `workspace:*` skipped); live/dead split + diff vs the reconstructed `347a8a5a` baseline.
- npm: 200-name universe (census ∪ standing-watch extras) packument sweep on registry.npmjs.org; in-window detection keyed on publish **time** (`t >= W0`), never version strings; every mover's pin + manifest location re-verified in-repo; octokit/hono-openapi/node-server/croner/aws-sdk re-probed for the vehicle refresh.
- GitHub: `gh api` for repos (stars, pushed_at), releases, the effect train PRs + in-window commits, the stellarc rider/queue state, and the advisory listing + bulk-endpoint probe; vehicle diffs read from #587's and #562's PR patch files.
- Platform: PR `scout(libraries): 2026-12-28` → `dev`; two ADOPT briefs posted as comments; issue → `in_review`.

## INDEX budget

34 rows re-dated + 3 new rows (the 12-28 rider-refresh row, the postgres 4.x rider row, the `@fontsource-variable/geist` row). 519 → 526 lines.
