# ADR 0020: Two kinds of app — artifact apps borrow the viewer's access, outside apps are org-owned sign-in clients

Status: **proposed** (2026-12-23). No code until the security review in *Review*
is closed and the operator has accepted this document.

Operator direction, 2026-12-22:

1. Anyone can make an app from an artifact. It has no permissions of its own;
   its tools and resources work only for people who can already use them.
2. Only an organization admin can add or change an outside app, one that has
   its own site and signs people in with Stellarc Auth.

`apps/web` illustrates both rules on sample data. It checks an app's tool
switches, its boards and the admin role, all in the browser, which protects
nothing. It does not check the viewer's own access to a tool, and nobody can
publish an artifact app yet: "Ask an agent for one" only starts a message. This
ADR says what the server must do before real data is connected.

How this relates to earlier decisions:

- **Is part of the ADR that [ADR 0015][adr0015] sequence step 5 asks for.** It
  settles who may add an app and what an app may do. ADR 0015's proxied app
  services, apps domain, frame tokens and backend tokens stay unbuilt and need
  their own document.
- **Amends ADR 0015 §6.** An artifact app is a third form next to "in the
  server" and "as its own service": a screen with no server code at all. It
  gets no token, so the frame-token rules do not apply to it.
- **Amends [ADR 0018][adr0018] §9**, in three places:
  - "Only the platform owner creates a client" and "Set role grants: a platform
    owner" do not apply to apps an organization owns. Its admins do both (§5,
    §7). Dynamic client registration stays off.
  - The catalog protocol changes for every App (§7).
  - Its bootstrap rule that a client secret never goes to a browser stays for
    platform Apps. An outside app's secret is shown to the admin who asked for
    it (§5).
- **Amends ADR 0018 §10, for org-owned apps only** (§6). The live decision
  answers for the owner org only, and refuses a person who is not on the app's
  open list, where today any member gets an answer, if an empty one. The token's
  `orgs` names the owner org only. The open list is also checked when a code is
  exchanged and at userinfo.
- **Leaves alone** token lifetimes, the shape of a decision's answer, platform
  Apps' decisions, and the Gateway contract of §11.

## Terms

| Term | Meaning |
|---|---|
| **artifact app** | A saved description: one artifact version (an HTML page), the tools it wants with a reason each, and the resources it works on. No server, no secret, no identity. |
| **outside app** | An App in ADR 0018's sense (a relying party), owned by one organization instead of the platform. |
| **viewer** | The signed-in person who has an app open. |
| **org admin** | A person whose role names in that org, split the way the issuer already splits them, include exactly `admin` or `owner`. Session, ban and role are read in the transaction that makes the change, and a removal that commits first wins. |
| **version** | One published state of an artifact app: the artifact's content hash, its tools and its resources together, under an id that is never reused. Nothing in it can change. |

## Decisions

### 1. The two kinds never mix

| | Artifact app | Outside app |
|---|---|---|
| Who adds or changes it | Any member can add one. After that, its owner, while still a member. An org admin can switch it off or give it a new owner. | An org admin |
| Its own permissions and roles | None. A request to add any is refused. | Yes, only meaningful inside that app |
| Who can open it | Whoever can already read its artifact | An explicit list. Empty means nobody. |
| Secret | None | A client secret, shown once |
| Record lives in | Kernel | Issuer |
| Switched off by | Its owner or an org admin | An org admin |

One place owns each record, so no two stores can disagree about whether an app
is on. The app list in the UI reads both.

Publishing, changing, agreeing to and using an artifact app all need a person's own
session. Agents are refused, including one acting on a person's behalf. An agent
may draft an app; a person publishes it.

### 2. An artifact app call

The frame never gets a token or a cookie. It holds one message port to the shell,
tied when the frame is created to one org, app and version. The shell sends the
call to the server with the viewer's own session and those three names.

The server allows the call only if **all** of these hold:

1. the viewer is a member of the app's org and may read its artifact;
2. the app is on, and the version named is its current one;
3. the version lists this tool, and every resource the call touches;
4. the viewer may use this tool on this resource without the app;
5. the viewer has agreed to this version (§3).

Rule 4 is the operator's first rule. The app can only narrow it: nothing in the
app's record is ever a reason to allow something.

**Resources** are worked out by the server, never taken from a list the frame
sends:

- A call that touches several resources needs every one listed. Moving a ticket
  between boards needs both boards.
- A list or search is limited by the server to resources that are both listed and
  readable by the viewer. Counts and "more results" follow the same limit.
- The tool receives the resource that was checked and acts only if the object is
  still there. If a ticket moved to another board in between, nothing happens.
- Tools that run other tools, and tools that cannot say what they touch, are not
  available to artifact apps.

**Timing.** The five rules are read in one snapshot and checked again before a
result is released. A write that has already been sent is not undone when an app
is switched off. A call that waited for approval is checked again from the start
when it resumes.

**Approvals** still apply. The shell shows them; the frame learns only that the
call is waiting, never the approval's address.

**The log** names the viewer as actor and the app and version as the way it was
made. What an app writes is marked "through Standup" wherever people or agents
read it, because it was not typed by the person it is signed as. The app's owner
cannot see other people's calls: that would be one more way to receive their
data. The viewer and org admins can.

An artifact app cannot change apps, workflows, agents or other artifacts. Those
run later with someone else's access.

### 3. The viewer agrees before the app runs

"Only for people who can already use them" protects the organization. It does not
protect the viewer from the person who wrote the app:

> Bob, a member, makes an app. Alice, an admin, opens it. The app reads a
> private board with Alice's access and gets the content to Bob.

Every call there passes rules 1 to 4. **The sandbox does not prevent it either.**
An earlier draft asked only before writes, on the grounds that a page without a
network cannot send what it read. That is false. On 2026-12-23 the prototype's
frame settings were run in Chromium 161, Firefox 162 and WebKit 27.2: `fetch` was
blocked in all three, and WebRTC sent packets out of the frame in all three. The
content policy's `webrtc 'block'` directive changed nothing in any of them.

So the design assumes that **whatever an app can read, its author may receive**,
and asks accordingly:

- Before the frame is created, the shell shows one page: who made the app, what it
  will read as you, what it can change as you, and "Bob may be able to see
  anything this app reads". Nothing of the app has loaded yet, so it cannot cover
  the question, imitate it or time a click.
- Agreement is per viewer and per version, and is stored by the server. Any new
  version asks again, even with the same tools, because the code is what changed.
  Going back to an older version creates a new one.
- The list comes from the version record, not from the app's own text. The
  author's reasons and the app's name are shown as quotes, limited in length and
  stripped of control characters.
- An app that uses no tools asks nothing: it has nothing of the viewer's.
- The owner is asked too. There is no special case to get wrong.
- A viewer can withdraw at any time. It takes effect on the next call.

**Accepted risk:** after Alice agrees, the app may read everything on its list
with her access, as often as its limits allow, and pass it on. The list is short
because rule 3 makes the author name each resource. An organization that does not
accept this can turn artifact apps off.

**Who can read an artifact** decides who can open the app, so artifacts need
access rules first (*Open*). Publishing checks that the publisher can read the
artifact and that it belongs to the same org. Anything written into the page
itself is visible to everyone who can open it, whatever their own access. The
publish screen says so.

### 4. The frame

The frame keeps an app away from the viewer's session and from Stellarc itself.
It is not what keeps data in; §3 is.

The prototype's settings stay: `sandbox="allow-scripts"` with nothing else, a
content policy that starts from `default-src 'none'`, and `frame-src 'none'` on
the shell page. Added: `base-uri 'none'` and `form-action 'none'`, which
`default-src` does not cover, an empty `allow` list and no referrer. Closing the
remaining ways out is still worth doing, but nothing may rely on it.

Every client, Chromium included, must pass these before real data. The
prototype's test (`apps/web/e2e/shell.spec.ts`, Chromium only) covers single
attempts at the first two.

- The frame cannot read the page, its storage or its cookies, or make a request
  that carries them.
- The frame cannot navigate the window.
- The shell accepts messages from the frame only on its port. A frame that
  reloads gets no new port; the viewer opens the app again.
- In the desktop app, the frame cannot reach any native command. Its own content
  policy may also block the frame's script. If so, the desktop app goes without
  artifact apps until that is solved; its policy is not loosened for them.

A client that has not passed does not create the frame. That is a switch in code,
off by default, not a note in this document.

### 5. An outside app belongs to one organization

`auth_app` gains an owner organization. Empty means the platform, which is every
App that exists today.

- **Add or change.** An org admin of the owner org, and nobody else: not a
  platform owner who is not also an admin there, and not an agent, even with an
  admin role. This is a human decision.
- **Fixed for good.** Owner org, id, audience and client cannot change after the
  app is created, and the database enforces it. Moving an app to another org
  means adding it again there.
- **Id.** The issuer generates it, at random. A chosen id would let one org take a
  name such as `billing` for the whole installation. The display name is free text
  and is never used for a decision.
- **Audience.** The issuer assigns it: a configured base address plus the id. An
  admin cannot type one. Otherwise org A could register org B's address, and an
  API that checks only the audience would accept tokens issued to org A's client.
  The issuer refuses to start if the base is on its own origin.
- **Redirects.** Today's rules (exact, `https`, at most 16), and never an address
  on the issuer or the shell. Private addresses are allowed: self-hosted
  organizations use them, and the issuer never fetches a redirect.
- **Secret.** Stored as a keyed hash, as today, and shown once: in the browser of
  the signed-in admin who created or replaced it, in a response that is never
  cached or logged. The admin has to carry it to the app, which Stellarc does not
  run. There is one secret at a time. Replacing it stops the old one at once, and
  machine tokens issued before that moment are refused, so a stolen secret is
  worth nothing from then on. The app is down until it has the new one. Apps that
  cannot keep a secret (single-page and mobile) are refused for now.
- **No deletion.** Switching off is the only end an app has for now. Its id and
  audience are never reused.

**Off means off at the issuer, and only there.** From the moment an app is
switched off, the issuer refuses sign-ins, code exchange, userinfo, machine tokens
and live decisions. It cannot end a session the app keeps for itself. An app that
never asks for a live decision keeps its people signed in until its own session
ends. The settings page says this next to the switch.

### 6. Who can open an outside app

A list of people, teams, or "everyone in the organization". An app starts with an
empty list, so nobody can open it. Only members of the owner org can be on it.

The issuer checks the list, the membership and that the app is on, at **every**
point where it says something about a person to the app:

| Point | Why it is not enough to check earlier |
|---|---|
| Before a code is issued, on every path that issues one | Signing in resumes a request, and a repeat visit skips the consent page. |
| When the code is exchanged | The person may have been removed since. |
| Userinfo | The token still verifies for up to 5 minutes. |
| Live decision | The same. |

- **One org.** For an org-owned app, a live decision is answered for the owner org
  only, and any other org is refused before membership is looked up. Today's
  `decide()` (`apps/stellarc-auth/src/main.ts`) looks up whichever org the caller
  names, so an app could ask "is Alice in org B?" for every org there is.
- **What stays visible.** A person has the same `sub` in every app. Two
  organizations that compare notes can tell it is the same person. Accepted for
  now.
- **Consent.** The first time someone signs in to an outside app, the issuer asks.
  The page names the app, the organization with its fixed id, the exact address
  they will be sent to, and what is shared. The sign-in page names the app and
  organization too. Agreement covers that name and that address: if an admin
  changes either, people are asked again. Platform apps still skip this page.
- **Refusals stay on the issuer.** A person who may not open an app sees an issuer
  page. They are never sent on to the app's address with an error, which would
  turn the issuer into a trusted link to anywhere.

### 7. Permissions and roles inside an outside app

| App | Effective permissions |
|---|---|
| Owned by the platform | role grants ∩ the app's catalog ∩ the org ceiling, as today |
| Owned by an org | role grants ∩ the app's catalog, **in the owner org only**. Any other org has none, whatever rows exist. |

The ceiling limits what the platform lets an org have. An org's own app grants
things only inside that app, so requiring a platform owner to raise the ceiling
for each one adds a step and protects nothing.

For the same reason an org admin may set role grants, but only for permissions of
an app their org owns. That route reads, writes and deletes only rows with that
app's prefix. Today's `setRoleGrants` (`apps/stellarc-auth/src/apps.ts`) replaces
every grant a role has, the Gateway's included, so it cannot be reused as it is.
The database also checks that a permission carries its own app's prefix.

An app's role names are its own. `admin` in an outside app does not make anyone an
org admin, and the settings page never offers the two in one list.

**Keeping the catalog in step.** The app sends its own list of permissions, as
today, with `If-Match`. One rule changes, for every App: **a list can add, but
only a person can remove.**

- A new permission is added and gives nobody anything until a role is granted it.
- A permission missing from the list stays, marked "no longer used by the app". An
  org admin, or a platform owner for a platform App, removes it. That also deletes
  every grant and ceiling row that names it, in one transaction with an audit row,
  and is refused if the app has listed it again since the page was loaded.
- `confirm_removals` goes away.

This closes two gaps in today's protocol. An old deploy that sends an old list removes
nothing. Adding a removed permission back gives nobody access, because the grants
are gone. A stolen secret can add unused names, up to the existing limit of 256,
and nothing else. No release numbers are needed.

### 8. What an outside app may do in Stellarc

Nothing yet, beyond signing people in and asking what its own roles allow. The
Tools switches the UI shows for outside apps have no server path: that is ADR
0015's backend token, which this ADR does not build. The UI must hide them until
then.

## Boundaries

```mermaid
flowchart LR
  subgraph browser["The viewer's browser"]
    shell[Stellarc shell]
    frame["Artifact app frame: no origin, no session"]
  end
  subgraph kernel[Kernel]
    record["Artifact app records, versions, agreements"]
    check[Call check: rules 1 to 5]
  end
  subgraph issuer[Issuer: stellarc-auth]
    registry[Outside apps: owner org, open list, catalog, roles]
    code[Sign-in and consent]
    live[Live decision]
  end
  tools[Tool gateway]
  outside["The outside app's own site"]
  frame -->|message port| shell
  shell -->|"session + app, version, tool"| check
  record --> check
  check -->|as the viewer| tools
  outside -->|redirect| code
  registry --> code
  registry --> live
  outside -->|machine token + user token| live
```

| Boundary | What crosses it | Checked by | Built |
|---|---|---|---|
| Frame → shell | Tool name and arguments, untrusted | The server decides. One port per frame, tied to one org, app and version; a reload gets none. | Prototype, not tied to a version |
| Frame → anywhere | Whatever the app has read | Nothing reliable. The viewer agreed to it (§3). | Yes, by WebRTC |
| Shell → kernel | Viewer's session, app, version, call | Kernel, rules 1 to 5 | No |
| Kernel → tool gateway | The call as the viewer | Tool gateway, its own grants and approvals | No |
| Org admin → issuer | App settings | Issuer: admin of the owner org, same transaction | No |
| Browser → issuer, sign-in | Authorize request | Issuer: redirect, PKCE, open list, consent | Partly: no open list, no consent |
| Outside app → issuer | Code, machine token, user token | Issuer: app on, open list, owner org only, at code exchange, userinfo and live decision | Partly: any org can be asked about |

## Threats and answers

| Threat | Answer | Where |
|---|---|---|
| An author uses a viewer's access to copy data out | Not prevented. The viewer is told so, with the list, before the app loads. | §3 |
| An author swaps the code, tools or resources after people agreed | All three are one version, which cannot change; a new one asks again | §3 |
| An app covers, imitates or times a click on the question | The app has not loaded when the question is shown | §3 |
| An app posts as the viewer to mislead a person or an agent | What it writes is marked as coming from the app; it cannot change apps, workflows, agents or artifacts | §2 |
| An object moves out of reach between check and use | The tool acts only if it is still where it was checked | §2 |
| One open app uses another's agreement | Each port is tied to one app and version | §2 |
| An app is shown under another org | Every record has an org, checked on every call | §2 |
| An org claims another org's address or name | Issuer assigns id and audience; they never change | §5 |
| An org admin collects sign-ins with a look-alike app | Members only; consent names the org and the exact address, and asks again if either changes. An emergency stop is open. | §6 |
| An app learns which other orgs a person is in | Decisions about any other org are refused first | §6 |
| A removed person keeps using an app | Checked at all four points. A session the app keeps itself is out of reach, and the page says so. | §5, §6 |
| A stolen app secret | Replacing it also ends the tokens made with it; it can add unused permission names, never remove or grant | §5, §7 |
| An old deploy brings back old access | Lists only add; removing deletes the grants | §7 |
| An org admin reaches platform or other-org permissions | Only rows with the prefix of an app their org owns; owner org is fixed | §5, §7 |
| An agent creates, changes, agrees to or uses an app as a person | A person's own session is required | §1, §5 |
| Another website triggers a change | Exact `Origin`, no cross-site requests, no framing | Sequence |

## Rejected

| Option | Why not |
|---|---|
| Give artifact apps their own permissions | Contradicts the operator's rule, and an app could then do what its viewer cannot. |
| Hand the frame a short-lived token | It could be passed straight out of the frame. |
| Ask only before the first write (this document's first draft) | Reading alone can leak, as tested in §3. It also put the question on screen while the app was running, where it can be covered or timed. |
| Rely on blocking WebRTC | No browser tested offers a way to turn it off for one frame. Deleting it by script can be undone from a nested frame (platform knowledge). |
| Mark each tool as read or write | Only needed for the option above. The agreement page lists both. |
| Ask before every write | People stop reading the question. Tools that need that already ask for approval. |
| Ask once per app, not per version | The code can change completely behind an unchanged list of tools. |
| Let an admin agree for everyone | It would let one admin expose every colleague's access to an author's code. Revisit with evidence that asking is a problem. |
| Release numbers for permission lists (first draft) | An old deploy is harmless once lists only add. A number is one more thing that can lock an app out. |
| Two live secrets at once (first draft) | It avoids a short outage at the cost of a second store. Add it when an app cannot take the outage. |
| Dynamic client registration | Rule 2 is that an admin decides. |

## Open

- **The agreement page goes beyond rule 1 as the operator gave it.** It is this
  document's proposal, for the operator to accept or refuse. **Blocks slice 1.**
- **Who may read an artifact?** No artifact access rules exist in the code.
  **Blocks slice 1.**
- **Who can make someone an org admin?** The issuer has no route that changes
  membership or roles. Whatever adds one must not let an agent do it, or let a
  platform owner add themselves to another org, or rule 2 means nothing.
  **Blocks slice 4.**
- **What Better Auth's provider does by itself.** Whether it already refuses a
  disabled client at code exchange and userinfo, and what it ties consent to, was
  not checked in its source. **First task of slice 4.**
- **Limits.** Numbers are needed for apps per org, versions, artifact size, calls
  per app and viewer, and live decisions per client. Today one busy client can use
  all 64 of the issuer's request slots. **Each slice sets its own.**
- **Do teams exist at the issuer?** The open list needs them. Until they do, it
  takes people and "everyone".
- **Org ids differ between the kernel and the issuer** (ADR 0018 *Open*). An app
  list that reads both stores needs one id. **Blocks slice 4.**
- **The kernel refuses every domain request today** (`AuthzLive` in
  `packages/domain/src/authz.ts`). Rule 4 needs a working answer to "may this
  person use this tool on this resource?". **Blocks slice 1.**
- **Scheduled work.** An artifact app runs only while someone has it open. A
  workflow that runs without a viewer needs ADR 0018's delegation first.
- **Sharing an artifact app with another org**: not possible, by design, for now.
- **An emergency stop.** If an org's app is used for phishing, only that org's
  admins can switch it off. Whether a platform owner should be able to block an
  app, without being able to change it, is the operator's call. **Blocks slice 4.**

## Sequence

Each slice is reviewed separately. A slice that says "refuses" ships with a test
that fails when the check is removed.

1. **Artifact app records and the call check**, on a disposable database, with
   two tools: list tickets and move a ticket. Includes publishing, the agreement
   page and withdrawing. Proves refusals: a viewer without access; an unlisted
   tool or board; a move to an unlisted board; a ticket that moved in between; an
   old version; no agreement; an agent; an owner who has left.
2. **The frame in every client**, against the list in §4, and the switch that keeps
   it off elsewhere.
3. **Catalog rule** of §7, for platform Apps. It comes before any org can own an
   app. Proves: an old list removes nothing; a permission removed and added again
   gives nobody access.
4. **Org-owned outside apps at the issuer, with consent**, as one slice: owner org,
   assigned id and audience, open list, role grants, secret, off switch, consent
   page. Needs ADR 0018's sign-out. Until all of it is there, the issuer refuses to
   create one. The runtime role gains writes only on the columns this needs, and
   the startup check covers them. Proves refusals: a member, an agent, another
   org's admin, a platform owner who is not an admin there, an admin removed during
   the change; a removed person at each of the four points in §6; a decision about
   another org; a grant on another app's permission; a machine token from before
   the secret was replaced.
5. **`apps/web` moves its app pages from sample data** to slices 1 and 4, and loses
   the Tools switches for outside apps (§8).

Every new route that changes something, and the consent page, checks the exact
`Origin`, refuses cross-site requests and cannot be framed.

Real data is connected to an app only after slices 1 and 2. An outside app gets a
real user only after slices 3 and 4 and ADR 0018's own gates.

## Review

R1: independent read-only review of `e2d084e8`, 2026-12-23. Verdict: changes
required, 3 must, 5 should, 1 nit. It checked the document against itself, the
earlier ADRs and the source. It states that it is **not** an adversarial security
review. All 9 findings were applied; three were later overtaken by R2:

| Finding | Severity | Applied as |
|---|---|---|
| M1 a platform owner could change an org's app, against rule 2 | Must | Removed; an emergency stop is listed as open |
| M2 "leaves the live decision alone" was not true | Must | The change to ADR 0018 §10 is named, for org-owned apps only |
| M3 the Chromium test was called proof | Must | Its actual coverage is stated; no client is qualified yet |
| S1 the prototype does not check the viewer's access | Should | Said in the opening |
| S2 read and write are not the gateway's effect class | Should | Overtaken: the design no longer needs the distinction |
| S3 no way to move existing Apps to release numbers | Should | Overtaken: no release numbers |
| S4 "shown once" did not say to whom | Should | §5, and the ADR 0018 rule it departs from |
| S5 slices left work without an owner | Should | Sequence; deletion is not supported |
| N1 bridge lifecycle | Nit | Overtaken: a reload gets no port |

[adr0015]: 0015-apps-clients-and-arclet.md
[adr0018]: 0018-stellarc-identity-provider.md

R2: independent threat review of `a2081405`, 2026-12-23, over 21 named attacks.
Verdict: changes required, 10 must, 6 should, 3 nit. Its two main code claims
(M1's live decision, M5's role grants) were checked against the source, and M2's
WebRTC claim was tested (§3). All hold.

| Finding | Severity | Applied as |
|---|---|---|
| M1 a live decision answers about any org; two points skip the open list | Must | §6: owner org only, four checked points |
| M2 the frame can send data out | Must | Tested and true. §3 no longer relies on the frame; the question comes before the app loads |
| M3 timing a click on the question; two apps at once | Must | Same change; ports tied to one version |
| M4 what a version is; races; lists and moves | Must | Terms, §2 |
| M5 admin removed mid-change; wrong formula; owner org could change; grants not scoped | Must | Terms, §5, §7 |
| M6 changing the address after consent; error redirects | Must | §6 |
| M7 nothing refused agents for artifact apps | Must | §1 |
| M8 lockout, mass removal and replay through permission lists | Must | §7: lists only add, a person removes |
| M9 tokens outlive a replaced secret or a switched-off app | Must | §5: refused at once, with what the issuer cannot reach stated |
| M10 unsafe order of slices; cross-site requests; database rights | Must | Sequence |
| S1 hidden channels through read tools and call logs | Should | §2: the owner cannot see others' calls. The rest is covered by the §3 assumption |
| S2 the accepted risk was understated; no way to withdraw | Should | §3 |
| S3 content written as the viewer | Should | §2 |
| S4 who can read an artifact; data in the page | Should | §3, *Open* |
| S5 limits; redirect rules | Should | *Open*; §5. **Not applied:** refusing private addresses and query strings, which self-hosted sites use and exact matching already covers |
| S6 an owner who left; approval address reaching the frame | Should | §1, §2 |
| N1 to N3 audience base, shared `sub`, names | Nit | §5, §6, §7, §3 |

The changes from R2 have not been reviewed again.
