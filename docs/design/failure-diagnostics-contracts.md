# Failure-diagnostics contracts — sanitized at ingest, state + reason + path, sanitize where you write (NEVR-1099)

> **Status:** Pre-registered 2026-12-11 (NEVR-1099, from the 2026-12-11
> competitors scout report NEVR-1096 and its NEVR-1097 triage; scout PR
> #492, squash-merged to `dev` as `f5639741`; the scout's ADOPT Proposal 3,
> adopted as filed, with the small node-side ingest half included in this
> PR). Pattern: [scope-roots.md](./scope-roots.md) (NEVR-603) is the landed
> in-tree reference for the sourced, pre-registered scout-doc pattern;
> `docs/design/machine-credential-contracts.md` (NEVR-1067, open PR #476)
> is the pending sibling. Seams re-read on `effect/v4` at `5313b98e`; every
> file:line below is that commit's.

> **What this is.** The failure-diagnostics doctrine pinned as law, split
> the way its precedents split: FD1 (sanitize at ingest) is **implemented
> in this PR** — the ingest sanitizer, the two runner embed sites it
> guards, and the tests that keep them honest; FD2 (the failed-run
> surface) is pure pre-registration in the F4/F5/F6 pattern of
> [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md)
> — pin the contract first, so the day the surface lands it is born
> pinned; no failed-run notice surface exists in apps/web today; FD3
> (sanitize where you write) is the write-path law for every surface that
> stores agent-authored content. Sibling law docs keep their own ground:
> scope-roots owns the per-route authorization inventory; this doc owns
> what a stored failure message may contain and how a failed run may
> surface.

> **Provenance.** Two vendors, one window, two halves of one doctrine.
> **Multica #12486** (MUL-10973, merged 2026-12-11T04:40:19Z, +480/−32,
> body-verified, re-pulled exact at triage): users read a failed
> agent-create notification as "a broken page" — the body was the
> runtime's raw stderr with leftover terminal colour codes such as `[2m`
> and `[0m`, nothing said the issue wasn't created, nothing offered a
> resubmit. The fix: server-side `sanitizeAgentDiagnostic` "strips whole
> ANSI sequences before it drops control bytes"; the OSC matcher "stops an
> OSC sequence at its own ST terminator instead of the last one in the
> string"; "**There is no frontend colour-code stripping**" — plus the
> display half FD2 pre-registers below. **Plane #10542** (WEB-10560,
> merged 2026-12-11T07:01:21Z, +165/−13, body-verified): the v1 comment
> sanitizer lived on the response serializer while
> `IssueCommentCreateSerializer` "had no `validate()`" — `<script>`,
> `onerror=`, `javascript:` sent through `/api/v1/.../comments/` were
> stored verbatim while the same payload through the app API was
> stripped: the sanitize-where-you-write class.

> **How to use.** Every law carries its precedent, the seam it pins, and
> a named regression play in the `failure:` namespace. FD1's plays (a)
> and (b) are **implemented in this PR**
> (`apps/stellarc-node/src/node.test.ts`) and were demonstrated red when
> the law is broken, green when it holds (pass-through sabotage of the
> sanitizer: 7 tests red; revert: 20 green). FD2's play is pre-registered
> only — red-when-broken the day the surface it guards lands; no test
> lands with it now. FD3's play is likewise pre-registered. Briefs for
> the surfaces that grow these seams quote these laws as acceptance
> criteria and link this doc; they do not fork them.

> **Namespace.** FD1–FD3 are **this doc's** law ids — the per-doc
> law-namespace pattern (M in the machine-credential doc; B/E/F/G in
> [agent-view-lifecycle-contracts.md][lifecycle]; P in
> permission-evaluation-contracts). They are unrelated to any milestone
> ids in [docs/ROADMAP.md][roadmap].

## The pre-registration moment

The ingest defect is live today. The runner accumulates `stderrTail`, the
last 2000 bytes of raw child stderr (`apps/stellarc-node/src/runner.ts:435-437`),
and embeds `stderrTail.slice(-500)` verbatim into `failureMessage` at both
failure sites — harness exit (`runner.ts:451-452`:
`` `harness exited (code=…) ${stderrTail.slice(-500)}` ``) and protocol
failure (`runner.ts:733`). The plane then stores `failure_message` as-is
(`packages/agents/src/store.ts:1745`), and that column is the error text of
every surface that renders a failed task. A harness that dies
mid-colour-sequence stores the exact `[2m` fragment Multica just fixed at
its own seam.

Meanwhile the display half has nothing to fix yet: no failed-run notice
surface exists in apps/web. That absence is the moment — the day one
lands, the fixed-copy/collapsed-details/resubmit contract must already be
law, or the surface will ship rendering the raw stream (now escape-free,
thanks to FD1, but still a stream — state, reason and a path are the
user's need, not bytes).

## FD. The three laws

### FD1 — Diagnostics are sanitized at ingest, once, where they enter the system

**Precedent.** Multica #12486 (MUL-10973): `sanitizeAgentDiagnostic`
"strips whole ANSI sequences before it drops control bytes, so stored
task errors no longer keep bare `[2m` / `[0m` fragments on any surface …
**There is no frontend colour-code stripping**."

**Law.** A stored failure message contains no ANSI/control escape
fragments and no stream artifacts. The sanitizer strips **whole**
sequences — an OSC sequence terminates at its own ST, not the last
terminator in the string — and only then drops leftover control bytes,
so literal text like `[5m]` between two sequences survives. Order is the
contract: control bytes dropped first would eat a sequence's ESC and
orphan its body (`[2m`) where no matcher can see it — the exact fragment
this law forbids. No surface re-sanitizes; no surface strips
client-side.

**Seam.** The runner's two `failureMessage` embeds are where a raw
diagnostic enters the system: `runner.ts:451-452` and `runner.ts:733`,
both wrapped by the law's code,
`apps/stellarc-node/src/failure-diagnostics.ts` (sequence matchers
first, control-byte sweep last; a sequence the harness died mid-write is
consumed whole). The plane's write (`store.ts:1745`) stores the message
as-is — which is precisely why the embed is the boundary: the store
cannot be the sanitizer without re-sanitizing on every retry-path write,
and no read path may become one (FD3).

*Regression play (a):* `failure: a failure message built from stderr
containing SGR/OSC sequences stores none of them` — implemented: the
`crashnoisy` fixture writes SGR, BEL- and ST-terminated OSC to stderr
and dies; the runTask test asserts the resulting `failureMessage` — and
the finish payload the plane receives — contains no ESC and no BEL.
Red when any escape survives ingest.

*Regression play (b):* `failure: literal text like [5m] survives` —
implemented: the same fixture's literal `[5m]` (between two hyperlink
OSC-8 wraps) must be present in the stored message, and the unit tests
pin that bracket text with no ESC in front of it is never stripped. Red
when the sanitizer gets greedy.

### FD2 — A failed-run surface is state + reason + path, never the raw stream

**Precedent.** Multica #12486's display half: fixed heading ("Couldn't
create the issue"), one sentence of state ("the agent didn't create the
issue and the text is saved below"), one short reason line that "isn't
raw runtime output," anything longer or stderr-shaped collapsed by
default into a **Technical details** section as preformatted text, and a
**Submit again** action that reopens the dialog prefilled — "Nothing is
sent until the user clicks Create … The dialog uses an isolated draft."
List rows read "Create with agent failed" instead of the raw error; the
title caps at 80 characters "so it fits tab titles, toasts and confirm
dialogs that don't truncate with CSS."

**Law.** A failed-run surface shows what happened (fixed copy), why in
one line (non-raw reason), and how to recover (a resubmit with the
original input, gated on the user's confirmation, in an isolated draft).
Anything longer or stderr-shaped is collapsed by default as preformatted
Technical details. List rows and titles never carry the raw error;
titles are capped for surfaces that do not truncate.

**Seam.** Pre-registered against the failed-run notice surface that does
not exist yet in apps/web, and binding on any surface that renders
`failure_message` the day one lands. FD1 guarantees that field is
escape-free; FD2 is about what a *surface* owes the reader on top of
clean bytes: state, reason, and a recovery path.

*Regression play:* `failure: a failed-run surface renders state, reason
and a resubmit path, never the raw stream` — pre-registered only. When
the surface lands: seed a failed task whose `failure_message` is a long
stderr-shaped blob; assert fixed copy and a one-line reason render, the
blob appears only inside a collapsed preformatted Technical details, a
resubmit control is present and sends nothing until confirmed, its draft
is isolated from other drafts, and no list row or title carries the
error text (title capped). Red when the raw message renders as the body
of the notice, or when the resubmit fires without confirmation.

### FD3 — Sanitize where you write

**Precedent.** Plane #10542 (WEB-10560): the v1 API's response
serializer sanitized comment HTML, but comment create and update wrote
through `IssueCommentCreateSerializer`, which had no `validate()` — the
read path looked clean while the stored rows carried `<script>`,
`onerror=`, `javascript:` verbatim.

**Law.** Any validation or sanitization a read path performs on stored
agent-authored content (comments, descriptions, diagnostics) must be
performed by the write path that stores it. The response serializer —
the renderer, the API view, the client — is not the boundary. A read
path may render; it may never be the reason the stored row is clean.

**Seam.** Every write path that persists agent-authored content. For
diagnostics, the seam is already honest: the runner sanitizes at the
embed (FD1) and the plane's `finishTask` stores `failure_message` as-is
(`store.ts:1745`) — the write stores what the write already cleaned, and
no read path cleans after the fact. For comments and descriptions, the
law pre-registers before those write paths grow: any future
comment/description surface that renders sanitized content must
sanitize in the handler (or the store) that persists it, not in the
serializer that responds with it.

*Regression play:* `failure: the write path sanitizes what the read path
renders` — pre-registered only. For any read path that cleans stored
agent-authored content: seed the same payload through the write path
and assert the stored row is already clean — the read's cleaning is a
no-op on it. Red when the write stores raw and only the read cleans
(Plane's class: clean responses over dirty rows).

## Corrections carried from triage (NEVR-1097)

So no later doc repeats them:

1. The scout's "zero sanitize code in the tree" is correct for the
   failure-diagnostics path (grep for ansi/ESC/sanitize across `apps/`
   and `packages/` finds nothing on it) but the tree does carry sanitize
   code for other surfaces: `sanitizeAdapterHeaders` in llmgw, DOMPurify
   in the mermaid block, toolgw's own upstream-failure text. The defect
   is the absence of an ingest sanitizer on the runner's
   `failureMessage` path, not the absence of sanitization anywhere.
2. The scout's "11:21:51Z" cite for Plane #10542 was a
   transposed-digits slip; the merge time is 2026-12-11T07:01:21Z
   (corrected at triage).

## What this doc does and does not pin

- It pins the three laws. It implements FD1's ingest half —
  `apps/stellarc-node/src/failure-diagnostics.ts`, the two embed sites
  in `apps/stellarc-node/src/runner.ts`, and the tests that encode plays
  (a) and (b) — demonstrated red-when-broken and green-when-held.
- It does not implement FD2's surface and lands no UI code with it: the
  display half is pre-registered for the PR that builds the failed-run
  notice surface, which will land its own red-when-broken play.
- It does not amend the lifecycle contracts, the roadmap, or any sibling
  law doc.
- A surface not named here — a new notification, a new diagnostics feed
  — still meets these laws: the laws bind the class of thing, not an
  enumerated list of surfaces. That is the pre-registration's point.

[lifecycle]: ./agent-view-lifecycle-contracts.md
[roadmap]: ../ROADMAP.md
