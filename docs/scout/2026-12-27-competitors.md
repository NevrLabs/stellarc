# 2026-12-27 — Scout beat: competitors

**Window:** 2026-12-26T19:15Z → 2026-12-27T19:11Z (~24h; the 12-26 run's data reads ended 19:15Z and its report posted 19:36Z — the anchor covers the read gap).
**Tree:** dev `35a6c74f` (scout design #653, 13:37Z) · main `369df69f` (merge of #651, the heartbeat permission fix — fetched fresh this run; every seam grep pinned there). Worktree `/mnt/deepvault/dev/wt/NEVR-1342`, branch `scout/2026-12-27-competitors` off origin/dev.
**Method:** 9 PR bodies read in full (Plane 3, Multica 3, Paseo 3) + the Factory WORKSTREAMS product page and the Composite acquisition post read in full + the Paseo nightly release body; Linear/Cursor/Devin/Cognition re-rendered in a real browser; ghblog RSS re-parsed; every count, release, and star gh-api-verified at write time.
**Volume:** 97 merged PRs across the PR-visible vendors (Paseo 74, OpenHands 9 — all dependabot, Multica 6, Stellarc 8, Plane 0 merged but 14 MCP PRs open with the branch stack pushed today at 12:01Z).

**One-line read:** a correction and a convergence — **Factory's news page was never dead: WORKSTREAMS is a shipped agent-native multiplayer tracker** (waiting-on-you lanes with ages, done-when lines, per-workstream autonomy — the 12-25 REJECT killed the repo/npm/feed route, not this one); **Plane opened a 14-part MCP server for Community Edition** (15 tools / 82 actions, resource-action shaped, deploy surfaces and all); **Paseo pinned the admission law** (concurrency + pace per step, decided in the same write that marks the attempt running). Plus a Huly slug correction: the bare `huly` slug 404s — the monorepo is `hcengineering/platform`, dark day 48. Three ADOPT briefs: **X1–X5** (tracker-exposure contracts), **G29** (goal-scoped autonomy dial), **Q1–Q4** (run admission).

## Findings

| Name | What | Version / date | License | Maturity (1–5) | Verdict | Why it matters for Stellarc |
|---|---|---|---|---|---|---|
| Factory Workstreams | The agent-native multiplayer tracker, shipped: workstreams run "for days, weeks, and even months" toward an outcome; Northstar goal with `plan.md` and a done-when line; named human watcher; Medium Autonomy + Auto Model as separate dials; Waiting-on-you lane with ages ("Droid is waiting on you — 4m"); In review with PR links; outcome templates; live-signal task creation; agents on own cloud computers. Composite acquired (computer use, Dec 23), AutoComputer (Dec 21), Autoresearch (Dec 17) | product page read 12-27; Composite 12-23; Autoresearch 12-17 | closed | 4 | **WATCH (probe reinstated; fold-set)** | The fourth vendor on Stellarc's exact thesis and the closest to full shape; the differentiator stands — their hosted fleet vs ADR 0011 BYO-agent |
| Plane | The 14-part MCP server for Community Edition, all open (#10907–#10920), branch stack `feat/mcp-01…14` pushed 12-27 12:01Z: standalone FastMCP/uv app (stdio + streamable HTTP), 15 tools / 82 actions, one tool per resource each taking an action, public `/api/v1/` as the only contract, key-auth honesty, deploy surfaces (compose / image+CI / CLI / all-in-one `MCP_ENABLED=1`); 0 merged in window; v1.5.3 stands | 64,734★ (+31); pushed 12:01Z | AGPL-3.0 | 3 | **ADOPT (1 brief: X1–X5)** | The AGPL tracker's answer to the MCP convergence — the shape and honesty laws to steal for our v4 exposure |
| Paseo | 74 merged PRs: step-limits 1/2 (concurrency + pace per step, admission in the same write that marks the attempt running, waiting mints no credentials), agent-tool duration grammar (CLI parser shared, 278 MCP tests), `logs --since` bounded (backward-then-forward), relay-controls 4/4, phone-switch w3b/w4/w4b perf, dnd 5/10 + 7/10, dictation-decoupling 13/13, antigravity 2/2, camera in the composer, SF Symbols icon module; v0.22.5-nightly.20261226.1 | nightly 12-26 22:54Z; 29,031★ (+63) | NOASSERTION | 4 | **ADOPT (1 brief: Q1–Q4)** | The admission law is engine-side and exact; the duration grammar completes the TI lane's tool half |
| Multica | Read-economy day 2: queued-task expiry as one global scheduler job ("SKIP LOCKED prevents duplicate writes between replicas, not duplicate reads"), unread-run last comment by partial index, drag-issues-with-undo ("undo restores only what the move changed"); no release | 6 PRs; 61,951★ (+78) | NOASSERTION | 5 | **ADOPT (folds)** | Every line folds: read-economy, the undo-scope law (B15), the coordinated-sweep pattern (Q2's companion) |
| OpenHands | v1.60.0 stands; 9 PRs in window, every one a dependabot bump (i18next, oxlint, eslint, tanstack, react-router, testing, posthog, create-github-app-token) | 96,500★ (+75); pushed 12:03Z | MIT | 4 | **WATCH** | Quiet day |
| Copilot coding agent | One RSS item in window — secret-scanning detectors (Anthropic, Baseten), Dec 26 20:43Z; not agent-grade | re-parsed 12-27 | closed | 4 | **WATCH** | Nothing to steal |
| Linear | Changelog re-rendered — 18,112 chars, the 12-26 render's exact length; newest still Dec 17 (Orbit: Workbench, Linear Code, Review Agent, Signals, Autopilot, Documents); quiet day 10 | re-rendered 12-27 | closed | 5 | **WATCH** | The Orbit thesis-validation datapoint stands unextended |
| Cursor | Newest still Dec 7 — Grok Build multiplayer agents (team-owned service accounts, per-user auth/attribution/billing, in-thread permissions); quiet day 20 | re-fetched 12-27 | closed | 5 | **WATCH** | Nothing to steal |
| Devin | Docs release-notes newest still Dec 23 (Opus 5.6, direct upload, click-to-load previews, load-on-demand history); Cognition's blog newest still 12-16 (Zellic/V12); quiet day 4 | re-parsed 12-27 | closed | 4 | **WATCH** | Nothing in window |
| Huly | Dark day 48 — pushed_at still 2026-11-09T14:14:12Z, 28,389→28,393★; a slug correction: the bare `hcengineering/huly` 404s and npm's repository field points at the unrelated 8★ `huly.core` — the row's `hcengineering/platform` slug re-verified as the real monorepo (EPL-2.0, "All-in-One Project Management Platform", org-listing-verified) | — | EPL-2.0 | 2 | **REJECT (stands; slug law echo)** | No agent story; never guess a slug — resolve from the org listing |

### Factory — the correction, and what Workstreams actually is

The 12-25 run REJECTed Factory as "dead as an intel source" — but the route it killed was the OSS repo (144★, pushed 12-16), npm, and an empty blog feed. The company's news page was never probed, and it is alive; this run read it and the WORKSTREAMS product page in full. Correction recorded, verdict back to WATCH with the news-page probe.

What shipped there (all pre-window, none of it ever reported because the route was retired):

- **WORKSTREAMS** (the site's "Latest Release"; Autoresearch was already "in Factory Workstreams" on Dec 17, so live by then): "Multiplayer cloud agents for your entire team that run continuously towards an outcome for days, weeks, and even months." The surface, verbatim from the page — a workstream list with icon, title, and elapsed age ("Migrate to Billing v2 — 5d"); a **Northstar** goal carrying `plan.md` / `backfill-report.md`; the goal text ending in **"Done when the retry test passes in staging"**; a named human watcher ("Priya Shah — I'll watch the staging dashboard for duplicates") with a question ("What's left before cutover?") and suggested actions; **"Medium Autonomy"** and **"Auto Model"** as separate per-workstream dials; a task board whose first lane is **"Waiting on you — 2 — TASK-21 … Droid is waiting on you — 4m"**, then In review (20, with PR links and ages), In progress, To do, Done, Canceled; templates by outcome (Vulnerability Discovery & Remediation, Migration, Automated Research & Discovery, Core Engineering); "Agents continuously ingest alerts, bugs, and customer issues, turning them into scoped tasks without waiting for a prompt"; every agent on its own cloud computer, web or desktop; your models, repos, skills, MCP servers, hooks, AGENTS.md.
- **Composite acquired (Dec 23)** — computer use for Droids: ~70% of the tools security teams use have no API; Composite built a harness that clicks and types in those applications; "as useful in the applications where engineers find problems as they are in the codebases where engineers fix them."
- **AutoComputer acquired (Dec 21)** — "sovereign intelligence infrastructure" for autonomous software engineering. **Autoresearch (Dec 17)** — the multi-agent optimizer inside Workstreams: sets a goal and a metric, tests hypotheses in parallel, verifies every result, stops at the goal or the budget; "found a new bound on a 15-year-old math problem and cut Droid's turn error rate by over 60%." **FEII (Dec 8)** — the enterprise eval index. **$200M at $5B (Sep 15)** for scale context.

This is the fourth vendor shipping Stellarc's thesis (after Linear Orbit, Multica, alma) and the closest to the full shape: the attention lane with ages, the review gate, the acceptance line, the autonomy dial. The differentiator left standing is the one we hold by design — Factory's agents are theirs (model-agnostic but Factory-hosted, "one governed path to production"); Stellarc's are yours (ADR 0011 BYO-agent over ACP).

### Plane — the 14-part MCP server train (all open, pushed today)

Zero merged PRs in window, but the `feat/mcp-01…14` branch stack was pushed at 12:01Z today and all 14 PRs sit open (#10907–#10920). From the bodies read in full:

- **#10907 (the server):** `apps/mcp` — a standalone Python project (FastMCP, uv) outside the pnpm workspace; a client connects over **stdio or streamable HTTP** with a Plane API key and a workspace slug; it calls the **public `/api/v1/` API over HTTP with its own small client and no SDK — "the routes in `apps/api/plane/api/urls` are its only contract."** One tool per resource, each taking an `action`; "a tool is a declaration (`toolkit/spec.py`) that the runtime turns into the schema, the validation and the dispatch." The key is checked and cached (a rejected key 401, a missing slug 400, an unreachable Plane 503); requests arriving together share one question; **"a redirect is never followed (the key would go with it)"**; and "an error is logged as its kind and, when Plane answered, its HTTP status, never its text or the values a caller sent."
- **#10916 (intake + sticky — "This completes the tool set: 15 tools, 82 actions"):** `intake` and `sticky` tools with `list/retrieve/create/update/delete`; "a triage decision (accept, decline, snooze) is a `status` on `update`"; "`intake delete` also deletes the work item itself unless it was accepted"; tests check every action against the real route table.
- **#10920 (all-in-one image):** `MCP_ENABLED=1`, the bundled proxy routes `/mcp/http/*` to it, and "with MCP off the supervisor program starts once and exits 0, which supervisor treats as expected; it is not a crash loop."
- The middle of the stack, one PR each: project+member, state+label, work item, work item comment, work item link/relation/activity, attachments + description images, cycle, module — then compose (#10917), image build + CI (#10918), CLI install (#10919), AIO (#10920).

Every tracker in the set now exposes MCP: Linear (team-scoped, Dec 3), Multica (gateway + apps), Paseo (the agent endpoint itself — 278 MCP-server tests in #15182), Plane (15 tools / 82 actions). Stellarc's legacy surface already carries 32 tools; the convergence argument is the *shape* and the *honesty* of the exposure, not whether to have one. Proposal 1 pins it.

### Paseo — the admission day

74 merged PRs (down from the record 145). The law-grade center:

- **#15221 (step-limits 1/2, body read in full):** a workflow can start many runs at once and "nothing stops them from all reaching the same step together. When that step drives something scarce, such as a test device or a rate limited API, the runs collide." An agent or integration step now declares `concurrency: 1` and `pace: 5 / 1h`; a run over a limit **waits at the step, "with no credential minted and nothing launched"**; and **"the store decides admission in the same write that marks the attempt running, because a check in the engine would let two callers take the last place."** Released as `@getpaseo/workflows` 0.4.0, inert on main until Hub adopts it.
- **#15182 (agent tools understand days in durations):** tools used to ignore the day in `1d12h` and reject `5d`; they now use the CLI duration parser; both reject malformed input; a 36-hour expiry works, and a legacy `every` update for it "fails before writing because five-field cron cannot express it" — all 278 MCP-server and shared tests. The tool-side grammar shares the CLI's parser, and what cron cannot express is refused before any write.
- **#15250 (`logs --since` bounded):** `--since` downloaded the whole chat (~10s on a 1 GB chat); it now "reads backward until a whole page is older than `--since`, then reads forward from that page"; rows from both reads "are merged by position, so each prints once and in order" — a tool call that started before the cutoff and finished after it still prints, in its place.

Also in window: relay-controls 4/4 (live relay status, `setRelayConfig` SDK, the server cog), phone-switch w3b/w4/w4b perf (two-stage stream scroll reserve, viewport-clip of long Android Markdown draws, render-phase keyed-state elimination, compact Explorer mounted on demand), dnd 5/10 + 7/10 (one Sortable engine replacing per-surface drag), dictation-decoupling 13/13 (dictation survives a workspace switch), antigravity agy 2/2 (the Antigravity CLI usage path), the composer takes a photo on iOS and Android, a unified Icon module with native SF Symbols, "switch a chat's provider without sending a prompt," "revalidate the target before switching branches," and `v0.22.5-nightly.20261226.1` (22:54Z — release body read; the GPUI-native experimental preview ships in Assets).

### Multica — read-economy day 2

Six merged PRs, no release (v0.17.4 stands). Three bodies read in full:

- **#13983:** queued-task expiry ran on every replica every 30 seconds with no coordination — "SKIP LOCKED prevents duplicate writes between replicas, not duplicate reads." Now one global scheduler job (the pattern #12719 set), bounded runs, 3,000-task drain capacity per pass.
- **#13984:** the unread sidebar lookup read every comment of an issue to find the last one the unread run left (the index that exists covered only unsettled recovery comments); a partial index `comment(source_task_id) WHERE source_task_id IS NOT NULL`, built `CONCURRENTLY`, makes the cost depend on the run's comments, not the discussion's length.
- **#13982:** drag an issue onto another project in the sidebar — with the undo law: **"Undo restores only what the move changed"** (the project, plus what the target's workflow reassigned); "if someone edited the issue after the move, undo is refused with a message and their edit is kept"; "a move never builds on outdated data."

Plus #13996 (decorative sparkles removed from default surfaces), #13922 (locale test consolidation), #13956 (CLI docs sync for the comment pagination window).

### The quiet block

**OpenHands** — v1.60.0 (12-24 11:55Z) stands; nine PRs in window, all dependabot. **Copilot** — one RSS item in window (Dec 26 20:43Z, secret-scanning detectors; not agent-grade). **Linear** — re-rendered at exactly the 12-26 read's 18,112 chars; newest still Dec 17; quiet day 10. **Cursor** — newest still Dec 7; quiet day 20. **Devin** — docs newest still Dec 23; Cognition's blog newest still 12-16; quiet day 4. **Huly** — dark day 48 (pushed_at unchanged at 2026-11-09T14:14:12Z; 28,393★ at `hcengineering/platform`), with a slug-probe correction: the bare `hcengineering/huly` 404s and npm's repository field points at the unrelated 8★ `huly.core` — the org listing is the resolver, and the row's `platform` slug is right.

### Stellarc's own window (context for the briefs)

Eight merged PRs: the auth-orgs train continues on main (#641 organizations, #642 one Stellarc Auth binding for Gateway and server, #645 people come in by invitation, #649 "an app's list of permissions only adds, and grants name registered ones") and **#651 "a lost heartbeat reply no longer loses the permission answer"** — the G-lane class landing in the node runner; #650 (sign-ins and refused tokens in the audit trail) is open. Scout reports #644 (competitors), #652 (cross-platform), #653 (design). Yesterday's two briefs are already vehicled: B16 → **NEVR-1332, pin PR #646 open**; C12 → **NEVR-1333, pin PR #647 open**; the 12-25 briefs ride #631 (redaction), #632 (B15), #634 (G28) — all verified open this run. The brief→pin loop holds at roughly one day.

## Proposals

### Proposal 1 (ADOPT) — X1–X5: the tracker-exposure contracts

**Precedents (bodies read in full, this window):** Plane #10907, #10916, #10920; Linear's Dec 3 team-scoped MCP (standing row); Paseo #15182 (the 278-test agent MCP endpoint).

**The law — the tracker's MCP exposure:**
1. **X1 — the registry is flat by design.** One tool per resource, actions named within it; a tool is one declaration the runtime turns into the schema, the validation, and the dispatch. Tool count stays flat as actions grow (Plane: 15 tools / 82 actions; our legacy surface: 32 verb-shaped tools for ~8 resources — `assign_task`, `list_tasks`, `move_task`…).
2. **X2 — routes are the only contract.** The exposure calls the public HTTP API and nothing else; tests check every action against the real route table, so the parity gate covers the exposure for free.
3. **X3 — key-auth honesty.** A rejected key is cached as rejected; concurrent calls share one auth question; a redirect is never followed — the key would ride it; errors are logged by kind and HTTP status, never by text or caller values.
4. **X4 — refuse before run.** Unknown arguments and ids that read as paths are refused before any dispatch; a refusal is a sentence, never an exception (Paseo's typed-refusal echo).
5. **X5 — exposure is team-scoped on read and write, and a write carries exactly the caller's permissions** — never the surface's. (Linear's team-scoped restrictions; Plane's "with the key's permissions"; the legacy scope fields — org/board/task + `parent`, R12-validated — carry over as required.)

**Seam (grep-verified at main `369df69f`):** the surface exists — 32 verb-shaped tools at `packages/kaneo/src/mcp/tools.ts`, scope-gated per `McpToolSpec` (scope-roots M1–M4, R12); ROADMAP's M1 group order still lists `mcp` as a migration group; ADR 0015 records the open second-surface tension (the Gateway's own `/mcp` + `gw_principal` vs "D6 and D11 give the kernel the only one"). The exposure-shape laws (X1–X5) are pinned nowhere; pin names avoid scope-roots' M1–M4 on purpose.

**Vehicle:** new `docs/design/tracker-exposure-contracts.md` X1–X5, base `main`, docs-only PR behind the open contracts train.

**Pre-registered regression plays:** (a) an id containing path characters is refused with a sentence before any route is hit; (b) a redirect response never carries the key; (c) a write under a view-scoped key is refused with the scope named; (d) adding an action adds no new tool to `tools/list`.

### Proposal 2 (ADOPT) — G29: the goal-scoped autonomy dial

**Precedents:** the Factory Workstreams product page (read in full this run — "Medium Autonomy" and "Auto Model" as separate per-workstream dials; tasks park in "Waiting on you — Droid is waiting on you — 4m" or flow to "In review"); Multica's agent Access setting routing wakeups (#13686 / MUL-12137, 12-25 read).

**The law:**
1. Autonomy is declared on the goal — the issue or workstream — never on the agent and never workspace-wide: the same agent runs ask-first on one goal and auto on another.
2. The dial's only observable is where the run pauses: ask-first parks it at a waiting-on-you request; auto lets it run to the review gate.
3. **The review gate is the auto lane's floor:** no autonomy level delivers past in_review — done stays human.
4. The dial never re-gates delivered work: lowering autonomy mid-run moves the next pause point, not work already handed over.
5. The dial and the model are separate settings; changing one never implies the other.

**Seam (grep-verified at main `369df69f`):** `autonom` — zero hits in apps/packages (docs only).

**Vehicle:** append G29 after G28 (open #634) in §G of `docs/design/agent-view-lifecycle-contracts.md`, resolving by numeric order behind the open G-lane train — rebase, never renumber; base `main`.

**Pre-registered regression plays:** (a) one agent, two issues, different dials → one parks at waiting-on-you, the other lands in in_review; (b) the dial is lowered mid-run → already-delivered work is untouched; (c) at any autonomy level, a run can never move an issue to done itself.

### Proposal 3 (ADOPT) — Q1–Q4: the run-admission contracts

**Precedent (body read in full, this window):** Paseo #15221 (`@getpaseo/workflows` 0.4.0 — step `concurrency` + `pace`; "the store decides admission in the same write that marks the attempt running, because a check in the engine would let two callers take the last place"; a waiting run has "no credential minted and nothing launched"). Companion: Multica #13983 (one global scheduler job; "SKIP LOCKED prevents duplicate writes between replicas, not duplicate reads").

**The law:**
1. **Q1** — every scarce step declares its own concurrency and pace; no global default substitutes for the step's declaration.
2. **Q2 — admission is decided in the same write that marks the attempt running.** A check-then-act outside that write is a violation — two callers take the last place. (In-house precedent: the admission lock in `apps/llmgw/src/model-shares.ts` already serializes the select+update for model shares; the law generalizes it to agent runs.)
3. **Q3 — waiting is free:** a run over a limit waits at the step with no credential minted and nothing launched; spend never precedes admission.
4. **Q4 — the limit is a fact of the step's state:** queue depth and wait reason surface beside the step, so the cockpit can show why a run waits (the waiting-on-you lane's engine-side half).

**Seam (grep-verified at main `369df69f`):** admission exists in exactly one place — the llmgw model-share store's `admissionTransaction` (`apps/llmgw/src/model-shares.ts`, "the admission lock serializes this select+update") — and nowhere in the agent-run path (stellarc-node / the run queue); no concurrency or pace limit surface outside llmgw's provider rate-limit headers.

**Vehicle:** new `docs/design/run-admission-contracts.md` Q1–Q4, base `main`, docs-only PR behind the open contracts train.

**Pre-registered regression plays:** (a) three runs hit a `concurrency: 1` step → one runs, two wait with nothing launched and no credentials minted; (b) two callers race the last place → exactly one is admitted, in the same write; (c) pace `5 / 1h` → the sixth start in the hour waits and nothing queue-jumps.

## Fold pack

- Factory "Droid is waiting on you — 4m/40m" → the IN lane (open #585): the waiting surface carries the request's age; `request_pending_report` rows age with it.
- Factory "Done when the retry test passes in staging" → the acceptance-line house style + the wakeup `--until-*` conditions: a done-when line the platform can check becomes a condition, not prose.
- Factory live-signal task creation ("ingest alerts, bugs, and customer issues … without waiting for a prompt") → the events-not-polling half of G28 (open #634): validation, third vendor.
- Factory outcome templates (vulnerability remediation, migration, research, core engineering) → the issue-template lane, when it is born.
- Factory Composite (computer use for Droids) → the agent-capability watch: ~70% of the tools security teams use have no API; the cross-platform beat owns the computer-use surface.
- Plane #10916 intake triage semantics (a triage decision is a status on update; delete cascades unless accepted) → the intake lane, when it is born.
- Paseo #15182 (tool durations share the CLI grammar; cron-inexpressible intervals fail before writing) → the TI lane (open #557): the tool-side half of the one-clock law.
- Paseo #15250 (backward-then-forward bounded reads, merged by position) → the cold-start read-economy brief (open #539) and C12 (open #647).
- Multica #13983 / #13984 → the cold-start read-economy brief (open #539) and its riders.
- Multica #13982 (undo restores only what the move changed; never on outdated data) → B15 (open #632), the undo-scope fold.
- Copilot's Dec 26 secret-scanning entry → the Copilot row only.

## INDEX changes

Ten vendor rows re-dated to 12-27 (Linear, Plane, Multica, Paseo, OpenHands, Copilot, Cursor, Devin, Huly — with the slug correction — and Factory — REJECT→WATCH, the probe route corrected); five standing brief rows advanced to vehicled (G28 → #634, R1–R5 → #631, B15 → #632, B16 → #646 / NEVR-1332, C12 → #647 / NEVR-1333); four new rows appended (X1–X5, G29, Q1–Q4 — ADOPT briefs; Factory Workstreams — WATCH).

## Verification

- **Counts gh-api-verified at write time (~18:50Z):** Paseo 74 window-merged PRs (pulls-list, two pages, unique numbers), Multica 6, Stellarc 8, OpenHands 9 (all dependabot), Plane 0 merged + 14 open (#10907–#10920; the `feat/mcp-*` branch stack pushed 12-27 12:01Z, events-verified); 9 PR bodies + 2 Factory pages + the Paseo nightly release body read in full.
- **Releases verified:** Multica v0.17.4 (12-25 09:54Z) stands — no release in window; Paseo v0.22.5-nightly.20261226.1 (12-26 22:54Z, body read); OpenHands v1.60.0 (12-24 11:55Z) stands; Plane v1.5.3 (12-21) stands.
- **Stars/licenses verified:** Multica 61,951★ NOASSERTION; Paseo 29,031★ NOASSERTION; OpenHands 96,500★ MIT; Plane 64,734★ AGPL-3.0; Huly 28,393★ EPL-2.0 at `hcengineering/platform` (the bare `huly` slug 404s; npm's repository field points at the unrelated 8★ `huly.core`; org-listing-verified; pushed_at unchanged at 2026-11-09T14:14:12Z).
- **Seams grep-verified at main `369df69f`:** `autonom` zero in apps/packages; the MCP surface = 32 verb-shaped tools at `packages/kaneo/src/mcp/tools.ts` + `gateway:mcp:status` permission strings + ADR 0015's recorded second-surface tension; admission = `admissionTransaction` in `apps/llmgw/src/model-shares.ts` only, zero in the agent-run path.
- **Changelogs:** Linear re-rendered in a real browser (18,112 chars — the 12-26 render's exact length; newest still Dec 17); Cursor re-fetched (newest Dec 7); Devin docs re-rendered (newest Dec 23); Cognition's blog re-parsed (newest 12-16); ghblog RSS re-parsed (one window item, Dec 26 20:43Z); Factory news + product + acquisition pages read in full (the 12-25 REJECT's route corrected).
- **Branch:** `scout/2026-12-27-competitors` at `35a6c74f` (origin/dev head), this report plus the INDEX rows are the only changes.
