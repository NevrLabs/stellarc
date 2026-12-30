# Attribution contracts — declared commit identity, unforgeable provenance, stated precedence (NEVR-1082)

> **Status:** Pre-registered 2026-12-10 (NEVR-1082, from the 2026-12-10
> competitors scout report NEVR-1080, PR #485 — squash-merged to `dev` as
> `565ca532` — and its NEVR-1081 triage; the scout's ADOPT Proposal 2, adopted
> as filed). Pattern: [scope-roots.md][scope-roots] (NEVR-603, PR #250) is the
> landed in-tree reference for the sourced, pre-registered scout-doc pattern;
> `docs/design/machine-credential-contracts.md` is the pending sibling on open
> PR #476 (NEVR-1067) — complementary, never duplicative. Seams re-read on
> `effect/v4` at `a0449ec7`; every file:line below is that commit's.

> **What this is.** The attribution half of the agent-honesty doctrine, pinned
> as law **before the surfaces that need them exist** — the F4/F5/F6
> pre-registration pattern in
> [agent-view-lifecycle-contracts.md][lifecycle]: pin the contract first, so
> the day the surface lands it is born pinned. ADR 0018 §10 already owns the
> authority relation — a token is identity, not authority ([ADR 0018][adr0018],
> §10) — and this doc cross-references it, never restates or amends it.
> NEVR-199's push attribution (`apps/stellarc-node/src/pushes.ts`) is the
> tree's only in-tree attribution seam, push-side and post-hoc —
> cross-referenced, never edited. Sibling law docs keep their own ground:
> [scope-roots.md][scope-roots] owns the per-route scope-root inventory (its
> line (b) is A2's nearest in-house kin); the pending
> `machine-credential-contracts.md` owns what a machine credential **is** and
> when it dies; this doc owns **who a run's commits belong to, how an external
> channel's authorship is proven, and where the agent reads which identity
> wins**.

> **Provenance.** Four vendors converged on one attribution doctrine in one
> window. **Multica #12397** (MUL-10855, merged 2026-12-09T20:11:44Z,
> +3,697/−138, body-verified at triage, re-pulled exact) shipped managed bot
> Git identity: per-worktree bot author `<AgentName> (Multica)`,
> `multica[bot]` committer, triggerer `Co-authored-by` trailer "or clean
> omission when unlinked/unattended", repocache identity isolation, a
> credential helper, and a `prepare-commit-msg` hook — credentials resolved
> per operation, never persisted in the workdir. **Multica #12447**
> (MUL-10932, merged 2026-12-10T04:26:12Z, +27/−2, body-verified) is the
> precedence-honesty half: the brief's rule and the per-turn Managed Git
> Identity block disagreed — root cause "Neither one says which wins"; "The
> agent reports that it changed the author, but commits still go out as
> `<Agent> (Multica)`"; the fix is the per-turn `BuildGitIdentityBlock` — "do
> not change `user.*`, `author.*` or `committer.*` config, even when asked" —
> so that "the precedence lives in the brief; the exception lives in the
> per-turn block" and "the brief stays the same in every workspace mode, so
> the prompt-cache prefix is unaffected." **Multica #12478** (MUL-10961,
> merged 2026-12-10T09:55:11Z, +3,595/−211, body-verified) made comment
> provenance "strictly unforgeable (server-stamped only)": `actor_source` is
> stamped "solely from server-set" transport context — "external REST callers
> cannot forge it" — rendered distinctly in the timeline. **GitHub Desktop
> 4.0** (changelog 2026-12-10, entry re-pulled verbatim at triage) shipped
> per-account commit authorship from the host side: "your commits still used
> the name and email from your Git configuration, so a commit in a work
> repository could carry your personal email, or the reverse"; "each account
> gets its own commit identity." **Cursor** (changelog 2026-12-07, re-rendered
> at triage): agents "run as the teammate who is steering their work… open
> pull requests and credit commits under their name, and bill usage to them"
> — attribution as an acting-principal declaration. **Paseo #12819** (merged
> 2026-12-10T07:39:39Z, +859/−7, body-verified) persists untrusted provenance
> on the branch itself — the counter-example A2 must explicitly distinguish.
> Stellarc has none of it pinned; the three laws are pre-registered here.

> **How to use.** Every law carries its precedent, the seam it pre-registers
> against, and one named regression play in the `attribution:` namespace. The
> plays are pre-registered only — red-when-broken at implementation time,
> **not implemented now**, and no test lands with this doc. At implementation
> time each play is demonstrated **red when the law is broken, green when it
> holds** (sabotage-and-revert) and stays in the suite as the law's guard.
> Briefs for the surfaces that grow these seams quote these laws as
> acceptance criteria and link this doc; they do not fork them.

> **Namespace.** A1–A3 are **this doc's** law ids — the per-doc
> law-namespace pattern (B/E/F/G in [agent-view-lifecycle-contracts.md][lifecycle];
> M in the pending machine-credential-contracts.md).
> [agent-view-lifecycle-contracts.md][lifecycle] **also has a section A** —
> its A1–A3 are render-first laws for `apps/web`; the collision is exactly why
> plays are namespaced (`attribution: …`), never cited as bare law ids.

## The pre-registration moment

Stellarc has **no git-identity surface** (grep-verified at `a0449ec7`:
`git config`, `credential.helper`, `co-authored`, `user.name`, `author.*`,
`committer.*` across `apps/` and `packages/` return only UI display fields —
user names and emails in kaneo-legacy's foreign-data surfaces). The runner
spawns each harness in a node-owned workdir
(`apps/stellarc-node/src/runner.ts:423-424`, `cwd: hooks.workdir`; D14 — the
node owns the workdir) and never sets an identity, so a run's commits land
under whatever the workdir's local or the host's global git config happens to
carry — the accident A1 forbids. The tree's only attribution is push-side and
post-hoc (NEVR-199, `apps/stellarc-node/src/pushes.ts:8-18`:
`snapshotPushState`/`collectPushes` count reflog entries — "the plane never
runs git"), and the node already strips userinfo from remote URLs before a
push fact leaves the node (D16 — the plane stores references, never values),
the in-tree ancestor of A1's credential rule. On the comment side, authoring
records the caller's id only —
`packages/kaneo-legacy/src/activity/controllers/create-comment.ts:23-28`
inserts `{taskId, type, userId, content}` with no channel field (grep
`actor_source`: zero hits) — and the event log's `actor` is a text column
(`packages/db/migrations/0001_foundation.sql:9`).

That absence is the moment. The attribution lane is the field's most active
convergence (four vendors in one window, above), and the day a git-identity
or external-channel comment surface lands — bot mode, a per-run author, an
MCP-authored comment — these three laws must already be pinned. This doc is
that pin.

## A. The three laws

### A1 — Commit attribution is a declared contract, never an accident of host config

**Precedent.** Multica #12397 (MUL-10855, merged 2026-12-09T20:11:44Z):
managed bot Git identity with per-triggerer attribution; workspace mode
`bot|host`, default-safe for new workspaces and reversible for existing ones;
credentials resolved per operation, never persisted in the workdir. GitHub
Desktop 4.0 (2026-12-10): "each account gets its own commit identity" —
closing the host-config accident from the other side of the same window.

**Law.** A run's commits carry an identity **the plane chose** — a bot
identity with per-triggerer attribution (a `Co-authored-by` trailer or
author-pairing), or the triggerer's own identity — under a workspace-level
mode that is **default-safe and reversible**. The chosen identity is a
declared contract the brief and the workdir both state, never a value
inherited from host or global git config. Credentials used for push/fetch
**never persist in the workdir**; the node resolves them per operation (D16:
the plane stores references, never values — the discipline `pushes.ts`
already practices when it redacts remote URLs).

**Seam.** The harness spawn and the workdir it owns. Today the runner spawns
with `cwd: hooks.workdir` and no identity (`runner.ts:423-424`), and the
tree's push attribution deliberately reads only what git itself records
(NEVR-199, `pushes.ts:69/85` — reflog counts, never identity). The law
pre-registers the identity half that is missing: whatever mechanism later
sets a workdir's git identity, it is the plane's declared choice, stated
where the agent reads it (A3) and attributed on the commit itself, not the
log. Cross-reference, not overlap: ADR 0018 §10 — the chosen identity is
still **identity, not authority**; nothing about a commit's author grants
permissions, and the live decision (`POST /v1/decisions/authorization`) never
reads an author.

*Regression play:* `attribution: a run's commits carry the contract's
identity` — run a task in bot mode; read the commit itself (author +
trailers), not the log, and assert the bot identity plus the triggerer
attribution. Red when a run's commit carries an identity that is not the
contract's — the host-config accident.

### A2 — Provenance is server-stamped and unforgeable

**Precedent.** Multica #12478 (MUL-10961, merged 2026-12-10T09:55:11Z):
`actor_source` for external-channel comments is "strictly unforgeable
(server-stamped only)" — set "solely from server-set" transport context,
"external REST callers cannot forge it," rendered distinctly in the timeline.

**Law.** A comment or event authored through an external channel (an MCP
surface, an integration) carries a **source channel set only by the server
from transport context, never accepted from the payload**; the timeline
renders it distinctly, so a reader can always tell what spoke. The stamp is
authoritative at write time and survives every replay and derivation of the
row it stamped.

**Seam.** Comment and event authoring. Today `create-comment` records the
caller's id and nothing else (`create-comment.ts:23-28`), and the event log's
actor is free text (`0001_foundation.sql:9`). The nearest in-house kin is
[scope-roots.md][scope-roots] line (b) — actor/identity fields are
**server-derived**: audit rule R13 refuses request schemas declaring
server-derived actor field names, and decode constructs from the declared
struct so body-supplied actor keys are dropped before the handler runs. A2
extends that discipline from *who* to *through which channel*: the channel is
likewise server-derived, and a payload that offers one is dropped, not
honored. **Paseo #12819, distinguished:** it persists `untrustedSource` on
the branch itself (`branch.<name>.paseoUntrustedSource` in git config) so
derived worktrees keep the approval gate — a trust annotation for foreign
branches, persisted where git state lives. A2's stamp is the opposite
direction on every axis: server-set from transport context at write time,
never client-persisted, never payload-supplied. What they share is survival:
Paseo's marker must survive worktree derivation; A2's stamp must survive
replay and re-render. The day an external-channel comment surface lands, both
halves are law: stamped only by the server, still stamped after replay.

*Regression play:* `attribution: an external-channel comment is stamped, a
forged header is not` — create a comment through the external channel and
assert the source stamp; replay the same request on the internal API with the
header set and assert it is NOT stamped. Red when a payload- or
header-supplied channel reaches the row, or when an external-channel comment
loses its stamp.

### A3 — Precedence is stated where the agent reads it

**Precedent.** Multica #12447 (MUL-10932, merged 2026-12-10T04:26:12Z): two
agent-facing rules disagreed, "Neither one says which wins," and "The agent
reports that it changed the author, but commits still go out as `<Agent>
(Multica)`" — a silent discard the agent read as success. The fix: "the
precedence lives in the brief; the exception lives in the per-turn block,"
with the brief byte-identical across workspace modes so the prompt-cache
prefix is unaffected.

**Law.** When a mechanism owns a value the agent could also write — git
identity, author fields — the agent-facing **brief states the mechanism wins
and names the override path**; an agent never reports success on an override
a mechanism silently discards. The static brief stays **byte-identical across
modes** (prompt-cache prefix stability); the mode-specific exception rides
the per-turn block.

**Seam.** The wire prompt the node composes. Today the seed is
`task.agent.instructions` + resume digest + the task prompt, sent verbatim
over ACP `session_prompt` (`runner.ts:665-668`, `:685`), and no git-identity
rule exists anywhere the agent reads (grep-verified: zero hits). The law
pre-registers the shape for the day a managed identity lands: the precedence
sentence lives in the static instructions — byte-identical in every mode —
and the mode-specific exception (the per-turn identity block, the override
path) rides the per-turn message, exactly where NEVR-415 already puts attempt
continuity (the digest composed before the prompt so the model reads it as
context, not instruction — the same honesty family: what the agent reads must
state what actually governs).

*Regression play:* `attribution: the brief is byte-identical across modes` —
diff the agent-facing brief rendered in both modes; assert zero difference,
with the exception block present only in the per-turn message. Red when a
mode leaks into the static brief, or when the mechanism's precedence is
unstated where the agent reads it.

## Corrections carried from triage (NEVR-1081)

So no later doc repeats them:

1. The scout's "the `machine-credential-contracts.md` shape, open PR #476"
   cites a doc that is not in-tree at `a0449ec7` — it rides open PR #476
   (NEVR-1067). The landed in-tree pattern reference is
   [scope-roots.md][scope-roots] (NEVR-603, #250); #476 is the pending
   sibling. (The same correction the 12-09 triage recorded for the same
   class of citation.)

## What ADR 0018 §10 already says (cross-referenced, never restated)

The authority relation is ADR 0018 §10's: "A token is identity, not
authority" — a token that still verifies proves what the issuer signed, and
the live decision `POST /v1/decisions/authorization` is where "what is
allowed now" is answered. The attribution laws are deliberately orthogonal
to it: A1's chosen commit identity and A2's channel stamp are **facts about
provenance, never inputs to authorization** — no handler consults a commit's
author or a comment's channel to decide what a principal may do, and nothing
in these laws grants or narrows authority. ADR 0018 is not edited by this
doc.

## What NEVR-199 already says (cross-referenced, never edited)

The push-side seam (`apps/stellarc-node/src/pushes.ts`, NEVR-199, "the plane
never runs git") attributes pushes post-hoc from reflog counts — reading only
what git itself records durably, and redacting userinfo from remote URLs
before a push fact leaves the node (D16). A1 does not narrow or amend it:
push attribution stays a post-hoc fact about what the workdir's git did; A1
pre-registers the identity half that today is absent — who the commits that
produced those pushes belong to. The two compose: the reflog proves a push
happened; the commit proves whose it was.

## What this doc does and does not pin

- It pins the three laws and pre-registers their plays. It implements
  nothing: no app code, no protocol or schema change, no new dependency, no
  CI change, no test — the plays go red-when-broken at implementation time.
- It does not amend ADR 0018, NEVR-199's `pushes.ts`, the roadmap, or any
  sibling law doc.
- A surface not named here — a new comment channel, a new authorship field —
  still meets these laws: the laws bind the class of thing, not an enumerated
  list of surfaces. That is the pre-registration's point.

[scope-roots]: ./scope-roots.md
[lifecycle]: ./agent-view-lifecycle-contracts.md
[adr0018]: ../adrs/0018-stellarc-identity-provider.md
