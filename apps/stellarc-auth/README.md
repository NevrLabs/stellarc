# Stellarc Auth (issuer, slice S1)

Stellarc's own identity provider: a Better Auth issuer with a data-driven App
registry. Each app has an audience, a confidential OAuth client and a
permission catalog; access tokens carry per-org permissions, and a decisions
endpoint answers authorization live.

**S1 is fixture-only.** There is no sign-in or consent page and nothing is
deployed. The gateway's existing Zitadel-client login (`packages/core-auth`)
is unchanged: S1 does not touch it, and issuing a token never activates an
app in the kernel registry (`packages/apps`).

| File | Role |
|---|---|
| `src/issuer.ts` | Better Auth with `jwt`, `organization`, `oauthProvider` (and `admin` for the user ban model; its routes stay 404); JWKS; the route allowlist; token verification |
| `src/apps.ts` | The App registry tables and its store |
| `src/migrate.ts` | Owner-only migrate: tables, Better Auth schema, first signing key, platform pin, runtime grants |
| `src/main.ts` | Composition root: startup refusals, runtime privilege check, `/v1` routes |
| `src/issuer-check.ts` | The fixture check, on a disposable PostgreSQL cluster |

## Registry

| Table | Holds |
|---|---|
| `auth_app` | One row per app: id, audience, OAuth client id, manifest, version |
| `auth_permission` | The app's registered catalog, one `<app>:<resource>:<action>` per row |
| `auth_org_ceiling` | What an org may ever be granted. No rows means nothing |
| `auth_role_grant` | What a role name grants in an org; members hold role names in `member.role` |
| `auth_platform` | The platform org pin, written once |
| `auth_audit` | Append-only for the runtime role: provision, manifest, ceiling, role, every deny |

A permission is `<app>:<resource>:<action>` (for example `gateway:llm:stream`)
and its prefix must equal the app id. `auth`, `platform` and `system` are
reserved app ids.

Effective permissions for a user, an app audience and an org are
**role grants ∩ the app's catalog ∩ the org ceiling**.

## Tokens

| Token | Subject | Lifetime |
|---|---|---|
| Browser session | user | 8 h, fixed; reads never extend it |
| Access token (authorization code) | user, with `sid` | 5 min |
| Access token (client credentials) | the client itself, no `sid` | 5 min |
| ID token | user | 5 min |

There are no refresh tokens: `offline_access` is not offered, so every user
grant ends with its session (sign-out or 8 h). A client signs the user in
again after that.

An access token is a JWT signed with EdDSA and published at
`GET /api/auth/jwks`. Besides the standard claims it carries:

- `aud`: the app's audience. With the `openid` scope it is an array that also
  contains `<origin>/api/auth/oauth2/userinfo`.
- `azp` and `client_id`: the app's OAuth client.
- `orgs`: `[{ id, permissions }]` for orgs where the user has at least one
  effective permission. A user without membership gets `[]`.

ID token and userinfo carry identity only, never permissions. Client secrets
are shown once, at provisioning, and stored HMAC-keyed.

## Routes

Everything not listed here is 404, including Better Auth's sign-up, sign-in,
session JWT, client and resource management, dynamic client registration,
organization and admin routes.

| Route | Caller |
|---|---|
| `GET /.well-known/openid-configuration`, `GET /.well-known/oauth-authorization-server` | public |
| `GET /api/auth/jwks` | public |
| `GET /api/auth/get-session` | browser session |
| `GET /api/auth/oauth2/authorize` | browser session (redirects to `/v1/sign-in` without one: 404 in S1) |
| `POST /api/auth/oauth2/token` | OAuth client: `authorization_code` + PKCE, `client_credentials`; form body at most 16 KiB |
| `GET /api/auth/oauth2/userinfo` | user access token |
| `POST /v1/apps` | platform owner: `{ app, audience, redirects? }` → `{ app, audience, client_id, client_secret }` once |
| `GET /v1/apps` | platform owner |
| `PUT /v1/apps/:app/manifest` | the app's own client credentials token with `apps:register`; body `{ permissions, confirm_removals? }`, header `If-Match: "<version>"` or `*` |
| `PUT /v1/orgs/:org/ceiling` | platform owner: `{ permissions }` |
| `POST /v1/decisions/authorization` | an app's client credentials token; body `{ token, org }` → `{ subject, org, permissions, expires_at }` |

A platform owner is a member of the pinned platform org with the `owner`
role. Mutations that use a browser session also require a matching `Origin`
header.

The decisions endpoint accepts only a user token issued to the calling app's
own client and audience, with an unexpired live session and a user who is a
member of the org and not banned. Permissions are computed at call time, so a
ceiling or role change applies to the next call. Anything else is 401 or 403,
and every refusal is recorded.

Provisioned apps are first-party: the signed-in user is not asked to consent.
An app can request only its own audience; another app's audience is
`invalid_target`.

`/v1` bodies are JSON of at most 64 KiB, read under a 10 s deadline (408 on
expiry, 413 over the limit); at most 64 requests are in flight (429 beyond).

## Running

```
STELLARC_AUTH_OWNER_DATABASE_URL=... STELLARC_AUTH_ORIGIN=https://auth.example \
STELLARC_AUTH_SECRET=<32+ chars> STELLARC_AUTH_PLATFORM_ORG=<org id> \
STELLARC_AUTH_RUNTIME_ROLE=stellarc_auth_runtime bun src/migrate.ts

STELLARC_AUTH_ORIGIN=https://auth.example STELLARC_AUTH_SECRET=... \
STELLARC_AUTH_DATABASE_URL=postgres://stellarc_auth_runtime:...@db/stellarc bun src/main.ts
```

The service listens on `127.0.0.1:1439` (`STELLARC_AUTH_PORT`) behind a TLS
ingress that forwards to the pinned origin. It refuses to start with an http
origin (except loopback with `STELLARC_AUTH_LOOPBACK_DEV=1`), without a
pinned platform org, or on a database role that can create objects, reach the
owner role, or rewrite the audit trail, the platform pin or signing keys.

Role grants have no HTTP route in S1: `authApps(sql).setRoleGrants(actor, org,
role, permissions)` is the platform-owner store call.

## Not in S1

Sign-in and consent pages, and with them every way to create or authenticate
a user over HTTP (the fixture creates users through Better Auth's internal
adapter; a production bootstrap is S2 work). Also signing-key rotation, token
revocation and introspection endpoints, and client-IP detection behind a
proxy (Better Auth's rate limits key on the peer address unless
`advanced.ipAddress.ipAddressHeaders` names the ingress header).

## What the gateway needs (S2)

1. Verify the bearer against `GET <origin>/api/auth/jwks`: issuer is the
   auth origin, algorithm EdDSA, `aud` includes the gateway's audience, `azp`
   is the client id returned at provisioning.
2. Map it to a principal: `sub` is the user, `sid` the session, and `orgs`
   is a snapshot that may be stale.
3. For each call, `POST /v1/decisions/authorization` with the gateway's own
   client credentials token, the user's token and the org; require the
   action's permission in the returned list.

The bearer alone is not authorization. A verified token only says the issuer
signed it; it stays valid until `exp` (up to 5 minutes) after its session
ends or its user is banned, and its `orgs` is as old as the token. The
decision is what ends authority at once: it checks the session, the ban, the
membership and the permissions in force at call time, and `expires_at` bounds
how long the answer may be cached.
