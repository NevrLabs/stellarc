# Inbox contracts: the missed-reply relay (IN6)

> **Status:** Pinned 2026-12-29 (NEVR-1388, from the NEVR-1385 triage of the 2026-12-29 competitors scout report — NEVR-1384, PR #674, squash-merged to `dev` as `3537eedb` after claim-level re-verification; the report's ADOPT Proposal 3, adopted as filed, with the triage's precisions carried into this doc). Precedent re-pulled exact by number at triage and re-verified at pickup against the raw PR body and the release record: Multica **#14119 / MUL-11310** — `fix(comments): hand a reply the finishing run missed to the agent's next run (MUL-11310)`, merged 2026-12-29T01:42:04Z, **before** the v0.19.0 release (tagged 2026-12-29T10:19:05Z), so the release claim holds for it: the relay ships in v0.19.0. The seam was re-grepped at pickup at main `95720161` (still the head of `main`): the same zero read/write comment surface, and every line cite below is line-exact at `main`, the pin target. Lane state re-read at pickup: #585 OPEN, MERGEABLE, base `main`, head `agent/nevr-1288` at `711d0d27`.
>
> **Numbering note.** IN6 is the next free number in the IN namespace this file declares — unused by any merged doc or open lane filing, checked at pickup. The namespace is being born in two filings: open [#585](https://github.com/NevrLabs/stellarc/pull/585) (NEVR-1288) creates this file carrying **IN1–IN5** under its own `## The law`; this PR carries **IN6** only, structured on #585's own sections. IN1–IN5 ride #585 and land at its merge. Nothing here renumbers or edits another doc's laws, and nothing here rides #585's head or touches its IN1–IN5 text: this is its own PR at base `main`. Whichever filing merges first, the other rebases, and the guaranteed conflict on this file is the designed resolution: one clean re-append of the IN6 law after IN5 — **rebase, never renumber**.
>
> **What this is.** The pinned contract for the window nobody is listening in: a reply that lands between a run's last read and its finish. IN6a–IN6c below are the law; the four pre-registered plays are their first guards. Filed per the M4 no-landed-tests narrowing (the NEVR-1067/NEVR-1169 convention): the plays are pre-registered here, red-when-broken at implementation time — no tests land with this doc.
>
> **How to use.** Every law is phrased testably. The plays are pre-registered per the house rule — named and specified here, to be demonstrated red when the law is broken and green when it holds (sabotage-and-revert) at implementation time, then kept in the suite as the laws' guards. Briefs for the implementation issues quote these laws as acceptance criteria and link this doc; they do not fork them.

Related: [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md) — the pin-before-the-surface pattern this doc repeats on the comment surface, and the doc whose open G27 client-side send-queue pin ([#584](https://github.com/NevrLabs/stellarc/pull/584), NEVR-1289) owns the client half of the same guarantee: a send queue that must not drop a reply client-side, an inbox that must not drop it server-side. And open [#585](https://github.com/NevrLabs/stellarc/pull/585) (NEVR-1288) — this file's birth vehicle and the owner of IN1–IN5, whose request-settlement and placement laws the relay rides beside: the same inbox that settles a result per request is the inbox that must not drop a reply that missed the finishing run.

## The precedent (Multica #14119 / MUL-11310)

The defect, in their words:

> When you replied to a working agent just as it finished, your reply could go unread and show only a failed delivery.

> A member's reply to a running agent is bound to that run as a steering message. If the run completes first, nothing else picks the comment up:

> The member sees a failed receipt and has to notice it and resend by hand.

What Multica shipped to close it — the field's converged answer, and the cheapest parts to inherit:

- **Decide in the completing transaction.** "A bound reply counts as missed only if the run completed successfully and either the daemon never claimed the reply, or the runtime confirmed on the first attempt that the turn ended without reading it." The same transaction records the reply as accepted input (their `comment_delivery_obligation` row). The decision rides the finish's own write — never a pass after it, never a sweep. → **IN6a, IN6b**.
- **One follow-up, exactly once, through machinery that already exists.** "A reply the agent provably never read starts one follow-up run, including when another run of the same agent is already active." The drainer that delivers it "already waits behind an active run, survives restarts, and rechecks routing and permissions. No new queue or retry logic is added." → **IN6c**.
- **The receipt tells the truth.** "That update is published before the run's terminal event, so a client never sees "run finished" with a resend button for a reply that is already handed off." "The receipt is deleted in the transaction that gives the comment to a run." "If the follow-up is refused (mention removed, agent archived, permission lost), the receipt returns as an ordinary failure with its manual resend." → **IN6a**.
- **Certainty is the bar.** "A reply that may have been read is never replayed automatically" — and "failed and cancelled runs, retried or timed-out deliveries, lost acknowledgements, provider rejections, and supplements sent to one exact run all stay manual."

Quotes byte-exact against the raw PR body, re-checked at pickup (the body records the merge with its `main` at `376a06de7f2` and the regression tests in `comment_steer_test.go`, run against three builds).

## The seam (what stellarc ships today)

Grep `comment` (case-insensitive) over `packages/agents/src`, `apps/stellarc-api/src`, `apps/web/src` at main `95720161`: **zero read/write comment surface in code** — the only hits are fixture strings: `apps/web/src/fixtures/data.ts` line 239 ("commented on"), `apps/web/src/fixtures/workflows.ts` lines 141–144 (a Comment step in the fixture workflow) and line 280 (a comment slice at idle). What does exist is the table — `packages/db/migrations/0008_stellarc_domain.sql` line 171, `CREATE TABLE comment (` — with nothing that reads or writes it. The comment surface is greenfield: this pin lands before the first delivery line exists, the same pin-before-the-surface moment the F-lane and E-lane filings made. The adjacent lanes are already vehicled: the inbox request-settlement + placement contracts (IN1–IN5) ride open #585, and the client-side send-queue law G27 rides open #584 — the relay is the server-side half of the guarantee the send queue starts client-side.

## The law

**IN6a — a reply that lands between a run's last read and its finish is never dropped.** The finishing run hands it to the agent's next run: relayed, not lost (precedent: Multica #14119 / MUL-11310, merged 2026-12-29T01:42:04Z).

**IN6b — the handoff is part of the finishing run's own write, in one order.** Never a background sweep; never a second writer racing the finish.

**IN6c — the relay is idempotent.** A reply relayed twice is delivered once.

### Pre-registered regression plays

Per the M4 no-landed-tests narrowing (the NEVR-1067/NEVR-1169 convention), no tests land with this doc; the four plays are pre-registered here and are demonstrated **red when the law is broken, green when it holds** at implementation time, then stay in the suite as the laws' guards.

- **IN6a —** a reply arriving in the last-read-to-finish window is visible to the next run (red when it is silently dropped).
- **IN6b —** the relay ride-along is written in the finishing run's transaction (red when a sweep or a second writer does it).
- **IN6c —** a reply relayed twice is delivered once (red on double delivery).
- **IN6d —** a reply arriving after finish but before the next run starts is relayed the same way — no gap between the laws.

## Why pin, why now

An agent's run can finish while a human reply is still in flight: the reply lands after the run's last read but before its finish, and nobody is listening anymore. Multica just paid for this in the field and fixed it in public (#14119, MUL-11310): a reply bound to a run that completed first was picked up by nothing, and the member saw a failed receipt and had to notice it and resend by hand. Stellarc's comment surface is greenfield — a table, fixture strings, nothing else — the precedent is a day old, and the inbox-contracts file is being born at #585 right now: IN6 rides the IN namespace from birth, before the first delivery line exists. Multica needed the field to teach it this; the pin costs one docs-only PR.

## Maintenance

- A law changes only by editing this doc in a PR. Implementation issues quote laws; they never fork them.
- When an implementation PR lands a play, add the link beside it (one line: play name → PR/test file).
- The IN namespace is shared with #585 until the two filings meet: IN1–IN5 ride #585 and land at its merge; this branch carries IN6 only, and the rebase that unites them is the designed one-clean-re-append after IN5. After that, new inbox-surface laws append as IN7+, in numeric order, never renumbered; a law retired by a shipped contradiction is struck, not silently rewritten.
- Pinned sources: Multica **#14119 / MUL-11310** (`fix(comments): hand a reply the finishing run missed to the agent's next run (MUL-11310)`, merged 2026-12-29T01:42:04Z; quotes byte-exact against the raw body, re-checked at pickup); **v0.19.0** (tagged 2026-12-29T10:19:05Z — the merge precedes the tag, so the relay ships in the release); the 2026-12-29 competitors scout report (NEVR-1384, PR #674, `dev` `3537eedb` — dev-only, cited by key and SHA; its `docs/scout/` path does not resolve on `main`); the NEVR-1385 triage (the precisions); NEVR-1067 / NEVR-1169 — the M4 no-landed-tests convention this doc's plays follow; open #585 (NEVR-1288) and open #584 (NEVR-1289).
