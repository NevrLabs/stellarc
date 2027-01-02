# The tracker at one address

The web app (`apps/web`) and its API (`apps/stellarc-api`), from one server at one
`https` address. They belong together: signing in is a cookie that works only there
([ADR 0021](../docs/adrs/0021-browser-sign-in.md)).

```
browser ── https ──> your proxy ── http ──> tracker ──> PostgreSQL
                                               └─ https ──> Stellarc Auth
```

**It does not register its own permissions at Stellarc Auth when it starts.** Until
somebody does that by hand, and grants them, people can sign in but nobody can open a
board: [Before anybody can open a board](#before-anybody-can-open-a-board).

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

**The proxy in front** does TLS. It passes on the `Host` that the browser sent, and
`Sec-Fetch-Site`, `Sec-Fetch-Mode`, `Sec-Fetch-Dest` and `Origin` as they are, or
nobody can sign in. A request may take 30 seconds. Limits per address and compression
are its work too.

## Before anybody can open a board

Once, at Stellarc Auth. Its [route table](../apps/stellarc-auth/README.md#routes) has
what each route takes. All but step 2 are for a platform owner, from their browser.

1. Add the app `kernel` with `<KERNEL_ORIGIN>/auth/callback` as its redirect
   (`POST /v1/apps`), which answers the values above, the secret only this once. Turn on
   its `app_sessions` (`PATCH /v1/apps/kernel/settings`).
2. Register its permissions: `PUT /v1/apps/kernel/manifest` with `If-Match: *` and
   `{"permissions":["kernel:shape:read","kernel:tickets:read","kernel:tickets:write"]}`.
   This route refuses a platform owner's session. It takes the app's own token: from
   `POST /api/auth/oauth2/token`, with the client id and secret, the grant
   `client_credentials`, the scope `apps:register` and the audience as `resource`.
3. Allow them for the organization: `PUT /v1/orgs/:org/ceiling`.
4. Give them to a role: `PUT /v1/orgs/:org/roles/:role`. `kernel:tickets:read` is for
   looking, `kernel:tickets:write` for changing. The built-in roles grant nothing until then.
5. Give people that role: `PATCH /v1/orgs/:org/members/:user/roles`.

3 and 4 replace the whole list, so send what is there already too. They answer 409
`unknown_permission` if step 2 is missing.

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

**To update,** back up the database, since there is no way back for a migration. Then get
the new version and run the same command.

- A tab that was open can then ask for a script that is gone. It says "Part of Stellarc
  didn't load" and offers "Try again", which loads the page anew. So does a reload.
- Old builds stay on the disk. In one measured case each left 1.6 GB of build cache.
  `docker builder prune` clears the cache of every build on the host, not only this one's.
  Old images are not in it: `docker image prune` deletes those without a name, also of the
  whole host.

Without Docker: `bun run --cwd apps/web build`, then `bun apps/stellarc-api/src/main.ts`
with the variables above and `STELLARC_KANEO=off`. The image sets that one itself: the
old Kaneo API has accounts of its own, which anybody could open at a public address.

## Checking it

| Ask | It answers |
|---|---|
| `GET /health` | 200 `{"status":"ok"}` if the database answers; 503 if it doesn't within 3 seconds. Docker asks this every 10 seconds: `docker compose --env-file <file> -f deploy/tracker.compose.yml ps` shows `healthy`. |
| `GET /` | 200, the web app, with a `content-security-policy` |
| `GET /auth/session` | 401 `sign_in_required`. 421 `wrong_host` means that the proxy changed `Host`, or that `KERNEL_ORIGIN` is another address. |
| `GET /orgs/x/v1/boards` | 401 |

Ask through the proxy, at the real address. `/health` says nothing about Stellarc
Auth, so then sign in once, and open a board.
