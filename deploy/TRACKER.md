# The tracker at one address

The web app (`apps/web`) and its API (`apps/stellarc-api`), from one server at one
`https` address. They belong together: signing in is a cookie that works only there
([ADR 0021](../docs/adrs/0021-browser-sign-in.md)).

```
browser ── https ──> your proxy ── http ──> tracker ──> PostgreSQL
                                               └─ https ──> Stellarc Auth
```

## What it needs

| Variable | What it is |
|---|---|
| `DATABASE_URL` | A PostgreSQL 15 or newer, and a database of its own for the tracker. The login may create a schema there (`GRANT CREATE ON DATABASE`): it makes `stellarc` and owns what is in it. |
| `PORT` | Where it listens. 3000 if it isn't set. |
| `KERNEL_ORIGIN` | The address that people open, as `https://<host>`: no path, and no `/` at the end. |
| `KERNEL_STELLARC_AUTH_ORIGIN` | The address of Stellarc Auth. |
| `KERNEL_STELLARC_AUTH_AUDIENCE`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_INSTANCE` | What Stellarc Auth answered when the app was added there (below). |
| `WEB_DIR` | The built web app: `dist/client` of `apps/web`. The image sets it. Without it there is only the API. |

It doesn't start if one of the five `KERNEL_STELLARC_AUTH_*` is missing, and it
binds its database to that one Stellarc Auth the first time it starts with them.

**At Stellarc Auth**, a platform owner adds the app `kernel`, with
`<KERNEL_ORIGIN>/auth/callback` as its redirect, and turns on its `app_sessions`. Its
permissions are `kernel:tickets:read` and `kernel:tickets:write`: they are
registered, allowed for the organization, and given to people by a role. See
[the README there](../apps/stellarc-auth/README.md).

**The proxy in front** does TLS. It passes on the `Host` that the browser sent, and
`Sec-Fetch-Site`, `Sec-Fetch-Mode`, `Sec-Fetch-Dest` and `Origin` as they are, or
nobody can sign in. A request may take 30 seconds. Limits per address and compression
are its work too.

## Starting it

On a Linux host with Docker, at the top of the repository:

```sh
docker compose --env-file <file> -f deploy/tracker.compose.yml up -d --build
```

- The file has the variables above, without `WEB_DIR`, one `NAME=value` a line. It
  holds secrets: keep it outside the repository, readable only by whoever starts this.
- It listens on `127.0.0.1:<PORT>` of the host, for the proxy.
- In `DATABASE_URL`, `localhost` is the container itself. A database on the same host
  is at `host.docker.internal`.
- Migrations run at every start, before it answers anything. If one fails, or the
  database can't be reached, it says why in its log, stops, and is started again.
- To update, get the new version and run the same command. People who have the app
  open keep the old pages until they load it again. Each build leaves about 1.6 GB
  behind: `docker builder prune` deletes that, and what other builds on this host left.
- There is no way back for a migration. Back up the database before an update.

Without Docker: `bun run --cwd apps/web build`, then `bun apps/stellarc-api/src/main.ts`
with the variables above and `STELLARC_KANEO=off`. The image sets that one itself: the
old Kaneo API has accounts of its own, which anybody could open at a public address.

## Checking it

| Ask | It answers |
|---|---|
| `GET /health` | 200 `{"status":"ok"}` if the database answers; 503 if it doesn't within 3 seconds. Docker asks this every 10 seconds: `docker compose -f deploy/tracker.compose.yml ps` shows `healthy`. |
| `GET /` | 200, the web app, with a `content-security-policy` |
| `GET /auth/session` | 401 `sign_in_required`. 421 `wrong_host` means that the proxy changed `Host`, or that `KERNEL_ORIGIN` is another address. |
| `GET /orgs/x/v1/boards` | 401 |

Ask through the proxy, at the real address. `/health` says nothing about Stellarc
Auth, so then sign in once, and open a board.
