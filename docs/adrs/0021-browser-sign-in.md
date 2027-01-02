# ADR 0021: Signing in from a browser — Stellarc Auth keeps the session, the browser keeps a key to it

Status: **accepted** on the operator's direction (2026-12-23): sign-in works like
Authentik and Zitadel, and is configurable (§6). Slices 1 to 3, Stellarc Auth, the
server and its limits, are built and proven on disposable data; nothing is
deployed.

[ADR 0018][adr0018] step 8 lets the kernel accept a Stellarc Auth user token. That
token lasts 5 minutes and there are no refresh tokens, so a browser would be
signed out every 5 minutes. This ADR says how a person stays signed in, how they
sign out, and what has to be limited first.

How this relates to earlier decisions:

- **Amends ADR 0018** §8 (three new tables: app sessions, used token ids, settings), §10 (app sessions, four new routes, a
  decision by session key, and lifetimes that are settings instead of fixed) and
  §12 (the boundaries below). Stellarc Auth's own
  cookie and browser checks get stricter (§3).
- **Answers** the sign-out part of ADR 0018's *Open*, step 8's "before browsers use
  it", and the session half of "how does the kernel know who a person is" in
  [ADR 0020][adr0020]. ADR 0018 step 4 can sign out through the server: it is the
  same session, so the Gateway's next live decision refuses it too.
- **Adds to ADR 0020 slice 4** one refusal and its test (§2).
- **Does not change [ADR 0015][adr0015].** App addresses under the apps domain and
  clients that send a bearer token are outside these rules (§1, §3).
- **Leaves alone** the decision by user token that the Gateway uses, and ADR 0020's
  rule that publishing, handing over and switching off always ask for a new answer.

## Terms

| Term | Meaning |
|---|---|
| **session** | A person's sign-in at Stellarc Auth in one browser: one row there. It lasts 8 hours unless the platform owner sets another length (§6); using it never extends it. |
| **app session** | Stellarc Auth's record that one App may ask about one session. It ends with the session. |
| **session key** | 32 random bytes that name an app session. Stellarc Auth stores only its hash. |
| **server** | The kernel, `apps/stellarc-api`. |

## Decisions

### 1. The browser gets a session key and never a token

The web app and the server's API share one origin, set in the server's
configuration (`KERNEL_ORIGIN`, HTTPS). These routes refuse a request for any other
host, and redirects are built from that setting, never from the request or a
forwarding header. ADR 0015's app addresses, once they exist, are routed apart and
never see this cookie.

- `GET /auth/sign-in` sends the browser to Stellarc Auth with `state` and PKCE
  (`S256`). Each attempt has its own 10-minute cookie, so two tabs can sign in at
  once; at most four are kept, and the oldest is removed first.
- `GET /auth/callback` needs the cookie of its own attempt and uses it up. It
  exchanges the code, opens an app session (§2) with the access token, and throws
  the token away. An error shows a fixed page, never text from the address.
- The page to return to starts with one `/`, has no backslash or control
  character, is at most 1,024 characters, is not under `/auth` or `/api`, and still
  has the server's origin once parsed as a URL. Anything else becomes `/`. It is
  checked when stored and when used.

The cookie `__Host-stellarc` holds the session key and the person's id, signed by
the server. The signature gives no access: it lets the server refuse made-up
cookies without asking Stellarc Auth. Both kinds of cookie are `__Host-`,
`HttpOnly`, `Secure` and `SameSite=Lax`, and carry a version and their own end time.
They are signed with HMAC-SHA256, each kind with its own key derived (HKDF) from
the server's client secret, so replacing that secret ends every sign-in here. The
server stores nothing on disk.

### 2. Stellarc Auth answers for an app session

These five routes need the App's machine token, take at most 64 KiB, and audit
a 401 or 403 like the other `/v1` routes: a repeat within a minute is counted in a
later row, and a 401 for want of a place is not recorded (ADR 0018 §10). The session key must belong to the
calling App.

A platform owner turns them on per App, and only the server has them at first. The
Gateway does not: people's tools carry its 5-minute tokens, and it must not be able
to turn one into a whole sign-in.

| Route | What it does |
|---|---|
| `POST /v1/sessions` | Takes a user token, checked exactly as a decision checks it, expiry included. A token works here once. Returns a new session key, the person's id, when the session ends, and what signing out will end (§6). |
| `POST /v1/decisions/authorization` | Takes `session` instead of `token`; both or neither is refused. Session, ban, membership and permissions are read in one snapshot, as today. `expires_at` is the session's end. |
| `POST /v1/decisions/orgs` | Takes `session`. Returns the person's id, name and email, and the id and name of each org where they hold a permission in this App. The same snapshot and checks. |
| `POST /v1/decisions/principals` | Takes `session` or `token`, and an org the person is in. Returns the id, name, picture and state of its members and agents: of the ids that are asked for, or of all, page by page. Any member may ask, whatever they may do. Never an address or a role. The same snapshot and checks. |
| `POST /v1/sessions/end` | Takes `session`. Ends it (§4). |

An app session is a row with the key's hash, the App's client, the session and the
person, who must match the session's. The database deletes it with the session
(`ON DELETE CASCADE`), whichever way that goes. The runtime role may add, read and
delete rows, not change them. The row also records what signing out ends, as set
when it was opened.

An App has at most ten per session. One more drops the App's oldest "this app only"
key: all that key could claim is that this App is signed out, which is then true. If
it has none, the whole session ends and the person signs in again with their
password; an App since limited to "this app only" is refused instead. Dropping an
"every app" key alone would leave it unknown while its session lives on, and
sign-out relies on that never happening (§4).

The server refuses an answer about anyone but the person in the cookie, and reuses
one for at most 60 seconds after it arrives, as today, matched by key and org. An
answer may take 3 seconds to arrive, so a change at Stellarc Auth counts everywhere
within 63 seconds. "Within about a minute" below means this. All its calls to
Stellarc Auth keep today's bounds: 3 seconds, 64 KiB, no redirects. `GET
/auth/session` gives the page its person and orgs, and only takes the cookie.

Outside apps must not learn a person's other orgs, nor who else is in one. ADR 0020
slice 4, which creates the first outside app, ships both refusals and their tests.

### 3. When a cookie counts

| Request | Rule |
|---|---|
| The web app's own files | No cookie is read, so links, bookmarks and reloads work |
| `/auth/sign-in` | A page load (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`), started from this origin or typed in. The web app opens it itself. |
| `/auth/callback` | A page load, from anywhere. Reads only the attempt's cookie. |
| Any other request that carries the session cookie | `Sec-Fetch-Site: same-origin`, reads included. Missing or different is refused. |
| Of those, one that changes something | Also the exact `Origin`. No `GET` changes anything. |
| A request with a bearer token and no cookie | None of the above; ADR 0018 step 8 as today |

- Without the page-load rule, any site could load `/auth/sign-in` as a picture
  hundreds of times and push the session cookie out of the browser.
- A request with both the cookie and an `Authorization` header is refused.
- The old Kaneo routes under `/api` never accept this cookie, and an answer to a
  request with the cookie never carries CORS headers.
- Browsers without `Sec-Fetch-Site` (Safari before 16.4) cannot sign in. A proxy in
  front must pass it on, and the `Host` the browser sent: the cookie counts only at
  the server's own address.
- **At Stellarc Auth**, the session cookie is also `__Host-`, and its signed-in `/v1`
  routes and `get-session` require `same-origin`; before slice 1 the `/v1` ones
  refused only `cross-site`. Otherwise another host under the same domain could plant its
  own cookie there and sign the person in as someone else. Better Auth puts
  `__Secure-` in front of cookie names by default, which would undo this, so the
  test reads the cookie as sent. The new name signs out anyone signed in there.

Answers under `/auth` and all org data are `no-store`; `/auth` also sends
`Referrer-Policy: no-referrer`. The web app's pages cannot be framed and run only
scripts from their own origin. Artifacts are never served as pages from that
origin: opened directly, one would escape ADR 0020's frame. Cookies, codes and
session keys never go into logs or traces.

### 4. Signing out

`POST /auth/sign-out` first drops the server's saved answers and waiting live reads
for the key, and the web app clears what it shows and stores. Then the server asks
Stellarc Auth to end it: `POST /v1/sessions/end`, which is audited. What it deletes
is read from the app session's row, never from the request:

- **Every app in this browser:** the session, and every app session with it.
- **This app only:** that one app session. The session and the other apps stay.

The cookie carries the same choice, signed, so the page can say which it was.

- **An unknown key is answered "already ended"**, and a banned person can still sign
  out. So a second try after a lost answer succeeds. The answer is true because a row
  goes away in only two ways: with its session, or alone when it is "this app only",
  which the cookie then says. Another App's key is refused, not answered "already ended".
- **When it is confirmed**, the server clears the cookie and refuses that key from
  then on, also for answers still on their way. Another tab may have had another key
  of the same sign-in, so unless it was "this app only" the server also asks again
  before it answers anything for that person.
- **When it is not**, the cookie stays, because it is needed to try again, and the
  page says "You may still be signed in. Try again, or clear this site's data and
  Stellarc Auth's on a shared computer." Clearing the cookie would only look like
  signing out: the next "Sign in" would let the same person straight back in
  without a password.

This call does not wait in the queue of §5.

What it ends, and the page says so:

- this browser's sign-in at Stellarc Auth, and so every platform App that asks for
  live decisions, within about a minute;
- not the person's other browsers, not a session or a renewal an outside app keeps,
  and not the separate Gateway console and Kaneo logins.

With "this app only", the page says "You are still signed in to Stellarc Auth",
because the next "Sign in" needs no password.

The browser has one session cookie, so with "this app only" a second tab that signs
in while a sign-out is under way can lose its new cookie to the late answer, or have
its new key ended by a retry meant for the old one. The key left behind works until
the browser's sign-in at Stellarc Auth ends. The web app (slice 4) therefore offers no
sign-in, in any tab, while a sign-out is unanswered or unconfirmed.

The web app tells its other tabs to clear too, and closes open app frames. It does
the same when the signed-in person changes. To switch account, sign out first.

A person who is removed or banned loses access within about a minute, as today.

A platform owner can end one sign-in of somebody else, or all of them, at Stellarc Auth. One
ends that whole browser session, whatever an app's own sign-out would end. All of them also ends the renewals (§6) that outside apps hold for that person:
whoever says "everywhere" means those too. A renewal that is under way for a session that is
gone can outlive it, until 07-5 closes that. The person can sign in again at once; only a ban
keeps them out.

### 5. Limits before a browser uses it

| What | Before | Limit | Over the limit |
|---|---|---|---|
| Questions waiting on Stellarc Auth | 4 per server, no queue | 8 at once, 64 queued for at most 4 s; 2 per person, queued ones, `/auth/session` and bearer tokens included | 503 |
| Sign-ins being completed | — | 4 at once, apart from the row above | 503, try again |
| Snapshots in memory | Unlimited, 5 minutes each | 8 per person, 64 MB in all by estimate, what each one remembers of sent rows included | The one used least recently is dropped, from whoever holds the most; that client starts over. One that does not fit is refused: 503, or 413 if it never can |
| Live reads | Unlimited, each asking the database 10 times a second | 6 per person, and 6 other reads | 429 |

- Waiting in the queue is not Stellarc Auth failing, and neither is a refused code,
  so they do not count towards the circuit breaker. While the breaker is open
  nothing is queued.
- Names (`POST /v1/decisions/principals`) never stop a decision, so they share no places and
  no turns with one: half as many places (4 here, 2 at the Gateway), a line of their own,
  equally long, also while waiting for the keys, and 2 per person of their own. At
  Stellarc Auth too they have places of their own, and one transaction at a time
  ([ADR 0018][adr0018] §10). The keys, the App's token, the pinned installation and what
  was refused are shared. They say nothing to the
  breaker, neither that Stellarc Auth fails nor that it is back, and are not the one
  request that tries again. Only an answer from another installation counts, whoever
  asked. After an outage names may stay away until the next decision that isn't kept, a
  minute at most while somebody uses the app.
- A failed fetch of the keys is one failure, if a decision waited for it.
- A flood of sign-ins by strangers can stop new sign-ins, not people already
  signed in: at Stellarc Auth too, where Apps and signed-in browsers have places of
  their own ([ADR 0018][adr0018] §10). Limits per address belong to the proxy in
  front.
- Until the signing keys are loaded nobody knows whose a token is, so requests that
  wait for them are counted apart, 64 at most. They share one call, and made-up
  tokens take no one's place in the queue.
- Signing out is one call per key, however often it is asked, and one call at a time
  per person. It waits for nobody else and is never refused for being busy.
- Live reads in an org share one wake-up signal, never rows. One query, ten times a
  second, asks for every org with a waiting read. Each waiting request
  checks permission and reads for itself.
- A read handle is tied to the org and the session key, or for a token to the
  sign-in it came from.
- 8 snapshots, not the 4 first planned: with fewer than the 6 live reads allowed,
  a person's own tabs would push each other out in turns.

The Gateway keeps its own limit of 4, also with 2 per person. Measured on one
machine, with 72 people's answers expiring together and Stellarc Auth on its four database
connections, three rounds each:

| At once | Last of the 72 answered after |
|---|---|
| 2 | 82 to 107 ms |
| 4 | 88 to 124 ms |
| 8 | 69 to 81 ms |
| 16 | 89 to 98 ms |
| 32 | 108 to 129 ms |

The limits are per server process, and a restart forgets them.

### 6. What can be configured

As in Authentik and Zitadel, these are settings. Everything works without touching
them. Authentik sets the length of a sign-in in its login stage, and token lifetimes
per app; Zitadel sets token lifetimes for the whole installation.

| Setting | For | Default | Range |
|---|---|---|---|
| A sign-in lasts | The installation | 8 hours | 5 minutes to 30 days |
| "Stay signed in" box makes it | The installation | Off, no box shown | Up to 90 days |
| Signing out ends | Each app | Every app in this browser | That, or this app only |
| Access token lasts | Each app | 5 minutes | 1 to 60 minutes |
| Renewing without a new sign-in (refresh tokens) | Each outside app | Off | Off, or up to 90 days |

- The platform owner sets the installation and platform Apps; an org's admins set
  their outside apps (ADR 0020 §5). Every change is audited.
- A change counts for new sign-ins and new tokens. It does not change one that
  exists, nor what signing out of it ends.
- A change replaces only the fields it names, so two owners do not undo each other.
- Every access token is for exactly one App. One that names none would get no App's
  lifetime and would outlive signing out, so it is refused. Outside apps built on
  standard libraries often name none; slice 5 then fills in the app's own.
- The session row decides when a sign-in ends. The cookies only follow it.
- **No setting turns off a check.** Whatever the lifetimes, a banned or removed person
  loses live decisions within about a minute. A longer sign-in does mean that a copied
  cookie works for longer.
- **Refresh tokens outlive sign-out**, as in Authentik, so the setting says so. Ending all
  of a person's sign-ins ends them too, a renewal under way for a session that is gone
  except (§4). The
  library checks at a renewal only that the person exists, so Stellarc Auth must
  check ban, open list, owner org and the app's own switch each time. Live decisions
  need a session, so platform Apps do not get refresh tokens.
- **Standard sign-out for outside apps**: the usual OpenID Connect sign-out address,
  and a message to apps that registered for one (back-channel logout). The address
  ends only the session of the browser that opens it. Anyone else holding an ID token
  ends nothing.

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
| A copied cookie | Works until the session ends (§6); signing out ends it within about a minute. Not tied to a device. | §1, §4 |
| A made-up cookie | Refused by its signature, without asking Stellarc Auth | §1 |
| A session key found in a log or a database copy | The database has only hashes; a key needs that App's machine token | §2 |
| A leaked client secret | Serious. It cannot guess a key, but it turns a copied cookie, or an unused 5-minute token for this server, into answers for as long as the sign-in lasts. It can also sign made-up cookies that get past the limits, and change the App's permission list. A platform owner replaces the secret and the client together, as ADR 0020 §5 does: `POST /v1/apps/:app/client`. | §1, §2 |
| Another App's tokens, such as those in people's tools, become long sessions | App sessions are on only for the server | §2 |
| A site loads the sign-in address over and over | Only page loads started from this origin or typed in | §3 |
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
| Refresh tokens for the server's own sign-in | The library (`@better-auth/oauth-provider` 1.7.31, read from its source) issues one only with `offline_access`, and that outlives sign-out. By default, using one twice deletes all of that person's refresh tokens for the App, so one lost reply signs them out on every device. Outside apps can have them (§6), with a short window for a repeated request. |
| The library's `end-session` route as it is | It takes an ID token and no App credential, so anyone who finds one can sign the person out. §6 limits it to the browser's own session. |
| Settings per organization | One sign-in covers all of a person's orgs, so two orgs could ask for different lengths. Can be added as "the shortest wins" if someone needs it. |
| Tokens in the page's JavaScript, or a hidden page that signs in every 5 minutes | Any injected script could take them away. |
| An access token as long as the sign-in | It would last as long wherever else it is used. |

## Open

- **Desktop and mobile.** The desktop app loads its pages from disk, so it has no
  shared origin and this cookie does not work there. It needs its own sign-in
  through the system browser. **Blocks sign-in in those apps.**
- **Several servers.** In a browser each server is its own address with its own
  cookie, so choosing another server opens that address. **Blocks nothing.**
- **Where the server runs.** The server itself serves the web app beside its API
  ([deploy/TRACKER.md](../../deploy/TRACKER.md)); the host is not chosen. Redirects must
  be HTTPS, local development included. **Blocks deployment, not building.**
- **Before Stellarc Auth is deployed:** nothing here any more. Expired sessions are deleted a
  day after their end, and the used token ids with them
  ([README](../../apps/stellarc-auth/README.md), *Jobs*). Its runtime role has exactly the rights it needs
  since the migration and every startup compare them, column by column
  ([README](../../apps/stellarc-auth/README.md), *Rights*).
- **ADR 0018's gates for persistent data** stay: the issuer pin, one org identity, a
  record of who read what, and a narrower database role. **Block real data.**

## Sequence

Each slice is reviewed separately, once for consistency and once for ways around
it. A slice that says "refuses" ships with a test that fails when the check is
removed.

1. **Stellarc Auth:** app sessions, the four routes of §2, the stricter cookie and
   browser check of §3, and the settings of §6 except those for outside apps, first
   as an API. Refuses: an App without app sessions turned on; an expired or already
   used user token, a machine token or another App's token when opening; another
   App's key; both or neither; a signed-out, expired or banned person; someone who is
   not a member; a request from another host under the same domain; a setting out of
   range or from someone who is not a platform owner. Proves: a key works after the
   token it came from has expired, and stops when the session is deleted by any
   route; ending twice succeeds twice; an eleventh app session ends the
   session, so no key is unknown while its session lives, but never for an App that may
   only sign out itself; "this app only" leaves the
   session and the other apps working; a changed length counts for the next sign-in,
   in the row and in the cookie; the cookie as sent starts with `__Host-`; the
   runtime role has no more rights than it needs.
2. **The server:** sign-in, callback, cookie and sign-out, and the one existing data
   route accepts the cookie. Refuses: a wrong, reused or missing `state`; a changed
   cookie, or one kind used as the other; every other `Sec-Fetch-Site`; the sign-in
   address as a picture or from another site; a wrong `Origin` or host; cookie and
   header together; each bad return page in §1. Proves: two tabs sign in at once; a
   bearer token still works without browser headers; no code or key reaches a trace;
   sign-out beats an answer still on its way and a waiting live read; an unconfirmed
   sign-out says so and can be tried again; both sign-out settings do what they say.
3. **The limits of §5**, with measured numbers. Proves: strangers cannot block people
   already signed in; one person cannot fill the queue or the memory; a full queue
   does not open the breaker.
4. **`apps/web`** signs in and out for real, lists the person's own orgs, and gives
   the platform owner a page for the settings. Proven in a real browser against both
   servers on disposable data, a second person on the same browser included. The rest
   of the web app stays on sample data until its routes exist.
5. **For outside apps, with ADR 0020 slice 4:** refresh tokens and standard sign-out
   as in §6. Refuses a renewal for a person who is banned, removed or off the open
   list, and for an app that is switched off; an ID token from another browser ends
   nothing.

[adr0015]: 0015-apps-clients-and-arclet.md
[adr0018]: 0018-stellarc-identity-provider.md
[adr0020]: 0020-who-may-add-apps.md
