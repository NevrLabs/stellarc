# ADR 0011: Bring-your-own-agent runtime (agents plugin + stellarc-node)

Status: **accepted** (2026-10-06, operator-directed: "agent-native Stellarc,
Multica as the reference, people bring their own agents").
Re-sequences the `dev` rewrite: the Kaneo-parity slices (STL-15…27) are parked
behind this milestone.

## Decision

The first product slice of v2 is **agents doing work**, not Kaneo parity.
It ships as two pieces:

| Piece | Where | Role |
|---|---|---|
| **agents plugin** | `packages/agents`, migration `0003_agents` | Plane side. Nodes, agents, task queue, transcript items. Events namespaced `agents:*` on the org log (D10). |
| **stellarc-node** | `apps/stellarc-node` | Runs on the agent owner's machine. Holds harness binaries and credentials, claims tasks for agents bound to it, drives the harness over **ACP**, reports items and outcomes back as node claims (D14). |

### The BYO contract

A *harness* is any local process that speaks ACP over stdio. `stellarc-node`
ships defaults for `hermes`, `goose`, `claude-code`, `codex`, `gemini`, and
`opencode`; any other ACP agent is one config entry (`command` + `args`).
There are **no in-tree adapters**: Multica's 23 compiled-in runtimes are on
the reject list (steal/reject matrix), and ACP is the adapter contract.

The plane never learns how to launch a harness, never holds its API key, and
never calls a model (D4). It learns a harness **name** from the node's `hello`,
and an agent is `(node, harness, model?, instructions, mcpServers)`.

- **Model choice:** requested, not imposed. If the harness advertises an ACP
  `configOptions` entry with `category: "model"`, the node selects it.
  Otherwise the harness keeps its own default. The transcript records
  `{model, applied}` either way.
- **MCP:** injected over `session/new` (stolen from Multica): config travels
  with the task and is never written into harness config files.
- **Permissions (scoped, NEVR-198):** an agent may carry a
  `permissionPolicy` — a glob-style `autoAllow` list of tool patterns
  (`read`, `grep`, `mcp:github.list_*`). A request whose tool matches is
  answered `allow_once` with no plane round-trip. A non-matching request
  parks the task in `needs_permission`: the node writes an `approval`
  transcript item carrying the harness's options and the *resolved* argument
  values (not the template — Factory v0.237 lesson), reports the park, and
  holds the ACP session open. An operator grant resumes the *same* attempt
  and native session; a deny fails the task with
  `agent_error.permission_denied` and is never retried (retrying a human
  denial burns money). Policy matching keys on the harness-reported
  `toolCall.name` — an optional ACP field. A harness that omits it cannot
  be matched against `autoAllow`, so such a request always parks (fail
  closed) even when the agent allowlists the tool; harnesses should always
  report `toolCall.name`. Agents without a policy keep the legacy behaviour
  exactly: every request auto-allowed. Decisions travel on the heartbeat
  response. A response can be lost, so the node says in each heartbeat
  whether it is `waiting` for an answer, and the plane repeats the answer until
  it no longer is. The next request clears the answer, and the node takes a
  grant only from a heartbeat that left after its current request was
  confirmed, so a grant never approves a later request. An older node does not
  send `waiting` and is told once, as before. An older plane ignores the field
  and tells every node once; if a heartbeat from before the request takes a
  grant, a newer node drops it and waits until the task is cancelled. So
  update the plane before the nodes. The node numbers the requests of an
  attempt from 1 (for an older node the plane counts), and the task shows the
  latest as `permissionRequestId`: attempt, dot, number. The operator's
  decision must name it and is refused with `409` once another request is open,
  so a second person's late answer never decides the next request. A decision
  is final: a second one is refused too, and only cancelling the task still
  stops a grant that the node has not fetched. A node that gets no reply to its
  request sends it again under the same number, five times at most; then the
  agent gets the error, and its next request takes the place of the one the
  plane may still show. The plane ignores a number that is not higher than the
  latest one, so a request that arrives late, again or for the first time,
  neither asks again nor touches a newer one. All this needs both sides: stop
  the old plane before the new one starts, because an old one sharing the
  database does not count its requests, and a decision could then meet the
  wrong one. A node from before `waiting` can still take a grant that arrives
  late for its next request. An older plane does not know the numbers: it
  refuses a repeat with `409`, and the agent gets an error, or asks the
  operator again if the first one was already answered.
  Harness children run with an explicit env allowlist
  (`PATH`, `HOME`, `TMPDIR`, `LANG`, plus the harness spec's own `env`) —
  the node's `STELLARC_*` credentials never reach the harness or its MCP
  descendants. Consequence for operators: a harness that needs credentials
  (its own model API keys, MCP tokens) must now receive them through the
  harness spec's `env` in the node config — they are no longer inherited
  from the node's own environment.

### Task state machine (Multica-derived)

```
queued ──claim──▶ claimed ──start──▶ running ──finish──▶ completed | failed | cancelled
   ▲                 │                  │
   └── platform.* fault / lease expiry ─┘   (while attempt < max_attempts)
```

- **Leases:** every claim and heartbeat extends `lease_until` (default 60s;
  the node heartbeats every lease/3). An expired lease is reaped back to
  `queued` with `platform.lease_expired`. A node that went dark cannot report
  on a re-claimed attempt (`409`): reports are keyed `(task, attempt, node)`.
- **Revoke:** `POST /orgs/:org/v1/nodes/:node/revoke` ends a node for good and
  releases what it holds with `platform.node_revoked`, like an expired lease.
  Every node request locks the node's row in the transaction of its change, so a
  request that passed the token check before the revoke is refused after it
  (`401`). Its agents move with `POST …/agents/:agent/move`; an attempt on
  another node never replays the revoked node's transcript.
- **Two-tier failure taxonomy:** `platform.*` (harness unavailable or exited,
  protocol error, lease expired, node error, node revoked) is retried. `agent_error.*`
  (refusal, max_tokens, max_turn_requests, prompt failed) is **never**
  retried, because retrying a refusal is how you burn money.
- **Cancel:** an operator cancel flips the row. The node learns of it on the
  next heartbeat and sends ACP `session/cancel`.

### Transcript

ACP `session/update` notifications fold into the ADR-0003 9-kind union.
Message and thought chunks coalesce into one item per run, because parts are
transport-only (D22). Tool calls and results map 1:1. Anything unrecognised
becomes `harness_meta` and is never dropped. Items are deduplicated on
`(task, attempt, seq)`, so re-delivery is idempotent. Raw wire stays on the
node (D21). The harness's native session id is stored as a pointer (paseo's
persistence-as-pointer).

**Pushes** (NEVR-199): at finish, stellarc-node reads the workdir's
remote-tracking reflogs (`update by push` entries inside the attempt's time
window) and reports one `{commitSha, ref, remote, pushedAt}` tuple per push
in the `Finish` payload. The plane stores them as typed `push` transcript
items + `agent_task_push` rows and appends one `agents:task_pushed` event
per push (actor = agent principal, `onBehalfOf` = task creator) — the durable
attribution chain the GitHub linkage joins on. Commit authorship is spoofable
free text; the push event is the authenticated fact.

## Interim choices (explicitly temporary)

| Choice | Why now | Replaced by |
|---|---|---|
| HTTP **long-poll** claim (`waitMs` ≤ 30s) | Works through Cloudflare and tunnels today, with no new infrastructure | iroh push (ADR 0004). The claim endpoint is the seam. |
| Static operator token (`STELLARC_OPERATOR_TOKEN`) | Identity (STL-15) is parked | `OperatorAuth` is a function seam. BetterAuth principals plug in without touching the store. |
| Mutable `agent_task` projection + event log | Matches the foundation's probe pattern | Projection rebuild from `agents:*` events once upcasters generalise |
| One task = one prompt turn | Smallest useful unit | Multi-turn sessions and follow-ups (reuse `nativeSessionId`) |
| ~~Blanket `allow_once` permission answer~~ | Interim node-owner-trusts-the-agent choice | **Replaced (NEVR-198)** by agent-level `permissionPolicy` + `needs_permission` park with operator grant/deny; env-isolated harness children. |
| Policy is agent-scoped only | First cut: one place to define, one place to enforce | Inheritance from node/org scope once more than a handful of agents exist |

## Proof (on this branch)

- `tests/integration/agents.test.ts` (8 tests, real PG, real API server, real
  `stellarc-node`, ACP fake agent subprocess): authentication, harness gating,
  end-to-end transcript, refusal not retried, crash retried then failed, cancel
  through heartbeat, lease expiry with stale-node rejection, node routing
  isolation.
- Negative control: making `isRetryable` always true turns A4 red (a refusal
  gets requeued).
- Live: `bun tools/smoke-real-harness.ts hermes` drove a real `hermes acp`
  agent to `completed` and recorded its transcript and native session id.

## Next

1. Ticket ↔ task binding: `subjectRef` (`kaneo:KFL-123`) gets set when an agent
   is assigned a ticket, and status and transcript render on the ticket.
2. UI: an agents and runtimes page, plus a task transcript viewer.
3. Multi-turn: follow-up prompts on the same native session.
4. Workdir and repo isolation: a git worktree per task off a bare-repo cache.

## Amendment (2026-12-20, NEVR-1249): tool-surface conformance — every agent-facing tool declares a typed output schema, and a conformance suite proves it

Appended, never rewriting anything above. Adopted from the 2026-12-20
competitors scout (NEVR-1245, PR #555, dev `051dfeb6`) — its Proposal 3,
adopted with four precisions at triage (NEVR-1246). Everything above
stands exactly as written: D22 transport-only ("Tool calls and results
map 1:1. Anything unrecognised becomes `harness_meta` and is never
dropped"), the `toolCall.name` honesty law (a harness that omits it
always parks, fail-closed), and the node's `STELLARC_*` credentials
never reaching the harness or its MCP descendants. This section takes
the tool surface one level down: from how tool calls travel to what a
tool's result *is*.

### The seam at pin time (effect/v4 `4a76c462`, re-verified at execution)

The agent plane greps clean: `outputSchema|inputSchema|tools/call`
returns **0 hits** across `packages/agents/src`, `apps/stellarc-node/src`
and `apps/stellarc-api/src`. The tool surface itself, however, already
exists — the scout's "zero seam / tool count is zero" premise is retired
at filing, and the pin is more urgent for it:

- `apps/toolgw` is gateway-internal (README.md: "Tool gateway sources:
  operation grants, approvals, integration catalog — gateway-internal,
  built via `apps/stellarc-gateway`"); it is a source directory of the
  gateway, not a deployable of its own.
- `IntegrationOperationBase` declares typed I/O — `readonly inputSchema:
  z.ZodType; readonly outputSchema: z.ZodType`
  (`apps/toolgw/src/integration-types.ts`, lines 33-34).
- Outputs are runtime-parsed against the declaration:
  `operation.definition.outputSchema.safeParse(transformed)`
  (`apps/toolgw/src/integrations.ts`, line 1086).
- `MirroredMcpOperation` mirrors upstream MCP tools by `upstreamTool`
  and digest (`apps/toolgw/src/integration-types.ts`, lines 56-60).
- The gateway already proxies MCP tools/call replies carrying
  `structuredContent` (`apps/stellarc-gateway/src/http-check.ts`).
- The live integration registry (gmail, resend, cloudflare, vantage)
  already implements the declaration and runtime-parse halves of laws 1
  and 2; the wire-level and drift-class halves are unpinned.

The conformance suite does not "start correct while the tool count is
zero" — it starts against that live registry, at exactly the stage
Paseo says the drift class is born: schemas declared, outputs parsed,
no law and no suite proving the wire. The registry is small enough to
verify exhaustively now, **before any ToolGW/ModelGW split** — the
boundary #554 names verbatim (merged 2026-12-20T18:59:57Z at effect/v4
`4a76c462`: "before any ToolGW/ModelGW split") while scoping the auth
lane's per-run grant work; ADR 0015's gateway topology already places
the Tool gateway as a subsystem of Stellarc Gateway, and the split —
`apps/toolgw`/`apps/llmgw` extracted into their own deployables — has
not happened. This amendment names the toolgw registry as its first
regulated surface.

### The laws

1. **Every Stellarc-exposed agent tool declares a typed output schema.**
   A tool without one is `Promise<unknown>` to every typed caller; the
   declaration is part of the tool's definition, not a doc-page
   artifact. The toolgw registry's `IntegrationOperationBase.outputSchema`
   is the first instance of the pattern, not an exemption. Paseo
   precedent: #14141 (outputSchema + error-semantics bridge, +576/−147,
   merged 2026-12-20T03:53:23Z); #14180 (typed `outputSchema` for all
   23 `browser_*` tools, +829/−531, merged 2026-12-20T11:47:49Z) —
   "All 23 `browser_*` tools previously omitted `outputSchema`, so Pi
   codemode rendered every call as `Promise<unknown>`".

2. **A conformance suite validates every declared schema against the
   tool's real outputs, at the wire's own schema levels** — runtime
   type (Zod/Effect), wire JSON (draft-2020-12,
   `additionalProperties: false`), and MCP `structuredContent`. Drift
   is a tested bug class, not a review hope: Paseo found three drifts
   on `main` with zero failing user symptoms — only typed callers
   could see them. Paseo precedent: #14163 (+905/−13, merged
   2026-12-20T10:28:29Z) adds "the Zod + AJV + MCP v1/v2 conformance
   suite for the 48 non-browser built-in tools"; #14180 extends it to
   all 71 built-in tools; #14195 (+689/−94, merged
   2026-12-20T13:44:35Z) makes it live.

3. **The three drift classes are named in the suite.** (a) Envelope
   fields injected at runtime but absent from the schema — Paseo's
   fleet tools "inject `serverId` into `structuredContent` inside the
   `hostTools` wrapper, but omitted `serverId` from `outputSchema`,
   failing draft-2020-12 AJV `additionalProperties: false` validation".
   (b) Fields hidden behind `.passthrough()` — "`list_providers`
   returns `status` and optional `error` from `toProviderSummary`, but
   `ProviderSummarySchema` omitted both fields, hiding them from typed
   callers behind `.passthrough()`". (c) Own-property `undefined`→`null`
   divergence from `JSON.stringify` semantics — "`ensureValidJson`
   turned own-property `undefined` values on objects into `null`
   (unlike `JSON.stringify`, which omits them)". All three under
   "**Three real runtime-vs-schema drifts existed on `main`**"
   (#14163).

4. **Tool descriptions are tested against the real parameter mapping —
   by destination, not field name.** A description that names a field
   the target endpoint receives elsewhere is a bug with a test: before
   the fix, an agent following Paseo's `list_profiles` description
   "sends top-level `model` / `modeId`, the call is rejected, and it
   retries until it guesses the right shape". Skill docs and
   descriptions share one mapping source. Paseo precedent: #14218
   (+21/−12, merged 2026-12-20T18:42:43Z) — "The description and the
   skill's mapping cannot drift apart again (the existing test now
   checks the destinations, not only the field names)."

5. **Payload-class outputs get a typed projection, never a wire-format
   dump.** Image-class results are typed image objects for in-process
   callers and stay base64-free on the wire, in text blocks, and in
   storage. Paseo precedent: #14192 (+315/−7, merged
   2026-12-20T12:38:55Z) — `browser_screenshot` projects as
   `shot.image` for in-process typed callers while "MCP callers, LLM
   text blocks, and persisted Paseo timelines remain free of raw
   base64".

6. **The suite runs live.** Unit conformance covers each tool in
   isolation; one repeatable E2E drives a real harness, a real
   gateway and a real MCP client through the whole stack. Paseo
   precedent: #14195 — real daemon, real `pi` process, real
   Streamable HTTP MCP clients.

### Pre-registered regression plays (the NEVR-1067/NEVR-1169 convention: no tests land with this doc; each play is red-when-broken at implementation time)

*Regression play (pre-registered):* `drift-envelope: a runtime-injected
envelope field absent from the declared schema fails the suite` — for
every toolgw registry operation, call it through the gateway's real MCP
tools/call path and assert the reply's `structuredContent` validates
against the operation's declared `outputSchema` compiled to
draft-2020-12 JSON Schema with `additionalProperties: false`; then
inject an envelope field at a layer the registry's own definition
cannot see (the way Paseo's fleet tools injected `serverId` inside the
`hostTools` wrapper) and assert the suite goes red. Red when a
runtime-injected envelope field validates clean — the Paseo #14163
fleet-`serverId` pre-fix shape.

*Regression play (pre-registered):* `drift-passthrough: a returned
field the schema omits is a failure, not a tolerance` — for every
registry operation, capture the transformed response upstream of the
`outputSchema.safeParse` at `apps/toolgw/src/integrations.ts` line 1086,
diff its own enumerable keys against the declared schema's known keys,
and assert zero runtime-only fields (the `list_providers`
`status`/`error` shape); then delete one optional field's declaration
and assert the check fails rather than silently tolerating the extra
key. Red when a `.passthrough()`-tolerated field survives the suite —
the Paseo #14163 `list_providers` pre-fix shape.

*Regression play (pre-registered):* `drift-undefined: an own-property
undefined value never lands on the wire as null` —
for every registry operation whose output crosses a JSON-serialising
transform, feed a response carrying an own-property `undefined` value
and assert the wire JSON omits the key (`JSON.stringify` semantics)
while the declared optional schema still accepts the result; then run
a Paseo-shaped normaliser (own-property `undefined`→`null`) through
the same path and assert the suite goes red. Red when own-property
`undefined` lands on the wire as `null` — the Paseo #14163
`ensureValidJson` pre-fix shape.

### Provenance

Paseo [pi-browser 0..4] — #14141 (+576/−147, merged
2026-12-20T03:53:23Z), #14163 (+905/−13, 2026-12-20T10:28:29Z), #14180
(+829/−531, 2026-12-20T11:47:49Z), #14192 (+315/−7,
2026-12-20T12:38:55Z), #14195 (+689/−94, 2026-12-20T13:44:35Z), all
merged 2026-12-20, bodies read by the scout, numbers and titles
re-pulled exact at triage; #14218 (+21/−12, merged
2026-12-20T18:42:43Z) closes the description half. Conformance-suite
scope at Paseo: 71 built-in tools — 48 non-browser (#14163) + 23
`browser_*` (#14180). Sources: scout report
`2026-12-20-competitors.md` on `dev` (`051dfeb6`, PR #555);
triage NEVR-1246; boundary quote from #554 (merged
2026-12-20T18:59:57Z, effect/v4 `4a76c462`): "before any
ToolGW/ModelGW split".
