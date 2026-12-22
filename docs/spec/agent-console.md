# Spec: Stellarc Agent Console

The Linear-style UI (`apps/stellarc-ui`) becomes the front-end of the gateway
control plane. The three-file console (`apps/stellarc-gateway/src/console.*`)
is replaced by it. The gateway keeps serving the JSON APIs; the UI owns all
rendering.

## Product shape

Linear design system (existing stellarc-ui stack: Tailwind v4, Radix,
TanStack Router/Query, Cal Sans + PaperMono). Sidebar sections:

| Section | Backend | Slice |
|---|---|---|
| Gateway status | `GET /manage/status` | 1 |
| Agents | `GET/POST /manage/agents` (`store.createAgent`, actions) | 1 |
| Credentials | `GET /manage/credentials`, `POST /manage/credentials` (issue: principal, ttl), `POST /manage/revoke` | 1 |
| Delegations | `GET /manage/delegations`, `POST /manage/delegations` (delegate: actor + scope) | 1 |
| Approvals | `GET /manage/approvals` (cursor), `POST /manage/approvals` (approve/deny) | 1 |
| Runs (AG-UI) | new: `POST /manage/runs` (start), `GET /manage/runs/:id/events` (SSE) | 2 |
| Machines | new: `gw_machine` table, register/heartbeat/placement endpoints | 3 |
| Composable agents | agent = actions + delegations + machine placement; composer UI over the same tables | 4 |

Auth: the UI is served from the gateway origin, so `/manage/*` calls are
same-origin session-cookie calls (the gateway's OIDC session). A 401 redirects
to `/auth/login`.

## AG-UI mapping (slice 2)

The gateway's run stream emits the AG-UI event grammar over SSE:
`RUN_STARTED` → `TEXT_MESSAGE_CONTENT_*` / `TOOL_CALL_START|ARGS|END` /
`STATE_SNAPSHOT` / `STATE_DELTA` → `RUN_FINISHED|RUN_ERROR`. Gateway events
source from `gw_run` progress + delegation approvals; the UI consumes with
`@ag-ui/client` and renders in the existing ai-chat surface.

## Machines (slice 3)

`gw_machine(id, name, kind workerd|selfhost, region, last_heartbeat,
capacity)` — workers register at boot (`POST /manage/machines/register` with
the deployment's principal credential); placement = credential issued scoped
to a machine. The console shows fleet health (multica-style: machine rows,
agents pinned per machine).

## Composable agents (slice 4)

An agent row already is a composition: principal + allowed actions +
delegation chain + machine placement. Slice 4 adds derived agents (an agent
delegating a subset of its actions to another agent) with the composer UI
enforcing exactly what `store.delegate` enforces server-side.

## Non-goals

No new auth stack (the issuer stays better-auth); no separate API service
(the gateway worker stays the only API); no realtime transport beyond SSE.
