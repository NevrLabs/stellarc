# Scout report — 2026-12-16 (libraries)

**Run:** NEVR-1151 (autopilot, beat: libraries). **Window:** 2026-12-15T01:15:00Z → 2026-12-16T02:55Z (read time). **Vehicles:** rider = PR #391 (head `c5d05e0b`, GREEN), rotation = PR #449, effect train = #11662. **Census:** 172 manifest-pin names / 1013 lock resolutions at `c5d05e0b` (17 manifests incl. root + `bun.lock`), zero registry fetch errors, 4 in-window publishes on live pins. Method unchanged: manifest + lock census, npm dist-tags as release truth, every claim re-read at the primary source this run.

---

## Headline 1: the 12-15 brief EXECUTED in ~1h — the vehicle is green, the standing-PR failure is repaired

The 12-15 run's P1 (the accumulated 12-bump set + the format repair) executed as **NEVR-1143, commit `19ddc6ae`, 2026-12-15T02:14:42Z** — 59 minutes after the report's read. All 12 bumps + the toolgw format repair landed, plus a **one-pass rebase onto `5313b98e`** (the NEVR-908/1017 refresh-at-merge precedent). The design lane followed at 14:00:01Z with **NEVR-1148** (`c5d05e0b`, lucide-react 1.90.0→1.92.0, the 12-15 design brief) onto the same head.

The fold's own commit message carries the root-cause re-derivation, and it is a **new law**: the 12-15 report's "the vehicle broke its own lint gate" was wrong about the mechanism. Biome 2.6.11 checked the pre-rebase head `3398268a` clean at 1121 files — the head was never locally red. CI's `foundation` job checks out **`refs/pull/391/merge`** — the merge tree — and base's seven S1b–S7 toolgw merges since the old merge-base `2c16a30b` (#465/#468/#470/#475/#479/#481/#484, biome-2.6.9-formatted multi-line type-alias unions, 37 files) tripped biome 2.6.11's union-join on exactly the three toolgw files. **The lint gate checks the merge tree, not the head** — a fold onto a vehicle whose base has moved must rebase (or at minimum lint the merge tree) before claiming green. The rebased head reproduces the CI merge tree locally: lint red with the identical three diagnostics at 1129 files before the repair, green after.

**Vehicle health at `c5d05e0b` (checks read this run, per the checks-not-mergeable law):** `foundation` **PASS** (5m22s, run 49557403499), `pins-current` PASS, gateway/ui/bundle-linux/cargo-check×3 PASS. `bundle-signed` (macos aarch64 + windows) fail-closed on absent T07/O2 signing secrets — deliberate, unchanged. **NEW:** `cargo-check (macos-latest, aarch64-apple-darwin)` reports **cancelled** at 15m2s (run 49557403625, cancelled 17:05:29Z) — the same 15m2s window as the fail-closed aarch64 bundle job on the same runner; the x86_64 macos cargo-check passes in 1m24s. Infra noise on the aarch64 runner, not a code failure; recorded, not a blocker. Run 49557403625's overall conclusion "failure" is the signing gates + that cancellation. 22 commits, MERGEABLE, reviewDecision empty.

## Headline 2: @hono/node-server 2.1.13 is an EIGHT-GHSA security release — and two GHSAs name our exact surface

Published 2026-12-15T09:57:41Z (npm 09:50:44Z), one day after 2.1.12's WS-upgrade hardening and one day after the hono core five-GHSA pass. All eight are `@hono/node-server` — our pinned Node adapter, 697★:

| GHSA | Defect | Affects |
|------|--------|---------|
| GHSA-9p9w-j23h-x3px | Host header check skipped when lengths match — padded Host rewrites the request path | behind a reverse proxy making path-based decisions |
| GHSA-2qhq-466j-6xf6 | percent-encoded `%2e` dot segments unresolved — path traversal | behind a proxy that doesn't decode %2e |
| GHSA-2vv2-chgx-hvvc | invalid response header value **crashes the process** on synchronously-returned responses | request values echoed into response headers |
| **GHSA-v7w6-2782-mvq5** | **rejected Upgrade requests leave the socket half-open** | **"applications that use the `websocket` option"** |
| **GHSA-v58w-qm4h-mqpq** | rejected WS upgrade leaves the response body open | **websocket option** + serveStatic large files |
| GHSA-v2xw-v38h-4hcm | serveStatic without root resolves from filesystem root | serveStatic no-root |
| GHSA-fc93-c74h-77mv | errors raised while writing a response are sent to the client | streaming responses |
| GHSA-vpwj-rpc9-pr89 | file growing past its Content-Length over-sent | serveStatic behind connection-reusing proxies |

**Surface verification at `c5d05e0b` (grep):** kaneo-legacy's live entry is exactly the websocket-option shape — `serve` + `createNodeWebSocket({ app })` (index.ts:5-6, :200-201), `injectWebSocket` (:914), `upgradeWebSocket` on both live routes (`/ws/user` :770, `/ws/:boardId` :831). The 12-14 competitors run verified both routes **authenticate inside the upgradeWebSocket callback before the socket opens** — so every unauthenticated WS connection produces a rejected upgrade, the precise condition GHSA-v7w6 fixes (pre-fix: the socket stays half-open). This is surface-direct, not class-adjacent. No `serveStatic` in kaneo-legacy (those three GHSAs class-adjacent only). The hardening law + a pinned-line security release with a named live surface = the bump of the window, full stop. The 1.x line took the same pass as v1.19.20 (10:06:53Z).

## The rider brief (P1 — ADOPT, filable): the four-bump security set

Each bump verified at the registry this run; exposure greps at `c5d05e0b`. Smallest rider since the streak began — the 12-15 fold cleared the backlog, and the window's publishes are few.

| # | Bump | Pins | Class | Verified |
|---|------|------|-------|----------|
| 1 | @hono/node-server 2.1.12 → **2.1.13** | root | SECURITY (8 GHSAs, 2 surface-direct on /ws) | npm 12-15 09:50:44Z; release body read in full |
| 2 | @aws-sdk/client-s3 3.1190.0 → **3.1191.0** | root (pinned pair) | client-endpoints update + new client | npm 12-15 19:47:40Z; changelog read |
| 3 | @aws-sdk/s3-request-presigner 3.1190.0 → **3.1191.0** | root (pinned pair) | same train | npm 12-15 19:47:39Z |
| 4 | vite 8.4.3 → **8.4.4** | apps/web | additive (worker-options error source positioning #24451; asset watch in bundled mode #23944) | npm 12-15 11:32:38Z; release body read |
| 5 | turbo 2.11.14 → **2.11.15** | root devDep | patch | npm 12-15 19:03:52Z; release 19:00:42Z |

**Non-bump instructions:** (a) effect re-arm — `4.2.1` ×5 stands (dist-tags re-read: latest 4.2.1, zero 4.3.x in the registry; train #11662 is the ninth armed run, head `a2b8bb03` 12-15 21:58:23Z); re-read dist-tags at fold time, retarget only on a 4.3.0 tag (b) `KNIP_VERSION` stays 6.56.0 (knip 6.56.1 is still GitHub-only — npm floor 6.56.0, third day) (c) **verify lint at the merge tree** — base `effect/v4` is still at `5313b98e` (12-10 22:51Z, unchanged), so a plain bump onto `c5d05e0b` suffices; if base moved since, rebase per the NEVR-1143 precedent before claiming green.

**Carried, not briefed:** octokit 5.0.5→5.0.7 (pre-window publish; PR #449 owns the divergence row). Dead-lane exacts (stellarc-ui hono@4.13.13 / @types/react@19.3.0 / vite@8.3.4 / lucide@1.53.0) unmoved — NEVR-955's rotation fuel, never a libraries rider.

## Findings

| Name | What | Version / date | License | Maturity (1–5) | Verdict | Why it matters for Stellarc |
|------|------|----------------|---------|----------------|---------|------------------------------|
| @hono/node-server 2.1.13 | **Eight-GHSA security release** on the pinned Node adapter (table above); two GHSAs explicitly affect websocket-option apps = kaneo-legacy's live /ws lanes | 12-15 09:57:41Z | MIT | 5 | **ADOPT** (rider #1) | Surface-direct security on the live upgrade path — every unauthenticated /ws connection is a rejected upgrade, the exact pre-fix condition |
| @aws-sdk pair 3.1191.0 | client-endpoints update + new client-coda-access | 12-15 19:47Z | Apache-2.0 | 5 | **ADOPT** (riders #2/#3) | The pinned pair; zero API drift |
| vite 8.4.4 | worker options + /public import errors point at source position; imported-asset watch in bundled mode | 12-15 11:32:38Z | MIT | 5 | **ADOPT** (rider #4) | apps/web build; zero config surface |
| turbo 2.11.15 | patch | 12-15 19:03:52Z | MPL-2.0 | 4 | **ADOPT** (rider #5) | root devDep; routine |
| effect train #11662 | **Ninth armed run** — "Version Packages" PR updated in-window 12-15 22:05:42Z, head `a2b8bb03`, 142 files, +503/−326, mergeable clean; release body targets `effect@4.3.0` + the @effect/ai suite. In-window main merges: **#11936 fail active PostgreSQL statements immediately on FATAL/PANIC (@effect/sql-pg — a five-pin member)**, #11934 expose RpcClientError's underlying cause (the gateway RPC lane), #11916 first-time schema construction speedup, #11926 trace locations on headerless stacks, #11927 stack-trace-limit restore, #11826 effect/ui onPropsChange on adopted state, #11931 scroll restore between identical URLs, #11924/#11928 test tooling, #11937 READMEs | open | Apache-2.0 | 5 | WATCH (re-arm) | 4.3.0 still untagged (dist-tags re-read: latest 4.2.1). The sql-pg FATAL/PANIC fix and RpcClientError cause are both our pinned packages' lanes — the tag will be a real fold, not a routine bump. 17,967★ (+14) |
| ACP | **WAKES — real spec motion, not dependabot**: #3133 feat(schema) **stabilize session options** (12-15 14:53Z), #3129 feat(unstable) **token_usage updates + cumulativeUsage** (14:12Z — the RFD #2485 lane), #3117 Quota-exceeded error data by its fields (15:28Z), #3134 session-rewind RFD updated **after the adapter implementation** (15:06Z) + a client/agent directory docs wave | 12-15 | Apache-2.0 / MIT | 4 | WATCH | Tags still end v1.25.0; SDK 2.15.0 stands (12-11). Session-options stabilization is the v1.26 precursor — the next SDK minor carries it; the token_usage lane is the ADR 0011 usage-horizon row's vehicle |
| @rocicorp/zero | **The repo left public GitHub** — rocicorp/zero 404s (authenticated AND unauthenticated; org search shows only community repos). The 1.14 line continues in npm: 1.14.0-canary.0 (12-15 00:22Z) → **1.14.0-canary.1 (12-16 00:21:36Z)** + three 1.14.0-head builds (18:25Z 12-15, 00:01Z + 00:09Z 12-16) | 12-16 00:21:36Z | Apache-2.0 | 4 | WATCH | Registry-only watch now — the npm feed is the sole release channel (registry-is-truth, structural case). latest 1.13.0. The local-first cohort's only release-grade motion; NEVR-335 fallback row unchanged |
| TanStack/db | trunk active: #2573 perf(db) reduce projection and join work, preserve joined row keys (12-15 21:00Z), #2589 publish Supabase DB collection (14:33Z); the 12-14 oracles-0.0.7 + replay-removal unfreeze continues | 12-15 | MIT | 3 | WATCH | The perf commit is the query lane the NEVR-330 trial rides; still no tagged rc — the trial keeps waiting |
| Bun | 1.4.5 stands (day 27, no 1.4.6 — tags re-verified, newest still bun-v1.4.5 of 11-19); the 1.5.0 line stays hot on main (package.json version = 1.5.0) | read 12-16 | MIT | 5 | WATCH | The major is forming; no action until a tag |
| @sentry/node | 11.27.0 stands; no 11.28.0 branch or release at read. In-window merges: the server-utils AI trio (traceStream helper shared across AI integrations; streamed summarize() traced with a native adapter; TanStack AI summarize + media activities), #27449 flush pending spans before Flue CLI exit, #27474 unsampled root spans on Vercel, #27429 cloudflare Durable Objects auto-instrument, #27463 fail Vercel AI model-call spans on in-stream errors | 12-15 | MIT | 4 | WATCH | The TanStack-AI tracing lane is our stack's exact shape; the fold waits for the tag |
| GitHub advisory DB | In-window npm rows: **semver ReDoS GHSA-rfgr-cjwv-66j6 (12-15 21:16Z, medium; fixed 5.7.3 / 6.3.2 / 7.8.6 — our lock resolves semver@6.3.2 = the fixed floor, zero in-range)**, coder.coder-remote (high), network-ai ×2 — none in our tree. **The node-server eight GHSAs are 404 in the advisory DB; the 12-14 hono five are STILL 404 (day 2)** | 12-15 → 12-16 | — | — | WATCH (record) | Registry-is-truth confirmed a third consecutive window — release bodies lead the advisory DB by days; the census gates on dist-tags, never the DB |
| LiveStore / Electric | LiveStore main frozen since 11-25 10:44Z (day 21; the 19:49Z repo updatedAt is metadata, pushed_at 11-25T12:18:26Z); Electric pushed_at unchanged 12-12 16:03:10Z, main newest 10-06 | read 12-16 | MIT | 3/4 | WATCH | The local-first trough holds |
| PR #391 vehicle | GREEN at `c5d05e0b` — foundation PASS 5m22s, pins-current PASS, 22 commits, MERGEABLE, reviewDecision empty; the 12-15 standing-PR failure repaired by NEVR-1143 59 min post-report | 12-15 02:14Z → 12-16 | — | — | **ADOPT** (P1 rides) | The fold chain is unblocked; the aarch64 cargo-check cancellation is infra noise (same runner, same 15m2s window as the fail-closed signing job) |
| Dead-lane drift (NEVR-955 queue) | framer-motion 15.0.3 (12-15 12:19Z), highlight.js 11.13.0, i18next 27.2.13, marked 18.4.2, react-day-picker 10.0.3, jsdom 31.3.0 + @tanstack/react-virtual 3.15.0 + radix rc wave (12-15 15:46-47Z) + tiptap 3.35.2 / shiki 4.6.1 / lucide 1.92.0 vs stellarc-ui's 1.53.0 | 12-13 → 12-15 | various | 1 | NEVR-955 queue | stellarc-ui's decay is the rotation issue's fuel, not a libraries action. **Watch-name law: the blocknote release channel is `@blocknote/core` (0.58.0); npm `blocknote` (latest 0.1.4) is a different line** |
| PR queue | 84 open PRs (count unchanged), **all 84 at zero review decisions**; #510 (competitors 12-15) open MERGEABLE; #449 day 9; #498 day 4 | read 12-16 | — | — | RECORD | The fold-lane consolidation law's standing condition — the review bottleneck, not the fold chain, is the queue's shape |

## Proposals

**P1 — ADOPT: file the 12-16 rider brief (the four-bump security set + the effect re-arm) on the rider vehicle.** Ready-to-file Multica brief is in this run's issue comment. The brief's verification block must include: `bun run lint` green **at the merge tree** (the new law — rebase if base moved; base is still `5313b98e` so a plain bump suffices), `bun test` (knip gate at 6.56.0), typecheck, pins-current, and a re-read of effect dist-tags at fold time (the re-arm).

**P2 — RECORD (laws, no Multica issue):**
1. **The merge-tree law (NEW):** the vehicle's CI lint gate checks out `refs/pull/<n>/merge`, not the head — a fold onto a vehicle whose base has moved must rebase or lint the merge tree before claiming green. The 12-15 report's "the vehicle broke its own lint gate at the fold" was mechanism-wrong: the head was locally clean; base's S1b–S7 merges tripped biome 2.6.11 in the merge tree. Folded into this run's method and the rider brief's verification block.
2. **Registry-is-truth, third consecutive window:** node-server's eight GHSAs 404 in the advisory DB; the 12-14 hono five still 404 (day 2); knip 6.56.1 still GitHub-only (third day). The advisory DB is a lagging index by days, not hours.
3. **Checks-not-mergeable, applied:** the aarch64 cargo-check cancellation is recorded as infra noise (cancelled ≠ failed code; the x86_64 macos job passes; the run conclusion "failure" is the deliberate signing gates plus the cancellation).
4. **Zero repo watch-shape change:** rocicorp/zero left public GitHub — registry-only watch (npm is the sole release channel).
5. **Blocknote watch-name correction:** the editors cohort watches `@blocknote/core`; npm `blocknote` is a different line (latest 0.1.4).
6. **The semver advisory:** GHSA-rfgr-cjwv-66j6 (ReDoS) — lock resolves 6.3.2 = the fixed floor; zero in-range; recorded so the next sweep does not re-derive it.

**P3 — STANDING watches (next libraries run re-reads, no action):** effect 4.3.0 tag / train #11662 (tenth armed run); hono 5.x + the 2027-04-30 EOL clock; sentry 11.28.0; Bun 1.5; Zero 1.14 canary line; TanStack/db's first tagged rc; the PR queue's review latency (all 84 at zero reviews); kibble: knip 6.56.1's npm arrival, third day.

## Not riders (seen, deliberately not briefed)

- **effect 4.2.1** — the pin stands until the 4.3.0 tag; the train's breaking surface stays zero-probed (`layerProtocolStdio` / `InputRequiredError` / `FileSystem.glob` / `modelOutput` / `exitStatus` carried from the 12-15 read at the same tree).
- **octokit 5.0.7** — pre-window publish, the #449 rotation divergence; not a libraries bump.
- **@hono/node-ws 1.3.2, @hono/standard-validator 0.4.1, hono 4.13.27** — current at head; the hono row stays stale-by-design vs `latest` 5.0.3 (the 4-line ceiling hold, EOL 2027-04-30).
- **react 19.3.1 / react-dom 19.3.1 / zod 4.6.7 / vitest 5.1.2 / @agentclientprotocol/sdk 2.15.0 / better-auth 1.7.30 / @types/node 26.6.12** — manifest-current at head (census re-verified).
- **The advisory DB's in-window rows** — semver zero-in-range; coder-remote and network-ai not in the dependency closure.

## Method & verification appendix

- Census at `c5d05e0b` (PR #391 head, fetched by SHA): all 17 `package.json` manifests + `bun.lock` (JSONC-aware; workspace-scoped keys `@stellarc/web/<name>` parsed — they carry apps/web's multi-version resolutions); 172 manifest-pin names, 1013 lock resolutions; dist-tags fetched for every census name (zero errors); publish times fetched for every drifted name.
- Window: `2026-12-15T01:15:00Z` → `2026-12-16T02:55Z`.
- Every registry claim re-read via npm dist-tags/`time` this run; every GitHub claim via `gh api` at the repo (node-server release bodies, effect train #11662 + main log, Bun tags, sentry log, ACP log + tags, TanStack/db log, LiveStore/Electric pushed_at, advisory API, PR queue).
- CI forensics: `gh pr checks 391`; run 49557403625 job 152720622054 (conclusion `cancelled`, steps empty); run 49557403499 (foundation PASS).
- Exposure greps at `c5d05e0b`: kaneo-legacy websocket-option surface (index.ts:5-6/:200-201/:770/:831/:914), serveStatic (zero), @better-auth/api-key dist-tags (latest 1.7.30 — the earlier `***` read was a display artifact).
- Dev tip `d082f4d0` (scout design 12-15, #509); base `effect/v4` at `5313b98e` (12-10 22:51:53Z, unchanged).
