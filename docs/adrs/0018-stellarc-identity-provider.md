# ADR 0018: Stellarc identity provider — one issuer, apps as relying parties

Status: **proposed** (2026-12-06). Applies to the `effect/v4` lineage.

Operator direction, 2026-11-18: "build our own on Better Auth, agent-native, as
a core function of Stellarc — not a separate product or repo" ([#309][map]).
2026-12-03: Stellarc splits into a kernel, an auth service and Apps; auth
follows the noovoleum-auth pattern with an App registration system, reusing its
concepts and never its code; and on migration ceremony, verbatim: "wha
migratiton? just go for it bruh. stellarc is still in development phase."

How this relates to earlier decisions:

- **Amends [ADR 0015][adr0015].** Identity (sign-in, token issuance and the
  authorization decision an App asks for) moves from the stellarc server to a
  separate service, `apps/stellarc-auth`. Read the glossary's "stellarc server"
  row as the kernel without identity. The glossary's *app token* row ("not
  built") is now partly built (§10). In §6, app tokens are minted by the auth
  service, not the server, and the per-call check does not read the kernel's
  activation row (*Open*). In §7, two control rows change: the Gateway accepts
  issuer tokens beside its own credentials, and its console sign-in is the one
  login left to move. The Gateway exception in §6 is narrowed, not ended.
- **Confirms [ADR 0016][adr0016].** The auth service keeps the owner-run
  migration separate from a least-privilege runtime role.
- **Takes over the planning map** ([#309][map]). Its open tickets are answered
  here or re-filed as build tickets (*Sequence*).

Sections "Decisions" record operator decisions as given. The numbered
sections after the glossary are proposals made to carry them out, including
what S1 to S3 already shipped, and are what review should challenge.

## Glossary

| Term | Meaning | In the repo today |
|---|---|---|
| **kernel** | The stellarc server without identity: event log, API, and which Apps an org switched on. | `apps/stellarc-api`, `packages/apps` |
| **auth service**, **the issuer** | Stellarc's identity provider: sign-in sessions, the App registry, signing keys, tokens and live decisions. Its own process and database. | `apps/stellarc-auth` |
| **installation** | One Stellarc deployment: one kernel, one issuer, any number of Apps. | none |
| **App** | ADR 0015's product word. At the issuer, an App is a relying party with one audience, one confidential OAuth client and a permission catalog. | `auth_app` |
| **audience** | An App's resource identifier, an HTTPS URL. A token is issued for exactly one. | `auth_app.audience` |
| **permission** | `<app>:<resource>:<action>`, for example `gateway:llm:stream`. The prefix is the App. | `auth_permission` |
| **catalog** | The permissions an App registered for itself. | `PUT /v1/apps/:app/manifest` |
| **ceiling** | What an org may ever be granted. No rows means nothing. | `auth_org_ceiling` |
| **role grant** | What a role name grants in an org. Members hold role names. | `auth_role_grant`, `member.role` |
| **effective permissions** | Per org: role grants ∩ catalog ∩ ceiling. | `effectivePermissions`, [apps.ts][apps] |
| **platform owner** | A member of the pinned platform org with the role `owner`. Provisions Apps and sets ceilings. | `auth_platform` |
| **user token** | An access token from authorization code + PKCE. Names the user, its session and the App. | [issuer.ts][issuer] |
| **machine token** | An access token from client credentials. Names the App alone. | [issuer.ts][issuer] |
| **live decision** | The issuer's answer to "may the holder of this user token act in this org now?": subject, org, permissions in force, `expires_at`. | `POST /v1/decisions/authorization`, [main.ts][auth-main] |
| **issuer token** | The Gateway's word for a user token presented to it. | [issuer-tokens.ts][issuer-tokens] |
| **static credential** | A credential the Gateway issued itself, 43 characters. Not from the issuer. | `gw_credential` |
| **origin marker** | `gw_principal.origin`: `local`, or `stellarc-auth` for a principal the issuer vouches for. | [store.ts][store] |
| **kernel activation** | An org switching an App on in the kernel registry. Separate from auth. | `app_activation`, [packages/apps][packages-apps] |

## Decisions (operator)

1. **Stellarc is its own identity provider**, built on Better Auth as a core
   function of Stellarc. Upstream identity providers (Zitadel, Google, Entra,
   GitHub) become optional federated sign-in connections: they authenticate an
   identity and never confer authority. Do not re-propose adopting an external
   identity provider or a standalone auth repository.
2. **Three tiers.** The kernel is `apps/stellarc-api`. Auth is a separate
   service, `apps/stellarc-auth`. Everything else is an App, including the
   Gateway. Apps are relying parties.
3. **The noovoleum-auth pattern, concepts only.** A data-driven App registry,
   per-org permissions as an intersection, and a live decisions endpoint. Its
   code is company code and is never copied.
4. **Every principal kind gets a Stellarc token**: human, agent, workflow,
   node. An agent is an independent principal or acts on a human's behalf, and
   never inherits its creator's rights. Delegation is bounded by org,
   resource, action, audience and time, and may only narrow. None of the agent
   part is built (*Open*).
5. **Build order.** S1: the issuer and the App registry. S2: the Gateway
   accepts issuer tokens beside its existing credentials. Then the
   Zitadel-client login is retired, once the new path is proven.
6. **Development phase.** "wha migratiton? just go for it bruh. stellarc is
   still in development phase." A reviewed slice with green CI merges.
   Deploying it is a separate gate.
7. **Live gateways are not restarted.** Nothing this ADR records as built has
   been deployed.

## Proposals

### 8. One issuer, three stores

| Tier | Owns | Store | Written by |
|---|---|---|---|
| Kernel | Event log, API, which Apps an org switched on | The foundation schema | The server |
| Auth service | Sign-in sessions, the App registry, signing keys, tokens, live decisions | Its own database: Better Auth's tables and `auth_*` | The issuer's runtime role |
| App: the Gateway | Model and tool policy, static credentials, shares, runs, audit | `gw_*` tables in the Gateway's database | The Gateway's runtime role |

No tier reads another's tables. Three things join them: the issuer's subject
(`sub`), the App's audience, and the permission name. `core-auth` stays with
the Gateway: it is the Gateway's authority store and its login client, not an
issuer.

**One issuer per installation.** Orgs are rows in the issuer's database (Better
Auth organizations). A token carries per-org permissions; there is no issuer
per org.

**Owner and runtime are different database roles**, as ADR 0016 requires of
new stores. [`src/migrate.ts`][auth-migrate] is owner-only: it creates the
registry tables, runs Better Auth's schema, provisions the first signing key,
pins the platform org and grants the runtime role. The runtime role can create
and alter nothing, cannot update the audit trail, and cannot write the pin or
the signing keys. Startup refuses a role that could
(`assertAuthRuntimeDatabase`, [main.ts][auth-main]), an `http:` origin
(loopback development excepted), an unpinned platform org and a missing
signing key.

### 9. An App is provisioned, then registers what it may ask for

| Step | Who | What is written |
|---|---|---|
| Provision | A platform owner: `POST /v1/apps` | One audience, one confidential OAuth client (PKCE required, `client_secret_basic`), their link, the registry row and an audit row, in one transaction. The client secret is returned once and stored HMAC-keyed. |
| Register a catalog | The App itself, with its machine token and `apps:register`: `PUT /v1/apps/:app/manifest` | Its permissions, replacing the catalog. `If-Match` carries the version. Removing a permission that a ceiling or role still grants needs `confirm_removals`. |
| Set a ceiling | A platform owner: `PUT /v1/orgs/:org/ceiling` | What the org may ever be granted. |
| Set role grants | A platform owner: a store call only | What a role name grants in an org. No HTTP route yet. |

Rules ([apps.ts][apps], [README][auth-readme]):

- A permission's prefix must be the App's id. `auth`, `platform` and `system`
  are reserved App ids.
- Effective permissions for a user, an App and an org are
  **role grants ∩ the App's catalog ∩ the org ceiling**. An org without
  ceiling rows has none.
- Provisioned Apps are first-party: a signed-in member is not asked to consent.
- An App can request only its own audience (`enforcePerClientResources`,
  [issuer.ts][issuer]). Another App's is `invalid_target`.
- Only the platform owner creates a client. Dynamic client registration is
  off.
- **Issuing a token never activates an App.** Kernel activation
  ([packages/apps][packages-apps]) is a separate decision in a separate store.

### 10. Tokens, sessions and the live decision

| Token | Subject | Lifetime |
|---|---|---|
| Browser session | the user | 8 h, fixed; reads never extend it |
| User access token (authorization code + PKCE) | the user, with `sid` | 5 min |
| Machine access token (client credentials) | the App's client; no `sid` | 5 min |
| ID token | the user | 5 min |

Access tokens and ID tokens are JWTs signed with EdDSA (Ed25519); the public
keys are published at `GET /api/auth/jwks`. There are **no refresh tokens**:
`offline_access` is not offered, so every user grant ends with its session.

A user access token carries `aud` (the App's audience), `azp` and `client_id`
(the App's client), `sid` (the session), `jti`, and `orgs`, a per-org snapshot
of effective permissions. ID token and userinfo carry identity only, never
permissions.

**A token is identity, not authority.** It stays valid until `exp` after its
session ends or its user is banned, and its `orgs` is as old as the token. The
authority is the live decision: `POST /v1/decisions/authorization` with the
App's machine token, the user's token and an org. The issuer checks the
signature, that the token was issued to the calling App's own client and
audience, that the session is live, that the user is not banned and is a member
of the org. It returns the permissions in force, with `expires_at` the earlier
of the token's `exp` and the session's end ([main.ts][auth-main]). Anything
else is refused. Every 401 and 403 is written to `auth_audit`; if that write
fails, the answer is 503. So **revocation happens at the decision**: sign-out,
a ban, a removed membership or a lowered ceiling applies to the next call.

These correspond to ADR 0015's two kinds of app token (§6): a user token
names the App, the user and an org snapshot; a machine token names the App
alone. They are not the frame-token mechanism of ADR 0015 step 5: nothing here
hands a token to a third-party frame.

**The issuer's HTTP surface is an allowlist** ([issuer.ts][issuer]): OIDC and
OAuth authorization-server metadata, JWKS, `authorize`, `token`, `userinfo`
and `get-session`. Everything else, sign-up and sign-in included, is 404.
`/v1` bodies are JSON of at most 64 KiB, read in 10 s; 64 requests may be in
flight. The token form is capped at 16 KiB.

### 11. The Gateway as the first relying party

Opt-in: four variables (`GATEWAY_STELLARC_AUTH_ORIGIN`, `..._AUDIENCE`,
`..._CLIENT_ID`, `..._CLIENT_SECRET`), all or none. A partial set refuses
startup ([main.ts][gateway-main]). With none set, nothing changes.

On every credentialed route a JWT-shaped bearer is treated as an issuer token
([issuer-tokens.ts][issuer-tokens], [README][gateway-readme]):

1. **Verify.** `jose`: EdDSA, exact issuer, zero clock tolerance, an audience
   containing the Gateway's, `azp` and `client_id` equal to its client, and
   string `sub`, `sid` and `jti`. A token without `sid` is refused: it is a
   machine token.
2. **Select the org.** `x-stellarc-org` selects. It is checked against the
   issuer's own rule before any network call. Without it, the `orgs` snapshot
   must hold exactly one entry.
3. **Decide.** Ask the live decision and require the action's permission. The
   Gateway's machine token is held until 30 s before its `exp`. A decision is
   cached per `(jti, org)` for at most the earlier of `expires_at` and 60 s.
   Only the user's own refusal is remembered (10 s). An issuer fault is 503
   `issuer_unavailable`, never the caller's 403, and is never remembered.
   Token claims are never a fallback.
4. **Map to a principal**, inside the admission lock and after all network
   I/O: a human `gw_principal` named `sa_<hash(org, sub)>` with the origin
   marker `stellarc-auth`. Only this upsert writes that marker, and a CHECK
   constraint ties it to `kind = 'human'`. Permissions are the decision's
   `gateway:` grants, prefix stripped, rewritten on every admission, so a
   revocation lands on the next call. `gateway:manage` is dropped even if
   granted. A principal an operator disabled stays disabled.

An issuer outage leaves the Gateway's static credentials working: one 4 s
budget per admission, 3 s per issuer call, at most 4 admissions waiting on the
issuer, and a breaker (three failures, 5 s open, then one probe). A cache hit
is served while the breaker is open.

**Rechecks.** Every authorization after the admission asks the live decision
again, outside the admission lock: a held stream's reads, the MCP callbacks,
run admission and `count_tokens`. A held result is withheld when the answer is
refused or unavailable.

**Model shares.** An issuer user may use any current share in the org. Every
other principal must be an agent with a share issued to it
([model-shares.ts][model-shares]).

**The existing login is unchanged.** The Gateway console still signs in
through `gatewayAuth`, a Better Auth OIDC client of Zitadel
([auth.ts][core-auth-auth]), with issuer and client pinned in
`gw_identity_binding` ([database.ts][core-auth-database]).

### 12. Boundaries

```mermaid
flowchart LR
  subgraph clients[Clients]
    browser[Browser]
    harness[Harness or SDK]
  end
  subgraph kernel[kernel: stellarc server]
    activation[App activation]
    events[Event log]
  end
  subgraph auth[auth service: the issuer]
    registry[App registry: audience, client, catalog, ceiling, roles]
    issue[Token issuance]
    decision[Live decision]
  end
  subgraph gw[App: Stellarc Gateway]
    admission[Admission and rechecks]
    policy[Policy, credentials, shares, runs, audit]
  end
  registry -->|permissions now| decision
  browser -->|session, authorize| issue
  browser -->|Zitadel-client sign-in| admission
  harness -->|user token or static credential| admission
  admission -->|JWKS, machine token, decision| auth
  activation -.->|not consulted| admission
  policy -.->|audit, not built| events
```

Solid lines exist in source. Dotted lines are targets.

**Controls at each boundary**

| Boundary | What crosses it | Checked by | In source today |
|---|---|---|---|
| Browser → issuer | Session cookie; `authorize` | Issuer: exact origin, cross-site refused, same-origin mutations, banned user | Built for the allowlisted routes. There is no sign-in page, so no human signs in over HTTP. |
| App → issuer, machine | Client-credentials token | Issuer: signature, `sub` is the client, no `sid`, its own audience | Built |
| App → issuer, decision | The user's token and an org | Issuer: same client and audience, live session, not banned, member, permissions now | Built |
| Harness or SDK → Gateway | User token, or a static credential | Gateway: signature, issuer, audience, client, `sid`; then the live decision | Built, opt-in |
| Gateway → issuer | JWKS, token and decision calls | Gateway: per-call and per-admission deadlines, body cap, waiting cap, breaker | Built |
| Issuer → kernel | Nothing | none | Not built: issuance does not activate |
| Browser → Gateway console | Gateway session, from the Gateway's own sign-in | Gateway (`core-auth`) | Built. This is the login to retire. |
| Gateway → kernel | Audit into the event log | Kernel | Not built (ADR 0015 §7) |

## Rejected

| Option | Why not |
|---|---|
| An external identity provider as the authority (Zitadel, WorkOS, Authentik, Clerk) | Operator: Stellarc is its own identity provider. An upstream provider authenticates only. |
| A standalone auth product or repository | Operator: a core function of Stellarc, not a separate product or repo. |
| Authority read from token claims | A token outlives its session by up to 5 minutes and its `orgs` is a snapshot. The live decision is the authority. |
| Refresh tokens for v1 | Every user grant ends with its 8-hour session. Revisit when a client must run longer without a sign-in. |
| Consent for provisioned Apps | First-party Apps are provisioned by the platform owner. Consent returns with third-party Apps (ADR 0015 step 5). |
| Dynamic client registration | Only the platform owner may create a client. |
| Overwriting the Zitadel issuer and client pin | Durable authority is bound to issuer and subject. The pin is never rewritten to match configuration. |
| Copying noovoleum-auth code | Company code. Concepts only. |

## Open

Each item names what it blocks.

- **Sign-in and consent pages.** `authorize` redirects an unauthenticated
  browser to `/v1/sign-in`, which is 404. A page is a visible UI change: it
  needs a mockup and the operator's OK before any code. The sign-in method is
  part of that approval. Proposed default: email and password on the issuer's
  own page; passkeys later. Blocks step 4.
- **Creating humans.** Nothing creates or authenticates a user over HTTP. The
  fixture creates them through Better Auth's internal adapter. Proposed default
  for step 4: an owner-only command creates the first users, with no HTTP route;
  invites and recovery come later. The operator confirms. Blocks step 4.
- **Agents and delegation at the token layer** ([#314][delegate]). Not built
  ([gap table][gap]). Direction: an agent is its own principal with its own
  credential; acting for a human is an explicit delegation that may only
  narrow, recorded like `gw_delegation` (actor, subject, audience, actions,
  expiry, call budget, depth ≤ 4) and carried on the wire through the
  provider's extension seam. Whether that seam is RFC 8693 token exchange, and
  whether to adopt the Agent Auth Protocol, is decided by a reviewed spike,
  not here. Blocks step 5.
- **The issuer is not pinned in the Gateway's database.** The Zitadel login
  pins issuer and client in `gw_identity_binding`; the issuer is configured by
  environment only, and an issuer principal's id derives from org and `sub`
  without the issuer. Before the issuer is the only login: pin issuer origin,
  audience and client the same way, and bind the principal's identity to the
  issuer. Blocks step 6.
- **Kernel activation is not consulted.** An issuer token is admitted whether
  or not the org switched the Gateway on (ADR 0015 step 2). Blocks the end of
  the Gateway exception.
- **Static credentials and the Zitadel-client login** stay until steps 4 to 6
  pass, and are retired by the operator.
- **Federated sign-in.** Upstream identity providers as connections at the
  issuer is direction, not code.
- **Signing keys.** One Ed25519 key. Its private half is stored encrypted at
  rest by Better Auth; client secrets are stored HMAC-keyed with
  `STELLARC_AUTH_SECRET`. Neither has a rotation.
- **Abuse controls.** Per-client limits on the public auth routes are not
  designed. The client address behind the ingress is not detected, and Better
  Auth's rate limits key on the peer address unless an ingress header is
  named ([README][auth-readme]).
- **One schema for every org** in the issuer's database and in the Gateway's,
  not schema per org as [ADR 0016 reads charter D9][adr0016-d9] for tenant
  data. Acceptable while only the issuer's bounded routes write. Revisit
  before anything else does.
- **Revocation and introspection endpoints.** Sign-out ends authority at the
  decision, but a token still verifies until `exp`.
- **Per-subject limit** on the Gateway's issuer waits. One subject can hold all
  four places with distinct tokens.
- **Migration of existing users and sessions** ([#15][t1]), and of the
  Gateway's Zitadel binding.
- **Issuer per hosting mode, and federation between installations.**
- **MFA, passkeys and account recovery.**
- **Research.** #312's capability matrix is not delivered. #311 is answered
  only as far as the shipped path needed, from the `@better-auth/oauth-provider`
  1.7.28 package source. Neither blocks a step.

## Sequence

1. **Issuer and App registry, fixture-only.** Built: [#414][s1],
   `apps/stellarc-auth`.
2. **The Gateway accepts issuer tokens** beside its static credentials. Built:
   [#419][s2].
3. **Hardening and live rechecks.** Built: [#421][s3].
4. **One human, end to end.** A person signs in at the issuer (authorization
   code + PKCE, through a sign-in page), calls one read-only Gateway operation
   with the token, and the call is audited. The same flow refuses a signed-in
   user with no grant, and a token for another audience. Needs the first two
   *Open* items.
5. **An agent on a human's behalf**, end to end and audited, after the
   delegation spike's own review.
6. **The Gateway console signs in at the issuer.** The Zitadel-client login is
   retired after a soak and the operator's go. Needs the pin.
7. **Federated sign-in** configured at the issuer.
8. **The kernel under the same authority.** The server's deny-only domain
   routes and the agents operator token ([#68][a6], [#15][t1], [#31][t1a]) ask
   the issuer's decision.

## Consequences

- A login is not app access, and app activation is not login. They are two
  decisions in two stores, and neither implies the other.
- The Gateway exception in ADR 0015 §6 is narrower: an issuer token's calls are
  decided against the issuer's grants. The exception ends when static
  credentials and the Zitadel-client login are retired and kernel activation
  is consulted.
- ADR 0015's rule that switching an App off "takes effect on its next call"
  does not hold for issuer tokens yet (*Open*).
- Nothing deploys from this ADR. The live Gateway keeps its Zitadel login.
- The map's tickets #311 to #317 are answered here or re-filed as the steps
  above; #317 closes when this ADR is reviewed.

## Evidence

The contract above is the source on `effect/v4` at `92718f9d`, read for this
ADR. The runtime evidence is fixture-only. In one Bun process the issuer and
the Gateway run against separate databases in one PostgreSQL 16.15 cluster, and
the Gateway reaches the issuer through an injected `fetch`. In the Gateway's
issuer fixture a user gets a session from a fixture-only endpoint on the
issuer instance, the flow runs authorization code + PKCE for the provisioned
Gateway client, and the Gateway verifies the token, asks the live decision and
serves a streamed Messages call, audited under the `sa_` principal. No human
has signed in over HTTP.

- S1: 18 check groups, 21 issuer cases.
- S2: 19 check groups, 13 Gateway issuer cases.
- S3: 19 check groups, 314 passing check lines, 60 of them Gateway issuer
  cases.

Each slice had an independent review from another model family than its
builder. S3 took four review rounds: the first raised three Majors, the second
and third one each (a late reply accepted after a cut, then permit custody
through response cleanup), and the fourth cleared it.

Not verified: real TLS and transport, behavior under load, a production-sized
migration, and anything deployed.

## Review

No review has run on this revision yet.

[map]: https://github.com/NevrLabs/stellarc/issues/309
[delegate]: https://github.com/NevrLabs/stellarc/issues/314
[s1]: https://github.com/NevrLabs/stellarc/pull/414
[s2]: https://github.com/NevrLabs/stellarc/pull/419
[s3]: https://github.com/NevrLabs/stellarc/pull/421
[a6]: https://github.com/NevrLabs/stellarc/issues/68
[t1]: https://github.com/NevrLabs/stellarc/issues/15
[t1a]: https://github.com/NevrLabs/stellarc/issues/31
[apps]: ../../apps/stellarc-auth/src/apps.ts
[issuer]: ../../apps/stellarc-auth/src/issuer.ts
[auth-main]: ../../apps/stellarc-auth/src/main.ts
[auth-migrate]: ../../apps/stellarc-auth/src/migrate.ts
[auth-readme]: ../../apps/stellarc-auth/README.md
[issuer-tokens]: ../../apps/stellarc-gateway/src/issuer-tokens.ts
[gateway-main]: ../../apps/stellarc-gateway/src/main.ts
[gateway-readme]: ../../apps/stellarc-gateway/README.md
[store]: ../../packages/core-auth/src/store.ts
[core-auth-auth]: ../../packages/core-auth/src/auth.ts
[core-auth-database]: ../../packages/core-auth/src/database.ts
[packages-apps]: ../../packages/apps/src/index.ts
[model-shares]: ../../apps/llmgw/src/model-shares.ts
[adr0015]: 0015-apps-clients-and-arclet.md
[adr0016]: 0016-drizzle-and-managed-app-schema.md
[adr0016-d9]: 0016-drizzle-and-managed-app-schema.md#proposed-live-ddl-scope
[gap]: ../spikes/auth-llmgw-agent-auth.md
