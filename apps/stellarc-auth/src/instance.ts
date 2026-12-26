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

type Row = { id: string; origin: string };
/** The one row, or an error: without it nothing may start or be answered. */
const only = ([row]: readonly Row[]) => {
	if (!row)
		throw new Error(
			"This database has no instance id: run the owner migration",
		);
	return row;
};
const instance = (sql: Sql) =>
	Effect.map(sql<Row>`SELECT id, origin FROM auth_instance`, only);

/** The id as the database has it now, in the caller's transaction. Never the one
 * from the start where it stands beside people or permissions: a database that
 * was replaced meanwhile has others. */
export const instanceId = (sql: Sql) =>
	Effect.map(instance(sql), ({ id }) => id);

/** The same for a token, on Better Auth's connections, like the key that signs
 * it. Not on ours: strangers' refusals can hold all of those while they wait to
 * be recorded, and an app must get its token meanwhile. */
export const signingInstance = async (pool: Pool) =>
	only((await pool.query<Row>("SELECT id, origin FROM auth_instance")).rows).id;

/** The id, unless the database belongs to another origin. */
export const assertInstance = Effect.fnUntraced(function* (
	sql: Sql,
	origin: string,
) {
	const row = yield* instance(sql);
	if (row.origin !== origin)
		throw new Error(`This database belongs to ${row.origin}`);
	return row.id;
});

/** The owner migration's half, in its transaction, after the steps and under
 * their lock. Returns the id if the database had none. */
export const createInstance = Effect.fnUntraced(function* (
	sql: Sql,
	origin: string,
) {
	const [made] = yield* sql<{ id: string }>`
		INSERT INTO auth_instance(one, id, origin) VALUES (true, ${`inst_${id()}`}, ${origin})
		ON CONFLICT (one) DO NOTHING RETURNING id`;
	yield* assertInstance(sql, origin);
	return made?.id;
});
