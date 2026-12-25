# 2026-12-25 — Scout beat: competitors

**Window:** 2026-12-23T20:27:31Z → 2026-12-25T19:01:29Z (46.6h, the gap since the 12-23 competitor run's report; the anchor is that comment's post time, so no 12-23-covered PR is double-counted).
**Tree:** dev `1213074b` (scout design merge #619, 12-25 13:47Z) · main `228c113a` (PR #625, 17:34Z; all greps pinned there — main moved during the run) · effect/v4 `adfcfd96` frozen day 4 (last push 12-21 03:53Z). Worktree `/mnt/deepvault/dev/wt/NEVR-1319`, branch `scout/2026-12-25-competitors` off origin/dev.
**Method:** 16 PR bodies read in full (Paseo #14910, #14842, #14876, #14841, #14880, #14870, #14819; Multica #13871, #13862, #13906, #13846, #13858, #13856, #13751, #13835, #13716); Linear/Cursor/Devin changelogs re-rendered in a real browser (JS-walled); ghblog RSS feed re-parsed; every count and star gh-api-verified at write time.
**Volume:** 327 merged PRs across the PR-visible vendors (Multica 157, Paseo 130, Stellarc 20, OpenHands 18, Plane 2) — the heaviest competitor window on record, carried almost entirely by two vendors.

**One-line read:** Multica converged a two-release answer to the sub-issue wake-on-delivery problem (the exact defect our own runtime brief still carries verbatim) and shipped a five-PR redaction-before-storage family; Paseo shipped the render-honesty laws — one fact, one voice; unknown is never a verdict — plus a receiver-computed-hash supply chain for plugin approvals and a GPUI-native desktop nightly; OpenHands v1.60.0 continues the factories card stack; the rest is quiet. Three ADOPT briefs follow: **G28** (wake on delivery), a **new redaction-contracts lane R1–R5**, and **B15** (one-fact-one-voice).

## Findings

| Name | What | Version / date | License | Maturity (1–5) | Verdict | Why it matters for Stellarc |
|---|---|---|---|---|---|---|
| Multica | v0.17.3 + v0.17.4; sub-issue wake-on-delivery convergence, redaction-before-storage family, 2FA/passkey GA, 1.0-desktop handoff, search honesty | v0.17.3 12-24 09:59Z, v0.17.4 12-25 09:54Z; 61,795★ (+276) | source-available (NOASSERTION) | 5 | **ADOPT** | The wake-on-delivery fix is the law our own sub-issue semantics will need the day the surface exists; the redaction family maps onto every agent-authored write path we are about to grow |
| Paseo | v0.22.5-nightly train; one-fact-one-voice + unknown-is-never-a-verdict laws; plugin-approval-hash 4-part; GPUI-native desktop nightly; access-decouple 33-part | nightly 12-23→12-25; 28,905★ (+159) | source-available (NOASSERTION) | 4 | **ADOPT** | The honesty pair is exactly the B-lane's render law with public bodies; the supply-chain hash law pre-answers our future plugin lane; GPUI-native preview is the cross-platform beat's live datapoint |
| OpenHands | v1.60.0; factories sample-card stack; Save/Create held until agent fields stream | v1.60.0 12-24 11:55Z; 96,370★ (+168) | MIT | 4 | **TRIAL** | The field-streaming hold is the unknown-is-not-empty law for forms — cheap to adopt in the composer; the card stack is a WATCH |
| Copilot coding agent | Automations cron trigger in Copilot for JetBrains (the only window item) | 12-24 changelog | closed | 4 | **WATCH** | Scheduled agent automations have reached the IDE plugin — the wakeup-vs-cron split is converging across vendors |
| Linear | Quiet — changelog newest still Dec 17 | re-rendered 12-25 | closed | 5 | **WATCH** | Nothing to steal; day 8 |
| Cursor | Quiet — changelog newest still Dec 7 (Grok Build) | re-rendered 12-25 | closed | 5 | **WATCH** | Nothing to steal; day 18 |
| Devin | Quiet — changelog newest Dec 22 | re-parsed 12-25 | closed | 4 | **WATCH** | Day 3 quiet after the Dec 22 enterprise push |
| Plane | 2 merged PRs (v1.5.x release prep #8089, changelog notes #8088); no release | 12-24; 64,687★ | AGPL-3.0 | 3 | **WATCH** | Release-prep mode; nothing law-grade |
| Huly | Dark day 45 (pushed_at 2026-11-09; 28,388★, +7 in window) | — | EPL-2.0 | 2 | **REJECT** | 45 days without a push; drop to a weekly check, not per-run |
| Factory Droids | Dead-route rule holds — npm `@factory-ai/droid` 404, blog feed empty, repo 144★ (+4) | pushed 12-16 | none | 1 | **REJECT** | Dead as an intel source; stop the per-run probe |

### Multica — the wake-on-delivery convergence and the redaction family

Two releases, 157 merged PRs. The two law families that matter:

**The sub-issue wake-on-delivery convergence.** #13871 (MUL-11217, +3,566/−409, 120 files, body read in full, v0.17.3): the parent's automatic wakeup now fires **when nobody is working on any sub-issue** — delivered (agent moved it to in_review), blocked, and failed all count as news; a sub-issue picked up again starts a new round, and each round wakes once; accepting work the parent already heard does not re-wake; the wake target is a per-issue "When to wake" choice with a workspace default. #13751 (MUL-11786, +692/−180, body read, v0.17.4): a second **wave** of closed sub-issues now wakes too — the old code remembered what it last woke for as a constant label ("all"/"stage:N"), so a second batch read exactly like the first; and the sweep handled a just-added and just-closed sub-issue in one pass (the sweep only takes changes older than 30 seconds), so a quickly-delivered child was silently swallowed. #13716 (MUL-12141, +776/−116): six polling queries became events, and condition wakeups stopped displaying an internal check time as if it were the fire time — an honesty rider on the same law. #13686 (MUL-12137): wakeups follow the agent's Access setting; #13745 only alerts machine owners about runs waiting on an offline machine.

The sting for us: our own Multica runtime brief carries the **pre-fix rule verbatim** — "in_review neither starts a later stage nor triggers the parent's automatic sub-issue wakeup; both wait until someone moves the sub-issue to done or closed." Stellarc inherits the exact defect the day it grows sub-issues. Proposal 1 pins the fixed law.

**The redaction-before-storage family.** #13862 (MUL-10269, +612/−50, body read in full): `redact.Comment` masked only recognizable formats and only comments; this extends redaction to agent comments, question cards **and their answer quotes**, run results, cancel acknowledgements, and failure diagnostics — **both stored and logged**; ordinary prose and code are unchanged, human comments are never touched. The same-window vendor cadence: #13707 xAI API keys, #13735 DigitalOcean, #13791 Shopify, #13773 YAML/JSON name-value pairs in agent text. Plus the 12-19 save-time scanning row (MUL-10283): scan at save time, not read time. Proposal 2 pins the lane.

Also in window: search honesty — #13846 (MUL-12254, body read: title+description matches with a note when comments time out; "a failed search never looks like an empty one") and #13906 (MUL-12329, body read: routine run markers quiet so exceptions stand out); #13907 (MUL-12327) loading/error states instead of false empty counts in Members; #13835 (MUL-12328, body read) answered notifications stay settled after the run ends; #13856 records which credentials a run requested; #13879 turned two-step verification + passkey on for everyone (flagged #13577 three weeks ago — the flag-to-GA cadence); #13886 the 1.0-desktop lane now auto-hands-off to the Desktop app; #13658 reply to a specific message in agent chats; #13729 up to 10 questions on a card; #13691–#13719 the read-economy perf day.

### Paseo — honesty laws, supply-chain hashes, and a GPUI-native nightly

130 merged PRs, the busiest Paseo window yet. Three trains are law-grade:

**The render-honesty pair.** #14880 (body read in full): providers read the same in the list row and the detail page — **one function, defined next to the rule, decides the words and the tone**; "Needs API key" renders neutral grey, not a red "API key required" — the fact decides the tone, once, and every surface reads it. #14910 (body read in full): `DaemonClient.hostFeatures()` now throws `DAEMON_CONNECTION_LOST`; gates that probe feature support never again read an empty `server_info` as "unsupported" — a disconnected daemon is a transport fact, not a feature verdict. Together: **one fact, one voice; unknown is never a verdict.** Four other vendors hit the same law this window (Multica #13907/#13846/#13906, OpenHands #21069). Proposal 3 pins it as B15.

**The plugin-approval-hash supply chain (parts 1–4, 12-19→12-24).** #14819 (body read): the host sends app code with a declared hash; the app cached the bundle under the *host's* hash without verifying it — a mismatched bundle lived under the wrong hash. The fix: the **receiver computes its own SHA-256**, identifies bundles by its own hash, approvals record exactly which app code they covered, and the app **asks again when a plugin's app code changes**. Trust-but-verify for plugin distribution — pre-answering Stellarc's future plugin/MCP lane. WATCH row added.

**The GPUI-native desktop nightly.** The nightly channel now ships a GPUI-native desktop preview: macOS 15+ (Apple Silicon) and Linux x64 (Vulkan), requires a running daemon, connect by direct address or pairing link (no QR yet), with runtime bumps paseo-23/paseo-24 (#14742/#14767). The agent IDE is going GPUI-native in production time — the cross-platform beat owns the follow-up; this row records the competitor datapoint.

Plus: access-decouple at 33 parts (one place decides who gets in #14769; lock the access switch while the host has a password #14734; see who can connect at the top of Devices #14818; save the host password on your device #14807; a saved sign-in gets in on every route #14781) including the 10th and 11th parts as preview sheets (one-source preview, 12-24 18:59Z — review datapoint for the access/ADR-0019 row); settings-providers 13-part ("Say which key is missing when a provider cannot start" #14785, errors go away with their field #14850 — the same one-voice law on the settings surface); plugin-sdk-parity 6-part with **code-block renderers as a plugin** (#14870) and mermaid; prompt-pills 8-part (gated native PromptText); step-outcomes 2-part (#14771 — workflows declare outcomes and route engine results separately); #14842 parent wait cleared when a remote child resumes without a turn, one finish notice per completed turn (G28's corroborating body); luoph fixes (OpenCode web searches shown as searches in the timeline #12240; subagents stuck "running" after a daemon crash #14758); voice replies selectable #14716; Android perf + diagnostics (#14831, #14892).

### OpenHands — v1.60.0 and the factories card stack

v1.60.0 shipped 12-24 11:55Z (release PR #21038 merged 11:40Z). 18 merged PRs in window; the law-grade pair: #21064 — the **factories sample-card stack** continues (new integrations get cards with a generated description, and a sample card renders before an integration exists) — the Overview row's continuation; and #21069 — **Save and Create are held until agent fields stream in** — an unknown field is not an empty field, the exact B15 law on a form surface.

### The quiet cohort

**Copilot:** one changelog item in window (Dec 24: automations cron trigger in Copilot for JetBrains) — scheduled automations reach the IDE. **Linear:** day 8 quiet (newest Dec 17). **Cursor:** day 18 quiet (newest Dec 7, Grok Build). **Devin:** day 3 quiet (newest Dec 22). **Plane:** v1.5.x release prep. **Huly:** dark day 45. **Factory:** dead-route rule holds.

## Stellarc's own window

- **main:** the Kaneo strangler train merged ~18 PRs 12-24→12-25, headlined by **#621 "Drizzle is gone"** — the Kaneo kernel, auth and query helpers fully onto the Effect v4 runtime with nine test migrations, no behavior changes intended; the biggest single migration commit of the ADR-0012 effort. Plus #625 view-only memberships can no longer read a workspace through the API, #620 agents form field validation, #618 RIM summary truncation, #613 password reset errors, #627/#628 gateway Workers fixes, #623/#624 composer fixes.
- **dev:** scout reports #616 (libraries) and #619 (design) merged.
- **The 12-23 briefs executed fast:** G27 → PR #584 (agent/nevr-1289 → main) opened 12-23 22:09Z, **1h42m** after the report comment; IN → PR #585 (agent/nevr-1288 → main) opened 22:25Z, ~2h; TI9 → commit "NEVR-1290: amend the time-input contracts — TI9 the one-clock boundary law" on #557's head (agent/nevr-1247), additive, never renumber. All three open at zero review decisions. The brief→filed→vehicled record holds at sub-2h.
- **A6** (12-25 design brief, NEVR-1317) → PR #622 opened 14:43Z, ~1.5h after that run's report.
- **Queue:** 107 open PRs, 99 of them the agent-headed design-contracts train. Lane tips: G27 (#584), B14 (#567), F22 (#600), IN (#585), A6 (#622).

## Proposals

### Proposal 1 (ADOPT) — G28: the sub-issue wake-on-delivery law

**Precedents (bodies read in full):** Multica #13871 (MUL-11217, +3,566/−409, 120 files), #13751 (MUL-11786, +692/−180), #13716 (MUL-12141, +776/−116, events-not-polling + the internal-check-time honesty rider), Paseo #14842 (+76/−3). **Defect:** a parent wakes only when every sub-issue is *closed*; agents hand over via in_review, so delivered work waits silently; the per-sub-issue workaround wakes once per child and swallows quick second waves. Our own runtime brief carries the pre-fix rule verbatim.

**Law:** a parent's automatic wakeup fires when its sub-issues are **delivered** (nobody is working on any of them), not when they are closed — once per round; a wave of deliveries after the last wake wakes again; rework starts a new round; acceptance of already-heard work does not re-wake; the wake rides events, not polling, and an internal check time is never displayed as a fire time; closure after delivery produces no wake.

**Seam (grep-verified at main `228c113a` and effect/v4 `adfcfd96`):** `sub.?issue` and `wakeup` → zero hits across `packages/agents/src`, `apps/stellarc-api/src`, `apps/stellarc-node/src`, `apps/web/src`. The surface does not exist — the pin costs one doc append, the F4/F5/F6 pattern.

**Vehicle:** append G28 after G27, resolving by numeric order behind the open G-lane train #348/#357/#378/#400/#447/#549/#566/#584 — rebase, never renumber; base on #584's head (agent/nevr-1289). **Plays:** (a) three sub-issues move to in_review → the parent's assignee wakes; close them → no second wake; (b) after the first wake, add sub-issue 4 and deliver it inside the sweep window → a second wake fires.

### Proposal 2 (ADOPT) — new lane: redaction-before-storage (docs/design/redaction-contracts.md, R1–R5)

**Precedents (bodies read in full):** Multica #13862 (MUL-10269, +612/−50) and the same-window family #13707/#13735/#13791/#13773, plus the 12-19 save-time scanning row (MUL-10283).

**Law:** **R1** a credential in a recognizable format is masked **before** agent-written text is stored, returned, logged, or broadcast — render-time-only redaction is a violation, because stores and logs keep the raw token; **R2** it applies at every surface agent text enters — comments, question cards and answer quotes, run results, cancel acks, failure diagnostics (stored *and* logged); **R3** ordinary prose and code stay as written (a literal in a code sample is not redacted); **R4** human-written comments are never modified; **R5** recognition is a typed, tested set that grows by vendor — an unknown vendor's format is a typed no-match verdict, never a crash, never a silent pass.

**Seam (grep-verified at main `228c113a`):** redaction exists in exactly two infrastructural families — SQL tracing spans (`packages/db/src/index.ts:51` `redactStatement`) and git remote URLs (`packages/agents/src/store.ts:599` `redactRemoteUrl`, re-redacted on every read of `task_pushed`). Zero redaction on any agent-authored text surface; the comment surface is a fixtures string; NEVR-1099's failure-message ingest sanitization (open #494) is the nearest vehicle — this lane completes it.

**Vehicle:** new `docs/design/redaction-contracts.md`, R1–R5, cross-linking `failure-diagnostics-contracts.md` (#494) and the G-lane; lands at main as its own PR, independent of the G/B trains. **Plays:** (a) a recognizable token in an agent comment is masked before the store write, the surrounding code span untouched; (b) an unknown vendor's token format returns a typed no-match verdict.

### Proposal 3 (ADOPT) — B15: the one-fact-one-voice render law (unknown is never a verdict)

**Precedents (bodies read in full):** Paseo #14880 (one function next to the rule decides words and tone; list == page; "Needs API key" neutral, not red), Paseo #14910 (`DAEMON_CONNECTION_LOST`; gates never read empty `server_info` as "unsupported"), Multica #13907 (MUL-12327: loading/error states, not false empty counts), #13846 (MUL-12254: partial results with a note; a failed search never looks like an empty one), #13906 (MUL-12329: routine quiet, exceptions loud), OpenHands #21069 (Save/Create held until agent fields stream in).

**Law:** one fact renders identically on every surface that shows it — one function, defined next to the rule, decides the words **and** the tone, and list rows, detail pages, banners and empty states all read it; a state that is not yet known (loading, disconnected, timed-out, partial) never renders as a definitive verdict (empty, unsupported, no results); a degraded answer names what it is.

**Seam (grep-verified):** `clientCapabilities` has exactly one hit — `apps/stellarc-node/src/runner.ts:612`, the ACP handshake: a disconnected agent must never read as capability-absent (Paseo's #14910 lesson applied to our own transport). `apps/web` has no empty-state discipline yet, and the app shell + composer merge this week — the surfaces are being born now, which is exactly when a render law is cheapest to pin.

**Vehicle:** append B15 after B14 (#567 open), resolving by numeric order behind the open B-lane train #358/#408/#477/#541/#567 — rebase, never renumber; base on #567's head (agent/nevr-1262). **Plays:** (a) a disconnected transport reports "disconnected", never "unsupported", on every capability surface; (b) a list whose fetch has not resolved never renders as empty.

## Fold pack

- Paseo #14870 code-block renderers as a plugin → the F-lane render family; plugin-render extensibility datapoint.
- Paseo plugin-approval-hash 1–4 → new WATCH row (supply chain: receiver-computed hashes, approvals bound to exact bytes).
- Paseo GPUI-native desktop nightly → new WATCH row (cross-platform beat owns).
- Paseo access-decouple preview sheets (10–11/33) → the access/ADR-0019 row's review-time extension (one-source preview law).
- Paseo #14842 → G28 precedent set (folded into Proposal 1).
- OpenHands #21064 factories sample cards → the Overview row's continuation.
- Multica #13835/#13821 run-after-run/#13555 duplicate-request collapse → IN lane corroboration (PR #585 executing).
- Multica #13879 2FA/passkey GA, #13856 credential-request records → the credential/account rows.
- Copilot JetBrains cron trigger → Copilot row append.
- Huly 45 days dark, Factory dead-route → both rows re-dated with REJECT verdicts on monitoring cadence.

## INDEX changes

Ten vendor rows re-dated to 12-25 with window notes; the three 12-23 brief rows (IN, G27, TI9) advanced to executing/executed state with PR numbers; five new rows appended (G28, R1–R5 redaction, B15 — ADOPT briefs; Paseo plugin-approval-hash and GPUI-native nightly — WATCH).

## Verification

- Counts gh-api-verified at write time: Multica 157, Paseo 130, OpenHands 18, Plane 2, Stellarc 20 window-merged PRs; 16 bodies read in full.
- Releases verified: Multica v0.17.3 (12-24 09:59Z) + v0.17.4 (12-25 09:54Z); Paseo nightly train through v0.22.5-nightly + v0.22.0's GPUI section; OpenHands v1.60.0 (12-24 11:55Z); Plane v1.5.3 standing.
- Stars/licenses verified: Multica 61,795★ NOASSERTION; Paseo 28,905★ NOASSERTION; OpenHands 96,370★ MIT; Plane 64,687★ AGPL-3.0; Huly 28,388★ EPL-2.0 (pushed 11-09); Factory 144★ none.
- Seams grep-verified at main `228c113a` + effect/v4 `adfcfd96`: sub-issue/wakeup zero; redaction = SQL spans + remote URLs only; `clientCapabilities` single hit at `runner.ts:612`.
- Changelogs re-rendered in-browser (Linear newest Dec 17; Cursor Dec 7; Devin Dec 22); ghblog RSS re-parsed (one window item, Dec 24).
- Branch verified: `scout/2026-12-25-competitors` at `1213074b` (origin/dev head).
