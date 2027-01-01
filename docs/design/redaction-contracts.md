# Redaction-before-storage contracts — masked before the store write, on every surface agent text enters (NEVR-1322)

> **Status:** Pre-registered 2026-12-25 (NEVR-1322, from the 2026-12-25
> competitors scout report NEVR-1319 and its NEVR-1320 triage; scout PR #629,
> squash-merged to `dev` as `962998a4` at 2026-12-25T19:33:53Z after
> claim-level re-verification; the scout's ADOPT Proposal 2, adopted as filed,
> with the triage's four precisions carried below). Pattern:
> [scope-roots.md](./scope-roots.md) (NEVR-603) is the landed in-tree
> reference for the sourced, pre-registered scout-doc pattern;
> `machine-credential-contracts.md` (NEVR-1067, open PR #476) and
> `failure-diagnostics-contracts.md` (NEVR-1099, open PR #494) are the
> pending siblings. Seams re-read at pickup on `main` at `fabf9954` — the
> lane had moved since the filing head `228c113a` — and both line numbers
> below are exact at both heads.

> **What this is.** The credential half of the write-path discipline, pinned
> as law **before the write paths exist** — the F4/F5/F6
> pin-before-the-surface pattern in
> [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md):
> pin the contract first, so the day the surface lands it is born pinned.
> Sibling law docs keep their own ground:
> `failure-diagnostics-contracts.md` owns what a stored *diagnostic* may
> contain (ANSI and control bytes) and the write-path timing law both docs
> share; this doc owns what *agent-authored text* may contain at rest and in
> the log — which token formats are recognized, when they are masked, and
> what a recognizer may never do. [scope-roots.md](./scope-roots.md) keeps
> the authorization inventory; nothing here restates it.

> **Provenance.** Multica converged the family in public. #13862
> (MUL-10269, merged 2026-12-25T11:56:40Z, +612/−50, title and body re-read
> at triage: "fix(redact): mask credentials in agent comments, question
> cards, run results and errors (MUL-10269)") extended masking from one
> surface — `redact.Comment`, recognizable formats, comments only — to every
> surface agent text enters: agent comments, question cards **and their
> answer quotes**, run results, cancel acknowledgements, failure
> diagnostics — **stored and logged**, with ordinary prose and code
> unchanged and human comments never touched. The same-window vendor
> cadence shows what a recognizer set actually runs at: four formats in two
> days (the family table below), plus the 2026-12-19 save-time scanning row
> (MUL-10283): scan at save time, not read time — R1's timing, pinned
> independently.

> **How to use.** Every law carries its precedent and its seam; the two
> pre-registered regression plays live in the `redact:` namespace. Both are
> **pre-registered only** — named and specified here, to be demonstrated
> red-when-broken / green-when-it-holds at implementation time, against
> whatever write path exists by then; **no test lands with this doc** (the
> M4 no-landed-tests narrowing — the NEVR-1067/NEVR-1169 convention).
> Briefs for the surfaces that grow these seams quote these laws as
> acceptance criteria and link this doc; they do not fork them.

> **Namespace.** R1–R5 are **this doc's** law ids — the per-doc
> law-namespace pattern (FD in the failure-diagnostics doc; M in
> machine-credential; B/E/F/G in
> [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md)).
> They are unrelated to any milestone ids in [docs/ROADMAP.md](../ROADMAP.md).

> **Citation discipline.** File paths in code spans are repo-root-relative
> and resolve in this tree; line numbers ride as prose or bare-file spans
> (`store.ts:599`), never inside a root-prefixed span — the NEVR-1068
> prose-links gate resolves every root-prefixed code span in docs/design
> against the tree, and a span like packages/agents/src/store.ts:599 is not
> a file. The 2026-12-25 scout report itself lives on `dev` (its file
> docs/scout/2026-12-25-competitors.md, at dev `962998a4`), not on `main`:
> it is cited here by issue number and PR, never as an in-tree link.

## The pre-registration moment

The defect is an absence with a deadline. Redaction in this tree is
infrastructural, and it is already R1-shaped — it masks before the store —
but it has never once touched agent-authored text. Exactly two families:

- **SQL tracing spans** — `redactStatement` (`packages/db/src/index.ts`,
  line 51): wraps every client-kind SQL span so `db.query.text` and
  `db.statement` are never recorded as span attributes; the statement text
  never reaches the trace.
- **Git remote URLs** — `redactRemoteUrl` (`packages/agents/src/store.ts`,
  line 599): strips userinfo (`user:pass@`, `token@`) from remote URLs at
  the plane boundary — defense in depth behind the node-side `redactRemote`
  (`apps/stellarc-node/src/pushes.ts`), which strips before a push ever
  leaves the node (D16: the plane stores references, never values). The
  plane re-redacts on every push write — the transcript item, the
  `agent_task_push` row, the `task_pushed` event — so no read path ever
  sees a raw URL.

Meanwhile the surfaces that will carry agent text are being born now.
apps/web's comment surface is fixture strings today
(`apps/web/src/fixtures/data.ts`, `apps/web/src/fixtures/workflows.ts`) —
no agent-authored text surface exists yet; the diagnostics lane's ingest
half is already in flight as open PR #494 (NEVR-1099, head `agent/nevr-1099`,
base `main`, open at zero review decisions at triage); the write-path half
this lane pins does not exist at all. That absence is the moment: R1–R5 are
pinned **before the write paths exist**, so the day each lands it is born
pinned. Multica's family is what the same surfaces cost when the pin is
late: five PRs, two days, one surface family.

## The precedent — Multica's redaction-before-storage family

| PR | MUL | Merged (UTC) | Δ | What it masked |
|---|---|---|---|---|
| #13862 | MUL-10269 | 2026-12-25T11:56:40Z | +612/−50 | credentials in agent comments, question cards, run results and errors — the surface-family extension |
| #13707 | — | 2026-12-24T08:39:55Z | +170/−3 | xAI API keys in agent output and comment scanning |
| #13735 | — | 2026-12-24T14:27:50Z | +173/−2 | DigitalOcean tokens in agent output and comment scanning |
| #13791 | MUL-12211 | 2026-12-25T05:10:44Z | +205/−2 | Shopify tokens in agent output and comment scanning |
| #13773 | MUL-12193 | 2026-12-25T06:56:53Z | +321/−5 | credential name/value pairs in YAML and JSON |

Plus the timing row: **MUL-10283** (2026-12-19) — save-time scanning: scan
at save time, not read time. Every row above was re-pulled exact by number
at the NEVR-1320 triage (title, merge timestamp, diff size).

## R. The five laws

### R1 — Before storage, not after display

**Law.** A credential in a recognizable format is masked **before**
agent-written text is stored, returned, logged, or broadcast. Redaction
that happens only at render time is a violation: the store and the log
keep the raw token.

**Precedent.** MUL-10283 (2026-12-19): scan at save time, not read time.
The two infrastructural families are already this shape —
`redactStatement` keeps statement text out of the trace,
`redactRemoteUrl` keeps userinfo out of the row; R1 generalizes the same
timing to agent-authored text.

**Seam.** Every write path that persists agent-authored text: the comment
write, the question-card and answer-quote writes, the run-result write,
the cancel acknowledgement, the failure diagnostic. None exists yet —
#494's ingest half is the nearest vehicle — and the law binds the class,
not an enumerated list.

*Regression play (pre-registered):* `redact: masked before the store write`
— a recognizable token in an agent comment is masked before the store
write; the surrounding code span is untouched. When the comment write path
lands: seed an agent comment whose prose carries a recognizer-matched
token and whose fenced code block carries a credential-shaped literal;
assert the stored row — and the log record, and any broadcast payload —
carries the mask where the token was, that the token never round-trips
raw, and that the code block is byte-identical (R3). Red when the row is
raw and only the render masks — a store and log keeping the raw token is
the law's exact violation — or when the code block was masked too.

### R2 — Every surface agent text enters

**Law.** Comments, question cards and their answer quotes, run results,
cancel acknowledgements, failure diagnostics — stored **and** logged. Not
just the comment surface.

**Precedent.** Multica #13862 (MUL-10269): the extension from one surface
(comments only) to every surface agent text enters, in one PR — the
enumerated list there is the list here because it is the list of surfaces
agent text actually enters.

**Seam.** The surfaces are being born now (the moment section above). R2
carries no separately pre-registered play: it is the surface list across
which R1's play generalizes — every new surface's brief quotes R1's play
at its own seam.

### R3 — Ordinary prose and code stay as written

**Law.** A credential-shaped literal inside a code sample or a sentence
about the token's mechanics is not masked; only recognizer-matched token
formats are.

**Precedent.** Multica #13862: ordinary prose and code are unchanged.

**Seam.** The recognizer's own precision: a format match is a mask, a
shape resemblance is not. R3's negative half rides R1's play — the
untouched code span is that play's second assertion.

### R4 — Human text is never touched

**Law.** Human-written comments are never modified. Agent-authored text
only.

**Precedent.** Multica #13862: human comments are never touched.

**Seam.** Authorship is the boundary, not the content: the same
recognizer-matched token in a human comment stays as written. R4 is the
control in R1's play — the human comment in the same thread stays
byte-identical while the agent comment's token is masked.

### R5 — Recognition is a typed, tested set that grows by vendor

**Law.** An unknown vendor's token format is a **typed no-match** verdict
— never a crash, never a silent pass.

**Precedent.** The vendor cadence: four formats in two days (the family
table). A recognizer set that grows at that cadence meets unknown formats
constantly, so the verdict for them is part of the contract, not an
afterthought.

**Seam.** The recognizer's result type: match (with the mask), typed
no-match, error — three distinguishable outcomes. Adding a vendor is
adding a row to the tested set, never a new code path.

*Regression play (pre-registered):* `redact: unknown vendor is a typed
no-match` — an unknown vendor's token format returns a typed no-match
verdict — never a crash, never a silent pass. When the recognizer lands:
feed it a well-formed but unrecognized token format; assert the verdict is
the typed no-match value (distinguishable from match and from error), that
the input passes through unmasked (it is not a recognizer-matched format —
R3), that no exception escapes, and that the next vendor lands as a new
row in the tested set. Red on a crash, on a silent pass (an untyped
verdict or a masked-but-unmatched one), or on an unrecognized format being
masked anyway.

## Cross-links (prose only; no branch but this one is touched)

- **The ingest half — `failure-diagnostics-contracts.md`, open PR #494
  (NEVR-1099, head `agent/nevr-1099` → `main`).** FD and R are the two
  halves of one write-path discipline: FD1 sanitizes control bytes at
  ingest, R1 masks recognized credentials before the store — both
  before-storage laws over agent-authored diagnostics text, and FD3
  ("sanitize where you write") is the timing law the two share. When
  #494's failure-message write path lands, R1 binds it like every other
  agent-authored write. Cross-linked here by PR number in prose only;
  this lane never touches that branch.
- **The G-lane — the open train amending
  [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md)
  §G (PRs #348/#357/#378/#400/#447/#549/#566/#584, G7–G27: steering
  delivery, background-work surfacing, finish notification, the
  client-side send queue).** Those laws' surfaces are agent-authored write
  paths — a steered reply, a background answer surfacing in its
  conversation, a finish notification — so R1–R5 bind them the day they
  land; nothing here amends or restates a G law. Cross-linked in prose by
  PR number; this doc resolves independently of the G/B trains.

## Precisions from the pickup re-grep (NEVR-1322)

So no later doc repeats them:

1. The two-family count is the count of redaction on stored text streams.
   The re-grep at `fabf9954` also walks redact-named code on non-text
   channels — the legacy plugin config redactors (`redactBotToken`,
   `redactWebhookUrl` in `packages/kaneo-legacy`), toolgw's tool-call
   argument projection (`apps/toolgw/src/approved-write.ts`), the gateway's
   approval projection (`apps/stellarc-gateway/src/main.ts`) — none of it
   agent-authored text. The invariant this lane pins is zero redaction on
   agent-authored text, and that held at both heads.
2. The scout's "re-redacted on every read of `task_pushed`" is the write
   path: `recordAttemptPushes` re-redacts on every push write — the
   transcript item, the `agent_task_push` row, the `task_pushed` event —
   and no read path redacts because no read path ever sees a raw URL.
   That is R1's shape already, at the infrastructural seam.
3. `main` moved between filing and pickup (`228c113a` → `fabf9954`); the
   seam survived the move unchanged — both line numbers identical —
   because it was re-grepped, not trusted.

## What this doc does and does not pin

- It pins R1–R5 and pre-registers the two plays above. It lands **no app
  code, no dependency, no migration, and no test** — the M4
  no-landed-tests narrowing (NEVR-1067/NEVR-1169): the plays are
  red-when-broken at implementation time, not now.
- It does not amend the lifecycle contracts, the machine-credential or
  failure-diagnostics docs, the roadmap, or any sibling law doc, and it
  touches no open branch: `docs/design/redaction-contracts.md` is the
  entire diff.
- A surface not named here — a new notification, a new diagnostics feed —
  still meets these laws: the laws bind the class of thing, not an
  enumerated list of surfaces. That is the pre-registration's point.
