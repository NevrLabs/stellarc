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
- **Amends ADR 0018 §10, for org-owned apps only** (§6). The live decision also
  refuses a person who is not on the app's open list, where today any member
  gets an answer, if an empty one. The token's `orgs` names the owner org only.
- **Leaves alone** token lifetimes, the shape of a decision's answer, platform
  Apps' decisions, and the Gateway contract of §11.

## Terms

| Term | Meaning |
|---|---|
| **artifact app** | A saved description: one artifact version (an HTML page), the tools it wants with a reason each, and the resources it works on. No server, no secret, no identity. |
| **outside app** | An App in ADR 0018's sense (a relying party), owned by one organization instead of the platform. |
| **viewer** | The signed-in person who has an app open. |
| **org admin** | A member whose `member.role` in that org contains `admin` or `owner`, read in the same transaction as the change. |
| **read tool** | A tool operation reviewed and marked as changing nothing **and** sending nothing to a third party. |
| **write tool** | Every other operation. An unmarked one is a write tool. |

## Decisions

### 1. The two kinds never mix

| | Artifact app | Outside app |
|---|---|---|
| Who adds or changes it | Any member. After that, its owner. | An org admin |
| Its own permissions and roles | None. A request to add any is refused. | Yes, only meaningful inside that app |
| Who can open it | Whoever can already read its artifact | An explicit list. Empty means nobody. |
| Secret | None | A client secret, shown once |
| Record lives in | Kernel | Issuer |
| Switched off by | Its owner or an org admin | An org admin |

One place owns each record, so no two stores can disagree about whether an app
is on. The app list in the UI reads both.

### 2. An artifact app call

The frame never gets a token, a cookie or a network. It holds one message port
to the shell. The shell sends the call to the server with the viewer's own
session, naming the app, its version, the tool and the arguments.

The server allows the call only if **all** of these hold at that moment:

1. the viewer is a member of the app's org and may read its artifact;
2. the app is on, and the version named is its current one;
3. the version lists this tool, and every resource the call touches;
4. the viewer may use this tool on this resource without the app;
5. for a write tool, the viewer has agreed to it for this version (§3).

Rule 4 is the operator's first rule. The app can only narrow it: nothing in the
app's record is ever a reason to allow something.

Resources come from the server's own lookup of the arguments, never from a list
the frame sends. A tool that cannot say which resource it touches cannot be
used by an artifact app.

The read or write mark is new. It is set per operation in the integration
catalog and is not derived from what the gateway records today: its effect class
is optional in places, has a fallback, and says nothing about third parties
(`apps/toolgw/src/openapi-operation.ts`).

It is also separate from approvals, which still apply. An operation that asks for
approval today asks for it here too, and the app cannot answer.

The call is logged with the viewer as actor and the app and version as the way
it was made. The server cannot prove a call came from the frame and not from the
viewer's own browser. That is acceptable because naming an app never adds
access; it only makes the log say "through Standup".

### 3. Why write tools need the viewer's agreement

"Only for people who can already use them" protects the organization. It does not
protect the viewer from the person who wrote the app:

> Bob, a member, makes an app. Alice, an admin, opens it. The app reads a
> private board with Alice's access and posts it to a channel Bob can read.

Every call there passes rules 1 to 4. Removing the network does not help, because
the second tool is the way out. So:

- Reading needs no question. A page with no network and no write tool has no way
  to send what it read.
- Each write tool asks once: "Let Standup, made by Bob, move tickets as you?" The
  shell draws the question outside the frame and shows the stated reason as the
  author's words.
- Agreement is per viewer, per tool, per version. A new version asks again, even
  with the same list of tools, because the code is what changed.
- The owner is asked too. There is no special case to get wrong.
- A search sent to an outside service carries data in its question. That is why
  a read tool must also send nothing to a third party.

An artifact version is immutable and identified by the hash of its content.

**Accepted risk:** after Alice agrees, the app may use that tool as often as it
likes and with any content, within her own access. Limits per app and viewer, and
the log, bound this; they do not remove it.

### 4. The frame

The prototype's frame is the starting point: `sandbox="allow-scripts"` with
nothing else, a content policy that starts from `default-src 'none'`, and a
shell page whose `frame-src 'none'` stops the frame from loading another address.
The server version keeps all of it. It needs no apps domain, because the frame
has no origin.

Every client, Chromium included, must pass all of the following before real data.
None is met yet. The prototype's test (`apps/web/e2e/shell.spec.ts`, Chromium
only) covers part of the first two: single attempts to read the page, storage and
cookies, to `fetch`, to navigate the window, and to navigate the frame once,
watched for half a second.

- The frame cannot reach the page, storage, cookies or the network.
- The frame cannot carry data out by navigating itself or the window, by any
  means: script, a link, a form or a refresh header.
- WebRTC, DNS prefetch and preconnect cannot carry data out.
- Safari, Firefox and the Tauri webviews behave the same. The desktop app's own
  content policy may also block the frame's inline script. If it does, the
  desktop app does not get artifact apps until that is solved; its policy is not
  loosened for them.

If a client fails any of these, artifact apps are off in that client.

### 5. An outside app belongs to one organization

`auth_app` gains an owner organization. Empty means the platform, which is every
App that exists today.

- **Add or change.** An org admin of the owner org, and nobody else: not a
  platform owner who is not also an admin there, and not an agent, even with an
  admin role. This is a human decision.
- **Id.** The issuer generates it. A chosen id would let one org take a name such
  as `billing` for the whole installation. The display name is free text and is
  never used for a decision.
- **Audience.** The issuer assigns it: a configured base address plus the id. An
  admin cannot type one. Otherwise org A could register org B's address, and an
  API that checks only the audience would accept tokens issued to org A's client.
- **Redirects.** Today's rules (exact, `https`, at most 16). Admin only.
- **Secret.** Stored as a keyed hash, as today, and shown once: in the browser of
  the signed-in admin who created or replaced it, in a response that is never
  cached or logged. The admin has to carry it to the app, which Stellarc does not
  run. An admin can issue a second one and then withdraw the first, so a leak can
  be fixed without an outage. At most two exist at a time. Apps that cannot keep a secret (single-page and mobile) are refused for
  now.
- **Off means off.** Switching an app off refuses new sign-ins and live decisions
  at once. Tokens already issued still verify for up to 5 minutes, which is ADR
  0018's rule and applies to any app that does not ask for a live decision.
- **No deletion.** Switching off is the only end an app has for now. Its id and
  audience are never reused.

### 6. Who can open an outside app

A list of people, teams, or "everyone in the organization". It is checked in two
places: before a sign-in code is issued, and again in the live decision. The
second matters because removing someone must also end what they already have.

- An app starts with an empty list, so nobody can open it.
- Only members of the owner org can ever be on the list.
- A user token for an org-owned app names the owner org only. It does not reveal
  the person's other organizations.
- The first time someone signs in to an outside app, the issuer asks them. The
  page names the app, the organization, the address they will be sent to, and
  what is shared. Platform apps still skip this page.

### 7. Permissions and roles inside an outside app

Effective permissions keep ADR 0018's shape, with one change:

> role grants ∩ the app's catalog ∩ (the org ceiling, **or** the app is owned by
> this org)

The ceiling limits what the platform lets an org have. An org's own app grants
things only inside that app, so requiring a platform owner to raise the ceiling
for each one adds a step and protects nothing. For the same reason an org admin
may set role grants, but only for permissions of an app their org owns.

**Keeping the catalog in step.** The app sends its own list of permissions, as
today. Three rules change, for every App:

| Gap today | Rule |
|---|---|
| Any deploy can win. An old version can read the current number and overwrite a newer list, and `If-Match: *` skips the check. | The app sends its own release number, which must be higher than the stored one. The same number with the same content does nothing; with other content it is refused. `*` is accepted only for the first list. |
| A confirmed removal keeps the role grants, so adding the permission back silently restores access. | A confirmed removal also deletes the grants and ceiling rows that name it, in the same transaction, with an audit row. Rolling an app back therefore never brings access back. |
| The app confirms its own removals. | For an org-owned app, an org admin confirms. Until then the old list stays in force. |

The release number belongs to the app. The issuer's own version and `If-Match`
stay, and still stop two writers from overwriting each other.

Moving over: every existing App starts at release 0, so its first list with a
number is accepted. From that release on, a list without a number is refused. No
issuer is deployed, so there are no outside clients to wait for. If an app sends
a number that is far too high by mistake, whoever manages the app (an org admin,
or a platform owner for a platform App) can set the stored number back. That is
audited and changes no permission.

A new permission gives nobody anything until an admin grants it to a role. So an
app sending its list is not "changing the app" in the sense of rule 2.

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
    frame["Artifact app frame: no origin, no network"]
  end
  subgraph kernel[Kernel]
    record[Artifact app record, versions, agreements]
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
| Frame → shell | Tool name and arguments, untrusted | The server decides. The prototype opens one channel per mounted frame and never replaces it; the real one closes it and opens a new one on reload (ADR 0015 §6). | Prototype |
| Shell → kernel | Viewer's session, app, version, call | Kernel, rules 1 to 5 | No |
| Kernel → tool gateway | The call as the viewer | Tool gateway, its own grants and approvals | No |
| Org admin → issuer | App settings | Issuer: admin of the owner org, same transaction | No |
| Browser → issuer, sign-in | Authorize request | Issuer: redirect, PKCE, open list, consent | Partly: no open list, no consent |
| Outside app → issuer | Machine token, user token | Issuer: live decision, now with the open list | Partly |

## Threats and answers

| Threat | Answer | Where |
|---|---|---|
| An author uses a viewer's access to copy data out | No network; write tools need the viewer's agreement | §3, §4 |
| An author swaps the code after people agreed | Versions are immutable; a new one asks again | §3 |
| A page inside the frame imitates Stellarc's question | Questions are drawn outside the frame. A frame can still draw something that looks like one, but agreeing there does nothing. | §3 |
| An app is shown under another org | Every record has an org, checked on every call | §2 |
| An org claims another org's address or name | Issuer assigns id and audience | §5 |
| An org admin registers a look-alike app to collect sign-ins | Owner org members only; consent page names the org and the address | §6 |
| A removed person keeps using an app | Live decision checks the list again | §6 |
| An old deploy brings back old access | Release numbers; removals delete grants | §7 |
| An org admin grants themselves platform rights | They can grant only permissions of an app their org owns | §7 |
| An agent creates or widens an app | Outside apps: humans only. Artifact apps: an agent may draft; a person publishes and is the owner. | §5 |

## Rejected

| Option | Why not |
|---|---|
| Give artifact apps their own permissions | Contradicts the operator's rule, and an app could then do what its viewer cannot. |
| Hand the frame a short-lived token | A page without a network has no use for one, and it could be passed out through a write tool. |
| Ask before every write | People stop reading the question. Tools that need that already ask for approval. |
| Ask once per app, not per version | The code can change completely behind an unchanged list of tools. |
| Let an admin agree for everyone | It would let one admin expose every colleague's access to an author's code. Revisit with evidence that asking is a problem. |
| Dynamic client registration | Rule 2 is that an admin decides. |

## Open

- **Do teams exist at the issuer?** The open list needs them. Until they do, it
  takes people and "everyone".
- **Org ids differ between the kernel and the issuer** (ADR 0018 *Open*). An app
  list that reads both stores needs one id. **Blocks slice 3.**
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
   two tools: list tickets and move a ticket. Includes publishing a version, the
   read or write mark, the agreement and its question in the shell. Proves: a
   viewer without access is refused; an unlisted tool or board is refused; an old
   version is refused; a write without agreement is refused; an unmarked tool
   counts as a write.
2. **The frame in every client**, against the list in §4.
3. **Org-owned outside apps at the issuer**: owner org, assigned id and audience,
   open list, role grants, second secret, off switch. `apps/web`'s form and
   settings pages move from sample data to this API, and lose the Tools switches
   (§8). Proves: a member, an agent, another org's admin and a platform owner who
   is not an admin there are refused; a removed person loses access at the next
   decision.
4. **The consent page.** Needs ADR 0018's sign-out.
5. **Catalog rules** of §7, including the move to release numbers. Proves: an old
   release is refused; a permission removed and added again gives nobody access.

Real data is connected to an app only after slices 1 and 2. An outside app gets a
real user only after slices 3 to 5 and ADR 0018's own gates.

## Review

R1: independent read-only review of `e2d084e8`, 2026-12-23. Verdict: changes
required, 3 must, 5 should, 1 nit. It checked the document against itself, the
earlier ADRs and the source. It states that it is **not** an adversarial security
review, so that gate is still open. All 9 findings are applied:

| Finding | Severity | Applied as |
|---|---|---|
| M1 a platform owner could change an org's app, against rule 2 | Must | Removed; an emergency stop is listed as open |
| M2 "leaves the live decision alone" was not true | Must | The change to ADR 0018 §10 is named, for org-owned apps only |
| M3 the Chromium test was called proof | Must | Its actual coverage is stated; no client is qualified yet |
| S1 the prototype does not check the viewer's access | Should | Said in the opening |
| S2 read and write are not the gateway's effect class | Should | A new, separate mark; unmarked means write |
| S3 no way to move existing Apps to release numbers | Should | §7: start at 0, recovery, what stays |
| S4 "shown once" did not say to whom | Should | §5, and the ADR 0018 rule it departs from |
| S5 slices left work without an owner | Should | Sequence; deletion is not supported |
| N1 bridge lifecycle | Nit | Boundaries table |

[adr0015]: 0015-apps-clients-and-arclet.md
[adr0018]: 0018-stellarc-identity-provider.md
