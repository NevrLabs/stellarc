# 2026-12-26 — Scout beat: competitors

**Window:** 2026-12-25T19:11Z → 2026-12-26T19:15Z (~24h; the 12-25 run's data reads ended 19:11Z and its report posted 19:22–19:36Z — the anchor covers the read gap, so no 12-25-covered PR is double-counted).
**Tree:** dev `8d9d6862` (scout design #640, 12-26 13:42Z) · main `64a2563b` (#643 "the daemon has its own program for workspaces", 18:17Z — fetched fresh this run; every seam grep pinned there) · effect/v4 `adfcfd96` frozen day 5 (last push 12-21 03:53Z). Worktree `/mnt/deepvault/dev/wt/NEVR-1330`, branch `scout/2026-12-26-competitors` off origin/dev.
**Method:** 19 PR bodies read in full (Paseo 14, Multica 5 — every reasoning/goals section verbatim in the run record, bodies archived under the run scratch); Linear re-rendered in a real browser (byte-identical to the 12-25 read); Cursor/Devin/ghblog/Cognition re-parsed; every count, release, and star gh-api-verified at write time.
**Volume:** 165 merged PRs across the PR-visible vendors (Paseo 145, Multica 6, Stellarc 11, OpenHands 3, Plane 0) — Paseo's **busiest window on record** (145 in ~24h; the previous record was 130 across 46.6h), carrying the total almost alone.

**One-line read:** Paseo shipped the two laws every streaming UI learns the hard way — **a disconnect never resets what the reader already has** (reconnect-sync, 11 parts: retained surfaces, one shared reconnect pill, refusal-vs-transient) and **a replay merges with the live stream in history order or not at all** (reload-merge: the exhaustive arrival-order suite is the acceptance bar, and "current" is a verdict only when nothing was missed) — plus the timeline byte-bounds and paging train that ends whole-history reads. Multica had a read-economy day (bounded comment windows with root-preserving truncation, one-request task polling that is only ever a hint, webhook timestamp-tie honesty). Everything else is quiet. Two ADOPT briefs: **B16** (disconnect-state retention) and **C12** (arrival-order merge).

## Findings

| Name | What | Version / date | License | Maturity (1–5) | Verdict | Why it matters for Stellarc |
|---|---|---|---|---|---|---|
| Paseo | 145 merged PRs: reconnect-sync 1–11, reload-merge 1–3, timeline-paging 1–5, access-decouple 18/18 closed, ghostty-vt 4/4 closed, @/dnd engine, iPhone Duo, GPUI runtime paseo-26→30; v0.22.5-nightly.20261225.1 | nightly 12-25 23:02Z; 28,968★ (+63); pushed 19:14Z | NOASSERTION | 4 | **ADOPT (2 briefs)** | The disconnect/arrival-order pair is exactly the law-set our agent views need the day the live client is born; the paging train pre-answers the event-log read lane |
| Multica | Read-economy day: #13895 bounded comment windows + root-preserving truncation; #13917 one-WebSocket tasks.check (a hint, never a command); #13178 webhook timestamp ties; #13950/#13947 perf; no release (v0.17.4 stands) | 6 PRs; 61,873★ (+78) | NOASSERTION | 5 | **ADOPT (folds)** | Every line folds into standing briefs: F7–F10 bounds, G28 events-not-polling, the ordering-law audit, cold-start read-economy |
| OpenHands | v1.60.0 stands; 3 dep-bump PRs (token, tanstack, react-router groups) | 96,425★ (+55); pushed 18:30Z | MIT | 4 | **WATCH** | Quiet day |
| Copilot coding agent | RSS quiet — newest still Dec 24 (the JetBrains cron trigger), before window | re-parsed 12-26 | closed | 4 | **WATCH** | Nothing in window |
| Linear | Changelog re-rendered in a real browser — byte-identical (18,112 chars) to the 12-25 read; newest still Dec 17 (Orbit); quiet day 9 | re-rendered 12-26 | closed | 5 | **WATCH** | The Orbit thesis-validation datapoint stands unextended |
| Cursor | Changelog re-fetched; newest still Dec 7 (Grok Build); quiet day 19 | re-fetched 12-26 | closed | 5 | **WATCH** | Nothing to steal |
| Devin | Quiet in window — **correction: the changelog carries a Dec 23 entry the 12-25 parse read as Dec 22-newest** (parsed this run; items folded) | newest Dec 23 | closed | 4 | **WATCH (folds)** | Click-to-load external previews + load-on-demand history fold into the F-lane bounds family |
| Plane | Frozen day 1 — 0 merged PRs (search-verified), pushed_at unchanged at 12-25 18:59:42Z (pre-window), v1.5.3 stands; 64,703★ (+16) | v1.5.3 12-21 | AGPL-3.0 | 3 | **WATCH** | Release-prep continues; nothing law-grade |
| Huly | Dark day 47 — pushed_at still 2026-11-09T14:14:12Z; 28,389★ (+1); weekly-check cadence per the 12-25 verdict | — | EPL-2.0 | 2 | **REJECT (stands)** | No agent story |
| Factory Droids | Not probed this run — the 12-25 REJECT retired the per-run probe | — | none | 1 | **REJECT (stands)** | Dead as an intel source |

### Paseo — the state-survives-disconnect day

The busiest window on record, and nearly all of it is one theme: **what the reader already has survives a disconnect and stays honest across a reload.**

**The reload-merge trio (bodies read in full):**
- **#15002** — live rows and history pages now apply in **history order**: a live row that directly follows what is loaded shows at once (also while a page is being read); the first row that does not follow waits — with everything after it — until a page brings the view up to it. "Nothing out of order is shown or saved." Before: a late history page could interleave a row between live rows — the app then saved the wrong chat as complete, "so it stayed wrong." Also the subscribe-after-create gap: "A new chat never shows a reply without its beginning" — waiting rows are bounded and end on success/failure/timeout/disconnect.
- **#15039** — `continuesAssistantReply` moved to `packages/protocol`: "one function states when two pieces of assistant text are the same reply" — the daemon and the app now share the single rule instead of each guessing.
- **#15089** — the exhaustive acceptance test: 13 recorded real exchanges, every arrival order (57,766 single-page + 82,357 long-absence + 21,386 several-chats + 13,472 rows-overtake-page orders), **0 end wrong on this branch**; against a daemon older than #14969, 636 of 3,914 orders still end wrong — version-skew honesty, tested through the app's real sync owner/session store/saved-copy cache with the daemon side simulated via its own projection.

**The reconnect-sync train (1–11, bodies read in full where cited):**
- **#14993** — refusal vs transient. Before, "a sync response carried only `error: string | null`, so the client could not tell 'you may not have this' from 'try again'. It treated every host error as final." Now: **"error means refused and stopped, and nothing else."** A refusal (not-found/forbidden) removes the data and the saved copy and never retries on that connection (a new connection asks once more — permissions change); any other host error keeps the data, shows retrying, and backs off 1s→30s. The saved copy has **one writer** (the subscription); one-off reads never mutate it.
- **#14997** — the terminal stays mounted with the same Reconnecting pill the agent chat shows; keep scrolling, selecting, copying, searching. "Typing and the phone key bar do nothing until the host is back… **Typing is dropped, not queued. A command queued against a prompt that has since changed is worse than one you retype.**" A snapshot replaces the screen only when complete — no blank flash mid-download.
- **#15113** — MCP Server + Provider Auth state retained across disconnects: `{host: offline, retained}`, offline banner, host-mutating controls disabled; retained state scoped with `WeakMap<HostRuntimeStore,…>` and evicted with the host — **a stale or previous-account approval prompt never pops** (`prompt: null` offline until a fresh access snapshot).
- **#15114 / #15101** — host, voice, skills, Tailscale, project settings / terminal, usage, labels, search all visible across a disconnect.
- **#15084** — `LiveHeartbeatCollection`: heartbeat.live — one subscription per host persisted in ReplicaCache, live deltas, **zero per-agent RPCs**; `AgentStorage.peekSync` for synchronous reads.
- **#15030 / #15052** — the synced-collection snapshot codec + `ReplicaCache` sync persistence and pre-handshake cold-start hydration (the F-lane cold-start problem, solved at the client).
- **#14968 / #14995 / #15072 / #15095** — the pill itself, self-emptying reads fixed + a query-key lint (`no-connection-in-query-key`), hook consolidation, composer wiring.

**The timeline-paging + byte-bounds train (bodies read in full where cited):**
- **#14970** — real UTF-8 JSON byte bounds at the timeline write: the four bypasses were UTF-16 counting (CJK text 3–6× over budget), wide objects (entries never dropped — a 200,000-key object stored whole), uncapped `providerPromptText`, and uncapped streamed chunks. Now 64 KiB tool calls / 256 KiB other items, honestly.
- **#15007** — `timelineSize` from stored row counts (not a full read); reconcile reads prompt rows only.
- **#15081** — the SDK half: `pages()`/`fetchAll()` bounded paging with cursor validation (`reset`/`staleCursor`/`gap`/`epoch` rejected), `limit:0` refused, halve-on-"Logical message too large" against older hosts, `totalCount` O(1) from stored metadata.
- Plus #15003 (live seqStart, anchored stream continuation), #15004, #15008, #15031, #15033, #15048, #15061 (read-all deleted), #15066, #14979.

**Also in window:** access-decouple **18/18 complete** (#15107 — host admission, enrollment, client password sign-in unified; the 33-part line closes); ghostty-vt **4/4 complete** (#15098 — the xterm rollback switch, adapter, and serializer deleted from the daemon runtime; three runtime deps gone; "soaked on main" was the gate); the **@/dnd engine** (15027+ — one drag-session primitive with opaque component wrappers and isolated web/native pointer drivers, replacing drag-and-drop built separately across tabs, files, split panes, and sortable lists); **iPhone Duo** foldable support (14986, 15026, 15001, …); terminal-ux 3/4 (#15044 — optimistic 0ms open, early typing queue, offline start, inline Retry); **#15067** process-launcher stall-safety (timer expiry deferred past `uv__io_poll` after event-loop stalls, an explicit ChildLifecycle state machine replacing interacting booleans, the PID-reuse kill hazard named); **#15025** EMFILE → typed inconclusive verdict ("accepting every unrecognized error also accepted invalid paths"); GPUI runtime bumps paseo-26→30; openai-speech 3/3; settings-providers 13-part done; v0.22.5-nightly.20261225.1.

### Multica — the read-economy day

No release (v0.17.4, 12-25 09:54Z, stands); six merged PRs, all read-economy or ingest honesty:

- **#13895** — the default comment list window drops 2,000→200 (plus 2,000 thread-completion rows): explicit `limit` 1..2000 with keyset paging; **root-preserving truncation** — parent chains always closed to same-tenant roots so no reply is orphaned, and an oversized mega-thread keeps root + parent chain + newest window of replies rather than `[]` or thousands; the 64 KiB `issue.description` column skipped on list reads; byte-weighted PAT rate limits (64 KiB responses cost one unit).
- **#13917** — two HTTP requests per running task per minute (status + supplements/claim) collapse into **one tasks.check WebSocket request per daemon per minute**. "The answer is only a hint… A run is interrupted only after the status endpoint confirms it, so a wrong or partial answer cannot kill healthy work" — the hint-safety law, with fallback to per-task polls after failure/timeout/reconnect.
- **#13178** — a GitHub PR edit and a merge can carry the **same `updated_at`**, and the late pre-merge edit overwrote the merged row (a later title edit then looked like a new merge and completed a deliberately reopened issue). Fix: reject a non-merged payload at the tie; 48 state combinations tested, only the three equal-time cases change.
- **#13950** — stage-less issues skipped the sibling-blocker read (migration 1058, 659k-issue synthetic benchmark); **#13947** — supplement capability lookups only for running tasks; optional metadata never fails the endpoint.

### The quiet block

**OpenHands** — v1.60.0 (12-24 11:55Z) stands; three dependency PRs (create-github-app-token 3.4→3.5, tanstack group, react-router group); pushed 18:30Z. **Copilot** — RSS newest Dec 24 19:35Z (the JetBrains cron trigger), before window. **Linear** — the changelog rendered byte-identical (18,112 chars) to yesterday's read; quiet day 9. **Cursor** — newest entry still Dec 7 (Grok Build); quiet day 19. **Plane** — 0 merged PRs, pushed_at unchanged; frozen day 1. **Huly** — dark day 47; weekly-check cadence holds. **Factory** — not probed (per the 12-25 REJECT).

**Devin correction (outside window, folded):** the changelog carries a **December 23** entry the 12-25 parse read as newest Dec 22 — parsed this run: Claude Opus 5.6 (Preview) in agent mode + Slack `!opus`; direct upload for large files (>75 MB, to 1 GB, wakes a sleeping session, path auto-inserted); **click-to-load previews for external documents in protected sessions** — "Nothing is requested from the external site until you click to load it" and the button names the host (the render-side half of link-exfiltration protection); full PR history in long sessions **loads on demand** when scrolled/searched (most-recent-mention order); full session file/preview history server-loaded with Load-more; Streamer mode. Cognition's blog newest is still the 12-16 Zellic/V12 post — also outside window.

### Stellarc's own window (context for the briefs)

Eleven merged PRs: the auth-orgs foundation train on main (#626 "exactly the rights the code lists", #630 audit rows numbered in commit order, #633 shared list rules + authority-before-input + a walk over every route, #635 installation id + one-address database, #636 org roles over HTTP, #638 org members, #639 management-takes-turns + short-lived token, #641 orgs open, #642 one Stellarc Auth binding) and the node lane (#637 "tasks start in their own copy of a repo and its database", #643 "the daemon has its own program for workspaces"); scout #629/#640 on dev. Yesterday's three briefs all have pin PRs open within a day (#631 redaction, #632 B15, #634 G28) — the brief→pin loop is running at roughly one day.

## Proposals

### Proposal 1 (ADOPT) — B16: the disconnect-state retention law

**Precedents (bodies read in full, 2026-12-26 window):** Paseo #14997, #15113, #14993, #15114, #15101, #15084, #15052, #15030 (the 11-part reconnect-sync train).

**The law — a disconnect is a state, not a reset:**
1. Every loaded surface survives: views, scroll, selection, settings, sign-in state, and output stay mounted; **one shared reconnect indicator** replaces teardown. Controls disable; they never unmount.
2. Input is dropped, not queued — "a command queued against a prompt that has since changed is worse than one you retype."
3. **"Error means refused and stopped, and nothing else."** A refusal (not-found/forbidden) removes the data and the saved copy and never retries on that connection (a new connection asks once more — permissions change); any other host error keeps the data, shows retrying, and backs off.
4. Retained state is scoped to the connection identity and cleared when the identity changes; a stale or previous-account approval prompt never pops.
5. A snapshot replaces a view only when complete — never a blank flash mid-download.
6. The saved copy has one writer (the subscription); one-off reads never mutate it.

**Seam (grep-verified at main `64a2563b`, fetched fresh this run):** zero transport-reconnect handling in apps/web — the only `disconnect` hits are ResizeObserver teardowns (`SessionView.tsx:216`, `Tabs.tsx:64`) — and zero in `apps/stellarc-node/src`; `packages/sync` is `index.ts` + `upcasters.ts`. The app shell, composer, and session view are being born now: the pin-before-surface moment (the D2/E5/F4/F5/B13/B14/B15 pattern).

**Vehicle:** append B16 after B15 (open #632, head `agent/nevr-1323`), resolving by numeric order behind the open B-lane train #358/#408/#477/#541/#567/#632 — rebase, never renumber; base `main` per the lane convention.

**Pre-registered regression plays:** (a) drop the connection mid-session → the view, scroll, and settings stay mounted with the shared indicator, controls disabled; (b) a transient host error keeps data and retries with backoff, while a refusal clears it and stays cleared on that connection; (c) typing while disconnected is dropped, never executed later.

### Proposal 2 (ADOPT) — C12: the arrival-order merge law

**Precedents (bodies read in full, 2026-12-26 window):** Paseo #15002, #15039, #15089, #14969, #14970, #15007, #15081.

**The law:**
1. Live rows and history pages merge in **history order**: a live row that directly follows what is loaded shows at once; the first row that does not follow waits — with everything after it — until a page brings the view up to it. **Nothing out of order is shown or saved.**
2. Reply identity is one rule — "same turn, and no conflicting message ID" — defined once next to the turn rules, where both sides call it.
3. The replayed view and its saved copy end equal to the server's history **in every arrival order**; the acceptance test replays recorded conversations in every arrival order and fails if the screen or the saved copy differs (13 recorded exchanges was Paseo's bar; version-skew against an older daemon is part of the suite).
4. **"Current" is a verdict only when no row was missed**: a projection that missed rows answers *behind*, and the client fetches through its normal catch-up — never a live-stream race.
5. No whole-history reads: counts come from stored metadata, reconcile reads only what it compares, paging primitives reject unbounded limits, and writes carry real byte bounds.
6. A new conversation never shows a reply without its beginning — the subscribe-after-create gap is a first-page wait.

**Seam (grep-verified at main `64a2563b`):** apps/web carries zero replay/live-merge surface (no replay/resumed_from/EventSource hits; the C11 11-27 verification stands — no query-invalidation client); the append-only org event log is the sole source of truth (`appendEvents`, `packages/agents/src/store.ts:253`, org-scoped seq). C11 (briefed 11-27, still unpinned — no open pin PR) is the lane's open head; C12 resolves behind it.

**Vehicle:** append C12 to §C of `docs/design/agent-view-lifecycle-contracts.md` after C11 (briefed, unpinned), resolving by numeric order — rebase, never renumber; base `main`.

**Pre-registered regression plays:** (a) reload mid-reply → every reply once, whole, in order, on screen and in the saved copy; (b) an out-of-order live row waits, never renders ahead of the page; (c) a missed row makes the answer *behind*, never *current*.

## Fold pack

- **Multica #13895 → the machine-scale content bounds brief (F7–F10, open):** bounded default windows, root-preserving truncation, skip-the-64k-column on lists, byte-weighted limits.
- **Paseo #14970 → the same brief's write-side half:** real UTF-8 JSON byte bounds at write (the four bypasses).
- **Multica #13917 → G28 (open #634) + a new acceptance line:** a safety-net poll's answer is a hint; interruption requires confirmation.
- **Multica #13947 → the cold-start read-economy brief (open vehicle):** capability reads only for running tasks; optional metadata never fails the endpoint.
- **Paseo #15081 → the cold-start read-economy brief:** bounded paging primitives with cursor validation; `limit:0` rejected.
- **Multica #13178 → the ordering-law audit row:** a stale event never overwrites a change it ties with, at the ingest boundary.
- **Paseo #15067 → the run-teardown contracts T1–T6 (open #573):** stall-safe timers, explicit child-lifecycle state machine, PID-reuse hazard.
- **Paseo #15025 → B15 (open #632):** typed exhaustion verdicts — accepting every unrecognized error accepts invalid paths.
- **Paseo #15098 → the ghostty-vt row:** 4/4 closed, xterm removed from the daemon.
- **Paseo #15107 → the access-decouple row:** 18/18 closed.
- **Paseo @/dnd + GPUI pointer driver + iPhone Duo + GPUI runtime bumps → the cross-platform beat:** the agent IDE builds its own drag primitive on GPUI and ships a foldable form factor.
- **Devin Dec 23 (correction set) → the F-lane bounds family:** click-to-load external previews in protected sessions; load-on-demand PR/file history.

## INDEX changes

Nine vendor rows re-dated to 12-26 (Linear, Plane, Multica, Paseo, Cursor, Copilot, OpenHands, Devin, Huly; Factory untouched — probe retired); seven standing rows advanced (ghostty-vt, access-decouple, runner-startup-honesty, ordering-law audit, machine-scale bounds, C11, cold-start read-economy); two new rows appended (B16, C12 — ADOPT briefs).

## Verification

- **Counts gh-api-verified at write time:** Paseo 145 window-merged PRs (enumerated across both search pages, 145 unique numbers — the search index reported 144 at 19:03Z and the count moved with the 19:14Z pushes), Multica 6, OpenHands 3, Stellarc 11, Plane 0; 19 bodies read in full.
- **Releases verified:** Multica v0.17.4 (12-25 09:54Z) stands — no release in window; Paseo v0.22.5-nightly.20261225.1 (12-25 23:02Z, release body read); OpenHands v1.60.0 (12-24 11:55Z) stands; Plane v1.5.3 (12-21) stands.
- **Stars/licenses verified at 19:15Z:** Paseo 28,968★ NOASSERTION; Multica 61,873★ NOASSERTION; OpenHands 96,425★ MIT; Plane 64,703★ AGPL-3.0; Huly 28,389★ EPL-2.0 (pushed 2026-11-09 — dark day 47).
- **Seams grep-verified at main `64a2563b`:** zero reconnect handling in apps/web/stellarc-node (SessionView.tsx:216 / Tabs.tsx:64 are ResizeObserver teardowns); zero replay/live-merge surface in apps/web; the contracts doc on main carries §A1–A3, B1–B5, C1–C10, D1–D2, E1–E13, F1–F6/F11/F17, G1–G3 — B15 and C11 not yet physically present (open #632 / briefed).
- **Changelogs:** Linear re-rendered in a real browser (18,112 chars, byte-identical to 12-25); Cursor re-fetched (newest 2026-12-07); Devin re-parsed (newest Dec 23 — the 12-25 "newest Dec 22" read corrected this run); ghblog RSS re-parsed (newest Dec 24); Cognition blog JSON-LD re-parsed (newest 12-16).
- **Branch:** `scout/2026-12-26-competitors` at `8d9d6862` (origin/dev head), this report plus the INDEX rows are the only changes.
