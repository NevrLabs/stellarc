# API-key rate-limit enforcement contracts — the key is the caller (NEVR-1170)

> **Status:** Pre-registered 2026-12-16 (NEVR-1170, from the 2026-12-16
> competitors scout report NEVR-1168 and its NEVR-1169 triage; scout PR #514,
> squash-merged to `dev` as `c2b3969a` at 2026-12-16T19:43:05Z after
> claim-level re-verification at triage; the scout's ADOPT Proposal 1,
> adopted as filed with four triage precisions — carried below so no later
> doc repeats them). Source: Multica #12892 / MUL-11336, **v0.16.1**
> (released 2026-12-16T10:10:40Z; merged 2026-12-16T10:49:09Z, +1,990/−40;
> the design lines quoted below were body-verified at triage). Pattern: the
> sourced, pre-registered scout-doc pattern — [scope-roots.md][scope-roots]
> (NEVR-603, PR #250) is the landed in-tree reference; the pending sibling
> whose shape this doc follows is `machine-credential-contracts.md`
> (NEVR-1067, open PR, branch `agent/nevr-1067` — not yet in-tree).
> Seams re-read on `effect/v4` at `6785b0c1`; every file:line below is that
> commit's. The enforcement surface does not exist in-tree, so the plays are
> pre-registered only — red-when-broken at implementation time; no test lands
> with this doc.

> **What this is.** The enforcement half of the machine-credential doctrine,
> pinned as law **before the limiter exists** — the pre-registration pattern
> (F4/F5/F6 in [agent-view-lifecycle-contracts.md][lifecycle]; the M-law
> shape in `machine-credential-contracts.md`): pin the contract first, so
> the day enforcement lands it is born pinned. That sibling doc owns what a
> machine credential **is** — its classes, its issuance bound, its identity,
> its transport-binding admission (M1–M4); this doc owns what a machine
> credential **may do per unit time**. The `apikeyTable` already declares a
> complete per-key rate-limit contract — written, defaulted, surfaced on the
> wire, and read by zero enforcement code. This doc pins the laws that
> close the distance between declared and enforced.

> **Provenance.** Multica shipped this exact law as v0.16.1's headline
> (#12892, +1,990/−40, read in full at triage): "The authenticated REST API
> has no general per-caller request limit. A script or integration using a
> personal access token can send any number of requests." The design lines
> this doc adopts, verbatim at triage: limiting is decided per-caller and
> "never by client-sent hints"; a limit "can be observed before it is
> enforced" (the `enforce`/`observe`/`off` rollout triad); GCRA via
> `redis_rate` with "Redis `TIME` is the clock, a refused request writes no
> state"; fail-open only on Redis loss inside a ~100 ms budget; the failure
> code `RATELIMITED` names the limit with `X-RateLimit-*` and `Retry-After`
> on the API-key key'd calls; a `CoversRESTRoutes` coverage guard pins the
> route surface. Corroboration read at triage: Plane v1.5.2's `NUM_PROXIES`
> defaulting to 1 "so rate limits use the client address added by the
> bundled proxy and can't be bypassed with a forged `X-Forwarded-For`,"
> and Plane #10665 (rate-limit responses name the limit and reset). Our
> scout's verdict: "Multica spent 1,990 lines writing the field's most
> complete rate-limit contract in one PR; we already carry the data model
> and read it on every authenticated request. The distance between declared
> and enforced is one middleware" (NEVR-1168, Proposal 1).

> **How to use.** Every law carries its precedent, the seam it pre-registers
> against, and named regression play(s) in the `apikey-ratelimit:`
> namespace. The plays are pre-registered only — red-when-broken at
> implementation time, **not implemented now**, and no test lands with this
> doc (the NEVR-1067 M4 narrowing; see Corrections below). At implementation
> time each play is demonstrated **red when the law is broken, green when it
> holds** (sabotage-and-revert) and stays in the suite as the law's guard.
> Briefs for the limiter's implementation **quote these laws as acceptance
> criteria and link this doc**; they do not fork them.

> **Namespace.** RL1–RL5 are **this doc's** law ids — the per-doc
> law-namespace pattern (M in `machine-credential-contracts.md`; B/E/F/G in
> [agent-view-lifecycle-contracts.md][lifecycle]; A–E in
> `agent-view-contracts.md`). They are unrelated to any milestone in
> [docs/ROADMAP.md][roadmap] — a different document's different letters.

## The pre-registration moment

The five-column rate-limit contract in `apikeyTable` is dead schema:
**written, defaulted, never read by enforcement**. The table —
`packages/kaneo-legacy/src/database/schema.ts` — pins the token-bucket
trio `refill_interval` / `refill_amount` / `last_refill_at`
(`schema.ts:1784-1786`) and the window contract `rate_limit_enabled`
default **true** (`:1788`), `rate_limit_time_window` default
**86,400,000 ms (24 h)** (`:1789`), `rate_limit_max` default **10**
(`:1790`), plus `request_count` (`:1791`), `remaining` (`:1792`),
`last_request` (`:1793`). `verifyApiKey`
(`packages/kaneo-legacy/src/utils/verify-api-key.ts`, `:39-86`) reads
**every one of them** into its return payload (`:72-80`) — and writes
nothing. The consumers then drop them on the floor:
`packages/kaneo-legacy/src/utils/authenticate-api-request.ts` copies
`id`/`userId`/`enabled`/`permissions`/`name`/`metadata` onto the context
(`:73-80`, `:92-99`) and never touches a bucket; `stellarc-auth.ts:41-53`
consumes the same payload with the same silence. Grep-verified at
`6785b0c1`: `requestCount` / `lastRefillAt` / `refillAmount` /
`refillInterval` / `rateLimitMax` / `rateLimitEnabled` /
`rateLimitTimeWindow` across the tree match only `schema.ts` (the
definition), `verify-api-key.ts` (the read-back), the `ApiKeyPublic` wire
contract `packages/contracts/src/identity/http.ts` (`:96-105`), and its
fixture `tests/unit/identity-contracts.test.ts` — **zero bucket writes**;
`429` returns **zero hits** in `packages/kaneo-legacy/src`. A declared,
defaulted, surfaced, never-enforced contract — "a declared-but-unenforced
limit is a lying surface" (NEVR-1168, Proposal 1).

That silence is the moment. Every machine credential Stellarc issues is
today accepted with unlimited calls, and the second runtime (ADR 0011's
BYO-agent lane — the agent lane the tracker exists for) is exactly when the
unlimited surface stops being theoretical: one leaked or looped key — one
runaway agent run — can saturate the instance. The day the limiter lands,
it is born pinned.

## The two lanes (state at pin, recorded honestly)

Stellarc's request surface is two lanes with two different limiters, and
only one of them exists:

- **The interactive lane** — the better-auth `/auth/*` family — is limited
  by better-auth. On `effect/v4` at `6785b0c1` the global rate limit in
  `packages/kaneo-legacy/src/auth.ts` is unconditional
  (`auth.ts:568-584` — `enabled: true`, window 10 / max 100), per NEVR-603:
  "credential surfaces are rate-limited everywhere, self-hosted included —
  a limiter that only fires when KANEO_CLOUD is set re-creates the
  enumeration window the flag was meant to close" (`auth.ts:569-576`).
  The better-auth apiKey plugin carries its own limiter config
  (100 requests / 60 s, `auth.ts:542-550`) — these govern **only requests
  that pass through better-auth's own pipeline**. On `dev` (`7c99146a`)
  the global window is still `enabled: isCloud()` (`auth.ts:535-585`
  there) — self-hosted dev instances have no effective interactive
  limiting; effect/v4 closed that (NEVR-603).
- **The machine lane** — every request authenticated by the custom
  `verifyApiKey` — is the unlimited lane this doc governs. better-auth's
  limiters never see those requests because they never touch better-auth:
  `authenticateApiRequest` resolves a bearer or `x-api-key` through
  `verifyApiKey` first (`:64`, `:85`) and only falls back to a better-auth
  session when the key path fails. REST, both WS-upgrade sites, the asset
  lane, `stellarc-auth`, and the MCP lane's API-key traffic all ride this
  one call.

The seam is the same on both trees for everything this doc governs; the
only cross-tree drift is `auth.ts` (the NEVR-603 rework) and `mcp/index.ts`
(see Corrections, precision 2).

## The laws

### RL1 — The key is the caller

**Precedent.** Multica #12892: buckets are keyed by the credential class
Auth verified, "never by client-sent hints" — the API key is the caller.
Corroboration: Plane v1.5.2's `NUM_PROXIES=1` default so a forged
`X-Forwarded-For` cannot bypass the limit.

**Law.** API-key requests are limited **per API key** — never per IP, never
by client-sent hints: the key `verifyApiKey` just verified is the bucket
identity, and a header the client sent (forwarded-for chains, a
self-declared caller id) never selects or shrinks the bucket. The
`apikeyTable` columns are the **single configuration source** for these
limits — no second limiter config introduces a divergent per-key limit on
the same lane. `rate_limit_enabled = false` on a key means that key is not
limited; it never disables the lane.

**Seam.** `apikeyTable` (`schema.ts:1784-1793`) — the columns the limiter
reads and the only place per-key limits are configured. The wire contract
already carries them read-only (`ApiKeyPublic` in
`packages/contracts/src/identity/http.ts`, `:96-105`), and `verifyApiKey`
already returns them (`verify-api-key.ts:72-80`): the config surface
exists; the enforcement that reads it does not. The in-tree better-auth
limiter configs (`auth.ts:542-550`, `:568-584`) govern only
better-auth-mediated requests and are not a second config for this lane.

*Regression play:* `apikey-ratelimit: rate_limit_enabled = false never
limits` — a key with `rate_limit_enabled = false` drives requests past
`rate_limit_max`; assert every one is admitted. Red when a disabled limit
still refuses, or when the flag silently limits the lane.

### RL2 — One boundary, one implementation

**Precedent.** Multica #12892: the `CoversRESTRoutes` coverage guard
(`TestAPIRateLimitCoversRESTRoutes`) walks the router and **fails if any
route behind `Auth` lacks the limiter** — protection is a testable
invariant, not a review-time hope.

**Law.** The limiter sits at **API-key admission** — the point where
`verifyApiKey`'s result admits the request — in every consumer, and never
as per-route patches. The consumer set on `effect/v4` at `6785b0c1`:

- `authenticateApiRequest` — the REST lane: the global middleware in
  `packages/kaneo-legacy/src/index.ts` (`index.ts:668-674`, applied to
  every `/api` route) plus **both WS-upgrade sites**, which authenticate
  inside `upgradeWebSocket` (`index.ts:768-772` `/ws/user`,
  `index.ts:829-835` `/ws/:boardId` — the admission point is the same as
  REST's);
- `resolveAssetBearerOrCookie` — the asset lane
  (`authenticate-api-request.ts:124-166`, consumed at `index.ts:388`);
- `stellarc-auth.ts:41-53` (`fromKey` → `resolvePrincipal`) — the
  Effect-native lane, including the native MCP transport's principal
  resolution in `packages/kaneo/src/http.ts` (`:71-89`), wired at
  `apps/stellarc-api/src/kaneo.ts` (`:105`);
- **the MCP lane as its own named consumer — future**, when its rebuild
  lands (the in-flight S-series): the legacy `mcp/index.ts` on `effect/v4`
  is the OAuth 2.0 consent route set (`/mcp/register` `mcp/index.ts:29`,
  `/mcp/authorize` `:57`, `/mcp/token` `:170`), not an API-key consumer
  (the `mcp/index.ts:80-100` cite is `dev`-only; see Corrections,
  precision 2). The global middleware already skips `/api/mcp` and
  `/api/.well-known/` (`index.ts:670`), which is exactly why that lane's
  own admission point must carry the same limiter when it lands.

The consumer set carries a **coverage guard** in Multica's
`CoversRESTRoutes` shape: a test that walks the `verifyApiKey` consumer set
and fails on any consumer the limiter does not cover. Adding a consumer
without the limiter is red, not a review-time hope.

*Regression play:* `apikey-ratelimit: the WS-upgrade lane enforces
identically to the REST lane` — one key at its limit is refused by a plain
REST call and by both WS upgrade sites (`/ws/user`, `/ws/:boardId`); assert
identical refusal semantics on all three. Red when the limiter lands on the
REST lane but an upgrade site admits past the limit — the per-route-patch
failure this law exists to kill.

### RL3 — Observable before enforced

**Precedent.** Multica #12892: "a limit can be observed before it is
enforced" — the `enforce` (default) / `observe` (admit, count
`would_reject`) / `off` rollout triad; the 429 contract:
`X-RateLimit-Requests-Limit` / `-Remaining` / `-Reset` (UTC epoch ms) on
**every counted response**, and over limit → 429 + `Retry-After` +
`RATELIMITED`, a message naming the limit.

**Law.** The 429 response is a contract, and observability is not an
afterthought: **`RATELIMITED` naming the limit** (which key-level limit was
crossed, in the schema's own terms), **`X-RateLimit-*` headers +
`Retry-After`**, on success and refusal alike — every counted request
reports its remaining budget, so a limit can be observed before it is
enforced. The rollout triad is the implementation's on-ramp (the observe
phase exists precisely because switching the schema's defaults on blind
would brick integrations); the observe/enforce/off decision is the
implementation brief's to make and record — the law pins that whichever
mode runs, the response contract holds.

**Seam.** None — `429` returns zero hits in `packages/kaneo-legacy/src` at
`6785b0c1`; the response surface does not exist and is pre-registered here.

*Regression play:* `apikey-ratelimit: a request past rate_limit_max returns
429 RATELIMITED with Retry-After` — drive a key past `rate_limit_max`
inside the window; assert the refusal is 429 with the `RATELIMITED` code
naming the limit, a `Retry-After`, and `X-RateLimit-*` on the response —
and that the responses **before** the refusal already carried the budget
headers. Red when the limit is enforced silently (a bare 429 naming
nothing) or observed by nobody (no headers until the refusal).

### RL4 — The refill math is the schema's math

**Precedent.** Multica #12892: GCRA via `redis_rate` — "Redis `TIME` is the
clock, a refused request writes no state." Our schema already declares the
math in its own columns; the law is that the limiter computes exactly it.

**Law.** Token-bucket accounting is computed from the `apikeyTable` columns
— `refill_interval` / `refill_amount` / `last_refill_at` for the refill,
`rate_limit_max` / `rate_limit_time_window` for the ceiling and window,
`request_count` / `remaining` for the live balance (`schema.ts:1784-1793`)
— **exactly as the schema defines them**, with no parallel
re-interpretation of the defaults. A refused request **writes no state**:
rejection does not further consume the bucket, and a request that is
refused never advances `last_request`/`request_count`.

**Seam.** The columns and their defaults (`rate_limit_enabled` true,
`rate_limit_time_window` 86,400,000 ms, `rate_limit_max` 10,
`request_count` 0 — `schema.ts:1788-1791`) plus the read-back payload
`verifyApiKey` already returns (`verify-api-key.ts:72-80`).

*Regression play:* `apikey-ratelimit: the (max−1)-th request succeeds and
the max-th fails` — one key, `rate_limit_max` = N inside its window: assert
requests 1..N−1 are admitted and request N is refused. Red when the
boundary is off-by-one (N admitted, N+1 refused) — the classic
fencepost-corruption of the schema's math.

*Regression play:* `apikey-ratelimit: the window reset refills
request_count per the schema's columns` — exhaust a key, advance the clock
past the window (or `refill_interval` × the refill schedule); assert the
bucket refills to the schema's terms and the key is admitted again. Red
when the count never resets, or resets to a value the columns do not
define.

### RL5 — Fail open only on limiter loss, bounded

**Precedent.** Multica #12892: the limiter fails open — its own Redis
client with a ~100 ms budget; a limiter outage never becomes an auth
outage; every failure mode counts as `fail_open`, surfaced, never silent.

**Law.** If the limiter's store is unreachable, the request **proceeds**
(fail open) — a limiter outage never becomes an auth outage — but only
inside a **bounded budget** (~100 ms, Multica's number) so a dead store
cannot become a latency amplifier either. Fail-open events are **recorded,
never silent**: an outage that admits everything is an incident with a
name, not a void in the logs.

**Seam.** None — there is no limiter and no limiter store in-tree; the
failure mode is pre-registered here.

*Regression play:* `apikey-ratelimit: a limiter-store outage fails open
within the budget and is logged` — make the limiter's store unreachable;
assert the request is admitted (not 500, not 401), the admission path spent
no more than the bounded budget waiting, and the fail-open event is
recorded. Red when the outage 500s the request, hangs past the budget, or
admits silently.

## The six pre-registered enforcement plays

As filed by the issue (NEVR-1170), one row each; the law sections above
carry the same plays in place:

| # | Play (namespace `apikey-ratelimit:`) | Guards |
|---|---|---|
| a | a key'd request past `rate_limit_max` inside the window returns 429 `RATELIMITED` with `Retry-After` | RL3, RL4 |
| b | the (max−1)-th request succeeds and the max-th fails | RL4 |
| c | `rate_limit_enabled = false` never limits | RL1 |
| d | the window reset refills `request_count` per the schema's columns | RL4 |
| e | the WS-upgrade lane enforces identically to the REST lane (both authenticate inside `upgradeWebSocket` — the admission point is the same) | RL2 |
| f | a limiter-store outage fails open within the budget and is logged | RL5 |

All six are **pre-registered only**: the enforcement surface does not exist,
nothing pins it today because there is nothing to pin (the NEVR-1067 M4
narrowing), and the plays go red-when-broken at implementation time — then
stay in the suite as the laws' guards.

## Corrections carried from triage (NEVR-1169)

So no later doc repeats them:

1. The scout's better-auth read ("the global window is `enabled: isCloud()`
   — self-hosted instances have no effective request limiting anywhere") is
   **exact on `dev`** (`auth.ts:535-585` at `7c99146a`) but **stale on
   `effect/v4`**: at `6785b0c1` the better-auth global rateLimit is already
   unconditional (`enabled: true`, `auth.ts:568-577`, the NEVR-603 comment).
   The gap that holds on **both** trees is the custom `verifyApiKey` lane —
   better-auth's limiter never sees those requests because they never touch
   better-auth.
2. On `effect/v4` `6785b0c1`, `mcp/index.ts` is the **OAuth 2.0 route set**
   — the API-key consumer cite `mcp/index.ts:80-100` is `dev`-only. This
   doc names the MCP lane as a **future** consumer of the same boundary
   (the in-flight S-series rebuild), not a current one; the native MCP
   transport's API-key traffic today already enters through
   `resolvePrincipal` (`stellarc-auth.ts:42`), which is in the consumer
   set.
3. Line drift between the trees: `apikeyTable` sits at `schema.ts:1757` on
   `dev` (`:1767` on `effect/v4`, columns `:1784-1793`); every other cited
   seam file is byte-identical on both trees except `auth.ts` (the NEVR-603
   rework) and `mcp/index.ts`.
4. The scout's "tests red today" needs the NEVR-1067 M4 narrowing: nothing
   pins the enforcement because the enforcement surface does not exist —
   the plays are pre-registered in this doc, red-when-broken at
   implementation time; **no tests land with the doc**. (The scout's
   Proposal 1 work item — "tests pinning enforcement (red today) + the
   coverage-guard test" — is superseded here by the adopted issue text.)

## What this doc does and does not pin

- It pins the five laws (RL1–RL5) and pre-registers their plays. It
  implements nothing: no app code, no schema change, no new dependency, no
  CI change, no test — the enforcement surface is the implementation
  brief's to build, born pinned.
- It does not amend ADR 0011, ADR 0012, the roadmap,
  `machine-credential-contracts.md`, or any sibling law doc. That sibling
  owns what a machine credential **is** (classes, issuance, identity,
  transport-binding admission); this doc owns what it **may do per unit
  time**. Complementary, never overlapping.
- A surface not named here — a new `verifyApiKey` consumer, a new lane —
  still meets these laws: the laws bind the class of thing (every request
  a machine credential authenticates), not an enumerated route list. That
  is the pre-registration's point.

[scope-roots]: ./scope-roots.md
[lifecycle]: ./agent-view-lifecycle-contracts.md
[roadmap]: ../ROADMAP.md
