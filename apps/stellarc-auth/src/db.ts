import { PgClient } from "@effect/sql-pg";
import { Effect, Exit, Redacted, Scope, Semaphore } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { SqlClient, SqlError } from "effect/sql";
import { full } from "./area";
import { instanceId } from "./instance";

/** The issuer's own connections; Better Auth has a pool of its own. What a
 * transaction does, `Effect`s of this client that are part of it, runs on the
 * transaction's connection. A `run` inside one would not: only the edge of a
 * store runs anything. A statement that is neither run nor yielded never
 * reaches the database. */
export type Sql = PgClient.PgClient;

/** What the issuer holds its connections to. The first three are PostgreSQL's to
 * keep; the third ends a transaction whose issuer went silent, with the locks
 * that others wait for. So a statement that is under way when the network goes has no limit but
 * TCP's own; `Effect.timeout` would not end a BEGIN or a COMMIT either. */
export const LIMITS = {
	startupParameters: {
		statement_timeout: "3000",
		lock_timeout: "2000",
		idle_in_transaction_session_timeout: "3000",
	},
	maxConnections: 4,
	connectTimeout: "3 seconds",
	idleTimeout: "10 seconds",
	connectionTTL: "30 minutes",
	keepAlive: "60 seconds",
} as const satisfies PgClient.PgPoolConfig;

/** Connections to one database, each opened when it is needed. `close` waits
 * for the statements and transactions that run, not for ones in the queue. */
export async function openDatabase(
	url: string,
	limits: Omit<PgClient.PgPoolConfig, "url">,
) {
	const scope = Scope.makeUnsafe();
	const close = () => run(Scope.close(scope, Exit.void));
	try {
		const sql: Sql = await run(
			PgClient.make({
				applicationName: "stellarc-auth",
				...limits,
				// Hyperdrive supports the named ones of two other clients only.
				prepare: false,
				url: Redacted.make(url),
			}).pipe(Scope.provide(scope), Effect.provide(Reactivity.layer)),
		);
		return { sql, close };
	} catch {
		await close();
		// It has not connected yet: the URL is wrong, and the error quotes it,
		// password too.
		throw new Error("The database URL cannot be used");
	}
}

/** Rejects with what was thrown, or with PostgreSQL's own error: its `code` is
 * the SQLSTATE. No spans, which would hold the text of every statement. */
export const run = <A, E>(work: Effect.Effect<A, E>): Promise<A> =>
	Effect.runPromise(Effect.withTracerEnabled(work, false)).catch((error) => {
		throw SqlError.isSqlError(error) ? (error.reason.cause ?? error) : error;
	});

/** Reads that all see the database as it was at the first of them. */
export const SNAPSHOT = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

const whole = <A, E>(sql: Sql, work: Effect.Effect<A, E>, begin?: string) =>
	sql
		.withTransaction(work)
		.pipe(Effect.provideService(SqlClient.BeginTransaction, begin));

/** One transaction on one connection. What fails or is thrown in it takes all
 * of it back. */
export const transaction = <A, E>(
	sql: Sql,
	work: Effect.Effect<A, E>,
	begin?: string,
): Promise<A> => run(whole(sql, work, begin));

/** Half of the connections for management and one for names, so that one is left
 * that neither can hold: every App waits for the live decisions that need it. Per
 * process. */
const turns = Semaphore.makeUnsafe(2);
const nameTurn = Semaphore.makeUnsafe(1);
const TURN_WAIT = "2 seconds";

/** Has its turn before it has a connection, and gives it back however it ends.
 * Whoever gets none in time is told to come back, and nothing of theirs runs
 * later. */
const inTurn = <A, E>(
	from: Semaphore.Semaphore,
	work: Effect.Effect<A, E>,
): Promise<A> =>
	run(
		Effect.scoped(
			from.takeScoped(1).pipe(
				Effect.timeoutOrElse({
					duration: TURN_WAIT,
					orElse: () => Effect.fail(full()),
				}),
				Effect.andThen(work),
			),
		),
	);

/** A `transaction` that a person asked for, a read too: every one of a route with
 * `caller: "person"`. In its turn, two at once. */
export const managed = <A, E>(
	sql: Sql,
	work: Effect.Effect<A, E>,
	begin?: string,
): Promise<A> =>
	inTurn(
		turns,
		// The seal as the transaction's first statement, before any work: a
		// restored database is closed to every route that changes something,
		// whoever asks, a platform owner too, and a restore cannot slip in
		// between the read and the write.
		whole(
			sql,
			Effect.andThen(instanceId(sql), () => work),
			begin,
		),
	);

/** A `transaction` that reads names for an app. In its turn, one at a time. */
export const named: typeof transaction = (sql, work, begin) =>
	inTurn(nameTurn, whole(sql, work, begin));

/** Refuses to start without a unique index as a step made it. */
export async function assertIndex(sql: Sql, step: string, made: string) {
	const [, name, table] =
		/^CREATE UNIQUE INDEX (\w+) ON public\.(\w+) /.exec(made) ?? [];
	const [index] = await run(sql`
		SELECT 1 FROM pg_index i WHERE i.indexrelid = to_regclass(${name}) AND i.indisvalid
			AND pg_get_indexdef(i.indexrelid) = ${made}`);
	if (!index) throw notAsMade(step, table, name);
}

/** The same for a constraint. PostgreSQL keeps a foreign key with triggers, which
 * a superuser can switch off without changing what it says of the key. */
export async function assertConstraint(
	sql: Sql,
	step: string,
	table: string,
	name: string,
	made: string,
) {
	const [constraint] = await run(sql`
		SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass(${table}) AND c.conname = ${name}
			AND pg_get_constraintdef(c.oid) = ${made}
			AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgconstraint = c.oid AND t.tgenabled <> 'O')`);
	if (!constraint) throw notAsMade(step, table, name);
}

/** No migration makes it again, so not the words that say to run one. */
const notAsMade = (step: string, table: string, name: string) =>
	new Error(
		`${name} is missing on "${table.replaceAll('"', "")}", or is not as migrations/${step}.sql made it: make it again by hand`,
	);
