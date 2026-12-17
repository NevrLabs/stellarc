# Node-liveness contracts — the task lease is the only dispatch signal (NEVR-1083)

> **Status:** Pinned 2026-12-10 (NEVR-1083, from NEVR-1081 triage of the 2026-12-10 competitors scout report NEVR-1080, PR #485 — squash-merged to `dev` as `565ca532` at 2026-12-10T21:37:09Z after claim-level re-verification at triage). The scout's ADOPT Proposal 3, adopted as filed. Two triage corrections carried in, recorded so they are not re-litigated: (1) the landed sourced-pattern reference for this doc is [scope-roots.md](./scope-roots.md) (NEVR-603) — the report's pattern name followed the machine-credential-contracts.md/#476 convention; (2) the report's "a column no code reads" is correct in substance, imprecise at the letter — `last_seen_at`'s one read is the `NodeRow` serializer (`store.ts:174`); it is carried on the row shape and consumed by no code, display-only in effect. Seams re-read at pickup at effect/v4 `a0449ec` (the filing SHA; line numbers below are current there).
>
> **What this is.** The pinned liveness acceptance criteria for the agents store's node surface — the task lease, the heartbeat, and the `agent_node.last_seen_at` clock — pinned **before a node-status surface exists** (the pin-before-surface pattern of the design-contract family; grep-verified at pin time: zero `online`/`alive` concepts in `packages/agents/src`, and `last_seen_at` consumed by no code). The store's current single-signal design is the pin's **baseline, cited not changed**: this doc rides no app code, no protocol/schema change, no new dep, no CI change.
>
> **Why now.** Multica #12459 fixed the two-clock failure after it shipped: a liveness sweeper and a claim gate read different signals, and a delayed batched flush made "a healthy daemon's claims come back empty." Stellarc has that fix's good half by construction — the task lease is the only dispatch signal — and sits one PR away from its bad half's surface: every beat already pays a hot-row `last_seen_at` write no logic reads, and the first consumer of that column becomes Multica's second clock. Pin the law before the surface lands, or the surface inherits the failure instead of the law.
>
> **How to use.** Every law is phrased testably and carries exactly one **named regression play** (house rule: one play per law). All three plays are **pre-registered** — the surfaces they guard do not exist yet: named and specified here, to be demonstrated **red when the law is broken, green when it holds** — sabotage-and-revert — at implementation time, then kept in the suite as the law's guard. Briefs for store/node-status issues **quote these laws as acceptance criteria and link this doc**; they do not fork them.

Related: [scope-roots.md](./scope-roots.md) (NEVR-603 — the landed sourced-pattern reference this doc follows), [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md) (NEVR-463 — the law/play house format; its D2/F4–F6 are this doc's pin-before-surface kin), [ADR 0011](../adrs/0011-byo-agent-runtime.md) (the BYO-agent runtime whose node surface these laws govern).

## The baseline this pin protects (verified at `a0449ec`)

- **The lease decides.** `reapExpired` (`packages/agents/src/store.ts:1250`) requeues or fails exactly the rows with `lease_until < now()` (`:1256`) — statuses `claimed`/`running`/`needs_permission`, `failure_code='platform.lease_expired'`, "Node stopped heartbeating" — and `claimOnce` (`:1300`) claims by the task row (`t.status='queued' AND a.node_id=…`, `:1307`) with **no liveness gate** on any node clock. The lease window is `DEFAULT_LEASE_MS = 60_000` (`:41`); the node beats at `max(1000, leaseMs/3)` = 20 s (`apps/stellarc-node/src/main.ts:140`).
- **The clock is write-only today.** `agent_node.last_seen_at` is written on `hello` (`store.ts:923`), on every claim (`:1303`), and on every beat (`:1528`); its only read is the `NodeRow` serializer `lastSeenAt: iso(r.last_seen_at)` (`:174`) — carried on the row shape, consumed by no code.
- **Heartbeat is its own transaction.** The beat arrives as its own node action (`POST /tasks/:id/heartbeat`, `packages/agents/src/http.ts:148`) into `store.heartbeat` (`:1524`): lock the owned task row (`owned`, `:1477`), write `last_seen_at`, deliver parked verdicts (operator cancel, permission grant-or-deny), extend `lease_until` (`:1549`). The claim path (`POST /claim`, `http.ts:126` → `store.claim`'s long-poll: `reapExpired()` once, then a `claimOnce` loop at 250 ms, `store.ts:1464`) never awaits it — but both transactions write the one `agent_node` row (`:1303`, `:1528`), the coupling L3 pre-registers against.

That is the good half by construction: one signal — the lease, whose extension is the beat's payload — decides dispatch.

## L1 — One signal decides dispatch: the task lease and the task row's status

**Precedent.** Multica #12459 / MUL-10946, "gate task release on runtime status, not `last_seen_at` age" (merged 2026-12-10T08:01:02Z, +309/−313, body-verified, re-pulled exact at triage). The pre-fix shape: a liveness sweeper read one signal (Redis says alive) while the claim gate read another (`last_seen_at` age); when a flush was delayed or retried, "the sweeper keeps the runtime online (Redis says alive) while the claim gate refuses it work, so a healthy daemon's claims come back empty." The fix's law: one signal decides online; a derived clock is read only for rows that are not online. Paseo #12842, "fix(server): collect settled error-state runtimes during idle cleanup" (merged 2026-12-10T08:42:45Z, +106/−9, body-verified), is the same class from the sweep side — the sweeper's bookkeeping catching up with the authoritative state, never gating it.

**The law.** Whether work is claimable, releasable, or held is read from the task row — its `status` and its `lease_until` — never from a node's derived clock. A node clock (`last_seen_at`) is display-only. When a node-status surface lands, "online" derives from the same lease/heartbeat stream dispatch already reads — never a second gate: no claim refusal, requeue, release, or hold decision may consult a node's `last_seen_at` age, a staleness threshold, or any signal derived from it.

**Seam pre-registered against.** `reapExpired`'s requeue predicate (`store.ts:1256`) and `claimOnce`'s claim predicate (`:1307`) are the complete dispatch-decision surface today. The pin holds both as they are: the requeue reads the lease, the claim reads the row, and neither grows a node-clock conjunct.

*Regression play (pre-registered):* `liveness: the lease decides` — a node whose `last_seen_at` is artificially stale (aged far past any plausible staleness threshold) but whose tasks' leases are live: assert no requeue fires and no claim is refused — the tasks keep running, the node keeps claiming. Red when any dispatch decision consults the node clock — the #12459 pre-fix shape, a healthy daemon's claims coming back empty.

## L2 — A steady heartbeat's write footprint is bounded

**Precedent.** Multica #12459's write-amplification half: the beat already pays the write it must pay — the lease extension on the task row it owns; a second write per beat, refreshing a derived clock on the node's hot row for a column no logic reads, is pure amplification, on the one row every claim and every beat of that node also writes.

**The law.** The beat extends the lease it must extend; a last-known-alive clock refreshes on a slower cadence or on state change, never per beat on a hot row. At today's cadence (20 s beats against a 60 s lease, `main.ts:140`) the per-beat write is three `agent_node` writes per lease window per running task, plus one per claim (`:1303`) — on the one row shared with every concurrent claim and beat of the node. The pin's bound: a steady beat storm's `last_seen_at` writes stay a constant per lease-window — bounded by cadence, by state-change, or by dropping the write from the beat entirely — never a function of beats × tasks.

**Seam pre-registered against.** `heartbeat`'s `UPDATE agent_node SET last_seen_at=now()` (`store.ts:1528`) and `claimOnce`'s (`:1303`), both inside the per-beat / per-claim transactions, on the shared `agent_node` hot row.

*Regression play (pre-registered):* `liveness: bounded heartbeat writes` — a synthetic beat storm (N tasks, beats at the real cadence) against the store; assert `agent_node.last_seen_at` writes are bounded per lease-window, not per beat — count the `agent_node` UPDATEs (row-version bumps) across one lease window and assert the count does not scale with beats × tasks. Red when the count scales with beats — today's per-beat shape at `:1528`.

## L3 — Heartbeat processing never sits on the claim path

**Precedent.** Multica #12458 / MUL-10950 (merged 2026-12-10T07:01:13Z, +1,153/−74, body-verified). The pre-fix shape: heartbeats processed inline on the read pump that also dispatched claims, so claim RPCs "wait behind the heartbeat before they are even dispatched." The fix moved heartbeat processing off the dispatch path — "one Redis round trip per heartbeat, processed off the WS read pump."

**The law.** A slow heartbeat store delays no claim and no dispatch frame. Heartbeat processing — the beat's transaction, its verdict delivery, its lease extension — runs off the claim path; the claim long-poll's latency budget is its own.

**Seam pre-registered against.** This holds architecturally today — the beat is its own HTTP action (`http.ts:148`) into its own transaction, and `claim` (`store.ts:1464`) never awaits it — but the coupling is row-level, not architectural: `claimOnce` writes the `agent_node` row at its **first** statement (`:1303`), and `heartbeat` writes the same row mid-transaction (`:1528`); a heartbeat transaction that stalls after its node-row write holds the row lock a concurrent claim's first write waits on. The pin pre-registers against both faces: no future node-status or WS surface may process beats inline on the claim/dispatch path, and the beat's store work must not share a lock footprint with the claim's.

*Regression play (pre-registered):* `liveness: a blocked heartbeat delays no claim` — block the heartbeat store N seconds (a stalled transaction or a queued beat); assert a concurrent claim completes unaffected — the long-poll returns within its own budget, no dispatch frame waits on the beat. Red when the claim's completion time tracks the heartbeat block — the #12458 pre-fix shape, claims waiting behind the heartbeat before they are even dispatched.

## Provenance line

- **Multica #12459 / MUL-10946** — "gate task release on runtime status, not `last_seen_at` age", merged 2026-12-10T08:01:02Z, +309/−313, body-verified, re-pulled exact at triage. L1's precedent (two clocks disagreeing); L2's write-amplification half.
- **Multica #12458 / MUL-10950** — heartbeats to "one Redis round trip per heartbeat, processed off the WS read pump", merged 2026-12-10T07:01:13Z, +1,153/−74, body-verified. L3's precedent.
- **Paseo #12842** — "fix(server): collect settled error-state runtimes during idle cleanup", merged 2026-12-10T08:42:45Z, +106/−9, body-verified. Cited in L1 — the same failure class from the sweep side.
- **Scout report NEVR-1080** (PR #485, squash-merged to `dev` as `565ca532`) **and its triage NEVR-1081** — the adoption decision and the two corrections recorded in the status block.

## Maintenance

- A law changes only by editing this doc in a PR. Implementation issues quote laws; they never fork them.
- When an implementation PR lands a play, add the link beside its law (one line: play name → PR/test file).
- The store seams cited here were verified at effect/v4 `a0449ec`; line-number drift from later store edits is a doc-refresh PR, not a law change.
