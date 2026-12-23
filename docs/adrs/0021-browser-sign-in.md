# ADR 0021: Signing in from a browser — Stellarc Auth keeps the session, the browser keeps a key to it

Status: **proposed**. Nothing here is built.

[ADR 0018][adr0018] step 8 lets the kernel accept a Stellarc Auth user token. That
token lasts 5 minutes and there are no refresh tokens, so a browser would be
signed out every 5 minutes. This ADR says how a person stays signed in, how they
sign out, and what has to be limited first.

How this relates to earlier decisions:

- **Amends ADR 0018 §10.** Stellarc Auth gains app sessions and three routes for them
  (§2, §4), and its own cookie and browser checks get stricter (§3).
- **Answers** the sign-out part of ADR 0018's *Open*, step 8's "before browsers use
  it", and the session half of "how does the kernel know who a person is" in
  [ADR 0020][adr0020].
- **Leaves alone** the 8-hour session, token lifetimes, "no refresh tokens", the
  decision by user token that the Gateway uses, and ADR 0020's rule that publishing,
  handing over and switching off always ask for a new answer.

## Terms

| Term | Meaning |
|---|---|
| **session** | A person's sign-in at Stellarc Auth in one browser: one row there, 8 hours, never extended. |
| **app session** | Stellarc Auth's record that one App may ask about one session. It ends with the session. |
| **session key** | 32 random bytes that name an app session. Stellarc Auth stores only its hash. |
| **server** | The kernel, `apps/stellarc-api`. |

## Decisions

### 1. The browser gets a session key and never a token

The web app and the server's API share one origin, set in the server's
configuration (`KERNEL_ORIGIN`). A request for any other host is refused, and
redirects are built from that setting, never from the request.

- `GET /auth/sign-in` sends the browser to Stellarc Auth with `state` and PKCE
  (`S256`). Each attempt has its own 10-minute cookie, so two tabs can sign in at
  once; at most four are kept.
- `GET /auth/callback` needs the cookie of its own attempt and uses it up. It
  exchanges the code, opens an app session (§2) with the access token, and throws
  the token away. An error shows a fixed page, never text from the address.
- The page to return to starts with one `/`, has no backslash or control
  character, is at most 1,024 characters, is not under `/auth/`, and still has the
  server's origin once parsed as a URL. Anything else becomes `/`. It is checked
  when stored and when used.

The cookie `__Host-stellarc` holds the session key and the person's id, signed by
the server. The signature gives no access: it lets the server refuse made-up
cookies without asking Stellarc Auth. Both kinds of cookie are `__Host-`,
`HttpOnly`, `Secure` and `SameSite=Lax`, and each has its own signing key and
carries its own end time. The server stores nothing.

### 2. Stellarc Auth answers for an app session

All three routes need the App's machine token, are for platform Apps only, take at
most 64 KiB, and write every refusal to `auth_audit`.

| Route | What it does |
|---|---|
| `POST /v1/sessions` | Takes a user token, checked exactly as a decision checks it, expiry included. Returns a new session key, the person's id and when the session ends. |
| `POST /v1/decisions/authorization` | Takes `session` instead of `token`; both or neither is refused. The key must belong to the calling App. Session, ban, membership and permissions are read in one snapshot, as today. |
| `POST /v1/decisions/orgs` | Takes `session`. Returns the person's name and email, and the id and name of each org where they hold a permission in this App. The same snapshot and checks. |

An app session is a row with the key's hash, the App's client and the session. It is
deleted with the session. An App has at most ten per session; the oldest goes first.

The server reuses an answer for at most 60 seconds, as today, matched by key and
org. `GET /auth/session` gives the page its person and orgs, and only takes the
cookie.

Outside apps must not learn a person's other orgs. ADR 0020 slice 4, which creates
the first outside app, ships the refusal and its test.

### 3. When a cookie counts

| Routes | Rule |
|---|---|
| The web app's own files | No cookie is read, so links, bookmarks and reloads work |
| `/auth/sign-in`, `/auth/callback` | Reachable from anywhere. They read only the attempt's cookie. |
| Everything else that takes the cookie | `Sec-Fetch-Site: same-origin`, reads included. Missing or different is refused. |
| Of those, anything that changes something | Also the exact `Origin`. No `GET` changes anything. |

- A request with both the cookie and an `Authorization` header is refused.
- The old Kaneo routes under `/api` never accept this cookie, and no route that
  does sends CORS headers.
- Browsers without `Sec-Fetch-Site` (Safari before 16.4) cannot sign in, and a proxy
  in front must pass it on.
- **At Stellarc Auth**, the session cookie also becomes `__Host-`, and its signed-in
  `/v1` routes require `same-origin`, where they refuse only `cross-site` today.
  Otherwise another host under the same domain could plant its own cookie there
  and sign the person in as someone else.

Answers under `/auth` and all org data are `no-store`; `/auth` also sends
`Referrer-Policy: no-referrer`. The web app's pages cannot be framed and run only
scripts from their own origin. Artifacts are never served as pages from that
origin: opened directly, one would escape ADR 0020's frame. Cookies, codes and
session keys never go into logs or traces.

### 4. Signing out

`POST /auth/sign-out` asks Stellarc Auth to end the session: `POST /v1/sessions/end`
with the machine token and the session key. It deletes the session, and every app
session with it, and is audited.

- **When it is confirmed**, the server clears the cookie and refuses that key from
  then on, also for answers still on their way and live reads still waiting.
- **When it is not**, the cookie stays and the page says "You are still signed in.
  Try again." Clearing it would only look like signing out: the next "Sign in"
  would let the same person straight back in without a password.

What it ends, and the page says so:

- this browser's sign-in at Stellarc Auth, and so every platform App that asks for
  live decisions, within 60 seconds;
- not the person's other browsers, not a session an outside app keeps for itself,
  and not the separate Gateway console and Kaneo logins.

The web app then clears what it stored for the person, tells its other tabs to do
the same, and closes open app frames. It does this too when the signed-in person
changes. To switch account, sign out first.

A person who is removed or banned loses access within 60 seconds, as today.

### 5. Limits before a browser uses it

| What | Today | Starting limit | Over the limit |
|---|---|---|---|
| Questions waiting on Stellarc Auth | 4 per server, no queue | 8 at once, 64 queued; 2 per person, queued ones included | 503 |
| Sign-ins being completed | — | 4 at once, apart from the row above | 503, try again |
| Snapshots in memory | Unlimited, 5 minutes each | 4 per person, 64 MB in all | The oldest is dropped; that client starts over |
| Live reads | Unlimited, each asking the database 10 times a second | 6 per person | 429 |

- Waiting in the queue is not Stellarc Auth failing, so it does not count towards
  the circuit breaker. While the breaker is open nothing is queued.
- A flood of sign-ins by strangers can stop new sign-ins, not people already
  signed in. Limits per address belong to the proxy in front.
- Live reads in an org share one wake-up signal, never rows. Each waiting request
  checks permission and reads for itself.
- A read handle is tied to the org and the session key.

The Gateway keeps its own limit of 4. The numbers are guesses until slice 3
measures them, against Stellarc Auth's four database connections too.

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
    open[Open app session]
    live[Live decision]
    ended[End session]
    row[("session,<br/>app session")]
  end
  browser -->|redirect| signin
  signin -->|code| browser
  browser -->|code, state| auth
  auth -->|code, PKCE, client secret| signin
  auth -->|machine token, user token| open
  auth -->|signed cookie| browser
  browser -->|cookie, org in the path| check
  check -->|machine token, session key, org| live
  check -->|permitted| data
  auth -->|machine token, session key| ended
  open --> row
  live --> row
  ended --> row
```

| Boundary | What crosses it | Checked by |
|---|---|---|
| Browser → Stellarc Auth | Email, password | Stellarc Auth, as today |
| Browser → `/auth/callback` | Code, `state` | Server: the attempt's cookie; Stellarc Auth: PKCE and client secret |
| Browser → data route | Cookie, org | Server: §3 and the signature, then the live decision for that org |
| Server → Stellarc Auth | Machine token, session key, org | Stellarc Auth: the key belongs to that App, then the snapshot |

## Threats and answers

| Threat | Answer | Where |
|---|---|---|
| A script injected into the page | It cannot read the cookie, but can act as the person in every org while it runs. The page runs only its own scripts. | §1, §3 |
| A copied cookie | Works until the session ends, at most 8 hours; signing out ends it within 60 seconds. Not tied to a device. | §1, §4 |
| A made-up cookie | Refused by its signature, without asking Stellarc Auth | §1 |
| A session key found in a log or a database copy | The database has only hashes; a key needs that App's machine token | §2 |
| A leaked client secret | It can sign a cookie, not guess a key. With a copied cookie it can ask what the server could. Replace the secret. | §1, §2 |
| Another site, or another host under the same domain, sends a request | Refused unless `same-origin`, at both servers | §3 |
| Another host under the same domain plants a cookie | `__Host-` cookies cannot be set for a whole domain. Such a host can still fill the browser's cookie store and sign people out. | §3 |
| An attacker signs the victim in as the attacker | `state` belongs to the browser that started, and PKCE to its cookie | §1 |
| A sign-in link that leads to another site | The rules for the return page | §1 |
| The next person at a shared computer | Sign-out ends the session itself, or says that it did not | §4 |
| One person, or a stranger, uses up the server | Limits per person, and sign-ins counted apart | §5 |

## Rejected

| Option | Why not |
|---|---|
| Keeping the ID token as proof, in an encrypted cookie (the first draft) | Its expiry would have to be ignored, other signed tokens can look like it, and the cookie needs its own encryption. |
| The same with a session table in the server | A second list of sessions to keep in step with Stellarc Auth's, and still an expired token as proof. |
| Refresh tokens | The library (`@better-auth/oauth-provider` 1.7.31, read from its source) issues one only with `offline_access`, and that outlives sign-out. Using one twice deletes all of that person's refresh tokens for the App, so one lost reply signs them out on every device. |
| The library's own `end-session` route | It takes an ID token and no App credential, so anyone who finds one can sign the person out. |
| Tokens in the page's JavaScript, or a hidden page that signs in every 5 minutes | Any injected script could take them away. |
| An access token that lasts 8 hours | It would also last 8 hours wherever else it is used. |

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

1. **Stellarc Auth:** app sessions, the four routes of §2 and §4, and the stricter
   cookie and browser check of §3. Refuses: an expired user token, a machine token
   or another App's token when opening; another App's key; both or neither; a
   signed-out, expired or banned person; someone who is not a member; a request from
   another host under the same domain. Proves: a key works after the token it came
   from has expired, and stops when the session is deleted by any route; the runtime
   role has no more rights than it needs.
2. **The server:** sign-in, callback, cookie and sign-out, and the one existing data
   route accepts the cookie. Refuses: a wrong, reused or missing `state`; a changed
   cookie, or one kind used as the other; every other `Sec-Fetch-Site`; a wrong
   `Origin` or host; cookie and header together; each bad return page in §1. Proves:
   two tabs sign in at once; sign-out beats an answer still on its way and a waiting
   live read; an unconfirmed sign-out says so and can be tried again.
3. **The limits of §5**, with measured numbers. Proves: strangers cannot block people
   already signed in; one person cannot fill the queue or the memory; a full queue
   does not open the breaker.
4. **`apps/web`** signs in and out for real and lists the person's own orgs, proven in
   a real browser against both servers on disposable data, a second person on the
   same browser included. The rest of the web app stays on sample data until its
   routes exist.

[adr0018]: 0018-stellarc-identity-provider.md
[adr0020]: 0020-who-may-add-apps.md
