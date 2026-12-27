# Scout: libraries — 2026-12-27 (NEVR-1336)

**Window**: W0 `2026-12-25T01:03:58Z` → W1 `2026-12-27T01:04:03Z` — **a two-day window**: the 12-26 libraries slot went unfired (12-26 carried competitors + design), so this run sweeps everything since the 12-25 libraries observation.
**Census base**: `origin/main @ 0ae89c65` — main moved past `347a8a5a` (the 12-25 pin) by **181 commits**, the auth-orgs era (#626–#641: roles, members, audit rows, instance identity) plus the node daemon's own workspace program (#643) and repo-copy task starts (#637). Census re-pinned: 17 manifests, **178 external names (91 live / 87 dead-only)** — **−2 live names: `drizzle-orm` 0.45.4 + `@better-auth/drizzle-adapter` 1.7.31 left the root manifest** (the auth rework dropped the drizzle pair).
**Branch**: `scout/2026-12-27-libraries` off `origin/dev @ 08c0895c`.
**Vehicles**: **#587** (the fold-chain rider, `agent/nevr-1296`) OPEN + **CONFLICTING** — the head carries both rider sets (the 12-24 set 12-25T01:52Z + the 12-25 set 12-25T02:30Z, both pushed by Builder IEatCodeDaily as NEVR-1296/NEVR-1311) and main's 181 commits moved past it; last touch 12-25T02:30Z, **zero approvals**; queue **113 open** (89 main / 20 dev / 1 effect/v4 / 1 feat/deploy-workerd / 2 agent-branch); review motion: 5 PRs carry comments (#647, #645 — with IEatCodeDaily replies, #600, #587, #557), **zero approvals**; #562 (the weekly vehicle, NEVR-1254) stale since 12-23T01:46Z — day 4; #644 (the 12-26 competitors scout) MERGED 12-26T19:36:36Z — dev is current through 12-26.

## Headlines

1. **The 4.3.0 train is hot but untagged — 4.2.2 stands.** `#12261 "Version Packages"` (open, updated **12-27T01:13:08Z — nine minutes before this run**) and `#11339 "Release queue: minor"` (open, updated 12-27T01:10:43Z): the pre-tag version intent is still **minor (4.3.0)** and both train PRs were touched as this run started. 24 in-window commits: the atom-batch fix **#12324 MERGED 12-27T00:45Z**, NodeSocketServer close-on-handler-end #12416 (open), SQL message-storage stream-chunk deletion #12350, `Stream.changesWithEffect` retaining skipped elements #12487, Cron spring-forward #12421, FiberSet/FiberMap closed-iteration #12431, scope-close service copying #12491. Armed load: #12289 (sql-pg retry), #12412 (SCRAM channel binding), #12410 (unbatched atom mixing) all open.
2. **The @effect UI line has a real published name: `@effect/ui-opentui@4.2.2`.** `@effect/ui` and `@effect/atom` 404 on npm because the kit ships as **ui-opentui** — registry-is-truth's third name correction (after `atom-react` and the Effect-TS home). The 12-23 4.2.2 suite version-synced the family: core, `@effect/vitest`, `@effect/platform-bun`, `@effect/opentelemetry`, `@effect/sql-pg`, `@effect/ai-openai`, `@effect/ai-anthropic`, `@effect/atom-react`, `@effect/ui-opentui` — all **4.2.2**, MIT. (`@effect/ai` 0.37.0 (07-13) is the v3-era umbrella — in v4 the AI surface lives in core's `effect/ai`, with provider adapters publishing separately.) In-window the UI lane compounded inside the monorepo: **`create-effect-ui` scaffold CLI merged (#11535)**, VirtualList scroll-cost independence (#12472), Menu/Calendar/Combobox focus fixes (#12411/#12434/#12436), MarkdownParser reference links (#12444) + Markdown block positions (#12475). ADR-0002's evaluation input is now a published component kit with scaffolding — not a promise.
3. **nodemailer's 11 major is security-driven now.** Five releases in-window (11.2.0 → 11.4.0, 34 commits): **11.3.1 (12-26) fixes GHSA-7pv9-32cg-2c45 — an SMTP connection URL that comes from a user could make nodemailer run a command; vulnerable 3.0.0–11.3.0, our live pin 10.6.11 included** (plus GHSA-hx48-g5f7-gf47 in the same release). Not user-reachable in our shape (grep-verified: no SMTP-URL surface in `@kaneo/email` or kaneo-legacy — transport config is env/operator-side), but the standing weekly-vehicle row has its driver. 11.2.0 fixed the CRAM-MD5 event-loop DoS (GHSA-6jq5-7362-344c), 11.2.1 the DKIM bare-CR signing failure, 11.4.0 reworked transport-option/URL/service combination.
4. **The advisory stream is quiet for the live census — and the lag law extends to day 5.** Zero advisories touching the 91 live names (the DB's newest npm entry is 12-23). The four 12-22 GHSAs (hono mw99/fp85/c3fr, nodemailer ppgq) **still 404 — day 5**. GHSA-7pv9-32cg-2c45 + GHSA-hx48-g5f7-gf47 are release-notes-first dark (12-26, day 1). The bulk endpoint is still 400 (day 4) — the `advisories?ecosystem=npm` listing remains the working sweep. hono's 12-22 security pair is confirmed **fixed in our pinned 4.13.28** (the v4.13.28 release body carries both GHSAs).

## In-window movers (live pins) — the rider

| name | main pin | → | published | license | content / risk |
|---|---|---|---|---|---|
| `postgres` | 4.3.0 (root, gateway) | 4.4.0 | 12-26 12:44 | Unlicense | `cancel()` on a transaction's sql / reserved connection cancels every unfinished query on it; `target_session_attrs` takes `any` as libpq; a traced query settles when empty or fails to build. Minor, no API break; the 3.4.12 backport (proto-pollution key, SCRAM off the event loop) stays 3.x-only. |
| `@fontsource-variable/geist` | 5.3.1 (apps/web) | 6.0.0 | 12-25 15:04 | OFL-1.1 | the font-files v6 catalog line — the repo added 142+50+50 font families in-window and reworked its release machinery; fonts only, no code surface. |
| `@fontsource-variable/geist-mono` | 5.3.1 (apps/web) | 6.0.0 | 12-25 15:03 | OFL-1.1 | same |

Not riders: `hono` 5.0.6 (12-26 — **HELD**; the major advances 5.0.3→5.0.6 with client-status/jsx-async-children/jsx-dom-reorder/proxy-body-GC fixes; our 4.13.28 pin already carries the 12-22 security pair; the weekly vehicle #562 carries the major); `nodemailer` 11.4.0 (the standing weekly-vehicle major row — security-driven now, see headline 3); `@types/bun` 1.5.0 (12-19 — belongs to the bun 1.5.0 runtime upgrade, NEVR-1215 on #562); `react-virtuoso` 4.18.28 (12-26 — not pinned); `croner` 11.2.2-dev.x (dev tags only; 11.2.1 already rides #587); `@playwright/test` 1.67.0-alpha-2026-12-25/26 (the 1.67 line forming on `next`); `turbo` 2.11.18-canary.4–6; `octokit` 5.0.7 (12-02 — pre-window lag, flagged, not in-window).

Dead-lane in-window, **excluded**: `@tanstack/react-query` 5.108.10 (12-25 — apps/stellarc-ui pins 5.104.1). Dead-lane pins otherwise unchanged (tiptap 3.35.3, lucide 1.53.0, react 19.3.0, TS 7.0.2 — the stellarc-ui dead lane; `@hookform/resolvers` quiet).

## Standing watches (re-checked)

| name | what | version / date | license | mat. | verdict | why it matters for Stellarc |
|---|---|---|---|---|---|---|
| `effect` | Effect v4 core @ Effect-TS/effect (18,057★) | 4.2.2 (12-23); no tag in-window; 24 commits | MIT | 5 | **ADOPT** | the strangler's backbone; 4.2.2 rides #587 (root + gateway); the 4.3.0 train is hot — both train PRs touched minutes pre-run |
| `@effect/ui-opentui` | the Effect UI kit — the real `@effect/ui` | 4.2.2 (12-23); 12+ in-window UI commits; `create-effect-ui` CLI merged | MIT | 3 | WATCH | ADR-0002's evaluation input — a published component kit + scaffolder now; the family version-syncs at tag-day |
| `@effect/atom-react` | atom state, React bindings | 4.2.2 (12-23); #12324 MERGED in-window; #12410 open | MIT | 3 | WATCH | the reactivity line; atom-batch correctness landing on the live line |
| `bun` | Bun runtime @ oven-sh/bun (97,571★) | 1.5.0 (12-18); no 1.5.1; 2 in-window trunk commits | MIT | 5 | ADOPT | NEVR-1215 rides #562; packageManager 1.4.5 + `@types/bun` 1.4.5 move with it |
| `@agentclientprotocol/sdk` | Agent Client Protocol @ agentclientprotocol/typescript-sdk (279★) | 2.16.1 (12-24, rides #587); 5 in-window commits, no release | Apache-2.0 | 4 | **ADOPT** | the BYO-agent wire (ADR 0011); schema v2.0.0-beta.9 (12-22) stands — beta.10/GA unfired; registry churn: claude-acp 0.120.2-preview.9, codex-acp 2.18.1-preview.6, grok-build 1.0.121 |
| `@modelcontextprotocol/sdk` | MCP TS SDK (13,996★) | v2.6.0 (12-17); npm `latest` still 1.32.3; 0 in-window commits | MIT | 4 | WATCH | v2.6.0 ships Events (SEP-3415), Tasks (long-running tools the client polls) and Skills — the agent-lane surface Stellarc will want; the 2.x line is GitHub-releases-only |
| `@tanstack/db` | reactive query cache over collections (4,021★) | 1.0.0-rc.1.10; 1 in-window commit (perf: eliminate query/optimistic-batch/scheduler/DAG scaling in db + db-ivm + query-db-collection) | MIT | 3 | TRIAL | rc + `electric-db-collection` live at root; satellites: `@tanstack/ai` 1.16.0 (12-23), `@tanstack/oracles` 0.0.11 (12-24), `@tanstack/react-hotkeys` 1.1.0 (12-21, **live pin in apps/web**) |
| `@rocicorp/zero` | sync engine @ rocicorp/mono (3,474★) | 1.13.0 (12-11); canary 1.14.0-canary.7; 0 in-window commits | Apache-2.0 | 4 | WATCH | sync-lane candidate; quiet |
| `better-auth` | auth stack (31,227★) | 1.7.32 (12-23, rides #587); beta 1.8.0-beta.13; 0 in-window commits | MIT | 4 | ADOPT | row 1 of #587; GHSA-q747 closed at 1.7.32 |
| `@sentry/node` + `@sentry/effect` | observability | both 11.29.0 (12-21); 0 in-window commits (repo push 12-25 = branch work) | MIT | 4 | WATCH | quiet |
| `typescript` | the compiler (112,212★) | 7.1.2 (12-17); 7.2.0-dev dailies | Apache-2.0 | 5 | ADOPT | pin current; the 7.2 line forming |
| `knip` | dead-code gate (12,914★) | 6.58.0 (12-23, rides #587) | ISC | 4 | ADOPT | repo = webpro-nl/knip |
| `nodemailer` | mail transport (17,728★) | 11.4.0 (12-26) — five releases in-window | MIT-0 | 3 | **ADOPT (security-driven)** | live pin 10.6.11 sits inside GHSA-7pv9-32cg-2c45's affected range (3.0.0–11.3.0); not user-reachable in our shape (no SMTP-URL surface, grep-verified); the weekly vehicle carries the major |
| `hono` | HTTP framework (33,666★) | 4.13.28 pin (12-22, carries the security pair); **5.0.6 (12-26)** on the major line | MIT | 5 | ADOPT / HELD | the 4-line is security-only until 2027-04; #562 carries the major for evaluation |
| `postgres` | pg driver (8,784★) | 4.4.0 (12-26) — rider row 1 | Unlicense | 4 | ADOPT | cancel() semantics; root + gateway pins |
| `drizzle-orm` | SQL toolkit (36,748★) | 0.45.4 + 1.0.0-rc.6/beta.22 tags; **left the live census** | Apache-2.0 | 3 | WATCH | the auth rework removed the drizzle pair from the root manifest — the 1.0 GA watch is ecosystem-only now |
| `vite` | build chain (85,072★) | 8.4.6 (12-24, rides #587); 8.5.0-beta.0; 1 in-window commit | MIT | 5 | ADOPT / WATCH | the 8.5 line opens; apps/web stays 8.4.x until GA |
| `react` | UI runtime (251,655★) | 19.3.1 (10-14); canary 12-21 | MIT | 5 | ADOPT | pin current, quiet |
| `@playwright/test` | e2e (103,527★) | 1.66.1; 1.67.0-alpha-2026-12-25/26; 14 in-window commits | Apache-2.0 | 5 | WATCH | the 1.67 line forming |
| `recharts` | charts (27,974★) | 3.11.3 (11-29); **40 in-window commits** — zoom/pan axis motion, Brush late-mount sync, active-category tooltips, at-rest perf | MIT | 4 | WATCH | 3.12 forming on an active trunk |
| `jazz-tools` | local-first @ garden-co/jazz (284★) | 2.0.0-beta.11 (12-17); 3 in-window commits | MIT | 2 | REJECT | beta cadence + 2.0 churn; standing rejection holds |
| `@electric-sql/client` | sync read path (10,457★) | 1.5.28 (09-09); 0 in-window commits | Apache-2.0 | 4 | ADOPT | NEVR-335 executing; npm quiet 3.5 months |
| `@livestore/livestore` | event-sourced store (3,778★) | 0.5.1 (11-23); 0 in-window commits | Apache-2.0 | 3 | WATCH | quiet |
| `virtua` / `react-virtuoso` | virtualization | 0.56.1 (12-18) / **4.18.28 (12-26, in-window)** | MIT | 3 | WATCH | the lane's two keepers; virtuoso publishes, virtua quiet |
| `@dnd-kit/core` / `@hello-pangea/dnd` | drag-and-drop | 6.3.1 (**2024-12-05**) / 18.0.1 (2025-02-09) | MIT / Apache-2.0 | 2 | REJECT | both lanes frozen (24 and 11 months); the house alternative (pragmatic-dnd) stands |
| `@a2a-js/sdk` | agent-to-agent protocol (669★) | 1.3.0 (09-29); 0 in-window commits | Apache-2.0 | 2 | WATCH | quiet |
| `@automerge/automerge-repo` | CRDT repo (723★) | 3.0.0 (12-18); 1 in-window commit | MIT | 3 | WATCH | quiet |
| `@tiptap/core` / `@blocknote/core` / `prosemirror-view` | editors | 3.35.3 (12-18) / 0.59.0 (12-22) / 1.45.0 | MIT / MPL-2.0 / MIT | 3 | WATCH | dead-lane pins (stellarc-ui); no motion |
| `@ui-sdk/core` + `@ui-sdk/react` | the agent-UI kit @ vercel-labs/ui (9,295★) | 0.1.0-beta.26 (12-18); 24 in-window commits | Apache-2.0 | 3 | WATCH | **live beta pin in apps/web** — drawer/popup/submenu/find-in-page fixes at beta cadence; the breaking risk is the pin's own |
| `streamdown` | markdown streaming view @ vercel/streamdown (5,831★) | 2.8.4 (12-22); 0 in-window commits | Apache-2.0 | 4 | WATCH | the F-lane's vendor precedent; quiet |

## Proposals

**1. ADOPT — merge-time rider refresh on #587: three rows + the rebase-and-re-derive instruction.** `postgres` 4.3.0→4.4.0 (root + apps/stellarc-gateway), the geist pair 5.3.1→6.0.0 (apps/web). The vehicle is **CONFLICTING** (main moved 181 commits past it) — the refresh lands as the rebase: rebase `agent/nevr-1296` onto `main@0ae89c65`, re-derive the registry triples for the names that moved again, and **drop the drizzle-orm + @better-auth/drizzle-adapter triples** (the names left the manifest set). **Ready-to-file brief posted as an issue comment.**

**2. RECORD — laws.**
- *The ui-name law*: the @effect UI kit publishes as `@effect/ui-opentui` — probe `ui-opentui` and `atom-react`, never `@effect/ui` / `@effect/atom` (both 404 while the artifacts ship). Registry-is-truth's third name correction.
- *Family-sync*: at tag-day the version-synced @effect/* family moves together (core, vitest, platform-bun, opentelemetry, sql-pg, ai-openai, ai-anthropic, atom-react, ui-opentui all 4.2.2) — a bump to one is a bump to the family; `@effect/ai` 0.37.0 / `@effect/cli` 0.77.2 are separate 0.x lines, not part of the sync.
- *The train is observable pre-tag, twice over*: #12261 (Version Packages) + #11339 (Release queue: minor) both open and touched 12-27T01:10–01:13Z — arm tag-day, never the number.
- *Advisory lag day 5*: the four 12-22 GHSAs still dark; GHSA-7pv9-32cg-2c45 + GHSA-hx48-g5f7-gf47 (nodemailer 11.3.1, 12-26) release-notes-first; the bulk endpoint 400 on day 4 — the listing endpoint is the sweep.
- *Queue drift*: #587 CONFLICTING + zero approvals, untouched since 12-25T02:30Z; #562 day 4; 113 open — the fold chain needs a human merge decision or a fresh vehicle.

**3. RE-ARM — watches.** effect **4.3.0** (imminent: both train PRs live, 24 commits since 4.2.2; content = the UI lane + atom batch + Stream/Cron/FiberSet fixes). ACP 2.17 + schema beta.10→GA. MCP 2.7. TanStack db 1.0 GA (rc.1.10 + the perf commit). Zero 1.14. better-auth 1.8 GA. TS 7.2. Playwright 1.67. Knip 6.59. Nodemailer 11.5 (the security line). Vite 8.5 GA. Sentry 11.30. Recharts 3.12 (40-commit trunk). @ui-sdk beta.27+. @effect/ui-opentui 4.3 (family-sync). postgres 4.5.

## Method & verification

- npm registry: full packuments for 128 names (the 91-name live census + 37 watch/dead-lane probes) — dist-tags, latest publish times, in-window publishes, licenses, repository fields; the @effect/* probe set resolved the UI-line naming.
- GitHub: `gh api` for repo health (33 watch repos, slugs resolved from npm repository fields per the slug-probe law), release notes (hono, postgres, nodemailer, ACP, MCP, TanStack db, oxc, hotkeys), the effect train + armed PRs (#12261/#11339/#12289/#12412/#12324/#12410/#12416), org repo lists (Effect-TS, tanstack, agentclientprotocol — new-package detection), in-window commit counts for 22 repos, the vehicle queue, and the advisory probes (6 direct + the npm listing + the bulk endpoint re-probe).
- Census recomputed from `git ls-tree origin/main` twice (17 manifests, 178 external, 91 live / 87 dead) and diffed against the 12-25 pin `347a8a5a` — the drizzle pair's departure is manifest-level, not lock-level.
- Every version/date/license above is read from the primary source in this window; nothing is carried forward unprobed.

## INDEX budget

23 rows re-dated (effect 4.x, atom-react, the train + armed-load rows, default-branch law, drizzle, the 12-25 rider row, nodemailer, advisory-DB lag, bulk endpoint, Bun, hono HELD, ACP + client-directory, tanstack db, TS, playwright, vite 8.5, Zero, sentry, electric, effect main-burst, effect/ui) + 4 new rows (@effect/ui-opentui; @ui-sdk live beta pin; TanStack satellites; the 12-27 rider).
