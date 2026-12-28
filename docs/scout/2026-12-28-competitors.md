# 2026-12-28 — Scout beat: competitors

**Window:** 2026-12-27T19:11Z → 2026-12-28T19:15Z (~24h; the 12-27 run's data reads ended 19:11Z and its report posted 19:46Z — the anchor covers the read gap).
**Tree:** dev `d2ab3cd6` (scout design #661, 14:42Z) · main `f594918e` (merge of #650, the auth-refusals audit-trail train, 02:29Z — fetched fresh this run; every seam grep pinned there). Worktree `/mnt/deepvault/dev/wt/NEVR-1364`, branch `scout/2026-12-28-competitors` off origin/dev.
**Method:** 11 PR bodies read in full (Paseo 4, Multica 6, Plane 1) + the Paseo v0.23.0 and Multica v0.18.0 release bodies (the v0.18.0 body is the full PR-list changelog); Linear/Cursor/Devin/Cognition/Factory re-rendered in a real browser; ghblog RSS re-parsed; every count, release, and star gh-api-verified at write time.
**Volume:** 166 merged PRs across the PR-visible vendors (Paseo 53, Multica 92, Plane 14 — the entire MCP stack plus OTel, OpenHands 3 — all dependabot, Stellarc 4 — #650 on main, three scout reports on dev). Two stable releases in window: **Paseo v0.23.0** (15:05Z) and **Multica v0.18.0** (09:57Z).

**One-line read:** the confirmation day — every one of the six open contracts pin PRs from the last three days gained a same-window vendor execution (Plane **merged** the 14-part MCP server = X1–X5 release-grade; Multica v0.18.0 **shipped** sub-issue delivery wakeups = G28 released; Paseo's push scoping and per-repo Git queue extend the R and Q lanes; the inbox contracts got their first execution), while two genuinely new laws surfaced: **the platform's self-disclosure to the agent** (Paseo #15320 → G30) and **the settle-seam half of claim honesty** (Paseo #15352 → the claim-delivery amendment). Three ADOPT briefs: **G30**, **R6–R8** (delivery-time visibility), the **claim-delivery amendment**.

## Findings

| Name | What | Version / date | License | Maturity (1–5) | Verdict | Why it matters for Stellarc |
|---|---|---|---|---|---|---|
| Plane | **The 14-part MCP stack MERGED** — #10907–#10917 all merged 18:57:20–29Z as a stacked-base chain onto `preview` (+8,186/−0, 60f for the server PR alone): the X1–X5 brief's precedent went release-grade; plus #9419 OpenTelemetry for the community API, #10868 nightly-scan findings cleared, #10965 dependabot | 64,767★ (+33); v1.5.3 (12-21) stands; pushed 18:57Z | AGPL-3.0 | 3 | **ADOPT (fold: X1–X5 release-grade)** | Yesterday's X1–X5 brief stopped being speculative the day after it was filed — the exposure shape and honesty laws we pinned are now the merged default of the largest AGPL tracker |
| Paseo | **v0.23.0 STABLE** (15:05Z, release body read in full): multiplayer hosts experimental (share a daemon via invite links, owner/collaborator roles, named prompts), multiple accounts per provider, SQLite daemon + paged timelines, expanded Git actions, offline-first dictation; 53 merged PRs incl. **#15320 the platform self-disclosure law**, **#15352 the settle seam**, **#15298 per-account push scoping**, **#15299 the per-repo Git queue**, desktop-launch 10/10, OSC 7501 | 29,111★ (+80) | NOASSERTION | 4 | **ADOPT (2 briefs + 1 amendment; Q fold)** | Two new laws with clean seams at our runner and our (future) delivery lane; the admission-key granularity datapoint for the Q lane |
| Multica | **v0.18.0 SHIPPED 09:57Z** (92 merged PRs in window): **#13871 sub-issue delivery wakeups = the G28 brief released**; #14022 open questions set aside when you put an agent to work (the inbox contracts executed); #13915 a finished run claimed a reused PID (2–3% stale records); #13958 Kiro session ID before the prompt ("we lost 3h44m"); #13890 the equal-timestamp tie-break extended to local-gh sync; #13215 task:progress stays in-process; #13856 record the request credential; two-step verification for everyone #13879 | 62,096★ (+145) | NOASSERTION | 5 | **ADOPT (folds)** | G28 went filed (12-25) → vehicled (#634, 12-26) → released (12-28): the brief→precedent loop now closes in three days; every other line folds into an open row |
| OpenHands | 3 PRs in window, all dependabot (vite 8.4.3→8.4.4, i18next, postcss-prefix-selector) | v1.60.0 (12-24) stands; 96,595★ (+95); pushed 12:03Z | MIT | 4 | **WATCH** | Quiet day |
| Copilot coding agent | Zero RSS items in window — the feed's newest is Dec 26 20:43Z (secret-scanning detectors, already reported) | re-parsed 12-28 | closed | 4 | **WATCH** | Nothing to steal |
| Linear | Changelog re-rendered — 18,112 chars, exactly the 12-27 render's length; newest still Dec 17 (Orbit: Workbench, Linear Code, Review Agent, Signals, Autopilot, Documents); quiet day 11 | re-rendered 12-28 | closed | 5 | **WATCH** | The Orbit thesis-validation datapoint stands unextended |
| Cursor | Newest still Dec 7 — Grok Build multiplayer agents; quiet day 21; the "Cursor is now Grok Build" banner stands | re-rendered 12-28 | closed | 5 | **WATCH** | Nothing to steal |
| Devin | Docs release-notes newest still Dec 23 (Opus 5.6, direct upload, click-to-load previews, load-on-demand history); Cognition's blog newest still 12-16 (Zellic/V12); quiet day 5 | re-rendered 12-28 | closed | 4 | **WATCH** | Nothing in window |
| Factory | News route re-probed — newest still Dec 23 (Composite); "Latest Release: WORKSTREAMS" banner stands; no new entries in window; quiet day 3 on the reinstated probe | re-rendered 12-28 | closed | 4 | **WATCH (probe holds)** | The 12-27 correction stands; nothing new to fold |
| Huly | Dark day 49 — pushed_at still frozen at 2026-11-09T14:14:12Z; releases frozen since July | 28,399★ (+6) | EPL-2.0 | 2 | **REJECT (stands)** | No agent story |

### Plane — the 14-part MCP stack merged (X1–X5 goes release-grade)

Zero merged yesterday, fourteen merged today: the whole `feat/mcp-01…14` chain landed at 18:57:20–29Z (stacked bases — #10907 to `preview`, each later PR onto the branch before it). From #10907's body, read in full (the server PR, +8,186/−0, 60 files):

- **The X-laws survived review and shipped as pinned.** One tool per resource, each taking an `action`; "a tool is a declaration (`toolkit/spec.py`) that the runtime turns into the schema, the validation and the dispatch" (X1). The routes in `apps/api/plane/api/urls` remain its only contract (X2). A rejected key 401 / missing slug 400 / unreachable Plane 503, concurrent calls share one auth question, **"a redirect is never followed (the key would go with it)"**, and "an error is logged as its kind and, when Plane answered, its HTTP status, never its text or the values a caller sent" (X3). "A tool refuses a call by returning a sentence; registration hands that to the client as an MCP tool error (`isError: true`), so a client does not read a refusal as success" (X4, now with the wire-level shape).
- **The parity gate is the merge's best idea:** "one that touches `apps/api/plane/api/urls/**` now also runs the MCP tests, and removing or changing a public route a tool calls fails them" — route drift breaks the exposure's CI before it breaks a client. X2's "tests check every action against the real route table" is enforced by the repo's own PR pipeline.
- **The Proof section ran the stack against reality:** "an MCP client ran all 82 actions against a real Plane API built from current `preview`, plus 55 probes of the two rounds of review fixes… The server's log from those runs, with payload logging off, held no argument values and none of Plane's error text. Claude Code and Codex CLI drove it over HTTP and stdio."
- Also in window: **#9419 OpenTelemetry for the community API** (the observability lane gets its open-source vendor) and #10868 (the 2026-12-23 nightly scan findings cleared — the supply-chain sweep continues past the MCP train).

Yesterday's Proposal 1 (X1–X5) is now vehicled as open pin PR **#655 (NEVR-1344)**; the brief's precedent shipped the same day it was filed. No new brief needed — the fold advances the row.

### Paseo — v0.23.0 and the two new laws

The stable release (15:05Z) plus 53 merged PRs. Headliners read from the release body: **multiplayer hosts (experimental)** — share a daemon with your team via invite links, owner and collaborator roles, avatars, and **named prompts so everyone sees who asked what**; multiple accounts per provider (work and personal side by side, separate usage cards); the SQLite daemon with paged timelines ("open massive chats in milliseconds"); `libghostty-vt` terminals; offline-first dictation; the 190-language WASM highlighter. The two laws this run briefs, both PR bodies read in full:

- **#15320 (`default-system-prompt 1/2`): the platform self-disclosure law.** "A host can now tell its agents that they are running in Paseo: that replies render Markdown with Mermaid diagrams and images, and which Paseo tools they have." The load-bearing rules: **"The prompt only names tools the agent can actually call"** — orchestration and browser sentences drop when the group is off or the provider cannot take Paseo tools, because **"tool registration and the prompt use the same eligibility check"**; "the prompt has to be composed after tool delivery is resolved"; it is **off by default**, set with `daemon.defaultSystemPrompt`, reloadable without restarting running agents; and **"neither is saved with the agent or shown in agent projections"** — wire-only. Internal agents and history-only opens don't get it. Listed in the release notes as an Added headliner. This is today's **Proposal 1 (G30)**.
- **#15352 (Keep queued messages claimed while a timed-out turn start settles): the settle seam.** "A follow-up message could run an earlier prompt twice. The queue returned a batch to the held list after waiting 120 seconds, even when the provider later acknowledged that exact start. A direct prompt reopened the list and sent the batch again." The fix: release the recipient lane at the deadline and **keep the original batch claimed**; **complete its receipt when the original start resolves**; **return a refused start to the held queue**; **ignore late settlements after the recipient is cleared or the daemon closes**. Exactly-once dispatch at the acknowledgment-timeout seam — today's **Proposal 3** (the amendment to the standing claim-delivery brief).

Two more bodies read in full, both folds: **#15298** (push notifications only to people who can open the agent — the delivery half of visibility; today's **Proposal 2 (R6–R8)** extends our open redaction contracts with it) and **#15299** (per-repo Git-op queue — "linked worktrees share refs and locks, which makes **the Git common directory the unit that takes turns**"; "a write that cannot start within 30 s fails… and never runs later"; reads stay outside the queue; background fetch never prompts — `BatchMode=yes`, `credential.interactive=false` — because "a background fetch has nobody to answer a prompt": the Q lane's admission-key granularity datapoint). Also: #15306 expiry on saved device sign-ins, #15307 older clients keep sign-in messages from newer hosts, the desktop-launch 10/10 perf series (managed daemon from Electron main, Node compile cache, lazy provider SDKs, V8 code cache via `react-native-gpui`), OSC 7501 terminal status with bundled `conpty.dll`, and #15306/#15320-adjacent auth hardening in the release's Security section.

### Multica — v0.18.0: G28 ships, and the confirmation set

**The G28 brief released.** v0.18.0 (09:57Z) ships #13871 (MUL-11217, merged 12-25, +3,566/−409, 120 files — the PR the 12-25 brief was filed from): the parent wakes **once per round, when nobody is working on any sub-issue any more**; "After all are delivered" is the new default (`in_review` = delivered — done stays human; `blocked`/failed = "stopped, reported as not delivered"); the wake lists every sub-issue **with its outcome and whether it changed**; triggers record sub-issue events **in the same transaction**; **"if a notification is lost, a scheduled recheck picks the wake up"**; and while the parent's agent has a run going, both wait and go out **as one wake**. Our pin PR #634 (NEVR-1321) is open — the brief went filed (12-25) → vehicled (12-26) → released (12-28).

The rest of the window, all bodies read in full, every line a fold into an open row:

- **#14022 (MUL-12436):** a comment that starts an agent sets the author's open questions on that issue aside — the Inbox row follows the latest request, the question stays answerable with an unanswered-count mark, "the question is never archived by this." **The inbox-contracts brief (#585) executed at its first vendor.**
- **#13915 (MUL-12340):** on macOS, "when a followed process exited, the tracker removed its record only if the process already read as gone. macOS reports the exit slightly before that" — measured **2–3% of records left behind**, and a reused PID then let a finished run claim another run's environment job and kill it. The fix: trust the exit report, re-watch to distinguish a newer same-PID process, and keep **exact identity (PID + start time)**. The T-lane's lineage law (open #573).
- **#13958 (MUL-12376):** the Kiro backend returned its session ID only in the final result, so "a daemon shutdown mid-run left nothing to resume… **We lost 3h44m of work on one run this way**." Fix: "send the session ID on a running status message just before `session/prompt`, the same point the Hermes backend uses" — with the nuance that an ID saved before model selection could not be withdrawn if setup then failed. **Our construction already satisfies the law**: `session_new → onStart(nativeSessionId) → prompt` (runner.ts at main `f594918e`).
- **#13890 (MUL-12346):** the equal-timestamp merge-wins tie-break (the 12-26 law, #13178 on the webhook path) extended to `UpsertLocalGitHubPullRequest` — "an equal `pr_updated_at` updates only when the stored PR is not `merged`, or the incoming PR is `merged`." Third instance of the stale-write-never-wins law.
- **#13215 (MUL-11619):** `task:progress` had **zero external consumers** yet paid marshaling, Redis relay, WS fanout, private-project audience lookups, and per-connection membership checks — "an event with no external consumer never leaves the process" is now the named rule (`internalOnlyEvents`).
- **#13856 (MUL-10297):** resolve the client address once and **record the request credential** — pairs with our own #650 landing on main the same day (sign-ins and refused tokens in the audit trail). And #13879: two-step verification turned on for everyone.

### The quiet block

**OpenHands** — v1.60.0 (12-24) stands; three dependabot PRs. **Copilot** — zero RSS items in window (feed newest Dec 26 20:43Z, already reported). **Linear** — re-rendered at exactly the 12-27 read's 18,112 chars; newest still Dec 17; quiet day 11. **Cursor** — newest still Dec 7; quiet day 21. **Devin** — docs newest still Dec 23; Cognition blog newest still 12-16; quiet day 5. **Factory** — news page newest still Dec 23 (Composite); quiet day 3 on the reinstated probe. **Huly** — dark day 49 (pushed_at unchanged at 2026-11-09T14:14:12Z; 28,399★ at `hcengineering/platform`).

### Stellarc's own window (context for the briefs)

Four merged PRs: **#650 on main** (02:29Z — the auth-refusals train's last leg: sign-ins and refused tokens in the audit trail, repeats counted; "a count is of the refusal that was written, for its minute"; "a page that fails is no refusal"; "a lost task stays lost when a later upload fails otherwise"; "a failed transcript upload does not stop the ones after it") and three scout reports on dev (#654 competitors 12-27, #658 libraries 12-28, #661 design 12-28). **Yesterday's three briefs are all vehicled already**: X1–X5 → #655 (NEVR-1344), G29 → #657 (NEVR-1345), Q1–Q4 → #656 (NEVR-1346) — all open. The contracts train now holds nine open pin PRs (#631, #632, #634, #646, #647, #655, #656, #657 and the older #573/#584/#585); the brief→pin loop held at one day, and three of the six most recent briefs got their vendor execution inside the same window.

## Proposals

### Proposal 1 (ADOPT) — G30: the platform self-disclosure law

**Precedent (body read in full, this window):** Paseo #15320 (`daemon.defaultSystemPrompt`, shipped in v0.23.0) — "A host can now tell its agents that they are running in Paseo: that replies render Markdown with Mermaid diagrams and images, and which Paseo tools they have."

**The law:**
1. **G30 — the platform may tell the agent where it runs, and the disclosure is composed from the same resolved capability set the session already carries.** The prompt names only what the run actually has — an MCP server the resolved session config does not carry is never named; tool delivery and the disclosure share one eligibility check, so the disclosure is composed after capability resolution, before the first prompt.
2. **The disclosure is wire-only.** It rides the seed like the resume digest — never the recorded transcript, never the agent record, never projections. A replayed attempt re-receives it fresh; nothing persisted carries it.
3. **Off by default, org/workspace-scoped, and forward-only:** a change applies to the next session — it never rewrites a running one, and internal/history-only paths never receive it.

**Seam (grep-verified at main `f594918e`):** zero self-disclosure surface — `markdown|mermaid|self-disclosure|defaultSystemPrompt|you are running` across `apps/stellarc-node/src` and `packages/agents/src` = 0 hits. Both halves the law composes onto already exist: the seed composition with its wire-vs-recorded split (`seed[]` vs `recorded[]` at runner.ts — the resume digest is already wire-only by the NEVR-415 rework rule) and the resolved capability source (`task.agent.mcpServers` mapped into the `session_new` config, runner.ts:637–646). An agent running in Stellarc today is never told its replies render as Markdown on the issue, or which MCP servers the run carries.

**Vehicle:** pin G30 into §G of `docs/design/agent-view-lifecycle-contracts.md` after G29 (open #657; G28's #634 ahead) — numeric order, rebase never renumber; base `main`, docs-only PR behind the open contracts train.

**Pre-registered regression plays:** (a) a disclosure sentence naming a server the resolved session config does not carry fails a fixture test; (b) the disclosure never appears in `agent_task_item` rows or agent projections; (c) an agent record saved before the setting changed never carries the old sentence.

### Proposal 2 (ADOPT) — R6–R8: the delivery half of visibility

**Precedent (body read in full, this window):** Paseo #15298 (shipped in v0.23.0's Security section: "Scoped mobile push notifications per account so shared hosts only notify people with access to that agent") — "the daemon stored push tokens without the login that registered them, so it had nothing to check when an event happened… Now every token keeps the login that registered it, and the daemon judges that login again for every push. **It has to be judged at that moment and not at registration, because a phone can be offline for up to 48 hours while accounts, passwords and scopes change.**" A session that acts for another one "is limited by both sessions." An unread finish "counts as announced to an account only when a client was told or one of its phones was allowed to know. **A refused or failed check does not use it up.**"

**The law (extends the open redaction contracts #631, R1–R5, with the delivery side):**
1. **R6 — a stored delivery target records the credential that registered it.** A push token, webhook target, or email address carries the server-observed session/credential that registered it — never client-claimed identity.
2. **R7 — access is re-judged at delivery, per recipient, at the moment of send.** The check is the same one an open connection would face; revocation, eviction, password epoch, and scope changes apply to targets that were offline when they happened. A refused or failed check delivers nothing.
3. **R8 — announce accounting is per recipient.** An announce-once budget is consumed only by a delivery that was allowed to know; a refused or failed check does not consume it.

**Seam (grep-verified at main `f594918e`):** no notification-delivery surface in the v4 tree — `notification` hits are the ACP `session/update` folding in the node (runner.ts:86, :471) and the legacy `apps/stellarc-ui` unread-count/preference fixtures; no push, webhook, or email delivery path exists. Pre-registered before the surface is born (the F4/F5/F6 pattern), extending R1–R5's read-side redaction with the write-side delivery law.

**Vehicle:** extend `docs/design/redaction-contracts.md` with R6–R8 as a rider queued behind open #631 (rebase, never renumber); base `main`, docs-only.

**Pre-registered regression plays:** (a) a revoked account's stored target receives nothing at send time; (b) a delivery refused by the access check does not consume the announce budget; (c) a client-claimed identity on a registration is overwritten by the server's own session fact.

### Proposal 3 (ADOPT) — amendment: the claim-delivery settle seam

**Precedent (body read in full, this window):** Paseo #15352 — "A follow-up message could run an earlier prompt twice. The queue returned a batch to the held list after waiting 120 seconds, **even when the provider later acknowledged that exact start**. A direct prompt reopened the list and sent the batch again."

**The amendment to the standing 12-05 claim-delivery honesty brief (the held-`task_ids` redelivery law):**
1. **A deadline releases the lane, never the claim.** Work whose acknowledgment timed out stays claimed while the original start may still settle; the timeout expires the wait, not the admission.
2. **The receipt completes when the original start resolves** — success or refusal; only a refusal returns the work to the queue.
3. **Late settlements after the holder is cleared are ignored**, never re-dispatched.

**Seam (grep-verified at main `f594918e`):** the claim side stands as the 12-05 brief recorded it, now at main's line numbers — `claimOnce` commits `status='claimed', attempt=attempt+1, lease_until=now()+leaseMs` inside the claim transaction (store.ts:1399–1449) before the node receives anything; `DEFAULT_LEASE_MS = 60_000` (store.ts:41); `reapExpired → releaseTask` requeues on lease expiry (store.ts:1376–1390, :876). The workspace half of the law already holds in our node: the prep-phase heartbeat runs at `lease/3` cadence **during** `ensureWorkspace` and aborts on "Another attempt has the task: stop preparing for this one" (main.ts:161–186), so a slow workspace prep cannot double-prepare. The uncovered half is the start/settle seam itself: `tasks/{id}/start`'s response can be lost after the plane processed it, and the amendment's acceptance lines pin the invariant the generation fence enforces — every write a superseded attempt can still make (start, items, finish) is rejected at the fence, never merged.

**Vehicle:** the amendment rides the standing brief's future vehicle (the claim-delivery brief is filed, un-vehicled); acceptance lines as above plus the regression plays.

**Pre-registered regression plays:** (a) a start whose response is lost, with the plane having processed it, is never dispatched again while the original settles; (b) a late finish/upload from a superseded generation is rejected at the fence, never merged; (c) a refused start alone returns the work to the queue with no attempt burn.

## Fold pack

- Plane #10907–#10917 merged → the **X1–X5 row** (release-grade; the CI route gate is X2 executed; `isError` refusals are X4's wire shape).
- Multica v0.18.0 #13871 → the **G28 row** (open #634): released — filed 12-25, vehicled 12-26, shipped 12-28.
- Multica #14022 → the **inbox-contracts row** (open #585): first vendor execution.
- Paseo #15299 → the **Q1–Q4 row** (open #656): the admission key is the Git common directory; 30 s bounded wait; never-defers; reads unqueued; background never prompts.
- Paseo #15298 → the **R1–R5 row** (open #631) + today's R6–R8 brief.
- Multica #13915 → the **T-lane row** (open #573): process identity is (pid, start time); exit reports trusted over liveness polls; stale records never adopt newer processes.
- Multica #13958 → the **startup-honesty row** and the claim-delivery row: our `onStart`-before-prompt construction satisfies the law (runner.ts: session_new → onStart → prompt).
- Multica #13215 → the **live-status row**: an event kind with no external consumer never leaves the process (zero v4 broadcast surface; the only WS in the tree is the legacy kaneo.ts:88 shutdown).
- Multica #13890 → the **ordering-law row** (row 55): third instance — the tie-break guard extended to local-gh sync.
- Multica #13856 (record the request credential) + #13879 (two-step verification for everyone) → the auth lane beside our #650.
- Paseo v0.23.0 multiplayer hosts (named prompts, invite links, owner/collaborator roles) → the delegation/multiplayer watch lane.
- Paseo #15306 (expiry on saved device sign-ins) + #15307 (older clients keep sign-in messages from newer hosts) → the auth lane fold.
- Paseo #15059 (Parakeet dictation downloads) → the voice row.
- Plane #9419 (OTel for the community API) → the observability watch line.
- Copilot's zero-item day → the Copilot row only.

## INDEX changes

Ten vendor rows re-dated to 12-28 (Linear, Plane, Multica, Paseo, OpenHands, Copilot, Cursor, Devin, Huly, Factory); three standing brief rows advanced to vehicled-release (X1–X5 → merged precedent + #655, G29 → #657, Q1–Q4 → #656); G28 advanced to released; six fold rows extended (claim-delivery, ordering-law, startup honesty, live-status, T-lane, redaction, inbox); two new rows appended (G30, R6–R8 — ADOPT briefs).

## Verification

- **Counts gh-api-verified at write time (~19:10Z):** Paseo 53 window-merged PRs (pulls-list, three pages, unique numbers), Multica 92, Plane 14 (#9419, #10868, #10965 + the eleven #10907–#10917), OpenHands 3 (all dependabot), Stellarc 4 (#650 main + #654/#658/#661 dev); 11 PR bodies read in full.
- **Releases verified:** Paseo v0.23.0 (12-28 15:05:12Z, body read in full incl. the Breaking/Security/Added sections) + v0.23.1-nightly.20261228.1 (17:43Z); Multica v0.18.0 (12-28 09:57:49Z, body = changelog PR list, #14065 merged 09:30Z); OpenHands v1.60.0 (12-24) stands; Plane v1.5.3 (12-21) stands.
- **Stars/licenses verified:** Multica 62,096★ NOASSERTION; Paseo 29,111★ NOASSERTION; OpenHands 96,595★ MIT; Plane 64,767★ AGPL-3.0; Huly 28,399★ EPL-2.0 at `hcengineering/platform` (pushed_at unchanged at 2026-11-09T14:14:12Z — dark day 49).
- **Seams grep-verified at main `f594918e`:** self-disclosure = 0 hits (`markdown|mermaid|self-disclosure|defaultSystemPrompt|you are running` over `apps/stellarc-node/src` + `packages/agents/src`); the seed/recorded split + `mcpServers`-into-`session_new` at runner.ts; `claimOnce`/`DEFAULT_LEASE_MS`/`reapExpired`/`releaseTask` at store.ts:1399/:41/:1376/:876; the prep heartbeat at main.ts:161–186; notification-delivery = 0 hits in the v4 tree (ACP `session/update` folding + legacy stellarc-ui fixtures only); v4 broadcast = 0 hits (legacy kaneo.ts:88 only).
- **Changelogs:** Linear re-rendered in a real browser (18,112 chars — the 12-27 render's exact length; newest still Dec 17); Cursor re-rendered (newest Dec 7; "Cursor is now Grok Build" banner stands); Devin docs re-rendered (newest still Dec 23); Cognition's blog re-rendered (newest still 12-16); ghblog RSS re-parsed (zero window items; feed newest Dec 26 20:43Z); Factory news + product pages re-rendered (newest still Dec 23; WORKSTREAMS banner).
- **Branch:** `scout/2026-12-28-competitors` at `d2ab3cd6` (origin/dev head), this report plus the INDEX rows are the only changes.
