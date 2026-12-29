import { Effect } from "effect";
import type { Pool } from "pg";
import { type Area, id } from "./area";
import { run, type Sql } from "./db";

/** Which installation this is: an id of its own, and the one address its
 * database belongs to. Apps tell it by the id from another one at the same
 * address, and a copy of the database does not work at a second address. */
export const area: Area = {
	// The same installation goes on after a restore.
	restore: { auth_instance: "keep" },
	grants: { auth_instance: "SELECT" },
	events: {
		"instance.create": {
			says: "This installation got an id of its own",
			to: "platform",
		},
		"instance.restored": {
			says: "A restored backup was opened again: everybody is signed out, and the signing key is a new one",
			to: "platform",
		},
		"instance.accepted": {
			says: "The database was moved with nothing lost, says who runs it",
			to: "platform",
		},
	},
	// Nothing may write over the id in a token.
	async assertReady(sql) {
		const [claims] = await run(sql`
			SELECT EXISTS (
				SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass('"oauthResource"')
					AND c.conname = 'auth_no_custom_claims' AND c.convalidated AND c.contype = 'c'
					AND pg_get_expr(c.conbin, c.conrelid) = '("customClaims" IS NULL)'
			) AS ready`);
		// No migration puts it back, so not the words that say to run one.
		if (!claims?.ready)
			throw new Error(
				'auth_no_custom_claims is missing on "oauthResource", or is not as migrations/instance.sql made it: put it back by hand',
			);
	},
};

/** Refuses what is not an exact origin: `https:`, or `http:` on a loopback name.
 * What it lets through can be stored and compared. */
export function checkOrigin(origin: string) {
	const url = URL.canParse(origin) ? new URL(origin) : undefined;
	// A name may end in a dot, but no certificate or proxy is made for one.
	if (url?.origin !== origin || url.hostname.endsWith("."))
		throw new Error(
			"STELLARC_AUTH_ORIGIN must be an exact origin, such as https://auth.example",
		);
	const loopback =
		url.protocol === "http:" &&
		["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !loopback)
		throw new Error("An HTTPS origin is required, or HTTP on a loopback name");
	return { loopback };
}

/** What says where a database is. A dump that is restored changes at least one of the
 * first three; a restore to a point in time, or a promoted replica, the last. */
const PARTS = ["table", "database", "cluster", "timeline"] as const;
type Part = (typeof PARTS)[number];
/** Empty where it could not be read. */
type Place = Record<Part, string | null>;

/** Where this database is now, as far as whoever asks may read it, and `role` too. A
 * hosted server may keep the last two to itself. */
const placeOf = Effect.fnUntraced(function* (sql: Sql, role?: string) {
	const [may] = yield* sql<{ cluster: boolean; timeline: boolean }>`
		SELECT bool_and(coalesce(has_function_privilege(oid, to_regprocedure('pg_control_system()'), 'EXECUTE'), false)) AS cluster,
			bool_and(coalesce(has_function_privilege(oid, to_regprocedure('pg_walfile_name(pg_lsn)'), 'EXECUTE')
				AND has_function_privilege(oid, to_regprocedure('pg_current_wal_lsn()'), 'EXECUTE')
				AND NOT pg_is_in_recovery(), false)) AS timeline
		FROM pg_roles WHERE rolname IN (current_user, ${role ?? null})`;
	const [place] = yield* sql<Place>`
		SELECT to_regclass('public.auth_instance')::oid::text AS "table",
			(SELECT oid::text FROM pg_database WHERE datname = current_database()) AS "database",
			${may.cluster ? sql`(SELECT system_identifier::text FROM pg_control_system())` : sql`NULL::text`} AS cluster,
			${may.timeline ? sql`left(pg_walfile_name(pg_current_wal_lsn()), 8)` : sql`NULL::text`} AS timeline`;
	return place;
});

type Row = { id: string; origin: string };
/** The one row, or an error: without it nothing may start or be answered. */
const only = <A extends { id: string }>([row]: readonly A[]) => {
	if (!row)
		throw new Error(
			"This database has no instance id: run the owner migration",
		);
	return row;
};
/** How often this database was opened again, as it was when this connection
 * first read it. Only `restored` changes it, and that asks for every issuer to
 * be stopped: a service that was missed (idle, its connections closed) must not
 * come back on the resealed database with the keys it keeps. Per connection, as
 * a process may hold more than one database's. */
const generations = new WeakMap<object, number>();

/** The same while running, where a row that is there and not found was restored,
 * and where one was opened again since this process started. */
const live = (
	rows: readonly { id: string; restores: number }[],
	of: object,
) => {
	if (!rows.length)
		throw new Error("This database has no instance id, or was restored");
	const [row] = rows;
	const started = generations.get(of);
	if (started === undefined) generations.set(of, row.restores);
	else if (row.restores !== started)
		throw new Error(
			"This database was opened again since this service started: restart it",
		);
	return only(rows).id;
};

/** The id as the database has it now, in the caller's transaction. Never the one
 * from the start where it stands beside people or permissions: a database that
 * was replaced meanwhile has others. None from a table that a dump made anew, so
 * after a restore under a running service this answers nobody. The rest of the seal is
 * compared at the start: it is not free, and a restore to a point in time ends every
 * connection. */
export const instanceId = (sql: Sql) =>
	Effect.map(
		sql<{ id: string; restores: number }>`
			SELECT id, restores FROM auth_instance WHERE sealed_table = tableoid`,
		(rows) => live(rows, sql),
	);

/** The same for a token, on Better Auth's connections, like the key that signs
 * it. Not on ours: strangers' refusals can hold all of those while they wait to
 * be recorded, and an app must get its token meanwhile. */
export const signingInstance = async (pool: Pool) =>
	live(
		(
			await pool.query<{ id: string; restores: number }>(
				"SELECT id, restores FROM auth_instance WHERE sealed_table = tableoid",
			)
		).rows,
		pool,
	);

/** The row, where the database was sealed, where it is, and which of the two differ. */
export const sealOf = Effect.fnUntraced(function* (sql: Sql) {
	const { id, origin, restores, ...sealed } = only(
		yield* sql<Row & Place & { restores: number }>`
			SELECT id, origin, restores, sealed_table::text AS "table", sealed_database::text AS "database",
				sealed_cluster AS cluster, sealed_timeline AS timeline
			FROM auth_instance`,
	);
	const here = yield* placeOf(sql);
	return {
		id,
		origin,
		restores,
		sealed: sealed as Place,
		here,
		/** What was sealed and can't be read any more counts too. What never could be
		 * is not compared. */
		differs: PARTS.filter(
			(part) => sealed[part] !== null && sealed[part] !== here[part],
		),
	};
});

/** Writes down where the database is. The owner's alone, and never by itself for a
 * database that has a seal: a migration is what people try first after a restore. */
export const seal = (sql: Sql, role?: string, restored = false) =>
	Effect.flatMap(
		placeOf(sql, role),
		({ table, database, cluster, timeline }) => sql`
			UPDATE auth_instance SET sealed_table = ${table}::oid, sealed_database = ${database}::oid,
				sealed_cluster = ${cluster}, sealed_timeline = ${timeline}, restores = restores + ${restored ? 1 : 0}`,
	);

/** Refuses a database that is not where it was sealed, or belongs to another origin
 * than the one that is named. */
export const assertSealed = Effect.fnUntraced(function* (
	sql: Sql,
	origin?: string,
) {
	const row = yield* sealOf(sql);
	// Where this connection started, said once.
	if (!generations.has(sql)) generations.set(sql, row.restores);
	if (origin !== undefined && row.origin !== origin)
		throw new Error(`This database belongs to ${row.origin}`);
	if (!row.sealed.table || !row.sealed.database)
		throw new Error("This database has no seal: run the owner migration");
	if (row.differs.length)
		throw new Error(
			`database_restored: this database is not where it was sealed (${row.differs.join(", ")}). No migration helps: see README, Backup and restore`,
		);
	return row;
});

/** The id, unless the database belongs to another origin or was restored. */
export const assertInstance = (sql: Sql, origin: string) =>
	Effect.map(assertSealed(sql, origin), ({ id }) => id);

/** The owner migration's half, in its transaction, after the steps and under
 * their lock. Returns the id if the database had none. Seals a database that has no
 * seal yet: a new one, or one from before the step `instance-seal`. */
export const createInstance = Effect.fnUntraced(function* (
	sql: Sql,
	origin: string,
	role?: string,
) {
	const [made] = yield* sql<{ id: string }>`
		INSERT INTO auth_instance(one, id, origin) VALUES (true, ${`inst_${id()}`}, ${origin})
		ON CONFLICT (one) DO NOTHING RETURNING id`;
	const { sealed } = yield* sealOf(sql);
	if (!sealed.table) yield* seal(sql, role);
	yield* assertInstance(sql, origin);
	return made?.id;
});
