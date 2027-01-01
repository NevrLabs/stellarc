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
  the node heartbeats every lease/3 until the plane has its report of the
  attempt's end, or the node gives up on that). An expired lease is reaped back to
  `queued` with `platform.lease_expired`. A plane that has just started ends none
  for two leases' time, because leases also run out while it is away. One would do
  for a running attempt, whose next heartbeat renews it. But nothing renews the wait
  for a cancelled one: its report itself must arrive, and a try that hung as the old
  plane went away is given up only after a lease, and the next one follows after up
  to 5 seconds. Because of that pause, two leases are enough only from a lease of
  about 5 seconds up; the server uses 60. So after a start, the work of a node that
  is really gone waits up to two leases longer. Each plane counts from its own start,
  so this holds with several on one database if every node can reach any of them. It
  does not cover a plane that stays up but cannot reach its database or be reached
  itself. A node that went dark cannot report on a re-claimed attempt (`409`):
  reports are keyed `(task, attempt, node)`.
- **Revoke:** `POST /orgs/:org/v1/nodes/:node/revoke` ends a node for good and
  releases what it holds with `platform.node_revoked`, like an expired lease.
  Every node request locks the node's row in the transaction of its change, so a
  request that passed the token check before the revoke is refused after it
  (`401`). Its agents move with `POST …/agents/:agent/move`; an attempt on
  another node never replays the revoked node's transcript.
- **Report:** the node sends an attempt's end again until the plane has it, for an
  hour at most, and holds the lease meanwhile. It stops at an answer that another
  try cannot change, such as the `409` for a report that did arrive.
- **Two-tier failure taxonomy:** `platform.*` (harness unavailable or exited,
  protocol error, lease expired, node error, node revoked) is retried. `agent_error.*`
  (refusal, max_tokens, max_turn_requests, prompt failed) is **never**
  retried, because retrying a refusal is how you burn money.
- **Cancel:** an operator cancel flips the row. The node learns of it on the
  next heartbeat and sends ACP `session/cancel`. A harness that has not stopped
  10 seconds later is ended, so it never keeps its slot.

### Messages

A task is a conversation (`agent_task_message`). `POST …/tasks/:task/messages`
writes to its agent again, whatever ended the last attempt.

- One attempt runs at a time. A message sent meanwhile waits until the running
  attempt ends by itself, and all that wait go out together. After a cancel or a
  denial nothing goes on by itself, because a person stopped the agent: they wait
  for the next message.
- Whether a cancelled attempt had its message is decided when the machine reports
  its end. If the agent's turn ended by itself, it had it. Otherwise, or if there
  is no report when the next attempt is claimed after the lease would have ended,
  a message that the transcript does not show goes along again, in a new session,
  because the old one may have it already. A denied agent had its message.
- So in rare cases a message goes out twice although its turn had finished: when
  the report of a cancelled attempt comes after the lease would have ended. Ending
  the agent takes up to 13.5 seconds and a read of the pushes that hangs at least
  one, whatever the lease. With the default lease that leaves about 45 seconds from
  the last renewal until the node must know of the cancel. This is a rough budget,
  not a guarantee: it counts on the plane answering heartbeat and report promptly.
  One failed heartbeat fits into it; two, or a node that stands still, may not.
- The caller may give a message an `id`. The same id with the same text again
  changes nothing and returns the task; with another text it gets a `409`.
- After a cancel or a denial the next attempt starts when the machine has said
  that the last one stopped, or when its lease would have ended. Both would work
  in the same folder.
- The next attempt loads the harness's own session (ACP `session/load`). If the
  harness cannot, or no longer has it, or the last attempt was cut off by a
  platform fault, it gets the transcript as a digest, as a retry does. A machine
  never gets what a revoked one wrote. A fault that a retry must not go on from
  (`protocol_error`) leaves out that attempt, not the conversation before it.
- Every message has its own `max_attempts`.
- Tokens are counted per prompt (checked with Hermes). Cost is a running total of
  the session in ACP: a harness that reports it and loads its session counts the
  earlier cost again. A budget then stops the agent too early, never too late.
- **Put away** (`settle`, `snooze`, `reopen`): saved choices, by the rules of T3
  Code. Any message brings a task back. A question or a new failure ends a snooze
  early; that is read from the task, not stored.

To upgrade, stop the nodes first. `SIGTERM` only starts a drain: they take no more
work, finish what they have and report it. It does not prove that the reports
arrived. So keep the old plane up, answer the open permission requests, let long
tasks end, and check that no task is `claimed`, `running` or `needs_permission` and
that every node has exited. Then stop the old plane, start the new one, and start the
new nodes. An old plane that shares the database hands out the first prompt again
and leaves the new message waiting. An old node reports a turn that ended after a
cancel as cut off, so its message can go out again. So can one that was cancelled
under the old plane and whose transcript never arrived, because that plane kept
nothing about it. The way back ends when migration 0016 has run, not with the first
new message, because the migration itself writes messages: going back means
restoring the database from before it. An older node still runs every message, but
always from the digest.

### Transcript

ACP `session/update` notifications fold into the ADR-0003 9-kind union.
Message and thought chunks coalesce into one item per run, because parts are
transport-only (D22). Tool calls and results map 1:1. Anything unrecognised
becomes `harness_meta` and is never dropped. Items are deduplicated on
`(task, attempt, seq)`, so re-delivery is idempotent. Raw wire stays on the
node (D21). The harness's native session id is stored as a pointer (paseo's
persistence-as-pointer).

**Pushes** (NEVR-199): at finish, stellarc-node reads the workdir's
remote-tracking reflogs (`update by push` entries behind the size that each reflog
had before the run, or all of them if the file is another one by then or was cut,
and in both cases none from before the run) and reports one
`{commitSha, ref, remote, pushedAt}` tuple per push in the `Finish` payload. The plane stores them as typed `push` transcript
items + `agent_task_push` rows and appends one `agents:task_pushed` event
per push (actor = agent principal, `onBehalfOf` = task creator) — the durable
attribution chain the GitHub linkage joins on. Commit authorship is spoofable
free text; the push event is the authenticated fact. What the node cannot read in
a repository, before the run or after it, is unknown, never empty: it logs that
and reports no pushes from there. Each of the two reads has a deadline of a third
of a lease, but not more than is left since the last renewal that the plane took,
less a twelfth, and always a second. The twelfth is a reserve for the report of a
cancelled attempt, not a promise that it arrives in time. The node does not start the
agent's program if the answers to the heartbeats that were on their way when
everything was ready say that the task was cancelled or lost, or if nothing renewed
the lease for its whole time. That only saves work. What decides is the plane's answer
to the start: it refuses one for a task that is not claimed by this attempt, and the
agent gets no message before it.
If the plane refuses a report with pushes (`400`), the node sends it without them.

## Interim choices (explicitly temporary)

| Choice | Why now | Replaced by |
|---|---|---|
| HTTP **long-poll** claim (`waitMs` ≤ 30s) | Works through Cloudflare and tunnels today, with no new infrastructure | iroh push (ADR 0004). The claim endpoint is the seam. |
| Static operator token (`STELLARC_OPERATOR_TOKEN`) | Identity (STL-15) is parked | `OperatorAuth` is a function seam. BetterAuth principals plug in without touching the store. |
| Mutable `agent_task` projection + event log | Matches the foundation's probe pattern | Projection rebuild from `agents:*` events once upcasters generalise |
| ~~One task = one prompt turn~~ | Smallest useful unit | **Replaced**: a task is a conversation, see Messages. |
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
3. Sessions for people who are signed in, not only for the operator's token.
4. Workdir and repo isolation: a git worktree per task off a bare-repo cache.
