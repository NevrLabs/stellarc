# Scout: libraries — 2026-12-29 (NEVR-1371)

**Window**: W0 `2026-12-28T01:03:56Z` → W1 `2026-12-29T01:06:44Z` (24h).

**Census base**: `origin/main @ f594918e` — main moved 9 commits past `369df69f` (the 12-28 base), every one of them the **#650 feat/auth-refusals chain** (merged 12-28T02:29:31Z, in-window; sign-ins and refused tokens in the audit trail). Zero dependency changes: 17 manifests, **178 external names (91 live / 87 dead-only) — the split is byte-identical to 12-25/12-28**; the fold era's live-name count holds at 91.

**Branch**: `scout/2026-12-29-libraries` off `origin/dev @ 94fc25c3`.

**Vehicles**: **#587** (the fold-chain rider) **REBASED + CLEAN** — re-pushed in-window 12-28T14:56:50Z, now `MERGEABLE/CLEAN`, 296+/170− over 8 files, carrying **NEVR-1351** (the 12-28 set: knip 6.59.0 + postgres 4.4.0 + the geist pair 6.0.1) **and NEVR-1362** (the 12-29 set: apps/web oxlint 1.100.0, the design lane's brief) — the 12-28 rebase-first brief executed in full, registry rows appended per the convention; **0 review decisions**. **#562** (the majors lane) re-pushed 12-28T04:24:00Z — hono 5.0.6 + `@hono/bun` 1.0.3 + nodemailer 11.4.1 + octokit 5.0.7 + `@types/bun` 1.5.0 + the kaneo-legacy v5 migration treatment; CLEAN, 0 reviews. **#659 NEW** ("chore(deps): rotate everything to latest — 2026-12-28", 12-28T04:27:17Z, base main, 538+/774−, 13 files): **DIRTY at creation** — see headline 2. Queue **117 open** (92 main / 21 dev / 1 each deploy-workerd, effect/v4, agent/nevr-315, agent/nevr-670) with the runs' **first CHANGES_REQUESTED on record: #429** (NEVR-983 held-task reporting, updated 12-28T20:45Z) — 116 of 117 still at zero review decisions.

## Headlines

1. **The fold chain executed both 12-28 briefs — and the review gate finally moved, on someone else's PR.** #587 was rebased onto main and re-pushed in-window with NEVR-1351 and NEVR-1362 both vehicled; #562 was refreshed 10 hours earlier. The queue's first non-empty review decision in the recorded sweep history landed on #429 (changes requested), not on any fold vehicle. The bottleneck is unchanged and it is not the pin flow: it is review.

2. **#659 is dirty at birth and would reintroduce a dead name.** The new "rotate everything" branch conflicts with main because it still pins **`@better-auth/drizzle-adapter` 1.7.32 — the exact name main removed in the kaneo-sql exit** (with `drizzle-orm`; census-verified: zero drizzle names at f594918e). Its staged set is one rotation stale: oxlint 1.99.0 (rider stages 1.100.0), the @aws-sdk pair 3.1197.0 (npm at 3.1198.0), and from-versions (`better-auth 1.7.30`, `lucide 1.94.0`, `oxlint 1.98.0`, `vite 8.4.4`) that date its base to the 12-21 main state. Merging it as-is would undo the census's first live-name removals. Triage brief filed — proposal 2.

3. **Three live pins moved in-window — the next rider set.** The `@aws-sdk` pair 3.1197.0→**3.1198.0** (12-28 19:53/19:56; the rider's staged 3.1197.0 is already one publish behind; consumer seam: `packages/kaneo-legacy/src/storage/s3.ts`), `turbo` 2.11.17→**2.11.18** stable (12-28 22:21; MIT, 31,545★; release-body-verified: cap remote-cache download size before spooling, stop collapsing same-named files across root dependencies, **invalidate affected workspaces when a Bun artifact changes — our exact monorepo shape**, bound Rust profile members and tarball URLs), `oxc-parser` 0.164.0→**0.165.1** (12-28 12:07/14:54; the 0.165.0 crates line is BREAKING-flagged — one-table keyword matching + one-character punctuator kinds; our seam is two typed-AST sites: llmgw `provider-adapter-guard-check.ts:14` `parseSync` and toolgw `integration-registry-check.ts`, whose comments already record pinned-version-dependent parser fields — the bump is a rider row with a run-the-guards condition, never a blind bump). Brief filed — proposal 1.

4. **Zero 1.14.0 shipped stable, the 1.15 line opened, and the slug law fired a second time.** npm `@rocicorp/zero` **1.14.0** (12-28T21:54) = canary.7 + one fix (zero-cache: handle socket errors during WebSocket handoff; compare-verified, `zero/v1.14.0-canary.7...zero/v1.14.0` ahead 1). Same evening: `zero/v1.15.0-canary.0/.1` tags + 1.15.0-head npm builds. Repo truth: **`rocicorp/mono`** (the npm repository field; `rocicorp/zero` 404s with no redirect — the effect-lang→Effect-TS law's second firing this month; registry-is-truth, resolve the slug before every repo read). Apache-2.0, 3,475★, pushed 12-28T22:17Z; sibling `rocicorp/drizzle-zero` active (298★, pushed 22:47Z). Zero stays unpinned for Stellarc (the sync lane rides @electric-sql/client + @tanstack/db) — WATCH, not a candidate while NEVR-335 executes.

5. **Security: quiet for our names; the bulk endpoint is still broken (day 5+).** In-window advisory listing: a six-pack of Forge X.509 fixes, a Validator RCE in the checker service, and a Tapflow trio — `forge`/`validator`/`tapflow` are all census-absent, so nothing touches the 91 live names. The npm bulk endpoint still 400s "Invalid request payload input" on single-pair probes; the listing + per-GHSA fallback held.

## In-window movers (live pins) — the rider

| pin | location | from → to | published | license / signal | mat. | content | verdict |
|---|---|---|---|---|---|---|---|
| `@aws-sdk/client-s3` + `s3-request-presigner` | root | 3.1196.0 (rider: 3.1197.0) → **3.1198.0** | 12-28 19:53/19:56 | Apache-2.0; the standard weekly cadence | 5 | routine rotation; consumer seam `packages/kaneo-legacy/src/storage/s3.ts` | ADOPT — rider row |
| `turbo` | root devDeps | 2.11.17 → **2.11.18** | 12-28 22:21 | MIT; 31,545★; release body read | 5 | remote-cache download-size cap, same-named-file collapse fix, **Bun-artifact invalidation** (our monorepo shape), Rust profile/tarball bounding | ADOPT — rider row |
| `oxc-parser` | root devDeps | 0.164.0 → **0.165.1** | 12-28 12:07/14:54 | MIT; oxc-project/oxc 24,074★, pushed 12-28 23:21 | 4 | 0.165.0 BREAKING-flagged lexer pair (one-table keywords, one-char punctuator kinds); napi JS surface unchanged in the release notes, but our toolgw typed walks carry pinned-version field notes | ADOPT — rider row, run the guard-checks |
| `oxlint` | apps/web | 1.99.0 → **1.100.0** | 12-28 10:09 | MIT; design beat's brief | 4 | features release | already vehicled — **NEVR-1362** on #587 (re-verified) |
| `@sentry/node` | root (11.29.0) | v10 line: 10.78.3 | 12-28 16:26 | the `v10` dist-tag backport line | 5 | 11.x is our pin and is quiet; the maintenance line lives — no rider | WATCH (curiosity) |

## Standing watches (re-checked)

| item | npm latest (date) | repo signal | note |
|---|---|---|---|
| effect | 4.2.2 (12-23) | Effect-TS/effect 18,073★, pushed 12-28T18:42 = branch work | **0 in-window trunk commits**; train #12261 "Version Packages" + #11339 "Release queue: minor" both open, unchanged since 12-27 — 4.3.0 stays armed; suite tree re-counted: 54 package dirs across 10 families (ai 7, atom 3, chat 5, platform 6, sql 12, tools 14, ui 4, + core/otel/vitest); `@effect/atom`, `@effect/ui`, `@effect/opentui` still 404 while their bindings ship |
| Bun | 1.5.0 (12-18) | oven-sh/bun 97,627★ (+30), pushed 12-29T01:03 = branch work | no 1.5.1; canary only; NEVR-1215 rides 1.5.0 |
| ACP | 2.16.1 (12-24) | agentclientprotocol/typescript-sdk 279★, pushed 12-26 | no 2.17; watch carries |
| MCP | sdk 1.32.3 / `@modelcontextprotocol/server` 2.6.0 (both 12-17) | modelcontextprotocol/typescript-sdk 14,019★, pushed 12-28T18:34 = branch work | no npm release in-window; active trunk |
| @tanstack/db | 1.0.0-rc.1.10 (12-16) | TanStack/db 4,021★, pushed 12-26 | 1.0 GA watch |
| Zero | **1.14.0** (12-28); head 1.15.0-head-* | **rocicorp/mono** (slug corrected) 3,475★, Apache-2.0, pushed 12-28T22:17 | the 1.14 watch fired; 1.15 canary line open |
| better-auth | 1.7.32 (12-23) | — | no publish in-window; 1.8 GA watch; staged on #587/#562/#659 |
| @sentry/node | 11.29.0 (12-21) | — | 11.x quiet; v10 backport line active (not our pin) |
| TypeScript | 7.1.2 (12-17) | — | **the 7.2.0-dev dailies are stalled at 12-17 — 12 days, the record gap extends** |
| vite | 8.4.6 (12-24); beta 8.5.0-beta.0 (12-24) | — | no new beta in-window; 8.4.6 rides #587 |
| vitest | 5.1.2 (11-25); 5.2.0-beta.3 (12-16) | — | quiet |
| recharts | 3.11.3 (11-29) | 7 in-window trunk commits (typing cleanups + a CI test speedup) | "3.12 forming" is cooling, not accelerating; decision parked at the apps/web chart surface |
| jazz-tools | 2.0.0-beta.11 (12-17) | — | quiet; REJECT holds |
| @electric-sql/client | 1.5.28 (09-09) | — | quiet; NEVR-335 executing |
| @livestore/livestore | 0.5.1 (11-23) | livestorejs 3,778★, pushed 12-28T11:48 | **six 0.0.0-snapshot-* npm publishes in-window** — the merge-to-snapshot cadence is live; stable line unchanged |
| virtua | 0.56.1 (12-18) | — | quiet |
| @automerge/automerge-repo | 3.0.0 (12-18) | — | quiet |
| @tiptap/* / blocknote | 3.35.3 (12-18) / 0.59.0 (12-22) | — | dead-lane pins; prosemirror-view 1.46.0 (12-27) unpinned |
| @a2a-js/sdk | 1.3.0 (09-29) | — | quiet; no consumer |
| @playwright/test | 1.66.1 (12-17); 1.67.0-alpha dailies | — | 1.67 watch armed |
| hono | 5.0.6 (12-26) | honojs/hono 33,709★, pushed 12-28T05:49 = branch work | v5 staged on #562; 4.13.28 pinned; 4-line security-only until 2027-04 |
| nodemailer | 11.4.1 (12-27) | — | staged on #562; the address-parser rewrite is the reason we want it |

## Not riders

- Dead-lane movers (stellarc-ui only): `@tanstack/react-virtual` 3.15.5 (12-28 16:55), `@hookform/resolvers` 7.0.37.
- Design-lane: the radix rc burst (12-28T01:11Z) — the design beat owns it; dead-lane for libraries.
- Pre-release lines: turbo 2.11.18-canaries (superseded by the stable the same evening), bun 1.5.0-canary, playwright 1.67 alphas, Zero 1.15 head builds.
- `@livestore/livestore` snapshot publishes — cadence signal, not a pin.
- `@sentry/node` 10.78.3 — v10 backport tag; our pin is the 11.x line.

## Proposals

1. **ADOPT — the 12-30 rider set on #587.** The vehicle is CLEAN after the in-window rebase; append the next set: the `@aws-sdk` pair 3.1198.0, turbo 2.11.18, oxc-parser 0.165.1 (with the run-the-guards condition — the toolgw typed walks are pinned-version-sensitive). Ready-to-file brief posted on this issue; Talos files.
2. **ADOPT — triage #659 before it calcifies.** Rebase onto main resolving the drizzle rows toward REMOVAL (the kaneo-sql exit stands), re-derive the staged set at current latest, or close as superseded by the rider chain (its live names already ride #587) with the majors lane staying on #562. Ready-to-file brief posted on this issue; Talos files.
3. **WATCH re-arm (no vehicle).** effect 4.3.0 (train unchanged since 12-27), Zero 1.15 (canary line open), Bun 1.5.1, better-auth 1.8, TanStack/db 1.0 GA, MCP 2.7, ACP 2.17, TS 7.2 (the 12-day dailies gap), vitest 5.2 GA, playwright 1.67, recharts 3.12 (cooling), hono 4-line EOL (2027-04), livestore (snapshot cadence).

## Method & verification

- Census: manifest walk at `origin/main @ f594918e` from the `scout/2026-12-29-libraries` worktree off `origin/dev @ 94fc25c3`; external-pin extraction across deps/devDeps/peers/optional/overrides (`workspace:*` skipped); live/dead split (dead = apps/stellarc-ui only) — 91/87, byte-identical to 12-28.
- npm: 211-name universe (census 178 + standing-watch extras); threaded packument sweep on registry.npmjs.org; in-window keyed on publish **time** (W0 ≤ t < W1), never version strings; every mover's pin + manifest location re-verified in-repo; movers' usage seams grep-verified at origin/main.
- GitHub: `gh api` for repos (stars, pushed_at, license), releases + release bodies (turbo 2.11.18, oxc crates 0.165.0/.1, Zero compare `zero/v1.14.0-canary.7...zero/v1.14.0`), effect tags/train PRs/in-window trunk commits, stellarc vehicle + queue state (PR views, diffs read from #587/#562/#659 patch files, review-decision grouping), the advisory listing + bulk-endpoint probe.
- Platform: PR `scout(libraries): 2026-12-29` → `dev`; two ADOPT briefs posted as comments; issue → `in_review`.

## INDEX budget

27 rows re-dated + 2 new rows (the 12-30 rider set; the #659 rotate-everything vehicle). 528 → 531 lines.
