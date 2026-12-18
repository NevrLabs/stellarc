# v1 feasibility spike — RESULTS (answers MAJ-02)

Question (design review MAJ-02): do the v1 core dependencies actually run inside Cloudflare
Workers / open-source workerd: **Better Auth 1.7.x** on both storage paths (per-org DO SQLite and
Postgres), **one Drizzle schema for both dialects**, and a **CEL evaluator that needs no eval and
can bound cost**?

All runs: fxbuilder (`fxcompute-01`), 2026-12-18. Every number below is copied from the raw files
in [`results/`](results/). Nothing was deployed to Cloudflare; "Cloudflare" claims below are
from local `wrangler dev` / `wrangler deploy --dry-run` / `wrangler check startup` only.

## Verdicts

| # | Item | Verdict |
|---|------|---------|
| 1 | Better Auth 1.7.30 in a Worker, DO SQLite + Postgres, `wrangler dev` + workerd | **WORKS WITH CAVEATS** — size and startup fit; sign-up/sign-in each cost ~100–160 ms CPU (scrypt), so the **Workers Free 10 ms CPU limit is out**, Paid only. **No RFC 8693 token exchange** (extension point only). |
| 2 | Drizzle dual dialect from one source | **WORKS WITH CAVEATS** — one column kit makes both `sqliteTable` and `pgTable` (incl. all Better Auth + plugin tables); 10/10 CRUD+CAS steps give identical results. **Transactions do not port**: an async `db.transaction()` on DO SQLite does not roll back. |
| 3 | CEL in workerd | **WORKS WITH CAVEATS** — `@marcbachmann/cel-js` 8.0.0 runs with code generation disabled and gets the rule right. It has **no runtime cost budget**; the bound is a 15-line static cost check over its AST (added here), which rejects the pathological expression. |

Driver: **RUN PASS (22/22)** on workerd and **RUN PASS (22/22)** on `wrangler dev`
(`results/run-workerd.txt`, `results/run-wrangler-dev.txt`), same driver, same source.

## Versions (`results/versions.txt`)

```
host: fxcompute-01 linux 6.1.0-57-amd64 4cpu 7G fs=ext4
node: v22.21.1  npm: 10.9.4
workerd binary: workerd 2026-12-10 v8 16.0.141.12 (npm workerd@1.20261210.1)
wrangler: 4.175.0  miniflare: 5.20261210.1  wrangler's workerd dep: 1.20261210.1
better-auth: 1.7.30   @better-auth/core: 1.7.30   @better-auth/drizzle-adapter: 1.7.30   @better-auth/oauth-provider: 1.7.30
drizzle-orm: 0.45.4   postgres (postgres.js): 3.4.11   kysely: 0.29.10   jose: 6.3.1   zod: 4.6.7
@marcbachmann/cel-js: 8.0.0   @bufbuild/cel: 0.6.2   @bufbuild/re2: 0.6.2
postgres server: postgres (PostgreSQL) 16.15 (Debian 16.15-1.pgdg13+2)   (docker postgres:16)
```

- Exact pins in `package.json` + `package-lock.json` (sha256 `14c83953…069cd6`, same on both hosts).
  better-auth 1.7.30 is the current `latest` stable (2026-12-07).
- Same workerd build on both sides (standalone `workerd@1.20261210.1` = the one wrangler 4.175.0
  uses), and the same compat date `2026-12-01` + `nodejs_compat`. These are the pins from the
  prior spike (#521), so the two spikes measure the same runtime.
- postgres.js is pinned to the 3.4 line (`v3-latest`), not 4.3.0: drizzle 0.45.4 lists
  `postgres >=3` and 4.x was released ten days ago. 4.x was not tried.

## What was built

| File | Role |
|------|------|
| `src/worker.js` | The ONE app source. `/do/*` goes to the per-org `OrgDO` Durable Object (Better Auth + CRUD on `ctx.storage` via `drizzle-orm/durable-sqlite`). `/pg/*` runs in the stateless Worker (Better Auth + CRUD on Postgres via `drizzle-orm/postgres-js`, one short-lived client per request). `/cel` runs the CEL cases. `/schema` prints the generated DDL. |
| `src/schema.js` | **The single schema source.** A column kit per dialect (`sqliteKit`, `pgKit`: `text/int/ms/bool/date/json`), `defineItem(kit)` for the portable table, `defineAuth(kit, options)` which turns Better Auth's own `getAuthTables(options)` metadata (core + `jwt` + `oauthProvider` tables) into drizzle tables through the same kit, and a 10-line `ddl()` that emits `CREATE TABLE` from drizzle's `getTableConfig`. |
| `src/auth.js` | `betterAuth()` with email/password, `jwt` + `@better-auth/oauth-provider` (so the bundle and schema are the real v1 shape), drizzle adapter. |
| `src/crud.js` | The same CRUD + CAS script for both stores, plus non-portable probes. |
| `src/cel.js` | cel-js environment with parse limits, the static cost check, the test cases, and `@bufbuild/cel` as the comparison evaluator. |
| `wrangler.jsonc` / `config.capnp` | `wrangler dev` config / workerd config. workerd runs **wrangler's own bundle** (`dist/worker.js` from `wrangler deploy --dry-run`), so both runtimes execute the same bytes. |
| `driver/run.mjs` | One driver for any base URL: CEL checks, CRUD diff, Better Auth round-trip on both stores, token-exchange probe. Exits 1 on any failed check. |
| `scripts/phase0-install.sh`, `phase1-run.sh`, `phase2-schema.sh`, `startup-breakdown.py` | Exactly what ran on fxbuilder. `workerd/baseline.capnp` + `hello.js` = empty worker for the CPU baseline. |

## Commands

```bash
# from Terminus (this host blocks node/workerd): sync the self-contained package, run there
rsync -a --exclude node_modules --exclude .data --exclude .tools --exclude results --exclude dist --exclude dist-min \
  spikes/v1-feasibility/ fxbuilder-lan:ci/v1-feasibility/
ssh fxbuilder-lan 'bash ~/ci/v1-feasibility/scripts/phase0-install.sh'  # private Node 22.21.1 (sha256-checked), npm ci --prefix $PWD, versions
ssh fxbuilder-lan 'bash ~/ci/v1-feasibility/scripts/phase1-run.sh'      # bundle, startup profile, docker PG, CPU, driver on workerd + wrangler dev
ssh fxbuilder-lan 'bash ~/ci/v1-feasibility/scripts/phase2-schema.sh'   # generated DDL for both dialects

# the underlying invocations
wrangler deploy --dry-run --outdir dist            # and --minify --outdir dist-min
wrangler check startup --outfile .data/startup.cpuprofile
docker run -d --rm --name spike-v1-pg --network host -e POSTGRES_USER=spike -e POSTGRES_PASSWORD=spike -e POSTGRES_DB=spike postgres:16 -c port=25432
workerd serve config.capnp --directory-path do-disk=$PWD/.data/wd --socket-addr http=127.0.0.1:18803
wrangler dev --ip 127.0.0.1 --port 18804 --persist-to .data/wrangler
node driver/run.mjs http://127.0.0.1:18803 workerd      # and :18804 wrangler-dev
```

## 1. Better Auth 1.7.30 — WORKS WITH CAVEATS

### Bundle size (`results/bundle.txt`)

The measured Worker contains everything v1 would ship together: better-auth + jwt +
oauth-provider + drizzle (both dialects) + postgres.js + **both** CEL libraries.

| Build | Uncompressed | gzip |
|-------|-------------:|-----:|
| `wrangler deploy --dry-run` | 4,145.51 KiB | 732.15 KiB |
| `... --minify` | 1,958.11 KiB | 503.75 KiB |

- Against the limits named in MAJ-02 (3 MB Free / 10 MB Paid, compressed): **fits both** — 732 KiB
  gzip unminified is ~24% of the Free limit.
- **The MAJ-02 limit numbers are stale.** Cloudflare's limits page now says Worker size is
  **64 MiB uncompressed on Free and Paid, "There is no compressed size limit"**
  (`results/cloudflare-limits-excerpt.txt`, retrieved 2026-12-18). Fits that too (4.0 MiB).
- Biggest contributors (unminified bytes): zod 786 K, kysely 645 K (a hard dependency of
  better-auth, bundled even though drizzle is the adapter), better-auth 497 K, oauth-provider 398 K,
  drizzle-orm 345 K, @better-auth/core 344 K, @bufbuild/cel + protobuf + re2 610 K together,
  cel-js 159 K, postgres.js 85 K.
- Password hashing: `@better-auth/utils` resolves its `workerd` export condition to
  **`node:crypto` scrypt** (needs `nodejs_compat`); the pure-JS `@noble/hashes` scrypt is not in
  the bundle (`password KDF in bundle: ... password.node present=2 / @noble/hashes scrypt present=0`).

### Startup CPU (`results/startup-profile.txt`, `results/cpu-workerd.txt`)

| Measure | Result | Limit |
|---------|--------|-------|
| `wrangler check startup` CPU profile, non-idle sampled time | **453.1 ms** (profiler on) | Workers startup: **1 s** (Free and Paid) |
| workerd process CPU from spawn to first response, this bundle | 480.8 / 513.9 / 526.5 ms (3 runs) | — |
| same, empty worker (`workerd/baseline.capnp`) | 76.6 / 49.4 / 145.7 ms | — |
| **delta = cost of this bundle at startup** | **404.2 / 464.5 / 380.8 ms** | 1 s |

- Under the 1 s limit with about 2x headroom, measured on fxbuilder (4 vCPU, shared), not on
  Cloudflare. Cloudflare reports the real `startup_time_ms` only on `wrangler deploy` /
  `versions upload`, which this spike was told not to do.
- Where the time goes (profile self time, approximate attribution): 252.8 ms (55%) in the
  `startup` frame (parsing/compiling the 4 MB script), then zod 43 ms, @bufbuild/protobuf 26 ms,
  GC 22 ms, cel-js 12 ms, our `src` (both schemas built at import) 11 ms. **Minify and dropping
  the second CEL library are the obvious levers**; neither was needed to fit.
- CPU method: sum of `/proc/<workerd>/task/*/schedstat` on-CPU ns for the whole process
  (all threads), read before and after. The run-to-run spread is real (shared host).

### Sign-up / sign-in round-trip on both stores (`results/run-*.txt`)

Same steps on DO SQLite (`/do/api/auth`) and Postgres (`/pg/api/auth`), on both runtimes:

| Step | DO SQLite | Postgres |
|------|-----------|----------|
| `POST sign-up/email` | 200, user returned | 200, user returned |
| same email again | 422 | 422 |
| `POST sign-in/email`, wrong password | 401 | 401 |
| `POST sign-in/email` | 200 + session cookie | 200 + session cookie |
| `GET get-session` with that cookie | 200, same email | 200, same email |

Postgres readback after the runs (`results/pg-readback.txt`): 13 tables, the user row with
`email_verified=f` and `created_at` stored as integer epoch ms (`1797567172083`), a
`credential` account with a 161-char scrypt hash, 2 sessions.

**Per-request CPU** (workerd, whole process, 3 runs each, `results/cpu-workerd.txt`):

| Request | DO SQLite | Postgres |
|---------|-----------|----------|
| sign-up | 157.2 / 164.1 / 157.3 ms | 139.4 / 143.7 / 137.7 ms |
| sign-in | 117.3 / 96.2 / 103.4 ms | 147.6 / 112.2 / 139.5 ms |
| sign-in, wrong password | 103.9 / 91.8 / 122.9 ms | 126.4 / 134.9 / 151.8 ms |

The cheapest request measured (a rejected CEL rule) cost 2.4–3.0 ms, which bounds the per-request
floor. The rest is scrypt (Better Auth default: N=16384, r=16, p=1, 64-byte key, ~32 MiB).

- **Workers Free (10 ms CPU per request) cannot run email/password sign-in.** Paid (30 s default,
  5 min max) has plenty of room. Moving to a cheaper KDF would be a security downgrade; the
  realistic answer is "Managed = Paid plan", or keep password hashing off the Worker.
- Postgres from a Worker on workerd needs `globalOutbound` to a `network` service that allows
  `private`/`local` (the default outbound is public only). On Cloudflare this URL would be
  `env.HYPERDRIVE.connectionString`; Hyperdrive itself was not exercised (no deploys).
- The drizzle adapter's `transaction` option defaults to **false** in 1.7.30, so Better Auth writes
  user + account as separate statements on both stores (no atomic sign-up). With DO SQLite that
  is the only safe setting — see the transaction finding in §2.

### RFC 8693 token exchange — NOT SUPPORTED (as expected)

- Live probe, both stores, both runtimes: `POST /oauth2/token` with
  `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` →
  `400 {"error":"unsupported_grant_type","error_description":"unsupported grant_type urn:ietf:params:oauth:grant-type:token-exchange"}`.
- Discovery (`/.well-known/openid-configuration`): `grant_types_supported =
  ["authorization_code","client_credentials","refresh_token"]`.
- Better Auth's own docs list "Token exchange (RFC 8693)" under **Not built in** and say an
  extension grant can add it; the 1.7.30 typings describe `extendOAuthProvider(ctx, extension)` /
  `oauthProvider({ extensions })` with RFC 8693 as the example of a protocol plugin that adds a
  grant. So: no token exchange today; a documented extension point to write one.

## 2. Drizzle dual dialect — WORKS WITH CAVEATS

**How one source yields both dialects** (`src/schema.js`): tables are written once against a
kit, e.g. `defineItem = (k) => k.table("item", { id: k.text("id").primaryKey(), body:
k.json("body").notNull(), version: k.int("version").notNull(), updatedAt: k.ms("updated_at").notNull() })`.
`sqliteKit.table = sqliteTable`, `pgKit.table = pgTable`; the kit maps:

| Kit type | SQLite | Postgres | Same stored value? |
|----------|--------|----------|--------------------|
| `text` (ids) | `text` | `text` | yes |
| `int` (CAS version) | `integer` | `integer` | yes |
| `ms` (epoch ms number) | `integer` | `bigint` (mode number) | yes |
| `date` (JS `Date`) | `integer` timestamp_ms | `bigint` via a 4-line `customType` (Date ↔ epoch ms) | yes — **not** `timestamp` |
| `json` | `text` mode json | `text` via a 4-line `customType` (JSON.stringify/parse) | yes — **not** `jsonb` |
| `bool` | `integer` mode boolean | `boolean` | same JS value, different storage |

Better Auth's 13 tables (core + `jwt` + `oauthProvider`) are **generated from Better Auth's own
metadata** through the same kit, so plugin tables are never hand-written per dialect. The full
generated DDL for both dialects is in `results/schema-ddl.sql`.

**Same CRUD + CAS on both stores, diffed** (`crud_diff` in `results/run-*.txt`):

| Step | Result on both | DO vs PG |
|------|----------------|----------|
| insert 2 rows `.returning()` | both rows, JSON body round-trips | identical |
| select by id | 1 row | identical |
| CAS `UPDATE … WHERE id='i1' AND version=1` `.returning()` | `[{"id":"i1","version":2}]` | identical |
| same CAS again (stale version) | `[]` (0 rows) | identical |
| upsert `onConflictDoUpdate` with `version = version + 1` | version 2 | identical |
| list ordered, `count()` | 2 rows, `2` (a JS number on both) | identical |
| epoch ms `8640000000000000` (max JS Date) | read back exactly | identical |
| delete `.returning()` | `[{"id":"i2"}]` | identical |
| reset (delete all) | ok | identical |
| **async `db.transaction()` that throws** | **DO: version 99 (write kept!) / PG: version 2 (rolled back)** | **different** |

### What does NOT port

1. **Transactions.** drizzle's durable-sqlite driver runs the callback inside
   `ctx.storage.transactionSync()` (`durable-sqlite/session.js:32`). An `async` callback returns a
   promise, the sync transaction commits immediately, and a later throw rolls back nothing (the
   `version: 99` above). A **sync** callback with `.run()` does roll back on DO (probe
   `tx_rollback_sync`: the in-transaction write of 98 was discarded, value stayed 99), but
   postgres.js only offers async transactions. **There is no single transaction pattern for both.**
   Shared code must either avoid multi-statement transactions or go through a small per-dialect
   `atomic()` helper.
2. **Raw SQL execution API**: `db.all(sql)` (durable-sqlite) vs `db.execute(sql)` (postgres-js).
3. **Raw SQL dialect**: `json_extract(body,'$.a')` works on SQLite, fails on PG; `(body::jsonb)->>'a'`
   works on PG, `SQLITE_ERROR: unrecognized token ":"` on SQLite. JSON-in-TEXT means JSON queries
   are per-dialect (or not done in SQL).
4. **Raw result types**: raw `count(*)` is `1` on SQLite and `"1"` on PG (bigint as string). The
   query builder's `count()` hides this; raw SQL does not.
5. **Text ordering and LIKE look portable but are not**: `ORDER BY id` gives
   `["Banana","apple","cherry"]` on SQLite (binary) vs `["apple","Banana","cherry"]` on PG
   (en_US.utf8 collation); `LIKE 'APP%'` matches `apple` on SQLite (ASCII case-insensitive) and
   nothing on PG.
6. **Booleans** are stored as `integer` vs `boolean` (same JS value). Byte-identical storage would
   need a custom type on PG too; not needed for correctness.
7. **DDL / migrations**: the 10-line `ddl()` here emits `CREATE TABLE` only (no FKs, indexes,
   ALTERs). Real migrations still need drizzle-kit run once per dialect from the same source.

## 3. CEL in workerd — WORKS WITH CAVEATS

Rule: `claims.org == "o1" && "admin" in claims.roles && !claims.guest`

| Case | @marcbachmann/cel-js 8.0.0 | @bufbuild/cel 0.6.2 |
|------|----------------------------|---------------------|
| org o1, roles [dev, admin], guest false | `true` (static cost 13) | `true` |
| wrong org | `false` | `false` |
| no admin role | `false` | `false` |
| guest | `false` | `false` |

Identical on workerd and `wrangler dev`.

- **No eval / new Function**: the runtime itself refuses code generation —
  `new Function(...)` and indirect `eval` both throw
  `EvalError: Code generation from strings disallowed for this context` — and every CEL case above
  still evaluated. A scan of the bundle found no `eval(`/`Function(` call sites other than the
  spike's own probe (`results/bundle.txt`).
- **Cost bound.** cel-js has only **parse-time structural limits** (`maxAstNodes`, `maxDepth`,
  `maxListElements`, …) and **no runtime cost tracker** like cel-go's; @bufbuild/cel has none
  either. The bound used here (`src/cel.js`): claims lists longer than 64 are rejected at the trust
  boundary, then a static worst-case cost is computed over the parsed AST (1 per node; a
  comprehension costs 64 × its body) and the rule is refused above 10,000.

| Pathological input | Result |
|--------------------|--------|
| 4-deep nested `all()` over 64 roles | **rejected before evaluation**: `static cost 219967939 > budget 10000`, request CPU 2.4–3.0 ms |
| one-level `exists()` over 64 roles | allowed (cost 451), `true` |
| 200 nested parentheses | `ParseError: Exceeded maxDepth (32)` |
| 400-term `&&` chain | `ParseError: Exceeded maxAstNodes (500)` |
| claims list of 1000 | `claims list too long` |
| **without the guard**: the 4-deep rule over 40 roles (2.56 M iterations) | ran to completion: 3,628 ms wall on workerd, 3,320 ms on wrangler dev; over 20 roles 176–262 ms CPU |

So the guard is required: the Workers CPU limit (30 s default on Paid) is not a useful bound for
a policy engine. Caveats:

- cel-js's `string.matches()` uses JavaScript `RegExp` (backtracking, ReDoS-prone, not RE2
  semantics; `lib/functions.js:358`). Not run here. Either do not expose `matches` or use
  @bufbuild/cel, which ships an RE2 port.
- The static cost model is ours, not a spec'd CEL cost model. It is conservative (it rejects any
  nested comprehension over full-size lists).
- **Fallback**: @bufbuild/cel gives the same answers in workerd but costs ~610 KB of bundle
  (cel + protobuf + re2) and ~26 ms of startup (protobuf), and also has no cost budget; the same
  static check would have to be written against its AST.

## Not done / limits of this evidence

- No Cloudflare deploy (per brief): real Cloudflare startup time, Hyperdrive, and Free-plan CPU
  enforcement were not observed; they are inferred from local measurements and the published limits.
- Not exercised: the OAuth authorize/token flows, JWT/JWKS issuance, D1 (only DO SQLite and
  Postgres were in scope), postgres.js 4.x, Better Auth's `auth migrate` CLI (the DDL came from
  the spike's own generator).
- CPU numbers are whole-process schedstat on a shared 4-core host, not Cloudflare's CPU accounting.
