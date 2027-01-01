# Run admission contracts (agent runs)

> **Status:** Pinned 2026-12-27 (NEVR-1346, from the 2026-12-27 competitors scout report — NEVR-1342, PR #654, squash-merged to `dev` as `0e7dbb6d` at 2026-12-27T19:46:38Z after claim-level re-verification; the report's ADOPT Proposal 3, adopted as filed at the NEVR-1343 triage with the triage's four precisions carried into this doc — one of them renames the law: the scout filed Q1–Q4, and they land here as **RA1–RA4**). Precedents re-pulled exact by number: **Paseo #15221** — `feat(workflows): [step-limits 1/2] add step concurrency and pace limits`, merged 2026-12-27T14:16:09Z, released as `@getpaseo/workflows` 0.4.0 — title, merge timestamp, release, and every quote below re-verified at pickup against the live PR body and the npm registry; **Multica #13983** — `perf(server): run queued task expiry as a global scheduler job (MUL-12400)`, merged 2026-12-27T15:26:41Z, body re-verified verbatim at the triage. The seam cites below are line-exact at the pickup head — `main` `369df69f`, re-verified there this run (the report itself is dev-only, cited by key and SHA: its `docs/scout/` path does not resolve on `main`).
>
> **What this is.** The pinned contracts for admitting agent runs onto scarce steps: a step that drives something scarce declares its own concurrency and pace; a run over the limit waits at the step, spending nothing; admission is decided in the same write that marks the attempt running. RA1–RA4 below are the law; the three pre-registered plays are their first guards. Filed as its own doc in a **new RA namespace**: nothing here renumbers or edits any law in another contracts doc.
>
> **Provenance.** Two vendors hit the same wall in one window and both published the exact semantics — Paseo as the engine-side law (§ The precedent), Multica as the replica-race half (§ The companion). The triage's four precisions, carried in: (1) **the namespace rename** — the scout filed the law as Q1–Q4; the §Q namespace is `agent-question-contracts.md`'s own (open #523 pins that in the doc's own header), so the law lands as RA1–RA4 (§ Family placement); (2) **the seam correction** — the report claimed no concurrency or pace limit surface outside llmgw's provider rate-limit headers, wrong in one spot: the node runner's claim loop caps its run slots outside any write that marks the attempt running (§ The seam); (3) **the vehicle** — a new doc, base `main`, behind no train: the doc's only ordering is its own RA1–RA4, and nothing resolves ahead of it; (4) **the M4 no-landed-tests narrowing** (the NEVR-1067/NEVR-1169 convention) — the three plays are pre-registered here, red-when-broken at implementation time, and no test code lands with this doc.
>
> **How to use.** Every law is phrased testably. The three admission plays are pre-registered per the house rule — named and specified here, to be demonstrated **red when the law is broken, green when it holds** (sabotage-and-revert) at implementation time, then kept in the suite as the laws' guards. Briefs for the implementation issues quote these laws as acceptance criteria and link this doc; they do not fork them.

Related: the agent-question contracts ([#523](https://github.com/NevrLabs/stellarc/pull/523) — the §Q namespace this doc's rename exists to protect), the admission-recheck contracts ([#507](https://github.com/NevrLabs/stellarc/pull/507) — the AR family; a different admission: decision re-ask, not slot admission), the run-end process-teardown contracts ([#573](https://github.com/NevrLabs/stellarc/pull/573) — the shape sibling, and a different family: teardown governs what a run leaves behind, admission governs which runs may start), and the inbox request-settlement lane ([#585](https://github.com/NevrLabs/stellarc/pull/585) — the waiting-on-you surface RA4's facts feed).

## The precedent (Paseo #15221)

`feat(workflows): [step-limits 1/2] add step concurrency and pace limits`, merged 2026-12-27T14:16:09Z, released as `@getpaseo/workflows` 0.4.0. The body was read in full at the scout and re-verified verbatim at the NEVR-1343 triage and again at pickup against the live PR; the load-bearing lines, verbatim:

> A run over a limit waits at the step, with no credential minted and nothing launched

> The store decides admission in the same write that marks the attempt running, because a check in the engine would let two callers take the last place

> A held run is `waiting` with reason `step_concurrency_limit` or `step_pace_limit`, mints no auth lease

The declaration shape, verbatim — per step, never global:

> concurrency: 1
> pace: 5 / 1h

And the window definition, verbatim: "`pace` is a rolling window: at most `max` starts in `(now - window, now]`."

## The companion (Multica #13983)

`perf(server): run queued task expiry as a global scheduler job (MUL-12400)`, merged 2026-12-27T15:26:41Z — the replica-race half of the same admission problem, in one line, verbatim:

> SKIP LOCKED prevents duplicate writes between replicas, not duplicate reads.

## The seam (what stellarc ships today)

Grep-verified at pickup on `main` `369df69f`; every line cite is main's:

- **The in-house precedent — llmgw's `admissionTransaction`.** `apps/llmgw/src/model-shares.ts`: the type at line 12, the comment at line 67 ("The admission lock serializes this select+update"), the call sites at lines 95 and 129. The store-side lock serializing the select+update is exactly the same-write admission RA2 generalizes to agent runs.
- **The ad-hoc counterexample — the node runner's slot cap.** `apps/stellarc-node/src/main.ts`: the claim-loop check `if (running.size >= config.concurrency)` at line 289, with `concurrency: raw.concurrency ?? 2` at line 88 and the raw config field at line 56 — a check in the node's claim loop, outside any write that marks the attempt running: precisely the ad-hoc global limit this law replaces when the run path grows its own limit. (The report's seam claim missed this one surface; the triage's precision 2 corrected it.)
- **`pace`** — the word has zero grep hits under `apps/` and `packages/` at pickup: no pace surface exists in the agent-run path today, and none anywhere else in the tree either.
- **The word collision, named so it never confuses a reader.** "Admission" already lives in the tree in two other senses, neither of them this law's subject: `packages/agents/src/store.ts` — the `RESUMABLE_FAILURE_CODES` doc comment and export (lines 682–710 at pickup) is resume-chain failure-code admission, its own rule ("a code is in when its failure mechanism cannot have corrupted the RECORDED transcript"); and the gateway's admission-recheck (the AR family, open #507 — `apps/stellarc-gateway/src/issuer-token-check.ts` carries the scenario id `a-run-admission-reasks-the-decision-before-the-run`) re-asks the permission decision before a run. This doc's subject is slot admission: concurrency and pace.

## The law

**RA1 — every scarce step declares its own concurrency and pace; no global default substitutes for the step's declaration.**

**RA2 — admission is decided in the same write that marks the attempt running.** A check-then-act outside that write is a violation — two callers take the last place. (In-house precedent: the admission lock in `apps/llmgw/src/model-shares.ts` serializes the select+update; the law generalizes it to agent runs. The node runner's loop-level slot cap in `apps/stellarc-node/src/main.ts` is the shape this law replaces when the run path grows its own limit.)

**RA3 — waiting is free:** a run over a limit waits at the step with no credential minted and nothing launched; spend never precedes admission.

**RA4 — the limit is a fact of the step's state:** queue depth and wait reason surface beside the step (Paseo's `step_concurrency_limit` / `step_pace_limit`), so the cockpit can show why a run waits — the waiting-on-you lane's engine-side half.

### Pre-registered regression plays

Per the M4 no-landed-tests narrowing (the NEVR-1067/NEVR-1169 convention), no tests land with this doc; the three admission plays are pre-registered here and are demonstrated **red when the law is broken, green when it holds** at implementation time, then stay in the suite as the laws' guards.

- `admission: three runs hit a concurrency: 1 step` — one runs, two wait with nothing launched and no credentials minted.
- `admission: two callers race the last place` — exactly one is admitted, decided in the same write that marks the attempt running.
- `admission: pace 5 / 1h` — the sixth start in the hour waits and nothing queue-jumps.

## Family placement (the RA namespace)

**RA is this doc's own.** `agent-question-contracts.md` (open #523) pins the invariant outright in its own header — "the §Q namespace — this doc's own; Q is unused by any open filing" — and Q1–Q11 live there; a second Q family would break exactly that, which is why the scout's Q1–Q4 land here as RA1–RA4. AR is taken (`admission-recheck-contracts.md`, AR1–AR4, open #507), and T is already double-used (thread-lane T1–T4, open #493; run-teardown T1–T6, open #573) — the rename joins none of that ambiguity. **RA verified free:** zero `RA[0-9]` hits across every merged doc and every open agent filing — re-grepped at the NEVR-1343 triage and re-verified at pickup on `main` `369df69f`, `dev` `0e7dbb6d`, and every origin `agent/*` branch (136 of them). The two-letter shape follows the IN/TI precedent.

## Why pin, why now

Two vendors hit the same wall in one window, and both published the exact semantics. Paseo shipped it as a library: a workflow can start many runs at once and nothing stops them all from reaching the same step together; when that step drives something scarce, the runs collide. A step now declares `concurrency` and `pace`; a run over a limit waits at the step with no credential minted and nothing launched; and the store decides admission in the same write that marks the attempt running, because a check in the engine would let two callers take the last place. Multica's scheduler rework is the replica-race half — "SKIP LOCKED prevents duplicate writes between replicas, not duplicate reads" — now one global scheduler job with bounded runs. Stellarc already holds the in-house precedent (llmgw's admission lock serializing the select+update for model shares) and already holds the ad-hoc counterexample (the node runner's loop-level slot cap, checked outside the marking write). The agent-run path grows its own limits as BYO-agent fleets scale; the law exists before the ad-hoc versions do — the F4/G-family pre-registration pattern.

## Maintenance

- A law changes only by editing this doc in a PR. Implementation issues quote laws; they never fork them.
- When an implementation PR lands a play, add the link beside its law (one line: play name → PR/test file).
- Pinned sources: Paseo #15221 — `feat(workflows): [step-limits 1/2] add step concurrency and pace limits`, merged 2026-12-27T14:16:09Z, released as `@getpaseo/workflows` 0.4.0 (the precedent; body read in full at the scout, re-verified verbatim at the NEVR-1343 triage, and re-pulled by number at pickup — title, merge timestamp, quotes, and the 0.4.0 release re-verified against the live PR and the npm registry); Multica #13983 — `perf(server): run queued task expiry as a global scheduler job (MUL-12400)`, merged 2026-12-27T15:26:41Z (the companion); the 2026-12-27 competitors scout report (NEVR-1342, PR #654, `dev` `0e7dbb6d` — dev-only, cited by key and SHA; its `docs/scout/` path does not resolve on `main`); the NEVR-1343 triage (source of the four precisions and the Q1–Q4 → RA1–RA4 rename); open [#523](https://github.com/NevrLabs/stellarc/pull/523) (the §Q namespace), open [#507](https://github.com/NevrLabs/stellarc/pull/507) (AR1–AR4), open [#493](https://github.com/NevrLabs/stellarc/pull/493) and open [#573](https://github.com/NevrLabs/stellarc/pull/573) (the two T families), open [#585](https://github.com/NevrLabs/stellarc/pull/585) (the waiting-on-you lane).
