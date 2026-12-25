/**
 * The `pg` pool, for what cannot go through `./effect-sql` (ADR 0022): Better
 * Auth, whose own PostgreSQL adapter takes a pool, and the migrator.
 */
import { config } from "dotenv-mono";
import { Client, Pool, types } from "pg";
import { resolveDatabaseConnectionString } from "./resolve-database-url";

config();

const TIMESTAMP = 1114;

/**
 * Kaneo's `timestamp` columns hold UTC. By itself `pg` writes a `Date` in the
 * time zone of the process and reads such a column in it too.
 */
class UtcClient extends Client {
  // biome-ignore lint/suspicious/noExplicitAny: handed on as they came
  query(...args: any[]): any {
    const [text, values, ...rest] = args;
    const query = super.query as (...args: unknown[]) => unknown;
    return query.call(
      this,
      text,
      Array.isArray(values)
        ? values.map((value) =>
            value instanceof Date ? value.toISOString() : value,
          )
        : values,
      ...rest,
    );
  }
}

const utcTypes = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === TIMESTAMP && format !== "binary"
      ? (value: string) => new Date(`${value}+0000`)
      : types.getTypeParser(oid, format)) as typeof types.getTypeParser,
};

let pool: Pool | undefined;

export function getDatabasePool(): Pool {
  // Self-healing (NEVR-603): a previous caller may have `end()`ed this
  // singleton pool (test suites end it in afterAll); the next caller —
  // possibly with a different DATABASE_URL, e.g. the next test file's
  // disposable instance — must get a fresh pool instead of the dead one
  // ("Cannot use a pool after calling end on the pool").
  if (!pool || pool.ended) {
    pool = new Pool({
      connectionString: resolveDatabaseConnectionString(),
      // Fail fast when Railway's internal network is slow rather than hanging
      // indefinitely and blocking every API request.
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      max: 10,
      // Keep TCP alive so idle pool clients aren't silently reaped by the OS,
      // a NAT table, or Postgres itself during quiet periods.
      keepAlive: true,
      Client: UtcClient,
      types: utcTypes,
    });

    // `pg` emits 'error' on the Pool when an IDLE client dies (server restart,
    // dropped TCP connection, network blip). Node treats an unhandled 'error'
    // event on an EventEmitter as fatal, so without this listener a single
    // dropped idle connection takes the whole API process down and every
    // request 500s until a manual restart.
    //
    // The pool already discards the broken client and creates a fresh one on
    // the next checkout, so logging is the correct response here.
    pool.on("error", (error) => {
      console.error("Postgres pool error on idle client:", error.message);
    });
    // Nor does the pool listen on a client that is in use: the query on it
    // fails, and that is enough.
    pool.on("connect", (client) => client.on("error", () => {}));
  }

  return pool;
}
