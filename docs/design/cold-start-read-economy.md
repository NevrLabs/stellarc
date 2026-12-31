# Cold-start read economy — the platform pays the run's opening reads (NEVR-1212)

> **Status:** Pinned 2026-12-18 (NEVR-1212, from NEVR-1211 triage of the 2026-12-18 competitors scout report NEVR-1210, PR #538 — squash-merged to `dev` as `140442c2` at 2026-12-18T19:46:38Z after claim-level re-verification at triage: Multica **#13142** (MUL-11508) re-pulled exact — merged 2026-12-18T18:16:34Z, +2,121/−107, title `perf(daemon): unify claim-time first-turn issue, cached-SHA checkout, quick-create drafts, and opening guidance (MUL-11508)`, with `first_turn_issue`, `GetIssue`, `16 KiB`, the `CreateProcessW` 24 KiB boundary, `--no-lazy-fetch`, and `RefreshSkipped` all verified in the body; **v0.17.0** re-pulled at 2026-12-18T09:39:30Z; **#13069** (+17/−17) and **#13003** carried per the release; the report's INDEX diff counted exact at triage — 18 re-dates + 7 net-new rows; the seams re-verified at dev `cf98dde6` and effect/v4 `91332b74`). This is the scout's ADOPT Proposal 1, adopted with three precisions: **(1) the M4 no-landed-tests narrowing** (the NEVR-1067/NEVR-1169 convention) — the scout's "red-today tests where the surface is live" becomes pre-registered plays written into this doc, red-when-broken at implementation time — **no tests land with this doc**. The surfaces exist (the claim path, the read tools) but none of the contracts do; a test landed today would only restate the absence. **(2) The namespace is §RE (RE1–RE6).** The scout's filing brief pins §RE/RE1–RE6; the report file's own Work line says "C1–C6" — an editing slip, not a filing decision. RE stands: distinctive, no collision with any landed or open law namespace (§Q rides open #523, §I open #524, §BH open #525, §B/§E/§F are the in-tree agent-view lanes). **(3) RE6 is the furthest-out pre-registration and is marked as such** — no repo-checkout/repocache surface exists in either tree (grep-verified at triage, re-verified at pin); RE6 pins the law for the day agent runs materialize repos.

> **What this is.** The pre-registered read-economy contract for every agent run's opening turn: the claim that starts the run carries the first-turn subject record (compact, byte-bounded, rendered by the read API's own code), every read tool accepts a field projection, the runtime prompt teaches the compact forms, long user-supplied input is staged verbatim server-side, and the delivery has a named budget with a fallback — the platform pays the run's opening reads, so the run does not spend its first act paying for them again. Sibling to [scope-roots.md](./scope-roots.md) (NEVR-603 — the sourced pre-registration pattern this doc follows): that doc owns who may call a route; this one owns what a run's opening turn costs.

> **How to use.** Every law is phrased testably and carries its **precedent**, the **seam** it pre-registers against, and a **named regression play** (house rule: one play per law — the filing names five plays for six laws, and RE3's assertable half is the second clause of RE1's play, "and the runtime prompt says so"). None of the contracts exist yet, so every play is **pre-registered**: named and specified here, to be demonstrated red-when-broken / green-when-it-holds (sabotage-and-revert) at implementation time, then kept in the suite as the law's guard. Briefs for implementation issues **quote these laws as acceptance criteria and link this doc**; they never fork them.

Related: [scope-roots.md](./scope-roots.md) (the sourced pre-registration pattern), [agent-view-contracts.md](./agent-view-contracts.md) (§F — the composer surface whose sends are RE4's future staged input; F2's identity-is-carried-never-paraphrased and F5's degrade-never-die are this doc's RE4/RE5 siblings), [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md) (the E8/F7/F18 pin-before-the-surface lane RE6 follows), [ADR 0011](../adrs/0011-byo-agent-runtime.md) (the BYO-agent runtime the claim delivery and runtime prompt ride), [ADR 0012](../adrs/0012-effect-strangler-kaneo.md) (the strangler lane whose read tools RE2 projects), the lane's sibling pre-registrations on their open PR branches — §Q agent-question contracts (PR #523), §I idempotent creates (PR #524), §BH bind honesty (PR #525) — and the 2026-12-18 competitors scout report (NEVR-1210, PR #538; `docs/scout/` is dated reports, dev-only — the report lives on `dev` `140442c2`, not on this branch).

## Why now

Multica paid +2,121/−107 on a live platform to learn that the platform should pay a cold-start run's opening reads. #13142 names four deterministic, avoidable costs — two extra CLI reads on fresh zero-comment issues; a redundant remote `git fetch` on cached immutable SHAs; the agent re-generating the user's own quick-create input; serial single-file lookups — and fixes them by unifying server-side claim delivery: `first_turn_issue` (≤ 16 KiB) on the claim response, rendered by `GetIssue`'s own code (never a second rendering path that can drift), run-scoped project visibility, and a runtime brief that directs agents not to re-read what the server delivered. The Windows fallback is a law in itself: when the rendered turn would exceed the 24 KiB quoted budget for `CreateProcessW` (32,767 UTF-16), the record is dropped and opening reads restored — the boundary is a contract, not a crash. #13069 teaches the compact forms in the guidance layer itself; #13003 honors projection in SQL, never after serialization. Corroboration: Copilot Fusion's published per-task routing economics (58% cost / 41% energy — the same economy one layer down), Paseo #13883 (bounded reads of running provider subagents), Paseo #13783. Stellarc's claim path exists, its read surface exists (32 tools, full serialization, zero projection), and the agent loop is being designed right now — the question contracts, the idempotent creates, and the status→run lane all pre-registered in this filing family — so the read economy is decidable today, at the price of a doc.

## The seam, verified at pin time

Verified at the pin head, effect/v4 `91332b74` (re-read at pickup — it matches the filing head); the same facts re-read at dev `140442c2` (dev head at pickup — #538's squash-merge landed after the triage's `cf98dde6`; the triage's line numbers hold at both heads):

- **The claim path exists and carries no subject record.** The long-poll claim `claim` (line 1464 of `packages/agents/src/store.ts`) drives `claimOnce` (line 1300), whose transaction flips a queued `agent_task` to `claimed` (UPDATE … RETURNING *), appends `task-claimed` (payload: id, attempt, nodeId — no subject), and returns a `TaskDescriptor` (`:1437`) whose subject-shaped fields are exactly `prompt` and `subjectRef` — a reference, never a record. `createTask` (`:1123`, dev `:904`) inserts `agent_task(id,org,agent_id,subject_ref,prompt,max_attempts,created_by)`, appends `task-created` (payload: id, agentId, subjectRef), `pg_notify`s the agent lane (`:1143`), and returns the row. Zero `first_turn`/`firstTurn` matches in the tree.
- **The read path has exactly one renderer per row.** `getTask` (line 1148 of `packages/agents/src/store.ts`) and `createTask` (`:1144`) map rows through the same `task()` mapper — the single rendering code a claim-time record must reuse, so the delivery can never drift from the read API's own shape.
- **The read tools exist and serialize everything.** `mcpTools` (line 252 of `packages/kaneo/src/mcp/tools.ts`) registers 32 tools; every result flows through `textResult` (`:124`) — a full `JSON.stringify(data, null, 2)`; the only "fields" matches in the file are two tool descriptions (`:322`, `:465`); zero projection arguments exist on any listing tool (`list_tasks`, `list_boards`, `list_task_comments`, `list_organization_labels`, `list_board_columns`, `list_organization_members`, `list_repos`, `list_repo_pull_requests`, `list_repo_issues`). The dev twin is kaneo-legacy's `src/mcp/tools.ts` — a file that exists on `dev` only: `textResult` at line 52, 32 `registerTool` calls, the only "fields" matches at `:290`/`:466` — zero field-projection or compact forms in either tree.
- **No guidance layer exists.** Zero `brief` matches in `packages/agents/src` and `apps/stellarc-node/src`; the runtime prompt is exactly what the create caller stored in `agent_task.prompt`. The economy is decidable before the brief that must teach it exists.
- **The delivery boundary is already explicit.** `runTask` (line 414 of `apps/stellarc-node/src/runner.ts`) spawns the harness (`:423`) with an explicit env allowlist (`harnessEnv`, `:403` — never the node's own `process.env`) and speaks ACP over the child's stdin/stdout (`:457`) — whatever carries an opening turn across that process boundary has a measurable, nameable budget.
- **No repo-checkout surface exists.** Zero `repocache`/`lazy-fetch`/`git fetch`/`git clone` matches in `packages/agents` and `apps/stellarc-node`; repo-wide, `checkout` appears only in comments and test fixtures (line 228 of `packages/kaneo-legacy/src/database/index.ts`, then `tests/unit/desktop.test.ts`, `tests/fixtures/fake-acp-agent.ts`, `tests/bun/design-contracts.test.ts`, `tests/bun/forge-root-debris-gate.test.ts`). RE6 pins the law for the day agent runs materialize repos.

## The laws (the §RE namespace — RE is unused by any landed or open filing)

**RE1 — The claim/create response carries the first-turn subject record.**
Compact, byte-bounded, rendered by the same code that serves the read API
(never a second rendering path that can drift), run-scoped visibility; the
runtime prompt states the server already delivered it — the agent never
re-reads what the claim carried.
*Precedent:* Multica #13142 — `first_turn_issue` (≤ 16 KiB) on the claim
response, rendered by `GetIssue`'s own code, with run-scoped project
visibility; the two extra CLI reads on fresh zero-comment issues are the
exact cost this law keeps out of Stellarc's claim path.
*Seam:* the claim transaction `claimOnce` (line 1300 of
`packages/agents/src/store.ts`) and the `TaskDescriptor` it returns
(`:1437`); the renderer is the read path's own `task()` mapper, shared by
`getTask` (`:1148`) and `createTask` (`:1123`) — the delivery lands on the
claim response rendered by that mapper, never a new one.
*Regression play (pre-registered):*
`read-economy: the claim response carries a bounded subject record` — a
cold-start claim on a zero-comment issue returns the compact record rendered
by the read API's own code, and the runtime prompt says so. Red when the
claim response carries no record (the agent must re-read its own subject),
the record is rendered by a second path that can drift, or the runtime
prompt is silent about what the server already delivered.

**RE2 — Every read tool accepts a field projection.** Listings never return
unbounded text fields per row; the server honors the projection in the
query, never after serialization.
*Precedent:* Multica #13003 — projection honored in SQL, never after
serialization; #13142's listings — the read surface never pays for bytes the
caller did not ask to see.
*Seam:* the 32-tool registry `mcpTools`
(line 252 of `packages/kaneo/src/mcp/tools.ts`) and its single serialization
point `textResult` (`:124`, full `JSON.stringify`); the dev twin,
kaneo-legacy's `src/mcp/tools.ts` — a file that exists on `dev` only
(`textResult` at line 52, 32 `registerTool` calls). Zero projection
arguments exist today; the first listing tool that lands a projection lands
it as a query-shaped argument, not a post-serialization trim.
*Regression play (pre-registered):*
`read-economy: a projected listing excludes description` — a listing with a
field projection never returns unbounded text fields per row, honored in
the query. Red when a projected listing still returns the description
bytes, or the projection trims after serialization (the query never saw
it).

**RE3 — The economy is taught in the guidance layer.** The runtime prompt
names the compact forms — the economy is not only offered by the API.
*Precedent:* Multica #13069 — the compact forms are taught in the guidance
layer itself; the API offering the economy is not the same as the agent
knowing it exists.
*Seam:* the runtime brief, which does not exist yet (zero `brief` matches
in `packages/agents/src` and `apps/stellarc-node/src`; the prompt is
exactly the create caller's `agent_task.prompt`). The same brief the
question contracts' Q8 teaching keys on — one guidance layer, complementary
teachings, never two briefs.
*Regression play (pre-registered):* RE1's play's second clause — "and the
runtime prompt says so": the brief names the compact forms (the projected
listings, the staged input) so the run never re-derives the economy per
call. Red when the brief is silent while the API offers the forms, or the
teaching forks into a second brief.

**RE4 — Long user-supplied inputs are staged verbatim server-side and
reused.** The agent never re-generates the user's own text.
*Precedent:* Multica #13142's quick-create drafts — the server stages the
user's composed text and the runtime reuses it; re-generating the user's
own input is a deterministic, avoidable cost.
*Seam:* the `prompt` column `createTask` inserts, line 1130 of
`packages/agents/src/store.ts` — the prompt is stored verbatim today, but
nothing stages a user-composed subject draft for the run to reuse; the
quick-create surface itself does not exist yet (the composer is
[agent-view-contracts.md](./agent-view-contracts.md) §F, itself
pre-registered ahead of the surface). Identity is carried, never
paraphrased — F2's sent-token law, applied to the run's opening input.
*Regression play (pre-registered):*
`read-economy: staged user input is reused verbatim` — a quick-create's
long description is staged server-side, never agent-regenerated. Red when
the run re-generates, summarizes, or paraphrases the user's staged text
instead of reusing the staged bytes.

**RE5 — The delivery has a named budget and a fallback.** When the rendered
opening turn would exceed the transport's limit, the claim falls back to
the opening-reads path — the boundary is a contract, not a crash.
*Precedent:* Multica #13142's Windows fallback — when the rendered turn
would exceed the 24 KiB quoted budget for `CreateProcessW` (32,767 UTF-16),
the record is dropped and the opening reads restored. The budget is named
and the fallback designed in — the degrade-never-die shape of
[agent-view-contracts.md](./agent-view-contracts.md) §F F5.
*Seam:* `runTask`'s spawn boundary, line 423 of
`apps/stellarc-node/src/runner.ts` —
`spawn(harness.command, [...harness.args], { env: harnessEnv(harness), … })`
with the explicit env allowlist at `:403` and the ACP ndJson stream over
stdin/stdout at `:457`. Whatever channel carries the opening turn across
the process boundary, its limit is a named constant and the over-budget
path is the opening-reads path — never an error, never a crash.
*Regression play (pre-registered):*
`read-economy: over-budget delivery falls back to opening reads` — a
rendered turn over the named transport budget drops the record and restores
the opening-reads path; never a crash. Red when an over-budget delivery
errors, crashes the spawn, truncates the record silently, or has no named
budget at all.

**RE6 — Immutable-SHA checkout work skips the network when the commit and
root tree are local.** Probes fail closed (a partial clone never lazily
fetches; older Git binaries fall back to the fetch path), and the skip is
reported with its staleness caveat. [pre-registered — the furthest-out law
in this doc; no checkout surface exists in either tree]
*Precedent:* Multica #13142's repocache half — the redundant remote
`git fetch` on cached immutable SHAs eliminated (`--no-lazy-fetch`,
`RefreshSkipped`): a full SHA plus its root tree already local is a fact,
not a cache-coherence guess; fetching it again is a deterministic,
avoidable cost.
*Seam:* none — zero `repocache`/`lazy-fetch`/`git fetch`/`git clone`
matches in `packages/agents` and `apps/stellarc-node`; repo-wide,
`checkout` appears only in comments and test fixtures. The law pins the
contract for the day agent runs materialize repos — the pin-before-the-
surface pattern of E8/F7/F18 in
[agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md).
*Regression play (pre-registered):*
`read-economy: a local immutable SHA skips the fetch and says so` —
full-SHA checkout work with commit and root tree local skips the network,
probes fail closed, the result reports the skip with its staleness caveat.
Red when a local SHA triggers a network fetch, a partial clone lazily
fetches, a missing-tree probe succeeds open, or the skip is silent.

## Pre-registered regression plays (summary)

| Play | Law | Red when |
|---|---|---|
| (a) `read-economy: the claim response carries a bounded subject record` | RE1 (and RE3's clause) | the claim carries no record, a second rendering path exists, or the runtime prompt is silent about the delivery |
| (b) `read-economy: a projected listing excludes description` | RE2 | a projected listing returns unbounded text per row, or the projection trims after serialization |
| (c) `read-economy: staged user input is reused verbatim` | RE4 | the run re-generates or paraphrases the user's staged text |
| (d) `read-economy: over-budget delivery falls back to opening reads` | RE5 | an over-budget delivery errors, crashes, truncates silently, or has no named budget |
| (e) `read-economy: a local immutable SHA skips the fetch and says so` | RE6 | a local SHA fetches, a partial clone lazily fetches, a probe succeeds open, or the skip is silent |

All five are pre-registered: red-when-broken at implementation time, and no
tests land with this doc (the M4 narrowing — the surfaces exist, the
contracts do not; a test landed today would only restate the absence).

## Provenance

- Multica **#13142** / MUL-11508 (`perf(daemon): unify claim-time
  first-turn issue, cached-SHA checkout, quick-create drafts, and opening
  guidance (MUL-11508)`, merged 2026-12-18T18:16:34Z, +2,121/−107) — the
  complete contract: `first_turn_issue` ≤ 16 KiB rendered by `GetIssue`'s
  own code, run-scoped visibility, the runtime brief that directs agents
  not to re-read, the quick-create drafts, the `CreateProcessW` 24 KiB
  boundary with its opening-reads fallback, and the cached-SHA repocache
  half with `--no-lazy-fetch` and `RefreshSkipped`; body read by the
  scout, re-pulled exact at triage.
- Multica **#13069** (+17/−17) — the compact forms taught in the guidance
  layer itself (RE3). Multica **#13003** — projection honored in SQL, never
  after serialization (RE2); both carried by **v0.17.0** (re-pulled at
  2026-12-18T09:39:30Z).
- Corroboration: GitHub Copilot Fusion (the Copilot Day 12-17 post —
  per-task routing economics, 58% cost / 41% energy — the same economy one
  layer down), Paseo **#13883** (bounded reads of running provider
  subagents), Paseo **#13783**.
- The 2026-12-18 competitors scout report (NEVR-1210, PR #538 —
  squash-merged to `dev` as `140442c2` at 2026-12-18T19:46:38Z; the dated
  reports live on `dev`, not on this branch) via NEVR-1211 triage — the
  filing this doc executes, adopted with the three precisions recorded in
  the Status line.
- The seams at `packages/agents/src/store.ts` (lines 1123, 1300, 1464),
  `packages/kaneo/src/mcp/tools.ts` (lines 124, 252), and
  `apps/stellarc-node/src/runner.ts` (line 423) — effect/v4 `91332b74`,
  the pin head; and on dev (`cf98dde6` at triage, re-read at `140442c2`
  at pickup): `packages/agents/src/store.ts` line 904, kaneo-legacy's
  `src/mcp/tools.ts` line 52.
- NEVR-1067 / NEVR-1169 — the M4 no-landed-tests convention this doc's
  pre-registered plays follow.

## Maintenance

- A law changes only by editing this doc in a PR. Implementation issues
  quote laws; they never fork them.
- When an implementation PR lands a play, add the link beside its law (one
  line: play name → PR/test file).
- The §RE namespace is this doc's own. New read-economy laws append as
  RE7+, in numeric order, never renumbered; a law retired by a shipped
  contradiction is struck, not silently rewritten.
- Scope guard: this filing is `docs/design/cold-start-read-economy.md`
  (new file) only — no app code, no schema changes, no new deps, no CI
  changes, no landed tests; `packages/agents/src/store.ts`, the
  `packages/kaneo` / `packages/kaneo-legacy` tool surfaces, the open
  #523/#524/#525 branches, and every ADR are never edited from this filing.
