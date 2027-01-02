# ADR 0014: Stellarc is its own app — new `apps/web`, TanStack DB, Kaneo as a one-shot import

Status: **proposed** (2026-11-02). Operator direction: "what we're trying to build
here is stellarc, it just need to be backward compatible with our kaneo fork. even
a simple migration is enough. we want to use effect.ts, bun, tanstack, and all the
best libraries there are … tanstackdb, so we have good optimistic updates."

Supersedes ADR 0012 (strangler). Amends ADR 0007 (sync transport) and ADR 0008
(drops the pixel freeze; reverses its TanStack Start rejection: that rested on
"two rewrites at once", and `apps/web` is new, so adopting Start now is free
while adopting it later touches every route). ADR 0011 (BYO agents) stands
and continues on `effect/v4`.

## Problem

ADR 0012 makes Stellarc a wire-identical re-implementation of Kaneo, endpoint by
endpoint, behind Kaneo's frozen UI. That gets Effect running, but it defines the
product as "Kaneo, ported": every native group must reproduce Kaneo's response
shapes, the UI stays Kaneo's 909-file fetch/zustand app, and the new shell design
(views rail, tabs, Linear-style board views) can never land without breaking the
freeze. The operator wants Stellarc, not a port. Kaneo compatibility only means
"our existing data comes across".

## Decision

1. **Stellarc owns its schema and API.** Domain tables (org, board, ticket,
   status, label, project, milestone, repo, comment, activity) are designed for
   Stellarc in `packages/db` migrations, next to the existing identity and event
   log tables (0001–0003). The API is Effect `HttpApi` in `apps/stellarc-api`;
   the client is derived from the same `HttpApi` definition (`HttpApiClient`), so
   request and response types are shared, not duplicated.
2. **Kaneo compatibility is a one-shot import**, not wire parity.
   `bun apps/stellarc-api/src/import.ts kaneo --map <file> [--files <directory> --kaneo-url <address>] [--org <id or slug>] [--dry-run]`
   reads the Kaneo database of `KANEO_DATABASE_URL` and writes that of
   `DATABASE_URL`. Requirements (built in NEVR-431, `apps/stellarc-api/src/import-kaneo.ts`):
   - **Orgs and people are Stellarc Auth's** (ADR 0021) and are imported there
     first (`apps/stellarc-auth/src/import.ts`). Its answer is the `--map` file,
     and every org and user id goes through it. An org that is not on it is not
     imported. A person who is not on it keeps their tickets and comments under
     `kaneo:<their Kaneo id>`, and `kaneo:unknown` stands where Kaneo itself does
     not say who it was.
   - **Kaneo is only read**, in one read-only transaction at one snapshot. A table
     that the login may not read stops the run: it is not an empty one. That holds
     for every table of Kaneo's own schema and of `kaneo_tables`, also for those that
     are only counted: the login needs `SELECT` on all of them, and no row level
     security may hold for it.
   - **A run is all or nothing**: one transaction for all orgs of the run. If one of
     them may not be replaced, or fails, nothing is written. `--org` imports one alone.
   - **Idempotent: replaced until somebody works in the org.** A later run takes out
     what the earlier one brought and imports afresh, files included: a later run
     without `--files` takes away those that an earlier one brought. Once an org has an event of the
     tracker's API it is refused, with the date of the first one; there is no
     merging. It is refused as well if it has a row that no import brought
     (`import_source` holds the Kaneo row's id, of a label its name), or if
     `identity_import`, which holds the Kaneo org of each org here, names another.
     An import never changes an org that it does not import: a ticket that moved in
     Kaneo and is still in such an org is left out and listed.
   - **Nobody sees more than in Kaneo.** A board or project that the organization
     does not see there (`org_privilege` is `none`, or empty while the
     organization's default is `none`) is left out with all that hangs on it, until
     Stellarc has permissions per board. Followers and grants are only those of the
     org's members. Projects also need `project:read` in Kaneo, which a custom role
     may lack: whoever builds the API for projects must settle this.
   - **One import at a time.** Only then does it look at Kaneo, so a later run has
     the later state. It and the writes of the tracker's API wait for each other, by
     the same lock for each org. It writes no events, so open windows need a reload.
   - **Lossless for what we model**, explicit about the rest: a summary counts
     every table of Kaneo's own schema and of `kaneo_tables` (not the ledger of its
     migrations, in `drizzle`) and names every row that was left out or changed to
     fit, and every column without a place.
   - **Files come from a directory.** Whoever runs the import fills it with what is
     in Kaneo's file storage, each file at its `object_key`, with whatever tool copies
     from there: the import has no client for it. `--files` names the directory, and
     nothing may write to it while the import runs. An
     `object_key` is a text from a database, so none leads out of it, also not by a
     link, and none with `..` in it is followed at all. A file that is missing, empty,
     of more than 10 MB or of another size than Kaneo says is left out and named, as
     are those of repositories, of tickets that did not come across, and of a ticket
     that moved from a hidden board and left its files there. Without `--files` all of
     them are. The dry run looks at the files too. After a ticket moved to another
     org, a run for the old one alone does not name that ticket's files.
   - **In this order**: the map of people from Stellarc Auth, the API with its
     migrations, the web app, then no more changes in Kaneo and the files fetched one
     last time, a dry run, the import, a look at what came, and only then let people
     in. Kaneo stays on until somebody has read the list of links that were left.
   - **Links to those files lead here**: to `/orgs/:org/v1/files/:file`, without a
     server's name. In Kaneo they are `/api/asset/<id>`, short or with its full address
     in front. An address is changed only where a link can be: as the destination of a
     Markdown link or picture, in `<...>`, in `src`, `href`, `url` or `data-url` of an
     HTML tag, and bare in running text. Bun's Markdown parser says where that is (from
     1.4.4 on, and `--files` refuses an older one), so code, the text of another link or
     an `alt` stay as they are, and nothing but the address changes. A text with an HTML
     comment, with a `<textarea>`, `<script>` or `<style>`, or with such an address in
     the label of a reference, stays whole.
     `<https://...>` becomes `</orgs/...>`, which the web app shows as a link, though
     other Markdown readers do not. `--kaneo-url` says which address is this Kaneo's, and
     may be given again for an older one. A link to any other server, or to a file that
     did not come across, stays as it is. The report names the second kind, and every
     other place with the address of a file that Kaneo knows, for a person to look at;
     it does not name every text that looks like one. An activity whose content is no
     text stays as it is, and is named in the same way.
   - **A picture's size is in its link**, as `/orgs/:org/v1/files/:file#640x480`, so that
     a text has the right place for it before it is loaded. A browser never sends that
     part, so the route knows nothing of it. The import reads it from the first bytes
     (`Bun.Image`), turned as the EXIF data of a photo says. It is a hint from what can
     be read of the file, which is somebody else's: a damaged one may still have a size,
     and anybody who may write can edit the text. One whose first bytes cannot be read
     has none, nor has AVIF where the system has no codec for it, as on a plain Linux. A
     link that already has a query or a fragment gets none.
   - **Stable links.** Ids stay unless they are taken or cannot be in an address of
     the API, and every ticket keeps its key and number. New ones go on after
     Kaneo's last. Two boards that would have one key and one number stop the run.
     Statuses and tickets keep their order, counted from 0. Keys are in capitals, as Kaneo shows and compares them. Old keys
     and slugs (`board_key_alias`, `project_slug_alias`, `organization_slug_alias`)
     have no table here yet: redirecting old addresses needs one, filled from Kaneo
     before it is switched off.
   - **Proved** by `tests/bun/import-kaneo.test.ts` on a database made with Kaneo's
     own migrations; negative control: dropping the `task_relation` step turns the
     relation-count assertion red.

   Mapping:

   | Kaneo | Stellarc |
   |---|---|
   | user, account, session, apikey, organization, organization_member, organization_role, team, team_member, invitation | not this import: Stellarc Auth's |
   | board, column | board, status. A board's key is its `ticket_key` and that of all its tickets, its last number is in `ticket_number`. A column's `is_final` is the status's `finished` (migration `0017`): done or given up, which its name and not `finished` tells apart |
   | the statuses that are in no column (Planned, Triage, Canceled, Duplicate) | a status of the board, where a ticket has it, also if the ticket still has a column. Canceled and Duplicate are finished |
   | task, task_relation, task_follower, label, milestone | ticket, ticket_relation (`subtask` is `parent_of`, migration `0015`), subscriber, label and ticket_label, milestone. A due date is the day that was picked, not its moment in UTC |
   | an archived task | a ticket with `archived_at` (migration `0015`): in no list and no order of the API, still there by its id |
   | task: assigned to a team, history of the description | **no place yet**: the ticket comes across without it, counted |
   | task in the trash | left out, counted |
   | project (outcome tracking), project_board | project (the summary goes before the description), project_board |
   | activity | comment (its type `comment`), activity (all others) |
   | asset | file, with its bytes (migration `0018`). Those of repositories are left out: **no table yet** |
   | comment | left out: Kaneo moved its comments to activity and shows none of these |
   | resource_grant | grant, of one person on a board or a project. Those of teams, of people who are not in the organization, and on repos and tables, are left out |
   | board, project: what everybody in the organization may do (`org_privilege`) | `none`: left out. `view`, `edit`, `manage`: **no place yet**, named with the value |
   | board: `is_public` | **no place yet**, counted |
   | flag_type, task_flag, notification, project_milestone, project_ticket, project_update, project_repo, project_table_link, repo, repo_issue, repo_pull_request, task_repo_item_link, the alias tables | **no table yet**: counted |
   | integration, github_integration, github_user_grant, github_delegation_state, organization_github_installation | never copied: they hold tokens. Connect them again |
   | time_entry, task_template, workflow_rule, data_table* , the tables in the schema `kaneo_tables` (the rows of the data tables), external_link | **phase 2**: to be imported as-is into `legacy_*` JSON tables, surfaced later. Counted until then |
   | device_code, verification, trial_grant, task_reminder_sent, user_notification_* | dropped (transient or re-derivable) |

   **Files are in the database** (migration `0018`), one row each with the bytes in it,
   up to 10 MB. So a file belongs to an org and a ticket by the same keys as everything
   else, is in the same backup, and comes with the same all-or-nothing import, with no
   second service to run. What is there to bring is 128 files with 5 MB. This is
   reasonable up to about 5 GB in all: below that a dump and a restore still take
   minutes, while every further GB makes each backup that much larger, though a file
   never changes. Look at `pg_total_relation_size('file')`. What comes next is an object
   storage that holds the bytes under the file's id, with the row, the route and its
   checks left as they are. Uploading, when it is built, needs a limit per org first.

   **A file is somebody else's**, so the route trusts neither its name nor its type. PNG,
   JPEG, GIF, WebP and AVIF are shown, if the bytes begin like one; everything else, SVG
   and HTML included, is a download. It asks for `tickets:read`, answers only in the
   file's own org, and lets nothing in the file run (`nosniff`, a content security policy
   with `sandbox`). A browser may keep a file but asks each time, so that the next person
   at it, or one who lost the permission, does not get it from there.

3. **New frontend: `apps/web`.** Built from the shell design in
   `/mnt/deepvault/dev/shell-mockups` (Graphite/Paper themes, one-row header,
   views rail, sidebar with pinned Recent, Linear-style board views, ticket peek).
   `apps/stellarc-ui` (the Kaneo UI) is not ported; it keeps running until
   `apps/web` covers boards, then it is deleted. The UI freeze ends. The frozen
   PRs against `apps/stellarc-ui` (#90, #91, #92, #108, #115, #118) are
   closed; their ideas are re-filed against `apps/web`. #110 (interrupt-safe
   transcripts) is backend-only and continues on the agent track.

4. **Stack (latest, per the always-newest policy). TanStack first** (operator,
   2026-11-02): if TanStack ships it, use it, unless something else is clearly
   better for the job; then the table below records why. Beta TanStack packages
   (Hotkeys, Pacer, Store) are acceptable: pin exact versions and let the weekly
   deps autopilot move them.

   | Layer | Choice |
   |---|---|
   | Runtime | Bun, Effect 4.1.x, `@effect/platform-bun`, `@effect/sql-pg` |
   | API | Effect `HttpApi` + `HttpApiClient`; better-auth mounted as a raw handler |
   | Client data | **TanStack DB 1.0** (`@tanstack/react-db`): collections, live queries, optimistic mutations. `@tanstack/offline-transactions` for queued writes when offline; `@tanstack/browser-db-sqlite-persistence` (web) and the Tauri/Expo SQLite persistence adapters for warm start |
   | Server cache (non-domain) | TanStack Query, only where DB doesn't fit (auth session, one-off lookups); it is also the engine under `query-db-collection` |
   | App framework | **TanStack Start** in SPA mode (`defaultSsr: false`) on Vite. Selective SSR only where it pays: share/link-preview routes (Open Graph tags for tickets and boards), login, and future public pages. `@tanstack/react-router-with-db` hydrates DB live queries on those routes. **No server functions for domain data**: Effect `HttpApi` stays the only API. Static SPA build is what Tauri and Capacitor/Expo webviews load. *Implementation note (2026-11-02, NEVR-433): in the pinned Start build (react-start 1.169.4 / start-server-core 1.169.45 / router-core 1.171.39) every sub-`true` SSR configuration — global `defaultSsr: false`, per-route `ssr: false`, `ssr: 'data-only'` — emits a bootstrap-only document that never boots. `apps/web` therefore ships prerender + hydration (see `apps/web/src/start.ts` for the evidence): the build stays a static SPA for Tauri/static hosting, runtime navigation stays client-side, no domain server functions, and the per-route SSR hook remains for the share/login routes. Revisit `defaultSsr: false` when upstream fixes shell boot.* |
   | Routing | TanStack Router (via Start; file routes, typed search params for view/filter state, route loaders preload collections) |
   | Forms | TanStack Form (Effect `Schema` via Standard Schema for validation) |
   | Tables / lists | TanStack Table (list and backlog views, sessions table). *Implementation note (2027-01-01, NEVR-435): instead of TanStack Virtual, the board's lists draw 30 tickets and more as somebody scrolls (`useDrawn` in `BoardWorkspace.tsx`), because that is fast enough with 3,000 tickets and what was drawn stays in the page for the browser's own search, focus and scroll position.* |
   | Keyboard | TanStack Hotkeys (global shortcuts, Ctrl+E recent, Esc peek, command palette) |
   | Rate control | TanStack Pacer (search-as-you-type, drag autosave, resize persistence) |
   | Local UI state | TanStack Store (tabs, panel sizes, peek state); no zustand |
   | Fuzzy search | `@tanstack/match-sorter-utils` (command palette, pickers) |
   | Charts | **TanStack Charts** (`@tanstack/charts`, React adapter `@tanstack/charts/react`): spend sparkline, project progress, burn-up, cycle-time, agent usage. Same API on React Native for mobile |
   | Agent chat UI | TanStack AI (`@tanstack/ai`, `@tanstack/ai-react`) for streamed transcripts, tool-call rendering and in-app agent chat, when the agent views land |
   | Agent docs | TanStack Intent: install the skills each TanStack package ships, so Builder agents read the versioned docs instead of guessing APIs |
   | Devtools | TanStack Devtools + `@tanstack/devtools-vite` (Router, Query, DB panels in one) |
   | UI | shadcn (Base UI variants), Tailwind v4, lucide |

   Not TanStack, and why:

   | Need | Choice | Why not TanStack |
   |---|---|---|
   | Drag and drop | The browser's own drag events, and Shift with an arrow key | TanStack has no DnD library, and `@dnd-kit`, planned at first, is not needed: a card only moves within and between columns, which a few lines do |
   | Command palette | `cmdk` (via shadcn `command`) | no TanStack equivalent; filtering uses match-sorter-utils |
   | Range sliders | Base UI Slider | TanStack Ranger is 0.0.x and unmaintained since 2025-12 |
   | Persistence of small UI prefs | TanStack Store + `localStorage` subscriber | `@tanstack/react-persister` is 0.1.x, untouched since 2025-07 |
   | Desktop / mobile shell | Tauri 2 (ADR 0013) / Expo later | out of TanStack's scope |

5. **Sync: one collection layer, three transports, phased.** TanStack DB is the
   store; it does not move data. Each collection picks a sync adapter, and UI
   code never sees which one:

   | Phase | Collections | Adapter | Why |
   |---|---|---|---|
   | **A (now)** | everything | `@tanstack/query-db-collection` over `HttpApiClient`; existing WS push invalidates by collection | ships optimistic UI immediately; no engine dependency |
   | **B** | ticket, comment, activity, status, board | `@tanstack/electric-db-collection` → ADR 0007 engine (`/orgs/:org/v1/shape`) | streams row deltas, resumes, `awaitTxId` settles optimistic writes without flicker; mature adapter |
   | **C** | agent session, transcript, live progress | **Durable Streams** (`@durable-streams/state/db`) served from the event log | append-only by nature; resumable exactly-once tail; one pipe for transcripts and state |

   Real Electric (the Elixir service), PowerSync, Zero, RxDB, TrailBase and
   LiveStore stay rejected for the reasons in ADR 0007: each wants to own the
   write path, the storage, or adds a second runtime outside our permission
   chokepoint.

   Writes always go through the Effect API in one transaction that returns its
   `txid`. Phase A settles by refetch; phases B/C settle by `awaitTxId`.

6. **Agent features continue** on `effect/v4` per ADR 0011 (budgets, scoped
   permissions, attribution, attempt continuity, now on v4 Schema via PR #164, merged 2026-11-02).
   `apps/web` hides agent surfaces until their APIs are on the new schema; the
   layout reserves their places (the Agents view, live strips on cards, the
   ticket peek's "working on this").

## Rejected

| Option | Why not |
|---|---|
| Keep the strangler (ADR 0012) | Defines the product as Kaneo. Locks the UI. Parity work on 59 Kaneo tables buys compatibility nobody asked for beyond the data. |
| Port `apps/stellarc-ui` to TanStack DB in place | 909 files of fetchers and zustand; a rewrite in disguise, and the shell design replaces the IA anyway. |
| Build the sync engine before the app | Couples the app to a 2–3 week engine. Phase A gives the same optimistic UX now. |
| Durable Streams for everything | Beta (0.3.x); its TanStack DB layer is younger than the Electric adapter. Right for append-only streams, not yet for relational rows. |

## Sequence (each is a tracker ticket; see NEVR-tickets linked to this ADR)

1. **Schema**: Stellarc domain migrations (0004+) and Effect `Schema` models.
2. **Import**: `import kaneo`, fixture test, idempotency test, negative control.
3. **API**: `HttpApi` groups for board, status, ticket, label, comment, project, activity; txid on every mutation.
   Built for the first five, the saved views of boards and reading files (`packages/contracts/src/tracker.ts`). Orgs and people
   are Stellarc Auth's ([ADR 0021](0021-browser-sign-in.md)), so there is no org group:
   `principals` only passes on who is in the org, for names. Known limit: `tickets:read` and
   `tickets:write` hold for every board of an org; the `grant` table is not asked yet.
4. **apps/web scaffold**: TanStack Start (SPA mode) + shadcn base + tokens from the mockup; shell (header, tabs on desktop, rail, sidebar, Recent).
5. **Collections (phase A)**: query-db-collection per resource; optimistic insert/update/delete; WS invalidation.
6. **Board views**: board, list, timeline, backlog, calendar, custom views; ticket peek.
7. **Cutover**: import NevrLabs and Noovoleum data on staging, redirect old URLs, retire `apps/stellarc-ui` and `packages/kaneo*`.
8. **Phase B**: ADR 0007 engine to production (compact known-ness, subset params) and move hot collections.
9. **Phase C spike**: Durable Streams over the event log for sessions and transcripts.

## Consequences

- `packages/kaneo`, `packages/kaneo-legacy`, `packages/kaneo-email` and the
  parity test are deleted after cutover. Until then they keep serving the old UI.
- The ui-purity gate (no changes to `apps/stellarc-ui`) stays until cutover, then
  is removed; `apps/web` is gated by typecheck, unit, and a live Playwright pass.
- One collection layer means desktop, web and mobile share data code; only the
  shell differs.
