# Scout report — 2026-12-15 (libraries)

**Run:** NEVR-1141 (autopilot, beat: libraries). **Window:** 2026-12-14T01:05:00Z → 2026-12-15T01:15Z (read time). **Effective scope is TWO days:** the 12-14 libraries run's report rides unmerged PR #504 — its rider brief (knip 6.56.0, nodemailer 10.6.7, @tanstack/react-hotkeys 0.38.0) was **never executed**, so this run carries both windows forward and supersedes #504 (same precedent as #500 over #498).

**Vehicles:** rider = PR #391 (head `3398268a`, unchanged since 12-13 02:21Z), rotation = PR #449, effect train = #11662. **Census:** 212 names at `3398268a` (17 manifests + root + `bun.lock`), zero registry fetch errors, ~20 in-window publishes. Method unchanged: plain-name lock census, npm dist-tags as release truth, every claim re-read at the primary source this run.

---

## The headline: the rider vehicle is RED, and that is why the 12-14 brief never folded

The 12-14 report verified #391 as "OPEN, clean, mergeable, 25 commits, updated 02:21:21Z." **Mergeable is not green.** `gh pr checks 391` at this run's read:

- **`foundation` — FAIL (since 2026-12-13T02:21:05Z, i.e. ~35 seconds after the 12-13 fold landed).** The failing step is `bun run lint` → `biome check .` → **3 format errors**: `apps/toolgw/src/integration-types.ts`, `apps/toolgw/src/integrations.ts`, `apps/toolgw/src/openapi-operation.ts` — all "Formatter would have printed the following content" (run 49055875022, job 150895692970, log read this run). The 12-13 fold (NEVR-1117: biome 2.6.9→2.6.11 + hono 4.13.26 + minimatch 11.0.13, sharing head `3398268a` with the NEVR-1094 lucide fold) landed the format drift: biome 2.6.11's formatter wants different output for three toolgw files that no gate re-ran.
- **`bundle-signed` (macos + windows) — FAIL (expected).** Both jobs end "fail closed on missing Windows/macOS signing secret (T07/O2)" — the deliberate fail-closed signing gates from the desktop lane, not a regression; GitHub still reports the PR mergeable, so these are not the blocker. The lint failure is.

The 12-14 report pre-registered exactly this tripwire: *"if the libraries rider ever waits >24h for a fold, the vehicle's standing-PR property has failed and the next run should say so in these terms."* It waited >48h. **The standing-PR property has FAILED** — the fold chain did not stall on review latency; the vehicle broke its own lint gate at the fold and no brief can execute onto a red vehicle. The repair is a three-file `biome check --write`, and it rides this run's brief (P1).

## The rider brief (P1 — ADOPT, filable): the accumulated 12-bump set + the format repair

Largest single rider brief since the vehicle's opening weekly fold. Each bump verified at the registry this run; exposure greps run at `3398268a`.

| # | Bump | Pins | Class | Verified |
|---|------|------|-------|----------|
| 1 | hono 4.13.26 → **4.13.27** | root + contracts + api/gateway (the 12-13 fold set) | SECURITY (5 GHSAs) | npm 12-14 08:28:53Z, dist-tag `latest-4` |
| 2 | @hono/node-server 2.1.11 → **2.1.12** | kaneo-legacy | WS-upgrade hardening | npm + repo PRs #438/#440/#441 |
| 3 | vite 8.4.2 → **8.4.3** | apps/web | additive | npm, in-window |
| 4 | oxlint 1.97.x → **1.98.0** | lint train | **BREAKING CLI** (`--no-ignore` semantics) | npm; zero `--no-ignore` usage grepped in tree |
| 5 | oxc-parser 0.162.x → **0.163.0** | lint train | same train | npm, in-window |
| 6 | @aws-sdk/client-s3 3.1186.x → **3.1190.0** | pinned pair | docs-only | npm, in-window |
| 7 | @aws-sdk/s3-request-presigner 3.1186.x → **3.1190.0** | pinned pair | docs-only | npm, in-window |
| 8 | ioredis 6.1.x → **6.2.0** | kaneo-legacy (redis) | bugfix-only minor | npm, in-window |
| 9 | @types/react 19.3.3 → **19.3.4** | apps/web + stellarc-ui | types-only | npm, in-window |
| 10 | knip 6.55.0 → **6.56.0** | gate lockstep | dead-code gates | carried from the unexecuted 12-14 brief; 6.56.1 still GitHub-only |
| 11 | nodemailer 10.6.6 → **10.6.7** | kaneo-legacy | security-class | carried from 12-14 |
| 12 | @tanstack/react-hotkeys 0.37.0 → **0.38.0** | apps/web (LIVE pin) | feature release; core @tanstack/hotkeys 0.50.0 lock-side | npm 12-13 22:06:45Z (core 22:08:04Z); census watch-name corrected |

**Plus two non-bump instructions:** (a) re-run `bunx biome check --write` on the three toolgw files (or `biome format --write apps/toolgw/src`) so `bun run lint` goes green at the new head; (b) re-arm the effect pin read at fold time — the 4.3.0 train (#11662) is still untagged, so `effect 4.2.1` stands until the tag lands.

**Exposure verification for the security bumps (greps at `3398268a`):** the five hono 4.13.27 GHSA surfaces are `app.mount(`, `.except(`, `LinearRouter`, `TrieRouter`, `hono/quick`, `validator(`, `serveStatic`, `toSSG` — **zero usage in the tree**. The live hono app is `packages/kaneo-legacy/src/index.ts:5-14` (`serve` from @hono/node-server, `createNodeWebSocket`/`injectWebSocket` from @hono/node-ws, `Hono`, `hono/cors`, `upgradeWebSocket`); its routes use no regexp params, no `app.mount`, no `validator()` — valibot parses manually. So the GHSAs are class-adjacent, not surface-direct — but the release is a security release on our pinned line, and the hardening law says it rides. The @hono/node-server 2.1.12 fixes (#441 abort the upgrade-request signal when the client disconnects; #440 return 400 for an upgrade request with an invalid URL; #438 run `onFound` before creating the response) land **directly in kaneo-legacy's `/ws/user` and `/ws/:boardId` upgrade surface** — this is the most in-range bump of the set.

## Findings

| Name | What | Version / date | License | Maturity (1–5) | Verdict | Why it matters for Stellarc |
|------|------|----------------|---------|----------------|---------|------------------------------|
| hono 4.13.27 | **Five-GHSA security release on the 4-line**: GHSA-4g8q-x826-x59j (TrieRouter: constrained param + trailing-slash match), GHSA-wc4m-2pcm-27j4 (LinearRouter: longer-match precedence), GHSA-35wx-x9pq-979x (`app.mount` with trailing `/*`), GHSA-w7f3-43qv-6mx9 (TrieRouter empty segment at wildcard), GHSA-j3r2-rrfw-mq2r (validator did not read the body under multi-value Content-Type) | 12-14 08:28:53Z | MIT | 5 | **ADOPT** (rider #1) | Our pinned line, security class; zero surface hits (grep-verified) but the hardening law + the EOL clock (v4 security-only until 2027-04-30) make standing-current cheap and mandatory |
| @hono/node-server 2.1.12 | WS-upgrade hardening: abort upgrade signal on client disconnect (#441), 400 on invalid upgrade URL (#440), `onFound` ordering (#438) | 12-14 | MIT | 5 | **ADOPT** (rider #2) | kaneo-legacy's live `/ws/*` upgrade surface — the most direct in-range fix of the window |
| hono 5.0.3 | The v5 line took the same security pass minutes earlier (two of the five GHSAs + `serveStatic` `../`/backslash rewrite checks + `toSSG` symlink hardening; adapters @hono/bun@1.0.2, @hono/deno@1.0.4, @hono/ant@1.0.1 same window) | 12-14 | MIT | 5 | WATCH | The 4→5 major stays held by law (kaneo-legacy rework); the EOL clock (2027-04-30) is the forcing function — track quarterly |
| knip 6.56.0 / 6.56.1 | Dead-code gate tooling; **6.56.1 exists on GitHub but is still absent from npm `versions`** (re-verified this run) | 12-13 / 12-14 | ISC | 4 | **ADOPT** (carried, #10) | The gates' lockstep rides the fold; registry-is-truth: the npm floor is 6.56.0 |
| nodemailer 10.6.7 | Security-class fix (attachment body handling) — no GHSA issued | 12-13 | MIT-0 | 4 | **ADOPT** (carried, #11) | kaneo-legacy mail lane; the unexecuted 12-14 brief's second rider |
| @tanstack/react-hotkeys 0.38.0 | Feature release (+ core @tanstack/hotkeys 0.50.0, 12-13 22:08Z) — apps/web pins 0.37.0, a LIVE pin on the H7 registry-law seam | 12-13 | MIT | 3 | **ADOPT** (carried, #12) | The 12-14 brief named it "react-hotkeys"; the census watch-name correction (plain `react-hotkeys` is an unrelated npm package) almost hid the drift — third registry-name correction this run |
| vite 8.4.3 | Additive fixes on the 8-line | 12-14 | MIT | 5 | **ADOPT** (rider #3) | apps/web build; zero config surface touched |
| oxlint 1.98.0 | **BREAKING CLI change**: `--no-ignore` semantics redefined | 12-14 | MIT | 4 | **ADOPT** (rider #4) | Our lint train; `--no-ignore` is used nowhere in the tree (grep), so the break is inert here — note it for future scripts |
| @aws-sdk/client-s3 + s3-request-presigner 3.1190.0 | Docs-only train bump | 12-14 | Apache-2.0 | 5 | **ADOPT** (riders #6/#7) | The pinned pair; zero API drift |
| ioredis 6.2.0 | Bugfix-only minor: Buffer arg validation, hostname default, TLS origin checks | 12-14 | MIT | 5 | **ADOPT** (rider #8) | kaneo-legacy redis lane; no migration surface |
| @types/react 19.3.4 | Types-only | 12-14 | MIT | 4 | **ADOPT** (rider #9) | Routine |
| effect train #11662 | **Seventh armed run**, updated in-window 12-14 20:01:32Z — 43 packages @4.3.0, 134 files; main took FIVE merges in-window: #11667 (Predicate.isIterator), #11678 (FiberDiagnostics identity), #11889 (Schema perf + retained-memory), #11895 (Safari stack frames), #11896 (Bun/Deno FileLike streaming) | open | Apache-2.0 | 5 | WATCH (re-arm) | 4.3.0 still untagged (dist-tags re-read: latest 4.2.1). Breaking-surface probes at `3398268a` — `layerProtocolStdio`, `InputRequiredError`, `FileSystem.glob`, `modelOutput`, `exitStatus` — all zero; `Cookies` appears in 2 files (schema field, not the platform service — re-checked). Repo 17,953★ |
| PR #391 vehicle health | `foundation` lint FAIL since the 12-13 fold (3 toolgw format errors); `bundle-signed` fail-closed on absent signing secrets (T07/O2, deliberate) | 12-13 02:21Z → now | — | — | **ADOPT** (repair rides P1) | The fold chain's real blocker; "mergeable" ≠ green — scout reads `gh pr checks`, not just mergeable (new law, see P2) |
| TanStack/db | **Trunk unfroze 12-14** (14:24Z–15:00Z, 4 commits): oracles pinned to the real published `oracles@0.0.7`, "remove replay machinery" (#2572), @tanstack/config 0.1.0 prerelease prep | 12-14 | MIT | 3 | WATCH | The local-first cohort's first real motion in weeks; the NEVR-330 trial still waits on a tagged rc line |
| Zero 1.14.0-canary.0 | **The 1.14 line opened**: `@rocicorp/zero` canary 1.14.0-canary.0 on npm 12-15 00:22:44Z + mono tag `zero/v1.14.0-canary.0`; in-window zero-cache commits — WS handoff fix (stop reading a WebSocket before handing it to another process, 12-14 14:29Z), ping-id echoed in pong (15:20Z), "chore: bump to 1.14" (22:53Z), replicas epoch as TEXT (12-15 00:09Z) | 12-14 → 12-15 | Apache-2.0 | 4 | WATCH | The local-first trough's second release-grade motion; NEVR-335 fallback row unchanged. **Watch-name correction: the package is `@rocicorp/zero` — npm `zero` is an unrelated package (latest 1.1.23)** |
| ACP | Spec repo pushes 12-14 20:0xZ are **dependabot build-deps only** (rust-toolchain, install-action, jiff, build-deps group — #3124–#3128); tags still end v1.25.0; SDK 2.15.0 stands; trunk quiet since 12-12 22:31Z; RFD #2485 (token usage) remains the last real spec motion | 12-14 | Apache-2.0 / MIT | 3 | WATCH | Quiet in truth, not in push-count — the dependabot-only pattern is now itself a signal worth recording |
| Bun | 1.4.5 stands (day 26, no 1.4.6); canary train on 1.5.0; main `package.json` = 1.5.0 | read 12-15 | MIT | 5 | WATCH | The 1.5 major is forming; no action until a tag |
| @sentry/node | 11.27.0 stands; the old 10-line took 10.78.1 (12-14); 11.28.0 forming — in-window merges: #27446 (MCP feedback tool `title` option), #27440 (cloudflare native execution context), #27418/#27419 (nestjs span naming), #27408 (Nitro 3 RC peer range); no 11.28.0 branch/release at read | 12-14 → 12-15 | MIT | 4 | WATCH | The MCP-lane merges are ours adjacent; the fold waits for the tag |
| GitHub advisory DB | Six in-window npm rows (Convex cluster tail + tedious + parse-nested-form-data) — none in our tree; **the five hono 4.13.27 GHSAs are 404 in the advisory DB** | 12-14 → 12-15 | — | — | WATCH (record) | Registry-is-truth law, confirmed twice in one window (knip 6.56.1 + the GHSAs): npm and release notes are the truth; the advisory DB lags by days |
| LiveStore / Electric | LiveStore trunk frozen (newest push 11-25, day 20); Electric pushed 12-12 16:03Z (pre-window; main newest still 10-06) | read 12-15 | MIT | 3/4 | WATCH | The local-first trough holds |
| prosemirror-view 1.44.4 | npm publish ahead of the forge tag (lock-side 1.44.0) | 12-14 | MIT | 4 | WATCH | npm-leads-forge again — census law (npm is the release channel) |
| Dead-lane drift | @hookform/resolvers 7.0.17→7.0.19 (**three publishes in-window**), react-virtual 3.15.0, jsdom 31.3.0 (12-13, pre-window), blocknote 0.58.0 (unpinned watch) | 12-14 | various | 1 | NEVR-955 queue | stellarc-ui's decay is the rotation issue's fuel, not a libraries action |
| PR queue | 84 open PRs; #504 superseded by this run (its INDEX rows re-derived from dev tip); #449 day 8, zero reviews; #502/#503/#506/#507 zero reviews | read 12-15 | — | — | RECORD | The fold-lane consolidation law's next test |

## Proposals

**P1 — ADOPT: file the accumulated rider brief (the 12-bump set + the format repair) as NEVR-1142 on the rider vehicle.** Ready-to-file Multica brief is in this run's issue comment. The brief's verification block must include: `bun run lint` green at the new head (the format repair proves it), `bun test` (the knip gate rides lockstep — bump `KNIP_VERSION` with the knip pin), typecheck, and a re-read of effect dist-tags at fold time (the re-arm). This un-reds the vehicle and clears the >48h standing-PR failure in one fold.

**P2 — RECORD (laws, no Multica issue):**
1. **Checks-not-mergeable law:** the scout's vehicle verification reads `gh pr checks <n>`, never just `mergeable` — the 12-14 report's "clean, mergeable" missed a 23-hour-old red vehicle. Folded into this run's method.
2. **Standing-PR property (pre-registered 12-14): FIRED.** #391 red at `3398268a` since 12-13 02:21Z; the 12-14 brief unexecuted. Repaired by P1.
3. **Registry-is-truth law: confirmed twice this window** — knip 6.56.1 exists on GitHub, absent from npm; five hono GHSAs exist in release notes, absent from the advisory DB. The census reads dist-tags and release bodies; the advisory DB is a lagging index, not a gate.
4. **Zero watch-name correction:** the row watches `@rocicorp/zero`; npm `zero` is an unrelated package.
5. **Census watch-name correction:** the 12-14 brief's "react-hotkeys 0.38.0" is `@tanstack/react-hotkeys` — a LIVE apps/web pin (0.37.0), while npm `react-hotkeys` is an unrelated package the plain-name census watched instead. Third registry-name correction this run; the census now matches pinned names exactly, scope prefixes included.
6. **#504 supersession:** this run's report + INDEX rows replace #504's; the carried riders (knip, nodemailer, @tanstack/react-hotkeys) are re-briefed in P1 so nothing is lost.

**P3 — STANDING watches (next libraries run re-reads, no action):** effect 4.3.0 tag / train #11662; hono 5.x + the 2027-04-30 EOL clock; sentry 11.28.0; Bun 1.5; Zero 1.14 line; TanStack/db oracles + the first tagged rc; the PR queue's review latency (fold-lane consolidation law); kibble: 6.56.1's npm arrival.

## Not riders (seen, deliberately not briefed)

- **effect 4.2.1** — the pin stands until the 4.3.0 tag; the train's breaking surface is zero-verified at the current head.
- **biome 2.6.11, minimatch 11.0.13** — current at head (the 12-13 fold set).
- **lucide-react 1.91.0** — the design lane's rider, queue-blocked on unmerged #498; not a libraries bump (12-13 law stands).
- **aws-lambda hono adapters** — zero imports in tree (re-grepped at `3398268a`).
- **The advisory DB's six in-window rows** — none in our dependency closure.

## Method & verification appendix

- Census: plain-name lock scan of `bun.lock` (JSONC-aware — comments + trailing commas, integrity hashes contain `//`), keyed by manifest; 212 names; lock-side resolved-vs-latest in range; ~20 in-window publishes.
- Window: `2026-12-14T01:05:00Z` → `2026-12-15T01:15Z`; two-day carry (unmerged #504).
- Every registry claim re-read via npm dist-tags/`time` this run; every GitHub claim via `gh api` at the repo (hono releases, effect train #11662, sentry merges, TanStack/db commits, ACP commits, Zero mono + npm, Bun tags, LiveStore/Electric pushes, advisory DB).
- CI forensics: `gh pr checks 391`, run 49055875022 job 150895692970 failed-step logs (`--log-failed`); bundle-signed runs 49055875056.x (fail-closed T07/O2).
- Exposure greps at `3398268a`: hono GHSA surfaces (zero), effect 4.3.0 breaking-surface probes (zero; `Cookies` = schema field in 2 files), `--no-ignore` (zero), aws-lambda adapters (zero).
- Census watch-name correction discovered mid-run: `@tanstack/react-hotkeys` (apps/web 0.37.0 → 0.38.0 + core 0.50.0, npm 12-13) — the plain-name watch list carried the wrong package; re-read from the manifest.
- Supersedes PR #504; INDEX.md rows re-derived from dev tip `107c8dac` per the #500-over-#498 precedent.
