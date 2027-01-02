# Scout: libraries — 2027-01-02 (NEVR-1441)

**Window**: `2027-01-01T01:03:59Z` → `2027-01-02T01:03:58Z` (the 24 h before this run; reads that crossed W1 are marked post-window).

**Census base**: `origin/main @ dbd78957` — main advanced **10 merges** past the 12-31 base `dc5a384d`, all product surface, **zero dependency changes**: the census reproduces exactly (17 manifests / 178 external names, 91 live / 87 dead, the dead lane still `apps/stellarc-ui` only; the effect-family import surface grew **816 → 938 sites** across **397 → 412 files**). The 10 merges: #689 workbench-sessions-ui, #690 session-messages, #694 finished-statuses (+ migration 0017), #695 auth-principals, #706 agent-server-followups, #708 member-names, #709 ticket-files (Kaneo import + files), #711 board-views, #714 view-version, #715 text-version.

**Branch**: `scout/2027-01-02-libraries` off `origin/dev` (dev's in-window merges: the four 01-01 scout reports — #707 libraries, #710 cross-platform, #712 design, #716 competitors).

**Vehicles**: **#587** (the fold-chain rider) OPEN, +526/−233 over 8 files, head `ca3a518d`, updated 01-01T01:52:16Z — the 01-02 rider set **executed and vehicled in-window** (headline 1); **zero human review decisions on #587, day 11** (the only review on record is coderabbitai, COMMENTED, 12-24). **#562** (the majors vehicle: hono 5.0.6 + nodemailer 11.4.1) untouched since 12-28T04:24Z — now **two re-targets stale** (5.0.7, 5.0.8). Queue: **128 open** (102 main / 21 dev / five single-PR lanes) — dev's half is long-lived scratch (all 21 dev rows predate the window, 15 of them the 10-06 forge/stl batch, and the scout lane's own backlog sits in it: #510 competitors 12-15, #87 ui-platform ADR 0013, #518 NEVR-1177 security fold); yesterday's 100/90/6 read does not reconcile with today's enumeration — treat 128 as the measured state. In-window merges: 10 on main (above) + the 4 scout PRs on dev.

## Headlines

### 1. The 01-02 rider set vehicled 40 minutes into the window — the ledger is 24-for-24
NEVR-1424 landed commit `ca3a518d` at 01:43:56Z (PR updated 01:52:16Z): **croner 11.2.0→11.2.2 + turbo 2.11.17→2.11.19**, both root re-targets. The registry diff (+23/−2) shows the discipline working as designed: the refresh **re-derived the superseded triples** — NEVR-1311's croner 11.2.1 and NEVR-1374's turbo 2.11.18 rows were removed and re-admitted by NEVR-1424's own base-diff rows (11.2.0→11.2.2, 2.11.17→2.11.19), the same move NEVR-1412 performed on NEVR-1400's lucide triple at the 01-01 refresh. Registry: 337 → 358 lines, **55 manifest rows across 15 vehicled issues** — the brief→fold ledger is now **24-for-24**. The registry's own comment block carries the release reading: croner 11.2.2 = "the memory + scheduler-correctness patch: the shared frozen wildcard-year array", covering "the kaneo-legacy scheduler's exact surface — six five-field recurring jobs, one of them protect (the #588 pause/protect fix)"; turbo 2.11.19 = "the lockfile-parsing perf arc: Bun-lockfile entries with direct serde visitors #16048, this repo's exact Bun+turbo monorepo shape; zero breaking sections". Both stables published pre-W0 (turbo 12-31 09:23Z; croner 01-01 00:36:58Z, 27 minutes before the window opened — caught by yesterday's post-window read). **The window itself produced zero live-pin movers → the 2027-01-03 rider set is empty** — no brief, no vehicle action; the chain's first empty set.

### 2. Effect 4.2.4: day 2, no tag — and the train is now the full 43-package suite
Train `effect-ts/effect#12642`: clean-mergeable, **113 files**, body updated 23:10:46Z (in-window). The body lists the **4.2.4 re-versions across 43 packages** — effect, ai ×7, atom ×3 (incl. atom-react), chat ×5, opentelemetry, platform ×7 (incl. platform-bun), sql ×12 (pg, pglite, sqlite-bun, sqlite-node, sqlite-react-native, sqlite-wasm, d1, libsql, mssql, mysql2, clickhouse, sqlite-do), docgen, doctest, graphql-generator, openapi-generator, ui-devtools, ui-native, ui-opentui, vitest, create-effect-ui — with the changelog omitted ("content exceeds size limit"). Not in the train: @effect/rpc, @effect/cli (still 0.x lines). `@effect/ai` on npm still reads 0.37.0 (2026-07-13) — the ai family's 4.2.x alignment lands with the tag. **4.2.3 stands** (npm 12-30, dist-tags re-verified). Trunk: 16 in-window merges; the ones on our seams: sql-pg `channel_binding` docs (#12742), `Sse.decode` retry-line event drop (#12743), HttpApi middleware execution order (#12737), PubSub end-ordering / shutdown / interrupted-message fixes (#12336, #12343, #12344), PersistedQueue.offer long-delay loss (#12413), Pool close releasing missing items (#12346), atom unbatched old/new mixing (#12410), VirtualList viewport+list as one element (#12644), opt-in idle refetching for invalidated UI queries (#12687). The minor queue #11339 (the 4.3.0 collection, 28 PRs) moved in-window 23:05:40Z. Repo pushed 01-02T01:18:11Z — **post-window** (14 min past W1; marked, not counted). 18,117★ (+6). Yesterday's post-window call ("releases within a day") did not land; the armed lockstep re-target brief (the effect-family pins: root's four + gateway + web) **stays armed, day 2**.

### 3. The advisory window is quiet — day 2
Zero new GitHub advisories (newest row still 12-31T00:30:44Z — the glob/minimatch/ws burst). The burst's vulnerable resolutions **still stand** at main @ dbd78957 (registry re-read at the new head): `ws@8.23.2`, `js-yaml@4.3.2`, `minimatch@11.0.13`, `glob@14.0.9`. The npm bulk-advisory endpoint still 400s on single-pair probes — day 9 of the breakage; `gh api /advisories` remains the source.

### 4. hono 5.0.8: the majors lane is now two re-targets stale
The 5-line published its **4th release in 7 days** (5.0.6 12-26 → 5.0.7 12-30 → **5.0.8 01-01 12:47:49Z**). The 5.0.8 body is four fixes, one directly ours: **"fix(bun): Websocket upgrade returns 101"** (the gateway's Bun+WS surface), middleware headers on immutable-header responses, cloudflare-workers WS subprotocol, ssg overlapping regexp params. Meanwhile #562 (day 5 untouched) still stages 5.0.6. The 4-line is unchanged — 4.13.28 = in-tree current, security-only per the 12-30 read — so the migration window only shrinks. **Proposal 1 (ADOPT): the #562 re-target brief 5.0.6→5.0.8 — posted on this issue.**

### 5. The dead lane's stable and the pre-release field
**react-i18next 18.0.6** (09:42:58Z, the window's only dead-lane stable) — stellarc-ui sits at 17.0.16 with i18next 26.4.2 (npm 27.2.17): a full major behind on both. The watch field moved as noise: LiveStore snapshot line day 2 (two in-window publishes, 21:27/21:38Z); **chart.js 4.6.5** (19:10:35Z, a pure perf release — 8 fixes: time ticks, bar stacks, category-scale index lookup, interaction no-copy, canvas dimension writes, quadratic hover style; unpinned in this repo, watch only); highlight.js 12.0.0-beta.2 (the lowlight chain's major beta); lexical nightly; tailwind insiders ×5; playwright 1.67.0-alpha daily; **the short-leash pair already forming their next patches** (croner 11.2.3-dev.0 at 02:37:07Z, turbo 2.11.20-canary.1 at 17:59:27Z — both post-vehicle).

## In-window movers — the rider table
**ZERO live-pin rows.** The window's 13 publishers:

| publisher | version | time (Z) | class |
| --- | --- | --- | --- |
| hono | 5.0.8 | 01-01 12:47:49 | stable — the #562 majors lane, not a rider |
| chart.js | 4.6.5 | 01-01 19:10:35 | stable — unpinned watch |
| react-i18next | 18.0.6 | 01-01 09:42:58 | stable — dead lane (stellarc-ui 17.0.16) |
| croner | 11.2.3-dev.0 | 01-01 02:37:07 | pre-release (11.2.2 vehicled pre-W0) |
| turbo | 2.11.20-canary.1 | 01-01 17:59:27 | pre-release (2.11.19 vehicled pre-W0) |
| bun | 1.5.0-canary.20270101.1 | 01-01 14:14:44 | canary |
| @livestore/livestore | 0.0.0-snapshot-* ×2 | 01-01 21:27 / 21:38 | snapshot line |
| @playwright/test | 1.67.0-alpha-2027-01-01 | 01-01 05:18:20 | alpha daily |
| tailwindcss + postcss/vite plugins | 0.0.0-insiders.* ×5 | 01-01 22:31–23:10 | insiders |
| highlight.js | 12.0.0-beta.2 | 01-01 08:29:24 | beta |
| lexical | 0.54.1-nightly.20270101.0 | 01-01 02:37:10 | nightly |

## Standing watches (all re-verified this run)

| watch | pin (manifest) | npm latest | this window |
| --- | --- | --- | --- |
| effect | 4.2.1 (root · gateway · web) | 4.2.3 (12-30) | train day 2 (headline 2); repo push post-window; 18,117★ (+6) |
| @effect/platform-bun · sql-pg · opentelemetry | 4.2.1 (root) | 4.2.3 | lockstep with effect — the armed brief covers the family |
| @effect/atom-react · @effect/vitest | — | 4.2.3 (12-30) | in the 4.2.4 train's 43-package set |
| @effect/ai | — | 0.37.0 (07-13) | ai ×7 re-version at 4.2.4 in the train |
| bun (runtime) | 1.5.0 (NEVR-1215; #543 open) | 1.5.0 (12-18) | canary in-window; 97,773★ (+25); repo pushed in-window 00:57Z |
| @agentclientprotocol/sdk | 2.16.0 (root) | 2.16.1 (12-24) | carried on #587 (NEVR-1311); no 2.17; repo quiet 7 d, 280★ |
| @modelcontextprotocol/sdk | — (McpServer surface in effect core, NEVR-185) | 1.32.3 (12-17) | repo pushed 12-29; 14,041★ (+5) |
| @tanstack/db (+ react-db, electric-db-collection) | 1.0.0-rc.1.10 (root · web) | rc.1.10 (12-16) | current; repo 12-30; 4,022★; GA not declared |
| @tanstack/charts | — | 1.7.2 (12-30) | pre-window minors past the 11-07 read; repo 12-30 |
| @rocicorp/zero | — (sync lane = electric) | 1.14.0 (12-28) | quiet in-window (the record 12-31 window cooled); repo 12-31 pre-window; 3,476★ |
| @electric-sql/client | 1.5.28 (root) | 1.5.28 | current; NEVR-335 fold executing |
| @electric-sql/pglite | — | 0.6.4 (12-21) | quiet |
| @livestore/livestore | — | 0.5.1 (11-23) | snapshot day 2; repo pushed in-window 23:21Z; 3,778★ |
| jazz-tools | — | 2.0.0-beta.12 (12-31) | repo pushed in-window 00:18Z, no release; 289★ |
| @automerge/automerge-repo | — | 3.0.0 (12-18) | quiet since |
| @tiptap/core | 3.31.4 (stellarc-ui, dead) | 3.35.4 (12-31) | repo pushed in-window (no release); 39,439★ (+8) |
| @blocknote/core | — | 0.59.0 (12-22) | repo pushed in-window; 10,467★ (+2) |
| prosemirror-view | — | 1.46.0 (12-27) | standing |
| lexical | — | 0.54.0 (12-02) | nightly in-window |
| react-hook-form | dead-lane pin (stellarc-ui) | 7.95.0 (12-31) | beta line standing |
| better-auth | 1.7.31 (root · gateway) | 1.7.32 (12-23) + 1.8.0-beta.13 | carried on #587 (NEVR-1296); repo 12-29; 31,294★ (+10) |
| @sentry/node | 11.29.0 (root) | 11.30.0 (12-29) | carried on #587 (NEVR-1394); repo 12-29 |
| hono | 4.13.28 (root) | 5.0.8 / 4.13.28 | headline 4; 33,783★ |
| nodemailer | 10.6.11 (root) | 11.4.1 (12-27) | the #562 target, day 5 |
| knip | 6.57.0 (root) | 6.59.0 (12-27) | carried on #587 (NEVR-1351); repo pushed in-window; 12,937★ (+40) |
| croner | 11.2.0 (root) | 11.2.2 | VEHICLED (NEVR-1424); 11.2.3-dev.0 forming |
| turbo | 2.11.17 (root) | 2.11.19 | VEHICLED (NEVR-1424); 2.11.20-canary.1 forming |
| typescript | 7.1.2 (root · web) | 7.1.2 (12-17) | current; dailies gap day 16; 112,340★ (+32) |
| vite | 8.4.5 (web) | 8.4.6 (12-24) | carried on #587; 8.5.0-beta line; 85,221★ (+22) |
| @vitejs/plugin-react | 6.4.0 (web) | 6.4.0 (12-22) | current |
| oxlint | 1.99.0 (web) | 1.100.0 (12-28) | carried on #587 (NEVR-1362) |
| @playwright/test | 1.66.1 (root · web) | 1.66.1 (12-17) | current; 1.67.0-alpha daily |
| tailwindcss | 4.3.5 (web) | 4.3.5 (11-06) | current; insiders ×5 in-window |
| react · react-dom | 19.3.1 (root · web) | 19.3.1 (10-14) | current, quiet since Oct |
| @base-ui/react | 1.10.0 (web) / 1.8.0 (ui, dead) | 1.10.0 (12-18) | web current; ui behind (dead lane) |
| lucide-react | 1.95.0 (web) | 1.98.0 (12-31) | carried on #587 (NEVR-1412, design-lane rider) |
| recharts | — | 3.11.3 (11-29) | repo pushed in-window (no release); 28,002★ (+1) |
| @tanstack/react-router | 1.171.0 (web) | 1.172.1 (12-23) | carried on #587 (NEVR-1296) |
| @tanstack/react-start | 1.170.1 (web) | 1.170.3 (12-23) | standing drift, uncarried — rotation lane |
| @tanstack/react-hotkeys | 1.1.0 (web) | 1.1.0 | current |
| @tanstack/react-query | 5.104.1 (stellarc-ui, dead) | 5.109.0 (12-27) | dead lane, standing |
| i18next | 26.4.2 (stellarc-ui, dead) | 27.2.17 | dead lane, a major behind |

## Not riders
- **Dead-lane mover**: react-i18next 18.0.6 (headline 5).
- **Watch-only stables**: chart.js 4.6.5 (unpinned); prosemirror-view 1.46.0 (12-27, standing).
- **Pre-window standing drift on live pins** (rotation-lane, not rider): @tanstack/react-start 1.170.1 → 1.170.3 (12-23). react-router 1.172.1 is already carried on #587 (NEVR-1296).
- **Newborn scan** (gh search, three cohorts): the Effect cohort is SEO noise ("After Effects" spam) with **one real find: `@radiantops/motive`** (Radiant-Apps/motive, MIT, TypeScript, created 12-28, 13★, pushed 12-31; npm 0.1.3, 12-29) — "composable, durable state machines in TypeScript and Effect": states own their typed data, background work, and subscribed views; runs in-memory, in a browser SharedWorker over IndexedDB, or across **Effect Cluster runners backed by SQLite or PostgreSQL**. A direct hit on the issue/agent-run state-machine shape — at 13★ and three days old, WATCH, not ADOPT (new INDEX row). The local-first cohort returned apps, not sync libraries (bleed 2,104★ design tool; BUADive 1,679★ computer-use agent; obsidian-agent-mesh 102★ — consumers of the pattern, not deps). The Bun cohort is pure noise.

## Proposals
1. **ADOPT — re-target #562: hono 5.0.6 → 5.0.8** (keep nodemailer 11.4.1). Ready-to-file brief posted as a comment on this issue; Talos files.
2. **WATCH re-arm**: the effect 4.2.4 train (day 2, 43-package suite — the armed lockstep re-target fires on tag); LiveStore's snapshot cadence (day 2 — the 0.5.x line is warm); `@radiantops/motive` (re-read at ≥100★ or first stable).
3. **No 01-03 rider set** — zero in-window live-pin movers; the next rider run re-derives from a cold vehicle.

## Method & verification
- Census: `census.py` at `origin/main @ dbd78957`, diffed against the 12-31 base `dc5a384d` — 17 manifests / 178 names / 91 live / 87 dead, manifest set unchanged; effect import surface 816→938 sites / 397→412 files.
- Sweep: `sweep.py`, window-keyed (W0 `2027-01-01T01:03:59Z`, W1 `2027-01-02T01:03:58Z`), 234-name universe (census 178 + 56 watch extras) — 13 in-window publishers, each read from the npm registry's own `time` map.
- Vehicles/queue: #587 and #562 via `gh pr view` + commit trails; the rider registry re-read at both `06752d42` (pre-rebase) and `ca3a518d` (head) and diffed; the queue enumerated by base ref.
- Effect: train #12642 body + file list, trunk commits, releases, npm dist-tags — repo push at 01:18Z marked post-window.
- Advisories: `gh api /advisories` newest-first; vulnerable resolutions re-read from main's registry at the new head; npm bulk endpoint single-pair probe (400, day 9).
- Every version/time/star claim in this report is registry- or GitHub-API-verified this run; nothing from memory.

## INDEX budget
23 rows re-dated + 2 new (the empty 2027-01-03 rider-set row; `@radiantops/motive`) — 480 → 482 data rows, 572 → 574 lines.
