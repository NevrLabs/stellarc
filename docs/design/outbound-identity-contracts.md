# Outbound identity contracts — server-injected identity, opt-in and off by default, OAuth failures that name the redirect URI (NEVR-1213)

> **Status:** Pre-registered 2026-12-18 (NEVR-1213, from the 2026-12-18
> competitors scout report NEVR-1210, PR #538 — squash-merged to `dev` as
> `140442c2` — and its NEVR-1211 triage; the scout's ADOPT Proposal 2, adopted
> as filed **with the three triage precisions carried below**). Pattern:
> [scope-roots.md][scope-roots] (NEVR-603, PR #250) is the landed in-tree
> reference for the sourced, pre-registered scout-doc pattern;
> `attribution-contracts.md` is the pending sibling on open PR #486
> (NEVR-1082) and `machine-credential-contracts.md` the pending sibling on
> open PR #476 (NEVR-1067) — both cross-referenced below, complementary,
> never duplicative. Seams re-read on `effect/v4` at
> `91332b74`; every file:line below is that commit's.

> **What this is.** The outbound half of the tool-gateway identity doctrine —
> what a receiving gateway can know about a Stellarc agent's outbound
> tool/MCP calls — pinned as law **before the surfaces that need them exist**,
> the F4/F5/F6 pre-registration pattern in
> [agent-view-lifecycle-contracts.md][lifecycle]: pin the contract first, so
> the day the surface lands it is born pinned. The harder half already holds
> in-tree, and this doc never touches it: the custody rules in
> `apps/toolgw/src/remote-mcp.ts` bar caller headers from ever reaching
> upstream (the gateway bearer cannot be forwarded). What is missing is
> everything this doc pins: server-injected identity on the outbound call,
> the opt-in that governs it, the name and redaction discipline around it,
> and the OAuth failure surface that names the exact artifact the operator
> needs. Sibling law docs keep their own ground: [scope-roots.md][scope-roots]
> owns the per-route scope-root inventory; the pending
> `machine-credential-contracts.md` owns what a machine credential **is** and
> when it dies; the pending `attribution-contracts.md` owns **who a run's
> commits belong to and how inbound provenance is proven**; this doc owns
> **what a third-party gateway learns about the caller of an outbound call,
> and what an operator sees when a third party refuses one**.

> **Provenance.** **Devin** (changelog, 2026-12-17 entry, rendered at
> devin.ai/changelog — read in full by the scout, re-verified verbatim at
> triage): "Organization and enterprise admins can now enable *Send Devin
> identity headers* on HTTP and SSE MCP server installations to include
> X-Devin-Session-Id, X-Devin-Bot-Id, and X-Devin-Automation-Id on outgoing
> MCP requests for gateway logging and attribution. The setting is off by
> default." — paired in the same entry with "Show and copy the OAuth redirect
> URI when MCP client registration fails": when a provider rejects the
> redirect URI, the failure surface displays the exact URI to allowlist with
> a copy affordance, at the failure site. Three decisions in one feature:
> outbound requests are *attributable* (session, bot, automation — the axes
> a gateway logs), attribution is *server-injected* (the caller doesn't
> choose what identity it presents), and it is *opt-in per installation, off
> by default*. Corroboration: **Multica #13028** (account connectors
> preserved on Apps-only runs — connector identity surviving the run mode),
> open **#486's A2** (server-stamped provenance — the inbound mirror of this
> law), **Paseo #13741** (identity vs reachability split — `rt-*` route ids
> redacted from diagnostics so rotating a public endpoint never rotates host
> identity). Stellarc's toolgw has the custody half; the identity triple,
> the opt-in, and the failure surface are pre-registered here.

> **How to use.** Every law carries its precedent, the seam it pre-registers
> against, and a named regression play in the `identity:` / `oauth:` /
> `diagnostics:` namespaces. The plays are pre-registered only —
> red-when-broken at implementation time, **not implemented now**, and **no
> test lands with this doc** (the M4 no-landed-tests narrowing, the
> NEVR-1067/NEVR-1169 convention: the feature does not exist, so the plays
> are pre-registered; the disabled-zero-headers play passes vacuously today,
> and that is its job — it guards regressions from the day the feature
> lands). At implementation time each play is demonstrated **red when the
> law is broken, green when it holds** (sabotage-and-revert) and stays in the
> suite as the law's guard. Briefs for the surfaces that grow these seams
> quote these laws as acceptance criteria and link this doc; they do not
> fork them.

> **Namespace.** OA1–OA5 are **this doc's** law ids — the per-doc
> law-namespace pattern (B/E/F/G in
> [agent-view-lifecycle-contracts.md][lifecycle]; M in the pending
> `machine-credential-contracts.md`; A in the pending
> `attribution-contracts.md`; I in the pending idempotency-creates filing,
> I1–I5, NEVR-1191, open PR #524). The scout report's own Work line says
> "I1–I5" — an editing slip caught at triage: that namespace is already
> claimed. **OA is unused by any open filing; this doc takes it.**

## The pre-registration moment

The custody half is landed and exact. `apps/toolgw/src/remote-mcp.ts` states
it as structure, not runtime filters (quoted verbatim, `:15-19`):

> Custody rules (structural, not runtime filters):
> - The endpoint and credential headers come ONLY from server-owned config
>   passed to connectRemoteMcp. No caller URL, and no gateway request
>   headers ever reach this module, so the gateway bearer cannot be
>   forwarded upstream.

`RemoteMcpOptions.headers` is "Server-owned credential headers for the
remote server only" (`:31`); the validated set rides the transport exactly
as configured (`McpClient.layerHttp` at `:236-246`, `headers` at `:241`).
`RESERVED_HEADERS` (`:45-52`) holds transport-owned names — host, cookie,
content-length, transfer-encoding, mcp-session-id, mcp-protocol-version —
and the whole `mcp-*` family is refused outright (`:231-234`). **No identity
concept exists anywhere on this surface** (grep-verified at `91332b74`:
zero `x-stellarc-*` hits in `apps/toolgw/`); the word `identity` elsewhere
in toolgw names internal authorization facts — `OperationIdentity`
(`apps/toolgw/src/openapi-operation.ts`, `:38`), `FrozenIdentity`
(`apps/toolgw/src/tool-approval.ts`, `:65`), and the S6 mailbox's
`identity_version` that approvals bind to
(`apps/toolgw/src/upstream-connections.ts`, `:27-28`) — none of it is outbound
caller identity. An outbound call today is attributable only by its
credential.

The `x-stellarc-*` namespace itself is established house convention on the
gateway's other surfaces — it has simply never touched the outbound upstream
call:

- inbound, the gateway **reads** caller credential context:
  `x-stellarc-org` (`apps/stellarc-gateway/src/main.ts`, `:1443`, `:1511`)
  and `x-stellarc-delegation` (`:1431`, `:1470`);
- on responses, the gateway **stamps** correlation facts server-set:
  `x-stellarc-run-id` and `x-stellarc-provider`
  (`main.ts:2020-2022`, `:1846-1849`);
- the api surface stamps the authenticated principal on success responses
  only — "denied requests never receive it, so denied spans record
  error.type without any principal attribute (fail-closed telemetry)"
  (`apps/stellarc-api/src/http.ts`, `:55-59`, set at `:176-180`).

And the OAuth failure surface: `apps/toolgw/src/upstream-connections.ts`
(S6 per-user OAuth, Gmail) carries `redirectUri` (`:46`) with **no
failure-surface contract** — `start` presents it to the provider (`:222`,
`redirect_uri: config.redirectUri`), the callback's token exchange repeats
it (`:278`), and a refusal collapses to a closed class on the
`ConsentRefusal` union (`:72-83` — `provider_denied`,
`token_exchange_failed`, …) that names nothing the operator can act on.

The lane is one file deep and moving: #489 (S6 per-user OAuth upstream
connections) merged 2026-12-17T14:22:47Z, #534 (observability S1c)
2026-12-18T15:37:59Z, #537 (S1d) 2026-12-18T17:35:05Z — all against
effect/v4. That activity is the moment: the day an identity-bearing outbound
call or a third-party registration refusal lands, these laws must already
be pinned. This doc is that pin.

## OA. The laws

### OA1 — Identity on outbound calls is server-injected from the run's own facts

**Precedent.** Devin, changelog 2026-12-17:
`X-Devin-Session-Id`/`X-Devin-Bot-Id`/`X-Devin-Automation-Id` ride outgoing
MCP requests "for gateway logging and attribution" — the caller never
chooses what identity it presents. Inbound mirror: open #486's A2 — a source
channel "set only by the server from transport context, never accepted from
the payload."

**Law.** When identity rides an outbound tool/MCP call, the stamped values
are **server-injected, derived from the run's own facts — task/run id,
agent id, trigger/automation class — never caller-supplied.** The triple is
the initial example set, not the law: Session/Bot/Automation are Devin's
axes; the law pins the SHAPE — server-injected, from the run's own facts —
with Stellarc's own facts as the axes (the triage's precision 3, the same
treatment NEVR-1189 gave Multica's question payload bounds: the precedent's
product shape, not law). The custody rule is untouched and remains the
floor: caller headers never reach upstream, and the gateway bearer cannot
be forwarded.

**Seam.** `apps/toolgw/src/remote-mcp.ts`. The stamped headers enter through
the same server-owned path the credential headers already take —
`RemoteMcpOptions` → `McpClient.layerHttp` (`:236-246`) — never through
anything the caller's request carries; nothing in the module ever sees a
caller header (`:15-19`). The response-stamp practice is the in-tree
ancestor: the gateway already stamps `x-stellarc-run-id` on responses,
server-set from the run's own facts (`main.ts:2020`) — this law moves that
discipline from the response surface to the upstream call. Cross-reference,
not overlap: the stamped identity is [ADR 0018][adr0018] §10's relation
viewed from the far end — identity, not authority; nothing about an
outbound stamp grants or narrows anything, it is a fact for the receiving
gateway's logs, exactly as Devin frames it ("gateway logging and
attribution").

OA1 carries two registered plays because its two claims — the injection,
and the preserved custody rule — are separately testable.

*Regression play:* `identity: enabled stamps the outbound headers` — a
connection with identity on carries the `x-stellarc-*` triple on the
upstream call, derived from the run's own facts. Red when the headers are
absent, or when any stamped value derives from something other than the
run's own facts.

*Regression play:* `identity: caller headers never reach upstream` — with
identity on, a caller-supplied header is still refused
(`remote_header_denied`, `:229`) and never reaches the upstream call. Red
when enabling identity opens any path by which a caller header rides
upstream.

### OA2 — Opt-in per connection/installation, off by default

**Precedent.** Devin, changelog 2026-12-17: "The setting is off by default";
organization and enterprise admins enable it per installation. Internal
identifiers never leak to a third-party gateway unless an operator decided
they should.

**Law.** Identity on an outbound call is **opt-in per connection (per
installation), off by default.** No internal identifier reaches a
third-party gateway unless an operator turned it on for that connection.
The default is silence — with the setting off, an outbound call is
attributable only by its credential, exactly as today.

**Seam.** The connection/installation configuration surface, present and
future. No identity configuration exists in toolgw today (grep-verified at
`91332b74`: zero `x-stellarc-*` in `apps/toolgw/`; `RESERVED_HEADERS` holds
transport names only, `:45-52`) — the law pre-registers the switch before
the surface: the day it lands, off is the default and off means zero
identity headers. Composability with §M (open #476): enabling outbound
identity is a trust-bearing operator decision about what leaves the
platform — an M1-class human decision surface, never a caller self-service
setting.

*Regression play:* `identity: disabled sends zero identity headers` — a
connection with identity off sends zero identity headers. Vacuous today —
the feature does not exist — and that is its job: it guards regressions
from the day the feature lands. Red when a single identity header rides a
call the operator did not opt in.

### OA3 — Header names are namespaced and validated; identity values are redacted from diagnostic logs

**Precedent.** Devin: the identity triple rides as named headers on
outgoing requests. Paseo #13741: `rt-*` route ids are redacted from
diagnostics — identity material never lands in a log it was not decided to
land in. In-tree: the api surface's fail-closed principal header
(`http.ts:55-59`).

**Law.** Identity header **names** are namespaced `x-stellarc-*` — the
house namespace, extended to the one surface it has never touched — and
validated under the module's existing discipline: RFC 9110 token
(`HEADER_NAME`, `:53-54`), CR/LF/NUL-forbidden values
(`HEADER_VALUE_FORBIDDEN`, `:55-56`), never in the reserved or
transport-owned families (`RESERVED_HEADERS` `:45-52`; the whole `mcp-*`
family `:231-234`). The stamped **values** never appear in diagnostics: the
module already sanitizes upstream failures so "upstream error text, bodies
and headers never leave this module" (`:88-91`); identity values get the
same custody on the outbound side, and the observability lane's spans
(#534/#537) carry the same fail-closed posture the api surface practices
for principals.

**Seam.** `remote-mcp.ts`'s header-validation block (`:223-235`), the
failure sanitizer `toDenied` (`:92-107`), and whatever diagnostics surface
later observes the outbound call.

*Regression play:* `diagnostics: identity values are redacted` — logs never
carry the stamped values. Red when a stamped identity value appears in any
diagnostic surface.

### OA4 — Every OAuth connect/registration failure surfaces the exact redirect URI to allowlist

**Precedent.** Devin, changelog 2026-12-17, the paired feature: "Show and
copy the OAuth redirect URI when MCP client registration fails" — the
operator gets the exact artifact they need, where they need it.

**Law.** Every OAuth connect/registration failure surfaces **the exact
redirect URI the operator must allowlist**, with a copy affordance, at the
failure site. A refusal class alone leaves the operator to guess which URI
was presented; the failure names it.

**Seam.** `apps/toolgw/src/upstream-connections.ts` (S6 per-user OAuth,
Gmail). `UpstreamConnectionConfig.redirectUri` (`:46`) carries the URI with
no failure-surface contract: `start` presents it to the provider (`:222`),
the callback's token exchange repeats it (`:278`), and refusals collapse to
the closed `ConsentRefusal` classes (`:72-83`) — `provider_denied`,
`token_exchange_failed` — that name no artifact. The law pre-registers the
failure surface: the day a third-party registration refusal lands, the
refusal carries the exact URI, with a copy affordance, at the site the
operator reads.

*Regression play:* `oauth: a rejected registration names the redirect URI` —
the failure surface displays the exact URI with a copy affordance, at the
failure site. Red when a refusal names only its class.

### OA5 — Testable

**Precedent.** The proposal's own testability law (NEVR-1210 Proposal 2,
adopted): every decision in the feature is observable — the setting, the
headers, the failure surface.

**Law.** The doctrine is testable at every decision: identity enabled → the
stamped headers ride the outbound call; identity disabled → zero identity
headers; an OAuth failure names the URI; diagnostics never carry the
values. Each claim has a named play above; every play is demonstrated
red-when-broken at implementation time (sabotage-and-revert) and stays in
the suite as its law's guard. The tests land with the surfaces that grow
them — not with this doc (the M4 no-landed-tests narrowing).

**Seam.** The play names in this doc — the implementation briefs' acceptance
criteria, linked here, never forked.

## Precisions carried from triage (NEVR-1211)

So no later doc repeats them:

1. **The namespace is §OA (OA1–OA5).** The scout report's own Work line
   says "I1–I5" — a collision with the landed idempotency-creates §I
   namespace (I1–I5, NEVR-1191, open PR #524). The filing brief's §OA
   stands; the file's line is an editing slip caught at triage.
2. **The M4 no-landed-tests narrowing applies** (the NEVR-1067/NEVR-1169
   convention): the feature does not exist, so no tests land with the doc —
   the plays are pre-registered, red-when-broken at implementation time.
   The disabled-zero-headers play passes vacuously today, and that is its
   job: it guards regressions from the day the feature lands.
3. **The identity triple maps to Stellarc's own facts, not Devin's.**
   Session/Bot/Automation are Devin's axes; the law pins the SHAPE —
   server-injected, derived from the run's own facts (task/run id, agent
   id, trigger/automation class) — with the triple as the initial example
   set citing Devin, the same treatment NEVR-1189 gave Multica's question
   payload bounds: the precedent's product shape, not law.

## What open #486 already says (cross-referenced, never restated)

The pending `attribution-contracts.md` (open PR #486, NEVR-1082) owns the
inbound half: A1 commit identity, A2 server-stamped provenance, A3 stated
precedence. Its A2 is the inbound mirror of OA1 — a source channel "set only
by the server from transport context, never accepted from the payload" —
and the two compose from opposite directions on one discipline: **identity
is decided by the server, never by the party that could forge it** — the
caller inbound, the caller outbound. #486's A-laws cover commit/event
attribution, a distinct surface; this doc never edits, amends, or restates
them.

## What open #476 already says (cross-referenced, never restated)

The pending `machine-credential-contracts.md` (open PR #476, NEVR-1067)
owns what a machine credential **is** — M1 distinct classes, M2 bounded
issuance, M3 per-principal identity and revocation at every exit, M4
transport-binding admission. Complementary, never overlapping: §M governs
the credential a principal presents **to** Stellarc's gateway; §OA governs
the identity Stellarc's gateway presents **on the principal's behalf to** a
third party. The two compose without restating each other: the credential
authenticates the call at the gateway (M3: identity read from the
credential's own binding); the stamped headers attribute it beyond the
gateway (OA1: identity derived from the run's own facts). And OA2's
off-by-default leans on M1's class discipline: enabling outbound identity
is a trust-bearing operator decision — a human surface, never a
caller self-service setting.

## What this doc does and does not pin

- It pins the five laws and pre-registers their plays. It implements
  nothing: no app code, no protocol or schema change, no new dependency, no
  CI change, no test — the plays go red-when-broken at implementation time.
- It never edits `apps/toolgw/src/*`, the open #486/#476 branches, any ADR,
  the roadmap, or any sibling law doc; the seams above are quoted, not
  touched.
- A surface not named here — a new upstream provider, a new connection
  class, a second OAuth surface — still meets these laws: the laws bind the
  class of thing, not an enumerated list of surfaces. That is the
  pre-registration's point.

[scope-roots]: ./scope-roots.md
[lifecycle]: ./agent-view-lifecycle-contracts.md
[adr0018]: ../adrs/0018-stellarc-identity-provider.md
