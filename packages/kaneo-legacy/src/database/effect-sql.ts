/**
 * Effect's SQL client for this tree (ADR 0022).
 *
 * `runSql` runs an Effect from a promise-based handler, on the database that
 * `./index` uses:
 *
 *   const rows = await runSql(
 *     Effect.gen(function* () {
 *       const sql = yield* SqlClient;
 *       return yield* sql`SELECT id FROM task WHERE id = ${id}`;
 *     }),
 *   );
 *
 * A transaction is `sql.withTransaction(effect)` inside the one Effect given to
 * `runSql`; a failure rolls it back and rejects with that same error, so a
 * handler may fail with an `HTTPException`. Never call `runSql` or `db` inside
 * it: both would use another connection.
 *
 * Bind a `Date` for a `timestamp` column with `PgTypes.timestamp`, and one from a
 * request with `date.toISOString()`: PostgreSQL then refuses a year outside its
 * text format, where the binary form would store it. A bare `Date`
 * binds as `timestamptz`, and is stored shifted by the session's time zone.
 */
import { PgClient } from "@effect/sql-pg";
import { type Effect, Layer, ManagedRuntime, Redacted } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { SqlTracing } from "../../../db/src/index";
import { resolveDatabaseConnectionString } from "./resolve-database-url";

// The limits of the `pg` pool in ./index, which this one replaces query by query.
const connect = (url: string) =>
  ManagedRuntime.make(
    PgClient.layer({
      url: Redacted.make(url),
      connectTimeout: 5_000,
      acquireTimeout: 5_000,
      idleTimeout: 30_000,
      maxConnections: 10,
      applicationName: "stellarc-kaneo-legacy",
    }).pipe(Layer.provideMerge(SqlTracing)),
  );

let current: { url: string; runtime: ReturnType<typeof connect> } | undefined;

export function runSql<A, E>(
  effect: Effect.Effect<A, E, SqlClient>,
): Promise<A> {
  // Like the pool in ./index, follow a DATABASE_URL that changed: every test
  // file brings its own database.
  const url = resolveDatabaseConnectionString();
  if (current?.url !== url) {
    void closeSql();
    current = { url, runtime: connect(url) };
  }
  return current.runtime.runPromise(effect).catch((error) => {
    // Beside its message, PostgreSQL quotes the row or the JSON it refused: a
    // token of somebody's, once the error is logged.
    const cause = error?.reason?.cause;
    if (cause) {
      delete cause.detail;
      delete cause.where;
    }
    throw error;
  });
}

/** Closes the connections; the next `runSql` opens new ones. */
export async function closeSql(): Promise<void> {
  const closing = current;
  current = undefined;
  await closing?.runtime.dispose();
}
