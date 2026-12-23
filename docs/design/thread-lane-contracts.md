# Thread-lane concurrency contracts — the lane is the serialization key, never the ticket (NEVR-1098)

> **Status:** Pre-registered 2026-12-11 (NEVR-1098, from the 2026-12-11
> competitors scout report NEVR-1096 and its NEVR-1097 triage; scout PR #492,
> squash-merged to `dev` as `f5639741` at 2026-12-11T19:36:12Z; the scout's
> ADOPT Proposal 1, adopted as filed after claim-level re-verification at
> triage). Pattern: [scope-roots.md](./scope-roots.md) (NEVR-603, #250) is
> the landed in-tree reference for the sourced, pre-registered scout-doc
> pattern; machine-credential-contracts.md on open PR #476 (NEVR-1067),
> attribution-contracts.md on open PR #486 (NEVR-1082), and
> node-liveness-contracts.md on open PR #487 (NEVR-1083) are the pending
> siblings. Seams re-read on `effect/v4` at `5313b98e` (the filing HEAD —
> re-read at pickup, unchanged); every file:line below is that commit's.

> **What this is.** The concurrency-keying half of the thread-lane doctrine,
> pinned as law **before the surfaces that need them exist** — the F4/F5/F6
> pre-registration pattern in
> [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md):
> pin the contract first, so the day the surface lands it is born pinned.
> Stellarc has no comment-thread or conversation-lane surface today — no
> thread column, no lane key, no steering seam — which is exactly the moment
> this doc exists for. Sibling law docs keep their own ground:
> [scope-roots.md](./scope-roots.md) owns the per-route scope-root
> inventory; machine-credential-contracts.md (PR #476) owns what a machine
> credential is and when it dies; this doc owns **which key serializes an
> agent's turns on one ticket** the day lanes exist — claim order,
> session/resume identity, workdir identity, sibling awareness, and rollout.

> **Provenance.** Multica **#12537** (MUL-11008, merged 2026-12-11T13:06:48Z,
> +1,711/−179, title "feat(issues): enable per-thread concurrency for same
> agent on an issue", body-verified — re-pulled exact at triage) fixed
> over-serialization: pinning an agent's runs to `(issue_id, agent_id)`
> forced independent threads to run serially — the body's failure mode,
> verbatim: "opening multiple independent threads for the same agent on one
> issue forced them to run serially, **requiring users to mention different
> agents just to get concurrency**". The fix made the thread lane the
> serialization key (`ClaimAgentTask` re-keyed `(issue_id, agent_id)` →
> `(issue_id, agent_id, comment_thread_id)` via `IS NOT DISTINCT FROM`),
> scoped session and workdir identity to the thread, and gave a claimed run
> bounded awareness of its concurrent siblings — rendered in the per-turn
> context after the cached prompt prefix, so the cache never churns.
> Stellarc sits at the other extreme (no serialization key at all); this doc
> pre-registers the key Multica landed, before our surface exists.

> **How to use.** Every law carries its precedent, the seam it pre-registers
> against, and a named regression play in the `thread-lane:` namespace. The
> plays are pre-registered only — red-when-broken at implementation time,
> **not implemented now**, and no test lands with this doc. At
> implementation time each play is demonstrated **red when the law is
> broken, green when it holds** (sabotage-and-revert) and stays in the suite
> as the law's guard. Briefs for the surfaces that grow these seams quote
> these laws as acceptance criteria and link this doc; they do not fork them.

> **Namespace.** T1–T4 are **this doc's** law ids — the per-doc
> law-namespace pattern (M in machine-credential-contracts.md, P in
> permission-evaluation-contracts.md; B/E/F/G in
> [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md)).
> T is for thread-lane; the ids are unrelated to any other doc's letters.

## The pre-registration moment

Stellarc's claim loop has **no serialization key at all** — and none of it
is wrong today. `claimOnce` claims strictly FIFO: the claim SELECT takes
`WHERE t.status='queued' AND a.node_id=… ORDER BY t.created_at LIMIT 1 FOR
UPDATE OF t SKIP LOCKED` (`packages/agents/src/store.ts:1300-1310` — the
SELECT itself at `:1308-1310`), and the only bound on how many claimed tasks
run at once is the node's in-flight set (`running.size >=
config.concurrency`, `apps/stellarc-node/src/main.ts:202-208`;
`concurrency` defaults to 2, `main.ts:77`). The comment table is flat — id,
org_id, ticket_id, body, import_source, created_by, created_at, updated_at,
zero thread columns (`packages/db/migrations/0008_stellarc_domain.sql:171-183`,
grep-verified). The workdir is per-task
(`apps/stellarc-node/src/main.ts:124`, `join(config.workRoot, task.org,
task.agent.name, task.id)`), and the resume chain is per-task — a retry
carries `resumed_from_attempt` and replays its own task's transcript rows
(`packages/agents/src/store.ts:1340-1349`, items at `:1362-1363`).

With no thread surface, FIFO-per-node is honest: there is nothing to
serialize around. The risk is the day a comment-thread or steering surface
lands — whoever builds it picks a serialization key under delivery
pressure, and the choice (lane vs. pair vs. ticket) becomes load-bearing
before anyone pinned it. Pin it first: the same moment machine-credential,
attribution, and node-liveness were pinned (#476, #486, #487 — all open,
all zero reviews, all still cheap to keep honest).

## T. The four laws

### T1 — The lane is the serialization key, never the ticket

**Precedent.** Multica #12537: the `(issue_id, agent_id)` pair serialized an
agent's every run on an issue, so independent threads ran serially and users
had to "mention different agents just to get concurrency." The fix re-keyed
`ClaimAgentTask` to `(issue_id, agent_id, comment_thread_id)` via `IS NOT
DISTINCT FROM` — the thread lane became the serialization key.

**Law.** When a comment-thread or conversation-lane surface exists, same-lane
turns are serial (a lane's next turn waits for the lane's running turn);
independent lanes run concurrently within the node/agent concurrency caps;
the assignment lane (NULL) is its own lane. The pair `(ticket, agent)` is
**never** the serialization key — over-serialization is the documented
failure mode.

**Seam.** The claim path — today `claimOnce`
(`packages/agents/src/store.ts:1300-1310`), FIFO by `created_at` with no
lane, no serialization key, and no thread column, bounded only by the node's
in-flight set (`main.ts:202-208`). The law binds whatever claim query the
lane surface grows: the lane enters the claim's skip/wait predicate, the
pair never does. T1 carries three registered plays because its three
sentences are separately testable claims — same-lane serial, cross-lane
concurrent, the assignment lane is a lane. The house rule's intent (every
testable claim has a named guard) is preserved.

*Regression play:* `thread-lane: same-lane turns are serial` — two queued
turns in one lane with node concurrency ≥ 2: the second starts only after
the first finishes. Red when the second turn starts while the first is
running.

*Regression play:* `thread-lane: independent lanes run concurrently` — two
queued turns in different lanes: both run. Red when lanes serialize each
other — the pair-shaped claim, the #12537 failure mode.

*Regression play:* `thread-lane: the assignment lane is a lane` — a NULL-lane
turn and a thread-lane turn for the same agent on one ticket run
concurrently. Red when the assignment lane serializes against thread lanes
(or vice versa) — the assignment lane is not the ticket's global lock.

### T2 — Lane isolation extends to session identity and workdir reuse

**Precedent.** Multica #12537 scoped `GetLastTaskSession` (including
`resume_overflow_at`) and `GetLatestTaskRolloutMissing` by thread, "so
parallel threads maintain independent conversation sessions and never
collide on resume or workdir reuse," preserving existing issue-only
keys/branches for `NULL` assignment runs.

**Law.** Whatever a future session-resume or workdir-reuse seam keys on —
today both are per-task — the lane is part of the key the moment lanes
exist. Parallel lanes never collide on resume or workdir reuse: one lane's
session continuation, transcript replay, and checkout never reads, writes,
or waits on another lane's.

**Seam.** The resume chain and the workdir. Today the workdir is per-task
(`apps/stellarc-node/src/main.ts:124`), and the resume chain is per-task —
`resumed_from_attempt` plus its own task's transcript rows
(`packages/agents/src/store.ts:1340-1349`, items at `:1362-1363`). The law
pre-registers against the seam those become when turns multiply per ticket:
session lookup and workdir identity gain the lane in their key, and the
per-task baseline (a ticket with one lane, or no lanes at all) keeps today's
behavior exactly — Multica's "preserving existing issue-only keys/branches
for `NULL` assignment runs" is the shape.

*Regression play (registered from the law's own text — the issue's play
list names T1's three sentences and T3's one; each law carries a play):*
`thread-lane: parallel lanes never collide on resume or workdir reuse` —
run two lanes on one ticket to a resumable fault in each; resume both and
assert each lane's continued session and workdir state is its own (its
transcript prefix, its checkout), with zero cross-lane reads or writes. Red
when a lane's resume picks up its sibling's session or workdir.

### T3 — Concurrent siblings are named in the per-turn context, after the cached prefix

**Precedent.** Multica #12537's `ListActiveIssueSiblingTasks` (bounded
`LIMIT 20`) renders as a "## Concurrent Runs On This Issue" section in
`perTurnContextBlocks` — placed "so it stays after the cached prompt
prefix": the claimed run knows concurrent work exists, and the prefix bytes
never change because of it.

**Law.** A claimed run in a multi-lane world receives a bounded (≤ 20) list
of active sibling runs on the same ticket, rendered in the per-turn context
block — **never in the cache-stable brief**. The agent knows concurrent work
exists without the prefix changing: sibling presence is per-turn state, not
brief state.

**Seam.** The context composition. Today the node composes the wire prompt
per attempt — instructions, resume digest, prompt, joined and sent
(`apps/stellarc-node/src/runner.ts:665-680`, `session_prompt` at
`:685-688`) — while the stored user message records only instructions plus
the original prompt ("the transcript records only what a fresh attempt
would re-receive", `runner.ts:676-679`), and the NEVR-624 receipt records
exactly what was delivered (`contextReceipt`, `runner.ts:352-396`, riding
the start report at `:632`). The law binds the seam a cached-prefix surface
introduces: the sibling list is composed into the per-turn tail — and gains
a receipt row — never into the brief. The brief/prefix bytes are identical
with and without siblings. The bound (≤ 20) is Multica's `LIMIT 20`.

*Regression play:* `thread-lane: siblings are named, the prefix is not
changed` — a claimed turn in a multi-lane ticket receives the sibling list
in the per-turn context; the brief/prefix bytes are identical with and
without siblings. Red when sibling presence edits the brief, or when a
multi-lane claimed turn receives no sibling awareness at all.

### T4 — Lane rollout is capability-gated and migration-free by design

**Precedent.** Multica #12537 shipped capability-gated
(`thread-concurrency-v1`) with legacy fallback in both directions — and "no
database migration required": the lane key rides existing columns.

**Law.** The lane key rides existing columns when it lands — no schema
change is part of the lane feature. Mixed node versions keep the legacy
behavior in both directions: a node that does not know the capability claims
exactly as today, and a lane-aware node with the capability off behaves
byte-identically to the FIFO baseline.

**Seam.** The rollout surface — the node/plane capability exchange and the
claim query's keying — not the schema. The flat comment table
(`packages/db/migrations/0008_stellarc_domain.sql:171-183`) is the pin's
baseline, not a defect: the day lanes land, their key rides columns the
claim path already reads (a nullable thread/lane reference compared the way
Multica compares its re-keyed triple — `IS NOT DISTINCT FROM`, NULL its own
lane), never a new table.

*Regression play (registered from the law's own text — see T2's note):*
`thread-lane: the gate is off until the capability is on` — with the
capability absent or off, claim order, session identity, workdir identity,
and the composed brief are byte-identical to the no-lane baseline (the FIFO
claim of `store.ts:1300-1310`); a mixed-version node pair keeps today's
behavior on both ends. Red when the lane code changes anything observable
without the capability on, or when rollout demands a migration.

## Corrections carried from triage (NEVR-1097)

So no later doc repeats them:

1. The report's prose rounds the `claimOnce` cite to `store.ts:1303-1310`;
   the statement is `:1301-1310` — at the pin HEAD, `claimOnce` opens at
   `:1300` (body from `:1301`) and the FIFO claim SELECT is `:1308-1310`.
2. The report's shorthand `runner.ts` / `store.ts` / `main.ts` cites
   resolve to `apps/stellarc-node/src/runner.ts` /
   `packages/agents/src/store.ts` / `apps/stellarc-node/src/main.ts`.

## Baseline, not defect

The current FIFO claim (`store.ts:1300-1310`) and per-task workdir
(`main.ts:124`) are this pin's **baseline**, not its target. Nothing here
asks anyone to change them before a lane surface exists; the laws bind the
keying discipline that surface grows, not today's code. That is the
pre-registration's point.

## What this doc does and does not pin

- It pins the four laws and pre-registers their plays. It implements
  nothing: no app code, no protocol or schema change, no new dependency, no
  CI change, no test — the plays go red-when-broken at implementation time.
- It does not amend any ADR, the roadmap, or any sibling law doc.
- A surface not named here — a steering seam, a conversation view, a
  different lane vocabulary — still meets these laws: the laws bind the
  keying discipline, not an enumerated list of routes.
