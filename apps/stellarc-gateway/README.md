# Isolated Stellarc gateway candidate

**v84 development candidate deployed; replacement cutover remains gated.**
Current source is newer than the deployed artifact and is not runtime-accepted.
This Effect/Bun process is Stellarc Gateway. The model gateway (`apps/llmgw`)
and the tool gateway (`apps/toolgw`) are its subsystems, and it consumes
`packages/core-auth`. It is not an addition to the running Kaneo API. No legacy auth/domain entrypoint is imported. Rust arclet is
unchanged.

## Client paths

| Path | Org comes from |
|---|---|
| `POST /orgs/<org>/v1/chat/completions` | the path, checked against the credential |
| `POST /v1/chat/completions` | the credential |
| `POST /v1/messages` | the credential |
| `POST /v1/messages/count_tokens` | the credential |
| `GET /v1/models` | the credential |

The `/v1` paths are for clients that only accept a base URL
(`<origin>/v1`). They need a credential granted `llm:stream`; a caller-supplied
org header is ignored, except that an issuer token's `x-stellarc-org` selects
its org (see below). `POST /v1/messages` accepts the same credential either
as `Authorization: Bearer <token>` or `x-api-key: <token>`; if both are present
they must match. With `stream:true` it passes native Anthropic Messages events
through the same admission, recheck, terminal and abort lifecycle as Chat. With
`stream` false or omitted it bounds, parses and validates the upstream JSON
message before completing its run; the client-visible `model` is always the
configured alias. `POST /v1/messages/count_tokens` uses the same credential
forms, body limit and fixed upstream header set, but admits no run and debits
no call. Every admitted count writes one durable `call.count` audit row in the
same authorization transaction before the upstream send; if that audit cannot
be written, nothing is sent. Count admissions are limited to 30 per credentialed
actor per 60 seconds in the org (delegated calls bind the actor, not the
delegated subject); an excess call is a 429 `count_rate_limited` Anthropic
`rate_limit_error` with `retry-after` and sends nothing. Only the first excess
call per actor per window writes `call.deny`; repeats are not audited.
It requires the same eligible Messages share as a call (current and with calls
remaining): counting spends nothing but still uses the shared upstream, so an
exhausted share cannot count without limit. Revoked, expired, exhausted,
foreign and ungranted shares are denied with no upstream send. It returns
exactly `{ "input_tokens": n }`. On `/v1/messages`, provider failures
before headers keep their own status (for example 502 for a wrong upstream
content type or an oversized upstream body) rather than a generic 503. No caller
authentication, beta, session or organisation header is forwarded upstream.
`GET /v1/models` admits no run; when model shares are configured it lists only
the aliases the caller may use: those covered by a share issued to the caller,
or, for an issuer-token user, by any current share in the org.

## Who may use how much at once

The Gateway answers 8 requests at a time; a streamed answer holds its place until
it ends. Once a caller is known, it has at most half:

| What | In all | One caller | Beyond |
|---|---|---|---|
| Requests | 8 | 4 | 429 `caller_capacity`, `retry-after: 1`; 429 `capacity` when all 8 are taken |
| Sign-in (`/api/auth/*`, `/auth/login`), where nobody is known yet | 2 of the 8 | 2 | 429 `capacity`, `retry-after: 1` |
| Bytes of request bodies, on the routes that take more than 64 KiB | 64 MiB | 32 MiB, one body of the largest size | 429 `body_capacity`, `retry-after: 1` |
| Questions waiting on stellarc-auth | 4 | 2 | 503 `issuer_unavailable` |
| MCP sessions, until an hour after their last use | 1000 | 100 | Their own longest unused ends, with any call still running in it; its client starts a new one |

A caller is the person behind an issuer token, over all their tokens and orgs. An
agent is a caller of its own, over all its credentials, and so is a local operator
in the console: someone who is both a person at stellarc-auth and a local operator,
or who runs agents, counts once for each. A request counts for the credential it
sent from its first moment, and for the person as soon as the token is verified.
Until then it does hold a place, so a flood of made-up credentials, or of sign-ins,
can still get others refused while it lasts. A slow body can't: no sign-in route
reads one, and every other route checks the credential first.
None of these refusals asks stellarc-auth anything or opens the breaker. The 429s
write no audit row; the 503 is recorded as a denied call, like any other. The numbers are constants in `src/main.ts`, per process.

## Stellarc-auth issuer tokens

The gateway can accept user access tokens issued by `stellarc-auth` alongside
its existing static credentials. Five variables switch it on, all-or-nothing:

- `GATEWAY_STELLARC_AUTH_ORIGIN` — the issuer origin. HTTPS only, unless
  `GATEWAY_STELLARC_AUTH_LOOPBACK_DEV` allows loopback (below).
- `GATEWAY_STELLARC_AUTH_AUDIENCE` — the gateway audience provisioned in the
  issuer's app registry.
- `GATEWAY_STELLARC_AUTH_CLIENT_ID` and `GATEWAY_STELLARC_AUTH_CLIENT_SECRET` —
  the confidential client returned at provisioning. The secret must not contain
  CR or LF.
- `GATEWAY_STELLARC_AUTH_INSTANCE` — which Stellarc Auth: its id,
  `inst_<32 hex>`, the `instance` returned at provisioning.

One optional variable sits beside them and is not one of the five:
`GATEWAY_STELLARC_AUTH_LOOPBACK_DEV=1` lets the origin be `http:` on
`127.0.0.1`, `localhost` or `[::1]`, for local development only. It is off
unless set, switches nothing on by itself, and must not be set in a deployment.

With none of the five set, behaviour is unchanged: a JWT-shaped bearer
is only an invalid credential. With some but not all set, startup is refused.
The existing 43-character static credentials keep working in either mode.

**One Stellarc Auth only.** Another one at the same address has other people
under the same ids, or the same people with other rights. So the owner migration
binds this database to the origin, audience and instance it is given with the five
(`gw_issuer_binding`; the runtime role only reads it), and the Gateway does not start
with others, nor with the five on a database that is not bound. It says which of the
three differ. It asks nobody for that, so stellarc-auth may be down at the start.
The client is not bound: a client or secret that leaked is replaced without the owner.

While it runs, the id has to be in every person's token (else 401
`issuer_token_invalid`), in the Gateway's own token before a person's is sent with it,
and in every decision. Another id in one of the last two, or none, is 503
`issuer_unavailable` and a failure for the breaker, and all saved answers and the
Gateway's own token are dropped at once. `issuer instance changed` is logged once for
each id until the next start (of the last 1,024), with both; `issuer instance missing` is an answer without
one, which can also be the page of a proxy. A replacement that does not know the
Gateway's client never says an id: it is as when stellarc-auth is down, and saved
answers end within 60 seconds. There is no lasting state: once the bound one answers
again, calls work again without a restart, after the breaker's pause and the one between
two fetches of the keys (30 seconds at most).

*What another one is sent until then:* the client's secret, each time the Gateway asks for
its own token; and persons' tokens, with the questions asked before it is noticed. The
server also sends session keys, and a sign-in's code and verifier. So if somebody else
held the address, replace the secret of every client once the right one is back.

*Updating to the version with this:* update stellarc-auth first, so that it has an
id. Then add `GATEWAY_STELLARC_AUTH_INSTANCE` where the other four are set, run the
owner migration with all five, and only then start the Gateway. Without stellarc-auth
too the migration comes first: the Gateway does not start without the table.

*Going back to a version from before this:* it starts on the updated database and compares
nothing, so it trusts whoever answers at the address. The binding stays, and holds again
with the next start of this version.

*Changing it on purpose:* stop every Gateway on this database, also those of an earlier
version: a running one does not look again, and nothing stops it for you. Then run the
owner migration with the new values and `GATEWAY_STELLARC_AUTH_REBIND=<instance>:<number>`,
the row bound now, as the refusal without it says. It is good for that one change; any other
value is refused before anything is written, and so is a second migration while one runs. For that
the migration holds a lock on each of its two connections, so its URL must not lead through a pooler
that hands connections around. Binding is
the migration's last step, so one that failed before it has not changed it. One that loses a
connection stops, and can't tell whether a commit on its way still got through: run it again with the
same values, which leaves alone what is done. When it then says that `gw_audit_count_meter` is
invalid, drop that index first, as it says. The schemas that the owner's
`search_path` comes down to have to be `public` alone, as the runtime role's: the usual
`"$user", public` is fine as long as there is no schema with the owner's name. The old row stays, and `issuer.rebind` is audited with both. A
backup from before the change brings the old binding back. **For now this is refused once someone from stellarc-auth has used
this Gateway** (a `gw_principal` with `origin='stellarc-auth'`): their ids do not say which
one they are from, so the same `sub` at another one would get their row (ADR 0018, *Open*).

When configured, a bearer of the base64url shape `xxx.yyy.zzz` is treated as an
issuer token on every credentialed route. `/v1/messages` and
`/v1/messages/count_tokens` accept the same token in `x-api-key`; if Bearer and
`x-api-key` are both present they must still match. The gateway verifies the
token against `<origin>/api/auth/jwks` with EdDSA, exact issuer, zero clock
tolerance, an audience containing the gateway audience, `azp` and `client_id`
equal to the configured client, `instance` equal to the configured one, and string
`sub`, `sid` and `jti` claims. A
token without `sid` (including a machine token), an opaque/resource-less token,
or a token for another audience or client is refused as `issuer_token_invalid`.

Org selection is independent of authorization. `x-stellarc-org` selects the
org and must match `^[A-Za-z0-9_-]{1,64}$`, the issuer's own rule; anything
else is 400 `invalid_org` before any issuer call. Without the header, the
token's `orgs` snapshot must contain exactly one entry or the call is refused
with 403 `org_required`. The claim is never authority. The gateway asks
`POST <origin>/v1/decisions/authorization` with its own client-credentials
token on every admission a cached answer does not cover, keeps the machine
token (another is fetched from 30 seconds before it expires, and it is used meanwhile
until 5 seconds before; one that fails is tried again after 3 seconds), and caches a decision per token
(`jti`, `sub` and `sid` together) and org for at most the earlier of
`expires_at` and 60 seconds. Grants and refusals are kept apart, at most 1024 of
each; the oldest entry is evicted. A refusal that is not about membership holds
for the token in every org.

Every issuer call must finish, body included, within 3 seconds, follows no
redirect and may be at most 64 KiB; a larger reply is 503, and so is a JWKS
document that is not a key set. One admission has 4 seconds in total across
all of its calls, the retries below included, and nothing is sent once that
budget is spent. When a question has to be asked again, because somebody signed out or
another installation answered meanwhile, whoever waits on it still waits no longer than
that. Giving up then says nothing about the issuer and doesn't count for the breaker. The decision call also ends when the last request
that waits for it ends. The JWKS fetch and that of the gateway's own token don't: each is
shared by whoever needs it within its 3 seconds, and a request that ends only stops
waiting. At most 4
admissions wait on the issuer at once, half of the 8 request places; a fifth
is refused at once with 503 `issuer_unavailable`, so a stalled issuer always
leaves places for static credentials. One person has at most 2 of the 4, over
all their tokens and orgs: a third different question gets the same 503. The
issuer is not asked for either, so neither counts for the breaker. The cap and
the breaker are taken only
where a request would wait on the issuer, so a forged token whose key is unknown
takes neither until the 30 second pause between key fetches is over. Requests
with the same token and org while its decision is still being fetched share that one call
and its one place at the cap, and a request that ends stops waiting at once.
While the signing keys are fetched nobody has checked the token yet, so there
each request counts for the name its token gives, together with the questions that
person has open: a third is refused, whatever its token, and may simply be sent
again. It doesn't count against questions that need no key fetch, or anybody could
use those up by naming that person. For that moment, a few seconds at most, two
things remain possible: tokens with unknown keys can take more than 2 of the 4, and
two made-up tokens naming a person can get that person's own request refused if it
needs the keys as well.

The breaker counts one verdict per issuer wait, never per leg. A failure is
a wait that ended without a decision for an issuer-side reason: a timeout, a
transport error, a 408, 429 or 5xx reply, an unreadable or incoherent reply,
a reply or own token of another installation,
a token endpoint error, or a machine token the decision endpoint keeps
refusing. A decision, grant or the user's own refusal, starts the count
again; a JWKS reply alone does not, and a request whose caller left counts
nothing. After 3 consecutive failures the breaker opens: for 5 seconds every
request that would ask the issuer is refused with 503 `issuer_unavailable`
without any issuer call, then one request is let through; its result closes
the breaker or opens it again. A decision that lands while it is open, from
a call that began earlier, closes it at once. A request answered from a fresh
decision cache entry, grant or refusal, is served while the breaker is open,
and so is every recheck of a held stream whose decision is still cached. A
request whose client disconnects while the issuer is being asked is 408
`request_deadline` and writes no audit row (nothing ran); it is counted in
the unlabelled `stellarc_gateway_issuer_request_aborts_total` metric. The
30-second request deadline and server shutdown end such a request the same
way and are not counted.

The decision's `subject` and `org` must equal the token's `sub` and the
requested org. Everything else fails closed, and only the user's own refusal
is ever remembered. A decision whose `error` is one of the user's reasons
(`invalid_token`, `token_client_mismatch`, `user_token_required`,
`session_not_live`, `user_banned`, `not_a_member`) denies the call with 403
`issuer_decision_denied` and is remembered for the same key for 10 seconds, so
a valid token that may not act costs one issuer call per window, not one per
request. A decision 401 for any other reason (`client_credentials_token_required`,
or one this gateway does not know) is about the gateway's own machine token:
it is asked again with a fresh one, twice at most, and if the last is refused too the call is
503 `issuer_unavailable`. A decision 408, 429 or 5xx, any other decision
refusal, a transport failure and a failure of the gateway's own client (a
token endpoint error or malformed reply) are 503 `issuer_unavailable`, never
the caller's 403, and none of them is remembered. Token claims are never a
fallback.

An admitted issuer user is upserted as a human `gw_principal` named
`sa_<hash(org, sub)>` with `origin='stellarc-auth'`, inside the admission lock,
after all network I/O. Only this upsert writes that origin; it is the durable
marker that an `sa_` id alone was not. The first admission writes a
`principal.create` audit row. Only `gateway:` permissions from the live
decision are copied, with the prefix stripped; `gateway:manage` is dropped even
if granted. Permissions are rewritten on every admission, so a revocation lands
on the next call and writes a `principal.sync` audit row; a principal an
operator disabled stays disabled (403 `principal_inactive`). Only a row that is
this human (same id, subject, org and kind) and carries the origin is reused.
Any other row holding that id (another subject, org or kind, or one without
the marker) is never touched, and the call is refused with 403
`issuer_principal_conflict`. Every issuer refusal is recorded as an anonymous
`call.deny` whose payload carries its `reason`. An issuer-token user may use
any current model share in the org, not only one issued to them; each such call
is charged to that share and its id is in `call.admit`. That org-wide share
use needs both `kind='human'` and the origin: every other actor stays
principal-scoped and must be an agent to use a share at all.

Every authorization after the admission sees the credential as it stands, not
as it stood when the request began. A static credential is read again from the
store each time. An issuer identity is asked its live decision again first,
outside the admission lock and within the bounds above (the decision cache of
at most 60 seconds, the cap and the breaker); the answer is what the locked
check sees. This covers the run admission and the count_tokens authorization,
which ask again after the request body has been read, each tool call's
authorization and every recheck of a held stream or tool call, and the
recheck a held approved write makes before taking its lock. A decision
refused or unavailable by then withholds what was held, exactly as a revoked
static credential does. A revocation therefore lands on the first recheck
after the decision cache expires, with no wait for the 5-minute token. The
re-ask verifies the token again with zero clock tolerance: a held stream or
tool call that outlives the access token's `exp` is withheld with
`issuer_token_invalid`, whatever the decision cache holds.

The Messages route is absent unless configured independently with
`GATEWAY_MESSAGES_PROVIDER_URL`, `GATEWAY_MESSAGES_PROVIDER_MODEL` and
`GATEWAY_MESSAGES_PROVIDER_SECRET`; `GATEWAY_MESSAGES_MODEL_ALIAS` is optional
and defaults to the upstream model. Any one of these variables requires the
complete set, `GATEWAY_ENABLE_LIVE=approved`, and the existing
`GATEWAY_MODEL_SHARE_ORG`/`GATEWAY_MODEL_SHARE_CONNECTION` pair. The
`message_start` model is always replaced with the client alias, whatever the
upstream spells it. The 30 s request deadline answers 408 `request_deadline`
(`timeout_error` on Messages) before headers and one native timeout error frame
after them; the run is recorded as cancelled. A Messages-only configuration leaves Chat in local-fixture
mode (no inference, no spend).

### Server-owned provider adapters

`GATEWAY_MODEL_CONFIG_PATH` selects the checked-in provider-adapter mode. The
file is server-owned JSON with `connections`, `routes` and `groups`; callers
cannot choose an endpoint, upstream model, credential, or provider. S1 mounts
only direct Chat routes backed by the checked-in `glm-chat` adapter; group
fallback and non-Chat adapter wires remain disabled. Adapter mode requires
`GATEWAY_ENABLE_LIVE=approved`, does no provider I/O at startup, and is
exclusive with the legacy `GATEWAY_PROVIDER_URL` and
`GATEWAY_MESSAGES_PROVIDER_URL` route slots: setting both modes is a startup
failure.

A connection binds an org, connection name, checked-in adapter id, and a
credential reference such as `{ "kind": "api-key", "secretRef":
"GATEWAY_GLM_SECRET" }`. The referenced environment variable holds the secret;
the config file never does. Adapter Chat responses use OpenAI structured
errors, keep the gateway-generated `x-request-id`, admit the 32 MiB governed
model body budget, and always rewrite upstream model spellings to the client
alias. Owner operators issue or revoke disposable shares offline with:

```sh
GATEWAY_OWNER_DATABASE_URL=... \
GATEWAY_MODEL_CONFIG_PATH=... \
bun apps/llmgw/src/model-share-cli.ts issue <alias> <operator> <principal> <ttl-seconds> <calls>
GATEWAY_OWNER_DATABASE_URL=... \
GATEWAY_MODEL_CONFIG_PATH=... \
bun apps/llmgw/src/model-share-cli.ts revoke <alias> <operator> <share>
```

The CLI performs the same audited `modelShares.issue`/`revoke` transaction as
the serving path. It is not a public management API and does not authorize a
live or paid canary by itself.

The model-sharing candidate requires both `GATEWAY_MODEL_SHARE_ORG` and
`GATEWAY_MODEL_SHARE_CONNECTION` alongside the approved configured provider
route. In that mode only same-org agents with a current share can see or call
that model, plus issuer-token users, who may use any current share in the org.
Set `GATEWAY_MODEL_ALIAS` to retain a client-facing name (for
example `glm`) while `GATEWAY_PROVIDER_MODEL` names the upstream model (for
example `glm-5.3`). Without an explicit alias, both names are the same. The
alias is part of the grant binding; changing it requires a new share. A share
limits admitted calls, not tokens or spend. Use a new connection ID if the
upstream project changes, even if the secret handle stays
the same. Share issue/revoke are owner-only internal operations; no public
management API or live provider rollout is enabled by the fixture proof.

## Tool registry

`/mcp` lists five meta-tools: `skills`, `search`, `describe`, `call` and
`execute`. Operations are never direct tools: find them with `search`, read
their full signature with `describe`, and run them with `call` (one
`{path, input}` or an array, run in order) or from `execute`. Results are
text JSON plus the same value as `structuredContent`. `tools.stellarc.status`
is the host diagnostic, authorized by `mcp:status`; the configured pinned read
is `tools.resend.listDomains`. A caller without the exact operation grant sees
neither, and `describe`/`call` treat a hidden path like an unknown one.
Operations that need approval return `ApprovalNotEnabled` and never run.
`DELETE /mcp` ends a bound
MCP session under the same credential, session binding and denial audit rules
as `POST /mcp`; other HTTP methods on `/mcp` are refused with 405. Set
`GATEWAY_RESEND_ORG`, `GATEWAY_RESEND_CONNECTION`, and `GATEWAY_RESEND_SECRET`
together. Grant the exact operation scope as well as `mcp:status`; the scope
binds the org, server connection, and checked-in definition. Changing the
connection identity or revision requires a new grant. The caller cannot select
an upstream credential.

### Per-user OAuth upstream connections (Gmail, fixture half)

One agent-owned Gmail mailbox per `(agent, provider)`, connected by an operator
through a browser consent. Nothing here reaches Google until the live half
(a real OAuth client and a test mailbox, an owner item) is configured.

- **Config.** `GATEWAY_GMAIL_ORG`, `GATEWAY_GMAIL_CONNECTION`,
  `GATEWAY_CONNECTION_KEY` (canonical 32-byte base64; required whenever a
  connection binding is configured, not only for approvals),
  `GATEWAY_GOOGLE_CLIENT_ID`, `GATEWAY_GOOGLE_CLIENT_SECRET` and
  `GATEWAY_GOOGLE_HOSTED_DOMAINS` (comma list; empty accepts no domain).
  `GATEWAY_GOOGLE_AUTHORIZE`/`TOKEN`/`JWKS`/`ISSUER` and `GATEWAY_GMAIL_ORIGIN`
  default to Google and accept a loopback URL only with
  `GATEWAY_GOOGLE_LOOPBACK=1` / `GATEWAY_GMAIL_LOOPBACK=1` (checks only).
- **Routes** (cookie human with `manage`; the POSTs also need the exact
  Origin): `POST /manage/connections/start {agent}` returns the Google
  authorize URL; `GET /manage/connections/callback` consumes the consent and
  redirects to the fixed `/#connections=<connected|refused>`;
  `POST /manage/connections/:id/disconnect`; `GET /manage/connections` lists
  identifiers, state and a closed fault code, never a secret column.
- **Consent** is a row in its own table, consumed once by a single
  `DELETE ... RETURNING`, and the callback is honoured only for the operator's
  own session. A replayed, expired, foreign-session, wrong-PKCE or
  non-allowlisted-domain consent stores nothing. Scopes: `openid email`,
  `gmail.modify`, `gmail.send`; the ID token's signature, issuer, audience and
  `hd` are verified.
- **Tokens** live only in `gw_upstream_connection.secret_cipher`
  (AES-256-GCM, bound to id/org/principal/provider/key version). The runtime
  role has no `DELETE` and cannot change `org`/`principal_id`. Physical removal
  is an owner-role SQL statement (no CLI in this slice, S6-R1-17):
  `DELETE FROM gw_upstream_connection WHERE id = '<id>'` after a disconnect.
  Apply the schema with `core-auth/src/migrate.ts`.
- **Refresh.** `identity_version` moves only when the mailbox changes;
  `secret_version` is the refresh compare-and-swap. The refresh intent is
  committed before the token call; a rotation whose secret write is lost leaves
  the intent stamped and the maintenance loop's reaper clears the secret and
  marks `refresh_failed` (the former token is never replayed). One upstream
  `401` triggers one refresh and one retry; nothing else is retried.
- **Send** takes `{to, cc?, bcc?, subject, text}`; the gateway builds the MIME
  with the connection's mailbox as `From` (no attachments, no HTML). The
  approval binds `(connection id, identity_version)` through the existing
  `binding` field and re-reads the live row inside the claim.
- **Disconnect** is local: the row is `disabled`, its secret cleared, and its
  pending approvals are withdrawn through the S2b cancel primitive. Nothing is
  revoked at Google.
- Check: `bun apps/stellarc-gateway/src/upstream-connection-check.ts` (id
  `upstream-connection`, fresh PostgreSQL cluster).

### Code mode

`/mcp` also serves `execute`, which takes `{ code }`: one JavaScript program
over the tools the caller is granted, with Executor-compatible discovery
(`tools.search`, `tools.search.describe`) and the
`{ status, execution: { ok, value, error, logs, toolCalls } }` result envelope.
Tools sit under `tools.stellarc.status` and, when granted,
`tools.resend.listDomains`. New operations are reached through `call` and code
mode, never as one more top-level MCP tool.

A program is a function body: statements, `return` and top-level `await`. A
bare function expression such as `async () => { ... }` (the Executor v1
convention) is refused with `program_is_a_function` instead of silently
returning `null`.

The program runs in a fresh QuickJS (WASM) runtime with no `fetch`, `process`,
timers or imports; a host tool call is its only way out. Each call is admitted,
run-recorded, rechecked and settled exactly as the direct MCP tool, and
ungranted tools are absent from the program. Before the result is returned, every
scope read during the program is rechecked, so a revocation during the program
withholds the whole result. Limits: 20 tool calls, at most 4 in flight (each
holds an admitted run against the gateway-wide run ceiling), 10 s wall, 100 ms
per synchronous slice, 32 MiB memory, 64 KiB per value and 16 KiB of logs. The
pinned QuickJS raises the slice interrupt as an uncatchable error, so a program
cannot swallow it and spin; `codemode-check.ts` pins that behaviour and must
pass on any QuickJS upgrade. Tool errors reach the program only as
`Tool denied or unavailable`. Earlier calls stay in effect after a failure;
never re-run a failed program blindly.
A program that calls no tool writes no run or audit row, as with `tools/list`;
only spans and HTTP logs record it.
Approval-gated writes are not exposed to code mode yet.

`bun apps/toolgw/src/integration-catalog.ts` from the repository root reads the
public `integrations.sh` Resend surface and prints a candidate for human review.
It does not download the linked spec, install tools, or grant access. Installed
definitions are checked in separately; serving never depends on the catalog.

## Runnable checks

Use the repository-pinned Bun and dependencies. Run compilation and tests on
the build host, never on Terminus. The PG checks require a **fresh disposable
PostgreSQL cluster/role namespace per script** (they create a login role):
`SPIKE_OWNER_DSN` is its owner connection,
and `SPIKE_RUNTIME_DSN` connects as the `gateway_runtime` role that the script
creates. Never supply an existing application database. Do not print either
connection string.

From this package:

- `bun run test`: actual pinned Better Auth endpoints with signed local IdP.
- `bun run test:store`: restricted PG role, credentials/delegations, audit and
  deterministic concurrent revoke/admit lock barriers.
- `bun run test:http`: real sockets, fixture streaming and Effect MCP protocols,
  session binding, exact origin, unknown-tool denial and denial audit.
- `bun run test:audit`: local OTLP receiver, malformed/partial acknowledgements,
  uncertain replay, checkpoint failure and bounded capacity decisions.
- `bun run test:stream`: intercepted local upstream; revoke during a pending
  read must stop output. This does not call a real inference provider.

A named check is not a passing receipt. Consult the source-hashed receipts in
`../../docs/spikes/auth-llmgw-receipts/` and the active delivery ledger at
`../../docs/spikes/stellarc-gateway-delivery.md` for actual outcomes.

## Terminal outcome when a stream is cancelled

If recording the terminal outcome still fails after three attempts while a
stream is being cancelled, the request path does not report it. The run is not
lost: the 5-second recovery loop finishes it, with the outcome already chosen if
that much was stored, or as `interrupted` once the two-minute grace has passed.
It logs `terminal recovery pending` for as long as that keeps failing. A
terminal write still in flight at shutdown is awaited and, if it fails, logged
as `shutdown terminal audit unavailable`.

## Activation boundary

From this package, `bun ../../packages/core-auth/src/migrate.ts` is the
owner-only CLI; runtime never migrates or bootstraps. It requires
`GATEWAY_OWNER_DATABASE_URL`, `GATEWAY_BOOTSTRAP_SUBJECT`, exact
`GATEWAY_RUNTIME_ROLE=stellarc_gateway_runtime`, and the configured origin/OIDC/auth
variables read by the CLI. With the five `GATEWAY_STELLARC_AUTH_*` variables it also
binds the database to that stellarc-auth (above). Do not rerun it against an existing deployment merely
because its source path moved. Prepare a separate candidate database and roles,
loopback listener, environment file and
service unit. Verify runtime cannot access the frozen application database,
change schema or mutate/delete audit evidence before activation. A migration
success message alone does not establish these privileges.
The CLI builds `gw_audit_count_meter` with `CREATE INDEX CONCURRENTLY` (keep
DDL like it out of `gatewaySchema`). Before the metered runtime serves, confirm
`SELECT indisvalid FROM pg_index WHERE indexrelid='gw_audit_count_meter'::regclass`
is true; build it in a quiet window or with a session `lock_timeout`.
The migration also adds `gw_principal.origin` in place (`ALTER TABLE ...
ADD COLUMN IF NOT EXISTS`); rows that predate the column become `local`, so
an issuer principal written by an earlier build is refused with
`issuer_principal_conflict` until an operator marks it `stellarc-auth` or
removes it. **Run the migration before any new pod serves.** A pod of the
earlier build that admits an issuer user in between writes that principal
without the marker, and every later build refuses it as above. The schema
runs in one transaction with a 2-second `lock_timeout`: the origin ALTER
re-locks `gw_principal`, which every admission reads, so rather than queue
behind a long-held lock the migration fails at once, changes nothing, and is
rerun in a quiet window. The database also refuses an issuer principal that
is not human (`gw_principal_issuer_human`: `origin = 'stellarc-auth'` requires
`kind = 'human'`).

The provider defaults to **LOCAL FIXTURE ONLY**. No paid/subscription canary is
authorized. External MCP proxying, trusted run attribution, public human login,
Maple candidate persistence and full-repository release gates remain separate
acceptance requirements. Do not remove Cloudflare Access or replace routing
until the candidate's current-auth denial behavior and exact rollback are
verified. Never borrow another app's OIDC client or upstream credentials.
