# Scout: libraries — 2027-01-01 (NEVR-1422)

**Window**: W0 `2026-12-31T01:03:58Z` → W1 `2027-01-01T01:03:59Z` (24h).

**Census base**: `origin/main @ dc5a384d` — main moved 8 merges past `a982e739` (the 12-31 base): the auth chain's third wave (#683 auth-jobs, #684 auth-apps, #686 auth-users, #693 one-actor-spelling), the tracker-API arc's boards half (#692 web-real-boards — boards and tickets from the server), #697 finish-report-arrives, and the overnight node/auth pair (#701 one-app-token, #700 push-collection-deadline). ONE dependency change, the fold era's first manifest-surface motion: **apps/web/package.json gained `effect: 4.2.1`** (the #692 boards server code) — 17 manifests, 178 external names (91 live / 87 dead), the name-set identical to 12-31, but the live effect pin surface is now **three** manifests (root, gateway, web); the effect-family import surface stands at 816 sites across 397 files.

**Branch**: `scout/2027-01-01-libraries` off `origin/dev @ 88203cc1`.

**Vehicles**: **#587** (the fold-chain rider) **OPEN, +505/−233 over 8 files, head 06752d42, updated 12-31T15:12Z** — **the 2027-01-01 rider set EXECUTED AND VEHICLED in-window**: NEVR-1405 (commit 4442c71f 12-31T02:03:48Z — the effect 4.2.3 suite + the @aws-sdk pair 3.1200.0 + the geist pair 6.0.2, the ws no-move case pre-authorized) and the NEVR-1412 pair (84af693f 14:09:16Z — the rebase onto main@21800a38, resolving main's new apps/web effect row into the suite at 4.2.3 after the two-copies union reddened web typecheck with 44 errors on split type identity; 06752d42 14:09:49Z — lucide-react 1.97.0→1.98.0, the 12-31 design brief) — registry `.forge/rider-registry.tsv` +238/−6, **55 manifest rows across 14 vehicled issues, the brief→fold ledger 23-for-23** — still zero human review decisions, day 10. **#562** (the majors lane: hono 5.0.6 + nodemailer 11.4.1) untouched since 12-28T04:24Z (day 4) — the 12-31 5.0.7 re-target brief unexecuted. Queue **100 open** (90 main / 6 dev / effect/v4, deploy-workerd, session-messages, agent/nevr-1387 one each) — the queue shrank 126→100 in-window. In-window merges: 8 on main, 4 scout PRs on dev (#691 libraries, #696 cross-platform, #699 design, #702 competitors — all four 12-31 reports).

## Headlines

1. **The 2027-01-01 rider set vehicled in ~23h — and the window's drift ledger lands on exactly two names.** NEVR-1405 staged the effect 4.2.3 suite (now across all three effect manifests — root, gateway, and main's new apps/web row, folded in by the NEVR-1412 rebase resolution) + aws 3.1200.0 + geist 6.0.2. The new drift: **croner 11.2.2** (npm 01-01T00:36:58Z, 27 minutes before window close; Hexagon/croner, MIT; release body read in full: a job's memory drops 83 kB→3 kB — wildcard-year patterns share one frozen 10000-year array, `pattern.year` no longer writable (#583) — plus a deep scheduler-timing fix list: `isRunning()` on one-offs, DST-gap `previousRuns()`, clock-step-back replays, pause/protect skip semantics, `CronDate` timezone conversion, trigger()-adjusted `nextRun()`; seam `packages/kaneo-legacy/src/scheduler/index.ts:1`) and **turbo 2.11.19** (12-31 09:23:49Z, MIT, 31,541★; release body read in full: the perf arc continues — **Bun-lockfile entries parsed with direct serde visitors (#16048, this repo's exact Bun+turbo monorepo shape)**, Berry/pnpm lockfiles with typed parsers (#16008/#16029/#16049), the Rayon worker stack-overflow fix during hashing (#16068), sysinfo dropped from the CLI (#16015), TUI resize fix (#16034)) — both LIVE root pins one patch past #587's staged set. The 2027-01-02 rider set is these two — proposal 1.

2. **Main grew the effect pin surface — the first manifest change of the fold era.** #692's boards-from-the-server code added apps/web's direct `effect` pin at 4.2.1; the census name-set is unchanged (178 / 91 / 87), but the NEVR-1412 rebase resolution documents what happens when main adds a pin the rider already carries: the union installs two effect copies, web typecheck reddens with 44 errors on split type identity, and the row joins the suite at 4.2.3 — one resolution, both typechecks green again. The rider's manifest fold now covers three locations.

3. **The advisory window went QUIET — zero new npm advisories** (the listing's newest row is 12-31T00:30:44Z, 33 minutes before W0; the first quiet window after a week of bursts). The 12-31 burst's vulnerable resolutions still stand at main (re-read at dc5a384d: ws@8.23.2, js-yaml@4.3.2, minimatch@11.0.13, glob@14.0.9); NEVR-1405's ws row was admitted but non-load-bearing — the platform-node-shared re-resolve held ws at 8.23.2, the pre-authorized no-move case; the fixes still wait on parent bumps. The npm bulk endpoint still 400s on single-pair probes — day 8+.

4. **Effect 4.2.4: the train is OPEN, four minutes before the window closed.** #12642 "Version Packages" — 11 changesets (array-take-stops-early, clamp-file-web-ranges, pool-reserve-usage, prompt-date-month-overflow, release-frozen-runner-row-locks, sql-d1-error-classification, sql-message-storage-taken-ids, sql-sqlite-bun-stream, stream-channel-unmatched-cause, ui-query-history, yaml-plain-scalar-indicators), head 44b23d50, mergeable CLEAN, updated 01-01T00:59:53Z. No 4.2.4 npm publish in-window — 4.2.3 stands. Post-window call: the 4.2.4 line releases within a day; the next libraries run re-derives the suite re-target. 18,111★ (+6), trunk pushed in-window (00:52:40Z); the minor queue #11339 (4.3.0) stays armed.

5. **The dead lane moved as a synchronized wave** — `@tiptap/*` **3.35.4** (18 packages, 13:02–13:07; release-body-read: bubble-menu position after select-all, code-blocks inside ordered lists no longer gain a leading space on Markdown round-trip), framer-motion + motion **15.1.0**, @hookform/resolvers **7.1.2**, @tanstack/react-virtual **3.15.7**, dompurify **3.5.3**, react-hook-form **7.95.0** + the 8.0.0-beta.7 line — the editors/forms cluster advanced together; dead-lane pins at 3.31.4 / 14.0.0 / 5.9.1 / 3.14.13 / 3.4.16 / 7.89.0. Also: **LiveStore's snapshot cadence RESUMED** (two 0.0.0-snapshot publishes after two silent days), **Zero's busiest pre-release window on record** (six 1.15.0 head/canary publishes, no stable), jazz-tools beta.12, playwright's 1.67 alpha line continues, **TS 7.2 dailies gap day 15**.

## In-window movers (live pins) — the rider

| pin | location | from → to | published | license / signal | mat. | content | verdict |
|---|---|---|---|---|---|---|---|
| `croner` | root | 11.2.0 (rider: 11.2.1) → **11.2.2** | 01-01 00:36 | MIT; release body read | 4 | memory 83 kB→3 kB per job + the interval/timing fix deep-list; seam `packages/kaneo-legacy/src/scheduler/index.ts:1` | ADOPT — rider row |
| `turbo` | root | 2.11.17 (rider: 2.11.18) → **2.11.19** | 12-31 09:23 | MIT; 31,541★; release body read | 5 | the perf arc: Bun-lockfile direct serde parsing (#16048 — our exact shape), lockfile typed parsers, Rayon stack-overflow fix, sysinfo dropped | ADOPT — rider row |
| `lucide-react` | apps/web | 1.95.0 (rider: 1.98.0) → 1.98.0 | 12-31 06:13 | ISC | 5 | the design lane's row — already vehicled in-window by NEVR-1412 (06752d42); zero further drift | ADOPT — vehicled (NEVR-1412) |

## Standing watches (re-checked)

| item | npm latest (date) | repo signal | note |
|---|---|---|---|
| effect | 4.2.3 (12-30) | Effect-TS/effect 18,111★ (+6), pushed 01-01T00:52 (in-window) | **4.2.4 train #12642 OPEN** (11 changesets, updated 00:59:53Z); #11339 4.3.0 armed |
| Bun | 1.5.0 (12-18) | oven-sh/bun 97,748★ (+60), pushed 01-01T01:02:53 (in-window, 66 s before close) | no 1.5.1; NEVR-1215 rides 1.5.0 |
| ACP | 2.16.1 (12-24) | agentclientprotocol/typescript-sdk 280★, pushed 12-26 | no 2.17; the NEVR-309 target holds |
| MCP | sdk 1.32.3 / server 2.6.0 (12-17) | modelcontextprotocol/typescript-sdk 14,036★, pushed 12-29 | quiet; no 2.7 |
| @tanstack/db | 1.0.0-rc.1.10 (12-16) | TanStack/db 4,022★, pushed 12-30T17:33 (in-window) | no publish; 1.0 GA watch |
| @tanstack/charts family | 1.7.2 (12-30) | TanStack/charts 897★, pushed 12-30T07:55 | the burst cooled — zero in-window publishes |
| Zero | 1.14.0 (12-28); canary 1.15.0-canary.4 | rocicorp/mono 3,476★, pushed 12-31T16:18 (in-window) | six in-window 1.15.0 pre-releases (4 head builds + canary.3/.4); no stable |
| better-auth | 1.7.32 (12-23) | better-auth 31,284★, pushed 12-29T23:51 | staged on #587 (the five-package set); 1.8 GA watch (beta.13) |
| @sentry/node | 11.30.0 (12-29) | — | staged on #587; no publish |
| TypeScript | 7.1.2 (12-17) | microsoft/TypeScript 112,308★, pushed 12-30T21:34 | **dailies gap day 15** — the record extends |
| vite | 8.4.6 (12-24) | vitejs/vite 85,199★ (+34), pushed 12-31T02:52 (in-window) | no new 8.5 beta; 8.4.6 rides #587 |
| vitest | 5.1.2 (11-25) | vitest-dev/vitest 17,700★, pushed 12-31T18:58 (in-window) | 5.2.0-beta.3 stands |
| recharts | 3.11.3 (11-29) | recharts 28,001★, pushed 01-01T00:05 (in-window) | no 3.12 |
| jazz-tools | 2.0.0-beta.12 (12-31 03:44) | garden-co/jazz 289★, pushed 01-01T01:01 (in-window) | the beta cadence continues; REJECT holds |
| @electric-sql/client | 1.5.28 (09-09) | — | quiet; NEVR-335 executing |
| @livestore/livestore | 0.5.1 (11-23) | livestorejs 3,779★, pushed 12-31T18:03 (in-window) | **snapshot cadence RESUMED** — two 0.0.0-snapshot publishes in-window after two silent days |
| virtua | 0.56.1 (12-18) | inokawa/virtua 3,785★, pushed 12-26 | quiet |
| @automerge/automerge-repo | 3.0.0 (12-18) | — | quiet |
| @tiptap/core | 3.35.4 (12-31 13:05) | ueberdosis/tiptap 39,431★, pushed 12-31T19:12 (in-window) | the 18-package patch wave; dead-lane pins at 3.31.4 |
| @blocknote/core | 0.59.0 (12-22) | TypeCellOS/BlockNote 10,465★, pushed 12-30T23:33 (pre-window) | quiet; the canonical-repo note stands |
| @a2a-js/sdk | 1.3.0 (09-29) | — | quiet; no consumer |
| @playwright/test | 1.66.1 (12-17) | — | the 1.67 alpha line continues (alpha-2026-12-31, 12-31 05:20) |
| hono | 5.0.7 (12-30 11:00) | — | **#562's staged 5.0.6 still stale — day 4, the re-target brief unexecuted**; the 4-line (in-tree 4.13.28) unchanged, security-only until 2027-04 |
| nodemailer | 11.4.1 (12-27) | — | staged on #562; latest holds |
| knip | 6.59.0 (12-27) | — | no 6.60; staged on #587 |
| react-hook-form | 7.95.0 (12-31 22:48); 8.0.0-beta.7 | — | dead lane (stellarc-ui 7.89.0); the 8.0 beta line advances |

## Not riders

- Dead-lane movers (apps/stellarc-ui only): the `@tiptap/*` suite **3.35.4** (18 packages), framer-motion **15.1.0**, `motion` 15.1.0 (unpinned — the rename twin), @hookform/resolvers **7.1.2**, @tanstack/react-virtual **3.15.7**, dompurify **3.5.3**, react-hook-form **7.95.0**.
- Watch-only pre-releases: Zero 1.15.0 head builds + canary.3/.4, playwright 1.67 alphas, jazz beta.12, LiveStore 0.0.0-snapshot publishes, react-hook-form 8.0.0-beta.7.
- A new-repo scan (Effect / Bun / local-first, created ≥12-24): nothing library-actionable — the Effect newborns are ≤2★ and the Bun/local-first lists are star-farmed SEO noise; the one keep is **covaai/cova-effect-v3-to-v4-migration** (MIT, README-verified: Cova moved a 13.5M-line Effect server v3→v4 in December 2026 — 827 behaviour recordings, 283,540 type errors after the flip counted down to zero on the fifth night, 90+ codemods, a before/after name-change comparator, an AI agent for the last 1,605 errors, a 48-behaviour-difference report with runnable examples, a codemod and an agent skill) — the ADR 0012 strangler migration's reference map; new INDEX row, WATCH.

## Proposals

1. **ADOPT — the 2027-01-02 rider set on #587.** Two re-targets of the staged set: croner 11.2.1→11.2.2 (root) + turbo 2.11.18→2.11.19 (root). Ready-to-file brief posted on this issue; Talos files.
2. **RE-TARGET carry — #562's hono 5.0.6→5.0.7 (the 12-31 brief, still unexecuted at day 4).** nodemailer 11.4.1, octokit, @types/bun, @hono/bun unchanged.
3. **WATCH re-arm.** effect 4.2.4 (train #12642 open, 11 changesets) + 4.3.0 (#11339 armed), Zero 1.15.0 stable, Bun 1.5.1, better-auth 1.8 GA, TanStack/db 1.0 GA, MCP 2.7, ACP 2.17, TS 7.2 (dailies gap day 15), vitest 5.2 GA, playwright 1.67, recharts 3.12, charts 1.8 (the burst cooled), hono 4-line EOL (2027-04), livestore 0.5.2 (the snapshot cadence resumed), croner 11.2.3 (the 27-minutes-before-close publisher keeps a short leash).

## Method & verification

- Census: manifest walk at `origin/main @ dc5a384d` from the `scout/2027-01-01-libraries` worktree off `origin/dev @ 88203cc1`; external-pin extraction across deps/devDeps/peers/optional/overrides (`workspace:` skipped); live/dead split — 91/87 on 17 manifests, the name-set identical to 12-31, one pin-location addition (apps/web `effect`); main's in-window merges verified PR-by-PR (#683, #684, #686, #692, #693, #697, #700, #701).
- npm: 196-name universe (census 178 + standing-watch extras); threaded full-packument sweep on registry.npmjs.org; in-window keyed on publish **time** (W0 ≤ t < W1), never version strings; **31 universe packages published in-window** (3 live-pin families — croner, turbo, lucide-react [vehicled]; 23 dead-lane movers; 5 pre-release/snapshot lines); every mover's pin + manifest location re-verified in-repo; the croner seam grep-verified at origin/main (`packages/kaneo-legacy/src/scheduler/index.ts:1`).
- GitHub: `gh api` for repos (stars, pushed_at, license), releases + release **bodies** (turbo v2.11.19 read in full; croner 11.2.2 read in full; @tiptap v3.35.4 read), effect trunk + the open Version-Packages train #12642 (11 changesets listed), stellarc vehicle + queue state (PR objects for #587/#562; #587's 8 patch files read in full — the staged set verified from the package.json hunks; the commit trail read: NEVR-1405 4442c71f, NEVR-1412 84af693f + 06752d42; the rider-registry read at head — 55 manifest rows, 14 vehicled issues), the advisory listing (page-1 newest = 12-31T00:30:44Z → zero in-window rows) + the bulk-endpoint probe (still 400 on single-pair, day 8+).
- Post-window reads marked as such and excluded from mover counts: bun push 01:02:53Z (in-window, counted as repo signal only), garden-co/jazz push 01:01:01Z, effect train update 00:59:53Z.
- Platform: this run = NEVR-1422 (autopilot "Scout: libraries"); PR `scout(libraries): 2027-01-01` → `dev`; one ADOPT brief posted as a comment; issue → `in_review`.

## INDEX budget

24 rows re-dated + 2 new rows (the 2027-01-02 rider set; the cova v3→v4 reference). 559 → 562 lines.
