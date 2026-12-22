# Run-end process-teardown contracts (stellarc-node)

> **Status:** Pinned 2026-12-22 (NEVR-1275, from the 2026-12-22 competitors scout report — NEVR-1272, PR #571, squash-merged to `dev` as `98798223` at 2026-12-22T19:57:14Z after claim-level re-verification; the report's ADOPT Proposal 2, adopted as filed at the NEVR-1273 triage, with the triage's four precisions carried into this doc). Precedent re-pulled exact by number: **Multica #13109 / MUL-11505**, merged 2026-12-22T07:39:53Z, +2,420/−165 across 82 files, 15,460-char body read in full at triage — title `fix(agent): stop every process a run started when it ends`. The seam was re-verified at both heads at filing (`dev` `7ad38c57` and effect/v4 `adfcfd96`) and re-read at pickup: effect/v4 still stands at `adfcfd96`, and every line cite below is line-exact there.
>
> **What this is.** The pinned contracts for what a run leaves behind: when a stellarc-node run ends — normally, cancelled, or timed out — every process it started stops with it, except processes the platform itself supervises. T1–T6 below are the law; the two pre-registered plays are their first guards. Filed as its own doc in a **new T namespace**: nothing here renumbers or edits any law in another contracts doc.
>
> **Provenance.** Multica hit this as a production bug class and closed it end-to-end in one PR; the defect statement, the escape classes, and their converged fix are pinned verbatim below (§ The precedent). The runner-honesty family lineage is in § Family placement. The triage's four precisions, carried in: (1) the precedent is verified and the escape classes are named; (2) the seam was re-verified at both heads, and the line cites are effect/v4's — `dev`'s `runner.ts` has drifted; (3) this doc is the family's sixth precedent, its own file, a new T namespace with no renumbering surface; (4) the M4 no-landed-tests narrowing applies — the two teardown plays are pre-registered here, red-when-broken at implementation time, and no tests land with this doc.
>
> **How to use.** Every law is phrased testably. The doc's two teardown plays are pre-registered per the house rule — named and specified here, to be demonstrated red when the law is broken and green when it holds (sabotage-and-revert) at implementation time, then kept in the suite as the laws' guards. Per the M4 no-landing narrowing (the NEVR-1067/NEVR-1169 convention), **no test code lands with this doc**. Briefs for the implementation issues quote these laws as acceptance criteria and link this doc; they do not fork them.

Related: the open node-liveness lane ([#487](https://github.com/NevrLabs/stellarc/pull/487) — NEVR-1083, node-liveness-contracts.md; adjacent but a different family, see § Family placement), [the 2026-10-31 competitors scout report](../scout/2026-10-31-competitors.md) (the runner-honesty family's first sighting).

## The precedent (Multica #13109 / MUL-11505)

The defect statement, verbatim:

> a run that ends normally leaves running whatever its agent CLI started in the background. A headless browser or dev server outlives the run under init, sometimes for hours.

Three escape classes, named by the same body:

1. os/exec's `Cancel` "fires only when the context ends first" — Claude Code and Qwen Code are the named affected.
2. "Claude Code's Bash tool starts every command in a process group of its own, so even a group kill at run end misses it."
3. "a helper that calls `setsid` leaves the group the same way."

Windows is unaffected ("each run starts in a Job Object that already ends all of its processes"); the laws below bind the Unix-shaped node.

What Multica shipped to close it — the field's converged answer, and the cheapest part to inherit:

- **Scope inheritance** — a random per-launch scope value in the runtime's environment, "the approach of Jenkins' `JENKINS_NODE_COOKIE` and the GitHub Actions runner's `RUNNER_TRACKING_ID`", with "a nested run appends its value instead of replacing the outer one" → **T1**.
- **One exit path that stops before reaping** — `waitid(WNOWAIT)` / kqueue `NOTE_EXIT`, "so the runtime's PID and group ID cannot be reused while the daemon stops what is left" → **T2**.
- **Signal by identity** — "a pidfd on Linux, an audit token with the PID version on macOS — never by a bare PID" → **T4**.
- **Bounded escalating teardown** — SIGTERM, 2 s grace, SIGKILL, a rescan "until nothing is left, within a 10s budget"; "a cancelled or timed-out run skips the grace"; non-convergence "is logged and keeps the crash-cleanup record, so the next daemon start stops it again" → **T3**.
- "The run's result never changes because of it." → **T6**.

## The seam (what stellarc ships today)

Grep `RUN_SCOPE|killpg|setsid|waitid|pidfd|orphan|process.?group` over `apps/stellarc-node/src` and `packages/agents/src`: **zero hits** at `dev` `7ad38c57` and at effect/v4 `adfcfd96` (re-verified at pickup on `adfcfd96`, the current head).

The current shape is exactly the pre-fix class, at effect/v4 `adfcfd96` — the pin target; `dev`'s `runner.ts` has drifted, so the line cites are effect/v4's:

- the harness is spawned as a direct child — `child = spawn(harness.command, [...harness.args], { … })` at `apps/stellarc-node/src/runner.ts` line 423;
- teardown is a bare `child.kill("SIGTERM")` plus a 3 s `SIGKILL` timeout, on **that one child only** — `apps/stellarc-node/src/runner.ts` lines 755–756;
- the node's own shutdown is `process.on("SIGTERM", …)` — `apps/stellarc-node/src/main.ts` line 246.

A harness whose Bash tool starts a process group of its own — the exact Claude Code case the precedent names — leaves survivors today; nothing in the node enumerates or reaps them.

## The law

**T1 — a run's process scope is inherited at birth.** The node puts a random per-launch scope value in the harness environment; a nested run appends its value, never replaces the outer one. A process counts as the run's when its process group provably still names it, when it carries the scope, or when the platform observed its start — the Jenkins `JENKINS_NODE_COOKIE` / GitHub Actions `RUNNER_TRACKING_ID` pattern.

**T2 — one exit path, stop before reap.** The runtime is waited without reaping (`waitid(WNOWAIT)` / kqueue `NOTE_EXIT`) until its survivors are stopped, so PID and group reuse during teardown is impossible by construction.

**T3 — teardown is bounded and escalating.** SIGTERM, a short grace, SIGKILL, a rescan until empty, inside a fixed budget; a cancelled or timed-out run skips the grace; non-convergence is recorded and retried at the next startup, never silent.

**T4 — signal by identity, never a bare PID.** A pidfd on Linux, or the platform equivalent (on macOS, an audit token carrying the PID version) — never a bare PID, which the kernel may already have handed to a different process.

**T5 — the only sanctioned long-lived process is a platform-supervised one; everything else a run started stops with it.** Multica's own exception is the supervised env service; our analogue is whatever Stellarc grows in that place — nothing else survives a run's end.

**T6 — the run's recorded result never changes because of teardown.** Teardown is cleanup, not attribution: whatever it stops, or fails to stop, the run's recorded outcome is the outcome the run itself produced.

### Pre-registered regression plays

Per the M4 no-landed-tests narrowing (the NEVR-1067/NEVR-1169 convention), no tests land with this doc; the two teardown plays are pre-registered here and are demonstrated **red when the law is broken, green when it holds** at implementation time, then stay in the suite as the laws' guards.

- `teardown: a detached background process does not outlive the run` — a run whose tool starts a `setsid`/`nohup` child; end the run; assert no survivor past the budget, and the recorded result unchanged. Red when a detached survivor outlives the run — the precedent's headline case.
- `teardown: the direct-child kill is not the whole story` — a run whose harness spawns a grandchild in its own process group; assert the grandchild is stopped. **This play is red today** against the seam above: the bare direct-child kill at `apps/stellarc-node/src/runner.ts` lines 755–756 leaves a process-group grandchild running.

## Family placement

The runner-honesty family's **sixth precedent**: P1 runner startup honesty (2026-10-31 — the competitors scout's Proposal 1: initialize deadline, reject-on-close, teardown-on-requeue; [the report is in-tree](../scout/2026-10-31-competitors.md)); startup-exit-not-timeout; reconnect bounds; the 2026-11-28 teardown tranche; the 2026-11-06 record-at-birth addendum — the earlier five precedents live in Multica issue history, not yet pinned in-tree. This doc is the family's first in-tree contracts pin, filed as its own file in a **new T namespace** with no renumbering surface. Adjacent to the open node-liveness lane ([#487](https://github.com/NevrLabs/stellarc/pull/487), NEVR-1083 — node-liveness-contracts.md) but a **different law family**: liveness governs the node's own heartbeats; teardown governs what a run leaves behind.

## Why pin, why now

The orphan class is invisible in CI — tests end with the child — and expensive in production: a run whose tool started a `setsid`/`nohup` child, or whose harness ran every Bash command in its own process group, leaks processes that outlive the run for hours. Stellarc's node is about to carry real agent workloads against real harnesses, and its teardown today is one bare `child.kill` on the direct child. Multica needed 82 files to close the class end-to-end; their converged answer — one environment value plus a reaping pass — is one small step from our current shape, and this contracts doc costs less than the first support ticket the bug class will file.

## Maintenance

- A law changes only by editing this doc in a PR. Implementation issues quote laws; they never fork them.
- When an implementation PR lands a play, add the link beside it (one line: play name → PR/test file).
- Pinned sources: Multica #13109 / MUL-11505 — `fix(agent): stop every process a run started when it ends`, merged 2026-12-22T07:39:53Z, +2,420/−165, 82 files (the precedent; body read in full at triage); the 2026-12-22 competitors scout report (NEVR-1272, PR #571, `dev` `98798223` — the report is dev-only, cited by key and SHA; its `docs/scout/` path does not resolve on effect/v4); the NEVR-1273 triage (source of the four precisions); [the 2026-10-31 competitors scout report](../scout/2026-10-31-competitors.md) (P1, the family's first sighting); open [#487](https://github.com/NevrLabs/stellarc/pull/487) (NEVR-1083, node-liveness-contracts.md — the adjacent, different-family lane).
