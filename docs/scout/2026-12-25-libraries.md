# Scout: libraries — 2026-12-25 (NEVR-1309)

**Window**: W0 `2026-12-24T01:03:59Z` → W1 `2026-12-25T01:03:58Z`.
**Census base**: `origin/main @ 347a8a5a` — main moved past `e875dea0` (7 in-window merges, all auth/gateway features, no fold vehicle, no dependency-pin change; census re-pinned per the default-branch law). 17 manifests, **180 external names (93 live / 87 dead-only)** — +3 live names vs the 12-24 census (the auth/gateway merges).
**Branch**: `scout/2026-12-25-libraries` off `origin/dev @ 5d85a305`.
**Vehicles**: **#587** (the 12-24 fold-chain rider, NEVR-1296) OPEN + MERGEABLE, **untouched since 12-24T04:17Z — day 10**; queue **107 open** (83 main / 20 dev / 2 agent / 1 effect/v4 / 1 workerd); review motion: 4 PRs carry bot comments (#600, #592, #587, #557 — all coderabbitai), **zero approvals**; #562 (weekly deps) stale since 12-23T01:46Z.

## Headlines

1. **effect's home moved — `Effect-TS/effect`.** The effect-lang era ended inside this window: `effect-lang/effect` 404s from `gh api`, GraphQL, a logged-out browser, and anonymous `git ls-remote` — no redirect. Org forensics: `effect-lang` (created 2025-10-10) still exists but is **empty** (zero visible repos); `Effect-TS` (created 2021-01-19, 18,039★) is the original home the repo returned to. The registry-is-truth law's strongest datapoint yet: **npm's `repository` field has pointed at `Effect-TS` since at least 4.1.7 (11-27)** — the field pre-declared the move weeks before the URL settled.
2. **The next effect train is open and declares minor.** PR **#12261 "Version Packages"** (open, updated 12-25T00:28Z) + PR **#11339 "Release queue: minor"** (open) — the train-resolution law gains a pre-tag input: **version intent is now observable before tag-day, and it says the next release is a minor (4.3.0)**. 22 in-window commits on main: a PubSub/Queue/Pool correctness burst (#12344/#12343/#12336/#12338/#12346/#12333), Stream.catchCause (#12360), SQLite param-binding fix (#12243), resumable CSV (#12236), **infinite queries derived from HttpApi endpoints + RPCs (#12299, merged — directly relevant to our HttpApi surface)**, sql-pg SCRAM channel binding (#12412, open), NodeSocketServer (#12416). No tag: **4.2.2 stands**.
3. **Four live-pin movers — one rider.** `@agentclientprotocol/sdk` 2.16.0→**2.16.1** (12-24 11:43; safe-integer request IDs on the unstable-v2 line), `@hono/node-server` 2.1.13→**2.2.0** (12-24; Node 20 EOL — needs 22.12+, *no API/behavior change*, inert under Bun), `croner` 11.2.0→**11.2.1** (12-24; internal clean-up), apps/web `vite` 8.4.5→**8.4.6** (12-24; asset inline-policy cache + bundled-dev update-loss fixes). **`vite 8.5.0-beta.0` (12-24 11:09) opens the 8.5 line** — watch, don't ride.
4. **No security motion in-window.** npm's advisory stream shows nothing updated past 12-23 — zero advisories touching the 93 live names. The bulk advisory endpoint is still 400 (day 3); the listing endpoint (`gh api 'advisories?ecosystem=npm'`) is the working fallback. GHSA-fchq-xxfc-3c5m (hono Lambda Host-header) finally surfaced — indexed-late again; the four 12-22 release-notes-first GHSAs (hono mw99/fp85/c3fr, nodemailer ppgq) are still dark (day 3). GHSA-q747-mqgr-4gh7 (better-auth unverified phone claim) closes at 1.7.32 — already the rider's row 1.

## In-window movers (live pins) — the rider

| name | main pin | → | published | license | content / risk |
|---|---|---|---|---|---|
| `@agentclientprotocol/sdk` | 2.16.0 (root, api) | 2.16.1 | 12-24 11:48 | Apache-2.0 | limit numeric request IDs to safe integers (unstable-v2); SDK repo release 12-24 11:43. Patch, no risk. |
| `@hono/node-server` | 2.1.13 (root) | 2.2.0 | 12-24 12:43 | MIT | Node 20 no longer supported — needs Node 22.12+; **no API/behavior change**; we run Bun (BunHttpServer) → inert. |
| `croner` | 11.2.0 (root) | 11.2.1 | 12-24 21:39 | MIT | internal clean-up, no behavior change. |
| `vite` (apps/web) | 8.4.5 | 8.4.6 | 12-24 05:15 | MIT | asset/inline-policy caching + bundled-dev update-loss fixes. 8.5.0-beta.0 opens the next line — NOT a rider. |

Dead-lane in-window, **excluded**: `@hookform/resolvers` 7.0.27/28/29 (three publishes) — only `apps/stellarc-ui` pins it (5.9.1); dead lane, no action. Dead-lane pins otherwise unchanged (tiptap 3.35.3, lucide 1.53.0, react 19.3.0, TS 7.0.2 — all 12-18-era stale).

## Standing watches (re-checked)

| name | what | version / date | license | mat. | verdict | why it matters for Stellarc |
|---|---|---|---|---|---|---|
| `effect` | Effect v4 core @ `Effect-TS/effect` | 4.2.2 (12-23); no tag in-window; 22 commits | MIT | 5 | **ADOPT** | the strangler's backbone; the suite (4.2.2 ×2 manifests) rides #587; train #12261 + release-queue #11339 arm the next minor |
| `@effect/atom-react` | the atom state lane | 4.2.2 (12-23) | MIT | 3 | WATCH | atom batch fixes #12324/#12410 open at the new home; `@effect/atom` + `@effect/ui` still unpublished (404 on npm) |
| `bun` | Bun runtime @ oven-sh/bun (97,513★) | 1.5.0 (12-19); no 1.5.1 tag; canary `20261224.1` | MIT | 5 | ADOPT | NEVR-1215 rides; 0 in-window default-branch commits (pushed_at 12-25T00:59 is branch-work, not trunk) |
| `@agentclientprotocol/sdk` | Agent Client Protocol @ `agentclientprotocol/typescript-sdk` (278★) | **2.16.1 (12-24)** | Apache-2.0 | 4 | **ADOPT** | the BYO-agent wire (ADR 0011); in-window mover → rider; 2.17 + schema v2.0.0-beta.10 unfired |
| `@modelcontextprotocol/sdk` | MCP TS SDK | v2.6.0 (12-17, repo-tag side; npm `latest` still 1.32.3) | MIT | 4 | WATCH | quiet — 0 in-window commits; the 2.x line ships as GitHub releases only |
| `@tanstack/db` | reactive query cache over collections | 1.0.0-rc.1.10 (12-16); 1 in-window commit | MIT | 3 | WATCH | the standing gate: hold until 1.0 GA + a live sync source |
| `@rocicorp/zero` | sync engine @ rocicorp/mono | 1.13.0 (12-11); canary `1.14.0-canary.7`; 0 in-window commits | Apache-2.0 | 4 | WATCH | sync-lane candidate; quiet week; the repo slug reads from npm's repository field |
| `better-auth` | auth stack | 1.7.32 (12-23, rides #587); beta 1.8.0-beta.13 | MIT | 4 | ADOPT | row 1 of #587; GHSA-q747-mqgr-4gh7 closes at 1.7.32; 0 in-window commits |
| `@sentry/node` + `@sentry/effect` | observability | both 11.29.0 (12-21) | MIT | 4 | WATCH | stable promotion landed; 0 in-window commits (the 37-unreleased-trunk burst stalled) |
| `typescript` | the compiler | 7.1.2 (12-17); next 7.2.0-dev.20261217.1 | Apache-2.0 | 5 | ADOPT | pin is current; the 7.2 dailies run |
| `knip` | dead-code gate | 6.58.0 (12-23, rides #587); no 6.59 | ISC | 4 | ADOPT | repo = `webpro-nl/knip` (slug correction via npm field; 12,897★) |
| `nodemailer` | mail transport | 11.1.0 (12-22) — the 11 line continues | MIT-0 | 3 | TRIAL | live pin 10.6.11; the 11 adoption is the standing weekly-vehicle row |
| `drizzle-orm` | SQL toolkit | 1.0.0-rc.6 (11-20); repo pushed 12-24T23:30 = branch-work | Apache-2.0 | 3 | WATCH | no GA; 0 trunk commits |
| `hono` | HTTP framework | 4.13.28 (12-19) | MIT | 5 | ADOPT | current; the `@hono/node-server` 2.2.0 engines floor is the only in-window motion |
| `vite` | build chain | 8.4.6 (12-24) + **8.5.0-beta.0** | MIT | 5 | ADOPT / WATCH | 8.4.6 rides; the 8.5 line opens — apps/web stays on 8.4.x until 8.5 GA |
| `react` | UI runtime | 19.3.1 (10-14); canary 12-21 | MIT | 5 | ADOPT | pin current, quiet |
| `@playwright/test` | e2e | 1.66.1; next 1.67.0-alpha-2026-12-24 | Apache-2.0 | 5 | WATCH | the 1.67 line forming on the alpha tag |
| `recharts` | charts | 3.11.3 (11-29); 11 in-window commits | MIT | 4 | WATCH | 3.12 forming — active trunk, quiet npm |
| `jazz-tools` | local-first framework @ garden-co/jazz | 2.0.0-beta.11 (12-17); **24 in-window commits** | MIT | 2 | REJECT | beta cadence + 2.0 churn; standing rejection holds; repo slug resolved from npm field |
| `@electric-sql/client` | sync (read path) | 1.5.28 (09-09) matches pin | Apache-2.0 | 4 | ADOPT | NEVR-335 executing; quiet week (pushed 12-22) |
| `@livestore/livestore` | event-sourced reactive store | 0.5.1 (11-23) | Apache-2.0 | 3 | WATCH | quiet |
| `virtua` | virtualization | 0.56.1 (12-18) | MIT | 3 | WATCH | quiet; `inokawa/virtua` (3,785★) — slug correction |
| `@dnd-kit/core` | drag-and-drop | 6.3.1 (**2024-12-05 — two years stale**) | MIT | 2 | REJECT | no release in 24 months; the house alternative (pragmatic-dnd) stands |
| `@a2a-js/sdk` | agent-to-agent protocol | 1.3.0 (09-29); quiet | Apache-2.0 | 2 | WATCH | `a2aproject/a2a-js` (667★); nothing firing |
| `@automerge/automerge-repo` | CRDT repo layer | 3.0.0 (12-18) | — | 3 | WATCH | the core `automerge` npm `latest` is frozen at 2.0.0-alpha.3 (2022) — the 3.x line lives here only |
| `@tiptap/core` / `@blocknote/core` / `prosemirror-view` | editors | 3.35.3 (12-18) / 0.59.0 (12-22) / 1.45.0 (12-22) | MIT / MPL-2.0 / MIT | 3 | WATCH | dead-lane pins (stellarc-ui); no live-pin motion |

## Not riders

- `@hookform/resolvers` 7.0.27/28/29 — dead-lane only (see above).
- `turbo` 2.11.17 + canary 2.11.18-canary.3; `tailwindcss`/`@tailwindcss/vite` 4.3.5 (11-06) — quiet.
- `@aws-sdk/client-s3` 3.1196.0 pin current; no publish in-window.
- `streamdown` 2.8.4 (12-22) — previous window, no pin, external texture.
- `lucide-react` 1.95.0 → 1.96.0 already rides #587 (the 12-24 set).

## Proposals

**1. ADOPT — merge-time rider refresh on #587.** Add the four in-window rows (ACP 2.16.1, `@hono/node-server` 2.2.0, croner 11.2.1, apps/web vite 8.4.6) to the standing 12-24 set; re-derive the registry triples for the names moved again; exclude the dead-lane. The vehicle: #587 (NEVR-1296), open + mergeable, untouched for 10 days — the refresh lands as a push to that branch, not a new PR. Fold-time: re-derive against whatever main head is live. **Ready-to-file brief posted as an issue comment.**

**2. RECORD — laws.**
- *Registry-is-truth extension*: the canonical repo slug is npm's `repository` field; GitHub redirects are not durable. `effect-lang/*` died with no redirect while the field had pointed at `Effect-TS` since 11-27 — pre-declared by weeks.
- *Slug-probe law*: never guess a repo slug — resolve it from the registry first. Three self-corrections this run (`inokva`→`inokawa`, `webpro-org`→`webpro-nl`, `a2a-projects`→`a2aproject`) plus the ACP SDK's real home (`agentclientprotocol/typescript-sdk`). Retro-explains the flaky zero/jazz 404s prior runs recorded.
- *Release-queue signal*: train PR + "Release queue: minor" (#12261 + #11339) give pre-tag version intent — the train-resolution law's new input.
- *Advisory indexing lag*: updated_at ≠ indexed_at; fchq-xxfc-3c5m surfaced day 3+ late, the four 12-22 GHSAs still dark day 3; the bulk endpoint is broken day 3 — use the listing endpoint.
- *Queue latency*: #587 day 10, 4 bot-commented PRs, zero approvals — the fold chain's vehicle queue is drifting; the weekly vehicle (#562) is stale 2 days.

**3. RE-ARM — watches.** effect **4.3.0** (minor; armed load: #12261 train, #11339 release queue, #12289 sql-pg retry OPEN, #12412 sql-pg SCRAM OPEN, #12324/#12410 atom batch fixes OPEN; content preview = PubSub/Queue/Pool burst + #12299 infinite queries). Bun 1.5.1. ACP 2.17 + schema beta→GA. MCP 2.7. TanStack db rc.1.11→1.0. Zero 1.14. better-auth 1.8 GA. TS 7.2 dailies→beta. Playwright 1.67. Knip 6.59. Nodemailer 11.2. Drizzle 1.0 GA. Vite 8.5 GA. Sentry 11.30. Recharts 3.12.

## Method & verification

- npm registry: full packuments for 202 names (the 180-name census + standing-watch probes + the corrected-slug set) — dist-tags, latest publish times, in-window publishes, licenses; dist-tags re-probed fresh for the anomalous reads (MCP's `latest`=1.32.3 confirmed; automerge-repo 3.0.0 confirmed).
- GitHub: `gh api` for repo health, releases, PRs (queue, #587 state, the effect train + armed PRs #12289–#12299 with merged/superseded/deleted dispositions); `advisories?ecosystem=npm` listing for the security sweep.
- The 404 forensics: `gh api` + GraphQL + logged-out browser + anonymous `git ls-remote` — the old slug is dead from every seat; the move resolved via the registry's `repository` fields.
- Census recomputed twice from `git ls-tree origin/main` (17 manifests, 180 external, 93 live / 87 dead).
- Every version/date/license above is read from the primary source in this window; nothing is carried forward unprobed.

## INDEX budget

22 rows re-dated (effect 4.x, opentelemetry, Bun, db, ACP, Zero, drizzle, jazz, LiveStore, hono, TS, sentry ×2, better-auth, electric, atom-react, bulk-advisory, the 12-24 rider row, train-resolution law, default-branch law, armed-load row, knip gate, apps/web toolchain fold) + 3 new rows (Effect-TS home + slug-probe law; vite 8.5 line; the 12-25 rider row).
