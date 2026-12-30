import { Effect } from "effect";
import { Pool } from "pg";
import { displayName, Refused } from "./area";
import { openDatabase, type Sql, transaction } from "./db";
import { assertNoStrangers } from "./rights";

// What `recover-owner.ts` and `instance-command.ts` share. Nothing here is on the
// network: whoever has the owner's database login can do all of it with SQL as well.

/** A setting that must be there. */
/** A setting that must be there, as a command has it: a process's own, or the one a check hands in. */
export function setting(name: string, env: NodeJS.ProcessEnv = process.env) {
	const value = env[name];
	if (!value) throw new Error(`${name} required`);
	return value;
}

/** Who runs a command, as they say. It stays in the audit row for ever, so it is a
 * name and no address. */
export function operator(by: unknown): string {
	if (!by) throw new Error("--by <your name> required");
	try {
		const name = displayName(by);
		if (!name.includes("@")) return name;
	} catch {}
	throw new Error("--by: a name of at most 64 characters, not an address");
}

/** Refuses every login but the tables' owner's, and what a stranger left there. Asks
 * only PostgreSQL's own lists. */
export async function assertOwnerLogin(sql: Sql) {
	await transaction(
		sql,
		Effect.gen(function* () {
			yield* sql`SET LOCAL search_path = pg_catalog`;
			const [row] = yield* sql<{ mine: boolean }>`
				SELECT pg_get_userbyid(relowner) = current_user AS mine FROM pg_class
				WHERE oid = to_regclass('public.auth_migration')`;
			if (!row)
				throw new Error(
					"This database has no tables of Stellarc Auth's: run the owner migration",
				);
			if (!row.mine) throw new Refused(403, "owner_login_required");
		}),
	);
	await transaction(sql, assertNoStrangers(sql, true));
}

/** Runs `work` on the owner's connections and closes them. */
export async function asOwner<T>(
	work: (to: { sql: Sql; database: Pool }) => Promise<T>,
	env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
	const url = setting("STELLARC_AUTH_OWNER_DATABASE_URL", env);
	const { sql, close } = await openDatabase(url, {
		maxConnections: 1,
		connectTimeout: "30 seconds",
		startupParameters: {
			// Whoever waits here holds up a running issuer meanwhile.
			lock_timeout: "2000",
			idle_in_transaction_session_timeout: "30000",
		},
	});
	// The same deadlines as ours: a stalled connection must not hold a command for
	// ever, one that goes silent after it was made included.
	const database = new Pool({
		connectionString: url,
		max: 1,
		connectionTimeoutMillis: 30_000,
		statement_timeout: 30_000,
		idle_in_transaction_session_timeout: 30_000,
		query_timeout: 30_000,
	});
	database.on("error", () => {});
	try {
		return await work({ sql, database });
	} finally {
		await close();
		await database.end();
	}
}

/** A command's one line of what went wrong. PostgreSQL's own words can have an address
 * or a hash in them, so of those only the code. */
export async function command(work: () => Promise<string>) {
	try {
		console.log(await work());
	} catch (error) {
		const { code } = (error ?? {}) as { code?: unknown };
		console.error(
			typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
				? `Database error ${code}`
				: error instanceof Error
					? error.message
					: "It failed",
		);
		process.exitCode = 1;
	}
}
