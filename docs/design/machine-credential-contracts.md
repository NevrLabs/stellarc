# Machine-credential contracts — distinct classes, bounded issuance, per-principal identity (NEVR-1067)

> **Status:** Pre-registered 2026-12-09 (NEVR-1067, from the 2026-12-09
> competitors scout report NEVR-1063 and its NEVR-1064 triage; scout PR #472,
> squash-merged to `dev` as `255b5941`; the scout's ADOPT Proposal 2, adopted
> as filed). Pattern: [scope-roots.md](./scope-roots.md) (NEVR-603, PR #250)
> is the landed in-tree reference for the sourced, pre-registered scout-doc
> pattern; `docs/design/remote-node-preview.md` is the pending sibling on open
> PR #380 (NEVR-862). Seams re-read on `effect/v4` at `e328c95`; every
> file:line below is that commit's. Transport-binding admission amendment
> (M4) pinned 2026-12-11 (NEVR-1097, from the 2026-12-11 competitors scout
> report NEVR-1096 and its triage; scout PR #492 → `dev` `f5639741`;
> precedents verified at triage: Paseo v0.21.1 release note read in full,
> #12990 body-verified). M4's surface does not exist in-tree, so it cites no
> file:line — the M1–M3 citations are unchanged.

> **What this is.** The issuance, identity and transport-binding-admission
> halves of the machine-credential doctrine, pinned as law **before the
> surfaces that need them exist** — the F4/F5/F6 pre-registration pattern in
> [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md):
> pin the contract first, so the day the surface lands it is born pinned.
> ADR 0018 §10 already owns the authority half — a token is identity, not
> authority ([ADR 0018][adr0018], §10) — and this doc cross-references it,
> never restates or amends it. Sibling law docs keep their own ground:
> [scope-roots.md](./scope-roots.md) owns the per-route scope-root inventory;
> this doc owns what a machine credential **is**, what its issuer may put in
> it, and when it dies.

> **Provenance.** Three vendors completed one doctrine in three weeks:
> **Multica** v0.10.0 (2026-11-16, #10704/#10723) separated credential
> classes — task tokens `mat_` / cloud-node `mcn_` inherit the owner's
> workspace role, so a machine credential could publish/install plugins,
> approve MCP tools, issue standing plugin tokens; `RequireHumanActor` on 12
> routes plus handler-level backstops; "role ≠ credential class." **Devin**
> (changelog, 2026-12-08) bounded issuance: "Organization members who manage
> service users can no longer assign a service user a role, or create a
> credential for one, with permissions beyond their own" (rendered changelog
> read in full, re-verified verbatim at triage). **Paseo** #12599 (merged
> 2026-12-08T18:20:41Z, +1,242/−277, "fix(server): bind /mcp/agents callers
> with per-agent capability tokens"; body-verified, re-pulled exact at
> triage) made machine identity per-principal and revocable at every exit.
> **Paseo** v0.21.1 (released 2026-12-11T09:41:27Z, release note read in
> full) supplied the fourth law's rollback clauses five hours after v0.21.0
> shipped #12823's transport-locality gate: #12990 (merged
> 2026-12-11T08:32:46Z, body-verified; the #12981 QA matrix — a closed
> issue, not a PR — is the gate's failure catalog). Stellarc has one of the
> three halves pinned; the other two, and the transport-binding half M4
> adds, are pre-registered here.

> **How to use.** Every law carries its precedent, the seam it pre-registers
> against, and named regression play(s) in the `credential:` namespace. The
> plays are pre-registered only — red-when-broken at implementation time,
> **not implemented now**, and no test lands with this doc. At implementation
> time each play is demonstrated **red when the law is broken, green when it
> holds** (sabotage-and-revert) and stays in the suite as the law's guard.
> Briefs for the surfaces that grow these seams quote these laws as
> acceptance criteria and link this doc; they do not fork them.

> **Namespace.** M1–M3 are **this doc's** law ids — the per-doc
> law-namespace pattern (B/E/F/G in
> [agent-view-lifecycle-contracts.md][lifecycle]; P in
> permission-evaluation-contracts.md). They are unrelated to the milestone M1
> in [docs/ROADMAP.md][roadmap] ("Tracker parity on Effect") — a different
> document's different M.

## The pre-registration moment

App provisioning today is platform-owner-only, and **no member-scoped
credential-issuance path exists**: `provisionApp` is the tree's only
`oauthClient` INSERT (`apps/stellarc-auth/src/apps.ts:206`), owner-gated by
`requirePlatformOwner` (`apps.ts:199`) with `clientCredentialsScopes` pinned
to `["apps:register"]` and `scopes` to `["openid", "profile", "email"]`
(`apps.ts:210`). The ceiling and role-grant writes carry the same gate
(`setCeiling` `apps.ts:328`, `setRoleGrants` `apps.ts:350`), and no
secret-rotation surface exists at all — part of the same unpinned gap.

That absence is the moment. The issuer lane is the tree's most active line
(S1 `72362d0d` #414, S2 `428dfcaa` #419, S3 `92718f9d` #421, toolgw S1a
#459 / S1b #465 / S2a #468 / S2b #470). The day a member-scoped registration
or a delegated service credential lands, Devin's law must already be pinned,
and the per-principal identity of every machine credential it mints must
already be law. This doc is that pin.

## M. The laws

### M1 — Credential classes are distinct

**Precedent.** Multica v0.10.0 (#10704/#10723, 2026-11-16): machine
credentials never exercise human-only actions; "role ≠ credential class."

**Law.** A machine credential (an app's `client_credentials` token, a task
token) never exercises a human-only action: actions whose blast radius is
trust-bearing — plugin publish/install, standing-token issuance, owner
recovery, destructive workspace operations — require a human actor, enforced
at the handler, not inferred from the credential's inherited role. A machine
credential's role is its class, never an elevation of its owner's.

**Seam.** The handler layer of every trust-bearing route, present and future.
In-tree exemplars the law generalizes: the toolgw approval queue already
refuses **by class, not by permission** — a browser-channel decider that is
not a local human gets `Denied(403, "human_required")`, judged before the row
is even read (`apps/toolgw/src/tool-approval.ts:376-380`), while a
machine-channel accept is bounded to the decider's **own, undelegated**
approval under an explicit human-granted `approvals:accept` permission
(`tool-approval.ts:397-403`). The Gateway console's `/manage/*` mutations
take only the Gateway's own cookie session — a local human with `manage`,
"which an issuer token can never carry" (ADR 0018 §11). The issuer's `/v1`
management mutations are `requirePlatformOwner`.

The refusal must name the class. A bare permission error on a human-only
action implies elevation is possible — that the credential could *earn* the
action — which is exactly the misreading M1 exists to kill.

*Regression play:* `credential: a machine credential never reaches a
human-only action` — a `client_credentials` token calls a trust-bearing
route; assert the refusal names the credential class, not a permission error
that implies elevation is possible. Red when a machine credential is admitted
to a human-only action by role inheritance.

### M2 — A delegated credential's authority is bounded by its granter at issuance

**Precedent.** Devin, changelog 2026-12-08: a member who manages service
users can no longer give one a role, or a credential, with permissions beyond
their own.

**Law.** A member who registers an app, creates a service credential, or
assigns a role to a machine principal cannot grant any scope, role, or
permission beyond their own — **checked at issuance (the write), never
discovered at use (the read)**. Revoking the granter's authority bounds
every credential they issued.

**Seam.** The issuance writes. Today every issuance-side scope pin is the
platform owner's: `provisionApp`'s INSERT pins the machine scope to
`apps:register` (`apps.ts:206-210`), and the manifest route an app's machine
token can then use is scoped by exactly that pin (`PUT
/v1/apps/:app/manifest`, audited as `client:${clientId}`, `apps.ts:308`). No
member-scoped issuance path exists — so the law pre-registers the bound
before the surface. It is the write-side dual of two in-house rules it stays
complementary to, never contradictory: ADR 0015 §6's frame token ("Allows:
Only what both the user's own rights and the org's grants to the app allow
(D3)", checked on every call "as they are now, not as they were when the
token was minted") and ADR 0018 decision 4 (an agent "never inherits its
creator's rights. Delegation ... may only narrow").

M2 carries two registered plays because its two sentences are separately
testable claims — the write-side bound, and the granter-revocation bound. The
house rule's intent (every testable claim has a named guard) is preserved.

*Regression play:* `credential: a member cannot register an app with scopes
beyond their own` — a member with `apps:register` requests a client carrying
a scope they lack; assert the issuance is refused **with the class named**
(not discovered at first use). Red when the issuance succeeds and the
over-scope surfaces later, at use.

*Regression play:* `credential: revoking the granter bounds what they issued`
— the granter's role is lowered; assert the issued credential's effective
authority follows **at the next live decision** — ADR 0018 §10's "when a
change takes effect," not an instantaneous recall; output already authorized
is not withdrawn. Red when the issued credential keeps authority the granter
no longer has, past the live decision's bounds.

### M3 — Machine identity is per-principal and revocable at every exit

**Precedent.** Paseo #12599 (merged 2026-12-08T18:20:41Z, +1,242/−277):
per-agent in-memory 256-bit capability tokens on `/mcp/agents`,
SHA-256-indexed, `timingSafeEqual`-compared, stripped before disk, revoked on
close/archive/delete/failed-launch/shutdown, re-minted on resume. The shared
daemon-wide token with a query-string `callerAgentId` parameter is dead.

**Law.** A machine credential identifies exactly one principal (per-app,
per-task, per-agent), is never a shared token plus self-declared identity,
and is revoked at every terminal transition of its principal — close,
archive, delete, failed launch, shutdown — re-minted on resume.

**Seam.** Machine-credential minting, and the principal's terminal
transitions. The per-principal half already holds in-tree: the issuer's
machine tokens name the App's client alone (`client_credentials`, no `sid`;
one client per audience — ADR 0018 §10), and the Gateway's static credentials
are per-principal rows (`gw_credential.principal` → `gw_principal`,
`packages/core-auth/src/store.ts:54`; lookups enforce `NOT revoked AND
expires_at > now()`, `store.ts:396`; revocation is a flag flip,
`store.ts:332`). The Gateway even practices re-mint-before-expiry for its
own machine token (held "until 30 s before its `exp`", ADR 0018 §11). What
is unpinned is the **exit discipline** — nothing ties revocation to the
principal's terminal transitions, so a credential can outlive its principal
— and the never-a-shared-token rule: Paseo's dead pattern (one shared token
plus a caller-supplied identity parameter) must never grow here; identity is
read from the credential's own binding, never from a query string or a body
field.

*Regression play (registered from the law's own text — the issue's play list
names M1's and M2's two sentences; each law carries a play):* `credential: a
machine credential names one principal and dies at every exit` — mint a
credential bound to one principal; drive each terminal transition of that
principal (close, archive, delete, failed launch, shutdown); assert the
credential is refused after each, and a resumed principal gets a re-minted
one. Assert a shared credential plus a caller-supplied identity is refused —
identity comes from the credential's own binding. Red when any terminal
transition leaves the old credential usable, or when a self-declared identity
parameter is trusted.

### M4 — Transport-binding admission

**Precedent.** Paseo's five-hour revert. #12823 (merged 2026-12-10T07:41:14Z,
"restrict local-credential admission to local transports") shipped in v0.21.0
(released 2026-12-11T04:47:07Z) a gate that keyed `local-credential`
admission on the daemon's `listen` address — a deployment property — locking
out every non-loopback bind (Docker bridge `172.17.0.1`, LAN), passwordless
daemons included. #12990 (merged 2026-12-11T08:32:46Z, body-verified)
reverted it for v0.21.1 (released 2026-12-11T09:41:27Z) — "so
`$PASEO_HOME/local-credential` (`0600`) remains purely a filesystem-protected
secret regardless of `daemon.listen` bind address." The release note,
verbatim: "Fixed Desktop and local CLI on `0.21.0` rejecting the daemon
password (and blocking passwordless daemons) when `daemon.listen` uses a
non-loopback primary address." The revert is the law: a gate that keys
authentication on where the service listens, not where the peer connects
from, locks out the legitimate case it was named for.

**Law (three clauses, as filed by the amendment).**

1. **A transport-locality admission gate keys on the peer's actual locality
   (the connection's source), never on the service's listen address.** A
   non-loopback listen with a local peer is the legitimate case; a
   deployment property is not an adversarial signal.
2. **A filesystem-protected local secret (0600, owner-scoped path) admits on
   its protection, not on the socket's shape.** Where stronger binding is
   needed, it is a separate credential class, not a re-keying of the
   existing one.
3. **The fallback invariant: a rejected or stale credential never shadows or
   blocks the next factor.** An explicit password (or env-provided
   equivalent) is always attempted when the primary credential is refused; a
   factorless (passwordless) service never answers "Incorrect password" —
   there is no password to be incorrect.

**Seam.** The admission path of any local credential Stellarc ever grows — a
daemon, a node connector, a local CLI against a service. The surface does
not exist today: no transport-locality admission code, no local-credential
concept anywhere in the tree, and no transport-binding lines in this doc
before the amendment (grep-verified on the PR head — the only `local` hits
were M1's human-class lines), so this law adds a fourth pin rather than
re-keying an existing one. Pure pre-registration: the day a local credential
lands, it is born with the rollback clauses already pinned. The clauses lean
on the earlier laws — clause 2's "a separate credential class, not a
re-keying" is M1's class discipline, and clause 3's named refusal ("no
password configured", never a misleading "Incorrect password") is M1's rule
that the refusal names the class.

M4 carries four registered plays, as filed by the amendment.

*Regression play:* `credential: admission keys on the peer, never the listen
address` — bind a service non-loopback (Docker bridge, LAN), connect from a
local peer presenting a valid local credential; assert admission succeeds.
Red when the gate keys on the listen address — the #12823 shape, the exact
failure v0.21.1 reverted.

*Regression play:* `credential: a stale local credential falls back to the
explicit password` — present a stale local credential together with a valid
explicit password; assert authentication succeeds — the next factor is
attempted, with no lockout loop. Red when the stale credential shadows or
blocks the password.

*Regression play:* `credential: a passwordless service never answers
incorrect password` — authenticate against a passwordless daemon; assert the
refusal carries the correct "no password configured" class, never
"Incorrect password." Red when a factorless service misnames a factor it
does not have.

*Regression play:* `credential: a wrong password rejects cleanly without
looping` — present a wrong password; assert one clean rejection and no retry
loop. Red when a wrong password sends the auth path into a loop.

## Corrections carried from triage (NEVR-1064)

So no later doc repeats them:

1. The scout's "the remote-node-preview.md scout-doc pattern" cites a doc
   that is not in-tree (neither at the filing HEAD `d5bd65a6` nor at
   `e328c95`): it rides open PR #380 (NEVR-862). The landed in-tree pattern
   reference is [scope-roots.md](./scope-roots.md) (NEVR-603, #250); #380 is
   the pending sibling.
2. The scout's "secret rotation is owner-only (`:328`, `:350`)" mislabels
   those lines: they are `requirePlatformOwner` gates on `setCeiling` and
   `setRoleGrants` (`apps.ts:328`, `apps.ts:350`). No secret-rotation surface
   exists at all — which is part of the same unpinned gap this doc
   pre-registers against.

## What ADR 0015 already says (read first, kept complementary)

ADR 0015 §6 states two pieces adjacent to these laws; this doc cites them and
adds, never contradicts:

- The **frame-token rule**: "Allows: Only what both the user's own rights and
  the org's grants to the app allow (D3)," with grants checked on every call
  "as they are now, not as they were when the token was minted." That is the
  **use-side** intersection for a token that names a user. M2 pins the
  **write-side** bound for a credential a member issues to a machine
  principal. Together they close the loop Devin closed; neither restates the
  other.
- The **`gw_delegation` shape**: "actor, subject, audience, actions, expiry,
  narrowing only" — the in-house precursor of M2's bound (a delegation may
  only narrow) and of ADR 0018 decision 4's "may only narrow."

ADR 0015 states nothing of credential classes as such (M1), nothing of
per-principal revocation at every exit (M3), and nothing of transport-binding
admission (M4) — it has no `listen`/locality lines at all: its backend token
is org-grants-shaped, and its duty table gives the daemon no revocation
discipline. All four laws are new here.

## What ADR 0018 §10 already says (cross-referenced, never restated)

The authority half is ADR 0018 §10's: a token is identity, not authority, and
the live decision `POST /v1/decisions/authorization` is where "what is
allowed now" is answered. M2's granter-revocation claim is **witnessed**
through that decision, and its timing is §10's "when a change takes effect":
a change is seen by every live decision the issuer reads after it; a check
covered by an earlier answer keeps it until the earlier of `expires_at` and
60 s after that answer arrived; output already authorized is not recalled. A
regression play asserting authority "follows at the next live decision"
asserts within those bounds, never an instantaneous recall. ADR 0018 is not
edited by this doc, and it states nothing of transport-binding admission
either — its only loopback mentions are the origin check's "loopback
development excepted" and the S1 fixture's loopback socket, neither an
admission gate; M4 is new here as well.

## What this doc does and does not pin

- It pins the four laws and pre-registers their plays. It implements
  nothing: no app code, no protocol or schema change, no new dependency, no
  CI change, no test — the plays go red-when-broken at implementation time.
- It does not amend ADR 0018, ADR 0015, the roadmap, or any sibling law doc.
- A surface not named here — a new credential class, a new issuance route —
  still meets these laws: the laws bind the class of thing, not an
  enumerated list of routes. That is the pre-registration's point.

[adr0018]: ../adrs/0018-stellarc-identity-provider.md
[adr0015]: ../adrs/0015-apps-clients-and-arclet.md
[lifecycle]: ./agent-view-lifecycle-contracts.md
[roadmap]: ../ROADMAP.md
