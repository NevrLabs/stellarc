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
    in §10 are their analogues, not an implementation of them. The audit
    differs too: a frame call is logged as the App acting for the user, and a
    call with an issuer token as the Gateway human.
  - §7, controls: one row changes and none is replaced (*Sequence*, step 2).
    "Harness → Gateway" gains the issuer user token. "Client → Gateway console"
    is unchanged. "Client → server" is unchanged: its sign-in is still the
    optional legacy Kaneo mount. "App service → server" and "Gateway → server"
    are still not built, and nothing here stands in for them.
  - §6, Gateway exception: narrowed, not ended.
- **Confirms one principle of [ADR 0022][adr0022]:** a new store gets an
  owner-run migration and a least-privilege runtime role. It is no exception to
  that ADR: its queries are plain SQL, and move to Effect's client.
- **Crosses two charter boundaries**, by decisions 1 and 3 below.
  [D6][charter] puts authn/z in the kernel; sign-in and app-token issuance move
  to a separate service. [D3][charter] defers RBAC behind a flat org allowlist;
  the issuer adds role grants inside the ceiling.
- **Takes over the planning map** ([#309][map]). Each of its open tickets has a
  disposition under *Consequences*, marked partial where it is.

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
| **role grant** | What a role grants in an org. Members hold role keys. | `auth_role`, `auth_role_grant`, `member.role` |
| **effective permissions** | Per org: role grants ∩ catalog ∩ ceiling. | `effectivePermissions`, [orgs.ts][orgs] |
| **platform owner** | A member of the pinned platform org with the role `owner`. Provisions Apps and sets ceilings. | `auth_platform` |
| **user token** | An access token from authorization code + PKCE. Names the user, its session and the App. | [issuer.ts][issuer] |
| **machine token** | An access token from client credentials. Names the App alone. | [issuer.ts][issuer] |
| **live decision** | The issuer's answer to "may the holder of this user token act in this org now?": subject, org, permissions in force (possibly none), `expires_at`. | `POST /v1/decisions/authorization`, [decisions.ts][decisions] |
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
Auth organizations). A token may name one of them and carries no permissions
(*§10*); there is no issuer per org.

**Two kinds of table.** Better Auth owns its tables (`user`, `session`,
`member`, `organization`, `jwks`) and reaches them through `pg`. Stellarc owns
the registry (`auth_app`, `auth_permission`, `auth_org_ceiling`,
`auth_role`, `auth_role_grant`, `auth_platform`, `auth_audit`, `auth_audit_head`, `auth_audit_private`, `auth_import_link`), written as plain SQL DDL and
plain SQL queries through Effect's client ([platform.ts][platform],
[apps.ts][apps], [orgs.ts][orgs], [roles.ts][roles]).

**Owner and runtime are different database roles.**
[`src/migrate.ts`][auth-migrate] is owner-only: it runs the numbered SQL
steps the database has not had, Better Auth's tables included, and grants the
runtime role in one transaction; then it provisions the first signing key and
pins the platform org.

**What startup checks today** ([main.ts][auth-main]), on the runtime
connection. It refuses a role that:

- is superuser, bypasses row security, replicates, or can create roles or
  databases;
- is a member of any other role;
- owns, or is a member of a role that owns, a relation in `public`;
- can create schemas in the database, or objects in any schema outside the
  system ones;
- has an effective schema list other than exactly `public`
  (`current_schemas(false)`);
- can update, delete, truncate or trigger `auth_audit`, or update any column
  of it. It may insert who, what kind, about what and the details; the database
  chooses the number and the time, from `auth_audit_head`, and keeps a typed
  reason apart, in `auth_audit_private`. The role has no right at all on either;
- can write `auth_migration`, the record of the steps, or any column of it;
- can do anything but read `auth_platform`, `jwks` or `auth_secret`, on a column or
  through `PUBLIC` too.

Before that it compares that record with its own steps, and refuses a database
with a missing, changed or reordered one, or with a later one that it cannot run
with. It also refuses a pinned platform org that no longer exists, a database with no
`jwks` row, and an origin that is not exact and `https:` (loopback development
excepted).

It then signs a probe that is no token for anyone and verifies it against the
keys as its own key route publishes them ([keys.ts][auth-keys]). A wrong secret, or a
damaged or mismatched key, does not start. That the Gateway accepts the result is
shown by one call after each deployment ([README][auth-readme], *Running*).

### 9. An App is provisioned, then registers what it may ask for

| Step | Who | What is written |
|---|---|---|
| Provision | A platform owner: `POST /v1/apps` | One audience, one confidential OAuth client (PKCE required, `client_secret_basic`), their link, the registry row and an audit row, in one transaction. The client secret is returned once and stored HMAC-keyed. |
| End a leaked secret | A platform owner: `POST /v1/apps/:app/client`, naming the client that it has | A new client with a new secret, a copy of the old one, which ends in the same transaction with every token made for it. |
| Switch an App off and on, rename it, change its redirects | A platform owner: `POST /v1/apps/:app/off` and `/on`, `PATCH /v1/apps/:app` | Off is refused everywhere at the issuer but at signing out. The last App that people can sign in to stays on. Id, audience and type never change. |
| Register a catalog | The App itself, with its machine token and `apps:register`: `PUT /v1/apps/:app/manifest` | Its permissions: new ones are added, ones it no longer names are marked and keep working. The catalog, the version and an audit row are one transaction. |
| Make an org | A platform owner: `POST /v1/orgs` | Its name, under an id that the issuer chooses, and an audit row, in one transaction. Nobody is in it yet, whoever made it neither, and it may be granted nothing. |
| Invite an org's first owner | A platform owner: `POST /v1/orgs/:org/invitations`, while the org has no owner who can sign in, and never themselves | An open invitation. Whoever opens the link and types the password of the account with that address becomes the owner. When the address has no account, the link makes one, with an unverified address. |
| Invite a person | An owner or admin of that org: the same route | The same, with the roles they could give a member. It can be made for any address, and accepted only once that address has an account: this link makes none. |
| Bring people in from another provider | Whoever has the owner's database login, naming a platform owner: `bun src/import.ts <file> --by <email> [--apply]` | Orgs, accounts and memberships, under new ids or the ones they had, with new role names that grant nothing. All of a file or none of it, and a later file adds to it ([README][auth-readme], *Import*). |
| Rename an org | A platform owner, or an owner or admin of that org: `PATCH /v1/orgs/:org` | Its name. The id never changes. |
| Set a ceiling | A platform owner: `PUT /v1/orgs/:org/ceiling` | What the org may ever be granted, only what an App has registered. |
| Set role grants | A platform owner: `PUT /v1/orgs/:org/roles/:role` | A role of the org and what it grants there, only what an App has registered. `DELETE` takes both away, unless somebody holds the role. |
| Give or take a member's roles, remove a member | An owner or admin of that org: `PATCH /v1/orgs/:org/members/:user/roles`, `DELETE /v1/orgs/:org/members/:user` | Only an owner gives or takes `owner`, `admin` and `auditor`. A platform owner has no such right in an org they do not run. An org keeps its last owner who is not banned. |
| Leave an org | Any member, for themselves: `POST /v1/orgs/:org/leave` | Sessions go on; the next decision for that org is refused. |
| Deactivate a person, or let them back | A platform owner, never about one: `POST /v1/users/:user/deactivate`, `.../reactivate` | The ban on their account, with the reason they typed, and an audit row. Their sessions end, and the database refuses a new one. Nothing that they held comes back. |
| Delete a person | The same, once they are deactivated: `POST /v1/users/:user/delete` | Their name, address, password, memberships and everything else that says who they were go. The row with their id and the audit trail stay, for good ([README][auth-readme], *People*). |
| End somebody's sign-ins | A platform owner, never their own: `POST /v1/users/:user/sessions/end`, or `/v1/users/:user/sessions/:session/end` for one | The sessions and all that hangs on them are deleted, with an audit row and, apart from it, the reason they typed ([ADR 0021](0021-browser-sign-in.md) §4). |

Rules ([area.ts][area], [apps.ts][apps], [catalog.ts][catalog], [orgs.ts][orgs],
[roles.ts][roles], [members.ts][members], [README][auth-readme]):

- An App id starts with a lowercase letter and continues with lowercase
  letters, digits and hyphens. `auth`, `platform` and `system` are kept by the
  issuer. A permission's prefix must be the App's id.
- An audience is an HTTPS URL outside the issuer's own origin, stored in one
  canonical spelling (a whole-origin audience is the bare origin). Redirects
  are exact HTTPS URIs, stored as given, at most 16, never on the issuer's own host. A client with a redirect
  gets `authorization_code` and `client_credentials`; one without gets
  `client_credentials` only.
- **The catalog** ([ADR 0020][adr0020], §7). An App's list adds and never
  removes. `If-Match` carries the quoted version, or `*` for the first list: 428
  if absent, 412 if stale. The list that is there already is fine for any
  version and changes nothing. At most 256 permissions in all, those no longer
  listed included. Ceilings and role grants name registered permissions only, by
  a foreign key without cascade, so a new permission gives nobody anything.
  There is no route yet by which a person removes one.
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
| Browser session | the user | 8 h by default ([ADR 0021](0021-browser-sign-in.md) §6); reads never extend it |
| User access token (authorization code + PKCE) | the user, with `sid` | 5 min by default, 1 to 60 per App (ADR 0021 §6) |
| Machine access token (client credentials) | the App's client; no `sid` | 5 min |
| ID token | the user | 5 min |

Access and ID tokens are JWTs signed with EdDSA (Ed25519); the public keys are
at `GET /api/auth/jwks`. **There are no refresh tokens.** Provisioned clients
get only the two grant types above, and `offline_access` is not offered, so
every user grant ends with its session.

A user access token carries `aud` (the App's audience; with the `openid` scope,
the userinfo URL as well), `azp` and `client_id` (the App's client), `sid` (the
session), `jti`, and `orgs`: `[{ id }]` when exactly one org gives the user an
effective permission of the App, otherwise `[]`. It carries no permissions, and when
several orgs give one it names none of them: a list of either grows with what a person
holds, and a part of a list would choose an org for them. Everybody refuses a
person's token over 4,096 characters, so the issuer hands out none, for an App itself
neither. ID token and userinfo carry identity only, never permissions. An ID
token is for the App's client, as OIDC defines it; it is not a credential for
an App's API. Without a resource no user token is issued.

**A token is identity, not authority.** A token that still verifies proves
what the issuer signed: which user, for which App, under which session. It does
not prove that the session is live, that the user is still a member, or what is
allowed now.

The authority is the **live decision**: `POST /v1/decisions/authorization` with
the App's machine token, the user's token and an org ([decisions.ts][decisions]).
The issuer checks the signature; that the token was issued to the calling
App's own client and audience; that the session row exists, belongs to that
user and has not expired; that the user is not banned; and that the user is a
member of the org. It returns the permissions in force, with `expires_at` the
earlier of the token's `exp` and the session's end, in epoch seconds. A member
who holds no grant gets 200 with an empty list. Anything else is refused.
The first 401 or 403 of a kind on the `/v1` management and decision routes is written to
`auth_audit` before it is answered; if that write fails, the answer is 503. The same one
again within a minute is counted, and a later row says how many there were. A 401 for want of
a place is not recorded ([README][auth-readme], *Audit trail* and *Limits*).

**When a change takes effect.** A change at the issuer (a deleted session row,
a ban, a removed membership, a lowered ceiling) is seen by every live decision
the issuer reads after it. The Gateway may reuse a successful answer until
the earlier of `expires_at` and 60 seconds after that answer arrived. So there
is no exact time from a change to its effect:

- A check that needs an answer after the change gets a new decision, joins one
  already in flight (which may have read the old state), or is refused if the
  issuer cannot be asked.
- A check covered by an answer that arrived before the change keeps it until
  the earlier of `expires_at` and 60 seconds after that answer arrived. An
  answer requested before the change but received after it may have read the
  old state; it is usable for the same span, counted from its arrival.
- A check that has already passed is not recalled. Output already authorized
  is not withdrawn.

A token still verifies until `exp` after its session ends. A fresh answer
stays usable while the issuer is down, within the same bound; the proposed
issuer pin (*Open*) adds a second cap on that reuse. The Gateway's
admission lock makes its own write atomic; it does not make a decision atomic
with later changes at the issuer. An App signs a person out with
`POST /v1/sessions/end`, and a platform owner ends somebody else's sign-ins
([ADR 0021](0021-browser-sign-in.md) §4); there is no sign-out route for a browser at
the issuer.

These are analogues of ADR 0015's frame and backend tokens (§6), not an
implementation. A frame token names one org and is logged as the App acting for
the user; a user token here can select among orgs and is logged as the Gateway
human. A backend token carries an org's grants to the App into the kernel; a
machine token here carries no org and authenticates the App to the issuer only.
Nothing here hands a token to a third-party frame.

**The issuer's HTTP surface is an allowlist** ([issuer.ts][issuer]): `/health`,
the `/v1` routes (the sign-in page `/v1/sign-in` among them), and a fixed list
of Better Auth routes: OIDC and OAuth authorization-server metadata, JWKS,
`authorize`, `token`, `userinfo` and `get-session`. Everything else under
Better Auth, sign-up, its own sign-in route and sign-out included, is 404. On
every route the request URL's origin must equal the configured origin. `/v1`
bodies are JSON of at most 64 KiB, or a route's own limit up to 1 MiB, read in 10 s. The token and sign-in forms are capped at 16 KiB
and read in 5 s. At most 44 requests of Apps that have proven who they are may
be in flight, 32 of them one client's; 12 more that ask for names, 8 of them one client's;
8 of browsers with a session cookie signed
here, 4 of them one session's; and 24 of everyone else. Signed-in browsers beyond
their share take one of those 24, of which management gets at most 16; nobody else gets a place outside their own share. So
strangers cannot stop the Gateway or the server asking, or a signed-in person getting
the next token, and management leaves places for signing in. At most two transactions of management
run at once, on half of the issuer's connections at most; the others wait up to 2 s for a turn, then get 429.
Names have one such turn of their own, so one of the four connections is always left that neither can hold.
The published documents take no place: all who ask at once share one read.

The browser guards are route-specific. The `/v1` session routes and
`get-session` require `Sec-Fetch-Site: same-origin`. The `/v1` ones also refuse
a banned user, and their mutations require an exact `Origin` header. `authorize`
answers only page loads (`Sec-Fetch-Dest`, `Sec-Fetch-Mode` and `Sec-Purpose`, when sent), cannot
be framed, and is otherwise left to Better Auth's own checks. **Sign-in** ([sign-in.ts][sign-in]): an
unauthenticated `authorize` redirects to `/v1/sign-in` with its request
signed by Better Auth. The page posts email, password and that signed request
back to `/v1/sign-in`, which requires an exact `Origin`, passes only those
three fields to Better Auth's email and password sign-in (sign-up disabled)
and answers 303 to where `authorize` resumes, with the session cookie: the
App's callback with a code, since provisioned Apps skip consent. Better Auth's
JSON reply is never forwarded. The session
has a set length (ADR 0021 §6). The page itself is served only for a request whose
signature verifies, and its CSP omits `form-action`, since the redirect after
the post leaves for the App's origin. A wrong, malformed or over-long email or
password is 401 with the page again, a missing or unverifiable signed request
400, a banned user 403, an expired ban included. A 401 and a 403 are recorded in
`auth_audit` as `signin.deny`, with the account or a keyed hash of the
address, never the address: one row for each wrong password for an account, and for the rest a
repeat within a minute is counted in a later row. Every session that is made has its `signin.ok`
in the same transaction. Before the password hash, at most 3
passwords are hashed at once in each issuer process (a fourth would take the last thread that signatures are checked in), and the try is counted in the database: 10 in 15 minutes for
each browser that has signed in as that address before, and 10 for all others together: a new browser shares
that second allowance, so it is the owner's own that a stranger can't use up. They are shut
out for a day after 100 wrong ones in a row. So a stranger can't keep the owner of an address
out, and a restart or a second process forgets nothing: 429 with `Retry-After` beyond
either. A browser is known by a signed cookie, which opens nothing. The numbers are settings. Password hashing runs in the request, outside any transaction.
Better Auth's rate limits are switched off; per-IP limits stay open (*Open*: abuse controls).

### 11. The Gateway as the first relying party

Opt-in: five variables (`GATEWAY_STELLARC_AUTH_ORIGIN`, `..._AUDIENCE`,
`..._CLIENT_ID`, `..._CLIENT_SECRET`, `..._INSTANCE`), all or none. A partial set refuses
startup ([main.ts][gateway-main]). With none set, nothing changes. The legacy
OIDC configuration and its binding stay required in both modes.

A JWT-shaped bearer is treated as an issuer token on the routes that take a
bearer: Chat on both paths, `GET /v1/models`, the two Messages endpoints
(`/v1/messages` and `/v1/messages/count_tokens`; each also takes the token in
`x-api-key`, and if both headers are present they must match) and `/mcp`. The
console's `/manage/*` routes take only the Gateway's own cookie session, never
a bearer ([issuer-tokens.ts][issuer-tokens], [README][gateway-readme]).

1. **Verify.** `jose`: EdDSA, the configured issuer exactly, zero clock
   tolerance, `exp` in the future, an audience containing the Gateway's, `azp`
   and `client_id` both equal to its client (the issuer requires `client_id`
   to be present but compares only `azp` and the audience), `instance` equal to
   the one it is bound to (*Open*), and string `sub`, `sid` and `jti`. A token
   without `sid` is refused as `issuer_token_invalid`.
   That is a refusal criterion, not proof that the token was a machine token.
2. **Select the org.** `x-stellarc-org` must match the issuer's own rule,
   `^[A-Za-z0-9_-]{1,64}$`, and is checked before any network call. Without
   the header the `orgs` snapshot must hold exactly one entry, as it does for a person
   with a permission of the App in one org only. On an org-scoped
   Chat path the path's org must equal the selected one.
3. **Decide.** Ask the live decision and require the action's permission. The
   reply's `subject` and `org` must equal the token's `sub` and the selected
   org. The Gateway keeps its machine token. From 30 s before the `exp` another is
   fetched, and the old one is used meanwhile until 5 s before; after that, or once
   it was refused, questions wait. Whoever needs a token joins the one fetch within
   its 3 s. It has no permit, goes on when they leave, and is one failure at the
   breaker however many decisions waited. If nobody did it is none, unless it
   brings another installation's token. While the old token works, at most one
   fetch starts every 3 s.
   Answers live in memory, matched by token (`jti`, `sub` and `sid` together)
   and org: up to 1,024 grants, even empty ones, each until the earlier of
   `expires_at` and 60 s after it arrived, and apart from them up to 1,024 of the
   user's own refusals (six named reasons) for 10 s. `not_a_member` is remembered
   for that org, the other five for the token in every org. An issuer fault is 503 `issuer_unavailable`, never
   the caller's 403, and is never cached. A 401 that is not about the user's
   token is about the Gateway's own machine token, which is dropped: at most two
   more attempts are made, within the same budget, each with a token another call
   has already cached or, failing that, a freshly fetched one. Two, because when a
   key is replaced at once the next token may have been signed with it as well.
   Token claims are never a fallback.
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

When the store's credential check fails on an issuer refusal, the denial is
recorded as an anonymous `call.deny` carrying the Gateway's own reason for it
(`issuer_token_invalid`, `issuer_decision_denied` or `issuer_unavailable`),
not the issuer's raw reason. A request that ended while the issuer was still
being asked is 408 and writes no audit row.

**Waiting on the issuer** ([issuer-tokens.ts][issuer-tokens]). Four issuer-wait
permits per Gateway instance, at most two of them for one verified person. More requests
may wait by joining a decision already in flight for the same token and org;
each still holds one of the eight request slots, of which one person has at
most four. A flight already started continues and can be joined. Each
issuer call: 3 s, at most 64 KiB, no redirects, bounded through the body. One
admission has 4 s in total, and a cancelled call's permit stays taken until
its transport has ended and any reply body has been cancelled, a reply whose
headers arrive late included. Static credentials never need a permit. That
separates them from a stalled issuer; it is not reserved HTTP capacity.

**The breaker** counts one verdict per issuer wait. Three failures open it for
5 s; then one request probes. A resolved decision resets the count: a grant,
or the user's own refusal, and also a grant that arrives already expired and
is treated as a refusal that is not cached. A JWKS reply does not, and a failed
JWKS fetch is one failure, if a decision waited for it. The breaker
refuses new issuer waits only: a call is served while it is open if its
verification needs no key fetch and its answer is already cached or a decision
for its key is already in flight, and such a call starts no wait. Questions for
names have places of their own and count for nothing here, but for an answer from
another installation, which counts whoever asked. After an outage they may
stay away until the next decision that isn't kept, a minute at most
([ADR 0021](0021-browser-sign-in.md) §5).

**Rechecks.** Every authorization after the admission asks the live decision
again, outside the admission lock and within the bounds above:

- a model call: before it is sent, before and after each streamed read, and
  before each output;
- run admission, and `count_tokens` before its send; it has no check after the
  reply;
- an MCP tool call: at its run admission; an integration read also before it
  is dispatched and before its output is released; a code-mode program before
  its output is released, for every scope its successful tool calls were read
  under.

Each re-ask verifies the token again, so a held stream that outlives the
token's `exp` is withheld. On a path that has an output check, a held result
is withheld when that check's answer is refused or unavailable. The direct
MCP status tool and `count_tokens` have no output check, so nothing of theirs
is withheld after their last one. The approved-write tool rechecks before it
claims a write, but it is a fixture seam: no production route mounts it.

**Model shares** ([model-shares.ts][model-shares]). `llm:stream` is the
caller's permission, not a property of a share. An issuer user may use any
share in the configured org and connection that is not revoked or expired and
has calls left; that includes a share issued to an agent. A running call
rechecks the exact share it reserved, for scope, expiry and revocation; it
needs no call left and is never moved to another share. Listing models and
`count_tokens` also need calls left where a share applies, without debiting
one, and admit no run. Every other principal must be an agent with a share
issued to it.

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
    signin[Sign-in page]
  end
  subgraph gw[App: Stellarc Gateway]
    admission[Admission and rechecks]
    console[Console: local session]
    policy[Policy, credentials, shares, runs, audit]
  end
  registry -->|orgs snapshot| issue
  registry -->|permissions now| decision
  browser -->|session cookie, authorize| issue
  browser -->|email and password| signin
  browser -->|legacy Zitadel login| console
  harness -->|user token or static credential| admission
  admission -->|JWKS, machine token, decision| auth
  admission -.->|activation check, not built| activation
  policy -.->|audit, not built| events
```

Solid lines are server-side paths in source; they do not show a browser signing
in at the issuer or a daemon receiving a token. Dotted lines are targets.

**Controls at each boundary**

| Boundary | What crosses it | Checked by | In source today |
|---|---|---|---|
| Browser → issuer | Sign-in form; session cookie on the `/v1` management routes and on `get-session`; `authorize` | Issuer: exact request origin on every route. Sign-in: exact `Origin`, a signed authorize request, three fields only. `/v1` session routes and `get-session`: `Sec-Fetch-Site: same-origin`. On the `/v1` ones also a banned-user refusal and an exact `Origin` for mutations. `authorize`: a page load, then Better Auth's own checks. | Built, fixture-only: email and password sign-in. Sign-out goes through an App (ADR 0021 §4). |
| App → issuer, machine | Client-credentials token | Issuer: signature, `sub` is the calling client, no `sid`, the App's own audience | Built |
| App → issuer, decision | The user's token or a session key, and an org | Issuer: same client (and audience, for a token), live session row, not banned, member, permissions now | Built |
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
| Authority read from token claims | A token outlives its session by up to its App's token lifetime (5 minutes by default, an hour at most) and its `orgs` is a snapshot. The live decision is the authority. |
| Refresh tokens for v1 | Every user grant ends with its 8-hour session. Revisit when a client must run longer without a sign-in. |
| Consent for provisioned Apps | First-party Apps are provisioned by the platform owner. Consent returns with third-party Apps (ADR 0015 step 5). |
| Dynamic client registration | Only the platform owner may create a client. |
| Overwriting the Zitadel issuer and client pin | Durable authority is bound to issuer and subject. The pin is never rewritten to match configuration. |
| Copying noovoleum-auth code | Company code. Concepts only. |

## Open

Each item ends with what it blocks or gates.

- **Sign-out, consent and the page's approval.** Built: the sign-in page,
  email and password on the issuer's own origin (*§10*), with the full
  authorization code + PKCE flow proven in the fixture. An App can sign a
  person out, and the server does ([ADR 0021](0021-browser-sign-in.md) §4). Open:
  there is no consent page (first-party Apps skip it); the page is unstyled, and its look
  is still the operator's to approve. Passkeys later. **Blocks nothing yet.**
- **Bootstrap, the rest.** Built: the owner migrate CLI creates the first
  owner only, in one locked transaction: the pin, the platform org if
  missing, a new user with a password credential, held to the rule for any new
  password (password on stdin), and its `owner` membership, audited as
  `owner.bootstrap`. All configuration is validated before any table is
  created: the runtime role must exist, not be `public` or a `pg_` role, and
  be privileged neither itself nor through nested membership (superuser,
  BYPASSRLS, CREATEROLE, CREATEDB, REPLICATION); the owner email follows the sign-in page's own rule,
  stored lowercased; the password has no line breaks. A
  second owner (roles parsed as the issuer parses them), another org than the
  pinned one and an existing user are refused with nothing written. No public
  registration.

  Everybody else comes in by an invitation ([invitations.ts][invitations],
  [README][auth-readme], *Invitations*), or from a file that the owner imports
  ([imports.ts][imports], *Import*). An invitation is no authority: whether whoever
  made it may do so is asked again when it is accepted. **Changed:** the runtime role
  could not write `account`; now it may add people and passwords, for an org's first owner
  who has no account, and change a password that is there (`password`, `updatedAt`), but no other column. It may also ban
  a person and let them back (`banned`, `banReason`), and delete one: blank their `user` row and delete their `account`. It
  still may not write `role` or `banExpires`, nor delete a `user` row. That it writes a name or an address only to blank it,
  and an import link's `written` only to empty it, both for somebody who is deleted, is how the service behaves, not a limit
  of the database. An account for anybody else comes
  from the owner's import (*Import*), or waits for mail, because a link that its maker hands on proves no address. And one
  confidential client with an exact callback still
  comes from the fixture and store calls. **Changed by [ADR 0020][adr0020]:** the
  client secret is shown once, in the browser of the signed-in platform owner who
  asked for it. This said never to a browser. It still never goes to a terminal or a log.
  **Blocks step 4.**
- **Agents and delegation at the token layer** ([#314][delegate]). Not built
  ([gap table][gap]). The authority contract comes before a wire protocol:
  - An agent acts only if it is independently authenticated and holds an
    explicit delegation, bound to that agent, the delegating user, the org,
    the audience, the resource, the action and the expiry.
  - A call is allowed only if it is inside the delegation and the human's
    current rights, the agent's own rights and the org's policy for the App
    each allow it. When current authority cannot be established, the call is
    refused.
  - A delegation narrows only and dies with any revoked ancestor. Every call
    audits actor, subject, grant and run.

  The local `gw_delegation` rows have the first shape, but they are reread from
  the Gateway's store, not asked of the human's live grant. Whether the wire is
  RFC 8693 token exchange, and whether to adopt the Agent Auth Protocol, is
  decided by a reviewed spike. Subdelegation is not a prerequisite.
  **Blocks step 5.**
- **The issuer is pinned; the ids of its people are not.** A check at startup alone
  cannot tell a replaced issuer database from a continuing one while the Gateway
  runs, so both are built, for the Gateway and the server alike:
  - The issuer has a stable instance id, created with its identity data,
    published in its metadata, signed into every access token and named in the
    replies an App relies on. A restore from the issuer's own backup keeps the id; a
    replacement of the identity data gets a new one. Its database belongs to one
    origin and is refused at any other ([README][auth-readme], *Registry*). A restored
    dump is noticed and refused until its owner has ended what must not come back
    ([README][auth-readme], *Backup and restore*); a disk snapshot is not noticed.
  - Each App's database is bound to one issuer origin, audience and instance id
    ([issuer-binding.ts][issuer-binding]), and a start with others is refused. The
    Gateway's is made by its owner and read-only for its runtime role. The server's
    login still owns its tables, so there it holds against a mistake only.
  - A person's token with another id is refused. A decision, a reply about a person or
    a new session, or the App's own token with another id is a failure of the issuer
    and drops every cached answer and that token at once.
  - Binding to another issuer is deliberate and names the row given up, so one
    permission is good for one change. The table is append-only: what was trusted, and
    since when, stays.

  Three things differ from what was proposed here:
  - **The client is not pinned.** An audience has one client, so it names nothing
    new, and a leaked client must be replaceable without the owner of the App's
    database.
  - **N is 60 seconds, and nothing re-reads the id.** Every cached answer arrived
    with its own proof and is used for at most 60 seconds, so a timer could only
    prove again what the next question proves anyway. A longer reuse is refused in
    code. After a same-origin replacement a cached grant ends within 60 seconds of its
    own answer; an outage ends it the same way.
  - A refusal carries no id. One from another issuer can only refuse.

  **Open: the principals.** An issuer principal's id derives from org and `sub` without
  the instance; the marker separates code paths, not identity namespaces. So the
  Gateway's rebind is refused while it has such rows. Principal ids and their stored
  subject have to include the instance. Existing `sa_` rows are then quarantined: they
  keep their history and authorize nothing until an audited, positively verified
  rebind, which says what moves with it: runs, delegations and the unique `subject`.

  **Open: fencing.** At a rebind all readers and writers from before it have to be
  stopped, and a rollback must never revive an old binding. Neither is enforced: a running
  Gateway or server compares the binding at its start only, a build from before the pin
  starts on the same database and compares nothing, and a restored backup of the App's
  database brings its old binding back. Until it is, the operator stops them all.

  **Gate: before any persistent or shared Gateway store accepts an issuer
  token. Step 4 runs on a disposable store.**
- **Kernel activation is not consulted.** Neither the issuer nor the Gateway
  reads it. The kernel's Gateway manifest asks for no capabilities, and its
  activation table has no enforced org mapping to the other stores. ADR 0015's
  step 2 is in-process dispatch and does not settle this. Ending the Gateway
  exception has three outcomes, and only the third ends it:
  - **Activation enforced.** Canonical org and App ids across the three
    stores; a least-privilege kernel decision interface bound to org, App and
    operation, reached over the kernel's API and never by reading its tables;
    refusal when the kernel is unavailable; a stated freshness for switching
    an App off. The kernel's registry API today is an operator surface behind
    an all-org token ([packages/apps][packages-apps]), and an active row alone
    grants no operation; that token is never used for Gateway checks. Tests,
    each with the issuer's permission otherwise valid and for both issuer
    tokens and static credentials: active; a call allowed before a
    deactivation is denied within the stated bound; inactive from the start;
    active but capability missing; kernel unavailable; wrong org.
  - **Transit exception retained.** Activation is enforced and the direct
    `/mcp` route is recorded as still bypassing the kernel's transit. This is
    not the end of the Gateway exception.

  **Exception ended** is a third outcome, reached only when the direct `/mcp`
  route passes through the kernel's transit. **Blocks the end of the Gateway
  exception.**
- **Nothing proves that an org is the same one in two stores.** There is one rule for an
  org id, the issuer's: `[A-Za-z0-9_-]{1,64}`, matched whole and compared byte for byte
  ([identity.ts][core-auth-identity]). The issuer, the Gateway (its org-scoped Chat path,
  shares, tools and approvals) and the kernel's operator routes (Agents, [http.ts][agents-http],
  and the App registry; both took 128 characters before) all use it. The kernel's foundation
  `/shape` contract still accepts any nonempty string of at most 128 characters
  ([api.ts][contracts-api]), but the read (step 8) refuses an id the issuer cannot hold
  without asking it, and compares the rest as is. That is a convention, not proof that
  both name the same organization: nothing creates one from the other, and the kernel's
  rows are keyed by a plain `org` text. A **new** org still gets an id without capitals
  (32 lowercase hex digits; for a new platform org `[a-z0-9][a-z0-9-]{0,63}`; an import may
  bring an old one): the kernel's `organization` table has one row per slug whatever its
  case, so of two ids that differ only in case the second could not be stored there with
  its id as its slug. **Blocks the activation check and the rest of step 8.**
- **What a persistent deployment needs first.** The Gateway's owner migration
  adds the `origin` column; its 2 s lock timeout bounds taking the lock only,
  so run it in a quiet window. The issuer proves at every start that its
  runtime role can sign with the provisioned key and only read it (§8). That the
  Gateway verifies the result must be shown on the deployment itself, by one call
  with a real user token: a `jwks` row, or a successful read of the public JWKS,
  is not that proof. **Gate: before persistent use.**
- **Persistence.** The tables are numbered SQL steps that run once, and the
  queries plain SQL through Effect's client ([README][auth-readme]). The operator
  ended the Drizzle rule on 2026-12-25 ([ADR 0022][adr0022]), so the gate that
  asked them to confirm an exception is closed.
- **Gateway console management through the issuer.** An issuer token cannot
  carry `manage`, so a console that signs in at the issuer needs a reviewed
  contract first. It must name who grants and revokes org-bound management
  authority, how the Gateway binds an issuer login to a local operator, and
  when an existing console session loses access. **Blocks step 6.**
- **Static credentials and the Zitadel-client login** stay, and are retired
  under separate gates (*Sequence*, step 6). **Blocks nothing by itself.**
- **Migration of existing users** ([#15][t1]) and of the
  Gateway's Zitadel binding, including what happens to existing `local`
  principals. Built: an import of people, orgs, role names and Better Auth's own
  password hashes from a file ([README][auth-readme], *Import*); who has none that can be checked gets a
  temporary one from a platform owner. Open: writing that
  file from the server's own data, and passwords of another format. Sessions are never
  carried over: everybody signs in again. **Blocks step 6.**
- **Federated sign-in.** Upstream identity providers as connections at the
  issuer; `accountLinking` is off today. Needs a reviewed linking contract: a
  verified upstream issuer and subject bind to one existing Stellarc user;
  unlinked or conflicting identities are refused; an upstream role claim
  grants nothing. **Blocks step 7 only. It does not wait for the Zitadel
  retirement.**
- **Signing keys and client secrets.** Built: the owner's commands turn the Ed25519 key
  over with a day's notice, or replace it at once after a leak, and change
  `STELLARC_AUTH_SECRET` without signing anybody out. That secret now opens an inner one in the database, which encrypts the
  private keys and keys the hashes of client secrets ([README][auth-readme], *Keys* and *The
  instance secret*), and opening a restored backup makes a new signing key. So the gate that
  asked for a rotation and a recovery is met. Open: a copy of the database together with its
  secret keeps the inner one, and no command makes that copy useless yet. The Gateway's own
  secrets (`packages/core-auth`) are not part of this.
- **Abuse controls.** Strangers cannot use up the places of Apps and of people who
  are signed in ([README][auth-readme], *Limits*). The client address behind the ingress is not
  detected, so nothing is limited per address. Better Auth's own limiter is off:
  it reads `x-forwarded-for`, and without that header everybody shares one count.
  **Gate: public rollout.**
- **Limits on Cloudflare Workers.** They were built and tested on one Bun process.
  A Worker stops a request's work when its client leaves or its answer is sent, so a
  place may never come back, a shared read may never end, and a background read may be
  cut off. Every isolate also counts for itself. The Worker entry must keep both the
  request and the background reads alive (`ctx.waitUntil`), and a check there must show
  it. The same holds for the Gateway and the servers, whose client for Stellarc Auth
  ([issuer-tokens.ts][issuer-tokens]) shares its fetches too. Nobody joins one of the
  App's own token after its 3 s, so one that was cut off holds up nobody for longer.
  **Gate: running Stellarc Auth, the Gateway or a server on Workers.**
- **Account recovery.** Built for a platform owner: whoever has the database
  owner's login makes one named person an owner who can sign in
  ([recover-owner.ts][recover-owner], [README][auth-readme], *A locked-out owner*);
  and a platform owner gives somebody a temporary password, which only opens the page
  that asks for another ([README][auth-readme], *Passwords*). There is no way over the
  network for the first, on purpose, and the migration makes the first owner only.
  Open: everybody else's forgotten password. **Gate: public rollout.** MFA and passkeys are
  deferred until a named rollout requires them.
- **One schema for every org** in the issuer's database and in the Gateway's.
  Charter D9's schema-per-org default is written for SaaS tenant data, and
  [ADR 0022][adr0022-d9] leaves an App's internal layout open. Whether D9
  reaches these stores is undecided. **Blocks nothing until a multi-tenant
  deployment is planned.**
- **Revocation and introspection endpoints.** Sign-out ends authority at the
  decision, but a token still verifies until `exp`. **Blocks nothing; revisit
  when a named rollout requires them.**
- **Issuer per hosting mode, and federation between installations.**
  **Deferred; blocks nothing.**
- **Research.** [#311][t311]: a fixture-scoped note read from the pinned
  `@better-auth/oauth-provider` 1.7.28 package source exists as retained
  review evidence, outside the repo; token exchange, DPoP, device flow and
  agent-auth are open and belong to the delegation spike. [#312][t312]: the
  capability matrix is not delivered. **Blocks nothing.**

## Sequence

1. **Issuer and App registry, fixture-only.** Built: [#414][s1],
   `apps/stellarc-auth`.
2. **The Gateway accepts issuer tokens** beside its static credentials. Built:
   [#419][s2].
3. **Hardening and live rechecks.** Built: [#421][s3].
4. **One human, end to end, on disposable stores.** The sign-in page and the
   owner bootstrap exist (fixture-only); still needed: the rest of the
   bootstrap and the page's approval. In a real browser, same-origin:
   sign in at the issuer (authorization code + PKCE), then sign out, and the
   session ends. With the token, one Gateway operation that audits every
   call: the MCP tool `stellarc_status` (`stellarc.status` in code mode),
   audited under the `sa_` principal. Refusals, each asserting its reason and
   that no run exists:
   - a signed-in member of the org with no grant, the org named in
     `x-stellarc-org`: the issuer answers 200 with an empty permission list
     and the Gateway refuses with `scope_denied`;
   - a token minted for another App, which has both another audience and
     another client. Provisioning allows one client per audience, so this case
     stops at the audience check; the audience check and the client check are
     therefore each proven against the Gateway's verifier with the other
     binding left valid;
   - after sign-out, with the JWT otherwise still valid: the issuer answers
     `session_not_live` and the Gateway `issuer_decision_denied`, at the first
     check that needs a fresh answer, with the Gateway's cache expired or
     reset.

   A read such as `/v1/models` audits no success and proves less.
5. **An agent on a human's behalf**, on disposable stores or after the
   persistent gate: one read-only Gateway operation inside its delegation,
   audited as actor, subject, grant and run. Refusals in the same step, each
   varying one thing only, with an attributed denial and no run or effect: no
   delegation, with the agent's own rights sufficient on their own; a call
   inside the human's rights and the agent's rights but outside the
   delegation, with every other permission valid; a delegation wider than the
   human's current rights, with the delegation and every other permission
   valid; a revoked delegation, including through an ancestor. Needs step 4.
6. **The Gateway console signs in at the issuer**, after the
   persistent-readiness items and the management contract. It proves: a new
   console session; one operator action allowed for an operator and refused
   for an ordinary user; an existing console session losing access on the
   contract's schedule; every retained management path read back through the
   replacement; boot with the legacy Zitadel configuration removed; and a
   rehearsed rollback with the old binding intact. The Zitadel-client login
   stops only after a soak and the operator's go; one positive mutation is a
   tracer, not proof of parity. Static credentials are retired separately:
   each only after the machine path that used it passes under its real caller
   and the operator approves.
7. **Federated sign-in**, under the linking contract: one upstream identity
   provider as a sign-in connection; one login bound to an existing Stellarc
   user; unlinked and conflicting identities refused; no right gained from an
   upstream claim. It does not wait for step 6.
8. **The kernel under the same authority**, a tracer and not a retirement of
   the shared operator token. A kernel verifier, then route-specific
   authorization on both ingress paths: one domain read on the foundation API,
   whose domain authorization refuses everything unless an issuer is configured
   ([authz.ts][domain-authz]; `/health` does not consult it), and one Agents
   operation, which takes the all-org operator token today. Each is refused
   for the wrong org or audience with otherwise valid credentials. Where an
   operation needs an activation check, that check is a prerequisite of this
   step: nothing checks activation at dispatch today
   ([packages/apps][packages-apps]). Node credentials and the legacy Kaneo
   mount stay out. Needs the org id mapping.

   **Built, off by default, for disposable data only:** the foundation read
   (`/orgs/:org/v1/shape`). The kernel is the App `kernel` and needs
   `kernel:shape:read`. It shares the Gateway's verifier
   ([issuer-tokens.ts][issuer-tokens]) and takes the org from the path. Five
   variables switch it on, all or none: `KERNEL_STELLARC_AUTH_ORIGIN`,
   `..._AUDIENCE`, `..._CLIENT_ID`, `..._CLIENT_SECRET` and `..._INSTANCE`. With none,
   every domain request is refused as before. With a sixth, `KERNEL_ORIGIN` (the exact
   https address browsers use), people can also sign in from a browser at that
   address, and this read accepts their cookie ([ADR 0021](0021-browser-sign-in.md)).
   The App `kernel` then needs app sessions on, and `<KERNEL_ORIGIN>/auth/callback`
   as a redirect address.

   - **When a change takes effect:** as for the Gateway (§10). An answer is reused
     for up to 60 s, so a removed person can read for that long. A live read
     checks again before it delivers, under the same rule.
   - **What it keeps:** no durable principal is created. Answers are cached in
     memory, and the person's `sub` goes into the request's trace.
   - **Before persistent data:** the issuer pin and one org identity (*Open*; the
     pin's gate is written for the Gateway's store and holds for the kernel too), a
     durable record of who read what, and a database role that cannot change the
     schema.
   - **Limits:** the kernel queues for the issuer, and bounds what one person may
     ask, read and keep in memory ([ADR 0021](0021-browser-sign-in.md) §5). A read
     handle belongs to the sign-in that got it.
   - **Still to do:** the Agents operation.

## Consequences

- A login is not app access, and app activation is not login. They are two
  decisions in two stores, and neither implies the other.
- A revocation has no exact time to effect. Every decision the issuer reads
  after a change sees it; a check made after the change may still land on an
  answer requested before it, usable until the earlier of `expires_at` and
  60 seconds after that answer arrived. Output already authorized is not
  recalled.
- The Gateway exception in ADR 0015 §6 is narrower: an issuer token's calls are
  decided against the issuer's grants. It ends under its own gate (*Open*),
  not with the Zitadel retirement.
- ADR 0015's rule that switching an App off "takes effect on its next call"
  does not hold for issuer tokens (*Open*).
- Nothing deploys from this ADR. The live Gateway keeps its Zitadel login and
  its static credentials.
- The map's tickets, each read by title and body on 2026-12-06 and not
  reconciled with its author:
  - [#313][t313], issuer and tenancy: partly decided. One issuer per
    installation with org rows (§8); upstream providers only as sign-in
    connections (decision 1, not built). Open: tenancy under D9, hosting
    modes. The pin question is an *Open* item here.
  - [#315][t315], token contents against live checks: partly decided. What a
    token carries, what is checked live, when a change takes effect, and no
    refresh tokens (§10, §11). Not addressed: the mapping from charter
    capabilities to permission names, and where tool-approval flows plug in.
    Sign-out: ADR 0021 §4.
  - [#316][t316], relying-party integration: answered for first-party Apps
    only (§9 to §11): admin-created clients, OIDC and OAuth authorization-server
    metadata, JWKS. Not decided: third-party Apps, MCP servers as protected
    resources, dynamic registration, client metadata, protected-resource
    metadata, an SDK.
  - [#314][delegate]: direction (decision 4) and a proposed authority
    contract; agent credentials, the wire protocol and budgets await the
    spike.
  - [#311][t311]: partly answered by a fixture-scoped research note kept
    outside the repo; the rest is open.
  - [#312][t312]: not delivered.
  - [#317][t317]: this ADR and its reviews. The ticket also asks for
    tracer-bullet tickets, with one first slice that combines a human sign-in
    and an agent's delegated call; steps 4 and 5 split that slice in two. It
    closes when the ADR is merged and those tickets are filed and reviewed,
    and when [#68][a6], [#15][t1] and [#31][t1a] are re-pointed here.

## Evidence

The contract above is the source on `effect/v4` at `92718f9d`, read for this
ADR. The runtime evidence is fixture-only and was not re-run for this ADR;
the counts are each slice's own report in its PR.

- S1 ([#414][s1]): 18 check groups; 21 issuer cases. One case starts the real
  entry point on a loopback socket and stops it on SIGTERM.
- S2 ([#419][s2]): 19 check groups; 30 cases in the Gateway issuer group.
- S3 ([#421][s3]): 19 check groups; 314 passing check lines, 60 of them
  Gateway issuer cases.
- Sign-in (`feat/auth-issuer-s2-signin`): the issuer check gains eleven
  collected cases: the first-owner-only CLI bootstrap on a fresh database,
  then the browser flow over the issuer's handler — sign-in page, wrong
  password, origin and signed-request refusals, malformed input, rate limits,
  closed sign-up, the 8 h session, a code exchanged for a 5 min token whose
  `sid` is that session, PKCE and banned users.

In the Gateway's issuer fixture, issuer and Gateway share one Bun process and
separate databases in one PostgreSQL 16 cluster (16.15 in the reported runs).
The Gateway reaches the issuer through an injected `fetch`, not a socket. A
user gets a session from a fixture-only endpoint on the issuer instance; the
flow runs authorization code + PKCE for the provisioned Gateway client; the
Gateway verifies the token, asks the live decision and serves a streamed
Messages call, audited under the `sa_` principal. The session-end case deletes
the session row, resets the Gateway's caches, and is refused at the next
decision.

As each PR reports it, the slice had an independent review from another model
family than its builder. S3 took four review rounds: the first raised three
Majors, the second and third one each (a late reply accepted after a cut, then
permit custody through response cleanup), and the fourth cleared it.

Not verified: the issuer and the Gateway talking over a real socket or TLS,
behavior under load, a production-sized migration, a human signing in in a
real browser (the fixture posts the form through the issuer's handler), and
anything deployed.

## Review

| Round | Reviewer | Head | Verdict | Report |
|---|---|---|---|---|
| R1 | GPT (`custom:9router:gpt`), read-only | `88ac2bd2` | Approve with fixes: 8 must, 8 should | [Verbatim report][r1] |
| R2 | GPT, read-only, delta | `f5e04a0a` | Approve with fixes, do not merge as written: 5 must, 2 should; of R1, 1 closed and 15 partial | [Verbatim report][r2] |
| R3 | GPT, read-only, closure | `58feb3e1` | Approve with fixes, do not merge as written: 1 must, 2 should; of the 23 earlier items, 7 closed and 16 not | [Verbatim report][r3] |
| R4 | GPT, read-only, closure | `a938b99a` | Approve with fixes, do not merge as written: 2 must, 1 should; of 19 tracked items, 16 closed and 3 not; no new findings | [Verbatim report][r4] |
| R5 | GPT, read-only, closure | `a55751d6` | Approve, merge as proposed: of the 3 items left by R4, 3 closed and 0 not; no new findings | [Verbatim report][r5] |

Where each finding is addressed in this revision. Addressed is the author's
claim; whether it is closed is the reviewer's to judge.

| Finding | Where it is addressed |
|---|---|
| R1 M1 and R2-M4, revocation timing | §10 *When a change takes effect*; Consequences |
| R1 M2 and R2-M1, the issuer pin | *Open*: the pin |
| R1 M3, ADR 0015 tokens and controls | Header; the token-analogues paragraph of §10 |
| R1 M4, R2-M3 and R3 S2, activation, org ids and step 8 | *Open*: two items; step 8 |
| R1 M5, R3 M1 and R3 S1, ADR 0016, startup checks and key proof | Header; §8; *Open*: persistent deployment |
| R1 M6 and R2-M5, bootstrap and step 4 | *Open*: bootstrap; step 4 |
| R1 M7, console management and retirement | *Open*: console management; step 6 |
| R1 M8 and R2-M2, delegation | *Open*: delegation; step 5 |
| R1 S1, wire shapes | Glossary; §9; §10; §11 step 1 |
| R1 S2, registry contract | §9 |
| R1 S3, allowlist, diagram and control rows | End of §10; §12 |
| R1 S4, verification and caches | §11 steps 1 to 3 |
| R1 S5, permits and breaker | §11 |
| R1 S6, first write, denials and rechecks | §11 step 4; *Rechecks* |
| R1 S7, model shares | §11 |
| R1 S8, R2-S1 and R2-S2, steps, dispositions and bookkeeping | *Open* gates; *Sequence*; Consequences; Evidence |

[map]: https://github.com/NevrLabs/stellarc/issues/309
[delegate]: https://github.com/NevrLabs/stellarc/issues/314
[t311]: https://github.com/NevrLabs/stellarc/issues/311
[t312]: https://github.com/NevrLabs/stellarc/issues/312
[t313]: https://github.com/NevrLabs/stellarc/issues/313
[t315]: https://github.com/NevrLabs/stellarc/issues/315
[t316]: https://github.com/NevrLabs/stellarc/issues/316
[t317]: https://github.com/NevrLabs/stellarc/issues/317
[s1]: https://github.com/NevrLabs/stellarc/pull/414
[s2]: https://github.com/NevrLabs/stellarc/pull/419
[s3]: https://github.com/NevrLabs/stellarc/pull/421
[a6]: https://github.com/NevrLabs/stellarc/issues/68
[t1]: https://github.com/NevrLabs/stellarc/issues/15
[t1a]: https://github.com/NevrLabs/stellarc/issues/31
[r1]: https://github.com/NevrLabs/stellarc/pull/441#issuecomment-7461323137
[r2]: https://github.com/NevrLabs/stellarc/pull/441#issuecomment-7463518166
[r3]: https://github.com/NevrLabs/stellarc/pull/441#issuecomment-7465806025
[r4]: https://github.com/NevrLabs/stellarc/pull/441#issuecomment-7470413007
[r5]: https://github.com/NevrLabs/stellarc/pull/441#issuecomment-7483829747
[apps]: ../../apps/stellarc-auth/src/apps.ts
[catalog]: ../../apps/stellarc-auth/src/catalog.ts
[area]: ../../apps/stellarc-auth/src/area.ts
[orgs]: ../../apps/stellarc-auth/src/orgs.ts
[roles]: ../../apps/stellarc-auth/src/roles.ts
[members]: ../../apps/stellarc-auth/src/members.ts
[imports]: ../../apps/stellarc-auth/src/imports.ts
[recover-owner]: ../../apps/stellarc-auth/src/recover-owner.ts
[invitations]: ../../apps/stellarc-auth/src/invitations.ts
[platform]: ../../apps/stellarc-auth/src/platform.ts
[decisions]: ../../apps/stellarc-auth/src/decisions.ts
[sign-in]: ../../apps/stellarc-auth/src/sign-in.ts
[issuer]: ../../apps/stellarc-auth/src/issuer.ts
[auth-keys]: ../../apps/stellarc-auth/src/keys.ts
[auth-main]: ../../apps/stellarc-auth/src/main.ts
[auth-migrate]: ../../apps/stellarc-auth/src/migrate.ts
[auth-readme]: ../../apps/stellarc-auth/README.md
[issuer-binding]: ../../packages/core-auth/src/issuer-binding.ts
[core-auth-identity]: ../../packages/core-auth/src/identity.ts
[issuer-tokens]: ../../packages/core-auth/src/issuer-tokens.ts
[gateway-main]: ../../apps/stellarc-gateway/src/main.ts
[gateway-readme]: ../../apps/stellarc-gateway/README.md
[store]: ../../packages/core-auth/src/store.ts
[core-auth-auth]: ../../packages/core-auth/src/auth.ts
[core-auth-database]: ../../packages/core-auth/src/database.ts
[packages-apps]: ../../packages/apps/src/index.ts
[agents-http]: ../../packages/agents/src/http.ts
[contracts-api]: ../../packages/contracts/src/api.ts
[domain-authz]: ../../packages/domain/src/authz.ts
[model-shares]: ../../apps/llmgw/src/model-shares.ts
[adr0015]: 0015-apps-clients-and-arclet.md
[adr0020]: 0020-who-may-add-apps.md
[adr0022]: 0022-plain-sql-through-effect.md
[adr0022-d9]: 0022-plain-sql-through-effect.md#what-stays-from-adr-0016
[charter]: ../v2-charter.md
[gap]: ../spikes/auth-llmgw-agent-auth.md
