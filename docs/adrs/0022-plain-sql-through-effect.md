# ADR 0022: Plain SQL through Effect's client

Status: **accepted** on the operator's direction (2026-12-25): Drizzle leaves
Stellarc completely. Supersedes [ADR 0016][adr0016], also its rule that new
Stellarc-owned persistence uses Drizzle, and ends the exception it made for
[Stellarc Auth][adr0018].

## Decision

Our own queries are plain SQL through Effect's SQL client (`effect/sql` with
`@effect/sql-pg`). There is no query builder, no ORM and no repository layer of
our own on top.

- **Values are bound**, with `` sql`…${value}` ``. `sql.unsafe` and `sql.literal`
  are only for text that no request can influence, and the code says why.
- **One transaction, one connection:** `sql.withTransaction`. Nothing inside it
  may use another client or pool.
- **Rows are decoded where their shape decides something.** Rows that grant
  access are, in [`kernel.ts`][kernel]: a missing column is a fault, not a rule
  that silently does not apply.
- **Spans hold neither SQL text nor values.** Every serving client is built with
  [`SqlTracing`][tracing] ([ADR 0010][otel]).
- **A security rule in a query has a test that fails without it.**

What the client does not do for us, and Drizzle did:

| PostgreSQL | read as | to write one |
| --- | --- | --- |
| `timestamp` | `Date`, the stored fields taken as UTC | `PgTypes.timestamp(date)`; for a date from a request `date.toISOString()`, so that PostgreSQL still refuses a year it cannot read. A bare `Date` binds as `timestamptz` and is stored shifted by the session's time zone. |
| `timestamptz` | `Date` | a `Date` |
| `date` | `"2026-12-25"` | the same string |
| `numeric` | string | string |
| `bigint`, so also `count(*)` | `bigint`, which `JSON.stringify` refuses | `bigint` or an integer number |
| `json`, `jsonb` | parsed | `PgTypes.jsonb(value)`. A bare array binds as an SQL array. |
| `text[]` | array | array |

Column defaults that Drizzle computed in the application (`id`, and
`updated_at` on every update) are now written in the statement.

## What stays from ADR 0016

- **The ledger.** The foundation database keeps its [checksum-registered SQL
  ledger][ledger]: one ledger, and an applied migration is never altered. No tool
  pushes a schema to a deployed database. Kaneo's, the Gateway's and Stellarc
  Auth's migration mechanisms stay as they are.
- **No DDL by the serving role.** Today [`stellarc-api`][api] migrates with the
  client it serves with. Before live DDL ships, the owner role and the serving
  role are separate, and it is proven that the serving role can neither run DDL
  nor become the owner. App schema changes use their own, app-scoped identity;
  refusal across apps and orgs, durable audit, rollback and recovery are
  verified on a disposable PostgreSQL first.
- **Live DDL takes declarations, not SQL.** A Stellarc-managed app, meaning an
  out-of-process service in [ADR 0015's terms][apps] whose storage Stellarc
  manages, hands over validated, versioned declarations. It changes that app's
  own database under [charter D9][charter], not the foundation schema. How org
  data is laid out inside it, authority, serialization, drift detection and
  recovery are open, and there is no runtime DDL API yet.
- **Effect and Bun** on the server, Effect schemas at wire boundaries, and the
  frontend of ADR 0014.

One gate changes its wording only. A store that also appends to the event log
must show that the change and the event are one physical transaction. The
[append helper][append] takes a postgres.js transaction, so it cannot join an
Effect transaction: it moves to the same `SqlClient` before the first such store.

## How Drizzle left

Bit by bit, and never back: a [gate][gate] in CI fails for any source file that
imports it, and the packages are gone from `package.json`. Better Auth still
brings its Drizzle adapter as a dependency of its own; nothing loads it.

Two parts of the old Kaneo tree do not go through [`runSql`][runsql]. They share
one small `pg` pool:

- **Better Auth**, on its own PostgreSQL adapter. Tables and columns have the
  names that [`auth.ts`][auth] lists. The pool reads and writes `timestamp` as
  UTC, whatever the time zone of the process.
- **[Kaneo's migrator][migrate]**, on the folder and the ledger that Drizzle's
  had (`drizzle.__drizzle_migrations`), by the same rule: what runs is what is
  later than the last one that ran. Many of its files hold several statements
  between two breakpoints, and Effect's client sends one statement at a time.
  The migrator also takes a lock, so that two servers can start at once.

## Consequences

- SQL is read as it runs. The compiler no longer checks column names; the tests
  against a migrated PostgreSQL do.
- The old Kaneo tree holds two pools of at most 10 connections each, besides the
  10 of the native handlers.
- Better Auth does its work without transactions, as it did with Drizzle. In one,
  a refused insert that it recovers from would end the request.

[adr0016]: 0016-drizzle-and-managed-app-schema.md
[adr0018]: 0018-stellarc-identity-provider.md
[kernel]: ../../packages/kaneo/src/kernel.ts
[tracing]: ../../packages/db/src/index.ts
[otel]: 0010-opentelemetry-native.md#mandatory-instrumentation-per-module-enforced-by-review
[ledger]: ../../packages/db/src/migrate.ts
[api]: ../../apps/stellarc-api/src/main.ts
[apps]: 0015-apps-clients-and-arclet.md#6-what-an-app-is
[charter]: ../v2-charter.md#events--storage
[append]: ../../packages/agents/src/store.ts
[gate]: ../../tests/bun/drizzle-gate.test.ts
[runsql]: ../../packages/kaneo-legacy/src/database/effect-sql.ts
[auth]: ../../packages/kaneo-legacy/src/auth.ts
[migrate]: ../../packages/kaneo-legacy/src/database/migrate.ts
