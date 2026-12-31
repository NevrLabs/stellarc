# Scout: libraries — 2026-12-31 (NEVR-1403)

**Window**: W0 `2026-12-30T01:03:58Z` → W1 `2026-12-31T01:03:58Z` (24h).

**Census base**: `origin/main @ a982e739` — main moved 9 merges past `e44d5a66` (the 12-30 base): the auth chain's tail (#670 signing-key rollover + instance-secret change 02:10, #672 password throttle/change 05:42) and the tracker-API arc (#685 boards/statuses/tickets/labels/comments NEVR-432 11:36, #687 the one-time Kaneo import 13:08, plus the #680/#681 permission-request-id pair 10:49). Zero dependency changes: 17 manifests, **178 external names (91 live / 87 dead-only) — byte-identical to 12-30** (manifest diff verified empty); the fold era's live-name count holds at 91.

**Branch**: `scout/2026-12-31-libraries` off `origin/dev @ d1081e0f`.

**Vehicles**: **#587** (the fold-chain rider) **OPEN, +430/−231 over 8 files, updated 12-30T14:29Z** — the 12-31 rider set **staged and patch-verified this run** (sentry 11.29→11.30, aws 3.1196→3.1199, read from the package.json hunks) on top of the accumulated chain (effect 4.2.2 + `@effect/platform-bun`/`sql-pg`/`opentelemetry`, the better-auth 1.7.32 five-package set, ACP 2.16.1, the geist pair 6.0.1, lucide-react 1.97.0, the tanstack router/start pair, oxlint 1.100.0, vite 8.4.6, knip 6.59.0, postgres 4.4.0, croner 11.2.1, `@hono/node-server` 2.2.0, turbo 2.11.18, oxc-parser 0.165.1), registry ledger `.forge/rider-registry.tsv` +165/−6 — **still 0 human review decisions (coderabbitai[bot] COMMENTED only) — day 9**. **#562** (the majors lane: hono 5 + nodemailer 11) untouched since 12-28T04:24Z (day 3) — and its staged hono 5.0.6 went stale in-window. Queue **126 open** (100 main / 22 dev / 1 each deploy-workerd, effect/v4, agent/nevr-670, agent/nevr-315); #660 (the 12-28 cross-platform scout PR) still open and content-superseded by #679's merge — a close candidate. In-window merges: 9 — the auth + tracker-API arc on main (#670, #672, #680, #681, #685, #687) and all three 12-30 scout PRs on dev (#678 libraries, #679 cross-platform, #688 design).

## Headlines

1. **effect 4.2.3 LANDED in-window — the fold's from-version settles one patch past the staged 4.2.2.** Train #12261 (Version Packages) merged 02:23:57Z; npm `effect@4.2.3` 02:52:31Z with the suite: `@effect/vitest` 02:28:50, `@effect/platform-bun` 02:29:15, `@effect/ai-openai` 02:29:55, `@effect/sql-pg` 02:31:37, `@effect/opentelemetry` 02:32:34, `@effect/atom-react` + `create-effect-ui` 02:30–02:32 — release-body-verified (30 patch bullets: AgUi.framework / Atom.baseX / Calendar / Effect / Stream / Channel / Combobox ×2 / Cookies ×2 / Cron.next fixes, `Csv.decode` + `UiHttpApi` + null-mapping additions, Markdown resolve). The 12-30 report's post-window call ("the 4.2.3 line releasing") resolved exactly. Post-release trunk already runs 11 commits deep into the 4.2.4 queue (Pool borrower stuck when a reservation outlives its lease #12614, Stream/Channel cause preservation #12438, Yaml.parse invalid scalars #12414, sql-sqlite-bun streaming queries #12415, Cloudflare D1 error classification #12441, SQL Server integration tests back in CI #12649). Minor queue #11339 ("Release queue: minor") stays open — 4.3.0 armed. Rider implication: append the 4.2.2→4.2.3 re-targets — proposal 1.

2. **Three live-pin families moved in-window — every one a re-target of what #587 already stages.** The effect suite 4.2.3 (02:28–02:52); the @aws-sdk pair 3.1199.0→**3.1200.0** (20:02:49/20:03:11 — release-body-verified: the round-number tag is still the routine weekly cadence — client endpoints 2026-12-30, supplemental-docs on CPU-time-per-request options, sagemaker features); the geist pair 6.0.1→**6.0.2** (15:27:06/15:27:09, OFL-1.1 — apps/web pins 5.3.1 in-tree). The 2027-01-01 rider set is three re-targets and no new names.

3. **#562's staged hono 5.0.6 went stale in-window.** hono 5.0.7 published 11:00:20 — the majors vehicle (untouched since 12-28) now stages yesterday's v5; nodemailer 11.4.1 still latest; the in-tree 4.13.28 (`latest-4`) had no release — the 4-line security-only holds until 2027-04. Re-target #562 before it merges.

4. **The advisory window: a ws DoS quartet + the glob/minimatch cache family — and this time it resolves INTO our lockfile.** 13 npm advisories in-window: 4 HIGH on ws (unaborted decompression past the payload limit, event-loop blocking on frame parsing, uncaught TypeError on frame parsing, memory exhaustion via retained backing buffers — GHSA-8862-65x6-997w + GHSA-25qv-j4h4-x525 fix 8.23.4), 1 HIGH on js-yaml (GHSA-2xrw-5p2q-h55j, fix 4.3.3), 4 minimatch + 4 glob cache/ignore-pattern mediums and lows. Zero hits on the 91 live PINS — but bun.lock resolves all four families at vulnerable versions: **ws@8.23.2** (in-range for the two 8.23.4-fix highs, and it is a RUNTIME edge — resolved via `@hono/node-ws` and `@effect/platform-node-shared`), **js-yaml@4.3.2** (via xmlbuilder2), **minimatch@11.0.13** (fix 11.0.23, via glob), **glob@14.0.9** (in-range for w4g8 + ph72 — the fixes live only in glob 15.0.5+, so the 14-line is range-stuck until a parent bumps; glob's parent here is `@sentry/bundler-plugins`, build-lane). The 4.2.3 suite bump re-resolves the `@effect/platform-node-shared` subtree, so the rider should land ws@8.23.4 as a side effect — verify at fold time. Corroboration the burst is real: rocicorp/mono fixed the same four families in zero-cache the same window (21:45 "fix minimatch advisory", 00:31 "fix ws, js-yaml and glob advisories"). The npm bulk endpoint still 400s on single-pair probes (day 7+); the listing + lockfile-grep route held.

5. **The charts family shipped a three-publish burst — and the watch had drifted.** `@tanstack/charts` + `@tanstack/react-charts` published **1.7.0 (05:12/05:16), 1.7.1 (06:55/06:56), 1.7.2 (07:29/07:31) in-window** — the family's fastest burst on record, reaching 1.7.2 (the 1.6.0/1.6.1 line of 12-22 had slipped past the watch table). Watch-only: no census pin — the chart lane has no consumer yet. Also: BlockNote's canonical repo is **TypeCellOS/BlockNote** (10,463★, pushed in-window 23:33) — `blocknotejs/blocknote` 404s outright, and npm `@blocknote/core` 0.59.0's repository field points at TypeCellOS. Editor provenance for the lane when it reopens.

## In-window movers (live pins) — the rider

| pin | location | from → to | published | license / signal | mat. | content | verdict |
|---|---|---|---|---|---|---|---|
| `effect` | root + apps/stellarc-gateway | 4.2.1 (rider: 4.2.2) → **4.2.3** | 12-30 02:52 | MIT; release body read (30 patch bullets) | 5 | patch train #12261; 503 import sites at origin/main; the 4.2.4 queue is already 11 commits deep; 4.3.0 armed (#11339) | ADOPT — rider row |
| `@effect/platform-bun` | root | 4.2.1 (rider: 4.2.2) → **4.2.3** | 12-30 02:29 | MIT | 5 | suite tag; the node runtime's platform adapter | ADOPT — rider row |
| `@effect/sql-pg` | root | 4.2.1 (rider: 4.2.2) → **4.2.3** | 12-30 02:31 | MIT | 5 | suite tag | ADOPT — rider row |
| `@effect/opentelemetry` | root | 4.2.1 (rider: 4.2.2) → **4.2.3** | 12-30 02:32 | MIT | 5 | suite tag; the OTLP export path | ADOPT — rider row |
| `@aws-sdk/client-s3` + `s3-request-presigner` | root | 3.1196.0 (rider: 3.1199.0) → **3.1200.0** | 12-30 20:02/20:03 | Apache-2.0; release body read | 5 | routine weekly rotation: client endpoints 12-30, supplemental-docs CPU-time options, sagemaker; seam `packages/kaneo-legacy/src/storage/s3.ts:8` | ADOPT — rider row (re-target) |
| `@fontsource-variable/geist` + `geist-mono` | apps/web | 5.3.1 (rider: 6.0.1) → **6.0.2** | 12-30 15:27 | OFL-1.1 | 4 | silent font-pair bump; seam `apps/web/src/components/apps/AppFrame.tsx:1` | ADOPT — rider row (re-target) |

## Standing watches (re-checked)

| item | npm latest (date) | repo signal | note |
|---|---|---|---|
| effect | 4.2.3 (12-30) | Effect-TS/effect 18,105★ (+19), pushed 12-31T00:53 (in-window trunk) | **4.2.3 landed**; 4.2.4 queue 11 commits; #11339 4.3.0 armed |
| Bun | 1.5.0 (12-18) | oven-sh/bun 97,688★ (+34), pushed 12-31T01:09 (post-window) | no 1.5.1; canary 1.5.0-canary.20261230.1 in-window (14:19); NEVR-1215 rides 1.5.0 |
| ACP | 2.16.1 (12-24) | agentclientprotocol/typescript-sdk 280★, pushed 12-26 | no 2.17; the NEVR-309 target holds |
| MCP | sdk 1.32.3 / `@modelcontextprotocol/server` 2.6.0 (12-17) | modelcontextprotocol/typescript-sdk 14,030★, pushed 12-29 (pre-window) | quiet in-window; no 2.7 |
| @tanstack/db | 1.0.0-rc.1.10 (12-16) | TanStack/db 4,020★, pushed 12-30T17:33 (in-window) | push = branch work — zero default-branch commits in-window; 1.0 GA watch; the `rc` tag still points at 1.0.0-rc.1 |
| @tanstack/charts family | 1.7.2 (12-30) | — | **three in-window publishes 1.7.0→1.7.2**; watch-only, no census pin |
| Zero | 1.14.0 (12-28); canary 1.15.0-canary.2 (12-30 22:21) | rocicorp/mono 3,475★, pushed 12-31T01:11 (post-window) | the 1.15 line continues on head builds + canary — no stable; in-window commits = zero-cache CVR-index catchups (22:11) + the ws/js-yaml/glob/minimatch advisory fixes (21:45/00:31); stays unpinned (NEVR-335 executes on electric) |
| better-auth | 1.7.32 (12-23) | better-auth/better-auth 31,276★, pushed 12-29 (pre-window) | staged on #587; 1.8 GA watch (1.8.0-beta.13) |
| @sentry/node | 11.30.0 (12-29) | — | staged on #587 (the 12-31 set); no new publish |
| TypeScript | 7.1.2 (12-17) | — | **7.2.0-dev dailies stalled at 12-17 — day 14, the record gap extends again** |
| vite | 8.4.6 (12-24) | vitejs/vite 85,165★ (+37), pushed 12-31T00:13 (in-window) | no new 8.5 beta; 8.4.6 rides #587 |
| vitest | 5.1.2 (11-25) | vitest-dev/vitest 17,692★, pushed 12-31T01:05 (post-window) | 5.2.0-beta.3 stands |
| recharts | 3.11.3 (11-29) | recharts 28,000★ (+8), pushed 12-30T22:25 (in-window) | no 3.12; canary line quiet since 3.11.0-canary.10 |
| jazz-tools | 2.0.0-beta.11 (12-17) | garden-co/jazz 288★, pushed 12-31T01:11 (post-window) | no npm publish; REJECT holds |
| @electric-sql/client | 1.5.28 (09-09) | — | quiet; NEVR-335 executing |
| @livestore/livestore | 0.5.1 (11-23) | livestorejs 3,778★, pushed 12-30T22:19 (in-window) | **second consecutive push-without-snapshot day** — the branch push landed no default-branch commit and no npm publish; the merge-to-snapshot cadence stays broken |
| virtua | 0.56.1 (12-18) | inokawa/virtua 3,786★, pushed 12-26 | quiet |
| @automerge/automerge-repo | 3.0.0 (12-18) | — | quiet |
| @tiptap/core | 3.35.3 (12-18) | ueberdosis/tiptap 39,426★ (+8), pushed 12-30T00:53 (pre-window) | dead-lane pins at 3.31.4; blocknote 0.59.0 (12-22) stands; **TypeCellOS/BlockNote is the canonical repo now** (blocknotejs 404s) |
| @a2a-js/sdk | 1.3.0 (09-29) | — | quiet; no consumer |
| @playwright/test | 1.66.1 (12-17) | — | the 1.67 alpha line continues (1.67.0-alpha-2026-12-30, 05:16); watch armed |
| hono | 5.0.7 (12-30 11:00) | — | **#562's staged 5.0.6 went stale same-window**; the 4-line (in-tree 4.13.28) unchanged, security-only until 2027-04 |
| nodemailer | 11.4.1 (12-27) | — | staged on #562; latest holds |
| knip | 6.59.0 (12-27) | — | no 6.60; staged on #587 |

## Not riders

- Dead-lane movers (apps/stellarc-ui only): `@hookform/resolvers` **7.1.1** (11:32; pinned 5.9.1), `@tanstack/react-virtual` **3.15.6** (12:44; pinned 3.14.13), framer-motion **15.0.4** (11:04; pinned 14.0.0), highlight.js 12.0.0-beta.1 (02:57, beta line).
- Design-lane live pin: lucide-react **1.97.0** (06:18; apps/web pins 1.95.0) — already staged on #587 by the 12-30 design brief; `motion` 15.0.4 (11:03) is the same release on the dead lane.
- Pre-release lines: bun 1.5.0-canary, playwright 1.67 alphas, Zero 1.15 head builds + canary, highlight.js beta.
- Suite companions not pinned in the tree: `@effect/vitest` 4.2.3, `@effect/atom-react` 4.2.3, `@effect/ai-openai` 4.2.3, `create-effect-ui` 4.2.3.

## Proposals

1. **ADOPT — the 2027-01-01 rider set on #587.** Three re-targets of the staged set: effect 4.2.1→4.2.3 (root + apps/stellarc-gateway) + `@effect/{platform-bun, sql-pg, opentelemetry}` 4.2.1→4.2.3; the @aws-sdk pair 3.1199.0→3.1200.0; the geist pair 6.0.1→6.0.2. Ready-to-file brief posted on this issue; Talos files.
2. **RE-TARGET — #562 before it merges: hono 5.0.6→5.0.7.** The majors vehicle's first drift since staging (12-28); nodemailer 11.4.1, octokit, @types/bun, @hono/bun unchanged.
3. **WATCH re-arm.** effect 4.2.4 (11-commit queue forming) + 4.3.0 (#11339 armed), Zero 1.15.0 stable, Bun 1.5.1, better-auth 1.8 GA, TanStack/db 1.0 GA, MCP 2.7, ACP 2.17, TS 7.2 (day-14 dailies gap), vitest 5.2 GA, playwright 1.67, recharts 3.12, @tanstack/charts 1.8 (the burst lane), hono 4-line EOL (2027-04), livestore (broken snapshot cadence, day 2).

## Method & verification

- Census: manifest walk at `origin/main @ a982e739` from the `scout/2026-12-31-libraries` worktree off `origin/dev @ d1081e0f`; external-pin extraction across deps/devDeps/peers/optional/overrides (`workspace:` skipped); live/dead split (dead = apps/stellarc-ui only) — 91/87, byte-identical to 12-30 (diff-verified empty); main's in-window merges verified PR-by-PR.
- npm: 198-name universe (census 178 + standing-watch extras); threaded packument sweep on registry.npmjs.org; in-window keyed on publish **time** (W0 ≤ t < W1), never version strings; 18 universe packages published in-window (6 live-pin families → the rider rows; 4 dead-lane; 4 pre-release lines; lucide design-lane; hono-majors drift), and the family probes add the charts pair (6 publishes), `@effect/ai-openai`, `@effect/atom-react`, `create-effect-ui` to the in-window count; every mover's pin + manifest location re-verified in-repo; movers' usage seams grep-verified at origin/main (effect 503 sites, aws `packages/kaneo-legacy/src/storage/s3.ts:8`, geist `apps/web/src/components/apps/AppFrame.tsx:1`, hono 64 sites).
- GitHub: `gh api` for repos (stars, pushed_at, license), releases + release **bodies** (`effect@4.2.3` read in full — 30 patch bullets; aws `js-v3.1200.0` read), effect trunk commits + train PRs (#12261 merged 02:23:57Z; #11339 open), stellarc vehicle + queue state (PR objects for #587/#562; #587's 8 patch files read in full — the staged set verified from the package.json hunks; review-decision grouping), the advisory listing (13 in-window; vulnerable ranges cross-checked against bun.lock resolutions ws@8.23.2 / js-yaml@4.3.2 / minimatch@11.0.13 / glob@14.0.9, dependents traced) + the bulk-endpoint probe (still 400 on single-pair, day 7+).
- Post-window reads marked as such and excluded from mover counts: bun push 01:09, vitest push 01:05, rocicorp push 01:11 + commit 8e379c25 01:04, garden-co/jazz push 01:11.
- Platform: this run = NEVR-1403 (autopilot "Scout: libraries"); PR `scout(libraries): 2026-12-31` → `dev`; one ADOPT brief posted as a comment; issue → `in_review`.

## INDEX budget

31 rows re-dated + 1 new row (the 2027-01-01 rider set). 548 → 549 lines.
