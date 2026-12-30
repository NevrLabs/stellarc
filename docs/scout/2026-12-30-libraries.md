# Scout: libraries — 2026-12-30 (NEVR-1392)

**Window**: W0 `2026-12-29T01:06:44Z` → W1 `2026-12-30T01:03:58Z` (24h).

**Census base**: `origin/main @ e44d5a66` — main moved 32 commits past `f594918e` (the 12-29 base), every one of them the **auth chain** (#665 a platform owner ends somebody's sign-ins, #666 people/organizations/memberships import, #669 locked-out-owner recovery + restored backup state, #670 signing-key rollover + instance-secret change — the first three merged in-window, #670 25 min post-window at 02:10:20Z). Zero dependency changes: 17 manifests, **178 external names (91 live / 87 dead-only) — byte-identical to 12-29** (manifest diff verified empty); the fold era's live-name count holds at 91.

**Branch**: `scout/2026-12-30-libraries` off `origin/dev @ 3537eedb`.

**Vehicles**: **#587** (the fold-chain rider) **CLEAN, +379/−222 over 8 files, updated 12-29T02:52Z** — the 12-29 brief's append **executed in full**: the diff now stages the 12-30 set (turbo 2.11.18, oxc-parser 0.165.1, the @aws-sdk pair 3.1198.0) on top of the accumulated chain (effect 4.2.2 + `@effect/platform-bun`/`sql-pg`/`opentelemetry` 4.2.2, the better-auth 1.7.32 four-package set, ACP 2.16.1, knip 6.59.0, postgres 4.4.0, the geist pair 6.0.1, oxlint 1.100.0, vite 8.4.6, the tanstack router/start pair, lucide 1.96.0, croner 11.2.1, `@hono/node-server` 2.2.0), registry ledger `.forge/rider-registry.tsv` +123/−6 — **still 0 review decisions**. **#562** (the majors lane) unchanged — CLEAN, 102+/126−, last push 12-28T04:24Z (pre-window); hono 5.0.6 + `@hono/bun` 1.0.3 + nodemailer 11.4.1 + octokit 5.0.7 + `@types/bun` 1.5.0. **#659 CLOSED** (the rotate-everything vehicle) — closed unmerged 12-29T01:31:39Z, 25 minutes into the window (headline 1). Queue **122 open** (96 main / 22 dev / 1 each deploy-workerd, effect/v4, agent/nevr-315, agent/nevr-670) — #429 still the only non-empty review decision (CHANGES_REQUESTED), 121 at zero. In-window merges: all four 12-29 scout PRs landed on dev (#664 libraries 01:26, #667 cross-platform 07:52, #671 design 13:44, #674 competitors 21:33) plus the auth trio on main. No new dep vehicles: the six new PRs (#668 CI, #672 auth, #673/#675/#676/#677 the pinned-law quartet from the 12-29 competitor briefs) are feature/docs work.

## Headlines

1. **The 12-29 cycle closed itself out inside this window's first 25 minutes — the fastest brief→execution pair on record.** The NEVR-1371 comment timeline: briefs posted 01:18:09/13, the run's done-comment 01:18:18, a triage agent verified the report ("report verified accurate, docs PR merged, both ADOPT proposals filed and dispatched, zero rejections") at 01:29:41 with #664 squash-merged to dev as `8a88b8d8` at 01:26, and **#659 closed unmerged at 01:31:39 — 13m26s after the triage brief posted** (previous record: 42 min, 12-21). The superseded route won exactly as briefed: the drizzle reintroduction never merged, the rider chain owns the pins, #562 owns the majors. The rotate-everything lane lived 25 hours — created 12-28 04:27, dirty at birth, dead without a merge. The fold era's first vehicle closure.

2. **The 12-30 rider set is already staged on #587 — same-day brief-to-vehicle.** The dispatched brief executed onto the vehicle at 02:52Z (~94 min after filing): the aws pair 3.1198.0, turbo 2.11.18, oxc-parser 0.165.1 now sit in the package.json patches, the registry ledger grew +123/−6, and the vehicle's diff went 296+/170− → +379/−222. The pin flow is solved end-to-end (publish → brief → file → stage, all inside one day). Still zero review decisions on the vehicle — day 8 of the zero-review streak; review, not the pin flow, is the bottleneck.

3. **Two live pins moved in-window — the 12-31 rider set.** `@sentry/node` 11.29.0→**11.30.0** (12-29 13:52; release-body-verified: astro `trackClientIp` deprecated for v12 removal, new `/nitro` + `/vite` entry points for Bun/Deno Nitro apps, `dataCollection.hostName`; `@sentry/core` and the census-absent `@sentry/effect` landed the same minute — the v11 line moves in lockstep; consumer seam `packages/kaneo-legacy/src/instrument.ts:4` `Sentry.init`) and the `@aws-sdk` pair 3.1198.0→**3.1199.0** (12-29 19:54/19:57; sigv4 + xml codec performance, bowser floor 2.15.0, the weekly client-endpoints cadence; seam `packages/kaneo-legacy/src/storage/s3.ts:8`). Brief filed — proposal 1.

4. **The effect trains woke, and the 4.2.3 patch line cleared the station post-window.** First train movement since 12-27: three trunk commits in-window (12-29 06:07 Combobox autoHighlight fix, 09:07 proxy-process replacement after socket deletion #12437, 09:47 VirtualList kept in place when a row above resizes during scroll #12618) with #12261 + #11339 both updated 12-29 09:58/09:59. Post-window at 02:23:40Z the **Version Packages PR #12261 merged** — the 4.2.3 patch train (a 100-file release PR, 17+ changelog bumps: the `@effect/ai-*` family, `@effect/atom-react`…) is releasing; the registry re-read at 03:15Z still shows 4.2.2 latest (publish pending). The 4.3.0 minor queue #11339 stays open, re-timestamped 02:24. Rider implication: the next effect fold's from-version is 4.2.2→4.2.3, **not** 4.3.0.

5. **Security: the loudest advisory window on record — and none of it ours.** 63 npm advisories published in-window, dominated by an html-minifier family burst, a node-forge X.509 pack, tar/minimatch, vite-plus (a vite *fork*, not vite) and the cubejs/mongoose tails — **zero live-name hits** (all 91 live names probed). The npm bulk endpoint still 400s "Invalid request payload input" on single-pair probes — day 6+; the listing + per-GHSA fallback held.

## In-window movers (live pins) — the rider

| pin | location | from → to | published | license / signal | mat. | content | verdict |
|---|---|---|---|---|---|---|---|
| `@sentry/node` | root | 11.29.0 → **11.30.0** | 12-29 13:52 | MIT; release body read | 5 | astro `trackClientIp` deprecated (v12 removal), `/nitro` + `/vite` entry points for Bun/Deno Nitro, `dataCollection.hostName`; `@sentry/core` + `@sentry/effect` 11.30.0 same minute; seam `packages/kaneo-legacy/src/instrument.ts:4` | ADOPT — rider row |
| `@aws-sdk/client-s3` + `s3-request-presigner` | root | 3.1198.0 (rider: 3.1198.0) → **3.1199.0** | 12-29 19:54/19:57 | Apache-2.0; the standard weekly cadence | 5 | routine rotation: sigv4 + xml codec perf, bowser min 2.15.0, client endpoints 12-29; seam `packages/kaneo-legacy/src/storage/s3.ts:8` | ADOPT — rider row (re-target) |

## Standing watches (re-checked)

| item | npm latest (date) | repo signal | note |
|---|---|---|---|
| effect | 4.2.2 (12-23) | Effect-TS/effect 18,086★ (+13), pushed 12-30T02:24 = the Version-Packages merge | 3 in-window trunk commits (first since 12-27); trains updated 09:58/09:59; **post-window 02:23 Version-Packages merged — the 4.2.3 patch line releasing, registry not yet showing it**; minor queue #11339 open — 4.3.0 stays armed; `@effect/atom` + `@effect/ui` + `@effect/opentui` still 404 while their bindings ship |
| Bun | 1.5.0 (12-18) | oven-sh/bun 97,654★ (+27), pushed 12-30T02:25 = post-window trunk work | no 1.5.1; canary 1.5.0-canary.20261229.1 in-window (12-29 14:15); NEVR-1215 rides 1.5.0 |
| ACP | 2.16.1 (12-24) | agentclientprotocol/typescript-sdk 279★, pushed 12-26 | no 2.17; watch carries |
| MCP | sdk 1.32.3 / `@modelcontextprotocol/server` 2.6.0 (both 12-17) | modelcontextprotocol/typescript-sdk 14,026★, **pushed in-window 12-29T10:06** | no npm release in-window — branch work; no 2.7 |
| @tanstack/db | 1.0.0-rc.1.10 (12-16) | TanStack/db 4,021★, pushed 12-26 | 1.0 GA watch; the `rc` dist-tag still points at 1.0.0-rc.1 |
| Zero | 1.14.0 (12-28); head 1.15.0-head-b8f74dc9-20261229 | rocicorp/mono 3,476★, pushed in-window 12-29T18:16 | **the 1.15 line continues on head builds only** — no 1.15.0 stable, no new canary tags; stays unpinned (NEVR-335 executes on electric) |
| better-auth | 1.7.32 (12-23) | — | no publish in-window; staged on #587, day 11; 1.8 GA watch |
| @sentry/node | **11.30.0 (12-29)** | — | **in-window — rider row**; the v10 backport line (10.78.3) quiet today |
| TypeScript | 7.1.2 (12-17) | — | **the 7.2.0-dev dailies stalled at 12-17 — 13 days, the record gap extends again** |
| vite | 8.4.6 (12-24); beta 8.5.0-beta.0 (12-24) | vitejs/vite 85,128★, pushed in-window 12-30T00:04 | no new beta; 8.4.6 rides #587; post-midnight trunk push, no 8.5 |
| vitest | 5.1.2 (11-25); 5.2.0-beta.3 (12-16) | — | quiet |
| recharts | 3.11.3 (11-29) | recharts 27,992★, pushed 12-30T01:17 (13 min post-window) | "3.12 forming" is cooling; the canary line quiet since 3.11.0-canary.10 |
| jazz-tools | 2.0.0-beta.11 (12-17) | garden-co/jazz 286★, pushed in-window 12-30T00:22 | no npm publish; REJECT holds |
| @electric-sql/client | 1.5.28 (09-09) | — | quiet; NEVR-335 executing |
| @livestore/livestore | 0.5.1 (11-23) | livestorejs 3,778★, pushed in-window 12-29T22:54 | **zero snapshot publishes — the first push-without-snapshot day on record** (the merge-to-snapshot cadence broke); stable line unchanged |
| virtua | 0.56.1 (12-18) | — | quiet |
| @automerge/automerge-repo | 3.0.0 (12-18) | — | quiet |
| @tiptap/* / blocknote | 3.35.3 (12-18) / 0.59.0 (12-22) | ueberdosis/tiptap 39,418★, pushed in-window 12-30T00:53 | dead-lane pins; prosemirror-view 1.46.0 (12-27) unpinned |
| @a2a-js/sdk | 1.3.0 (09-29) | — | quiet; no consumer |
| @playwright/test | 1.66.1 (12-17); 1.67.0-alpha-2026-12-29 | — | the 1.67 alpha line continues (12-29 05:26); watch armed |
| hono | 5.0.6 (12-26) | — | v5 staged on #562; 4.13.28 pinned (`latest-4` tag); 4-line security-only until 2027-04 |
| nodemailer | 11.4.1 (12-27) | — | staged on #562; the address-parser rewrite is the reason we want it |

## Not riders

- Dead-lane movers (stellarc-ui only): `@hookform/resolvers` **7.1.0** (five publishes in-window: 7.0.38→7.0.41 + the 7.1.0 minor), the shiki trio **4.8.3** (12-29 03:05/03:06), `marked` **18.4.5** (12-29 04:13 — the 18 minor line keeps decaying on the dead lane).
- Pre-release lines: bun 1.5.0-canary, playwright 1.67 alphas, Zero 1.15 head builds.
- `glob` 15.0.19/15.0.20 (12-29 04:03/18:55) — transitive-only (the advisory-watch name), not a pin; `@sentry/core` + `@sentry/effect` 11.30.0 — lockfile companions of the `@sentry/node` pin, not separate rows.

## Proposals

1. **ADOPT — the 12-31 rider set on #587.** The vehicle is CLEAN with the 12-30 set staged; append the next set: `@sentry/node` 11.30.0 + the @aws-sdk pair re-target 3.1198.0→3.1199.0. Ready-to-file brief posted on this issue; Talos files.
2. **WATCH re-arm (no vehicle).** effect 4.2.3 (the post-window Version-Packages merge — next window's from-version question) + 4.3.0 (minor queue #11339 open), Zero 1.15.0 (head line, no stable), Bun 1.5.1, better-auth 1.8, TanStack/db 1.0 GA, MCP 2.7, ACP 2.17, TS 7.2 (the 13-day dailies gap), vitest 5.2 GA, playwright 1.67, recharts 3.12 (cooling), hono 4-line EOL (2027-04), livestore (the broken snapshot cadence).

## Method & verification

- Census: manifest walk at `origin/main @ e44d5a66` from the `scout/2026-12-30-libraries` worktree off `origin/dev @ 3537eedb`; external-pin extraction across deps/devDeps/peers/optional/overrides (`workspace:*` skipped); live/dead split (dead = apps/stellarc-ui only) — 91/87, byte-identical to 12-29 (diff-verified empty).
- npm: 214-name universe (census 178 + standing-watch extras); threaded packument sweep on registry.npmjs.org; in-window keyed on publish **time** (W0 ≤ t < W1), never version strings; 14 packages published in-window (3 live-pin packages → 2 rider rows, 5 dead-lane, 3 pre-release lines, 3 lockfile/transitive companions); every mover's pin + manifest location re-verified in-repo; movers' usage seams grep-verified at origin/main.
- GitHub: `gh api` for repos (stars, pushed_at, license), releases + release bodies (`@sentry/node` 11.30.0, aws-sdk v3.1199.0 — both read in full), effect trunk commits + train PRs (#12261 merged post-window 02:23, its 100-file diff read — 17+ 4.2.3 changelog bumps; #11339 open, re-timestamped 02:24), stellarc vehicle + queue state (PR objects for #587/#562/#659/#664–#677; #587's 8 patch files read in full; review-decision grouping), the advisory listing + bulk-endpoint probe (still 400 on single-pair, day 6+).
- Post-window reads marked as such and excluded from mover counts: effect Version-Packages merge 02:23, #670 merge 02:10, bun push 02:25, recharts push 01:17, effect registry re-read 03:15.
- Platform: the 12-29 issue's comment timeline (NEVR-1371) read for the brief→execution clock; PR `scout(libraries): 2026-12-30` → `dev`; one ADOPT brief posted as a comment; issue → `in_review`.

## INDEX budget

18 rows re-dated + 1 new row (the 12-31 rider set). 540 → 541 lines.
