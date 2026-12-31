# Bind honesty and private local IPC contracts (NEVR-1190)

Precedent: Paseo **#13674** (merged 2026-12-17T08:37:04Z, +948/−83, "Switch
Desktop installs to private local IPC instead of staying on loopback TCP",
refs #13415) models private local IPC as a *transport class* above loopback
TCP — and its 948 lines exist because the codebase it fixes had taught route
selection to treat "more private" as a latency optimization: an upgraded
session stayed on loopback TCP because switching required beating the active
RTT by `max(40ms, 35%)` for 3 cycles, and a 3ms→0.5ms win never qualified.
Paseo **#13671** (merged 2026-12-17T06:02:20Z, +489/−226, "Tell local
socket, pipe and localhost routes apart in host routes") names the three
local route classes distinctly on every surface. Plane **v1.5.2**'s
`NUM_PROXIES=1` (2026-12-14) makes a local-exposure decision explicit
instead of inherited. Bun's own documentation states the default we
currently inherit — `hostname: "mydomain.com", // defaults to "0.0.0.0"`
(bun.com/docs/api/http, re-read verbatim at NEVR-1188 triage). Behavioral
checklist only (Paseo is AGPL-3.0; no code).

**This is a pre-registration filing (the NEVR-1188 M4 no-landed-tests
narrowing).** The bind decision does not exist as code in this tree —
today's exposure is a framework default, so there is nothing to test yet.
Every play below is written red-when-broken at implementation time: each
names the assertion that must fail if a future PR regresses the law, and
**no test lands with this doc**. BH1/BH2/BH5 are the **now-laws**: the
surface is one `hostname` field and one config entry away, and the API
binds `0.0.0.0` silently *today*. BH3/BH4 are **pre-registered** for the
day a local client surface exists (stellarc-node's claim path, any desktop
client) — marked pre-registered, not build-now.

## The seam, verified

- **effect/v4 @ `b37d114d`** — `apps/stellarc-api/src/main.ts` line 232:
  `Bun.serve({ port: config.port, idleTimeout: 45, websocket, fetch })`
  with **no `hostname` field**. Absent a hostname, Bun binds its documented
  default: **`0.0.0.0` — every interface**.
- `apps/stellarc-api/src/config.ts` reads `DATABASE_URL` and `PORT`
  (default 3000) only; the single `hostname` match in the app is the
  DATABASE_URL protocol check at `config.ts:13` — a URL validation, not a
  bind. **Zero `HOST`/`hostname` configuration exists in
  `apps/stellarc-api` on either tree** (dev `d11ba1fa`, `main.ts:216`,
  same shape).
- The contrast inside our own tree: the trial harness
  `docs/effect-v4/trials/mcp-transport-trial.ts` (line 207) pins
  `hostname: "127.0.0.1"` explicitly — the production serve call does not.
- No containerized API deployment exists yet (the only compose file,
  `docker-compose.otel.yml`, is OTEL telemetry infrastructure), so the BH2
  env path is defined before the first deployment story, not after.
- The local client that exists today — `apps/stellarc-node` — addresses
  the API by a `server` URL string in `~/.config/stellarc/node.json`
  (`apps/stellarc-node/src/main.ts`) and authenticates with a node token;
  there is no owner-IPC surface to prefer.

**Lineage, not law.** The old substrate's main tree (the Rust kaneo tree)
carried the hard rule "Bind `127.0.0.1` by default; remote bind is opt-in
and fails closed" in its AGENTS.md. That law has **no descendant anywhere
in the effect tree** — dev carries no AGENTS.md at all, and no bind rule
exists in this docs tree. Cited here as lineage for BH1 only; nothing in
this doc restates it as if it existed in this tree.

## Namespace

The scout's proposed B1–B5 collide with
`agent-view-lifecycle-contracts.md` §B (B1–B5 in-tree; B6–B10 ride open
#358, B11 rides open #408, and B12 — the waiting-state law — rides open
#477). This doc owns **§BH (BH1–BH5)**, the two-letter convention of the
newest filings (RL/HC/MCH/AR/FD).

## The bind decision table

| Operating mode | Bind | Decided by | Contract |
|---|---|---|---|
| Direct run (binary on a user machine) | loopback `127.0.0.1` or a Unix domain socket | the binary's own default, stated in code | never a framework default; non-loopback is opt-in + the named startup warning (BH1) |
| Containerized / deployed | explicit, via env | the deployment's environment | the **only supported path** to `0.0.0.0` (BH2); undocumented 0.0.0.0 routes are defects |
| Owner local client | owner-scoped Unix socket (0700) / Windows named pipe | the daemon, as the **higher transport class** | preferred by class, never by RTT (BH3) |
| Loopback TCP fallback | `127.0.0.1`, own auth gate | client transport selection | entered on IPC unhealth, never on jitter (BH3) |

## §BH — the laws

**BH1 — The bind is an explicit contract, never a framework default.**
A direct-run binary binds loopback (or a Unix domain socket) by default; a
non-loopback bind is an explicit opt-in that states its consequence at
startup in a named warning. The bind address is a decision someone made —
visible in config or code — never a value inherited from a default nobody
chose.
*Precedent:* Paseo #13674's class-decision shape (a transport choice is an
explicit, modeled decision, not a side effect of what the runtime picked);
the main-tree AGENTS.md bind rule (lineage above).
*Seam:* `Bun.serve({...})` at `apps/stellarc-api/src/main.ts` line 232 —
the hostname is absent today, so the `0.0.0.0` bind is inherited, not
decided.
*Regression play (pre-registered):* `bind-honesty: a PORT-only
configuration resolves to a loopback/IPC bind decision` — decode a config
built from `PORT` alone (no bind input) and assert the resolved bind is
loopback or a Unix domain socket, never `0.0.0.0`. **Red on today's silent
`0.0.0.0`** — Bun's documented default is the adversary.

**BH2 — Containerized/deployed operation sets the bind explicitly via env,
documented as the only supported path to `0.0.0.0`.** A deployment that
wants every-interface exposure says so in its environment, in the one
documented variable; there is no second, undocumented route to the same
exposure.
*Precedent:* Plane v1.5.2 `NUM_PROXIES=1` — the local-exposure decision is
explicit, never inherited.
*Seam:* `apps/stellarc-api/src/config.ts` env reads (today `DATABASE_URL`
and `PORT` only); no containerized API deployment exists yet, so the env
path is pinned before the first deployment story lands.
*Regression play (pre-registered):* `bind-honesty: the documented
container env path is the only supported route to 0.0.0.0` — assert that a
config resolving to a non-loopback TCP bind names the env entry that
produced it, and that the deployment documentation offers no other route
to `0.0.0.0`. Red when any silent or undocumented path yields an
every-interface bind.

**BH3 — Private local IPC is a distinct, higher transport class than
loopback TCP.** An owner-scoped Unix socket (0700) or Windows named pipe
is a *class* above loopback TCP, not a faster route: local clients prefer
it by class, never by RTT hysteresis; an online session upgrades to it via
make-before-break without dropping and without waiting for network RTT
hysteresis; a healthy IPC session is never adaptively downgraded on
jitter; authentication over owner IPC is the file's ownership
(passwordless — the socket's permissions *are* the gate); loopback TCP
remains the fallback with its own auth gate. [pre-registered]
*Precedent:* Paseo #13674 — probe ordering prefers IPC and
`selectBestConnection` prefers healthy IPC; the pre-fix failure was an
upgraded session stuck on loopback TCP because switching required beating
active RTT by `max(40ms, 35%)` for 3 cycles and a 3ms→0.5ms win never
qualified; password-protected daemons connect over owner IPC without a
password prompt.
*Seam:* none yet — stellarc-node authenticates with a node token over its
`server` URL today; this law activates when a local client surface exists
(stellarc-node's claim path, any desktop client).
*Regression play (pre-registered):* `ipc-class: an owner-IPC route is
preferred by class and never downgraded on jitter` — offer both
transports, assert the client selects IPC regardless of RTT arithmetic,
and assert a healthy IPC session survives a jitter spike without adaptive
downgrade. Red when selection consults latency, or jitter flips the
transport.

**BH4 — Route classes are named distinctly on every surface that shows how
a client connects.** The three local route classes — **Local socket /
Local pipe / Localhost** — are named distinctly wherever a connection is
described (detail rows carry the full class; compact surfaces may carry
"Local"), and one module describes a route once, so no surface invents its
own vocabulary. [pre-registered]
*Precedent:* Paseo #13671 — the three local route classes named
distinctly on every surface, one module describing a route once.
*Seam:* none yet — no connection-status surface shows how a local client
connects.
*Regression play (pre-registered):* `route-class: route-class names are
distinct on every connection surface` — render every surface that
describes a connection and assert each local route is labeled with its
class (socket / pipe / localhost), from the one shared module. Red when a
surface collapses the classes into one label or invents its own.

**BH5 — The decision is testable.** The bind decision resolves somewhere a
test can reach without starting a server — a decoded config object — and
a `PORT`-only configuration resolves to a loopback/IPC bind decision; the
play fails on the current silent `0.0.0.0`.
*Precedent:* Bun's documented default is the adversary — the failure mode
this law guards against is precisely "the default won because nobody had
to write anything down."
*Seam:* the `AppConfig` decode in `apps/stellarc-api/src/config.ts` — the
play lands beside the config entry that makes the bind explicit.
*Regression play (pre-registered):* `bind-honesty: a PORT-only
configuration resolves to a loopback/IPC bind decision` (the BH1 play,
re-pinned here as the testability proof) — a config test fails when a
PORT-only configuration resolves to a non-loopback bind. Red on today's
silent `0.0.0.0`.

## The startup-warning contract (BH1's named warning)

A non-loopback bind emits **one** named warning at startup — a stable
identifier (e.g. `bind.non-loopback`) plus one line stating the
consequence: what interface is bound, that the API is reachable from other
machines, and which entry to set instead. It fires exactly once (never per
request), and its identifier is assertable so the play can find it.

*Regression play (pre-registered):* `bind-honesty: a non-loopback bind
emits the named startup warning exactly once, stating its consequence` —
run the startup path with a non-loopback bind resolved, assert the named
warning appears exactly once, names the bound interface, and states the
consequence. Red when the warning is missing, unnamed, uncounted, or
consequence-free.

## The transport-class rules (BH3, spelled out)

1. Probe ordering prefers IPC; selection prefers a healthy IPC route — by
   class, before any latency arithmetic runs.
2. An online non-IPC session upgrades to IPC via make-before-break: no
   offline drop, no RTT-hysteresis wait.
3. A healthy IPC session is never adaptively downgraded on RTT jitter (no
   ping-pong); failover to loopback TCP happens on unhealth, with
   exponential backoff.
4. Authentication over owner IPC is the file's ownership: an owner-scoped
   socket (0700) / named pipe connects passwordless; loopback TCP keeps
   its own auth gate.
5. Transport classes are never latency classes: "more private" is a
   promotion, not a 3ms win.

## The route-class naming (BH4, spelled out)

- Local socket (Unix domain socket) / Local pipe (Windows named pipe) /
  Localhost (loopback TCP) — three classes, named distinctly.
- Detail surfaces carry the full class name; compact surfaces may carry
  "Local" — never a class-ambiguous "localhost" standing in for all three.
- One module describes a route once; every surface renders from it.

## Pre-registered regression plays (summary)

| Play | Law | Red when |
|---|---|---|
| (a) `bind-honesty: a PORT-only configuration resolves to a loopback/IPC bind decision` | BH1, BH5 | a PORT-only config resolves to a non-loopback bind — **red on today's silent `0.0.0.0`** |
| (b) `bind-honesty: a non-loopback bind emits the named startup warning exactly once, stating its consequence` | BH1 (warning contract) | the warning is missing, unnamed, uncounted, or consequence-free |
| (c) `bind-honesty: the documented container env path is the only supported route to 0.0.0.0` | BH2 | any silent or undocumented path yields an every-interface bind |
| (d) `ipc-class: an owner-IPC route is preferred by class and never downgraded on jitter` | BH3 | selection consults latency, or jitter flips the transport |
| (e) `route-class: route-class names are distinct on every connection surface` | BH4 | a surface collapses the classes into one label or invents its own |

All five are pre-registered: red-when-broken at implementation time, and
no tests land with this doc (the M4 narrowing — the bind decision does not
exist as code yet; today's exposure is a framework default).

## Provenance

- Paseo **#13674** — merged 2026-12-17T08:37:04Z, +948/−83, "Switch
  Desktop installs to private local IPC instead of staying on loopback
  TCP" (body-verified by the scout, re-pulled exact at NEVR-1188 triage);
  source of BH3 and BH1's class-decision shape.
- Paseo **#13671** — merged 2026-12-17T06:02:20Z, +489/−226, "Tell local
  socket, pipe and localhost routes apart in host routes"; source of BH4.
- Paseo **v0.21.6** — tagged 2026-12-17T17:24:34Z (the rollup over
  #13674).
- Plane **v1.5.2** `NUM_PROXIES=1` (2026-12-14); source of BH2.
- Bun docs — api/http: `hostname: "mydomain.com", // defaults to
  "0.0.0.0"` (re-read verbatim at triage); the adversary of BH1/BH5.
- Scout report docs/scout/2026-12-17-competitors.md (dev `99b915e3`,
  PR #522; the dated reports live on dev, not this branch) — Proposal 2,
  adopted at NEVR-1188 triage with four
  precisions: the §BH namespace, the M4 no-landed-tests narrowing,
  now-laws vs pre-registration, and "no HOST config anywhere" exact as
  scoped.
- Seams re-verified at filing: dev `d11ba1fa` `main.ts:216`, effect/v4
  `b37d114d` `main.ts:232`, `apps/stellarc-api/src/config.ts`.
- Lineage: the main-tree Rust AGENTS.md bind rule ("Bind `127.0.0.1` by
  default; remote bind is opt-in and fails closed") — an old-substrate
  law with no effect-tree descendant.
- NEVR-1187 (scout report) / NEVR-1188 (triage) — the filing chain.

## Maintenance

- A law changes only by editing this doc in a PR. Implementation issues
  quote laws; they never fork them.
- When an implementation PR lands a play, add the link beside its law
  (one line: play name → PR/test file).
- Scope guard: this filing is `docs/design/bind-honesty-contracts.md`
  only — no app code, no schema changes, no new deps, no CI changes, no
  landed tests; `apps/stellarc-api/src/main.ts` and
  `apps/stellarc-api/src/config.ts` are never edited from this filing.
