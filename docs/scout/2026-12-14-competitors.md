# Scout 2026-12-14 — competitors (the v0.15.1 revert day, and Paseo rewrites the G21 lane)

| | |
|---|---|
| **Beat** | competitors (scout/2026-12-14-competitors, NEVR-1135) |
| **Delta window** | 2026-12-13T19:02:59Z → 2026-12-14T20:13:32Z (~25.2h) |
| **Tree** | dev @ `d9dbb659` (unchanged since the 12-13 competitors report), effect/v4 @ `5313b98e` (FOURTH consecutive quiet day, 2026-12-11T22:16Z); 82 open PRs (+3 since yesterday's 79); 12-13's proposals' conversion re-verified: PR #502 (NEVR-1127 harness-completion) opened 12-13T19:53:00Z, PR #503 (NEVR-1126 env-honesty) opened 12-13T19:57:43Z — both ~51–55 min after the run's comment landed, both OPEN at **zero reviews**; PR #493 (NEVR-1098 thread-lane pin, from the 12-11 window) still OPEN at zero reviews — see the revert note below. |
| **Method** | `gh api` over 6 repos (metadata + releases + 112 window PRs listed, 46 PR bodies + 4 release bodies fetched, ~25 read in full), `browser_exec` for Linear (64,793-char innerText; dates Dec 3 / Nov 12 / Nov 5), Cursor (10,594-char; Dec 7 / Nov 6 / Oct 24), Devin (`devin.ai/changelog`, 297,783 chars, +3,036 over the 12-13 read — the new **Dec 11** entry extracted in full; the old `cognition.ai/devin/changelog` URL now 404s, the canonical home is devin.ai), `curl` for github.blog changelog (feed lastBuildDate 12-12T20:14:56Z → 12-14T18:23:16Z, two new Dec 14 items, both bodies read in full), python3 for JSON parsing. Every claim below was read from the primary source; nothing is inferred from titles alone. |

**One-line read.** Multica ships **v0.15.1** (10:24:59Z, 60 window PRs) and then **REVERTS per-thread agent concurrency** (#12708, +179/−1711, "we want data before choosing that trade-off" — claims serialized per (issue,agent) again), which both validates our serialized claim lane and retroactively re-scopes the 12-11 thread-lane brief (PR #493, still open, zero reviews); Paseo's **#13335** (+7,781/−5,166) replaces `notifyOnFinish` with durable SQLite-backed agent subscriptions (subscribe/unsubscribe/list, `detached`/`subscribe` flags, the unified **waitingOn** contract: "parentage, messaging, and lifecycle notifications each have one clear owner") — the G21 lane's fourth and biggest vendor execution; Paseo's **#11988** (+7,793/−210) opens the outside-in MCP lane (external clients on the daemon port, per-app tokens, off-by-default with DNS-rebinding-guard ordering) against our *nascent-live* kaneo-legacy mcp OAuth + toolgw surface; Multica's classifier pair (**#12713** retry-transient mid-turn cuts, **#12696** scoped EOF classification — "Matching every EOF would also retry unrelated tool failures") is the resumable-codes lane's fifth/sixth vendor confirmations, folding into open #494/NEVR-1099; the unstarted-run trio (**#12688/#12649/#12707** — "a run that hasn't started yet follows the issue"; reuse-check in the same transaction) makes the admission-recheck lane today's strongest Multica law (→ Proposal 2); OpenHands names the sandbox-reuse fallback (#20311); Plane ships rc2+rc3 and bounds unauthenticated WS frames (#10563) — our law HELD, verified; Devin's Dec 11 entry opens the MCP connection-health lane (five states, "instead of only showing whether the server is enabled") — → Proposal 1; GitHub itself ships the poll→push law (SARIF completion webhook); Huly day 35 dark, Factory frozen.

---

## Findings

| Source | What | Version / date | License / stars | Maturity | Verdict |
|---|---|---|---|---|---|
| **Multica** | v0.15.1 released; 60 window PRs; headliners: concurrency REVERT (#12708), unstarted-run family (#12688/#12649/#12707), classifier pair (#12713/#12696), version-bound auth (#12697), knip gate (#12655), billing + timeline virtualization in the release | v0.15.1 @ 12-14T10:24:59Z; pushed 16:38:17Z | MIT; 60,445★ (+142) | 5 | ADOPT (see Proposals 1–2 + fold pack) |
| **Paseo** | 33 window PRs; headliners: #13335 durable agent subscriptions (notifyOnFinish dead), #11988 outside-in MCP with per-app tokens, first **nightly** release channel (v0.0.0-nightly), scoped-fail family | nightly v0.0.0 @ 12-14T10:12:42Z; pushed 18:42:38Z | AGPL-3.0; 28,051★ (+73) | 4 | ADOPT (G21 reference) / WATCH (nightly channel) |
| **OpenHands** | 13 window PRs; sandbox-reuse fallback naming (#20311), shared-surface law for read-only views (#20636/#20637), `git` over hardcoded paths + lint ratchet (#20667), device pairing pre-reg (#18711) | pushed 20:12:42Z; v1.54.0 stands | MIT; 95,548★ (+69) | 4 | TRIAL / fold |
| **Plane** | v1.5.2-**rc2** (08:55:33Z) + **rc3** (14:23:42Z); #10563 WS pre-auth frame bounds (SECU-309 family), #10665 rate-limit honesty + immutable asset caching, #10489 filter-prefix 400-not-500 | rc3 @ 12-14T14:23:42Z; pushed 16:51:32Z | AGPL-3.0; 64,233★ (+38) | 4 | fold — our WS law HELD (verified) |
| **Linear** | quiet day 11 — changelog re-rendered, newest entry still **Dec 3** (dates Dec 3 / Nov 12 / Nov 5) | quiet | MIT; — | 5 | WATCH |
| **Cursor** | quiet — 10,594-char innerText (10,878 yesterday, footer churn: SOC2 line moved, CSS var changed); newest entry still **Dec 7**; the Grok Build banner stands | quiet | —; — | 5 | WATCH |
| **Devin** | **NEW Dec 11 entry** (first movement since Dec 10): MCP connection-health states, Merge-all from Needs-you cards, reopen closed PRs via authenticated Git connection, security scan setup redesign, threat-alert grouping, org-wide draft PRs, Adaptive Cards readable | devin.ai/changelog @ 12-14 read | —; — | 4 | ADOPT (connection health → Proposal 1) |
| **GitHub / Copilot** | changelog 2× new Dec 14 items, both read in full: **PyPI package firewall** (public preview), **code_scanning_analysis SARIF completion webhook** (public preview — "without polling the API": the poll→push law at GitHub itself); Copilot agent entries themselves quiet (newest Dec 12) | lastBuildDate 12-14T18:23:16Z | —; — | 5 | fold (poll→push + supply-chain rows) |
| **Huly** | frozen — last push 2026-11-09, day 35 dark | — | Apache-2.0; 28,338★ (+8) | 3 | WATCH |
| **Factory** | frozen — last push 12-11T17:01:17Z (the 12-11 release burst, no window activity) | — | —; 127★ (+0) | 2 | WATCH |

---

## Multica v0.15.1 — the release, the revert, and the unstarted-run family

**The revert is the day's headline for us.** #12708 (+179/−1711) rolls back #12537 — per-thread agent sessions — five days after it merged. Body, read in full: *"Per-thread sessions trade cross-thread context continuity and prompt-cache/workdir reuse for concurrency and context isolation, and we want data before choosing that trade-off."* Claims are serialized per (issue, agent) again; the `thread-concurrency-v1` capability is removed server-side while daemons that already ship it keep working (the server ignores it — mixed-version compatibility), and the usage-data question stays open. Two takeaways: (1) our serialized claim lane (claimOnce: one claim transaction per (task, agent), `UPDATE ... FOR UPDATE SKIP LOCKED`) is the posture the field's most-shipping vendor just returned to — the 12-11 thread-lane brief (PR #493, NEVR-1098, still open at zero reviews) pinned exactly that default with an escape valve, and this revert is now that brief's strongest supporting precedent, not a contradiction; (2) the revert pattern itself — capability-flag compatibility for a behavior flip, data-before-trade-off — belongs in the same brief's compatibility section. The thread-lane row is re-dated with the revert.

**The unstarted-run family** is today's strongest Multica law (all three bodies read):

- **#12688** (MUL-10597/MUL-10519, +900/−33): queued runs follow the issue — *"a run that hasn't started yet follows the issue: it is cancelled when the issue no longer needs it… Work already claimed or running is never interrupted."* Status transitions and reassignments cancel unstarted runs in the same transaction that writes them.
- **#12649** (+160/−11): a status promotion is satisfied by *any* unstarted run for the same (issue, agent); it never creates a second run that starts later without a new trigger. `HasUnstartedTaskForIssueAndAgent` covers queued + dispatched + waiting_local_directory.
- **#12707** (MUL-11143, +170/−17): the handoff's admission (move-to-done vs requeue) happens **in the same transaction** that decides reuse — "so there is no window between the move and that decision."

The common law: **admission is re-decided at every state change, in the transaction that makes the change, for work that hasn't started; started work is never touched.** Stellarc's claim path holds half of this by construction and pins nothing → **Proposal 2**.

**The classifier pair** (both bodies read; folds into open #494/NEVR-1099, filed from this lane 12-11):

- **#12713**: the first Antigravity run's cuts with retry-transient errors now mark it retryable ("resume the conversation and ask the model to continue, instead of failing the whole attempt"), and the retry uses *the same conversation* — "first run + immediate retry + one retry after about 5s".
- **#12696**: EOF/"workflow state message" classification is **scoped to the startup requests** — "Matching every EOF would also retry unrelated tool failures, which are surfaced to the model as exceptions instead. The check is limited to the startup requests, so unrelated failures are still surfaced."

These are acceptance lines for the open failure-diagnostics brief, not new lanes: transient classification at the STARTUP scope only, mid-turn failures are resume-and-continue, and retries stay in-conversation.

**The rest of the 60** (bodies/bodies-of-note read): #12689 oversized-entity degradation (one oversized item degrades *that* item, not the list — granularity law, fold for the content-bounds lane), #12697 version-bound OAuth token hashing (pin a max-version at issuance; pre-register for our auth lane — no device-flow surface yet), #12704 "hide collapsed system records" (one-fact-one-surface for timelines), #12716 grants capped at the seat's least-privilege ceiling (`min(granted, ceiling)` — the #476 least-privilege family), #12688-adjacent #12655 knip dead-code gate (fails CI on unused exports — the knip row's fourth vendor), #12656 quick-create recovery completeness (pre-register — no quick-create surface), #12671 routing-outcome honesty for comment→agent handoffs (pre-register — no comment-triggered runs), #12677 `login --remote` over localhost redirect (pre-register — no CLI), #12719/#12722/#12675/#12653/#12652 the cost-scales-with-work family (full-user data only for the visible conversation; background agents fetch workspace data on-demand — the #487/L-lane family). **v0.15.1** itself ships the pricing page, funnel analytics, guests → Business, #12623 timeline virtualization and #12411 transcript-from-comments now release-grade — both were scout findings earlier in the quarter, now in a tagged release.

## Paseo #13335 — durable subscriptions: the G21 lane's fourth and biggest execution

+7,781/−5,166, read in full. `notifyOnFinish` is **dead**; in its place: `subscribe_agent` / `unsubscribe_agent` / `list_agent_subscriptions`, backed by SQLite (`subscription` + `subscription_event` tables, WAL-friendly), with `subscribe: false` (fire the event once, persist no watcher) and `detached: true` (subscription outlives the client) flags on create; consumers ack by subscription, not by message; and the unified **waitingOn** contract across all three notification kinds. Body: *"we previously had three separate mechanisms for parentage, messaging, and lifecycle notifications… now parentage, messaging, and lifecycle notifications each have one clear owner."* This is the fourth vendor execution of the finish-notification lane (Multica transient-retry, Devin same-conversation retry, Linear async background agents, now Paseo durable subscriptions) and it is architectural: the observers are durable, explicit, and unsubscribe-able. Our G21 seam is unchanged — the 12-06-verified gap stands: zero finish-subscription/notification-only/mutual-wake/pending-work concepts in the tree, the completion path being the node's claim loop appending the store's `task-finished` event (store.ts:1747), no observer machinery, zero in-process fan-out (grep re-verified at effect/v4 head `5313b98e` this run; the draft's `sweep`/`finish_task` identifiers at runner.ts:1106–1130 resolved to nothing — runner.ts is 762 lines and has never exceeded it — corrected at triage), and open #447 remains the lane's vehicle; #13335's `waitingOn` unification, durable storage, and explicit unsubscribe/ack model are now the reference architecture for that brief's "if the observers multiply, they become first-class" section. Fold, re-dated.

## Paseo #11988 — the outside-in MCP lane opens (and our surface is already nascent-live)

+7,793/−210, read in full. External MCP clients (Claude Code-class) can now call Paseo tools *into* the platform: the MCP endpoint lives on the daemon port, is **off by default** (404 until enabled), returns 405 on non-POST when enabled, is mounted **after DNS-rebinding protection and before CORS/bearer auth** (browser Origin headers get 403 — the rebinding guard ordering matters), and uses **per-app tokens** with per-client permissions; the *agent bridge* stays internal at `/_internal/mcp/agents` with per-agent capability tokens, and old bridge entries are replaced on start/resume.

This was pre-registered as a WATCH row on 12-13; today it changed grade, because **Stellarc's own surface is nascent-live**: kaneo-legacy already exposes the MCP OAuth 2.0 client flow (`packages/kaneo-legacy/src/mcp/` — `/mcp/register` doing RFC 7591 dynamic client registration, `/mcp/authorize`, code exchange, authorization decision routes), the toolgw is already an MCP tool gateway (`stellarc.status` host diagnostic behind the `mcp:status` scope, approval-gated operations, `mcp.authorize.tsx` for the consent UI), and S4/S5/S7 from the Builder lanes are merged. Paseo's execution is the vendor reference for the in-flight lane: off-by-default, the rebinding-guard ordering, Origin-403, per-app tokens distinct from per-agent capability tokens, and internal vs external bridge separation. New WATCH row added (the outside-in MCP reference); nothing to file — the lane is already being built here.

## OpenHands — the sandbox-reuse fallback, and the shared-surface law

- **#20311** (read): when a reused sandbox is unhealthy, the failure now names it — a distinct class for "reused sandbox failed health check" with the fallback to a fresh one, instead of a generic start error. The startup-honesty row's third vendor (Paseo #13300/#13301 the same family).
- **#20636/#20637** (read): "the same shared surface" — read-only copies of *your own* conversation open in the regular UI; someone else's opens in a read-only variant with the same affordances, not a stripped dead end. The 12-13 public-board family.
- **#20667** (read): `git` instead of hardcoded paths + a lint ratchet that fails on new hardcoded paths. A design-lane fold (the ratchet pattern, third vendor after the knip family).
- **#18711** (read): device pairing for agents — pre-register; no auth-device surface in Stellarc.

## Plane rc2 + rc3 — the WS frame-bounds law, and ours HELD (verified)

- **#10563** (read, rc2/rc3 carrier): unauthenticated WS connections get **frame limits** (10 MiB, 32 MiB max buffered), /workspace/agent-ping rate limiting, and the pre-auth surface is bounded. Plane's exposure was structural: their socket opened before auth. **Our law is held by construction — verified this run at `5313b98e`:** both WS routes (`/ws/user` at kaneo-legacy/src/index.ts:770, `/ws/:boardId` at :831) run `authenticateApiRequest` *inside* the `upgradeWebSocket` callback, before the socket opens — an unauthenticated client never gets a live socket, so no pre-auth frame window exists. The residual: authenticated frames are `JSON.parse`d with no payload cap (bounded only by the ws default ~100 MiB) — an authenticated-user-only memory surface. Fold line for #478's audit inventory: authenticated WS frames carry an explicit payload cap.
- **#10665** (read): rate-limit responses say what limit was hit and when it resets, and immutable assets get hashed URLs with long-lived caching (perceptible-load drops). The #478-rate-limit family's fourth vendor.
- **#10489** (read): `?state=<prefix>`-style filters with an unknown prefix now 400 with the offending value, not a 500. The 400-not-500 family.

## Devin Dec 11 — the MCP connection-health lane opens (→ Proposal 1)

Extracted in full from devin.ai/changelog (the old cognition.ai URL 404s now — canonical home is devin.ai/changelog; +3,036 chars over yesterday's read, all in the new entry):

> **MCP connections show health states** — the MCP server details now *distinguish Connected, sign-in failed, unreachable server, not signed in, and disabled states* **instead of only showing whether the server is enabled**. When a saved sign-in fails or the server cannot be reached, the panel explains what happened and offers reconnect or retry guidance.

Also in the entry: merge-all aggregate action on Needs-you cards, **reopen closed PRs** through the authenticated Git connection (a workflow state machine closed ≠ done — the resumable-codes family, again), a redesigned security-scan setup, grouped/minimizable threat alerts, **org-wide draft PRs**, and Adaptive Cards rendered readable. The connection-health law is the one with a live seam here → **Proposal 1**.

## GitHub — the poll→push law at the provider itself

Two Dec 14 items, both read in full from github.blog/changelog: **PyPI package firewall** (public preview — the MCP-server supply-chain row's control now covers Python) and the **code_scanning_analysis SARIF completion webhook** (public preview): "get notified when SARIF processing completes **without polling the API**" — the poll→push law expressed by GitHub itself, the provider the L-lane's event surface replaces polling on. Both rows re-dated.

## The quiet three

Linear quiet day 11 (newest Dec 3; the 64,793-char render state, same alternating-render artifact documented 12-06..12-09); Cursor quiet (newest Dec 7; 10,594 vs 10,878 chars is footer churn — the SOC2 line and a CSS var moved, no entry change); Huly day 35 dark; Factory frozen since the 12-11 release burst. Copilot's own entries stayed at Dec 12.

---

## Proposal 1 (ADOPT) — pin the MCP connection-health contracts

**Lane.** Agent tool reliability surface (toolgw remote-MCP lane, in flight: S4/S5/S7 merged, kaneo-legacy mcp OAuth live).

**Precedents.** Devin Dec 11 (five states, "instead of only showing whether the server is enabled… the panel explains what happened and offers reconnect or retry guidance"); Paseo #11988 (per-app tokens, connection state adjacent); Multica #12713/#12696's classified-reason discipline.

**The seam, verified at `5313b98e`.** The toolgw already classifies every remote-MCP failure into bounded, sanitized `Denied` reasons (`remote-mcp.ts`: remote_http_status 502, discovery-result JSON caps 4096 nodes / 32 depth / 1 MiB; `mcp.ts`: missing_identity 401 — nothing raw crosses the boundary) — but the classification lives and dies with a single call. `agent.mcp_servers` is config-only (jsonb list: name, url, transport); **no surface records or reports a server's connection state**, so an agent whose MCP server started 401ing fails per-call with a Denied code while every management view implies the server is fine. This is exactly the gap Devin named: enabled ≠ connected ≠ healthy.

**The law to pin.** An MCP server's health is one of five states — `connected / auth-failed / unreachable / not-configured-valid / disabled` — derived from the **last classified connection attempt** (never a live probe on read), whose reason is the existing bounded Denied code, surfaced with retry guidance that names the actor. The five-state projection is a pure function of the existing classification — no new failure taxonomy, no new network surface, no new dependencies.

**Work.** `docs/design/mcp-connection-health-contracts.md` (the five-state contract, the Denied-code → state projection table, the last-attempt storage rule, the "enabled is not health" display law, the retry-guidance contract) + classification-mapping tests that go red if the projection and the toolgw's Denied codes drift apart. Docs and tests only; no app behavior change; no dependencies.

**Verdict for Stellarc.** The toolgw lane is mid-build and its health story is the part agents' users will actually feel — an agent-native tracker whose MCP servers fail silently is an agent-native tracker nobody trusts. Cheap now (the classification exists), expensive later (retrofitting state into a shipped surface).

## Proposal 2 (ADOPT, pin a held law + pre-register) — the admission-recheck contracts

**Lane.** Task admission/claim (packages/agents store, `agent_task`).

**Precedents, all bodies read.** Multica #12688 (+900/−33: "a run that hasn't started yet follows the issue… work already claimed or running is never interrupted"), #12649 (+160/−11: a promotion reuses any unstarted run for the same (issue, agent), never queues a second), #12707 (+170/−17: the admission decision happens in the same transaction as the move — "no window between the move and that decision").

**The seam, verified at `5313b98e`.** The claim transaction re-validates the **agent axis**: `claimOnce` (packages/agents/src/store.ts:1300–1360) joins through `a.archived_at IS NULL` (store.ts:1309) — an agent archived while its task sat queued is never claimed; the task parks with `budget_exhausted`/resume-gate state rather than being destroyed (:1321, :1334–1339). **Held by construction, pinned by nothing**: node.test.ts has 10 tests, zero touching archived-agent claims. The **subject axis** cannot be checked yet — `subject_ref` is optional and unused outside tests (createTask passes it through, store.ts:1123–1148) — and `createTask` has no unstarted-duplicate guard (a double-trigger creates two tasks, both eventually run; only manual triggers exist today, so the exposure is double-submit).

**The law to pin.** Admission is re-decided at every state change, in the transaction that makes the change, for work that has not started; started work is never touched. What that means here: (a) the claim path re-validates what changed while the task waited — today the agent axis (held); (b) a second trigger for the same principals reuses the unstarted task instead of queueing a sibling (pre-registered — the seam exists the day automatic triggers do); (c) the subject axis joins the re-check the day subject-scoped tasks exist (pre-registered).

**Work.** `docs/design/admission-recheck-contracts.md` (the re-check inventory: which axes, which transaction, which moment; the unstarted-duplicate and subject-axis pre-registrations) + regression tests pinning the agent-axis law red-when-broken (archived agent's queued task never claimed; unarchive does not resurrect a parked task). Docs and tests only; no dependencies; no behavior change.

**Verdict for Stellarc.** Multica spent three PRs and ~1,230 lines this week converging on this exact law from three directions (cancellation, promotion-reuse, handoff-atomicity). Our lane holds its center by an unpinned accident of SQL; a one-join refactor would break it silently. Pin it while it is one afternoon of work.

---

## Fold pack (verified, no seam action required)

- **Multica #12708** (concurrency revert) → thread-lane row: the vendor returned to serialized (issue, agent) claims pending data; PR #493's serialized-by-default pin now carries its strongest precedent. Capability-flag compatibility for behavior flips → the same brief.
- **Multica #12713/#12696** → open #494/NEVR-1099: startup-scoped transient classification ("matching every EOF would also retry unrelated tool failures"), mid-turn cuts resume-and-continue in the same conversation, retry ladder first-run + immediate + ~5s.
- **Multica #12689** → content-bounds lane: one oversized item degrades that item only, not the list.
- **Multica #12704** → timeline lane: collapsed system records hidden — one fact, one surface.
- **Multica #12716** → #476 least-privilege family: grants capped at `min(granted, seat-ceiling)`.
- **Multica #12655** → knip row: dead-code gate fails CI (fourth vendor).
- **Multica #12719/#12722/#12675/#12653/#12652** → #487 cost-scales-with-work family.
- **Multica #12697/#12656/#12671/#12677** → pre-registrations (version-bound auth, quick-create recovery, routing-outcome honesty, `login --remote`) — no subject seams yet.
- **Paseo #13335** → G21 row/open #447: durable SQLite subscriptions, `waitingOn` unified ("parentage, messaging, and lifecycle notifications each have one clear owner"), explicit subscribe/unsubscribe/ack, detached watchers. The reference architecture.
- **Paseo #13262** → keyed-creation idempotency family: retry-after-save returns the saved agent.
- **Paseo #13284** → undelivered-prompt honesty: one closed notification naming recipient + reason.
- **Paseo #13321/#13322** → watch completeness: superseded runs show newest-of-each-check; merge-queue removal events.
- **Paseo #13265** → prompt-preflight during compaction (LLM-node law).
- **Paseo #13273** → timeline append to unloaded agents — write path needs no live runtime.
- **Paseo #13212** → reading position under virtualization (F-lane family).
- **Paseo #13300/#13301** → runner-startup honesty: stranded worker statuses named, one-launch MCP sessions.
- **Paseo nightly channel (v0.0.0-nightly)** → WATCH: the release-channel law (stable/nightly separation, the channel a scout/agent can ride).
- **OpenHands #20311** → startup-honesty row: reused-sandbox fallback named, distinct class.
- **OpenHands #20636/#20637** → public-board family: same shared surface for read-only variants.
- **OpenHands #20667** → design lane: `git`-over-hardcoded-paths + lint ratchet.
- **Plane #10563** → **our law HELD, verified**: auth inside the upgrade callback, before the socket opens (kaneo-legacy/src/index.ts:770, :831) — no pre-auth frame window. Residual: authenticated frames uncapped → acceptance line for #478's inventory.
- **Plane #10665** → #478 family: rate-limit responses name the limit and reset; immutable hashed asset URLs.
- **Plane #10489** → 400-not-500 family: unknown filter prefixes 400 with the value.
- **Devin Dec 11** (rest of entry) → reopen-closed-PRs via authenticated connection (resumable-codes family), org-wide draft PRs, Merge-all aggregate action, threat-alert grouping, Adaptive Cards.
- **GitHub Dec 14** → poll→push row (SARIF completion webhook — "without polling the API"); MCP-server supply-chain row (PyPI package firewall).

## INDEX

21 rows re-dated (10 competitor rows + 11 law rows), 3 new: **MCP connection-health brief** (Adopt, from Proposal 1), **admission-recheck brief** (Adopt, from Proposal 2), **outside-in MCP reference** (Watch — Paseo #11988 vs our nascent-live lane). Beat column moved to 2026-12-14 on every touched row; two malformed law rows (runner-startup-honesty, resumable-codes — ring cell missing, dates shifted left) were normalized to the canonical 4-column shape in the same pass.
