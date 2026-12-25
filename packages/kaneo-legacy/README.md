# kaneo-legacy (strangler source)

The Kaneo API at `IEatCodeDaily/kaneo@2504e645`, lifted verbatim (tests
dropped). It is **not** under the root strict typecheck or lint; the Effect
host (`apps/stellarc-api`) loads it by path and serves only endpoints that
`packages/kaneo` has not yet replaced natively.

Rule: every endpoint migrated to `packages/kaneo` must pass
`tests/bun/kaneo-parity.test.ts` (native ≡ legacy, admin + member). When a
whole group is native, delete its legacy directory.

Local edits (keep minimal):
- `index.ts`: under Bun, WebSocket upgrades use `hono/bun` instead of
  `@hono/node-ws` (which only works with node:http).
- `stellarc-auth.ts`: request-independent principal resolution shared with
  the native Effect handlers.
- `drizzle/0026_*.sql`: existence-guarded. Upstream applies 0026 before 0025
  creates the table, so a fresh database could never boot.
- `database/effect-sql.ts` runs plain SQL through Effect's client (ADR 0022);
  every query uses it. `database/index.ts` is a `pg` pool for Better Auth and for
  `database/migrate.ts`, which took over from Drizzle's migrator. The files in
  `drizzle/` keep their place and names: deployed databases have run them. A new
  one needs an entry in `drizzle/meta/_journal.json` with a later `when` than all
  others, or it is skipped.
- `drizzle/0080_*.sql` brings in 0075 and 0076, which upstream left out of the
  journal: the links of a project had no tables.
- `scheduler/check-repo-visibility.ts` asks GitHub or Gitea whether anybody may
  read a repository. A public board shows links only of those that were found
  open in the last 3 hours. Upstream kept what was true at connection time.
- `ai/`: the chat is told about, and changes, only boards that the caller may
  see and edit, and the instance's `AI_API_KEY` goes only to the instance's
  provider: an organization with a provider address of its own needs its own
  key. Upstream checked neither.
- An agent's key stays in its organization on project milestones and in search,
  and a key with limits needs the scope to write project updates, tables and
  flags (`utils/require-writer.ts`).
- A role that may only read changes no table, project update or flag, whatever
  they are open for (the same file), and only who manages a project, or the
  organization's settings, decides who sees it
  (`project/controllers/update-project.ts`, `resource-grant/`). Upstream asked
  neither.
- `mcp/` is removed: upstream's sign-in for tools, where anyone could register
  a program and a code became a session. `/api/mcp` is native
  (`packages/kaneo/src/mcp`) and takes a key or a bearer token in a header. Do not lift
  it back.
- What nothing could reach is removed: cloud billing, account deletion, the
  board-level Gitea routes (never mounted) with their webhook handlers, the
  stand-alone server, and one-time migrations without a caller.
- `auth.ts`: `deleteUser` is off, so `POST /api/auth/delete-user` answers 404
  to who is signed in.
  Upstream's hook called a function it never imported, so the route could only
  answer 500. Turning it on needs a check that the user is not the last owner
  of an organization.
- Requests that got more than they may, closed while their queries were
  converted: a lookup id that differs between query and body is refused; nesting
  a team takes `team: update`; the instance role is read from the database, not
  from the session cookie; a banned person's API key does not work; an agent
  lists its org only while it is a member; and the GitHub install callback links
  only an installation that the person administers.
- `flag/`: changing a flag type and resolving a flag ask for edit access to the
  board (`access.ts`), and `GET /flag/mine` leaves out boards that the caller
  may not see. Upstream checked neither. Creating, changing and deleting a flag
  type also take `board: update`, like columns and the other board settings.
- `plugins/github/` and `github-integration/`: a GitHub installation is used only
  for an organization that is connected to its account
  (`services/connections.ts`), and a webhook counts only for organizations
  connected to the installation it was sent for. Upstream asked neither. The
  handlers are registered once per App, and an event that GitHub delivers twice
  at the same moment counts once.
- `repo/`: a board or task that a request names needs edit access to that board,
  and an issue lists only tasks that the caller may see (`board-access.ts`).
  Upstream checked the organization only. A GitHub repository is reached only if
  its account is connected to the organization, and its name changes only as it
  did on GitHub.
- `plugins/gitea/`: a webhook counts for the repositories whose own secret signed
  it. Mirroring asks public addresses only (`giteaFetch`), as the board
  integration does.
