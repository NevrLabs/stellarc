# ADR 0018: Stellarc identity provider — one issuer, apps as relying parties

Status: **proposed** (2026-12-06, revised 2026-12-07). Applies to the `effect/v4`
lineage.

Operator direction, 2026-11-18: "build our own on Better Auth, agent-native, as
a core function of Stellarc — not a separate product or repo" ([#309][map]).
2026-12-03: Stellarc splits into a kernel, an auth service and Apps; auth
follows the noovoleum-auth pattern with an App registration system, reusing its
concepts and never its code; and on migration ceremony, verbatim: "wha
migratiton? just go for it bruh. stellarc is still in development phase."

How this relates to earlier decisions:

- **Amends [ADR 0015][adr0015].** Identity (sign-in, token issuance and the
  authorization decision an App asks for) moves from the stellarc server to a
  separate service, `apps/stellarc-auth`. Read the glossary's "stellarc
  server" row as the kernel without identity.
  - §6, app tokens: both kinds will be minted by the auth service, not the
    server. Both stay unbuilt, and their frame, org, audit and kernel-transit
    controls stay as written until ADR 0015's own step 5 (*Open*). The tokens
    in §10 are their analogues, not an implementation of them.
  - §7, controls: one row changes and none is replaced (*Sequence*, step 3).
    "Harness → Gateway" gains the issuer user token. "Client → Gateway console"
    is unchanged. "App service → server" and "Gateway → server" are still not
    built, and nothing here stands in for them. The kernel's sign-in is still
    the legacy Kaneo mount.
  - §6, Gateway exception: narrowed, not ended.
- **Confirms one principle of [ADR 0016][adr0016]:** a new store gets an
  owner-run migration and a least-privilege runtime role. It does not follow
  that ADR's Drizzle rule for new Stellarc-owned persistence (*Open*).
- **Crosses two charter boundaries**, by decisions 1 and 3 below.
  [D6][charter] puts authn/z in the kernel; sign-in and app-token issuance move
  to a separate service. [D3][charter] defers RBAC behind a flat org allowlist;
  the issuer adds role grants inside the ceiling.
- **Takes over the planning map** ([#309][map]). Each of its open tickets has a
  disposition under *Consequences*.

The section "Decisions" records operator decisions as given. The numbered
sections after the glossary are proposals made to carry them out, including
what S1 to S3 already shipped, and are what review should challenge.

## Glossary

| Term | Meaning | In the repo today |
|---|---|---|
| **kernel** | The stellarc server without identity: event log, API, and which Apps an org switched on. | `apps/stellarc-api`, `packages/apps` |
| **auth service**, **the issuer** | Stellarc's identity provider: sign-in sessions, the App registry, signing keys, tokens and live decisions. Its own process and database. | `apps/stellarc-auth` |
| **installation** | One Stellarc deployment: one kernel, one issuer, any number of Apps. | none |
| **App** | ADR 0015's product word. At the issuer, an App is a relying party with one audience, one confidential OAuth client and a permission catalog. | `auth_app` |
| **audience** | An App's resource identifier, an HTTPS URL outside the issuer's own origin. A token is issued for one App. | `auth_app.audience` |
| **permission** | `<app>:<resource>:<action>`, for example `gateway:llm:stream`. The prefix is the App. | `auth_permission` |
| **catalog** | The permissions an App registered for itself. | `PUT /v1/apps/:app/manifest` |
| **ceiling** | What an org may ever be granted. No rows means nothing. | `auth_org_ceiling` |
| **role grant** | What a role name grants in an org. Members hold role names. | `auth_role_grant`, `member.role` |
| **effective permissions** | Per org: role grants ∩ catalog ∩ ceiling. | `effectivePermissions`, [apps.ts][apps] |
| **platform owner** | A member of the pinned platform org with the role `owner`. Provisions Apps and sets ceilings. | `auth_platform` |
| **user token** | An access token from authorization code + PKCE. Names the user, its session and the App. | [issuer.ts][issuer] |
| **machine token** | An access token from client credentials. Names the App alone. | [issuer.ts][issuer] |
| **live decision** | The issuer's answer to "may the holder of this user token act in this org now?": subject, org, permissions in force (possibly none), `expires_at`. | `POST /v1/decisions/authorization`, [main.ts][auth-main] |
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

**Two kinds of table.** Better Auth owns its tables (`user`, `session`,
`member`, `organization`, `jwks`) and reaches them through `pg`. Stellarc owns
the registry (`auth_app`, `auth_permission`, `auth_org_ceiling`,
`auth_role_grant`, `auth_platform`, `auth_audit`), written as plain SQL DDL and
postgres.js queries ([apps.ts][apps]).

**Owner and runtime are different database roles.**
[`src/migrate.ts`][auth-migrate] is owner-only: it creates the registry tables,
runs Better Auth's schema, provisions the first signing key, pins the platform
org and grants the runtime role.

**What startup checks today** ([main.ts][auth-main]), on the runtime
connection:

- The role is not superuser and cannot create roles, databases or schemas.
- It is not a member of a role that owns a table.
- It has no table-level write on `auth_platform` or `jwks`.
- It cannot update or delete `auth_audit`.
- The pinned platform org exists, and a `jwks` row exists.
- The origin is exact and `https:` (loopback development excepted).

It does **not** yet refuse column-level writes on `auth_platform` or `jwks`,
which the Gateway's check does ([database.ts][core-auth-database]), and a key
row is not proven usable (*Open*).

### 9. An App is provisioned, then registers what it may ask for

| Step | Who | What is written |
|---|---|---|
| Provision | A platform owner: `POST /v1/apps` | One audience, one confidential OAuth client, their link, the registry row and an audit row, in one transaction. The client secret is returned once and stored HMAC-keyed. |
| Register a catalog | The App itself, with its machine token and `apps:register`: `PUT /v1/apps/:app/manifest` | Its permissions, replacing the catalog. The catalog, the version and an audit row are one transaction. |
| Set a ceiling | A platform owner: `PUT /v1/orgs/:org/ceiling` | What the org may ever be granted. |
| Set role grants | A platform owner: a store call only | What a role name grants in an org. No HTTP route yet. |

Rules ([apps.ts][apps], [README][auth-readme]):

- An App id starts with a lowercase letter and continues with lowercase
  letters, digits and hyphens. `auth`, `platform` and `system` are kept by the
  issuer. A permission's prefix must be the App's id.
- An audience is an HTTPS URL outside the issuer's own origin. Redirects are
  exact HTTPS URIs, at most 16. A client with a redirect gets
  `authorization_code` and `client_credentials`; one without gets
  `client_credentials` only.
- **The catalog.** `If-Match` carries the quoted version or `*`: 428 if
  absent, 412 if stale. At most 256 permissions. **A confirmed removal deletes
  catalog rows only.** A ceiling or role grant that still names the permission
  keeps it, so adding the permission back restores access without another org
  grant.
- Effective permissions for a user, an App and an org are
  **role grants ∩ the App's catalog ∩ the org ceiling**. An org without
  ceiling rows has none.
- Provisioned Apps are first-party: a signed-in member is not asked to consent.
- An App can request only its own audience (`enforcePerClientResources`,
  [issuer.ts][issuer]). Another App's is `invalid_target`.
- Only the platform owner creates a client. Dynamic client registration is
  off.
- **Issuing a token never activates an App.** Kernel activation
  ([packages/apps][packages-apps]) is a separate decision in a separate store,
  and the Gateway does not consult it (*Open*).

### 10. Tokens, sessions and the live decision

| Token | Subject | Lifetime |
|---|---|---|
| Browser session | the user | 8 h, fixed; reads never extend it |
| User access token (authorization code + PKCE) | the user, with `sid` | 5 min |
| Machine access token (client credentials) | the App's client; no `sid` | 5 min |
| ID token | the user | 5 min |

Access and ID tokens are JWTs signed with EdDSA (Ed25519); the public keys are
at `GET /api/auth/jwks`. **There are no refresh tokens.** Provisioned clients
get only the two grant types above, and `offline_access` is not offered, so
every user grant ends with its session.

A user access token carries `aud` (the App's audience; with the `openid` scope,
the userinfo URL as well), `azp` and `client_id` (the App's client), `sid` (the
session), `jti`, and `orgs`: one entry per org whose effective permissions are
not empty. ID token and userinfo carry identity only, never permissions. An ID
token is for the App's client, as OIDC defines it; it is not a credential for
an App's API. A token issued without a resource is opaque, and the Gateway
refuses it.

**A token is identity, not authority.** A token that still verifies proves
what the issuer signed: which user, for which App, under which session. It does
not prove that the session is live, that the user is still a member, or what is
allowed now.

The authority is the **live decision**: `POST /v1/decisions/authorization` with
the App's machine token, the user's token and an org ([main.ts][auth-main]).
The issuer checks the signature; that the token was issued to the calling
App's own client and audience; that the session row exists, belongs to that
user and has not expired; that the user is not banned; and that the user is a
member of the org. It returns the permissions in force, which may be empty,
with `expires_at` the earlier of the token's `exp` and the session's end.
Anything else is refused. Every 401 and 403 is written to `auth_audit`; if
that write fails, the answer is 503.

**When a change takes effect.** A change at the issuer is seen by the next live
decision: a deleted session row, a ban, a removed membership, a lowered
ceiling. The Gateway reuses an answer for at most 60 seconds (*Gateway*,
below), so a change reaches a caller at its first recheck after that, never
later than the token's `exp`. A token still verifies until `exp` after its
session ends. There is no sign-out route; the fixture ends a session by
deleting its row.

These are analogues of ADR 0015's frame and backend tokens (§6), not an
implementation. A frame token names one org; a user token here can select among
orgs. A backend token carries an org's grants to the App into the kernel; a
machine token here carries no org and authenticates the App to the issuer only.
Nothing here hands a token to a third-party frame.

**The issuer's HTTP surface is an allowlist** ([issuer.ts][issuer]): `/health`,
the `/v1` routes, and a fixed list of Better Auth routes: OIDC and OAuth
authorization-server metadata, JWKS, `authorize`, `token`, `userinfo` and
`get-session`. Everything else under Better Auth, sign-up and sign-in included,
is 404. On every route the request URL's origin must equal the configured
origin. `/v1` bodies are JSON of at most 64 KiB, read in 10 s. At most 64
requests may be in flight across the service. The token form is capped at
16 KiB and read in 10 s.

The browser guards are route-specific. The `/v1` session routes refuse a
cross-site request and a banned user, and their mutations require an exact
`Origin` header. `authorize` and `get-session` are forwarded to Better Auth,
with Better Auth's own checks. No sign-in page exists, so today no human
reaches these routes by signing in.

### 11. The Gateway as the first relying party

Opt-in: four variables (`GATEWAY_STELLARC_AUTH_ORIGIN`, `..._AUDIENCE`,
`..._CLIENT_ID`, `..._CLIENT_SECRET`), all or none. A partial set refuses
startup ([main.ts][gateway-main]). With none set, nothing changes. The legacy
OIDC configuration and its binding stay required in both modes.

A JWT-shaped bearer is treated as an issuer token on the model and MCP routes,
which are the routes that take a bearer: Chat, `/v1/messages` (also in
`x-api-key`; if both headers are present they must match), `count_tokens` and
`/mcp`. The console's `/manage/*` routes take only the Gateway's own cookie
session, never a bearer ([issuer-tokens.ts][issuer-tokens],
[README][gateway-readme]).

1. **Verify.** `jose`: EdDSA, the configured issuer exactly, zero clock
   tolerance, `exp` in the future, an audience containing the Gateway's, `azp`
   and `client_id` both equal to its client, and string `sub`, `sid` and
   `jti`. A token without `sid` is refused as `issuer_token_invalid`. That is
   a refusal criterion, not proof that the token was a machine token.
2. **Select the org.** `x-stellarc-org` must match the issuer's own rule,
   `^[A-Za-z0-9_-]{1,64}$`, and is checked before any network call. Without
   the header the `orgs` snapshot must hold exactly one entry. On an org-scoped
   Chat path the path's org must equal the selected one.
3. **Decide.** Ask the live decision and require the action's permission. The
   reply's `subject` and `org` must equal the token's `sub` and the selected
   org. The Gateway's machine token is held until 30 s before its `exp`.
   Answers live in one in-memory cache of 1,024 entries, one per `(jti, org)`:
   a grant until the earlier of `expires_at` and 60 s, and only the user's own
   refusal (six named reasons) for 10 s. An issuer fault is 503
   `issuer_unavailable`, never the caller's 403, and is never cached. A 401
   that is not about the user's token is about the Gateway's own machine
   token: the call is made once more with a fresh one. Token claims are never a
   fallback.
4. **Map to a principal**, inside the admission lock and after all network
   I/O: a human `gw_principal` named `sa_<hash(org, sub)>` with the origin
   marker `stellarc-auth`, written with a `principal.create` audit row.
   **This happens before the action and model-share checks**, so a user with
   no usable grant gets a row and no run. Only the shipping upsert writes that
   marker, and a CHECK constraint ties it to `kind = 'human'`. A later call
   reuses a row only if its id, stored subject, org and kind match and it
   carries the marker. Changed permissions are rewritten with a
   `principal.sync` row. `gateway:manage` is dropped even if granted. A row
   that holds the id without matching is left alone and the call is refused
   (`issuer_principal_conflict`). A principal an operator disabled stays
   disabled.

An issuer refusal before admission is recorded as an anonymous `call.deny`
carrying its reason, except a request that ended while waiting: 408, no audit
row.

**Waiting on the issuer** ([issuer-tokens.ts][issuer-tokens]). Four issuer-wait
permits per Gateway instance. More requests may wait by joining a decision
already in flight for the same `(jti, org)`; each still holds one of the eight
request slots. Each issuer call: 3 s, at most 64 KiB, no redirects, bounded
through the body. One admission has 4 s in total, and a cancelled call's permit
stays taken until its reply body is released. Static credentials never need a
permit. That separates them from a stalled issuer; it is not reserved HTTP
capacity.

**The breaker** counts one verdict per issuer wait. Three failures open it for
5 s; then one request probes. A decision, grant or the user's own refusal,
resets the count; a JWKS reply does not. A call answered from the decision
cache, or one whose verification needs no issuer call, is served while the
breaker is open.

**Rechecks.** Every authorization after the admission asks the live decision
again, outside the admission lock and within the bounds above: before a model
call is sent, before and after each streamed read, before each output, at run
admission, before a `count_tokens` send, and on each MCP tool call. Each
re-ask verifies the token again, so a held stream that outlives the token's
`exp` is withheld. A held result is withheld when the answer is refused or
unavailable. The approved-write tool rechecks before it claims a write, but it
is a fixture seam: no production route mounts it.

**Model shares** ([model-shares.ts][model-shares]). An issuer user may use any
share that is eligible for the configured org and connection: not revoked or
expired, allowing `llm:stream`, with calls left. That includes a share issued
to an agent. A running call keeps the share it reserved. Listing models and
`count_tokens` admit no run and spend no share. Every other principal must be
an agent with a share issued to it.

**The existing login is unchanged.** The Gateway console still signs in
through `gatewayAuth`, a Better Auth OIDC client of Zitadel
([auth.ts][core-auth-auth]), with issuer and client pinned in
`gw_identity_binding` ([database.ts][core-auth-database]). Its mutations need
a local human with `manage`, which an issuer token can never carry
(*Sequence*, step 6).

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
    signin[Sign-in page, not built]
  end
  subgraph gw[App: Stellarc Gateway]
    admission[Admission and rechecks]
    console[Console: local session]
    policy[Policy, credentials, shares, runs, audit]
  end
  registry -->|orgs snapshot| issue
  registry -->|permissions now| decision
  browser -->|session cookie, authorize| issue
  browser -.->|signs in| signin
  browser -->|legacy Zitadel login| console
  harness -->|user token or static credential| admission
  admission -->|JWKS, machine token, decision| auth
  activation -.->|activation check, not built| admission
  policy -.->|audit, not built| events
```

Solid lines exist in source. Dotted lines are targets.

**Controls at each boundary**

| Boundary | What crosses it | Checked by | In source today |
|---|---|---|---|
| Browser → issuer | Session cookie on the `/v1` management routes; `authorize` | Issuer: exact request origin on every route. On the `/v1` session routes also a cross-site refusal, a banned-user refusal and an exact `Origin` for mutations. `authorize` and `get-session`: Better Auth's own checks. | Built. No sign-in page exists, so no human reaches these routes by signing in. |
| App → issuer, machine | Client-credentials token | Issuer: signature, `sub` is the calling client, no `sid`, the App's own audience | Built |
| App → issuer, decision | The user's token and an org | Issuer: same client and audience, live session row, not banned, member, permissions now | Built |
| Harness or SDK → Gateway | User token on model and MCP routes, or a static credential | Gateway: signature, issuer, audience, both client claims, `sid`, `jti`, expiry; then the live decision | Built, opt-in |
| Gateway → issuer | JWKS, token and decision calls | Gateway: 3 s and 64 KiB per call, 4 s per admission, four waiting permits, breaker | Built |
| Issuer → kernel | Nothing | none | By design: issuing a token does not activate an App |
| Browser → Gateway console | Gateway session, from the Gateway's own sign-in | Gateway (`core-auth`): a local human with `manage` for mutations | Built. This is the login step 6 replaces. |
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

Each item ends with what it blocks or gates.

- **Sign-in and consent pages.** `authorize` redirects an unauthenticated
  browser to `/v1/sign-in`, which is 404. A page is a visible UI change: it
  needs a mockup and the operator's OK before any code, and the sign-in method
  is part of that approval. Email and password are off today. Proposed default
  for a closed pilot: email and password on the issuer's own page; passkeys
  later. **Blocks step 4.**
- **Bootstrap.** Nothing creates a user, an org, a membership or a role grant
  over HTTP or by command. Pinning needs an org that already exists,
  provisioning needs a platform-owner membership, and the fixture supplies the
  App and its grants. Proposed: one owner-run, auditable command that seeds
  password credentials through Better Auth's hashing path, the org and
  memberships, the first owner, one confidential client with an exact redirect,
  and explicit grants. No public registration, no secret printed. **Blocks
  step 4.**
- **Agents and delegation at the token layer** ([#314][delegate]). Not built
  ([gap table][gap]). The authority contract comes before a wire protocol.
  An agent acts only if it is independently authenticated and holds an
  explicit delegation. Its effective rights are the intersection of the
  human's current rights, the agent's own rights and the org's policy. A
  delegation names org, audience, actions and expiry, narrows only, and dies
  with any revoked ancestor. Every call audits actor, subject, grant and run.
  The local `gw_delegation` rows have the first shape, but they are reread from
  the Gateway's store, not asked of the human's live grant. Whether the wire is
  RFC 8693 token exchange, and whether to adopt the Agent Auth Protocol, is
  decided by a reviewed spike. Subdelegation is not a prerequisite.
  **Blocks step 5.**
- **The issuer is not pinned in the Gateway's database.** The Zitadel login
  persists its issuer and client and refuses startup on a mismatch
  ([database.ts][core-auth-database]). The issuer is trusted from four
  environment variables, and an issuer principal's id derives from org and
  `sub` without the issuer. The marker separates code paths, not identity
  namespaces. Proposed: an owner-initialized, runtime-read-only pin of issuer
  origin, audience, client and a stable issuer instance id, with startup
  refusal on a mismatch; principal ids namespaced by that binding; existing
  `sa_` rows quarantined or explicitly rebound. An origin alone cannot tell a
  replaced issuer database from a continuing one, so the instance id must
  change when the issuer's identity data is replaced. **Gate: before any
  persistent or shared Gateway store accepts an issuer token. Step 4 runs on a
  disposable store.**
- **Kernel activation is not consulted.** Neither the issuer nor the Gateway
  reads it. The kernel's Gateway manifest asks for no capabilities, and its
  activation table has no enforced org mapping to the other stores. Ending
  ADR 0015's Gateway exception needs its own gate: canonical org and App ids
  across the three stores; a kernel-owned activation and capability check
  reached over the kernel's API, never by reading its tables; refusal when the
  kernel is unavailable; a stated freshness for switching an App off; and
  either convergence of the direct `/mcp` route into the kernel's transit or
  an explicit, retained exception. Its tests separate active, inactive and
  wrong-org cases from issuer grants. **Blocks the end of the Gateway
  exception.**
- **Org ids differ between stores.** The issuer accepts `[A-Za-z0-9_-]{1,64}`;
  the kernel uses `organization.id`; the Gateway's share configuration and
  org-scoped Chat path accept `[a-z0-9-]{1,64}`. Nothing maps or checks them.
  **Blocks the activation check and step 8.**
- **Two things a persistent deployment needs first.** The Gateway's owner
  migration adds the `origin` column; its 2 s lock timeout bounds taking the
  lock only, so run it in a quiet window. The issuer's startup check should
  refuse column-level writes on `auth_platform` and `jwks`, and prove the
  signing key usable, as the Gateway's does. **Gate: before persistent use.**
- **Persistence differs from ADR 0016.** The registry tables are raw SQL and
  postgres.js, not Drizzle. **Gate: a disposition is needed before a deployed
  installation's registry schema changes.**
- **Gateway console management through the issuer.** An issuer token cannot
  carry `manage`, so a console that signs in at the issuer needs its own
  management contract first. **Blocks step 6.**
- **Static credentials and the Zitadel-client login** stay, and are retired
  under separate gates (*Sequence*, step 6). **Blocks nothing by itself.**
- **Migration of existing users and sessions** ([#15][t1]) and of the
  Gateway's Zitadel binding, including what happens to existing `local`
  principals. **Blocks step 6.**
- **Federated sign-in.** Upstream identity providers as connections at the
  issuer, each linked explicitly to one Stellarc user. `accountLinking` is off
  today. **Blocks step 7; nothing else.**
- **Signing keys and client secrets.** One Ed25519 key, its private half
  stored encrypted at rest by Better Auth; client secrets stored HMAC-keyed
  with `STELLARC_AUTH_SECRET`. No rotation and no recovery path for either.
  **Gate: public rollout.**
- **Abuse controls.** Per-client limits on the public auth routes are not
  designed. The client address behind the ingress is not detected, and Better
  Auth's rate limits key on the peer address unless an ingress header is
  named ([README][auth-readme]). **Gate: public rollout.**
- **Account recovery.** **Gate: public rollout.** MFA and passkeys are
  deferred until a named rollout requires them.
- **One schema for every org** in the issuer's database and in the Gateway's.
  Charter D9's schema-per-org default is written for SaaS tenant data, and
  [ADR 0016][adr0016-d9] leaves an App's internal layout open. Whether D9
  reaches these stores is undecided. **Blocks nothing until a multi-tenant
  deployment is planned.**
- **Revocation and introspection endpoints.** Sign-out ends authority at the
  decision, but a token still verifies until `exp`. **Blocks nothing; revisit
  when a named rollout requires them.**
- **Per-subject limit** on the Gateway's issuer waits. One subject can hold all
  four permits with distinct tokens or orgs. **Gate: real traffic. The step 4
  tracer does not need it.**
- **Issuer per hosting mode, and federation between installations.**
  **Deferred; blocks nothing.**
- **Research.** #312's capability matrix is not delivered. #311 is answered
  only as far as the shipped path needed, from the `@better-auth/oauth-provider`
  1.7.28 package source. **Blocks nothing.**

## Sequence

1. **Issuer and App registry, fixture-only.** Built: [#414][s1],
   `apps/stellarc-auth`.
2. **The Gateway accepts issuer tokens** beside its static credentials. Built:
   [#419][s2].
3. **Hardening and live rechecks.** Built: [#421][s3].
4. **One human, end to end, on disposable stores.** After the sign-in page is
   approved and the bootstrap command exists: a person signs in at the issuer
   in a real browser (authorization code + PKCE) and calls one Gateway
   operation that audits every call, starting with MCP `stellarc.status`. The
   call is audited under the `sa_` principal. The same flow refuses a
   signed-in user with no grant and a token for another audience, with no run.
   Deleting the session row withholds the next recheck. A read such as
   `/v1/models` does not audit each success and proves less.
5. **An agent on a human's behalf**, end to end and audited: one read-only
   Gateway operation under the authority contract above. Refusals in the same
   step: no delegation, a delegation wider than the human's current rights,
   and a revoked delegation. Needs step 4.
6. **The Gateway console signs in at the issuer.** Proves a new console
   session, one operator action allowed for an operator and refused for an
   ordinary user, and a rehearsed rollback. Needs the management contract, the
   pin and the account disposition. The Zitadel-client login stops only after
   a soak and the operator's go. Static credentials are retired separately,
   each after the machine path that used it has a proven replacement.
7. **Federated sign-in.** One upstream identity provider as a sign-in
   connection: one login linked to an existing Stellarc user, and no right
   granted by an upstream claim.
8. **The kernel under the same authority.** One kernel-audience domain read
   and one replacement of the agents operator token ([#68][a6], [#15][t1],
   [#31][t1a]), each refused for the wrong org or audience. Node credentials
   and the legacy Kaneo mount stay out of this step unless replaced. Needs the
   org id mapping.

## Consequences

- A login is not app access, and app activation is not login. They are two
  decisions in two stores, and neither implies the other.
- A revocation is not instant for a running caller. It lands at the Gateway's
  first recheck after its cached answer expires, up to 60 s later, and never
  later than the token's `exp`.
- The Gateway exception in ADR 0015 §6 is narrower: an issuer token's calls are
  decided against the issuer's grants. It ends under its own gate (*Open*),
  not with the Zitadel retirement.
- ADR 0015's rule that switching an App off "takes effect on its next call"
  does not hold for issuer tokens (*Open*).
- Nothing deploys from this ADR. The live Gateway keeps its Zitadel login and
  its static credentials.
- The map's tickets, one by one:
  - #313, issuer and tenancy model: decided in §8 and §10; tenancy is open.
  - #315, token contents against live checks, and revocation: decided in §10
    and §11.
  - #316, relying-party integration: answered for first-party Apps in §9 to
    §11. Dynamic registration, client-managed metadata, protected-resource
    metadata and an SDK are not built.
  - #314: direction in decision 4; the authority contract is proposed under
    *Open*; the wire protocol awaits the spike.
  - #311 and #312: research, not delivered (*Open*).
  - #317: this ADR. It closes when the ADR is accepted and its build tickets
    are filed and reviewed.

## Evidence

The contract above is the source on `effect/v4` at `92718f9d`, read for this
ADR. The runtime evidence is fixture-only and was not re-run for this ADR;
the counts are each slice's own report in its PR.

- S1 ([#414][s1]): 18 check groups; 21 issuer cases. One case starts the real
  entry point on a loopback socket and stops it on SIGTERM.
- S2 ([#419][s2]): 19 check groups; 30 cases in the Gateway issuer group.
- S3 ([#421][s3]): 19 check groups; 314 passing check lines, 60 of them
  Gateway issuer cases.

In the Gateway's issuer fixture, issuer and Gateway share one Bun process and
separate databases in one PostgreSQL 16 cluster (16.15 in the reported runs).
The Gateway reaches the issuer through an injected `fetch`, not a socket. A
user gets a session from a fixture-only endpoint on the issuer instance; the
flow runs authorization code + PKCE for the provisioned Gateway client; the
Gateway verifies the token, asks the live decision and serves a streamed
Messages call, audited under the `sa_` principal. The session-end case deletes
the session row, resets the Gateway's caches, and is refused at the next
decision.

Each slice had an independent review from another model family than its
builder. S3 took four review rounds: the first raised three Majors, the second
and third one each (a late reply accepted after a cut, then permit custody
through response cleanup), and the fourth cleared it.

Not verified: the issuer and the Gateway talking over a real socket or TLS,
behavior under load, a production-sized migration, a human signing in, and
anything deployed.

## Review

| Round | Reviewer | Head | Verdict | Report |
|---|---|---|---|---|
| R1 | GPT (`custom:9router:gpt`), read-only | `88ac2bd2` | Approve with fixes: 8 must, 8 should | [Verbatim report][r1] |

All sixteen R1 findings are folded into this revision:

| Finding | Where it landed |
|---|---|
| M1 revocation timing | §10 *When a change takes effect*; Consequences |
| M2 issuer pin | *Open*: the pin; step 4 on disposable stores |
| M3 relation to ADR 0015 | Header; last paragraph of §10; table in §12 |
| M4 activation exit and org ids | *Open*: two items; steps 6 and 8 |
| M5 ADR 0016, startup checks, charter | Header; §8; *Open* |
| M6 bootstrap and acceptance | *Open*: bootstrap; step 4 |
| M7 console management and retirement | Last paragraph of §11; *Open*; steps 6 to 8 |
| M8 authority contract for agents | *Open*: delegation; step 5 |
| S1 wire shapes | Glossary; §9; §10; §11 step 1 |
| S2 registry contract | §9 |
| S3 diagram and control rows | End of §10; §12 |
| S4 verification and caches | §11 steps 1 to 3 |
| S5 permits and breaker | §11 |
| S6 first write and rechecks | §11 step 4; *Rechecks* |
| S7 model shares | §11 |
| S8 bookkeeping and evidence | *Open* gates; Consequences; Evidence |

[map]: https://github.com/NevrLabs/stellarc/issues/309
[delegate]: https://github.com/NevrLabs/stellarc/issues/314
[s1]: https://github.com/NevrLabs/stellarc/pull/414
[s2]: https://github.com/NevrLabs/stellarc/pull/419
[s3]: https://github.com/NevrLabs/stellarc/pull/421
[a6]: https://github.com/NevrLabs/stellarc/issues/68
[t1]: https://github.com/NevrLabs/stellarc/issues/15
[t1a]: https://github.com/NevrLabs/stellarc/issues/31
[r1]: https://github.com/NevrLabs/stellarc/pull/441#issuecomment-7461323137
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
[charter]: ../v2-charter.md
[gap]: ../spikes/auth-llmgw-agent-auth.md
