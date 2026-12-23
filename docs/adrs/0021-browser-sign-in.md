# ADR 0021: Signing in from a browser — the server keeps the proof, the browser keeps a cookie

Status: **proposed**. Nothing here is built. Library behaviour is read from the
source of the pinned `@better-auth/oauth-provider` 1.7.31; slice 1 proves it.

[ADR 0018][adr0018] step 8 lets the kernel accept a Stellarc Auth user token. That
token lasts 5 minutes and there are no refresh tokens, so a browser would be
signed out every 5 minutes. This ADR says how a person stays signed in, how they
sign out, and what has to be limited first.

How this relates to ADR 0018:

- **Amends §10.** The live decision also accepts an ID token, from the App it was
  issued to (§2). One Better Auth route, `end-session`, is added to the allowlist (§4).
- **Answers** the sign-out part of *Open*, and step 8's "before browsers use it".
- **Leaves alone** the 8-hour session, the 5-minute access token, "no refresh
  tokens", and the rule that an ID token is not a credential for an App's API.

## Terms

| Term | Meaning |
|---|---|
| **session** | The person's sign-in at Stellarc Auth: one database row there, 8 hours, never extended. |
| **ID token** | A signed statement from Stellarc Auth: this person signed in to this App, in this session. |
| **server** | The kernel, `apps/stellarc-api`. |

## Decisions

### 1. The browser gets a cookie and never a token

The web app and the server's API share one origin. The server is the OAuth client:

- `GET /auth/sign-in` sends the browser to Stellarc Auth with PKCE, `state` and
  `nonce`, asking only for `openid`. Those three values and the page to return to
  wait in a 10-minute cookie. The page must be a path on this origin; anything
  else becomes `/`.
- `GET /auth/callback` checks `state`, exchanges the code, and checks the ID
  token's signature, issuer, audience, expiry and `nonce`. It keeps the ID token
  and throws the access token away.
- The ID token goes into the cookie `__Host-stellarc`: encrypted and authenticated
  (AES-256-GCM, with a key derived from the server's client secret), `HttpOnly`,
  `Secure`, `SameSite=Lax`, 8 hours.

The server stores nothing, so a restart signs nobody out. Replacing the client
secret signs everybody out of this server.

### 2. Each check asks about the session, not about a token's age

`POST /v1/decisions/authorization` takes either `token`, as today, or `id_token`;
both or neither is refused. For an ID token Stellarc Auth:

1. authenticates the calling App by its machine token, as today;
2. checks the signature and issuer, that `aud` is exactly that App's client, and
   that `sub` and `sid` are present. **Its `exp` is not checked**: it says how
   fresh the sign-in was, and the session row says whether it still stands;
3. reads the session, ban, membership and permissions in one snapshot, as today.

The answer's `expires_at` is the session's end. The server reuses an answer for at
most 60 seconds, as today, matched by person, session and org.

An expired ID token is therefore useful only to the App it names, holding its own
secret, while the session is live. The server never accepts one from a client: not
in a header, not in a body, only out of its own cookie.

`POST /v1/decisions/orgs` takes an `id_token` the same way and returns the id and
name of each org the person belongs to, for the org switcher. Both uses are for
platform Apps. Outside apps ([ADR 0020][adr0020]) must not learn a person's other
orgs, so they get neither.

### 3. When the cookie counts

- Only when the browser says the request is `Sec-Fetch-Site: same-origin`. A
  missing or different value is refused, reads included. This also refuses other
  hosts under the same domain, which `SameSite` lets through.
- A request that changes something also needs the exact `Origin`.
- A request with both the cookie and an `Authorization` header is refused.
- The server sends no CORS headers on these routes, and its pages cannot be framed.

### 4. Signing out ends the session everywhere

`POST /auth/sign-out` clears the cookie, forgets this server's saved answers for
the session, and asks Stellarc Auth to end it: a server-to-server `POST
/api/auth/oauth2/end-session` with the ID token as the hint. Only `POST` is
mounted, so no ID token is put in a URL.

- The session ends for every App, not just this one. Each stops within 60 seconds.
- If Stellarc Auth does not confirm, the person is told they are signed out here but
  perhaps not elsewhere. It is never reported as done.

A person who is removed or banned loses access within 60 seconds, as today.

### 5. Limits before a browser uses it

| What | Today | Starting limit | Over the limit |
|---|---|---|---|
| Questions waiting on Stellarc Auth | 4 per server, no queue | 16 at once, 64 queued, 2 per person | Queued within the 4-second budget, then 503 |
| Snapshots in memory | Unlimited, 5 minutes each | 4 per person, 256 in all | The oldest is dropped; that client starts over |
| Live reads | Unlimited, each asking the database 10 times a second | 6 per person, one shared poll per org | 429 |

A read handle is tied to the person as well as the org. The Gateway keeps its own
limit of 4. The numbers are guesses until slice 3 measures them.

## How it fits together

```mermaid
flowchart LR
  browser[Browser]
  subgraph server["Server (kernel)"]
    auth["/auth routes"]
    check["Cookie check<br/>same-origin only"]
    data[Org data routes]
  end
  subgraph issuer["Stellarc Auth"]
    signin[Sign-in page, code]
    live[Live decision]
    ended[End session]
    row[(session)]
  end
  browser -->|redirect| signin
  signin -->|code| browser
  browser -->|code, state| auth
  auth -->|code, PKCE, client secret| signin
  auth -->|sealed cookie| browser
  browser -->|cookie, org in the path| check
  check -->|machine token, ID token, org| live
  live --> row
  check -->|permitted| data
  auth -->|ID token| ended
  ended --> row
```

| Boundary | What crosses it | Checked by |
|---|---|---|
| Browser → Stellarc Auth | Email, password | Stellarc Auth, as today |
| Browser → `/auth/callback` | Code, `state` | Server: `state` against the waiting cookie, then PKCE and `nonce` |
| Browser → data route | Sealed cookie, org | Server: §3, the seal, then the live decision for that org |
| Server → Stellarc Auth | Machine token, ID token, org | Stellarc Auth: §2 |

## Threats and answers

| Threat | Answer | Where |
|---|---|---|
| A script injected into the page steals the sign-in | It cannot read the cookie. It can act as the person while the page is open. | §1 |
| A copied cookie | Works until the session ends, at most 8 hours; signing out kills it within 60 seconds. Not tied to a device. | §1, §4 |
| Another site, or another host under the same domain, makes the browser send a request | Refused unless `same-origin` | §3 |
| An attacker signs the victim in as the attacker | `state` and `nonce` belong to the browser that started | §1 |
| A sign-in link that leads to another site | Only a path on this origin | §1 |
| An ID token found in a log | Useless without that App's secret, except to sign the person out | §2, §4 |
| One App uses another App's ID token | `aud` must be the caller's own client | §2 |
| A leaked client secret | Opens and forges the cookie's seal, but not an ID token, which Stellarc Auth signs. Replace the secret. | §1, §2 |
| One person uses up the server | Limits per person | §5 |

## Rejected

| Option | Why not |
|---|---|
| Refresh tokens | The library issues one only with `offline_access`, and such a token outlives sign-out. Using one twice deletes all of that person's refresh tokens for the App, so one lost reply signs them out on every device. |
| Tokens in the page's JavaScript | Any injected script could take them away. |
| A hidden page that signs in again every 5 minutes | Depends on third-party cookie rules that differ per browser, and still puts tokens in the page. |
| An access token that lasts 8 hours | It would also last 8 hours wherever else it is used. |
| A session table in the server | A second copy of "is this person signed in", to keep in step with the first. |
| Sharing Stellarc Auth's cookie | It would have to be readable by every host under the domain. |

## Open

- **Desktop and mobile.** The desktop app loads its pages from disk, so it has no
  shared origin and this cookie does not work there. It needs its own sign-in
  through the system browser. **Blocks sign-in in those apps.**
- **Several servers.** In a browser each server is its own address with its own
  cookie, so choosing another server opens that address. **Blocks nothing.**
- **Where the server runs**, and what serves the web app beside it. Redirects must
  be HTTPS, local development included. **Blocks deployment, not building.**
- **ADR 0018's gates for persistent data** stay: the issuer pin, one org identity, a
  record of who read what, and a narrower database role. **Block real data.**

## Sequence

Each slice is reviewed separately, once for consistency and once for ways around
it. A slice that says "refuses" ships with a test that fails when the check is
removed.

1. **Stellarc Auth:** the ID token names the session (the library adds `sid` only for
   clients allowed to end sessions), decisions by ID token, the org list, and
   `end-session`. Refuses: another App's ID token; an access token sent as an ID
   token and the reverse; both or neither; a signed-out, expired or banned person;
   someone who is not a member. Proves: an ID token past its `exp` still works while
   the session lives.
2. **The server:** sign-in, callback, cookie and sign-out, and the one existing data
   route accepts the cookie. Refuses: a wrong `state` or `nonce`; a changed cookie;
   every other `Sec-Fetch-Site`; cookie and header together; a return address on
   another site.
3. **The limits of §5**, with measured numbers.
4. **`apps/web`** signs in and out for real and lists the person's own orgs, proven in
   a real browser against both servers on disposable data. The rest of the web app
   stays on sample data until its routes exist.

[adr0018]: 0018-stellarc-identity-provider.md
[adr0020]: 0020-who-may-add-apps.md
