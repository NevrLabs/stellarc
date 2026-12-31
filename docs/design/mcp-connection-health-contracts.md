# MCP connection-health contracts (apps/toolgw)

> **Status:** Pinned 2026-12-14 (NEVR-1137, adopted as filed from NEVR-1136's triage of the 2026-12-14 competitors scout report NEVR-1135, PR #505 — squash-merged to `dev` as `107c8dac`, carrying triage fixup `15aa58a5`). Primary sources re-verified at triage and re-read at pickup against `effect/v4` `5313b98e`: the **Devin Dec 11 changelog entry** (devin.ai/changelog, 2026-12-11) pulled in full from devin.ai/changelog (the old cognition.ai/devin/changelog URL 404s; devin.ai is the canonical home) — the law verbatim: *"An MCP server's details now show whether Devin can actually connect to it, distinguishing Connected, sign-in failed, unreachable server, not signed in, and disabled states instead of only showing whether the server is enabled. When a saved sign-in fails or the server cannot be reached, the panel explains what happened and offers reconnect or retry guidance."*; **Paseo #11988** (merged 2026-12-14T15:21:43Z, +7,793/−210, "Let outside MCP clients use Paseo tools with per-app tokens") and **Multica #12713 / #12696** (MUL-11194; the classified-reason discipline precedents).
>
> **What this is.** The pinned contract for how any Stellarc surface reports an MCP server's connection health. Devin's Dec 11 entry named the gap: `enabled` is a configuration fact, and every management surface that derives "the server is fine" from it lies the moment a saved sign-in starts failing. Stellarc's toolgw already does the hard half — every remote-MCP failure is classified into a bounded, sanitized `Denied` reason at the moment it happens (`toDenied` in `apps/toolgw/src/remote-mcp.ts`; the identity and input gates in `apps/toolgw/src/mcp.ts`) — but the classification lives and dies with a single call: an agent whose MCP server started 401ing fails per-call with a `Denied` code while every management view implies the server is healthy. These laws pin the five-state projection of that classification so no surface can imply health from configuration again. Pinned ahead of the surface (the contracts-lane pattern): at pin time no toolgw surface records or reports a server's connection state — the mirrored-availability seam in `apps/toolgw/src/integrations.ts` keeps a boolean `verified`/`transientUntil` pair that carries no reason — and the kaneo-legacy MCP OAuth 2.0 lane (`packages/kaneo-legacy/src/mcp/index.ts`: `/mcp/register` RFC 7591 dynamic client registration, `/mcp/authorize`, the metadata endpoints) is where the saved sign-ins whose failure these states must report actually live.
>
> **How to use.** Every law is phrased testably. The standing guard is [`tests/bun/mcp-connection-health-gate.test.ts`](../../tests/bun/mcp-connection-health-gate.test.ts) — the drift gate: it statically scans the toolgw's `new Denied(...)` sites (`apps/toolgw/src/remote-mcp.ts`, `apps/toolgw/src/mcp.ts`, and every sibling check file `apps/toolgw/src/*-check.ts`) and asserts the projection table below cannot drift from the classification — a scanned code without a mapping row, a table row without a code, a state outside the five, or a failure code projecting to `disabled` is red, each proven by sabotage-and-revert inside the gate. Briefs for the surfaces that render connection health **quote these laws as acceptance criteria and link this doc**; they do not fork them.

Related: the scout report `docs/scout/2026-12-14-competitors.md` (`dev` `107c8dac`, PR #505); the seams at `apps/toolgw/src/remote-mcp.ts` (`toDenied`, the custody gates, the discovery caps), `apps/toolgw/src/mcp.ts` (`missing_identity`, the `stellarc.status` host diagnostic behind the `mcp:status` scope), `apps/toolgw/src/integrations.ts` (the mirrored availability seam), `packages/db/migrations/0003_agents.sql` (`agent.mcp_servers` — config-only jsonb), `packages/kaneo-legacy/src/mcp/index.ts` (the OAuth 2.0 lane); NEVR-1135 / NEVR-1136 (report + triage).

## The five laws

### MCH1 — `enabled` is a configuration fact, never a health fact

The config flag and the connection state are different axes. `agent.mcp_servers` is config-only jsonb (`packages/db/migrations/0003_agents.sql`) — nothing in the tree derives a connection state from it, and nothing may. Two directions are forbidden:

- **No surface may derive health from `enabled`.** `enabled: true` never implies `connected` — it implies nothing about the connection. A management view that renders "healthy" because the flag is set is the exact failure Devin's Dec 11 entry abolished.
- **No health state may silently flip a config flag.** A server whose saved sign-in fails is never auto-disabled, never de-configured. Health reports; configuration changes only through configuration's own authorized path.

The one sanctioned intersection is the `disabled` state itself: when the flag is false, the five-state projection shows `disabled` (MCH2) — and that display never writes the flag back. Machine-checkable core, enforced by the drift gate: **no classified `Denied` failure projects to `disabled`** — a failure never reads as "someone turned it off".

### MCH2 — A server's health is one of five states, derived from the last classified connection attempt, never a live probe on read

A server's health is one of five states: connected / auth-failed / unreachable / not-configured-valid / disabled. The projection is computed from the last-attempt record (MCH4) and the enabled flag (MCH1) alone:

- A read path performs **no network I/O to compute health** — no ping, no probe, no implicit refresh, no discovery-on-read. Health is what the last attempt classified, at rest, the instant it is asked for — the same discipline as the pure map lookup the mirrored availability seam already uses (`availableNow`, `apps/toolgw/src/integrations.ts`).
- `disabled` — the flag is false; no attempt is made and none is needed to report it.
- `connected` — the last attempt succeeded (no `Denied`; the record's reason is empty). A post-response guardrail rejection is still `connected`: the remote answered and our acceptance bounds refused the answer (see the table) — connection health is not call success.
- `auth-failed` — the remote answered and refused the session at the HTTP layer.
- `unreachable` — the attempt never got a usable answer: timeout or transport-level failure.
- `not-configured-valid` — the connection could not be attempted: the configuration or identity side is invalid (pre-I/O custody and validation rejections, missing identity) — the stellarc generalization of Devin's "not signed in". A configured server with no attempt record yet (the window before startup discovery) also shows `not-configured-valid`: nothing has been validated; the surface offers sign-in/configuration, not retry.

### MCH3 — The reason is the bounded `Denied` code

The surfaced reason is the toolgw's existing sanitized classification — `remote_http_status`, `remote_timeout`, `remote_bounds_invalid`, `missing_identity`, the discovery caps (`nodes > 4096 || depth > 32 || state.bytes > 1048576` in `apps/toolgw/src/remote-mcp.ts`, which cross the sanitize boundary as `remote_failure`) — byte-identical: nothing added, nothing renamed, no new failure taxonomy introduced by health. Nothing raw crosses: upstream error text, bodies and headers never leave the classification module (the custody rule in `apps/toolgw/src/remote-mcp.ts`); the health reason vocabulary *is* the `Denied` vocabulary, and the drift gate pins it both ways.

### MCH4 — The last-attempt record is written where the attempt happens, and the five-state projection is a pure function of it

**Storage rule:** state + reason + timestamp + actor, written at the attempt site — the seams where the classification is already produced: the `toDenied` boundary in `apps/toolgw/src/remote-mcp.ts` and the mirrored refresh/call paths in `apps/toolgw/src/integrations.ts`. The record is written once per classified attempt; it is never computed or amended on read.

**Projection:** a total function from that record (plus the enabled flag, MCH1) to the five states — pure: no I/O, no clock read past the record's own timestamp, no live re-verification (MCH2). Caller cancellation never writes the record — `cancelled` is caller-side, and the rule already standing in the tree ("Caller cancellation never writes this state", `apps/toolgw/src/integrations.ts`) is law here too. The current boolean `verified`/`transientUntil` availability is the record's ancestor: when the record lands, the transient hiding window may keep its anti-flap role, but never its silence about the reason.

### MCH5 — Retry guidance names the actor

When a saved sign-in fails or the server cannot be reached, the surface explains what happened and offers reconnect or retry guidance that says who acts (the display contract follows Devin):

- `auth-failed` → the **agent** re-authenticates: the panel explains the refused sign-in (the reason, MCH3) and offers reconnect.
- `unreachable` → the **operator** re-checks the server: the panel explains the timeout or transport failure and offers retry.
- `not-configured-valid` → whoever owns the invalid axis: the **operator** for configuration custody rejections (`remote_url_denied`, `remote_header_denied`, `remote_bounds_invalid`), the **agent** for the sign-in axis (`missing_identity`, the never-attempted window).
- `disabled` → the panel states the flag and who can flip it; no retry is offered, no probe is run.
- `connected` → nothing to guide; a post-response guardrail rejection still explains itself with its reason code (a bounds answer, not a health alarm).

A panel that renders a bare state with no reason and no named actor fails this law.

## The classification → state projection (MCH table)

The complete projection inventory: every `Denied` reason the drift gate's static scan finds in `apps/toolgw/src/remote-mcp.ts`, `apps/toolgw/src/mcp.ts`, and the sibling check files (`apps/toolgw/src/*-check.ts`), each with exactly one disposition. A row's projected state is one of the five states, or `—`: the explicit **non-connection marker** — a `—` code never writes the last-attempt record (`cancelled`, caller-side) or never arises on a connection path at all (caller-input and approval-flow codes that live in the scanned files). `connected` is also the projection of a successful attempt, which has no `Denied` code and hence no row; `disabled` never has a row (MCH1). The gate enforces the bijection both ways: a scanned code without a row, or a row without a scanned code, is red.

| Denied reason | HTTP | Projected state | Contract |
| --- | --- | --- | --- |
| `remote_bounds_invalid` | 400 | `not-configured-valid` | Pre-I/O validation of admin-owned bounds — the attempt never reached the network. |
| `remote_url_denied` | 400 | `not-configured-valid` | Pre-I/O URL custody (https-only or loopback; no credentials, query, fragment). |
| `remote_header_denied` | 400 | `not-configured-valid` | Pre-I/O header custody (shape, reserved `mcp-*` family). |
| `missing_identity` | 401 | `not-configured-valid` | No signed-in identity to connect with — Devin's "not signed in". |
| `remote_http_status` | 502 | `auth-failed` | The remote answered and refused the session — the saved sign-in rejected at the HTTP layer. |
| `remote_timeout` | 504 | `unreachable` | Deadline passed with no usable answer — the server cannot be reached. |
| `remote_failure` | 502 | `unreachable` | Transport-level failure (connection refused, DNS, layer build) — and the boundary classification of `remote_schema_invalid`, including the discovery caps. |
| `remote_limit` | 502 | `connected` | The round trip succeeded; our discovery caps refused the volume. |
| `remote_content_items` | 502 | `connected` | The answer arrived; its content-item count is over bounds. |
| `remote_content_chars` | 502 | `connected` | The answer arrived; its text volume is over bounds. |
| `remote_content_bound` | 502 | `connected` | The answer arrived; its result shape failed the bind. |
| `cancelled` | 499 | — | Caller-side abort. Never a health fact; never writes the record. |
| `invalid_arguments` | 400 | — | Caller input validation, before any remote work. Not a connection fact. |
| `issuer_decision_denied` | 403 | — | Approval-write issuer decision. Not a connection fact. |
| `issuer_unavailable` | 503 | — | Approval-write issuer availability. Not a connection fact. |
| `run_capacity` | 503 | — | Approval queue capacity. Not a connection fact. |

The table's HTTP column is pinned to the scanned construction sites: changing a `Denied` status or reason string in the toolgw reddens the gate until this doc records the decision — the classification and the projection cannot drift apart silently.
