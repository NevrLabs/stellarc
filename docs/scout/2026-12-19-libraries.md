# 2026-12-19 — libraries

**Run:** NEVR-1215 · window W0 `2026-12-18T01:04:04Z` → W1 `2026-12-19T01:06:30Z` · census at `origin/effect/v4@096b5bb8` (the post-#391 base plus four in-window merges) · branch `scout/2026-12-19-libraries` off `origin/dev`.

**Vehicles:** #391 (the 18-day rider) **MERGED 12-18 10:12:59Z** (`d6139561`) — the fold chain's vehicle is closed. #528 (vite fold, NEVR-1177) is the only open v4-side fold vehicle, MERGEABLE at read but its base has moved (checks-not-mergeable law). #527 (acp-tck trial, NEVR-1198) open, opened 49 min after the 12-18 report. Queue: **87 open, all 87 at zero review decisions**.

**Census:** 17 manifests, 172 external names, 73 drifted — all but five of them in the dead lane (`apps/stellarc-ui`, NEVR-955's queue). Live-surface drift (5): `@base-ui/react` 1.9.0 (the design 12-18 fold, riding #528), `better-auth` 1.7.30 set, `@aws-sdk` 3.1193.0 pair, `@types/bun` 1.4.5, `octokit` 5.0.5 (the #449 rotation divergence, carried — npm is at 5.0.7, published 12-02, pre-window). Eight in-window publishes on live pins: the `better-auth` 1.7.31 four-package set, the aws pair 3.1194.0, `@types/bun` 1.5.0, `@base-ui/react` 1.10.0.

## Headlines

### 1. Bun 1.5.0 — the 30-day runtime watch FIRES; the lane's first RUNTIME major (proposal 1)

Bun's main package has carried `version: 1.5.0` since 12-17 (contents-API read); the tag landed in-window: **`bun-v1.5.0` published 12-18 22:02:22Z, `bun@1.5.0` on npm 22:12:44Z, `@types/bun@1.5.0` 12-19 00:06:43Z.**

The payload is a real major, not a patch train:

- **`bun compile` (AOT)** — whole-app ahead-of-time compilation, the flagship: Claude Code at −40% memory / −40% CPU, Express "Hello World" 3.5× faster startup, tsc self-compile 3.4× faster than JIT, TS 6 typecheck of Effect 4.1 in 5.2s vs 17.9s. The single-binary deploy story the desktop/orbit lane wants now has a native answer.
- **`bun check` / `bun lint` / `bun fmt`** built in — `bun check` follows TypeScript 7.1 (we pin 7.1.2). A candidate future replacement for the tsc gate: WATCH, not part of this run's brief.
- **`bun test` runs Vitest files** — jsdom and happy-dom environments, Vitest-compatible transforms. The estate's CI gate is literally `bun test` (`ci.yml:34`).
- 16 C/C++ dependencies replaced with Rust (libuv gone on Windows), a new memory allocator, **HTTP/2 in `Bun.serve()`**, `Bun.Archive` (zip), `Bun.diff`, `Bun.FetchSession`, WebSocket backpressure `pause()`/`resume()`, `import.meta.glob`, `Bun.SQL`, `bun build --dts/--library`, **`--disallow-code-generation-from-strings`** (CSP-like eval hardening — a control-plane posture option), 1,300+ issues closed.

**Breaking changes (the release's own list, every one against a named surface of ours):**

- **`Bun.serve()` and `bun build` default to production.** Grep at `096b5bb8`: `Bun.serve(` at 9+ live call sites — llmgw `provider-routing-check.ts:162,481`, stellarc-api `main.ts:232` (alongside `BunRuntime`), stellarc-auth `main.ts:614`, gateway `http-check.ts:68,91,1319` + `issuer-token-check.ts:494` + `main.ts:2172` — plus `@effect/platform-bun@4.2.1`'s internal serve.
- **Async assertions in `bun test` need `await`**, `vi.mock()`/`jest.mock()` are hoisted, imports from `"vitest"` behave like Vitest — the CI gate's exact surface.
- A top-level await that cannot finish exits with code 13; `bun check` follows TS 7.1; JSX options passed to Bun override tsconfig.json; bundled `import * as` objects are read-only; some native addons no longer work on Windows.

**Pins to move:** root `packageManager: bun@1.4.5` → 1.5.0; CI `setup-bun` 1.4.4 (`ci.yml:18,55`) and 1.4.0 (`ci.yml:72,127`) → 1.5.0; `@types/bun` 1.4.5 → 1.5.0 (root devDep).

**The Bun×Effect coupling is now code-level:** effect main merged **#11988 "Give Function.pipe its own loop to avoid a Bun 1.4.5 miscompile"** (12-18). Function.pipe-heavy code is most of the estate, so the runtime-major brief carries a focused Function.pipe smoke — the workaround stays regardless; 1.5.0's allocator/JSC work is exactly the class of change that can move that bug's behavior.

### 2. The rider #391 is MERGED — the fold chain restarts at #528 (proposal 2)

18 days, 28 commits, six brief-executions rode it (NEVR-1153, 1164, 1176, 1181, 1185, and 1197 — the last as the merge-time rider refresh, `088dceff`), merged 10:12:59Z 12-18; the desktop mirror #440 followed 29 minutes later. The base moved twice more in-window: `b37d114d` → `d6139561` (#391) → `45c2f722` (#532/#534/#537, the gateway observability S1 wave) → `096b5bb8` (#531, stellarc-auth S2 browser sign-in).

The post-merge ledger is small by design — the 12-18 eight-pin rider executed into the merge. The in-window rider set for the new chain:

- **`better-auth` 1.7.31** (12-18 19:08:40Z, the four-package set — `better-auth`, `@better-auth/api-key`, `@better-auth/drizzle-adapter`, `@better-auth/oauth-provider`): **RS256/PS256 JWT default modulus 2048→3072** (#13145 — the jwt plugin at stellarc-auth `issuer.ts`), **API-key session cookies no longer outlive the deleted key** (#13182 — the `@better-auth/api-key` surface, exercised by gateway `issuer-token-check.ts`), compact cookie cache signed-text match. Security-relevant, and the auth lane is hot: the #529 spike (Better Auth 1.7 + dual-dialect Drizzle + CEL on workerd, MAJ-02) merged in-window too.
- **`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` 3.1193.0 → 3.1194.0** (12-18 19:55:25/30Z): the client-endpoints train, `s3.ts` in kaneo-legacy — routine.

### 3. The delivery bottleneck is the review queue, not the dependency surface

87 open PRs, **all 87 with zero review decisions** (83 → 87 since 12-18). The dead lane decayed further in-window (tiptap 3.35.3, react-query 5.108.9, react-virtual 3.15.4, react-hook-form 7.94.0 + 8.0.0-beta.6, i18next 27.2.15 — all into `apps/stellarc-ui` only). The living surface is current except for the five-name rider set.

## Findings

| name | what | version / date | license | maturity | verdict | why it matters for Stellarc |
|---|---|---|---|---|---|---|
| Bun | **1.5.0 GA — the 30-day watch FIRES**: AOT compile, built-in check/lint/fmt, Vitest compat in `bun test`, 16 C/C++→Rust, HTTP/2 in `Bun.serve()`; breaking: serve/build default to production, async assertions need `await` | tag 12-18 22:02:22Z, npm 22:12:44Z; repo pins 1.4.5 / CI 1.4.4+1.4.0 | MIT | 5 | **ADOPT (proposal 1)** | The runtime under every server and the CI gate; the estate's 9+ `Bun.serve` sites and the `bun test` gate are named breaking-change surfaces |
| @types/bun | 1.5.0 published with the release | 12-19 00:06:43Z | MIT | 5 | ADOPT (rides proposal 1) | Root devDep 1.4.5; must move with the runtime |
| better-auth + 3 subpackages | 1.7.31: JWT RS256/PS256 modulus 2048→3072, API-key session cookies no longer outlive deleted keys, compact cookie cache | 12-18 19:08:40Z; pins 1.7.30 at root/gateway/web/contracts | MIT | 5 | **ADOPT (proposal 2)** | Security-relevant on our exact surfaces: `issuer.ts` jwt plugin, `@better-auth/api-key` lane; the #529 spike just merged on 1.7 |
| @aws-sdk/client-s3 + s3-request-presigner | 3.1194.0, client-endpoints train | 12-18 19:55:25/30Z; pin 3.1193.0 | Apache-2.0 | 5 | ADOPT (proposal 2) | `s3.ts` in kaneo-legacy; routine rider |
| @base-ui/react | 1.10.0 in-window (already briefed by the 12-18 design run; fold riding #528) | 12-18; pin 1.9.0 at apps/web | MIT | 4 | ADOPT (briefed 12-18, executing) | The one live UI pin gap; shares the fold vehicle with proposal 2 |
| effect 4.x | 4.2.1 ×5 stands; train #11662 (4.3.0) still OPEN, 160 files (+566/−431); main in-window: #12017 Equal/Hash by-reference generators, #11835 ML-DSA AKP JWK (RFC 9964 post-quantum), #12033 Array.chop data-last, #11988 Function.pipe own loop (Bun 1.4.5 miscompile), #12025 v3 migration guidance | 17,986★ (+7), pushed 12-19 00:19:47Z | MIT | 5 | WATCH (rider armed; the 4.3.0 retarget is minor-class + grep-gated) | The substrate; #11988 makes the Bun 1.5 verification a code-level concern, not just a pin bump |
| PR #391 | The 18-day rider vehicle **MERGED** (28 commits, six brief-executions); desktop mirror #440 merged 29 min later | merged 12-18 10:12:59Z (`d6139561`) | — | — | RECORD (lifecycle closed) | The fold chain restarts at #528 — new briefs name a new vehicle |
| acp-tck / PR #527 | The 12-18 P2 brief converted: "NEVR-1198: acp-tck trial — ACP v1 conformance baseline for the agent adapter seam (never a gate)" | opened 12-18 01:53:07Z, open | Apache-2.0 | 3 | TRIAL (executing) | The adapter seam's conformance baseline is in flight |
| ACP org | All three repos quiet in-window: spec pushed 12-16 (v1.26.0 stands), typescript-sdk 12-12 (2.15.0 stands, 2.16.0 pending), acp-tck 12-17 | — | Apache-2.0 | 4 | WATCH | Root pin 2.15.0; the 2.16.0 watch carries |
| @tanstack/db | rc.1.10 stands on npm; repo in-window: **#2622 "accept only releases at least seven days old"** (a dependency-supply delay gate) + `bbe5092a` binding-rows oracle (#2595) | 4,017★, pushed 12-19 01:01:41Z | MIT | 4 | WATCH (rc.1.11 watch) | Root + spike pin rc.1.10; #2622's release-age law is a supply-chain posture datapoint for our own rider windows |
| @rocicorp/zero | Six 1.15.0-head builds in-window (09:21→15:43Z) + `1.14.0-canary.4` (17:11:39Z); `latest` 1.13.0 stands | registry-only | Apache-2.0 | 4 | WATCH | The 1.15 line still forms; no stable motion |
| @automerge/automerge-repo | **3.0.0 GA** (rc.3 16:25:20Z → GA 16:46:47Z, 21 minutes apart) — the local-first cohort's first stable 3.x | 12-18 | MIT | 3 | WATCH (not pinned) | Cohort reference; no Stellarc consumer |
| Jazz | In-window surface work: read-worker pool (#6749, read workers auto 2-4, governed) — real engine motion, not release plumbing | pushed 12-18 | MIT | 3 | WATCH | The cohort's most active engine besides Zero |
| LiveStore | Frozen — main pushed 11-25 (day 24) | 0.5.0 stands | MIT | 3 | WATCH | Cohort trough |
| electric-sql | No in-window push (pushed 12-16); org-move (neondatabase/electric) tracking unchanged | 10,455★ | Apache-2.0 | 3 | WATCH (NEVR-335 executing) | Dated triggers running per the standing decision |
| Vercel `ai` | 7.1.15 + `ai@6` 6.0.351 in-window — not pinned, reference only | 12-18 | Apache-2.0 | 4 | WATCH | The agent-SDK comparison lane |
| @modelcontextprotocol/server | 2.6.0 stands; ts-sdk in-window: #3370 (client async extension setup before the discover probe) | — | MIT | 4 | WATCH (2.7 watch) | MCP motion feeds the agent-runtime seam |
| typescript | 7.1.2 stands everywhere live (7.0.2 dead lane); no 7.1.3, no in-window 7.2.0-dev; `bun check` now targets TS 7.1 | — | Apache-2.0 | 5 | stands | The estate's typecheck gate; `bun check` is the eventual contender, not now |
| @sentry/node | 11.28.0 stands; 11.29 pending | — | MIT | 5 | stands | Root pin current |
| editors / dnd / charts cohort | Quiet: prosemirror-view 1.44.4 (12-14), blocknote 0.58.0 (12-14), lexical 0.54.0 + nightlies, dnd-kit 6.3.1 (2024), hello-pangea 18.0.1 (2025-02), recharts 3.11.3, chart.js 4.6.3 | — | mixed | 3 | WATCH (content-check law) | No editor dep in apps/web today; tiptap 3.35.3 went dead-lane only |
| GitHub advisory DB | vite critical GHSA-p4f5-76q4-ffq7 `patched` still null (day 3); node-server GHSA-v7w6-8j7p-hhmp 404 (day 6); hono GHSA-v58w-25f6-4hv9 404 (day 7); in-window npm advisories all Vaadin/TerriaJS | — | — | — | WATCH (registry-is-truth law, 7th window) | The DB is a lagging index; npm dist-tags + release bodies stay the release truth |
| dead lane (`apps/stellarc-ui`, NEVR-955) | In-window decay: tiptap 3.35.3, react-query 5.108.9, react-virtual 3.15.4, react-hook-form 7.94.0 + 8.0.0-beta.6, i18next 27.2.15 — dead-lane only | — | — | — | RECORD | The 73-name drift is 68 dead-lane names; the estate rotation input |
| PR queue | 87 open, all 87 at zero review decisions (83→87) | 12-19 | — | — | RECORD | The delivery bottleneck; briefs that land reviews matter more than more briefs |

## Proposals

### Proposal 1 (ADOPT) — the Bun 1.5.0 runtime-major adoption brief

**Title:** Bun 1.5.0 runtime major: pin migration + breaking-change verification (Bun.serve production default, async assertions, bun build)

**Description:**

Bun 1.5.0 (tag 12-18 22:02:22Z, npm 22:12:44Z) is the runtime's first major in the lane's watch window. The repo runs 1.4.x in three places and effect main already carries a Bun-1.4.5-miscompile workaround (#11988) — the coupling is code-level, so this is a one-off verified migration, **not a rider**.

Scope:

- Root `packageManager: bun@1.4.5 → 1.5.0`.
- CI `setup-bun` pins: 1.4.4 (`ci.yml:18,55`) and 1.4.0 (`ci.yml:72,127`) → 1.5.0.
- `@types/bun` 1.4.5 → 1.5.0 (root devDep).
- `bun install` to refresh `bun.lock` against 1.5.0's install behavior changes.

Breaking-change verification (every surface named by the release, grepped at `096b5bb8`):

1. **`Bun.serve()` defaults to production** — llmgw `provider-routing-check.ts:162,481`; stellarc-api `main.ts:232`; stellarc-auth `main.ts:614`; gateway `http-check.ts:68,91,1319`, `issuer-token-check.ts:494`, `main.ts:2172`; plus `@effect/platform-bun@4.2.1`'s internal serve. Confirm each boots and serves as before under the production default; make env handling explicit where behavior differs.
2. **`bun test`**: async assertions need `await`; `vi.mock()`/`jest.mock()` hoisting; `"vitest"` imports behave like Vitest. The CI gate is `bun test` (`ci.yml:34`) — run the full suite; fix assertions that miss the await rule.
3. **`bun build` defaults to production** — check every build invocation in scripts and CI.
4. **Top-level awaits must complete** (exit 13 otherwise) — and a focused Function.pipe smoke (effect #11988's class: the workaround stays; confirm behavior under 1.5.0's allocator/JSC).

Acceptance: clean `bun install` from the refreshed lock; `bun test` green including the knip gate at 6.56.2; workspace typecheck + ui-typecheck-budget green at typescript 7.1.2; a serve smoke for api/auth/gateway/llmgw under the production default; pins-current (`packageManager`, all four `setup-bun` pins, `@types/bun`) on the merge tree; rebase onto the base at execution time (merge-tree law — the base is moving; `096b5bb8` at brief time).

Out of scope: `bun check`/`bun lint`/`bun fmt` adoption (WATCH — the estate's gates stay `bun test` + tsc 7.1.2), `--disallow-code-generation-from-strings` hardening, and any AOT/`bun compile` deploy work (a desktop-lane question, not this brief).

Run as its own PR so a revert is one revert.

### Proposal 2 (ADOPT) — the post-#391 fold-chain rider: better-auth 1.7.31 set + aws pair

**Title:** Fold-chain rider: better-auth 1.7.31 (four-package set, security-relevant) + @aws-sdk pair 3.1194.0

**Description:**

The #391 vehicle is merged and closed; this is the first rider of the new fold chain.

Scope:

- `better-auth` 1.7.30 → 1.7.31 (root, apps/stellarc-gateway, apps/web, packages/contracts).
- `@better-auth/api-key`, `@better-auth/drizzle-adapter`, `@better-auth/oauth-provider` 1.7.30 → 1.7.31 (root).
- `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` 3.1193.0 → 3.1194.0 (root).

Why now: 1.7.31 (12-18 19:08:40Z) is security-relevant on our exact surfaces — RS256/PS256 JWT default modulus 2048→3072 (the jwt plugin at stellarc-auth `issuer.ts`) and API-key session cookies no longer outliving deleted keys (the `@better-auth/api-key` surface; gateway `issuer-token-check.ts` exercises it). The #529 spike (Better Auth 1.7 + dual-dialect Drizzle + CEL on workerd) merged in-window — the auth lane is hot and the pin should not lag it. The aws pair is the routine client-endpoints train.

Sequencing: the 12-18 design run's `@base-ui/react` 1.10.0 fold already rides #528 — ride the same vehicle or a fresh fold branch off the base at execution time; do not duplicate the base-ui pin.

Acceptance: `bun install` lock refresh; `bun test` green; workspace typecheck; the gateway issuer-token check and the auth jwt surface smoke; pins-current on the merge tree; rebase at execution time (merge-tree law; #528 was MERGEABLE at read but the base has moved past its head — checks, not mergeable).

### Proposal 3 (RECORD) — laws and lifecycle

1. **The rider vehicle #391's lifecycle is closed**: merged 12-18 10:12:59Z after 18 days, 28 commits, six brief-executions (NEVR-1153, 1164, 1176, 1181, 1185, 1197). The 12-17 and 12-18 briefs all executed before the merge. New folds need a NEW vehicle — the fold chain restarts at #528.
2. **TanStack/db #2622**: "accept only releases that are at least seven days old" — a dependency-supply delay gate in a library we pin. The release-age law, now observed in a first-party dependency's own policy; our rider briefs already practice observation windows, keep doing so.
3. **effect #11988**: Function.pipe got its own loop to avoid a Bun 1.4.5 miscompile — the Bun×Effect coupling is code-level. The runtime-major brief (proposal 1) carries the smoke; the 4.3.0 fold's verification inherits it.
4. **Registry-is-truth, seventh consecutive window**: vite critical GHSA-p4f5-76q4-ffq7 `patched` still null (day 3); node-server GHSA-v7w6-8j7p-hhmp 404 (day 6); hono GHSA-v58w-25f6-4hv9 404 (day 7). In-window npm advisories are all Vaadin/TerriaJS — none in tree. The advisory DB stays a lagging index, never a gate.
5. **automerge-repo 3.0.0 GA** (12-18 16:46:47Z, 21 min after rc.3) — the local-first cohort's first stable 3.x. Not pinned; cohort reference.
6. **The queue**: 87 open, all 87 at zero review decisions. The 12-18 P2 brief (acp-tck) converted to PR #527 within 49 minutes — brief conversion is not the constraint; review is.

### Proposal 4 (RE-ARMED) — standing watches

| watch | trigger |
|---|---|
| effect 4.3.0 tag / train #11662 | twelfth armed window; 160 files (+566/−431); the fold brief re-reads the train body at trigger |
| Bun 1.5.1 patch line | post-major patch cadence; also the 1.6 canary line |
| ACP TS SDK 2.16.0 | typescript-sdk frozen since 12-12; 2.15.0 stands |
| TanStack/db rc.1.11 | repo: #2622 release-age gate + binding-rows oracle riding it |
| typescript 7.1.3 / 7.2 line | 7.1.2 stands; `bun check` targets TS 7.1 — the contender watch |
| MCP server 2.7 | ts-sdk #3370 in-window; 2.6.0 stands |
| @sentry/node 11.29 | 11.28.0 stands |
| Zero next stable | six 1.15.0-head builds + canary.4; latest 1.13.0 |
| PR queue review latency | 87/87 zero; the metric that gates everything else |
| vite GHSA-p4f5-76q4-ffq7 `patched` | day 3 |

## Not riders (checked, no action)

- `typescript` 7.1.2 — stands; no 7.1.3, no in-window 7.2.0-dev publish.
- `@sentry/node` 11.28.0 — stands.
- `hono` 4.13.27 / 5.0.3 — 5.0.3 published 12-14, pre-window; the major stays HELD (4-line security-only until 2027-04).
- `octokit` 5.0.7 — published 12-02, pre-window; the #449 rotation divergence (repo 5.0.5) carried unchanged.
- `@tanstack/db` rc.1.10 — stands; the rc.1.11 watch carries.
- Vercel `ai` 7.1.15 / 6.0.351 — not pinned, reference only.
- `vitest` 5.1.2, `knip` 6.56.2, `vite` 8.4.4, `@playwright/test` 1.66.1, `turbo`, `croner`, `ioredis`, `nodemailer`, `oxlint`, `oxc-parser`, `@opentelemetry/*` — all current at their pins (census dist-tag sweep).
- Editors/dnd/charts cohort — quiet; tiptap 3.35.3 went dead-lane only.
- `@agentclientprotocol/sdk` 2.15.0 — stands.

## Method & verification

- Census: `git archive origin/effect/v4` → 17 manifests + both lockfiles; JSONC-aware parser walked all four dep blocks; 172 external names; dist-tag sweep via npm registry (`census.py`).
- Window: W0 `2026-12-18T01:04:04Z` (the 12-18 run's trigger) → W1 `2026-12-19T01:06:30Z`; packuments for drifted-live + watch names (`packuments.py`); every in-window publish read from the registry, not inferred.
- GitHub: `gh api` for releases (bun `bun-v1.5.0` 22:02:22Z), PRs (#391 merged `d6139561`, #440, #527, #528, #529–#541 in-window), effect main (#12017, #11835, #12033, #11988, #12025, #12012), train #11662 (OPEN, 160 files), TanStack (#2622, `bbe5092a`), MCP ts-sdk (#3370), Jazz (#6749), advisory DB (GHSA lookups, 7th window).
- Bun 1.5 release body scraped from `https://bun.com/1.5` and read in full (features + the breaking-changes list).
- Exposure greps at `096b5bb8`: `Bun.serve(` (9+ sites), `bun test`/`bun run test` (ci.yml:34), `setup-bun` pins (ci.yml:18,55,72,127), better-auth surfaces, aws-sdk surfaces.
