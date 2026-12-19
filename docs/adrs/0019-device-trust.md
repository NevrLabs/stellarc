# ADR 0019: Device trust — a device is a principal with its own keypair

Status: **proposed** (2026-12-19). Applies to the `effect/v4` lineage.

Source: the 2026-12-19 competitors scout report (NEVR-1229, PR [#547][scout],
squash-merged to `dev` as `7c59b117`), adopted at triage (NEVR-1230) as its
Proposal 1. Paseo's PR bodies were read by the scout; the numbers were
re-pulled exact at triage. The repo's seams were re-verified at `effect/v4`
`096b5bb8` — the S2 browser sign-in commit ([#531][s2]), HEAD at both filing
and pickup of this ADR.

How this relates to earlier decisions:

- **Amends [ADR 0018][adr0018] by reference, never by edit.** ADR 0018's file
  is never touched by this decision. The amendment notes live here (§15) and
  name the two migration sources — the Gateway's static `gw_credential` and
  the node's `STELLARC_NODE_TOKEN` — and record the seam ADR 0018 itself
  flagged: its *Open* research item deferring "token exchange, DPoP, device
  flow" to review evidence outside the repo.
- **Confirms [ADR 0011][adr0011] at the node.** A node is a least-privilege
  principal on untrusted hardware (charter [D14][charter]). DT1 makes what it
  authenticates with a keypair the node holds, not a static token in an
  environment variable that outlives the process.
- **Adds no principal kind.** Charter [D12][charter] keeps humans, agents and
  workflows first-class. A device is not a fourth kind: it is how an existing
  principal — a human at a client, or a node — authenticates, with its own
  keypair and its own revocation.
- **Rides [ADR 0015][adr0015] §5, not a new client.** One UI codebase, three
  clients — web, Tauri desktop, iOS and Android — against one control plane.
  No mobile project exists yet (`desktop/gen` is unborn); the contract is
  pinned before the second client, not after.

The laws in §13 are what this ADR pins. Everything else — glossary, inventory,
amendment notes, plays — exists to keep them sourced and falsifiable. The
surfaces §14 names exist on `effect/v4`; none of the contracts do. Nothing
here is built, and **no tests land with this document** (the M4 narrowing,
NEVR-1067/NEVR-1169): the two regression plays in §16 are pre-registered,
red-when-broken at implementation time.

One claim is recorded so nobody re-litigates it: a case-insensitive grep for
device/pairing/invite/challenge across ADR 0018's 852 lines returns exactly
two textual hits — the verb "challenge" in its review guidance (line 44, "what
review should challenge") and the *Open* sentence deferring "token exchange,
DPoP, device flow" (line 629). Neither is a normative concept. The claim
stands: ADR 0018 carries zero device, pairing, invitation or challenge
concepts.

## Glossary

| Term | Meaning | In the repo today |
|---|---|---|
| **device** | One client of the control plane: a browser, a desktop client, a mobile client or a node. Holds its own asymmetric keypair. | none — clients are implicit behind sessions and tokens |
| **device credential** | The registered public half of a device keypair, proven by answering a server-issued challenge. | `gw_credential` (static, 43 chars, digest-stored) |
| **pairing invitation** | Single-use, expiring, with a named audience and role; QR or link. Redeemed before any password check. | none |
| **pairing episode** | One attempt to redeem an invitation. | none |
| **challenge** | A server-issued nonce answered with a signature proof. | none |
| **proven device** | A device that has answered a challenge. | the browser behind a sign-in session, unmodeled |
| **existence oracle** | A reply that differs for a foreign id and a nonexistent one. | the Gateway's operator revoke path already refuses one (see §14) |
| **locality** | Server-derived: verified local IPC, or direct non-proxied loopback. Never client-claimed. | none |
| **capability gate** | A feature flag in server info, checked before a client uses a behavior. | none |

## Proposals

### 13. The laws (DT1–DT10)

Each law states the contract; the precedent line states where the field
already paid for the lesson. The laws are numbered in the §DT namespace,
grep-verified free across `docs/adrs/` at `096b5bb8`.

- **DT1 — A device is a principal with its own asymmetric keypair.** A
  browser, desktop client, mobile client or node authenticates by a
  server-issued challenge answered with a proof — never a shared password or
  a static token alone; a node never ships its credential in an environment
  variable that outlives the process.
  Precedent: Paseo [#13803][p13803] (+13,100/−560, merged 2026-12-19T03:46:43Z)
  — per-device Ed25519 keypairs, challenge/proof hello frames, typed
  rejection reasons, the `accessSchema` store (`access_policy`, `accounts`,
  `device_credentials`, `pairing_invitations`), a built-in non-revocable
  owner, unified admission. For the node's worst shape today, Paseo v0.22.0's
  private local daemon IPC family retired the replayable token file for its
  own CLI.
- **DT2 — Enrollment is by single-use pairing invitation** (QR or link, named
  audience and role, expiring). A host redeems an invite before it checks a
  password; a refused invite is dropped for that pairing episode only when the
  refusal accepts a password — a network error never drops it.
  Precedent: Paseo [#14006][p14006] (+1,522/−229) — an invite redeemed before
  the password check; a refused invite dropped only when the host's refusal
  accepts a password. [#14023][p14023] (+2,664/−497) — one pair-or-invite
  sheet, QR + link, name and role for someone else.
- **DT3 — Self-service revoke, no existence oracles.** A member sees and
  revokes only their own devices; a foreign and a nonexistent credential id
  fail identically (`permission_denied` for both); the built-in owner and the
  current device are never offered for revoke.
  Precedent: Paseo [#13998][p13998] (+702/−165) — "a foreign credential id
  and a nonexistent one both fail with `permission_denied`";
  [#14009][p14009] (+3,197/−156) — the protection sheet "revoking this device
  or the built-in owner is never offered", and `peekPublicKeyB64()` "never
  creates a key, so opening Devices never gives an unpaired device an
  identity".
- **DT4 — Tightening auth never locks out the operator turning it on.** The
  save that enables protection atomically enrolls the proven device;
  relay-only authentication evicts only relay callers, never direct ones.
  Precedent: Paseo [#13998][p13998] — the relay lockout guard with atomic
  proven-device enrollment on the save that turns protection on; direct
  callers never evicted by relay-only auth.
- **DT5 — Refusals are typed and stable.** The client renders its own recovery
  copy for known reasons (`auth_required`, `invalid_credential`,
  `invalid_invite`, `invite_expired`, `account_revoked`), never the host's
  raw message.
  Precedent: Paseo [#13803][p13803], [#14006][p14006] — "known refusal
  reasons show only client copy, never the host's message". Partial precedent
  already in this repo: the Gateway records an issuer refusal under its own
  reason, never the issuer's raw one (ADR 0018 §11).
- **DT6 — Locality is server-derived** (verified local IPC, direct
  non-proxied loopback, proxy forwarding headers rejected), never
  client-claimed.
  Precedent: Paseo [#13418][p13418] (+11,172/−113) — server-derived
  `isLocalClient` from verified owner IPC and direct non-proxied loopback,
  with proxy forwarding headers rejected.
- **DT7 — Local IPC rides a private socket or named pipe**, never a
  replayable token file.
  Precedent: Paseo v0.22.0 — a private Unix socket or Windows named pipe
  replaces the token file; localhost TCP to a password-protected daemon now
  requires the daemon password.
- **DT8 — On shared surfaces, every human prompt is attributed to its
  author** (consecutive same-author grouping, a change of author breaks the
  group, agent sender messages unchanged, solo surfaces unchanged).
  Precedent: Paseo [#14039][p14039] (+2,099/−123) — per-author prompt
  attribution; the author survives the stream and the replica cache; solo
  hosts unchanged.
- **DT9 — Additive rollout is capability-gated** (`serverInfo.features.*`),
  never version-guessed.
  Precedent: Paseo [#13803][p13803]'s `features.daemonAccounts`;
  [#14017][p14017]'s off-until-part-6 discipline.
- **DT10 — A new API client is approved from an already-trusted device** —
  the approval plane rides the device plane, never a second password channel.
  Precedent: Paseo v0.22.0's external MCP server — per-app tokens or OAuth
  sign-in "approved from your connected devices".

### 14. The surface inventory (what exists today)

The enrollment, pairing, revoke and attribution surfaces across the three
apps, read at `096b5bb8`. None carries a device concept; each is a migration
source or a partial precedent.

**`apps/stellarc-auth` — the issuer** ([issuer.ts][issuer],
[main.ts][auth-main]).

- Enrollment: S2 browser sign-in ([#531][s2]) — `/v1/sign-in`, email and
  password on the issuer's own origin, an 8 h fixed session
  (`SESSION_SECONDS`, [issuer.ts][issuer] line 10), authorization code + PKCE
  user access tokens (5 min, `ACCESS_TOKEN_SECONDS`, line 11) and
  client-credentials machine tokens, all EdDSA/Ed25519 (`SIGNING_ALG`,
  line 15) with JWKS at `GET /api/auth/jwks`. No refresh tokens. Sign-up is
  closed (users come from the owner bootstrap CLI), `accountLinking` is off,
  and the route surface is an allowlist. The browser behind a session is the
  implicit device; nothing models it.
- Pairing: none. No invitation, QR, audience or role-pairing concept exists
  anywhere in the service.
- Revoke: a session ends by deleting its row (no sign-out route is mounted,
  ADR 0018 *Open*); a ban is enforced at the live decision; every 401 and 403
  on the `/v1` routes is written to `auth_audit`.
- Attribution: tokens carry `sub`, `sid` and `jti`; the live decision answers
  subject, org and the permissions in force. The issuer names the principal,
  never the client.

**`apps/stellarc-gateway` — the first relying party**
([issuer-tokens.ts][issuer-tokens], [main.ts][gateway-main],
[store.ts][store]).

- Enrollment, issuer path: a verified user token maps to a `gw_principal`
  named `sa_<hash(org, sub)>` with the origin marker `stellarc-auth`, written
  inside the admission lock on the first call ([store.ts][store] lines
  351–372; ADR 0018 §11 step 4). Enrollment is a side effect of a successful
  call; the browser stays implicit.
- Enrollment, static path (migration source 1): `issue()`
  ([store.ts][store] lines 297–311) mints a 43-character secret
  (`/^[A-Za-z0-9_-]{43}$/`, line 393), digest-stored, TTL at most 24 h, for
  an agent principal only (`agent_required`), by an operator holding
  `manage`, audited as `credential.issue`.
- Pairing: none. A new SDK or API client receives its secret out-of-band from
  an operator.
- Revoke: `revoke()` ([store.ts][store] lines 312–333), by an operator. A
  foreign-org credential id and a nonexistent one both answer 404
  `not_found` (lines 317–318) — the operator path already refuses the
  existence oracle; DT3 generalizes it to member-level self-service.
  `/manage/status` ([main.ts][gateway-main] lines 1319–1320) lists the org's
  credentials to a signed-in console human; `/manage/*` mutations need a
  local human with `manage`. Revocation timing follows ADR 0018 §10/§11 —
  caches, rechecks and the 60 s bound — the precedent DT4's lockout guard
  builds on. The static credential surfaces are exercised by
  [issuer-token-check.ts][issuer-token-check], [http-check.ts][http-check]
  and [main.ts][gateway-main].
- Attribution: `gw_principal` rows and the `principal.create`,
  `principal.sync` and `call.deny` audit rows; an issuer refusal is recorded
  with the Gateway's own reason, never the issuer's raw one (ADR 0018 §11) —
  a partial DT5 precedent already in the repo.

**`apps/stellarc-node` — the BYO-agent runtime, and its kernel counterpart**
([main.ts][node-main], [http.ts][agents-http], [store.ts][agents-store]).

- Enrollment: the `hello` call (`POST /v1/node/hello`,
  [main.ts][node-main] lines 195–198) — version and harnesses, updating the
  `agent_node` row and appending a `node-hello` event
  ([store.ts][agents-store] lines 920–929). A handshake, not an enrollment:
  no challenge, no proof, no device identity.
- Authentication (migration source 2): `loadConfig` resolves the token from
  the config file's `token`, a named `tokenEnv`, or `STELLARC_NODE_TOKEN`
  ([main.ts][node-main] lines 52–55), and `PlaneClient` sends it as a bearer
  (line 96). The kernel matches `agent_node.token_hash` with `revoked_at IS
  NULL` ([store.ts][agents-store] lines 901–917). A static token in an
  environment variable that outlives the process — the exact pre-fix shape
  Paseo retired for its own CLI.
- Revoke: kernel-side `revoked_at`; the client rotates by editing config or
  environment. Nothing is per-device.
- Attribution: transcript items carry a D12 `actor`
  ([transcript-schema-v2.md][transcript] line 36) and messages carry `role`;
  the node reports durable push attribution — actor is the agent principal,
  `onBehalfOf` the task creator ([ADR 0011][adr0011]; [main.ts][node-main]
  lines 134–179). That attribution is provenance-shaped, not render-shaped:
  no shared-surface grouping law exists. DT8's gap.

**Shared render surfaces.** The canonical transcript schema carries the
author; the Gateway console lists principals and credentials; nothing pins
how consecutive same-author prompts group or how a change of author reads.
The surfaces are unborn; DT8 pins the contract first.

### 15. Amendment notes for ADR 0018 (by reference, never by edit)

ADR 0018 stays exactly as it is: status **proposed**, 852 lines, its text and
its five review rounds untouched. These notes record what reading it together
with this ADR changes.

- **What ADR 0018 says today, and keeps saying.** Its glossary pins the
  static credential ("a credential the Gateway issued itself, 43 characters.
  Not from the issuer", lines 65–66) and the origin marker
  (`gw_principal.origin`: `local`, or `stellarc-auth`). Its *Open* item
  leaves static credentials and the Zitadel-client login in place, "retired
  under separate gates"; its Sequence step 6 retires each static credential
  "only after the machine path that used it passes under its real caller and
  the operator approves".
- **What this ADR adds: the destination of those retirements.** The migration
  sources are named, not the schedule — ADR 0018's gates stand:
  1. **The Gateway's static `gw_credential`.** 43 characters
     (`/^[A-Za-z0-9_-]{43}$/`), digest-stored, TTL at most 24 h, issued by an
     operator with `manage` to agent principals only, revoked by an operator,
     verified by digest lookup ([store.ts][store]); exercised by the
     Gateway's [issuer-token-check.ts][issuer-token-check],
     [http-check.ts][http-check] and [main.ts][gateway-main].
  2. **The node's `STELLARC_NODE_TOKEN`.** Read at startup from the config
     file or the environment ([main.ts][node-main] line 55), sent as a bearer
     to the kernel's `/v1/node/*` surface, matched against
     `agent_node.token_hash` ([agents-store][agents-store]).
- **The seam ADR 0018 itself flagged.** Its *Open* research item defers
  "token exchange, DPoP, device flow" to review evidence outside the repo and
  assigns them to the delegation spike (line 629). This ADR pins the
  device-flow half of that deferral; token exchange, DPoP and agent-auth
  remain the delegation spike's, exactly as ADR 0018 records them. The
  deferral is the migration seam; §13 is the contract it waited for.
- **What does not change.** The 8 h session, the 5 min access tokens, no
  refresh tokens, the live decision, the `sa_` principal mapping and the
  origin marker semantics are all ADR 0018's and stay so. A device keypair
  authenticates a principal; it does not replace the issuer's token model.

### 16. Pre-registered regression plays

Written here, not implemented. Each is the red line for the implementation
slice that lands its law: red-when-broken at implementation time, green only
with the behavior in place. No tests land with this document (the M4
narrowing, NEVR-1067/NEVR-1169).

1. `device-trust: a revoked device cannot reconnect while a direct local
   client stays connected` — revocation evicts the revoked credential on its
   next challenge, and never a direct local caller that passed its own proof.
   (DT1, DT4, DT3.)
2. `device-trust: a lost device is revoked by its owner without the
   revocation call revealing whether any other device exists` — a foreign and
   a nonexistent credential id fail `permission_denied` identically.
   (DT3.)

## Rejected

| Option | Why not |
|---|---|
| Copy Paseo's `accessSchema` shapes | Its store answers one local-first SQLite daemon; ours is one issuer, one Gateway and one kernel with three stores (ADR 0018 §8). Concepts and laws only — code never, on the same rule ADR 0018 applied to noovoleum-auth. |
| A device as a fourth principal kind (charter D12) | D12's kinds are what acts. A device is how a principal authenticates: a keypair and a revocation bound to one principal. A fourth kind duplicates audit, delegation and revoke. |
| Build any of this now | The surfaces exist; no client needs a second device yet. A pin with pre-registered plays is the deliverable; implementation waits for its own reviewed slice. |
| Wait and design it with the mobile client | Then the contract is negotiated under a shipping deadline against one client's accidents. The blueprint landed in-window, exact, and cheap to pin now. |
| Edit ADR 0018 in place to add the device layer | ADR 0018 is a reviewed record. Amending it in place rewrites reviewed text; §15 amends by reference instead. |

## Open

Each item ends with what it blocks or gates.

- **Nothing is implemented.** Every law in §13 is contract-only; the two
  plays in §16 are unrun. **Gate: the first device-trust implementation
  slice.**
- **Which store owns device rows.** Human-device credentials belong with the
  issuer (one issuer per installation, ADR 0018 §8); node-device credentials
  belong to the kernel surface the node authenticates to (`agent_node`); the
  Gateway stays a relying party. Proposal, not decision — review decides.
  **Gate: before the first enrollment slice.**
- **Where pairing invitations live** — issuer-side, naming a role from its
  role grants, or Gateway-side. **Gate: same.**
- **DT9's carrier.** No `serverInfo.features` surface exists today; the
  issuer's authorization-server metadata, the Gateway's status route and the
  kernel's hello reply are the candidates. **Gate: before the first additive
  rollout.**
- **Node keypair custody and recovery** — where the private half lives, and
  what a lost node does to its org. **Gate: before node enrollment.**
- **DT6 and DT7 apply when a local client exists** — the desktop and mobile
  clients of ADR 0015 §5, or any local daemon. **Gate: the first client with
  a local surface.**
- **The static credentials' retirement** stays behind ADR 0018's own gates
  (Sequence step 6). This ADR names the destination, not the schedule.
  **Blocks nothing by itself.**

## Consequences

- Nothing changes in any app: no code, no schema, no dependency, no CI
  change, no landed tests. Nothing deploys.
- ADR 0018's text, status and review record are untouched; the amendment is
  by reference (§15).
- The static credential and the node token keep working; their retirement
  remains gated by ADR 0018's Sequence step 6, with DT1–DT10 as the contract
  the retiring paths move to.
- Future device-trust slices cite §DT numbers; the two plays in §16 are their
  red lines.
- The seam claim is recorded in the header: ADR 0018 carries zero
  device/pairing/invite/challenge concepts, with its two textual hits named
  so nobody re-litigates it.

## Provenance

Paseo [access 1/7..6/7] — [#13803][p13803] (+13,100/−560, merged
2026-12-19T03:46:43Z), [#13998][p13998] (+702/−165), [#14006][p14006]
(+1,522/−229), [#14009][p14009] (+3,197/−156), [#14023][p14023]
(+2,664/−497), [#14039][p14039] (+2,099/−123) (bodies read by the scout,
numbers re-pulled exact at triage); v0.22.0/v0.22.1 (private local daemon
IPC, external MCP server); [#13418][p13418] (server-derived `isLocalClient`).
Corroboration: GitHub workload federation (runtime-exchanged OIDC over stored
secrets); Cursor Dec 7 (agents run as the teammate steering, "personal
credentials and resources are not exposed"); Multica #13146 ("personal
accounts are never borrowed").

## Evidence

The contract above is the source on `effect/v4` at `096b5bb8`, read for this
ADR: ADR 0018 in full (852 lines); [ADR 0015][adr0015] §5; [ADR 0011][adr0011]
(attribution); [issuer.ts][issuer]; [store.ts][store] (credential issue,
revoke and verify, the 43-character shape); [main.ts][gateway-main]
(`/manage/status`); [main.ts][node-main] (token resolution, hello, push
attribution); [http.ts][agents-http] and [store.ts][agents-store]
(`/v1/node/*`, `authenticateNode`); [transcript-schema-v2.md][transcript];
[charter][charter] (D12, D14). The Paseo PR bodies were read by the scout
(NEVR-1229) and their numbers re-pulled exact at triage (NEVR-1230); this
ADR's author did not re-pull them.

No runtime evidence: nothing is built and nothing was run. This PR lands a
document only; the repo's lint, typecheck and test gates run unchanged, and
no tests land with it.

[scout]: https://github.com/NevrLabs/stellarc/pull/547
[s2]: https://github.com/NevrLabs/stellarc/pull/531
[adr0018]: 0018-stellarc-identity-provider.md
[adr0015]: 0015-apps-clients-and-arclet.md
[adr0011]: 0011-byo-agent-runtime.md
[charter]: ../v2-charter.md
[transcript]: ../transcript-schema-v2.md
[issuer]: ../../apps/stellarc-auth/src/issuer.ts
[auth-main]: ../../apps/stellarc-auth/src/main.ts
[store]: ../../packages/core-auth/src/store.ts
[gateway-main]: ../../apps/stellarc-gateway/src/main.ts
[issuer-tokens]: ../../apps/stellarc-gateway/src/issuer-tokens.ts
[issuer-token-check]: ../../apps/stellarc-gateway/src/issuer-token-check.ts
[http-check]: ../../apps/stellarc-gateway/src/http-check.ts
[node-main]: ../../apps/stellarc-node/src/main.ts
[agents-http]: ../../packages/agents/src/http.ts
[agents-store]: ../../packages/agents/src/store.ts
[p13803]: https://github.com/getpaseo/paseo/pull/13803
[p13998]: https://github.com/getpaseo/paseo/pull/13998
[p14006]: https://github.com/getpaseo/paseo/pull/14006
[p14009]: https://github.com/getpaseo/paseo/pull/14009
[p14023]: https://github.com/getpaseo/paseo/pull/14023
[p14039]: https://github.com/getpaseo/paseo/pull/14039
[p13418]: https://github.com/getpaseo/paseo/pull/13418
[p14017]: https://github.com/getpaseo/paseo/pull/14017
