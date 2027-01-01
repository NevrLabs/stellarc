# Stellarc Auth (issuer)

Stellarc's own identity provider: a Better Auth issuer with a data-driven App
registry. Each app has an audience, a confidential OAuth client and a
permission catalog; an access token says who somebody is, and a decisions
endpoint answers what they may do, live.

**Fixture-only.** The sign-in slice adds the sign-in page (email and password) and the
owner bootstrap, and people come in by invitation or from a file; there is still no consent page and nothing is deployed. The
gateway's existing Zitadel-client login (`packages/core-auth`) is unchanged,
and issuing a token never activates an app in the kernel registry
(`packages/apps`).

| File | Role |
|---|---|
| `src/issuer.ts` | Better Auth with email and password (sign-in only), `jwt`, `organization`, `oauthProvider` (and `admin` for the user ban model; its routes stay 404); JWKS; the route allowlist; token verification |
| `src/area.ts` | What an area may have, what its routes are given, and the helpers areas share |
| `src/areas.ts` | The list of areas, in order |
| `src/conventions.ts` | What every route does the same way: one page of a list, only names that are known, and which version a change is for (*Conventions*) |
| `src/platform.ts`, `apps.ts`, `catalog.ts`, `orgs.ts`, `roles.ts`, `members.ts`, `invitations.ts`, `agents.ts`, `settings.ts`, `users.ts`, `sessions.ts`, `app-sessions.ts`, `decisions.ts`, `sign-in.ts`, `passwords.ts`, `password-admin.ts`, `mail.ts` | One area each: its tables, the runtime role's rights on them, its startup assertion, its store and its routes |
| `src/audit.ts` | An area without routes: the audit trail, and `audit()` and `auditAll()`, the one place that writes in it (*Audit trail*) |
| `src/signin-throttle.ts` | An area without routes: how often a password may be tried, and from which browser (*Limits*) |
| `src/password-store.ts` | An area without routes: what is kept of a password, and the ways to change it (*Passwords*) |
| `src/password-rule.ts` | What a new password is held to, and its hash (*Passwords*) |
| `src/imports.ts` | An area without routes: people, organizations and memberships from a file (*Import*) |
| `src/import.ts` | Owner-only: the command for that. It reads the file and prints the answer |
| `src/recover-owner.ts` | Owner-only: makes one person a platform owner who can sign in (*A locked-out owner*) |
| `src/instance-command.ts` | Owner-only: opens a restored backup again, or a database that was moved (*Backup and restore*) |
| `src/owner-command.ts` | What those two share: the owner's connection, who runs it, what an error may say |
| `src/db.ts` | The issuer's own database connections, through Effect's SQL client, and their limits; running a statement, a transaction or a snapshot, and how many transactions of management run at once (`managed`). Better Auth keeps a `pg` pool of its own |
| `src/jobs.ts` | The one runner of what areas want done again and again, and the deleting of rows whose time is over (*Jobs*) |
| `src/refusals.ts` | The one place that records a 401 or 403: writes the first of a kind and counts the same ones after it (*Audit trail*) |
| `src/instance.ts` | An area without routes: which installation this is, and the one address its database belongs to (*Registry*) |
| `src/keys.ts` | The signing keys: which one signs, turning one over, throwing them away, and the proof at startup that the service can sign (*Keys*) |
| `src/secrets.ts` | An area without routes: the instance secret, and what everything else has instead of it. The only file that reads `STELLARC_AUTH_SECRET` (*The instance secret*) |
| `src/keys-command.ts` | Owner-only: the commands for the keys and the secret |
| `src/rights.ts` | Who may do what in the database: a migration sets it and compares, every startup compares again (*Rights*) |
| `migrations/*.sql`, `src/migrations.ts` | The numbered steps that make the tables, Better Auth's included; their order; running and comparing them |
| `src/migrate.ts` | Owner-only migrate: the missing steps and the rights in one transaction, with the installation's id and secret, then first signing key, first platform owner, platform pin |
| `src/main.ts` | The server: startup refusals, the runtime role check, limits, body reading, caller authentication, finding a route, recording and answering refusals |
| `src/mail-templates.ts` | What mails say, and their one layout |
| `src/places.ts` | How many requests are answered at once, by who asks (*Limits*) |
| `src/*-check.ts` | The fixture checks, one per area, each on its own disposable PostgreSQL cluster |
| `src/check-harness.ts` | What the checks share |
| `src/breach-fixture.ts` | Stands in for the public list of stolen passwords. No check asks the real one |

## Adding a feature

Add two files (three with a table), and edit the list and this README:

1. `src/<area>.ts` exports `area`, a plain object of type `Area` (`src/area.ts`).
   Only `restore` is required:
   - `restore`: each of its tables, and what happens to the rows after a backup is
     restored: `clear`, `keep`, or `{ sql }` that ends what must stay ended
     (*Changing a table*). `{}` for an area without tables.
   - `grants`: all that the runtime role may do, by table, as `GRANT` takes it
     (*Rights*). It cannot read a table that no area names, a new Better Auth
     plugin's included.
   - `assertReady`: throws `unready("<what>")` when a trigger or constraint that
     holds one of the area's rules is gone. Never for `grants`: those are compared
     without a line of yours.
   - `expires`: what happens to the rows of a table with an expiry once it is over: the
     columns that say when, and they go a day later, or `keep` (*Changing a table*).
   - `jobs`: other work to be done again and again (*Jobs*).
   - `events`: every kind of audit row it writes, with one sentence that says what
     happened, and `to` when only the platform or only the organization may see it.
   - `routes`: method, path, the audit kind of a refusal, who calls, and the work.
     A path is literal segments (letters, digits, `-`, `.`) and named values:
     `:app`, `:domain`, `:hash` (SHA-256 in hex), `:file` (one of the route's
     `files`), or any other `:name` for a plain id. An email address never goes
     in a path. `body` and `types` replace the usual body limit and media type.
     The caller is a `person`, a `browser` not signed in yet, an `app`, or
     `public`: anyone, from anywhere, with no `Origin` check. A `public` route
     is never told who is signed in: its request has no cookie.
     `caller: "person"` means signed in, **not** allowed: the route hands `who`, the
     person and their browser session, to its store call, which asks what they may do,
     first in the transaction of its read or change: a read `requirePlatformOwner` or
     `requireOrgReader`, a platform owner's change `ownerWithLocks`, a member's change in
     their org `actingMember`. It gets the whole
     `body` or `query` and checks it after that (*Conventions*). `about` names the
     subject and org of a refusal, never the actor.
2. `src/<area>-check.ts` is one `await check(async () => { ... })` with the
   feature's cases. `await start()` gives it a running issuer. Name it exactly so:
   the runner finds it by name, and fails if a check has another name or no cases.
3. `src/areas.ts`: import the area and put it in the list.
4. New tables: a step in `migrations/`, as *Changing a table* says.
5. This README: the new tables under Registry and the new routes under Routes,
   which says that everything it does not list is 404.

What has to be secret in the database, or compared with something secret, goes through
`secrets`, which every area's routes are given: never read `STELLARC_AUTH_SECRET`, and never call the library's
`symmetricEncrypt` (*The instance secret*).

### Conventions

| Topic | Rule |
|---|---|
| Path and fields | `/v1/<plural>`, `/v1/orgs/:org/<plural>[/:id]`; an action is `POST .../:id/<verb>`. `snake_case`; times in ISO 8601, but for `expires_at`, in seconds as in a token |
| Order of checks | Origin, caller, **authority**, input, existence. Authority and what it is for share one transaction, for reads a `SNAPSHOT`. So a stranger gets the same recorded 403 whatever they send and whether it is there or not. Only a body that is not JSON, broken, too large, too slow or no object, or one request too many at once, is refused before that |
| List | `page(query)`: `limit`, 1 to 100 and 50 without one (400 `invalid_limit`), and `after`, the `next` of the page before (400 `invalid_cursor`). The answer is `{ "<plural>": [...], "next": "..." }`, `null` at the end. Sorted by a unique key, compared under the collation it is sorted under. No offset and no totals |
| Known names | `known(body, [...])`: another field is 400 `unknown_field`. `parameters(query, [...])`, for a read: another parameter, or one twice, is 400 `unknown_parameter`. The answer says the name, up to 64 characters. A route that needs no body does not read one, but for the mail test, which refuses one that names anything. So **update this service before a caller that sends a new field, and roll it back after that caller**: an older one answers 400, which an app takes for a failing issuer, for everyone |
| Versions | What is replaced whole is read with an `etag`, an opaque string, and changed with `If-Match: "<etag>"`, or `*` for whatever is there. What a `PUT` makes is made with `If-None-Match: *` (201). Neither is 428 `precondition_required`, both or anything else in the second 400 `invalid_precondition`, another version or making what is there 412 `precondition_failed`. `precondition()` reads them with the input; `compare` the tag with what is read after the lock. An app's list of permissions has a number as its version and looks at `If-Match` only (*An app's list*). A change that changes nothing is 200 and writes no audit row |
| Give and take | What several people change bit by bit, as a member's roles, takes `{ add?, remove? }` and no `If-Match`: two who change different ones at once both get what they asked, and neither undoes the other. The answer has what there was (`previous`) and is now |
| Errors | `{ "error": "<code>", ... }`. 400 for the input, 401, 403, 404 `unknown_<thing>`, 409 for a clash. A 401 or 403 is recorded, a 400 is not |
| An app's route | The app, that the path is its own, and its scope come before the body. The transaction of its answer asks `callingApp` first: the app may be off by then, or have another client |

`src/routes-check.ts` walks over every route in `areas`, so a new one is in it
without a line: `Origin`, `Sec-Fetch-Site`, no credential, someone who owns nothing,
an app on another app's path, unknown names, and other spellings of its path. A route that is rightly different is
named there with the reason. Add what is new about yours: a kind of id that is
really there (`there`), and a field or parameter with a wrong value (`wrongFields`,
`wrongQueries`). It cannot see that an app's route forgets a scope: prove that in
your own check.

A store function asks the database through `src/db.ts`. A statement is an Effect:
nothing is sent until it is run. `run(sql`...`)` runs one, and `transaction` runs
several on one connection. What a route with `caller: "person"` asks, a read too, is a
`transaction` called `managed`: at most two of those run at once (*Limits*), and
`src/routes-check.ts` fails for a route that doesn't wait its turn. It does not see what a
route asks after that, so look for a second question yourself. In a transaction
every statement and every helper that reads takes `yield*`; one without it is **silently skipped**, an audit row too.
Never `run` there, or call a store function that does: that is another
connection, which sees nothing of the transaction and holds none of its locks.

```ts
return managed(
	sql,
	Effect.gen(function* () {
		const owner = yield* ownerWithLocks(sql, who, org);
		const { name } = known(body, ["name"]);
		yield* sql`UPDATE ... SET name = ${name} WHERE id = ${id}`;
		yield* audit(sql, `user:${owner}`, "thing.change", `thing:${id}`, { org });
	}),
);
```

The audit row comes **last** (*Audit trail*). Throw a `Refused` to take all of it back. `SNAPSHOT` as the last argument makes
it reads of one moment. Prove both: leave the transaction out and see a case fail.

If two people can make the change at once and only one may win (one name, one
version, "at least one must remain"), prove it with the harness's `overlap`.
`Promise.all` does not: usually the second starts after the first is done.

```ts
const answers = await overlap("auth_audit", [change, otherChange]);
assert.deepEqual(answers.map((r) => r.status), [200, 409]);
```

It stops every change after its checks and before its commit, so without a lock
all of them succeed, every time. A 401 or 403 is written to `auth_audit` too, so
one that came too early also waits: if the loser gets one, assert its `error` as
well. `during(lock, call, change)` is for a right that
is taken away while the call waits for `lock`. Take the lock first and read in
the next statement: what was read before the wait is old. So a change stays in the
usual isolation: under repeatable read the lock's own statement fixes what is seen.

**Every change that only a platform owner may make goes through `ownerWithLocks`** (`src/orgs.ts`). It
asks for their session, ban and role, in one statement; takes the locks; and asks again.
Asked first, so that a stranger never waits. `actingMember` does the
same for whoever runs an org, with that org's lock alone. A change that both may make, as a
new name for an org, goes through `ownerOrAdmin`, also there: somebody can be both, and what
they still are after the wait is enough, if the lock for that is held. `src/routes-check.ts` takes their
right away while each changing route waits: demoted, removed, banned, signed out. Add yours
to its `changes`. Whoever signs out, is banned or runs out of time in the moment between
the second question and the commit still gets that one change: it counts as made before.

**Locks are taken in one order**, or two changes can wait for each other:

1. the platform org, *shared* by the changes of its owners, so that they do not wait for
   each other, but do for whoever changes the platform org itself,
2. the org that is changed (`lockOrg`). For the platform org that is the lock of 1, taken
   once and alone: two that shared it first would wait for each other,
3. a person's password, their row in `account`: whoever changes it, and a sign-in with one
   before it answers. Then their sessions, by id: whoever ends some (`endSessions`), and an app that opens or
   ends an app session on one. A reason that is kept about a person also looks at their
   `"user"` row, after 8. Whoever deletes a person, who needs that row alone, therefore holds the
   lock of 1 alone: everybody who writes such a reason shares it,
4. an app's row: `FOR NO KEY UPDATE` for its list, its name and addresses, switching it off or on, and for whoever deletes one of its
   permissions. Opening an app session (`FOR KEY SHARE`) does not wait for that, but does for whoever replaces the client (`FOR UPDATE`).
   Whoever switches one off takes `stellarc-auth:sign-in-apps` right before: one at a time, or the last two could go at once,
5. permissions, by name: `FOR KEY SHARE` for whoever grants one, `FOR UPDATE` for whoever
   deletes one,
6. an agent's row,
7. the address of a new account: whoever makes one for the same address waits,
8. the audit row.

Whoever deactivates, reactivates or deletes a person (*People*) takes 1 alone, also when the
person isn't in the platform org: nobody accepts a link, is imported, is made an owner or gets a password
meanwhile. Then 2 for each of the person's orgs, and for those with a link for them or by them, by id. Then 3.
A deactivation writes the `"user"` row before it takes the sessions: a sign-in under way shares that row
from its session to its commit, so its session is there to be ended.

The count of a try of a password is a transaction of its own, before the hash, and holds
nothing else. Whoever forgets such counts does it after the password of 3 and before the sessions.

An import takes 1 and 2, for every org in its file, and 7 before 3: nobody who holds a
person's sessions waits for an address. It locks the sessions of everybody it signs out
before its first audit row. `recover-owner.ts` does the same for the platform org, after a lock
of its own that only it and the migration's first owner take. `instance-command.ts` takes the
migration's lock, with every issuer stopped.

A turn of `managed` comes before all of them, and whoever holds a lock never waits for
one. Leave out what you do not need, and never go back. Whoever waits for one longer
than 2 seconds gets 503 `unavailable`, and nothing has changed.

A case that hangs ends the file, after printing
which statement waits and who holds the lock.

Three things are not an area's to add. A Better Auth plugin, or one of its own
routes, goes in `src/issuer.ts`. A new kind of caller goes in `src/area.ts` and
`v1()` in `src/main.ts`. So does a path outside `/v1/`.

`main.ts` does the rest for every route, so a new one cannot forget it: an unknown
path or method is 404, the caller is authenticated, a browser's change needs the
exact `Origin`, a 401 or 403 is recorded before it is answered (the same one again
within a minute is counted: in a check, `minuteLater()` first), and any other
failure is a 503. Two routes that could answer one request refuse to start.

Run one check, or all of them:

```
bash tools/spikes/auth-llmgw/run-checks.sh auth-issuer-<area>
bash tools/spikes/auth-llmgw/run-checks.sh auth-issuer
```

## Changing a table

Every change is one SQL file, `migrations/<area>-<what>.sql`, its import and one
line at the end of the list in `src/migrations.ts`. It runs once per database. Two branches
that both add a step conflict on that line, which is wanted: the second goes last.

1. Never edit, move or remove a merged step. Its checksum and its `old_code_ok` are
   in every database, which then refuses the build.
2. Literals only, no constants from the code: a step means the same in a year.
3. Add; do not remove. `old_code_ok: true` promises that **every** build since the
   last `false` step still works on the result, alone, not only the one before. So a drop
   or a rename is `false`, unless none of those builds uses what goes away.
4. A step that meets bad rows refuses and names them, or repairs them with an
   audit row. It never guesses.
5. Every foreign key to `session`, `"user"`, `organization` or `member` gets an
   index. A `SECURITY DEFINER` function sets its `search_path`. A trigger has the name
   of its function, which begins with the table's (`auth_agent_final` on `auth_agent`),
   and no `WHEN`, and no other trigger uses that function: any other is refused as a
   stranger's. Two for the same event run in the order of their names:
   `auth_audit_withhold` needs the number that `auth_audit_stamp` gave the row.
6. No `COMMIT`, and nothing that cannot run in a transaction: PostgreSQL refuses it
   and the whole upgrade is undone.
7. Name the table in its area's `restore` and `grants`. A table that no area names
   is refused as a stranger's.
8. Say in an area's `expires` what happens to the rows once every column named like an expiry
   (`expir`, in any case) is over. Without it nothing starts: `undeclared_expiry`. `["expires_at"]`: they go a day
   later. With more columns, a row goes a day after the last of them is over. `keep` when
   somebody still needs them, with the reason beside it. Rows that go need an index that begins with the first
   column, a check looks for it, and the runtime role needs `DELETE` and an `UPDATE` of some column, to lock them.
9. Never make `auth_instance` anew. Its seal is the number that PostgreSQL gave the table, so
   the database would count as a restored one (*Backup and restore*).

`restore` says what a restored backup must not bring back. `clear` what a person
or program gets back by itself or with one click: sessions, tokens, consents, open
invitations. And what must not keep anybody out: the counts of wrong passwords. `keep` the rest: people, roles, clients, settings. A table that is
cleared may not take kept rows with it. The check fails on a table that no area
names. `instance-command.ts restored` does it (*Backup and restore*): first the
SQL of an area, any number of statements but no `COMMIT`; then all tables to `clear` in one
statement, which PostgreSQL refuses while a kept table hangs on one of them. Should that
happen, stay stopped: a corrected area (or a step that ends the reference) is the way, never
a cascade by hand. That SQL must also work on a backup from before a later step.

`auth_secret` is kept. So a backup opens with a `STELLARC_AUTH_SECRET` that opened the database
when it was made, and with no later one.

**A kept table comes back as it was when the backup was made.** Whoever was banned,
removed, demoted or given a new password since is as before, a temporary password from then too, and an agent disabled
since is active again. The database cannot list them: its audit rows since then are
gone too. The command prints which tables those are, and since when changes are lost.

**Upgrading Better Auth, or adding one of its plugins:** it never changes the
database by itself. `bun src/migrate.ts --plan`, with the owner's settings below,
prints the SQL it wants on a migrated database; that goes into a new step. The
plan misses an index or link that is new on a column that is there. The check does
not: it lets Better Auth make its tables in an empty database and compares.

**Rights.** The runtime role has the rights that `grants` lists, column by column,
and nobody else but the owner has any. A migration that is told the role takes every
other right back, whoever has it, so a line that gets narrower or goes away counts from
the next migration on. Then it compares what PostgreSQL says with the lists, and so does every
startup: on tables, columns, sequences, functions and the schema `public`, for every
role and for `PUBLIC`. A change needs a step only if a table changes.

- Name columns after `UPDATE` when not all of them change:
  `SELECT, INSERT, UPDATE (status, "updatedAt")`. `FOR UPDATE` needs one of them.
- No function may be called by anyone but the owner; a trigger's needs no such right.
  The first `SECURITY DEFINER` function that the issuer calls needs a list of its own.
- The migration leaves its lists as the comment of `auth_migration`. An older build
  that starts on a newer database compares with those. `old_code_ok: true` therefore
  also promises that no build since the last `false` lost a right it uses.

**A case for a step with rows:** `migrateTo("<the step before>")` from the harness,
put the rows in, `migrate()`, look at them.

## Registry

| Table | Holds |
|---|---|
| `auth_migration` | One row per step this database has: its place, id, checksum, whether older builds still work with it |
| `auth_instance` | One row: the installation's id, `inst_<32 hex>`, the origin that this database belongs to, where the database is (`sealed_*`) and how often a backup of it was restored (`restores`). The runtime role only reads it (*Backup and restore*) |
| `auth_secret` | The instance secret, encrypted: one row for each version of it and each `STELLARC_AUTH_SECRET` that opens it (*The instance secret*) |
| `jwks` | Better Auth's: the signing keys, the private half encrypted. `"createdAt"` says since when a key signs, `"expiresAt"` until when; either may be ahead (*Keys*) |
| `auth_app` | One row per app: id, audience, the name that people read, OAuth client id, the version of its list of permissions, whether it may hold app sessions, what signing out ends, and since when, by whom and why it is off. A trigger keeps the id and the audience for good (*An app's client, and switching it off*) |
| `"oauthClient"` | Better Auth's: each app's client, with the hash of its secret and where a sign-in may return to. One that was replaced stays, `disabled`. The runtime role adds rows and changes `disabled` and `"redirectUris"`, never a secret |
| `auth_app_session` | One row per app session: the key's hash, the app's client, the browser session, the user, what signing out ends. Gone with the browser session |
| `auth_app_session_token` | The ids of user tokens already used to open one |
| `auth_settings` | One row: how long a sign-in lasts, and a "stay signed in" one; how often a password may be tried, and what a new one is held to (*Passwords*) |
| `auth_signin_throttle` | The wrong passwords since the last right one, for an address or a person, and for each browser that is known there. The address is a keyed hash, whether it has an account or not (*Limits*) |
| `auth_password_state` | Of a person's password: whether it is a temporary one and until when, when it was changed, and the SHA-256 of the hash that a sign-in stored anew, for the import |
| `auth_password_token` | The pages that ask for another password, by the SHA-256 of their token. Gone when one is used, or a day after its time |
| `auth_permission` | The app's registered catalog, one `<app>:<resource>:<action>` per row, and since when the app no longer lists it (`unlisted_since`, empty while it does). Never deleted by the runtime role (*An app's list*) |
| `auth_org_ceiling` | What an org may ever be granted, each a row of `auth_permission`. No rows means nothing |
| `auth_role` | The roles of each org: key, the name that people read, who made it. `admin`, `auditor`, `member` and `owner` are in every org, also without a row (*Roles*) |
| `auth_role_grant` | What a role grants in an org, each a row of `auth_permission`. Gone with the role |
| `organization` | Better Auth's: the orgs. Id, name and when it was made; `slug` is the id again, because Better Auth wants one. The runtime role adds rows and changes `name`, nothing else (*Organizations*) |
| `member` | Better Auth's: who is in which org, once at most, and the keys of the roles they hold there, in `role`, joined by commas (*Members*) |
| `invitation` | Better Auth's: the open invitations. `id` is the SHA-256 of the token in the link, `role` as in `member`. A row that was accepted, taken back or replaced is gone (*Invitations*) |
| `"user"`, `account` | Better Auth's: people, and their passwords' hashes. The runtime role adds rows, for a first owner who has no account (*Invitations*) and a first password (*Passwords*). Of a row that is there it changes the password, whether the person is `banned` and why, and blanks the rest when they are deleted: then `"deletedAt"` says when, and nothing changes the row again (*People*). It never writes `"banExpires"` |
| `auth_import_link` | Who is who here of what a file brought: the source, the kind, the source's own id, the id here, whether an import made it, what it wrote last (`written`: the SHA-256 of a password's hash, or a member's roles) and in which run. This service only empties `written`, when somebody is deleted; the runtime role could write anything there, and no other column (*Import*, *People*) |
| `auth_platform` | The platform org pin, written once |
| `auth_audit` | One row for every change and every recorded refusal: number, time, actor, kind, subject, organization, details (*Audit trail*). Append-only for the runtime role |
| `auth_audit_head` | One row: the newest number and time in `auth_audit`. The runtime role has no right on it |
| `auth_audit_private` | What was typed or brought along about a person, beside its audit row: `reason`, `address`, `device`. Gone with the person. The runtime role can delete a person's and read none (*Audit trail*) |
| `auth_agent` | Agent identities, one org each: id `agent_<32 hex>`, a name unique in its org, `active` or `disabled`, who created and who disabled it |
| `auth_agent_role` | The roles an agent holds in its org (never `owner`) |

**The installation's id** tells an app this Stellarc Auth from another one, made by
another migration, at the same address. The owner migration makes it once, at random, and records `instance.create`;
a database from before it had one gets it the same way. It is public and proves
nothing alone. It stays the same after a restore. The runtime role only reads it.
A copy has the same id, keys and secrets: at the same address, apps cannot tell it from
the original.
Should the row ever be lost, put it back before you run a migration, with the id from
the backup or from `instance.create`: a migration would make a new id, and so another
installation. Put the row back with `one`, `id` and `origin`, as it was: the migration then writes where the
 database is (the seal), and nothing else of it.
It is in every access token and in the answers an app relies on, as `instance`, and in
both discovery documents, as `stellarc_instance`.

**An app is given five things**, all in the answer of `POST /v1/apps` but the address: this
address, its audience, its client id and secret, and `instance`. The Gateway takes them as
`GATEWAY_STELLARC_AUTH_ORIGIN`, `_AUDIENCE`, `_CLIENT_ID`, `_CLIENT_SECRET` and
`_INSTANCE`, the server as `KERNEL_STELLARC_AUTH_*`: all five or none. Each binds its database
to the address, audience and id, and believes no other Stellarc Auth from then on
([Gateway README](../stellarc-gateway/README.md), *One Stellarc Auth only*). The server does
so when it first starts with them, before it serves anything; its login owns that table, so
there it holds against a mistake and not against the server itself. To bind it to another one,
stop every server on this database and start one with the new values and
`KERNEL_STELLARC_AUTH_REBIND=<instance>:<number>`, as the refusal without it says. It is good for
that one change. **Only with data that may be lost:** what the server keeps for an organization
goes by the organization's id, so whoever has that id at the other Auth gets it
([ADR 0018](../../docs/adrs/0018-stellarc-identity-provider.md), *Open*).

*Updating to the version with this:* first Stellarc Auth, so that it has an id. For an app that
is there already, `SELECT id FROM auth_instance` says it. Then the Gateway: the fifth variable,
its owner migration with all five, its start. Then the server: the fifth variable, its start.

**The database belongs to one address**, the `STELLARC_AUTH_ORIGIN` of that migration.
With another one neither the issuer nor a migration runs, and nothing is changed:
`This database belongs to <origin>`. So a copy of production does not start as a
second Auth somewhere else. A database that is in use gets its address in the update
that adds this, so look at `STELLARC_AUTH_ORIGIN` before that one. No command changes
it yet. If it was mistyped, correct it as the tables' owner, and run the migration again:
`UPDATE auth_instance SET origin = '<the right address>'`. No audit row says so. That is
for a typing mistake only, not for moving an installation or starting a copy.

Tokens and answers say the id that the database has at that moment. Tokens are compared,
and the documents written, with the id from the start, because anyone can ask for
that. So when a database is replaced under a running issuer, its answers say so at
once, and it refuses every new token until it is restarted. When it is a restored dump there is
no id to say, and decisions, new app sessions and tokens are 503 until the backup is opened
again (*Backup and restore*). Only userinfo does not look
at the id: Better Auth checks that token itself. It says who somebody is, never what they
may do, and only while the token's session is in the database.

A permission is `<app>:<resource>:<action>` (for example `gateway:llm:stream`)
and its prefix must equal the app id. `auth`, `platform` and `system` are
reserved app ids.

**An app's list** can add, never take away. The app sends the names of all that its code
uses, with `PUT /v1/apps/:app/manifest`, whenever it starts, with the version it read before
(`GET`), or `*` for its first list.

- What is new is added, and gives nobody anything until somebody grants it.
- What the list lacks stays, with the day it went missing in `unlisted_since`, and **keeps
  working**: an older build of the app may have sent the list. Decisions, roles and ceilings do not
  look at that mark, and it may still be granted. Listed again, the mark is gone.
- No route removes a permission yet. A person will, and its grants with it. To stop one that is in
  use, take it out of the ceiling or the role.
- The list that the app has already, in any order, is 200 for any version in `If-Match`, `*`
  included, and changes and records nothing. Any other list raises the version by one and is
  recorded as `app.manifest`, with what was `added`, `relisted` and `unlisted`.

| Answer | When |
|---|---|
| 428 `precondition_required` | No `If-Match` |
| 412 `precondition_failed` | Another list, for a version that is not the current one, or for `*` when the app has a list already. Read it again. Also an `If-Match` that is no version, whatever the list |
| 400 `invalid_permissions` | A name that is none, or is another app's, or more than 256 |
| 409 `catalog_full` | With it the app would have more than 256 in all, those it no longer lists included: `max`, and how many are `registered`. Nothing was added |

The tables hold the same: a permission begins with its app (`auth_permission_prefix`), and a
ceiling and a role name only what is registered (`auth_org_ceiling_registered`,
`auth_role_grant_registered`). Nothing goes with a permission that is deleted: PostgreSQL refuses
that while anything names it. The issuer does not start without one of these, or without the
index `auth_permission_name` that they need.

### An app's client, and switching it off

All of this is for platform owners alone, from their browser.

| Route | What it does |
|---|---|
| `GET /v1/apps/:app` | The app: `app`, `name` (the id until it has one), `type` (`web`: people sign in to it; `service`: it only asks), `audience`, `client_id`, `redirects`, `off` (`null`, or `{ at, by, reason }`), `app_sessions`, `sign_out`, `access_token_seconds`, `version`, `created_at`. Never a secret or a hash of one. `GET /v1/apps` has the same for each |
| `PATCH /v1/apps/:app` | `{ name?, redirects? }` → the app. Id, audience and type are fixed when it is added |
| `POST /v1/apps/:app/client` | `{ client_id }`, the one it has now → 201 `{ app, client_id, client_secret }`, the secret this once |
| `POST /v1/apps/:app/off` | `{ reason? }`, up to 200 characters → the app |
| `POST /v1/apps/:app/on` | No body → the app, as it was before |

**A leaked secret: replace the client.** A new secret is a new client id too. The old client ends in the same
commit: its secret, its machine tokens, the user tokens and codes that it was given. Stellarc Auth needs no restart.

- **The app is down until it has both new values.** Give it `client_id` and `client_secret`, and restart it.
- **Replacing the server's client signs everybody out of the server:** its cookies are signed with a key made
  from that secret ([ADR 0021](../../docs/adrs/0021-browser-sign-in.md) §1). They sign in again without a password while Stellarc Auth still knows their browser.
- App sessions stay and belong to the new client. They are worth nothing without its secret. Moving them is one statement over
  every session of the app, under a 30 s budget: for an app with a great many, switch it off first, which is one row and at once.
- The answer never came? Read the app: when `client_id` is another one, it was replaced, and nobody has its secret. Replace that one.
- To be sure that nothing goes on meanwhile, switch the app off first. A replaced client of an app that is off is off as well.

This is not for routine: there is no time in which both secrets work.

**Off** stops everything here at once: signing in to it, exchanging a code, userinfo, machine tokens, its list of
permissions, app sessions and decisions, also with a token from before. The app gets 403 `app_off`, and 401
`invalid_client` at the token route. The one thing left is `POST /v1/sessions/end` with a token that it already
holds, so that people can sign out. That is a few minutes: it gets no new one. Nothing is deleted: after **on** the same secret, keys and settings work.
What an app keeps itself is out of reach, its own sign-ins too.

| Answer | When |
|---|---|
| 412 `client_changed` | `client_id` is not the one it has: somebody replaced it. Read the app again |
| 409 `already_off`, `already_on` | It is |
| 409 `last_sign_in_app` | No other app that is on has a redirect address. Signing in here starts at an app, so nobody could come back to switch it on |
| 409 `not_a_web_app` | `redirects` for a service |
| 409 `redirect_required` | An empty list for a web app |
| 400 `invalid_redirect` | See below. Also more than 16 |
| 400 `invalid_name`, `invalid_reason`, `invalid_client_id` | A name (up to 64 characters) or a reason that people can't read; no client id |

A **redirect address** is stored as it is given and matched to the letter; twice the same is once. It is `https`, at most 512 characters
of ASCII (another letter is written `%C3%A9`, a host as `xn--...`), without a space, user, password or `#`, not on Stellarc Auth's own host,
whatever the port, and without a `code`, `state`, `iss`, `error`, `error_description` or `error_uri` in its query: the answer to a sign-in adds those. An
address from before this rule stays until somebody changes the list. A change counts from the next sign-in on, and there is
no consent page: whoever may change it decides where codes go.

Every route of an app but signing out asks whether it is on, and whether its client is still its own, in the transaction of its
answer (`callingApp` in `src/area.ts`). `src/routes-check.ts` fails for a new one that never asks; that it asks inside that transaction
is for the route's own case.

Effective permissions for a user, an app audience and an org are
**role grants ∩ the app's catalog ∩ the org ceiling**, read in one
repeatable-read snapshot. A live decision reads the session, the ban, the
membership and those permissions in one snapshot too.

## Audit trail

A change and its audit row are one transaction. A 401 or 403 of a route under `/v1/`, and a
400, 401 or 403 of the token route, is recorded before it is answered (*Refusals* below); not one
for want of a place (*Limits*), nor what Better Auth refuses elsewhere under `/api/auth/`.
`audit()` in `src/audit.ts` writes all of them, but for `signin.ok`; `auditAll()` beside it writes the
many of an import at once.

**Every session that is made is a `signin.ok`**, with the session's id and its end (`expires_at`, in
seconds), however somebody signed in. A trigger on `session` writes it at the commit, so there is
never one without the other. When it can't be written, because somebody holds the newest number for
more than 2 seconds for example, the answer to a sign-in is 503, without a cookie. Sessions from before
the step `audit-sign-ins` have none.

| Column | Holds |
|---|---|
| `id`, `at` | The number and the time. The database chooses both: a trigger takes them from `auth_audit_head`, and the runtime role can name neither |
| `actor` | Who did it: `user:<id>`, `client:<id>`, `agent:<id>`, `service:<id>`, `directory:<id>`, `system:<what>` or `anonymous`. Anything else is refused. The owner's commands are `system:owner-command` |
| `kind` | `<thing>.<what happened>`, from an area's `events`. `.deny` means that Stellarc Auth refused. Never renamed or reused; its fields are only added to, but for `removed` of `app.manifest`, which nothing can write any more |
| `subject` | What it is about: `user:`, `client:`, `agent:`, `app:`, `org:` or `role:<org>/` and an id, or `platform`. For a refusal that knows no more, the route (`/v1/orgs/:org/ceiling`) |
| `org_id` | The organization it belongs to: `org` in the details, or nothing |
| `detail` | The rest, with `previous` when something was replaced. The rows of a ceiling or a role's grants from before the step `roles` have none. Those of `app.manifest` from before the step `catalog` have `removed`: what the app itself took away |

- **Numbers have no gaps and follow the commits.** Whoever has read up to number *n*
  never finds a new row below it, and a change that is undone leaves no hole. (Rows from
  before the step `audit-rows` may have some between them.) For that,
  the row in `auth_audit_head` is locked from the audit row until the commit, by
  one change at a time in the whole installation. So the audit row comes **last**:
  who takes another lock after it can deadlock with a change that does the reverse,
  and one of the two gets 503. An issuer that goes silent in between holds up everyone
  for 3 seconds (an owner's command for 30), then PostgreSQL ends its transaction. A
  repeatable-read transaction that writes one fails with 40001 whenever another audit
  row was committed since it began: take a lock and stay in the usual isolation, or
  begin again.
- **What can't stay for ever is beside the row.** Whoever records a change may put under
  `private` in the details a `reason` that somebody typed, an `address` and a `device`. A
  trigger takes the object out of every new row that has one, whoever writes it and whatever
  the kind, and keeps what it holds in `auth_audit_private`, with the row's number and the
  person it is about when the subject is one. Any other key under `private` is refused, and
  so is a `private` that is not an object. Both are committed or neither. When a person
  is deleted (*People*), or their `"user"` row by hand, what is kept about them goes and nobody else's,
  and every audit row stays.
  The start is refused with a rule or a trigger on the table, with a third trigger on
  `auth_audit`, with a table that is not logged, or without its key. Beside `private`, a `reason` is a code of this service, of a refusal or a
  diagnosis, and stays in the row. No route reads the table yet, and the runtime role
  sees no more of it than whose rows there are: `SELECT * FROM auth_audit_private` as the tables' owner.
  A restored backup brings back what was deleted since it was made. Only `session.end` by a
  platform owner, `user.deactivate`, `owner.recover` and `app.off` have a typed `reason` so far, and nothing has an `address` or a `device`.
- **Ids only.** No address, name, device, secret, token, hash of one, or typed text:
  the rows are never changed, so nothing in them can be erased. One id is a hash: an
  invitation's is the SHA-256 of its random token, and opens nothing. A failed sign-in names
  the account. When the address has none, or the password was too long to be tried, it is
  `email:<tag>`, a keyed hash: the same address gets the same tag, and it takes
  the instance secret to work one out. Who can read the trail can still sign in with a
  guess and see whether the tag is the same. It stays the same when `STELLARC_AUTH_SECRET` is changed. What is no
  address is `email:invalid`. Nothing that somebody typed in a path is kept: not the path,
  not an organization that does not exist, not what does not have the form of an
  agent's id. An app's own addresses are kept, for they belong to no person: the `audience` in `app.provision`, and the
  redirect addresses in it and in `app.change`, whole, with their query. So put nothing secret or personal in one.
  One thing is typed: `by` in `owner.recover`, `instance.restored`,
  `instance.accepted`, `key.rotate`, `key.replace`, `secret.add` and `secret.drop` is what
  whoever ran the command calls themselves. An address is refused there, and it proves
  nothing: with that login anybody can write any name.
- **Of passwords** there are `password.change`, `password.new`, `password.temporary`, `password.unlock`, `password.deny` and
  `signin.lock`, for platform owners alone. Who each is by and about, and what it holds, is under *Passwords*.
- **Of people** there are `user.deactivate { sessions, renewals, orgs_without_owner }`, `user.reactivate { sessions, renewals }`
  and `user.delete { orgs }`, by the platform owner who did it, for platform owners alone. `orgs` says where the person was a member
  and with which `roles`: ids and role keys only, and a name that is no key is counted (`roles_unnamed`). A `session.end`
  stands before each when anything ended.
- **Of apps** there are `app.provision`, `app.manifest`, `app.settings`, and four more, for platform owners alone:
  `app.client_replace { old, new }`, the two client ids; `app.off`, and `app.on` with `previous: { off_at, off_by }`; and
  `app.change { renamed, redirect_uris?, previous? }`, with the addresses before and after. Never a name, which somebody typed, nor
  a secret. The `reason` of `app.off` is beside the row, and in `auth_app` while the app is off. An app whose client
  somebody had disabled by hand is off since the step `apps-off`, which says so: `app.off` by `system:owner-command` with `why: "client_disabled"`.
- **What the owner's commands did.** `owner.recover`: what changed (`created`, `unbanned`,
  `password`, `owner`), how many sessions and renewals ended, how many `other_owners` there
  are and the roles held before (`roles_before`); never the password. A `session.end` with
  `why: "owner_recover"` stands before it when anything ended. `instance.restored`: the number and time of the
  newest row in the trail that no owner command wrote (`last_id`, `last_at`: a migration or
  a command run on the restored database first would make the loss look small), what the
  seal differed in, and how many rows went, by table (`ended`). `instance.accepted`: what
  it differed in.
- **The owner's commands for keys and secrets** write `key.rotate { by, id, previous, signs_from }`,
  `key.replace { by, deleted, created }`, `secret.add { by, slot, beside }` and
  `secret.drop { by, kept, dropped }`. Keys go by their public ids. A slot is 16 hex digits that name a
  `STELLARC_AUTH_SECRET` and don't help to find it, as long as that is a random one.
- **Nobody writes in the log of an organization that is not theirs.** A refused caller
  can ask for any. In a `.deny`, `audit()` leaves `org` only when the actor is a member or
  an agent of it at that moment, or when an app asked and the subject is. Otherwise it is
  `asked_org`, which `org_id` does not follow, or nothing if there is no such organization.

### Refusals

Anybody can be refused as often as they like, so not every refusal is a row.

- **The first of a kind is written** before it is answered. If that fails, the answer is 503, also for
  the same ones that came meanwhile and waited for it. What ends as a 503 is not counted. **The same one again within a minute is only
  counted.** Then one more row says how many there were: `reason`, `repeated` and `since`. So all
  refusals are the rows without `repeated`, plus the sum of `repeated`.
- **The same** is, for a person or an app: actor, kind, subject, reason and org. For a stranger: kind,
  reason and the route, or at the token route the registered client that was named. What they can make up is not
  looked at. When a count stands for several subjects its subject is `anonymous`, for several
  reasons its reason is `various`, and for several orgs it names none.
- **At most 1,000 are remembered, and 100 of one person or app.** Beyond that only who and which kind
  count, for a minute, with one entry more for each person or app and kind: as many as there are
  accounts, however much one of them asks. So one person or app writes about 200 rows a minute at most, whatever ids they name, and
  can't make what others are refused vague. Ten of them together can: when all 1,000 are taken, whoever
  comes next is counted that way too, until some are written.
- **A wrong password for an account is always a row.** The ten tries in 15 minutes of one browser that is known
  there, and of all others together, bound that (*Limits*). So is a wrong current password when somebody changes
  theirs. One for an
  address without an account is counted as a stranger's: there is no end of addresses. The same work is done for it, and
  taken back, or the time of the answer would say which addresses have an account. It never waits for another
  one's row, so of several at the same moment more than one may be a row. **Not quite the same:** a row that
  stays holds the newest number until its commit is on disk. With four tries for one address at once, an
  account took about 2 ms longer (median, 0.4 ms before this was recorded so). One at a time shows nothing.
- **Whose log a count is in** is decided when it is written, by the rule above. Who joins or leaves an
  org within that minute can have the first row in its log and the count not, or the other way round.
- **Passwords.** At `/v1/password` and `/v1/password/new` the kind is `password.deny`: `sign_in_required`,
  `origin_denied`, `cross_site_refused`, `user_banned`, `wrong_current_password`, and `sign_in_refused` for a
  banned person who has a page. When a platform owner gives a temporary password or unlocks somebody it is
  `manage.deny`, as at every management route, `protected_user` among the reasons. That unknown browsers are
  shut out of an address is no refusal but a row of its own, `signin.lock`, once.
- **People.** A platform owner who tries to deactivate, reactivate or delete one, themselves included, is
  a `manage.deny` with `protected_user`. Whoever is deactivated and signs in is a `signin.deny` with `sign_in_refused`,
  also when that came between the password and the session.
- **At the token route** the kind is `token.deny`. The reason is the standard `error` of the answer
  (RFC 6749, RFC 8707), or `other`. The actor is the client if its secret was right. The subject is the
  client if it is registered, or `client:unknown`. A new one is known as either only once this process
  has read the list again. A request that names it asks for that, once a second at most.
- A count that can't be written goes on, and is tried again a minute later. Stopping writes what is left, for at
  most 5 seconds, and logs how many it may not have. The process ends after 15 seconds at the latest, with
  exit code 1, also when the database says nothing any more, and cuts off what would have ended later. All of this is in memory, per process: a
  crash loses the counts that are not written yet, never a first refusal. That is about a minute of them, or
  more when writing them is slow or had failed. When the connection breaks just as
  a count is committed, it is written twice.

Every check ends with a look at all its audit rows. It fails on a kind that no area
names, a malformed subject, a row that something was written after, and any address, name
or credential that the check handed out. It proves no order: a lock, a delete, or a row
that has been written again since does not show. A kind that only a check writes goes in
`fixtureKinds`.

Rows from before the step `audit-rows` keep their number and time and were brought to
these shapes. Addresses in them became `email:erased`, what a refused caller had
asked for `asked_org`, and a path with a name in it only its beginning (`/v1/orgs`).

**After a restore** of tables and rows together (`pg_restore` of a whole dump),
numbers and times are as they were, and counting goes on from the newest in the
backup. So numbers that were given after it are given again, to other events: whoever
keeps a copy elsewhere must start again from there. A number alone is no place in the trail:
use it together with `restores` of `auth_instance`, and take both from the same read. `restores`
comes from the backup too, plus one: after the same backup is restored twice it is the same number twice,
so also compare the time of the row you stopped at. **Do not restore the rows alone**
(`--data-only`). In tables that a migration made, the trigger counts them as new, so
every row gets another number and the time of the restore. In empty tables from a dump
of the schema there is no head yet, so the first row fails and the table stays empty,
which `psql` only reports as a failure with `ON_ERROR_STOP`. With `--disable-triggers`
the rows keep both, but PostgreSQL leaves the trigger switched on in the usual
way instead of always, so the issuer refuses to start.

## Tokens

| Token | Subject | Lifetime |
|---|---|---|
| Browser session | user | 8 h unless set otherwise; using it never extends it |
| App session key | user, for one app | as long as the browser session |
| Access token (authorization code) | user, with `sid` | 5 min unless set otherwise for the app |
| Access token (client credentials) | the client itself, no `sid` | 5 min |
| ID token | user | 5 min |

There are no refresh tokens: `offline_access` is not offered, so every user
grant ends with its session (sign-out or its set length). A client signs the
user in again after that. Every access token is for exactly one app: a request
that names none, or only userinfo, is `invalid_target`. The provider would make
one that outlives sign-out.

An access token is a JWT signed with EdDSA and published at
`GET /api/auth/jwks`. Besides the standard claims it carries:

- `aud`: the app's audience. With the `openid` scope it is an array that also
  contains `<origin>/api/auth/oauth2/userinfo`.
- `azp` and `client_id`: the app's OAuth client.
- `orgs`: `[{ id }]` when there is exactly one org where the user has an effective
  permission of the app, and `[]` when there is none or more than one. It is no list of
  their orgs, only the one to take when a request names none. It has no permissions: ask
  for a decision. So a token does not grow with what a person holds. This service, the
  Gateway and the server refuse a person's token over 4,096 characters, so none is
  issued, and no longer one for an app itself either: the token route answers 400
  `invalid_request`, for a scope that is asked for hundreds of times, for example. An
  app's own token is not measured when it comes back, so a longer one of an older build
  works until it expires. A new app's address has at most 512 characters as it is
  stored. One that an older build registered with more stays, but when it has thousands
  its tokens are too long, and it gets none.
- `instance`: the installation's id (*Registry*), in an app's own token too. A token
  without it, or with another, is refused as any bad token is, except by userinfo
  (*Registry*). So the tokens from before the update that added it are too. An app
  gets a new one by itself after the 401. The Gateway and the server compare it too, so a
  person's tool gets 401 `issuer_token_invalid` from the Gateway until the person signs in
  again.

An audience cannot have claims of its own (`auth_no_custom_claims`): the provider would
put them over these.

ID token and userinfo carry identity only, never permissions or `instance`. Client secrets
are shown once, at provisioning, and stored HMAC-keyed with the first version of the
instance secret, for good: no change of a secret needs a new one for an app
([ADR 0020](../../docs/adrs/0020-who-may-add-apps.md)).

## Keys

One key signs all tokens. It can be turned over with nobody noticing, or thrown away at once.
The service only reads keys. Who has the owner's database login makes them, with the
service running:

```
export STELLARC_AUTH_OWNER_DATABASE_URL=... STELLARC_AUTH_SECRET=...
bun src/keys-command.ts list
bun src/keys-command.ts rotate --by "Rowan of operations" [--after <hours>]
bun src/keys-command.ts replace --by "Rowan of operations" --yes
```

`--by` is the operator's name, for the audit row (an address is refused: it would stay in the trail for good). `list` needs neither that nor the
secret. A refusal changes nothing.

- **`rotate`** makes a key that is published now and signs in 24 hours, or in 1 to 168. The
  present one ends at that moment. No restart: the service looks at every signature. Tokens of the
  old key stay good until they expire, and the key is published for 30 days after its end. One at a time: 409
  `rotation_pending`. The next `rotate` deletes the keys that are no longer published. Do it
  yearly, and when somebody leaves who could see the secret or the database.
- **`replace`** is for a leak. It deletes every signing key and makes one that signs now. It also
  helps when the key is damaged or gone, so it asks for no proof of the present one.

| After `replace` | |
|---|---|
| People and apps with a session key | Stay signed in: neither uses a signing key |
| This service | Refuses tokens of the old keys within 5 seconds of a key read, 6 if the database took a while to answer one (such a read is thrown away, not published), and so does an app that asks for a live decision, unless it still holds an answer: up to 60 seconds |
| An app that only checks signatures | Takes a forged token until it reads the keys again: up to 10 minutes with the library `jose` |
| The Gateway and the server | Get new tokens of their own. For up to 30 seconds they may refuse people's new tokens |
| Whoever has the key | May have the database and `STELLARC_AUTH_SECRET` too. This does not help against that (*The instance secret*) |

**A platform owner sees them** at `GET /v1/keys`, as `list` prints them: `state` is `next`,
`signing` or `retired`, with `signs_from`, `signs_until` and `published_until`. Never the private half.

**Better Auth's part.** It signs with the newest key that has not ended and publishes them all.
`getJwks` in `src/keys.ts` stands in between, so that one that waits is published and not used.
Read its `plugins/jwt/adapter.mjs` and `sign.mjs` again at every upgrade. Never set `rotationInterval`: the
service would make keys itself, unannounced, and has no right to. The dates are compared with the clock of each
process, so two whose clocks differ go over at different times. That harms nobody, as both keys are published.

## The instance secret

It signs the session cookies and the requests that a sign-in goes on with, hashes the apps'
secrets, and encrypts the signing keys and whatever an area seals. There are two layers:

- **the inner secret** does all of that. It is in the database, in `auth_secret`, encrypted. It has versions; so far
  there is one;
- **the outer one**, `STELLARC_AUTH_SECRET`, only opens the inner one.

So the outer one can be changed, and nobody is signed out, no app needs a new secret and nothing is
encrypted again:

1. With the present one as `STELLARC_AUTH_SECRET`, and the new one, 32 or more random characters, as
   `STELLARC_AUTH_SECRET_NEW`: `bun src/keys-command.ts secret add --by "Rowan of operations"`. From now on both start the service.
2. Restart every issuer with the new one as `STELLARC_AUTH_SECRET`, one by one. They work side by side.
3. With the new one as `STELLARC_AUTH_SECRET`:
   `bun src/keys-command.ts secret drop --by "Rowan of operations"`. From now on nothing else starts the service. One that still runs
   with another goes on until it is restarted.

**Going back** before step 3 is the old one again, and `secret drop` with that. After it, `secret add` the old one.
The owner migration and the key commands need the present one too.

| Says | Means |
|---|---|
| `STELLARC_AUTH_SECRET does not open this database` | It is none of those that were added, to the letter: a space or a line break makes another one. Nothing was changed |
| 409 `same_secret`, `already_added` | The new one is the present one, or opens the database already |
| 409 `nothing_to_drop` | Only the present one opens it. Was `secret add` run, and here? |
| `The instance secret in auth_secret is damaged` | Restore that table from a backup |
| `... does not open the signing key: ... or that key is damaged` | At the update that adds this. The right secret is what the service ran with. If that is the one given, the key is damaged: put back `jwks` from a backup from before; with no app yet, empty it as the owner and run the migration, which makes a key |
| `... opens an older key but not the one that signs` | Two secrets made these keys. Take the one the service ran with last, and run it again; if that is the one given, the newest key is damaged, as above |
| `... cannot be checked: this database has a client but no signing key` | Run the migration with the secret this installation had. If that is lost, so is the instance: restore a backup from before, or start anew |
| 409 `two_already` | Two secrets open it already. Drop one before adding a third |

**When it helps:** the outer one was seen, and the database was not. Whoever has had both, or an old
backup and the secret of that time, has the inner one, and a new outer one does not take it away. There is no command for that yet (*Not built*).
**In a database from before the step `instance-secret` the first inner secret is the `STELLARC_AUTH_SECRET` of that
time**, because everything in it was made with that. There, whoever saw that one needs only a copy of the database, today's too. A new installation has a random one.

**Losing every outer one cannot be repaired.** Keep it apart from the database. Keep an old one as long as a
backup that needs it.

**For every area:**

| Need | Use |
|---|---|
| To store something and read it again | `await secrets.seal("connection:<id>", text)` and `await secrets.open("connection:<id>", sealed)`. The purpose names what it is and **the row**: a value that is moved to another row does not open. One without a row is refused. Never change a purpose |
| To compare with something made before, as a tag or a cookie of ours | `secrets.stableKey("<purpose>")`: 32 bytes, from the first version, the same for ever |

A plugin of Better Auth needs nothing: it gets the versions.

## Routes

Everything not listed here is 404, including Better Auth's sign-up, its own
sign-in route (`/api/auth/sign-in/email`), sign-out, session JWT, client and
resource management, dynamic client registration, consent, organization and
admin routes.

| Route | Caller |
|---|---|
| `GET /.well-known/openid-configuration`, `GET /.well-known/oauth-authorization-server` | public; with `stellarc_instance` |
| `GET /api/auth/jwks` | public |
| `GET /api/auth/get-session` | browser session, `Sec-Fetch-Site: same-origin` only |
| `GET /api/auth/oauth2/authorize` | browser session (redirects to `/v1/sign-in` without one). Only as a page load: 403 `page_load_required` for a picture, a frame, a script's request or a page loaded ahead, by `Sec-Fetch-Dest`, `Sec-Fetch-Mode` and `Sec-Purpose` when the browser sends them |
| `GET /v1/sign-in` | browser, not signed in yet: the sign-in page for the signed authorize request in its query (400 unless the signature verifies) |
| `POST /v1/sign-in` | browser: form `email`, `password`, `oauth_query`, at most 16 KiB, exact `Origin` → 303 to the authorize result with the session cookie and the browser's own (*Limits*), or the page that asks for another password (*Passwords*) |
| `GET /v1/password` | anyone, from any site: the form to change a password. The same for everybody |
| `POST /v1/password` | browser session: form `current`, `password`, `confirm`, at most 16 KiB → a page (*Passwords*) |
| `POST /v1/password/new` | browser: form `token`, `password`, `confirm`, `oauth_query`, at most 16 KiB, exact `Origin` → 303 to the sign-in page. It signs nobody in |
| `POST /api/auth/oauth2/token` | OAuth client: `authorization_code` + PKCE, `client_credentials`; form body at most 16 KiB. A refusal is recorded as `token.deny` |
| `GET /api/auth/oauth2/userinfo` | user access token |
| `POST /v1/apps` | platform owner: `{ app, audience, name?, redirects? }` → 201 `{ app, name, audience, client_id, client_secret, instance }`, the secret this once |
| `GET /v1/apps?limit=&after=` | platform owner → `{ apps, next }`, by app id: 50, or `limit` up to 100. `after` is the `next` of the page before; `null` at the end |
| `GET /v1/apps/:app`, `PATCH /v1/apps/:app` | platform owner: `{ name?, redirects? }` → the app (*An app's client, and switching it off*) |
| `POST /v1/apps/:app/client` | platform owner: `{ client_id }` → 201 `{ app, client_id, client_secret }`, the secret this once |
| `POST /v1/apps/:app/off`, `POST /v1/apps/:app/on` | platform owner: `{ reason? }` to switch it off → the app |
| `GET /v1/apps/:app/manifest` | the app's own client credentials token with `apps:register` → `{ app, version, permissions: [{ permission, unlisted_since }], etag }`, with `"<version>"` as `etag` (*An app's list*) |
| `PUT /v1/apps/:app/manifest` | the same token; body `{ permissions }`, header `If-Match: "<version>"`, or `*` for the first list → `{ app, version, etag, permissions, added, relisted, unlisted }` |
| `GET /v1/keys` | platform owner → `{ keys: [{ id, algorithm, state, signs_from, signs_until, published_until }] }`, the newest first (*Keys*) |
| `GET /v1/settings`, `PATCH /v1/settings` | platform owner: `{ session_seconds, stay_signed_in_seconds, ... }`; 5 minutes to 30 days, and up to 90 days or `null` for no box. The ones for passwords are under *Passwords* |
| `POST /v1/mail/test` | platform owner: `{}` → `{ sent: true }`: one mail to their own address (*Mail*) |
| `PATCH /v1/apps/:app/settings` | platform owner: `{ app_sessions, sign_out: "all" \| "app", access_token_seconds }`; the last 60 to 3600 |
| `POST /v1/orgs` | platform owner: `{ name }` → 201 `{ id, name, created_at, etag }` (*Organizations*) |
| `GET /v1/orgs?limit=&after=` | platform owner → `{ orgs: [{ id, name, created_at, etag }], next }`, by id, in pages as `GET /v1/apps` |
| `GET /v1/orgs/:org` | owner or admin of the org, or platform owner → the org |
| `PATCH /v1/orgs/:org` | owner or admin of the org, or platform owner: `{ name }`, `If-Match` → the org |
| `GET /v1/orgs/:org/ceiling` | platform owner → `{ org, permissions, etag }` |
| `PUT /v1/orgs/:org/ceiling` | platform owner: `{ permissions }`, `If-Match` → the same, and `takes_effect: [{ role, permission }]` (*Roles*) |
| `GET /v1/orgs/:org/roles?limit=&after=` | owner or admin of the org, or platform owner → `{ roles: [{ role, name, builtin, permissions, outside_ceiling, people, agents, etag }], next }`, by role key, in pages as `GET /v1/apps` |
| `PUT /v1/orgs/:org/roles/:role` | platform owner: `{ name?, permissions }`, `If-None-Match: *` to make it (201) or `If-Match` to replace it → the role |
| `DELETE /v1/orgs/:org/roles/:role` | platform owner: `If-Match` → `{ deleted }` |
| `POST /v1/orgs/:org/invitations` | owner or admin of the org; a platform owner for its first owner: `{ email, roles }` → 201 `{ id, email, roles, expires_at, link }`, the link this once (*Invitations*) |
| `GET /v1/orgs/:org/invitations?limit=&after=` | owner or admin of the org, or platform owner → `{ invitations: [{ id, email, roles, invited_by, expires_at }], next }`, the open ones, by id, in pages as `GET /v1/apps` |
| `DELETE /v1/orgs/:org/invitations/:id` | owner or admin of the org, or platform owner → `{ revoked }` |
| `GET /v1/invitation?token=` | whoever has the link, from any site: the page to accept on. It changes nothing |
| `POST /v1/invitation` | browser: form `token`, `password`, and `name` for a new account, at most 16 KiB, exact `Origin` → a page. It signs nobody in |
| `GET /v1/orgs/:org/members?q=&limit=&after=` | owner or admin of the org, or platform owner → `{ members: [{ user, name, email, roles, banned, state, since }], next }`, by user id, in pages as `GET /v1/apps`. `q` is part of a name or an address (*People*) |
| `PATCH /v1/orgs/:org/members/:user/roles` | owner or admin of the org: `{ add?: [], remove?: [] }` → `{ org, user, roles, previous }` (*Members*) |
| `DELETE /v1/orgs/:org/members/:user` | owner or admin of the org → `{ removed }` |
| `POST /v1/orgs/:org/leave` | any member, for themselves → `{ left }` |
| `GET /v1/users?q=&state=&limit=&after=` | platform owner → `{ users: [{ id, name, email, email_verified, state, created_at }], next }`, by address, in pages as `GET /v1/apps` (*People*) |
| `GET /v1/users/:user` | platform owner → the same of one, and `orgs: [{ id, name, roles }]` |
| `POST /v1/users/:user/deactivate` | platform owner: `{ reason }` → `{ id, state, sessions, renewals, orgs_without_owner }` |
| `POST /v1/users/:user/reactivate` | platform owner → `{ id, state }` |
| `POST /v1/users/:user/delete` | platform owner, of somebody who is deactivated → `{ id, state }` |
| `GET /v1/users/:user/sessions?limit=&after=` | platform owner → `{ sessions: [{ id, created_at, expires_at, device, apps }], next }`, by id, in pages as `GET /v1/apps` (*Sessions*) |
| `POST /v1/users/:user/sessions/:session/end` | platform owner: `{ reason }` → `{ sessions: 1, renewals: 0 }` |
| `POST /v1/users/:user/sessions/end` | platform owner: `{ reason }` → `{ sessions, renewals }` |
| `POST /v1/users/:user/temporary-password` | platform owner → 201 `{ password, expires_at }`, once (*Passwords*) |
| `POST /v1/users/:user/unlock` | platform owner → `{ unlocked }`: whether there was anything to let go of |
| `POST /v1/decisions/authorization` | an app's client credentials token; body `{ token, org }` or `{ session, org }` → `{ subject, org, permissions, expires_at, instance }` |
| `POST /v1/decisions/orgs` | an app's client credentials token; body `{ session }` → `{ subject, name, email, orgs: [{ id, name }], expires_at, instance }` |
| `POST /v1/decisions/principals` | an app's client credentials token; body `{ token, org }` or `{ session, org }`, with `ids`, or with `limit` and `after` → `{ subject, org, principals: [{ id, name, image, active }], next, expires_at, instance }` (*Who is in an org*) |
| `POST /v1/sessions` | an app's client credentials token; body `{ token }` → 201 `{ session, subject, expires_at, sign_out, instance }` |
| `POST /v1/sessions/end` | an app's client credentials token; body `{ session }` → `{ ended: "all" \| "app" \| "already" }` |
| `POST /v1/orgs/:org/agents` | platform owner: `{ name }` → 201 the agent |
| `GET /v1/orgs/:org/agents/:id` | platform owner: the agent if it is active in that org |
| `POST /v1/orgs/:org/agents/:id/disable` | platform owner: the agent, now disabled |
| `PUT /v1/orgs/:org/agents/:id/roles` | platform owner: `{ roles }` replaces the agent's roles → `{ id, org, roles }`; 409 `unknown_role` with the ones that the org does not have |
| `GET /v1/orgs/:org/agents/:id/permissions?audience=<app audience>` | platform owner: `{ id, org, audience, roles, permissions }` for an active agent |

A platform owner is a member of the pinned platform org with the `owner`
role. An org's owners and admins are its members with exactly the role `owner` or
`admin`. Every `/v1` route that uses a browser session requires
`Sec-Fetch-Site: same-origin`, reads included: another host under the same
domain is refused, and so is a browser that does not send it (Safari before
16.4). The session cookie is `__Host-stellarc-auth.session_token`, which no
other host can set. Mutations that use a browser session, and sign-in, also
require a matching `Origin` header; `null` or none is refused. Responses send
`referrer-policy: same-origin`: under `no-referrer` a browser posts a
same-origin form with `Origin: null`.

Sign-in passes only `email`, `password`, the signed `oauth_query` and the browser's
`User-Agent` to Better Auth, and `stay` decides between the two set lengths; the session row
and the cookie get the same one. Success answers 303
to where the authorize request resumes (the app's callback with a code;
provisioned apps skip consent) and sets the session cookie; Better Auth's
JSON reply is never forwarded. A wrong password, or an email that is not a
valid address of at most 254 bytes as typed (the HTML `type=email` grammar
and Better Auth's own check; padding is refused, case is not), or a password over 128 characters, is 401 with the page again; a missing `oauth_query` or one whose
signature does not verify is 400; a banned user is 403 `sign_in_refused`,
also when the ban has expired (lifting it takes a write of its end, which the
runtime role cannot make). A 401 or 403 is recorded as `signin.deny`
against the account, or a tag (*Audit trail*). Whether there is an account or not, the answer
and the number of queries are the same. Before the password hash, at most 3 passwords
are hashed at once, and the tries of an address are counted (*Limits*, *Tries of a password*); beyond either the answer is 429 with
`Retry-After`. An invitation's page counts in the same three and the same tries. Password hashing (scrypt) runs in the request, outside any
transaction. A sign-in during which the password was changed is 409 `password_changed`, and has no session. The sign-in page's CSP omits `form-action`: the redirect after
the post goes to the App's callback on another origin.

The decisions endpoint accepts a session key of the calling app (*App sessions*)
or a user token issued to its own client and audience, with an unexpired live session and a user who is a
member of the org and not banned. Permissions are computed at call time, so a
ceiling or role change applies to the next call. Anything else is 401 or 403,
and every refusal is recorded (*Audit trail*).

Provisioned apps are first-party: the signed-in user is not asked to consent.
An app can request only its own audience; another app's audience is
`invalid_target`.

An unknown field in a JSON body, or an unknown or repeated parameter of a read, is
refused (*Conventions*). `/v1` bodies are JSON of at most 64 KiB unless a route names
its own limit (up to 1 MiB), read under a 10 s deadline (408 on expiry, 413 over the limit). The token and sign-in forms have 5 s.

## Limits

A request holds a place until it is answered. Fixed shares, per process, so that
strangers cannot use up what the Gateway, the server and people who are signed in
need:

| Who | Places | Told by |
|---|---|---|
| Apps | 44, one client at most 32 | the client's right secret in `Authorization: Basic` at the token route, or its client credentials token on a route with `caller: "app"` |
| Apps that ask for names (*Who is in an org*) | 12, one client at most 8, none of the above | the same token, on a route with `share: "names"` |
| Browsers signed in here | 8, one session at most 4, then the 24 below | a session cookie this issuer signed, on any `GET` and on routes with `caller: "person"`, from the issuer's own pages or as a page load |
| Everyone else | 24, at most 16 for routes with `caller: "person"` | the rest, wrong secrets and bad tokens too |
| Published documents and `/health` | none | the path. Everyone who asks for a document meanwhile shares one read |

- Beyond a share the answer is 429 `capacity` with `Retry-After: 1`. The Gateway
  and the server count a 429 to a decision as Stellarc Auth failing, and three in a row stop
  them asking for 5 seconds. One to a question for names (*Who is in an org*) counts for
  nothing. So one client must not ask more than 32 things at once, and 8 for names, over
  all its processes. A Gateway asks 4 and 2 for names; a server 8, 4 for names and up to 4
  sign-ins. That is room for two servers at once, as while a new version starts; with a
  third one names are the first to be refused.
- **Management runs two transactions at once**, reads included, so it never has more than
  half of the issuer's four connections, whatever one organization does. **Names have
  one turn of their own**, on the same terms. So one connection is always left that
  neither can hold. It is not kept for the live decisions that every app waits for: what
  else needs no turn uses it too, such as the short read of which app asks. Whoever has no
  turn waits, without a connection, and keep their place meanwhile. Who has no turn after 2 seconds gets the same 429 `capacity`: nothing
  was changed or recorded, and nothing of it runs later. The turn is around the
  transaction alone, not around reading a body or sending a mail. Decisions, tokens,
  sign-in, opening an invitation, everything else an app asks, the record of a refusal and
  that of a test mail need none. Accepting an invitation does, though nobody is signed in: it
  waits for an organization like any other change, and four strangers with links could
  otherwise hold all four connections. Only who has shown the right password, or uses a
  first owner's link, gets as far as a turn. A request whose client has gone meanwhile still gets its turn and may change what it asked for.
- Turns go in the order they were asked for, for all orgs together. Somebody who keeps
  asking for lists of a very large org can make others, a platform owner too, get a 429
  again and again. And a turn lasts as long as its transaction: when the database takes
  a statement and never answers, on a connection that stays open, until that connection
  is closed. Two of those stop all management, and one stops names, but neither stops a
  decision; a restart ends it.
- A place is taken before the body is read. Until then no request asks the
  database anything of its own: client secrets are compared with hashes in memory,
  which a try with an unknown one reads again, once a second at most. So an app's
  new secret counts as a stranger's for its first second. The cookie's signature is
  checked in memory too, so one of a session that has ended still counts here, and
  nowhere else.
- **What is recorded has a bound too** (*Audit trail*, *Refusals*): a flood of one refusal is usually two rows a
  minute, and a few more when the first ones overlap. Wrong passwords for an account have their own bound. The counts are written one at a time, on one connection. A new address with a wrong password still costs the
  database a row that it takes back, which its autovacuum clears away; the three hashes at once bound that.
- **Three passwords are hashed at once,** on all pages together, and whoever comes then gets 429 `sign_in_busy`. A hash holds a thread that
  signatures are checked in as well, of which there are four: with four hashes a live decision waited a quarter of a second for
  one, with three not even a millisecond (medians on one test machine).
- A sign-in, a change and a first refusal wait for each other at the newest number of the audit trail, for 2 seconds
  at most. Whoever holds it asks for no other connection or lock, so they can't wait in a ring. Sign-ins that wait
  hold up to three of the four connections of Better Auth for password hashes, so tokens and the look at who is
  signed in share the last one. A decision: every 5 seconds the next token is checked with keys that are read
  again there. When they can't be read the answer is 503, not a 401 for a good token.
- **An app that was switched off or replaced can work for a minute more at the Gateway and the server.** Each may use an
  answer again for up to a minute, and asks nothing meanwhile. Here it ends at once.
- A bad token on an app's route is a 401 even when there is no place, because that
  is what makes an app get a new one. It is recorded only when there is a place.
- Better Auth's own rate limiter is off. Behind a proxy it gives everyone together
  20 token requests a minute, or nobody a limit.
- A flood can still stop sign-ins with a password while it lasts, and a fast one
  slows every answer. Management leaves 8 places for signing in. People who are signed in
  get new tokens and manage as before, unless other people with an account
  here hold their 8 places: two sessions are enough, old ones too. Requests per
  second and per address, connections, and slow headers are for the proxy in front
  to limit. **Exempt the Gateway and the server
  there**: they ask on behalf of everybody.
- Each of Better Auth's queries, the shared read of the keys included, ends after 4
  seconds without an answer. A connection that died silently is replaced within about a
  minute. The issuer's own queries have no such limit when the network is gone.

### Tries of a password

Whoever knows an address must not be able to keep its owner out, nor guess for ever.

- **A browser that has signed in as somebody before counts by itself.** Each sign-in with a password leaves it a
  cookie, `__Host-stellarc-auth.device`, for a year: a random id, signed for that address. All other
  browsers together are one more count: without that cookie, with another address's, or with a made-up one. So a
  stranger's tries are never those of a browser that its owner uses.
- **It opens nothing.** It is no second factor and no sign-in, only whose tries are counted. Who steals it has
  ten more tries in 15 minutes for that one address, until the password changes: the cookie is signed for that
  moment too, so after a change every browser is new again, and the owner's browser gets a fresh cookie at the
  change or at the next sign-in. One browser keeps one: it is known for whoever signed in with it last.
  Whoever deletes their cookies, or comes with a new browser, is a stranger.
- **Ten tries in 15 minutes** for each, counted before the hash, right ones too, in one statement: of twenty at once
  ten are hashed. A right one forgets the count of its browser. Beyond it: 429 `sign_in_rate_limited`.
- **Choosing a first password on an invitation page counts nowhere.** Nobody is guessing a password there, and
  the invited person has no account to unlock yet: a stranger must not be able to shut them out first.
- **A lower `signin_max_streak` locks at once** a count that is already over it, and writes no `signin.lock` row:
  that row is written when a try is what takes the count over.
- **A person's own change can get a 409 `password_changed`** when a sign-in of theirs upgrades an old hash at that
  moment. Nothing changed; the page again works.
- **Many strangers with made-up addresses can fill the three hashing places** for a moment: there are no limits
  per client yet. They use up the shared count of each address they name, never a known browser's.
- **After 100 wrong ones in a row** all unknown browsers are shut out for a day, 429 `sign_in_locked`, however right the
  password is. A known browser is never shut out so: it only waits for its window. What is refused does not make the day longer. It
  is recorded once, as `signin.lock`. Only a platform owner ends it sooner (*Passwords*).
- **The same for an address without an account,** `Retry-After` included. The answer has a `message` for a person: to use a
  browser they have signed in with before, or to wait.
- **It is in the database,** so a restart forgets nothing, every process sees it, and other addresses push nobody's
  count out. A count that nobody touched for 30 days goes when a new one is made. Without the database there is no
  sign-in: 503. After a restored backup nobody is shut out.
- Somebody's tries of their current password, when they change it, are a third count, under their own id: neither uses up
  the other's.

How many, and how long, are settings (*Passwords*).

## People

An account is for all of a person's orgs, so only a platform owner finds, stops or deletes one. An org's owners and
admins remove the member instead (*Members*).

**Finding somebody.** `GET /v1/users` has everybody but the deleted, by address. `q` is part of a name or an address, in any case,
up to 100 characters. `state` is `active`, `deactivated` or `deleted`. The cursor is an id and never an address. If the person
it names was deleted since, their place is gone: 400 `invalid_cursor`, begin again. `GET /v1/users/:user` adds the orgs
they are in, with their roles.

An org's owner or admin finds the people of their org at `GET /v1/orgs/:org/members`, with the same `q`. They see
`state`, so that "can't sign in" has an explanation (a ban that has ended counts, which `banned` leaves out: it still keeps them out). They never see why, nor that the person is in another org, nor when the
account was made or where it is signed in.

**Deactivating** (`{ reason }`, as for *Sessions*) stops somebody at once and changes nothing else: they stay a member, and
keep their password.

- All their sessions, app sessions and renewals end. No sign-in, code, token or session key of theirs works, and
  a sign-in that is between its password and its session makes none: the database refuses a session for
  whoever is banned (`session_not_banned`), and one with a temporary password, which writes no session, gets no page (403
  `sign_in_refused`, recorded like any other). An app reuses an answer for up to a minute, as always.
- It never waits for an org to have another owner. `orgs_without_owner` says which have none now who can sign in:
  a platform owner can invite one there (*Invitations*).
- Nobody gives them a role meanwhile (409 `user_banned`), an import neither (its error `user_banned`), their own invitations open nothing, and
  `recover-owner` doesn't make them an owner (*A locked-out owner*).
- It is the same as the ban that an import writes for `disabled`, with your reason in `"banReason"` instead of `import`. A
  file that still says `disabled` closes the account again after a reactivation.
- It has no end. A ban with one is written only by the tables' owner, who has to take it away: 409 `expiring_ban`.

**Reactivating** lets them sign in again. No session, token or key from before comes back, and nothing they had made does either: their invitation links and
*choose a new password* pages are deleted, so a link made during a takeover opens nothing afterwards.

**Deleting** is a second step, for somebody who is deactivated. **There is no way back,** so the time to think is while they are
deactivated. Their id stays, because the audit trail and other services name it. Everything here that says who it was goes:

| Table | What becomes of it |
|---|---|
| `"user"` | The row stays, banned: `name` is `Deleted user`, `email` is `deleted:<id>`, which is no address, `image` and `"banReason"` are empty, `"emailVerified"` is false. The database refuses any other blanks (`user_erased`) and every later change (`user_final`) |
| `account`, `member`, `session`, `"oauthRefreshToken"`, `"oauthAccessToken"`, `"oauthConsent"`, `auth_password_state`, `auth_password_token`, `auth_audit_private` | Their rows go, sessions that were over too |
| `auth_app_session`, `auth_app_session_token` | Gone with the session |
| `verification` | Their codes that no app has exchanged go |
| `invitation` | The ones for their address go, in every org, and the ones they made |
| `auth_signin_throttle` | The tries of their address and their own go |
| `auth_import_link` | The row stays, so that no file brings them back, and loses `written`, which was made from their password |
| `auth_audit`, `created_by` of roles and agents, and `off_by` of apps | Stay. They hold the id |

Somebody with the same address can have an account again. It is another person, with another id and nothing from before.
What an app or another service keeps for itself is not touched, nor are backups. A trail from before may hold `email:<tag>` of
the address, which only the instance secret can work out (*Audit trail*).

**A new table that keeps something of a person** needs a line in `erase` (`src/users.ts`). `src/users-check.ts` fails for one that
refers to `"user"` until it is named there.

| Answer | When |
|---|---|
| 403 `platform_owner_required` | Before anything else, for an org's owner or admin too |
| 400 `invalid_search`, `invalid_state` | More than 100 characters, or a control character; another state than the three |
| 400 `invalid_reason` | As for *Sessions* |
| 404 `unknown_user` | There is nobody with that id |
| 403 `protected_user` | They are a platform owner, you among them: take the role `owner` in the platform's org from them first |
| 409 `already_deactivated`, `not_deactivated` | They are, or are not. To delete somebody, deactivate them first |
| 409 `expiring_ban` | See above |
| 409 `sole_org_owner`, with `orgs` | To delete them would leave these without an owner who can sign in. Invite one first |
| 409 `already_deleted`, `user_deleted` | They are deleted. The first for deleting them again |

## Sessions

A session is a person signed in here with one browser. A platform owner sees somebody's
sessions and ends one or all of them. An org's owners and admins can't: one sign-in is for
all of a person's orgs, so they remove the member instead (*Members*). `endSessions` in
`src/sessions.ts` is the one way to end a session, but for an app's own sign-out and its
limit (*App sessions*).

- **The list** has the sessions that are not over: when each was made and ends, the apps that
  hold an app session on it, and the `device`: what the browser calls itself, as it was at
  sign-in, plain printable characters only (any other becomes `?`), up to 512 bytes; `null`
  when none was sent and for sessions from before it was stored. Anybody can
  send any name, so it proves nothing. The address is not stored, and no answer has the
  session's token.
- **One that is over** is no session any more from that moment. Its row is deleted a day later, with its app sessions and
  the ids of the tokens they were opened with, and no audit row says so: the end was in its `signin.ok`. The access
  tokens that are stored go a day after their end too, and the renewals of outside apps. One that was renewed and is not over
  yet stays, because it shows that somebody uses a copy.
- **Ending one** ends its app sessions with it, as signing out of the browser does. Tokens of
  outside apps that renew themselves stay ([ADR 0021](../../docs/adrs/0021-browser-sign-in.md) §6).
- **Ending all** also takes those, whatever session they come from (`renewals`). What the
  person agreed to for an app stays. Nothing left to end is 200 with zeros, and no audit row.
  A renewal that is under way at that moment, for a session that is gone or expired, can
  survive: none is issued today, and 07-5 closes it before any is.
- **It counts at the next decision,** and an app reuses an answer for up to a minute. A code
  that was not exchanged yet is worth nothing. A token from before still passes a check of its
  signature alone until it expires, 5 minutes unless set otherwise.
- **It keeps nobody out.** Whoever knows the password signs in again, and a sign-in
  committed after the sessions to end were chosen stays: look at the list again. Only deactivating
  somebody keeps them out (*People*).
- **The reason** is 1 to 200 characters after trimming, without a line break. It is about that
  person and is kept beside the audit row, `session.end`, until they are deleted (*Audit trail*). The row
  has `by` (`admin`), `why` (`platform_owner`), how many sessions and renewals, and the apps.
- **An import ends all of somebody's too**, when it brings a new password or closes the account
  (*Import*): `by` is `system` and `why` is `import`, without a reason. So does making them an owner
  again (*A locked-out owner*), as `owner_recover`; a sign-in that completed on a database restored meanwhile, as
  `restored`. After a restore everybody's go with their tables, and `instance.restored` is the only row (*Backup
  and restore*).
- **So does another password** (*Passwords*), without a reason: `why` is `password_change`, where the browser that asks is kept,
  `password_temporary` or `password_new`. A sign-in with the old one that completes at that moment does not stay.
  Then `by` is `system`.
- **So does whatever stops a person** (*People*): `why` is `user_deactivate`, `user_reactivate` or `user_delete`, and `by` is `admin`. The reason
  is beside `user.deactivate`. The last two find a session only when somebody was banned by hand.

| Answer | When |
|---|---|
| 403 `platform_owner_required` | Before anything they ask for is looked at. A body that is not JSON is 400 first, as everywhere |
| 400 `invalid_reason` | None, only spaces, more than 200 characters, or some that can't be seen |
| 409 `use_account` | They end their own account's sessions; a platform owner may list their own. There is no page to sign out on yet |
| 404 `unknown_user`, `unknown_session` | There is nobody with that id, or the person has no such session now. One of somebody else's gets the same answer |

## Passwords

**A new password** has at least 15 characters by default (12 at the least, as `password_min_length` is set), whoever chooses it and wherever: a first owner by their link, the
platform's first owner, or somebody who changes theirs. Length is all that is asked: no digits or signs, and none expires. It is refused when

- it has fewer characters than the setting, as people count them, or more than 128 (`password_too_short`, `password_too_long`),
- it has a line break, which no browser's password field can type (`password_line_break`),
- it is the address or what stands before its `@`, in any case (`password_is_email`),
- it is on the public list of stolen passwords, [Have I Been Pwned](https://haveibeenpwned.com/Passwords) (`password_compromised`). The first five characters of its
  SHA-1 are sent there, nothing else, and nothing of who asks. Without an answer in 3 seconds nothing is set: 503
  `breach_check_unavailable`. A sign-in never asks.

**Two formats of hash.** New ones are `scrypt$15$8$3$<salt>$<key>`: scrypt with N = 2^15, r = 8 and p = 3, which says how it
was made. The ones from before are Better Auth's `<salt>:<key>`, a third of the work. Both are checked, in the same time. The next
sign-in with the right password stores an old one anew; whoever never signs in keeps theirs. An older build
can't check the new format, so it does not start on this database.

**To change it,** `/v1/password`: the current one, and the new one twice. That browser stays signed in, with its apps and
its end; every other browser and app is signed out, and the renewals of outside apps go. The app, or a bookmark, leads there: there
is no account page yet. A wrong current password is 403 `wrong_current_password`, and counts (*Limits*).

**A way back in for somebody else** is a platform owner's to give, and nobody else's: a password is for all of a person's orgs.

- `POST /v1/users/:user/temporary-password` makes one of 20 random characters. It is in that answer and nowhere else: pass it on by a way
  that you trust. It works for 3 days. All their sessions and renewals end, and their tries are
  forgotten. **It opens one thing:** at a sign-in, the page that asks for another password. There is no session before that, and
  at an invitation it is a wrong one. The new-password rule is not asked of it: nobody chose it, and nobody keeps it.
- The page works once, for 15 minutes; another sign-in gives another. Then they sign in with what they chose. If the request that led
  them to the sign-in is over by then (10 minutes), they start again at the app.
- A page that nobody used is deleted a day after its time (*Jobs*).
- Once its time is over it is a wrong password, and whoever has it is no owner who can sign in (*Members*). Give another.
- Somebody without a password gets their first that way, from an import for example (`first` in the audit row).
- `POST /v1/users/:user/unlock` forgets their tries and changes nothing else.

| Answer | When |
|---|---|
| 403 `platform_owner_required` | Before anything else, for an org's owner or admin too |
| 400 `use_change_password` | For themselves |
| 404 `unknown_user` | There is nobody with that id |
| 403 `protected_user` | They are a platform owner: else any one of them could become any other. The way back for one is the owner's command `recover-owner` (*A locked-out owner*) |
| 409 `user_banned` | Also when the ban has ended, as at sign-in |
| 409 `external_sign_in` | The account only signs in elsewhere |

What a page refuses, it says, and asks again. 409 `password_changed`: another change came first. 410: the page for a new one was used, is too
old, or another temporary password was given since.

**Settings,** at `/v1/settings`, for the next try or the next password:

| Setting | Without one set | From, to |
|---|---|---|
| `password_min_length` | 15 | 12, 64 |
| `password_breach_check` | `true` | `false` only for an installation that can't ask outside |
| `temporary_password_seconds` | 3 days | 10 minutes, 7 days |
| `signin_max_failures` | 10 | 3, 100 |
| `signin_window_seconds` | 15 minutes | 1 minute, 1 day |
| `signin_max_streak` | 100 | 10, 100 |
| `signin_lock_seconds` | 1 day | 15 minutes, 7 days |

An installation that can't ask outside makes its database first, without `STELLARC_AUTH_OWNER_EMAIL`. Then, as the tables' owner,
`UPDATE auth_settings SET password_breach_check = false`, which no audit row says, and the migration again, with the owner.

**What is recorded:** `password.change` and `password.new`, by the person about themselves, with how many `sessions` and `renewals` ended;
`password.temporary`, by the platform owner, with those, `expires_at` and `first`; `password.unlock`, by them too; and
`signin.lock`, by `anonymous` about `email:<tag>`, with the `failures` in a row and `until` when. None holds a password, a hash, a token or an
address. The `session.end` comes before them. Second factors, and what a Gateway holds of its own, are untouched by all of this.

## App sessions

An app whose `app_sessions` is on can turn a user token into a session key
([ADR 0021](../../docs/adrs/0021-browser-sign-in.md)): 32 random bytes, returned
once and stored as a hash. The key works for that app only and answers decisions
until the browser session ends, a ban or the setting stops it. It is off by
default: people's tools carry an app's user tokens, and only an app that keeps
its own browser sessions should be able to make them last.

- A user token opens one app session, once.
- `sign_out` is fixed when the app session is opened. `all` deletes the browser
  session and every app session with it; `app` deletes only this one.
- Ending an unknown key answers `already`, so a retry after a lost reply
  succeeds. That is true only because a row never goes away alone, except by its
  own `app` sign-out or, over ten app sessions for one app on one browser
  session, as the oldest `app` one. With only `all` ones the browser session ends
  instead, or the open is refused (`session_limit`) if the app is now `app`: such
  an app can never sign anyone out of the others by opening.
- Ending works for a banned user and with `app_sessions` off.
- Open, end and the limit are audited as `session.open`, `session.end` and
  `session.limit` in the same transaction, refusals as `session.deny`.

A settings change replaces only the fields it names, so a stale form cannot undo
another owner's change; the audit row keeps the previous values. Settings count
for the next sign-in, token or app session, not for existing ones.
Turning `app_sessions` off is the exception: it stops the app's keys at once.

## Mail

Stellarc Auth sends mail through one SMTP server, which its environment names.
There is no page for it: the password stays out of the database, and nobody can
make the issuer connect to a host of their choice.

| Variable | Value |
|---|---|
| `STELLARC_AUTH_SMTP_URL` | `smtps://user:password@host:465`, or `smtp://user:password@host:587`, where STARTTLS is required. User and password percent-encoded, or both left out |
| `STELLARC_AUTH_MAIL_FROM` | The one sender, a plain address |

- Neither set: mail is off. Only one, or a value that is not exactly right, a query
  included: the issuer does not start, and says which, without the value.
- The certificate is always checked, also under `NODE_TLS_REJECT_UNAUTHORIZED=0`. For
  a private authority, start the issuer with `NODE_EXTRA_CA_CERTS=<file>`. Only with
  `STELLARC_AUTH_LOOPBACK_DEV=1` does `smtp://` to `127.0.0.1` or `[::1]` go without
  TLS, for a development mailbox; not to `localhost`, which DNS can answer.
- With a user and password it always logs in, offered or not, and a server that
  refuses that gets no mail.

`POST /v1/mail/test` proves that it works. It mails the platform owner who asks, at
the address of their own account, and nobody else: a body that names anything is
400 `unknown_field`. It waits for the mail server, at most 20 seconds. Then it is
recorded as `mail.test`, with the result and no address. When the database fails in
between, the answer is 503 and the mail is sent but not recorded.

| Answer | When |
|---|---|
| 200 `{ sent: true }` | The mail server took it. That it arrives is for the owner to see in their mailbox: SPF, DKIM and DMARC are set up at the domain, not here |
| 409 `mail_not_configured` | Mail is off |
| 409 `email_unverified` | The owner's address was never proven to be theirs, so it may be a stranger's. The first owner's counts as proven |
| 409 `email_undeliverable` | The address ends in `.invalid`, or is not one people can sign in with |
| 429 `mail_test_busy` | Another test is waiting. One at a time, for everyone, so that a slow mail server never holds more than one of the 8 places of people who are signed in |
| 429 `mail_test_limited` | An owner's sixth in an hour, failed ones included. Counted in memory, per process: a restart forgets it |
| 502 `mail_failed` | `code` is `certificate`, `tls` (no STARTTLS, or the wrong port, for example), `connection`, `dns`, `timeout` (the mail may still arrive), `login`, `refused` (the sender, the recipient or the message), `protocol` or `unknown`; `smtp_status` is the server's number, or `null`. Its words are not passed on or logged: they can hold the address |

Mail has no images, links or tracking of its own. Turn click and open tracking off
at the mail provider too: it rewrites links.

## Organizations

A platform owner makes an org, and only its name is asked for. Its id is 32 lowercase hex
digits, chosen here. It never changes, and every other store accepts it as an org's id. Only an
import can give an org the id that it had somewhere else (*Import*).

- **Nobody is in a new org**, whoever made it neither, and nothing says who should be: a body
  with an `owner` is 400 `unknown_field`. A platform owner then invites its first owner
  (*Invitations*). Its built-in roles are there (*Roles*), it has no
  ceiling, so nobody may do anything in it. A ceiling and roles that a platform owner sets
  there work at once.
- **`name`** follows the rule for a role's name (*Roles*), else 400 `invalid_name`. Two orgs may
  have the same one. It is for people: nothing is decided by it. `/v1/decisions/orgs`
  says the new one with the next answer.
- **Renaming** is for its owners and admins and for platform owners, the platform's own org
  included. It changes the name and nothing else. The audit rows, `org.create` and
  `org.rename`, hold neither name.
- Who may not see an org gets 403 `org_admin_required`, the same for one that is not there. Only a
  platform owner is told 404 `unknown_org`.

The platform's own org comes from the owner migration, under the id it is given. A new one is
of `a-z`, `0-9` and `-`, not `-` first, at most 64 characters: two of these never
differ only in case, which the server cannot store as two orgs once an org's id is its slug
there. A database whose platform org was pinned with another id keeps it.

## Roles

A role belongs to one org: a key (`[a-z][a-z0-9_-]{0,63}`), which never changes, a
name for people, and the permissions it grants there. A member or an agent of the org
holds keys. Only a platform owner changes roles and ceilings, or reads a ceiling. The
org's owners and admins see its roles too: nobody can give what they cannot see.

- **`admin`, `auditor`, `member` and `owner` are built in.** Every org has them. They
  grant nothing until a platform owner says so, can't be deleted, and `name` for one is
  400 `builtin_role`.
- **`name`** has 1 to 64 characters and something to see, no control characters or line
  breaks, none that Unicode says are not shown or that turn the text around (but for the
  joiners that some scripts and emoji need), and no space at either end, else 400
  `invalid_name`. Names need not differ; the key says which role it is. Without one a new role is called as its key, and another one
  keeps its name. The audit row says `renamed`, never the name.
- **A role and a ceiling name permissions that an app has**, listed or not (*An app's
  list*), else 409 `unknown_permission` with those that none has, and nothing is written:
  once an app registered it, somebody would have it without anyone deciding that. So an app
  sends its first list before anybody can grant what is in it.
- **`outside_ceiling`** lists what the role grants and the org's ceiling lacks. That is no refusal. `takes_effect` in the answer to a new ceiling says which roles'
  permissions it switched on just now.
- **`people` and `agents`** count who holds the role. A role that anybody holds can't
  be deleted (409 `role_in_use`, with both). Open invitations that give it are taken back with it
  (`invitations` in the audit row). A disabled agent doesn't count: it is
  disabled for good and keeps its roles only as history. A banned person does.
- An org can't make more than 128 roles beside the built-in ones (409 `role_limit`). The
  step `roles` kept every name in use, even above that.

Decisions don't read `auth_role`. The step `roles` filled it with every name that a
grant, an agent or a member had. A name in `member.role` that can't be a key, because
of a capital letter or a space inside for example, became no role. It stays where it
is, grants nothing, as before, and is not in the list.

## Members

An org runs itself: its owners and admins say who holds which role there, and who has to
go. A platform owner sees the list of every org and changes it only where they are owner
or admin. In the platform org the same rules hold: its owners are the platform's, so only
they make another one, and its `admin` is no platform owner.

Whoever comes in does so by an invitation (*Invitations*), or by an import, which is the
owner's command (*Import*).

One function, `mayChangeRoles` in `src/members.ts`, says who may change what of whom.
Whatever writes `member.role` calls it, under the org's lock; an invitation too, when it is
made and when it is accepted. Three things don't: the owner CLI, an import, and a platform owner's
invitation of a first owner, which has its own rule (*Invitations*). In this order:

| Rule | Else |
|---|---|
| The caller is an owner or admin of this org. The answer is the same for an org that is not there | 403 `org_admin_required` |
| Only an owner gives or takes `owner`, `admin` and `auditor`, and changes or removes whoever holds one. Dropping one's own is free | 403 `org_owner_required` |
| Nobody gives themselves a role, owners included | 403 `own_role` |
| An org that has an owner who is not banned keeps one who can sign in: one without a password can't, nor one whose ban has ended, until it is lifted in the database. For leaving too | 409 `last_owner` |
| What is given is a role of the org | 409 `unknown_role`, with those that are not |
| A banned person gets nothing new. Taking from them works, and so does removing them | 409 `user_banned` |
| No change leaves more than 50 names, unless they are fewer than before | 409 `too_many_roles` |

- `add` and `remove` have at most 50 names each. The same name in both, or neither list,
  is 400 `invalid_roles`. `add` takes role keys (400 `invalid_role`). `remove` takes any text,
  because `member.role` may hold a name that is no role, from before there were rules. One
  that is not held changes nothing.
- Who has no role left is still a member, and may do nothing. They do not get the role
  `member` instead: it may grant something. Names are written once each, sorted. One that is no
  role stays as it is until somebody takes it; the audit row counts those
  (`previous_unnamed`) and does not write them, because somebody typed them.
- Nobody removes themselves (403 `own_membership`): that is leaving. Leaving an org that one
  is not in, or that is not there, is 403 `not_a_member`.
- Owners whose bans have all ended, and who are still signed in, can neither leave nor
  demote each other: none of them counts as the one who is left (`last_owner`). The way
  out is to make somebody an owner who has no ban at all.
- An org whose owners are all banned, or that has none, is not stuck: its admins do what
  admins may, and a platform owner can invite an owner again (*Invitations*). Not somebody who is a
  member already (409 `already_member`): they have to leave first.
- The platform org is the exception: without a platform owner who can sign in, or still is, nobody
  is left to invite one, and the owner CLI adds one only when the org lists none at all. The way back is
  `recover-owner` (*A locked-out owner*).
- Removing somebody also takes back an open invitation for their address in that org
  (`invitations` in the audit row), so that no older link brings them back.

**How soon it counts.** The next live decision knows of a role that was given or taken, or
of a person who is gone (`not_a_member`), and `/v1/decisions/orgs` leaves that org out. The
Gateway and the server may use an answer for up to 60 seconds after it arrived, and what
they let through before is not called back (ADR 0018, §10). A token's `orgs` stays as it was until
the token expires, which is why it is no authority. Nobody is signed out: they may be in
other orgs.

### Who is in an org

An app shows names and stores ids. `POST /v1/decisions/principals` tells it both ways round, for
the person who is looking, whose user token or session key it holds as for a live decision:

- **With `ids`**, 1 to 100 refs such as `user:<id>` and `agent:<id>`: those of them that are in the org
  now, each once, and `next` is `null`. Whoever is not in it is left out. The answer is the same for a person
  of another org, a deleted one, a `node:` and an id that somebody made up.
- **Without**: the org's members and agents, by ref, in pages as `GET /v1/apps`, with `limit` and `after` in the
  body. With `ids` those two are 400 `unknown_field`. A cursor is a position in the order of refs, not bound to
  one list: somebody who joins before that position while an app walks through is not in the rest of the walk.

`id` is the ref. `active` is false for a person who is deactivated (their `state` under *People*) and for an
agent that is disabled: both are still in the org, and what they did still has a name. There is nothing else about
anybody. A plain address in a `name` is cut, as the first owner's name is theirs, and people type them: of
`ann@example.com` it says `ann`. That is no promise about what people type: `ann @example.com` stays as it is.
`image` is an `https` address of at most 256 characters, else `null`. A row whose id is none
(`^[A-Za-z0-9_-]{1,64}$`), which only SQL writes, is not in the list.

- **Any member may look**, whatever roles they have, or none. They see no address and no role: those are for whoever runs the
  org (`GET /v1/orgs/:org/members`).
- The looker is asked about first, in the same snapshot and with the same refusals as a live decision. Then come 400 `invalid_ids`
  (none, more than 100, or one that is no ref), `invalid_limit` and `invalid_cursor`.
- **Apps of the platform only.** There are no others yet: the change that gives an app to an org refuses that app here
  ([ADR 0021](../../docs/adrs/0021-browser-sign-in.md) §2).
- An app asks with `principals` of `packages/core-auth/src/issuer-tokens.ts`. It keeps an answer for a minute at most, for that
  looker, org and question alone, and stores none of it. The server passes the question on for the web app, at
  `POST /orgs/:org/v1/principals`, with people's ids as tickets have them: without `user:`. Names never stop a decision
  ([ADR 0021](../../docs/adrs/0021-browser-sign-in.md) §5): they have places and a database
  turn of their own (*Limits*).

## Invitations

A link, and the password of the account with the address it was made for, make somebody a
member. There is no mail yet: whoever makes the link passes it on.

| Who | Invites |
|---|---|
| An owner or admin of the org | Anybody but themselves, with the roles that they could give a member who holds none (*Members*) |
| A platform owner | The first owner of an org that has no owner who can sign in, never themselves. The roles are exactly `owner`. If they run the org as well, also what the line above says |

**A first owner's link also makes the account**, when the address has none: the page asks for a
name and a new password (*Passwords*; at least 15 characters unless set otherwise). Until invitations are mailed, that is the only
invitation that can make an account; the owner's import is the other way in (*Import*). Anybody
else needs an account already, and the page says so.

Nobody proved the address of such an account, so it is not verified: UserInfo says
`email_verified: false`. `/v1/decisions/orgs` and the list of members give the address without
saying so. An app may show it, and must know a person by `subject`, as the Gateway and the server
do. Whoever uses the link first has the address here, also when it is somebody else's: the real
owner can't sign in, and links for the address reach the wrong account. The way out is to
deactivate and delete that account (*People*): its memberships go with it, so look at them first, and so do the
open links for the address. That is refused while it is the only owner of an org (`sole_org_owner`), as it is here most
often. Then the tables' owner deletes that `"user"` row, and in the same transaction the rows of `invitation` with that address, in
every org: another first owner's link for it would make the account again for whoever has that link. The real owner then gets an account by a new first owner's link, into an org that has no owner who
can sign in; elsewhere they need one made for them.

- **An invitation is no authority.** Whoever made it has to be allowed to make it when it is
  accepted too: without a ban, also one that has ended, with the roles they hold then, and for a
  first owner still a platform owner, of an org that still has no owner who can sign in. Whether
  they are signed in does not matter then. Nothing stores which kind a link is: it makes an
  account when whoever made it could make a first owner's link at that moment. The platform org has
  its first owner from the owner CLI: no link into it makes an account.
- **The token** is 32 random bytes. It is in the link and nowhere else: the database and the audit
  trail have its SHA-256, which is the invitation's id and opens nothing. The link is shown once.
- **It works once, for 7 days.** A new one for the same address in the same org replaces the old
  one. An org has at most 100 open ones (409 `too_many_invitations`).
- **Accepting signs nobody in** and changes nothing of an account that is there: not its name, its
  password or its other orgs. The page asks for the password and does not look at a session.
- **Whether an address has an account is not said** by any answer to an org's admin, nor by the
  page of their link: a wrong password and an address without an account get the same page after
  the same work. A first owner's link does say it, to whoever has it: its page asks for a name and a
  new password only when there is no account. An address that SQL wrote with a capital counts as none
  there, but gets no second account: the answer is 401.
- Whoever may take the roles from a member may take an invitation back that gives them, and a
  platform owner any. Replacing an open one is taking it back too: an admin can't do either with an
  invitation of an `owner`, `admin` or `auditor` (403 `org_owner_required`).

| Answer | When |
|---|---|
| 403 `org_admin_required` | As for members, and the same for an org that is not there. Only a platform owner is told 404 `unknown_org` |
| 400 `invalid_email`, `invalid_role`, `invalid_roles` | The address is none that can sign in, or the list has no role, more than 50, or a name that is no key. `invalid_roles` too when a platform owner who does not run the org asks for anything but `["owner"]` |
| 403 `org_owner_required`, `own_role`, 409 `unknown_role` | As for members. `own_role` also when the account that accepts is the one that invited |
| 409 `org_has_owner` | There is an owner who can sign in, so the platform's part is over |
| 409 `already_member` | Whoever has the address is a member. When accepting too |
| 404 `unknown_invitation` | There is no such open one in that org |
| 410, a page | The link was used, taken back or replaced, is over or none, or whoever made it may no longer. It says the same for all of these, and is not recorded |
| 401, the page again | Another password than the account's, a temporary one, or no account. Recorded as `invitation.deny`, with the account or the tag, as at sign-in |
| 403 `sign_in_refused` | The account is banned, or was and nobody lifted it |
| 429 | As at sign-in, and `capacity` for want of a turn (*Limits*) |

**The token is in the address of the page.** This service writes no address anywhere. A proxy in
front must not log the query of `/v1/invitation`. The pages themselves send only the origin as
`Referer`. An answer that is no page, a 503 for example, can still send all of it when the browser
asks for an icon, so leave the `Referer` from there out of the log as well.

`invitation.create`, `invitation.revoke`, `invitation.accept` and `user.create` hold the
invitation's id, ids of people, the org and role keys.

## Import

Brings people, organizations and memberships in from another provider, with their own ids if
they need them. Who has the owner's database login runs it, and names a platform owner:

```
STELLARC_AUTH_OWNER_DATABASE_URL=... bun src/import.ts people.json --by owner@example.com          # a dry run
STELLARC_AUTH_OWNER_DATABASE_URL=... bun src/import.ts people.json --by owner@example.com --apply
```

Without `--apply` it does all of it and then takes it back: the answer is the one that `--apply`
gives on the same database, but for `apply`, new ids included. It is one transaction, and one
import at a time. Either all of the file is written or nothing.

**The file** is JSON of at most 8 MiB and 5,000 records. More is several files of one source, each
with the orgs and people that its memberships name; `not_in_file` then lists those of the others. Only its owner may read it (`chmod 600`). A field
that is not here is refused.

Every organization of the file takes one of PostgreSQL's locks. A file of more than about a thousand
organizations may use them all (`53200`) and trouble other requests meanwhile: bring such a file in parts.

```json
{
  "source": "old-provider",
  "orgs": [{ "ext": "17", "name": "Lantern Works" }],
  "users": [{ "ext": "u-1", "email": "mira@example.com", "email_verified": true, "name": "Mira" }],
  "members": [{ "org": "17", "user": "u-1", "roles": ["crew"] }]
}
```

| Field | Means |
|---|---|
| `source` | The name you give the provider, `[a-z0-9][a-z0-9_-]{0,63}`. Always the same one: a second run knows by it what the first one did |
| `ext` | The id that the org or person has there, `[A-Za-z0-9._:\|-]{1,128}`. It is in the answer, so it can't be an email address. `members` names both by it, and both have to be in the file |
| `id` | The id it is to have here, `[A-Za-z0-9_-]{1,64}`, for what another store already keeps under it. Without it a new one is made. Two orgs' should not differ only in case, which is not checked: the server cannot store both once an org's id is its slug there. A person's never starts with `agent_`: that is a live agent's |
| `link` | The id of an org or a person that is here already. Only memberships are added, and the roles that they need; nothing else about it changes. Never with `id` |
| `email`, `email_verified`, `name` | As at sign-in and for a role's name. `email_verified` counts when the account is made, and not later |
| `password` | A hash of this service's own (`scrypt$15$8$3$salt$key`), or Better Auth's (`salt:key`). No other can be checked at a sign-in yet: it is dropped, with `password_dropped`. The warning says what became of the file's value; who has no password here after the run, banned or not, is counted, as `without_password` |
| `had_mfa`, `must_change` | The password is dropped: alone it would be less than they had, or one they were not to keep. So on a later run: while the password here is still what an import wrote, it is taken away (`passwords_cleared`), the person is signed out, and a file must bring one |
| `disabled` | Closes the account (`banned`, `banReason` is `import`): the person is `deactivated`, and a platform owner can reactivate them (*People*) |
| `identities` | `[{ issuer, client_id, subject }]`: dropped, with `identity_dropped` |
| `roles` | Role keys, at most 50. One that the org does not have is made, and **grants nothing** until a platform owner says so. `owner` only in an org that this source made, never the platform's |

**The answer**, on stdout, has the file's `sha256`, `apply`, what was done (`counts`), `errors`,
`warnings`, and `map`: every org and person of the file, by `ext`, with the `id` here, so that an app
that knows people by their old id can be told the new one. It names a record by its place
(`users[12]`) and its ids, never by an address, a name, a hash or a wrong value. With errors nothing
is written and the exit code is 1.

| Error | When |
|---|---|
| `file_readable_by_others`, `file_too_large` | Somebody but its owner may read, write or run it. More than 8 MiB, counted again once read: a pipe or `/dev/stdin` is no way round |
| `invalid_file` | No JSON, a field that is missing, unknown or of the wrong kind, an `ext` or a membership twice, `id` and `link` together |
| `bad_email`, `bad_name`, `bad_id`, `bad_role` | Not of the form above |
| `duplicate_email`, `email_taken` | The same address twice, in any case, or that of an account that is here. **Nobody is merged by an address:** if it is the same person, say so with `link`. Also when it is the old address of somebody in this file whose address changed at the source: they keep it here (`email_differs`), so `link` them or take the new record out |
| `id_taken` | An org or person here has the `id`, something is still filed under it, or any file made it here: one that was deleted since keeps its id, whoever deleted it |
| `unknown_org`, `unknown_user` | A membership names one that is not in the file, or a `link` one that is not here, or is deleted |
| `owner_refused` | `owner` in the platform's org, or in one that the source did not make |
| `user_banned` | A banned person, for good or for now, here or by this file, is given a role: the members route refuses that too, because it would count once they are let back in. Take the role out of the file: with `[]` they are a member all the same. What they hold already is not given |
| `role_limit` | The org would have more than 128 roles of its own |
| `link_dangling` | An earlier run made or linked it and it was deleted here, or the person left or was removed. Whoever did that meant to: take the record out of the file |
| `link_differs` | An earlier run made this one somebody else than the file's `id` or `link` says now, or the file now says `link` where an earlier run made it: a link changes nothing, so that is refused |
| `platform_owner_required` | `--by` is no platform owner, or one who is banned |
| `import_running` | Another import is under way |

`Nothing was imported: database error 55P03` or `40P01` on stderr means that somebody held a lock for more
than 2 seconds, or that two waits met. Nothing was written. Run it again.

**Running it again** with a later file of the same source is what it is made for.

- What was brought before is never made again. What is new is added. Nothing changed is no write and
  no audit row. When a file agrees with what is here but not with what an import wrote, the import lets
  that membership go (`members_released`, and `released` on its audit row): from then on no file changes its
  roles.
- A password or a member's roles are replaced only while they are what an import wrote. A sign-in that stored the
  same password in the newer format (*Passwords*) has not changed it. Whatever was
  changed here stays, with the warning `password_kept` or `roles_kept`.
- A password that the file drops (`password_dropped`) or no longer has (`password_gone`) is taken away
  while it is what an import wrote (`passwords_cleared`): the person is signed out and can't sign in until
  a file brings one, or a platform owner gives them a temporary one.
- An account closed here that the file no longer calls `disabled` stays closed, with `still_closed`. A
  file that closes the person named with `--by`, or takes their password, says `closes_runner`. Closed, they
  can't sign in, and if they are the last platform owner who is not banned, no import can run after it. Without
  a password they can't sign in either, but they can still run the command, and a later file brings one.
- Another name or address than here is only a warning (`name_differs`, `email_differs`), and so is what the
  file does not have any more (`not_in_file`). **Whoever has left the old provider stays here** until
  the file says `disabled`.
- It closes accounts and never opens one. An account that was opened again here, and is still
  `disabled` in the file, is closed again.
- Whoever gets another password, or is closed, is signed out everywhere, and nobody else is. A
  sign-in that completes at that moment can stay (*Sessions*).
- This is so for everybody the source made, also when they have become a platform owner since.

`import.run`, `import.org`, `import.user` and `import.member` hold ids and role keys, `by`, and the `run`
that they belong to. The first has the source, the counts and the SHA-256 of the file.

**Beside a running issuer.** This is so for a dry run too. Changes to the orgs in the file wait until it is done, and whoever waits
longer than 2 seconds gets 503. Sign-ins of other people and live decisions wait only while the
audit rows are written, at the very end: about half a second for 5,000 rows, and up to 2 to 3 seconds when 5,000
people are also signed out: then some get 503. An app that opens a session for somebody who is being signed out
waits from the moment their sessions are locked until the run ends, a dry run too. The run itself takes 4 to 10
seconds for 5,000 records with the database on the same machine, and half a minute or more when it is 3 ms away.

### Moving from another provider

1. Make a backup, and restore it somewhere once (*Backup and restore*, the rehearsal).
2. Dry run and `--apply` on that copy. Read the warnings and `without_password`: that count is who can't sign
   in here yet, because the file's password was dropped (`password_dropped`) or there was
   none. Their way in is a temporary password, one person at a time (*Passwords*).
3. `--apply` on the real one, early, **before anybody of the file is invited**: an invited person gets
   another id, and `link` can't change it. Grant what the new roles may do.
4. Run a new export again whenever you like.
5. At the cutover: stop all changes at the old provider, export, run it a last time, give the apps
   this service's address and the `map`. Everybody signs in again: no session comes along.
6. Delete every copy of the files: they hold the hashes of people's passwords.

**The way back** is to give the apps the old provider's address again. The import never touched it, so keep it
as it is for some weeks. What was changed here since, accounts and passwords, is not there.

## Agents

An agent is an identity Auth owns in one org, not a user: it has no `user`
row, no password or other credential, no session and no membership, so it
can never sign in and holds no permission through any app. Creating one
grants nothing. Its name (`[a-z][a-z0-9-]{0,62}`, never email-shaped) is
unique in its org for good; another org may reuse it.

Only the platform owner manages agents, with the browser session and exact
`Origin` every other management mutation needs. Create and disable write the
agent and an `agent.create` / `agent.disable` audit row (actor `user:<owner>`,
subject `agent:<id>`) in one transaction. Resolving answers the agent only
when it is active and in the org named in the path: an agent of another org
or an unknown id is 404 `unknown_agent`, a disabled one 403 `agent_disabled`.
Disabling is final (a second disable is 409 `agent_disabled`; there is no
enable route), and the runtime role can change only `status`, `disabled_by` and
`disabled_at`: it cannot delete, rename or move an agent. A 401 or 403
is recorded as `manage.deny` with the org, as `asked_org` when the caller is not of it (*Audit trail*,
*Refusals*, says when a count names none).

The database enforces the same, for the runtime role too: a trigger refuses
any change to a disabled agent (`restrict_violation`, so no reactivation and
no rewritten `disabled_by` / `disabled_at`), and the
`auth_agent_disabled_paired` check requires each of `disabled_by` and
`disabled_at` to be set exactly when the agent is disabled. Concurrent
disables serialize on the row: one succeeds, the other is 409, and one
`agent.disable` row is written.

### Agent roles

An agent holds roles of its org, set only by the platform owner with
`PUT /v1/orgs/:org/agents/:id/roles` (session and exact `Origin`). The list
replaces the agent's roles (`[]` revokes them all) and is recorded as
`agent.roles` with the new and previous roles, in the same transaction.
Each has to be a role that the org has (*Roles*), else 409 `unknown_role`; `owner`
is a human role and is refused, by the route and by the table. The org is locked
first, so that none of them is deleted meanwhile, then the agent's row, so a
role change behind a concurrent disable sees it: a disabled agent's roles are
frozen (409 `agent_disabled`). Another org's agent is 404 `unknown_agent`.

What an agent may do through one app is its **role grants ∩ the app's
catalog ∩ the org ceiling**, from `auth_role_grant` (the same role grants
members use), computed at each call: a role, grant or ceiling change applies
to the next resolution. The owner check, the agent's status, its roles and
the grants are read in one repeatable-read snapshot. A disabled agent is 403
`agent_disabled`; every 401 and 403 is recorded as `manage.deny`. Agent roles never reach the
human path: an agent is no member, so `effectivePermissions` and the
decisions endpoint never see them, and no agent is ever the platform owner.
Nothing here issues a token or delegates: an agent still holds no credential.

The runtime role gets `SELECT, INSERT, DELETE` on `auth_agent_role` (no
`UPDATE`). Startup checks
that the trigger fires ALWAYS on every update, its function body matches,
and the paired constraint has the expected validated expression. The runtime
must use origin mode and cannot have SET on `session_replication_role`.

### One-shot status grant (disposable issuer check only)

Only `run-grants-check.ts` creates the two fixture tables and opts into
`run-grant-fixture.ts`. There is no route, environment switch, production
migration, Gateway admission, delegated token or second budget. Run it with
`bash tools/spikes/auth-llmgw/run-checks.sh auth-issuer-run-grants` on a test host.

The database owner supplies a permitted client pair and one assignment per
run attempt: sponsor, org, agent, runtime and unique ephemeral Ed25519 key,
lease, Harness and Gateway clients and audiences, and `gateway:mcp:status`.
Harness presents its machine and sponsor access tokens to Auth only. Issue
and consume require the live pair, registered clients and resource links,
`harness:gateway:delegate` for the sponsor and the operation for both the
sponsor and active agent. `apps:register` identifies the machine scope; it
confers no delegation. Every decision takes a fresh repeatable-read snapshot.
Policy changes affect the next snapshot, not calls already in flight.

The locator is not authority. Consume requires the target machine and a
signature over the grant, assignment, run, attempt, runtime, identities,
target and operation. The window ends at the earliest of 30 seconds, the
original user token, session and lease. A live sponsor, platform owner or
permitted Harness can cancel by assignment or grant. A row lock serializes
changes; spent and revoked are final. An audit row that somebody else commits
meanwhile makes it decide again from the start, at most ten times. A simultaneous loser may get a conflict;
retry a cancellation against fresh state. Never refund a lost spend reply.
This proves one committed authorization, not exactly-once execution.

The runtime has read-only assignment bindings and pair policy; a trigger
limits state transitions. As with issuer policy writes, Auth code is trusted
to authenticate callers and audit changes; the SQL role alone is not a
security boundary against a compromised issuer. Denials are recorded after
rollback; an audit outage fails closed. Before real use, establish trusted
assignment and runtime identity, key custody, end-of-run cancellation,
issuer pinning and Gateway enforcement separately (ADR 0018).

## Running

```
STELLARC_AUTH_OWNER_DATABASE_URL=... STELLARC_AUTH_ORIGIN=https://auth.example \
STELLARC_AUTH_SECRET=<32+ chars> STELLARC_AUTH_PLATFORM_ORG=<org id> \
STELLARC_AUTH_RUNTIME_ROLE=stellarc_auth_runtime \
STELLARC_AUTH_OWNER_EMAIL=owner@example.com bun src/migrate.ts < password-file

STELLARC_AUTH_ORIGIN=https://auth.example STELLARC_AUTH_SECRET=... \
STELLARC_AUTH_DATABASE_URL=postgres://stellarc_auth_runtime:...@db/stellarc bun src/main.ts
```

Four more commands need the owner's database login. `bun src/keys-command.ts` turns the signing key
over and changes the secret, with the issuer running (*Keys*, *The instance secret*). `bun src/import.ts`
brings people in from another provider (*Import*); it needs none of the other settings. `bun
src/recover-owner.ts` lets a locked-out owner in (*A locked-out owner*). The issuer may go on during all
three. `bun src/instance-command.ts` is for a database that was restored or moved (*Backup and
restore*), with the issuer stopped.

Both database URLs must say everything: host, user, password and database. The
issuer's own client does not read the `PG*` variables or `sslrootcert`, and with
`sslmode=require` it checks the server's certificate.

**The database is Auth's own.** The issuer and its migration refuse one with a table
or view in `public` that is not theirs (an extension's may be there), and a table of
theirs with another owner. Before anything else they look, with PostgreSQL's own
functions alone, for what somebody else left there: a function or operator in `public`,
a trigger on a table, a foreign key to one. Those outlive the right that made them,
and PostgreSQL would run them as Auth. The migration runs as the tables' owner, which
need not be a superuser or own the database; `GRANT ALL ON SCHEMA public` to it is
enough. Nobody else should be able to create anything there while it runs. The Gateway uses a library with the same table names, so it
gets a database of its own; one server for both is fine. A login for backups is a
member of `pg_read_all_data` and holds no right by itself.

What the comparison does not see: superusers, logins with `REPLICATION`, whoever owns
the database, members of the tables' owner or of roles like `pg_write_all_data`,
whoever may add members to the runtime role, views and functions in other schemas, and
what a former owner of a table left on it. None of those is a right on a table, and
only the tables' owner or whoever runs the server gives them.

The migration runs the missing steps and sets the rights in **one transaction**: it
finishes, or nothing has changed. It refuses a `STELLARC_AUTH_SECRET` that is not this
database's (*The instance secret*). It waits 2 seconds for a lock and then gives
up; run it again. What it added is recorded as `platform.migrate { from, to }`; a
second run adds nothing. The installation's id and address are written in the same
transaction (*Registry*). The signing key and the first owner come after it, each
safe to repeat. It refuses, naming the step or the tables:

| Refusal | Means |
|---|---|
| `This database belongs to ...` | `STELLARC_AUTH_ORIGIN` is not the address this database was made for. At a startup too |
| `database_restored` | the database is not where it was sealed: it was restored from a backup, or moved. At a startup too, and for the import and `recover-owner.ts`. *Backup and restore* says what to do; no migration helps |
| `This database has no seal` | at a startup only: the owner migration writes it |
| `owner_recovery_required` | the platform's organization had an owner and has none any more. Only with `STELLARC_AUTH_OWNER_EMAIL`, and after the steps were made. `recover-owner.ts` makes one again (*A locked-out owner*) |
| `migration_changed` | a step was edited after this database had it |
| `migration_out_of_order` | the database and this build have different steps in one place |
| `STELLARC_AUTH_RUNTIME_ROLE required` | there are new steps for a database in use: the rights go with them |
| `bad_record` | the comment of `auth_migration` was changed. Only at a startup of an older build: run the newer build's migration |
| `member_twice` | a person is in an org more than once, which nothing in Stellarc Auth writes. It names each org and user id. Decide which row says what they hold, then delete the others as the tables' owner |
| `password_twice` | a person has more than one password row in `account`, which nothing in Stellarc Auth writes. It names each user id. Decide which one is theirs, and find out who added the other, then delete that one as the tables' owner |
| `bad_role_names` | `auth_role_grant` has a role that can't be one, which somebody wrote by hand. It names the org and the role. Decide who should keep that permission, then delete or rename those rows as the tables' owner |
| `foreign_permissions` | `auth_permission` has a name that begins with another app's id than its own, which nothing in Stellarc Auth writes. It names both. Find out which app it is for, then delete the row as the tables' owner |
| `wrong_schema` | the login's `search_path` has another schema than `public`, or the login may not look into `public` (`none`). At a startup too. `ALTER ROLE <login> SET search_path = public`, or `GRANT USAGE ON SCHEMA public` |
| `database_newer` | the database has steps of a later build |
| `database_without_history` | it has Auth's tables and no record of how they came |
| `auth_no_custom_claims ... is violated` | an audience has claims of its own, which this version forbids. See what they are for, then set `"customClaims"` in `"oauthResource"` to `NULL` as the tables' owner |
| `foreign_objects` | somebody else left a function, operator, trigger or foreign key, or owns the schema `public`. At a startup too. Do not just drop it: find out who made it, and whether it ran |
| `foreign_tables` | it has tables that no area names, the Gateway's for example. At a startup too |
| `missing_tables` | one of Auth's own is gone. At a startup too |
| `wrong_owner` | a table, sequence or function belongs to another role than `auth_migration` does (at a startup too), or the migration runs as another role than that one. Before you give a table back, look for what its owner left on it, which nothing here sees: defaults, checks, rules, policies, indexes on expressions |
| `undeclared_expiry`, `unknown_expiry`, `two_expiries`, `two_jobs` | only at a startup, and only a mistake in this build: an area does not say what happens to rows whose time is over, names a column that is not there, or two areas claim one table or one name (*Jobs*). Run the build before it |
| `wrong_rights` | somebody holds a right that is not listed, or one is missing: it names the table, the column, the right and the role. At a startup, run the migration. When the migration says it, it could not take the right back: on `public` itself, its owner or an admin must. `... is a member of ...`: revoke that membership by hand |

The issuer compares the same list at every startup. With a step missing it does
not start: run the owner migration. With later steps it does not know, it starts
if all of them say `old_code_ok`, and logs their ids.

**Updating to the step `catalog`.** Until now a ceiling or a role could name what no app had
registered. It did nothing, and would have begun to work the day an app listed it. The step
deletes those rows and records them, for each org, as `org.ceiling_prune` and
`org.role_grants_prune` (`removed`). No decision changes. So after the update:

1. Read those rows: `SELECT org_id, kind, detail FROM auth_audit WHERE kind LIKE 'org.%_prune'`.
   What somebody meant to have, grant again, once its app has listed it.
2. A script that sends an app's list has to stop sending `confirm_removals` (400
   `unknown_field`), and to read the version first: `*` changes a list only the first time.
3. `GET /v1/apps` has no `manifest` any more. The app reads its list at its own route, with its
   own token. For a platform owner there is no route yet: `SELECT * FROM auth_permission`.

The list was stored twice until now. Only somebody who wrote in the tables by hand can have made the
two differ. Then `auth_permission` counts, because decisions read it: what `auth_app.manifest`
lacked is marked as not listed and keeps working, and what only that had is not added. The app adds
it when it sends its list.

**Going back.** A failed upgrade undoes itself. After a bad release, run the build
before it, if every new step is `old_code_ok`; otherwise restore the backup made
before the upgrade. A build from before *Backup and restore* starts on it without opening it: whoever was signed out, banned or removed since is back, so check by hand what that section lists, or open it first with a build that has the command. There are no steps back. When there was no new step but the
rights changed, the build before it says `wrong_rights`: run its own migration first.
**The step `passwords` has no way back but the backup:** a build from before it can't check a hash in the new format, and
everybody who has signed in since has one. Such a build refuses to start (`database_newer: passwords`).
Open invitations stay in the database meanwhile. A build that doesn't know them doesn't
answer their links, and they work again after the next upgrade, until their 7 days are over.
Nor does it take any back when it deletes a role or removes a member: an open link would then
give a new role with the same key, or let that person in again. A build from before the step `instance-secret`
starts with the `STELLARC_AUTH_SECRET` from before that step, whatever it was changed to since, and
only until `rotate`, `replace` or `restored` made a key: it can't read that one, and does not start (`Cannot sign`). Nor does it on an installation
that is newer than the step. So don't turn a key over before the update has proven itself. And take back every open
invitation before you go back, unless neither will happen there.

The service listens on `127.0.0.1:1439` (`STELLARC_AUTH_PORT`) behind a TLS
ingress that forwards to the pinned origin. It refuses to start with an http
origin (except loopback with `STELLARC_AUTH_LOOPBACK_DEV=1`), with another origin
than the database's or on one without an id (*Registry*), without a
pinned platform org, with half or bad mail settings (*Mail*), or on a database
role that can create objects, reach the owner role, or do one thing more or less than
the areas list; nor when anybody else may do anything (*Rights*). So it can never
rewrite the audit trail or the record of migrations, and only reads the platform pin
(`auth_platform`), the signing keys (`jwks`) and the instance secret (`auth_secret`).

It also refuses to start when it cannot sign. It signs a probe and verifies it
against the keys exactly as `GET /api/auth/jwks` answers them, so a damaged key, or
halves of two keys, stop it here and not at the first sign-in. The probe is no
token for anyone: it expired in 1970 and names no client, user or session. The
error says what is wrong, without the secret or a key. A running service has
passed this; it does not look again, so a key that is lost later shows as failing
sign-ins and token requests, not in `/health`. A database that stops answering
during the proof ends it within about 15 seconds.

| It says | Do |
|---|---|
| `STELLARC_AUTH_SECRET does not open this database`, `The instance secret ... is damaged` | See *The instance secret* |
| `Cannot sign: ...` | Try again, in case the database was slow. Else the key is damaged or past its end: `replace` it (*Keys*) |
| `BETTER_AUTH_... must not be set` | Take it out of the environment. The issuer has its own secrets and never uses `BETTER_AUTH_SECRETS`, so whoever set it is mistaken; the other one adds an origin |
| `Signatures do not verify: ...`, or `Cannot publish the signing keys: ...` while the database answers | `replace` the key (*Keys*) |
| `wrong_rights: ...`, `foreign_tables: ...`, `undeclared_expiry: ...` and the like | As the table above says |
| `No signing key` | Run the owner migration, or `replace --yes`: only they make one |

**After every deployment**, make one Gateway call with a real user's token and
see it succeed. The service proves its own half; only that call proves that the
Gateway reaches these keys and accepts the signature.

Every input is checked, and a bad one leaves nothing behind: the origin, which must
be exact (`https://auth.example`, no path and no closing slash; `http://` only on
`localhost`, `127.0.0.1` or `[::1]`), the org id, the owner
email and password (no line breaks; a browser password field strips them),
and the runtime role, which must be an existing role that can log in (a group's
rights are its members'), not `public` or a `pg_` role, and neither itself nor through any
(nested) membership a superuser or holder of BYPASSRLS, CREATEROLE, CREATEDB
or REPLICATION. With `STELLARC_AUTH_OWNER_EMAIL` set, an email
sign-in accepts (same rule, stored lowercased), the migrate bootstraps the
first platform owner, and only the first: in one transaction under a bootstrap
lock, the platform pin, the platform org if missing, a new user, a password
credential (read from stdin, never from the environment, and held to the same rule as any
new one, *Passwords*; when the address has an account already, it is not looked at) and an `owner` membership recorded as
`owner.bootstrap`. When another org is pinned (`platform_org_pinned`) the whole
migration is refused with nothing written. When the org already has an owner with
another email (`platform_owner_exists`), had one and has none any more (`owner_recovery_required`),
or the email is an existing user
(`user_exists`), nothing of the bootstrap is written, but the migration's steps and
rights stay. The owner's own email again changes nothing. There is
no public sign-up. The runtime role adds people and passwords, for first owners who accept an
invitation, and changes passwords (`password` and `updatedAt` of `account`, no other column). It bans people and lets
them back (`banned` and `"banReason"`), and deletes one (*People*): it blanks their `"user"` row and deletes their `account`. It cannot change
`role` or `"banExpires"`, nor whose a password is, nor delete a `"user"` row. That it writes a name or an address only to blank it, and
`written` in `auth_import_link` only to empty it, both for somebody who is deleted, is what this service does, not what the database holds it to. So
whoever takes over this service or its database login can make an account and make it an owner,
give anybody another password, or shut people out and delete them: the SQL role is no protection against that, the audit trail
is. They can't add a second password beside one: the index `account_one_password` allows one per person, and nothing starts without it.
That is the price of letting people in, and change their passwords, without the owner's login.

Stop every issuer for every owner migration: it locks tables that requests read, and
in another order than some of them do, so either could be aborted. Then start the new
build alone, and stop it before you go back. `old_code_ok` never means that two builds
may run at once: an older one does not take every lock that a newer one relies on, so a
change that waits in it can go through after its owner was demoted in the newer one.

Changes to one org run one at a time. Whoever waits for its lock holds a connection, for 2
seconds at most for each lock. That is two people at most, because no more have a turn
(*Limits*), so live decisions go on meanwhile. Other management waits, that of other orgs
too, and may get a 429.

A database made before there was a record of steps is refused
(`database_without_history`): make a new one.

### Jobs

One runner (`src/jobs.ts`) does what areas want done again and again: today, deleting the rows whose time was over a
day ago. A row stays that day so that a late request is still told that it is over. The service looks every minute which
jobs are due; these are due once an hour.

- **One at a time.** A service does its jobs one after the other, on one connection. Of several services on one
  database one does a job, and the others leave it alone meanwhile.
- **In small pieces.** At most 1,000 rows in a transaction, repeated until fewer come back: rows of the table, not those
  that go with them, so a very heavy batch can outrun the statement limit and is tried again at the same size. A row that
  somebody holds is left for the next time, not waited for. When a job and a request wait for each other, the job gives up
  after 200 ms. A request that arrives behind a lock the job already holds waits until the job's transaction ends, or until
  its own 2 s are over and it gets 503.
- **The log** has one line for a round that did something: `Jobs, rows done: expired:session 12`, the job's name and how
  many rows, never an id.
- **A failure** is `Job expired:session failed: 55P03`: PostgreSQL's code, the kind of error, or `unknown`, never its words,
  whatever the error was, even none. The next
  jobs go on, the service does too, and that job is tried again a minute later. The same line for hours is a fault
  to look into: that table grows. Every job fails so on a database that was restored under a running service, and nothing in it is
  touched (*Backup and restore*).
- **Stopping** waits for the transaction under way, and begins no other.
- **A host without long-lived processes** has no timer that lasts. It calls `app.jobs()` from a schedule, once an hour for
  example: that does every job once, due or not.

An area adds one with `jobs`: `{ "<name>": { every: <seconds>, run: (sql, most) => ... } }`. `run` is an `Effect` in a
transaction of its own. It changes at most `most` rows and returns how many. While that is `most` it is asked again at
once, so what it did must not come back. Nothing in it waits for the network: a statement is ended after 3 seconds, and a
transaction that sits idle after 3 (`LIMITS` in `src/db.ts`); one made of short statements can last longer.

## A locked-out owner

When no platform owner can sign in any more, whoever has the owner's database login makes one named person an
owner who can. Stellarc Auth goes on meanwhile. There is no page or route for it, and never will be: no way in
over the network, and nothing to steal beside the login that could do all of it anyway.

```
export STELLARC_AUTH_OWNER_DATABASE_URL=... STELLARC_AUTH_ORIGIN=... STELLARC_AUTH_SECRET=... \
  STELLARC_AUTH_PLATFORM_ORG=... STELLARC_AUTH_OWNER_EMAIL=owner@example.com
bun src/recover-owner.ts --instance inst_... --show
bun src/recover-owner.ts --instance inst_... --by "Your name" --reason "Lost phone" < password-file
```

`--instance` is the id that `bun src/instance-command.ts status` or an app's settings say. It is there so that the
command can't hit the wrong database. The password, under the rule of *Passwords* (15 to 128 characters by default), comes on stdin and is printed nowhere.
`--show` says what would change, asks for no password, and changes nothing.

All in one transaction, for the person with that address, or a new one:

- they are banned no more, also when the ban had an end,
- they have this password, and the one before is worth nothing,
- all their sessions end, with the app sessions and the renewals of outside apps,
- they are an `owner` of the platform's organization, and keep the other roles they hold there.

It prints how many other owners there are and leaves them alone. It is recorded as `owner.recover`, with your name
as you gave it, and the reason beside the row (*Audit trail*). A sign-in with the old password that was in flight
at that moment is refused (409): the hash is read again before its cookie goes out (*Passwords*).

**What it does not undo yet**, because it is not built: lost second factors (slice 10), password sign-in that was switched off
(08-6), the record of a second owner's consent (25-2) and a mail to the other owners (25-4).

**Whom it does not let back in.** Somebody who is banned and no platform owner was deactivated on purpose: `user_deactivated`, with
`--show` too. Name another address, and let that owner reactivate them. A deleted person has no address any more, so theirs
makes a new account.

| Answer | When |
|---|---|
| `wrong_instance` | Another database than you meant. Of its settings nothing was read before this, and nothing written |
| `owner_login_required` | The login does not own the tables, as the service's own |
| `This database belongs to ...`, `database_restored` | As for a migration (*Running*) |
| `platform_org_pinned` | `STELLARC_AUTH_PLATFORM_ORG` is not the platform's organization |
| `user_deactivated` | The person is banned and is no platform owner. See above |
| `Usage: ...`, `--by: ...`, `invalid_reason` | One is missing. Your name may not be an address: it stays in the trail for good |
| `STELLARC_AUTH_OWNER_EMAIL: ...`, `The owner password ...` | As for the first owner |
| `user_exists` | Somebody made that account at the same moment. Run it again |
| `Database error 55P03` | Somebody held a lock for more than 2 seconds. Nothing changed. Run it again |
| `Database error 40P01` | Two commands chose opposite orders. Nothing changed. Run it again |
| `Database error 0A000` | A kept table hangs on one that is cleared. Find which (`\d <table>` names the foreign key) and name it in its area's `restore` as that area's report says, before you open the backup |

A migration makes the first owner, and only the first. When the last owner's membership is gone, it says
`owner_recovery_required` instead of making another by the way.

## Backup and restore

**What to save.** One dump of the whole database, structure and rows together (`pg_dump -Fc`); the logins
(`pg_dumpall --roles-only`); and `STELLARC_AUTH_SECRET`, **somewhere else**: the signing key and the apps' secrets are
worth nothing without it. Keep an old secret for as long as a backup from its time may be needed. Encrypt the
dump: it holds everybody's address, the hashes of their passwords, and tokens that are still good.

**What a backup brings back.** All that was undone since it was made: sessions that ended, tokens that were used,
consent that was withdrawn, a signing key that was replaced after a leak. So Stellarc Auth writes down where its database is (the seal: the
table's number, the database's, the server's id and its timeline), and compares at every start and every migration. A
dump that is restored, into a new database or over the old one, is somewhere else. Then neither starts:
`database_restored`. Under a service that is still running, decisions, new app sessions, tokens, the management
routes and sign-in are 503 at once, so nobody changes the backup's rows; stop it first all the same: it only comes
back, after a restart, as the service of the resealed database. `bun src/instance-command.ts status` shows the seal
and what differs.

**After a restore**, with every issuer on this database stopped:

```
STELLARC_AUTH_OWNER_DATABASE_URL=... STELLARC_AUTH_ORIGIN=... STELLARC_AUTH_SECRET=... \
STELLARC_AUTH_RUNTIME_ROLE=stellarc_auth_runtime bun src/instance-command.ts restored --by "Your name"
```

- **It ends** everybody's sessions, app sessions, open sign-ins, renewals, consents and invitations, and makes a new
  signing key, so every token from before is refused. Everybody signs in again; apps get new tokens by themselves with the secret they have.
- **It keeps** the rest, as it was then, and lists it with the number of rows. That is **for you to check**, by what you know
  or have in a copy of the trail elsewhere, before you start the service: people who were banned since are not, removed members and roles are back, lowered ceilings are
  as they were, disabled agents are active, old passwords and old client secrets are good again, and people who
  were deactivated or deleted since are active again, with their name, address and password: do both again. **An app that was switched off since is on**, and one whose client was replaced has the old client again, with the old
  secret: the new one is unknown. If it was replaced after a leak, replace it again as the first thing you do, and give the app both values.
- **It prints the newest row in the trail, not counting owner commands and refusals.** Everything done after the backup is lost. A trail with no row of the service (a new installation, or right after an import) names none, and the backup's own moment is the truth (`pg_restore -l` shows it).
  The backup's own moment is the truth: `pg_restore -l auth.dump` says when it was made. Anything run on this
  database since the restore, a migration included, makes the loss start earlier.
- If something leaked since the backup was made, replace that app's client too.

It is one transaction. If it fails, the database is as closed as before: run it again. If it is cut off, the commit may
have happened: `status` and the newest `instance.restored` row in the trail say which. A second run on a database that was
opened again is refused (`not_restored`), so it cannot do harm. Use the same build as
before the restore or a newer one, then run the owner migration if there are new steps. An older one than the backup is refused (`database_newer`).
A backup from the build before the step `instance-secret` (which has the seal step but no `auth_secret`) is refused by this build,
by name: its key is plain, so no secret could be proven against it. Open it with the build that made the backup (`restored`),
then run the owner migration with this one, which writes the secret's first version; after that this build opens it.

**Moved, with nothing lost.** After a planned move (service stopped, then dumped, then restored), an upgrade with
`pg_upgrade` or a failover to a replica that had every commit, nothing has to end:

```
STELLARC_AUTH_OWNER_DATABASE_URL=... STELLARC_AUTH_ORIGIN=... STELLARC_AUTH_RUNTIME_ROLE=stellarc_auth_runtime \
bun src/instance-command.ts accept --nothing-lost --by "Your name"
```

Everybody stays signed in. That nothing was lost is your word: the database can't know. If you are not sure, use
`restored`. A promoted replica goes on serving: only its *next* start is refused, maybe days later. So put `accept` in the plan for a failover.

| Answer | When |
|---|---|
| `not_restored` | The database is where it was sealed. There is nothing to do. A command that ended without an answer (the connection was lost at the commit) may have committed all the same: look at `status` (the seal and `restores`) and at the last row of the trail before you run it again |
| `service_running` | The service's login, or another that may write sessions, is connected to this database. Stop it. **It can miss one** that is idle and has closed its connections, after 10 seconds: so look yourself. One that was missed does not come back: it answers 503 until it is restarted, with its old keys | A service that started after one restore of a backup and then missed a second restore of the same one is not noticed: restart the service after every restore, as the receipt says. |
| `confirmation_required` | `accept` without `--nothing-lost` |
| `Cannot sign: ...` | `STELLARC_AUTH_SECRET` is not the one of the backup. If it is, the key in the backup is damaged: `DELETE FROM jwks` as the tables' owner, and run it again |
| `unclassified_tables` | There is a table that no area names. Find out whose it is |
| `This database has no seal` | The backup is from before the step `instance-seal`. See below |
| `owner_login_required`, `Usage: ...`, `--by: ...`, `Database error ...` | As for *A locked-out owner* |

**What it does not notice:** a snapshot of the disk or the volume that is put back, because nothing about the place
changes; a copy of the data directory likewise (`pg_basebackup` too); rows restored alone over the same database (`--data-only`), for the same reason; a backup from before the step `instance-seal`, which the next migration seals as if it had always
been there; and an older build, which starts on any restored database that has the step, and looks at nothing. In these cases say it yourself, as
the tables' owner and with the service stopped (after the migration, if there was no seal), and then run `restored`:

```
UPDATE auth_instance SET sealed_table = 0
```

On a server that keeps its id or its timeline from ordinary logins, those two are left out, and `status` says so.

### The rehearsal

Do this before you need it, and before any upgrade that can't be undone. It uses a second database beside the real one,
which goes on meanwhile. The copy holds everything the real one does: nobody else may reach it, and it goes at the end.
`$OWNER` and `$RUNTIME` are the two database URLs without the name of the database at the end, `$DB` is the real one's name.

1. Make the backup: `pg_dump -Fc -f auth.dump $OWNER/$DB`. Note the time.
2. Change something that you will know again: sign yourself out in one browser, end somebody's sessions, take a role away. If
   the real one is not in use yet, also ban somebody and replace the key (`DELETE FROM jwks` as the tables' owner, then the owner migration).
3. Restore it beside the real one: `createdb` a database `auth_rehearsal` that belongs to the same owner, then
   `pg_restore --exit-on-error --single-transaction -d $OWNER/auth_rehearsal auth.dump`. In an emergency this is the
   step before which every issuer has to be stopped.
4. Start the service on it, with `STELLARC_AUTH_DATABASE_URL=$RUNTIME/auth_rehearsal`, the same origin and secret, and a free
   `STELLARC_AUTH_PORT`. **It must refuse:** `database_restored`. So must the owner migration.
5. `STELLARC_AUTH_OWNER_DATABASE_URL=$OWNER/auth_rehearsal bun src/instance-command.ts restored --by "Your name"`, with the
   settings above. Compare the time that it prints with yours, and go through the list.
6. Start the service again. It starts.
7. See that a cookie and an app's token from before the backup are refused there, that you can sign in with your password, and
   that an app gets a token with the secret it has. The front must not send anybody there: ask with
   `curl -H "Host: <the real host>" http://127.0.0.1:<port>/...`.
8. Stop it, drop `auth_rehearsal`, delete `auth.dump`. Write down how long it took.

## Not built

Any mail but the test, a queue and retries for mail (11-2, which will use the runner of *Jobs*), a consent page, a settings
page, mailing an invitation or sending it again, taking a permission away from an app,
two secrets of one app at once, removing an app for good, suspending or deleting an org, an end for a deactivation, a restore of a deleted person, changing one's own name or address, deleting one's own account, sign-out by the person themselves without an app, refresh tokens and standard sign-out for outside
apps, a link that makes an account for a new person who is no org's first owner, a mail for a forgotten password, MFA and
passkeys. From another provider: a page or route for the file, apps and their secrets, permissions, sessions,
outside sign-ins, passwords of another format than the two of *Passwords*, and a program that writes the file from Kaneo's or
another provider's data. Also making a stolen copy of the database and its secret useless (a new version of the
inner secret), token revocation and introspection endpoints, per-IP limits on sign-in, and client-IP detection
behind a proxy.

## What the gateway needs (S2)

1. Verify the bearer against `GET <origin>/api/auth/jwks`: issuer is the
   auth origin, algorithm EdDSA, `aud` includes the gateway's audience, `azp`
   is the client id returned at provisioning.
2. Map it to a principal: `sub` is the user, `sid` the session. `orgs` names an org
   only if there is exactly one, and may be stale. Without a header that names an org, take
   that one or answer 403 `org_required`.
3. For each call, `POST /v1/decisions/authorization` with the gateway's own
   client credentials token, the user's token and the org; require the
   action's permission in the returned list.

The bearer alone is not authorization. A verified token only says the issuer
signed it; it stays valid until `exp` (5 minutes by default, an hour at most) after its session
ends or its user is banned, and its `orgs` is as old as the token. The
decision is what ends authority at once: it checks the session, the ban, the
membership and the permissions in force at call time, and `expires_at` bounds
how long the answer may be cached.
