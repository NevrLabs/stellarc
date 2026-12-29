import { parseArgs } from "node:util";
import { Effect } from "effect";
import { Pool } from "pg";
import { Refused } from "./area";
import { openDatabase, run, type Sql, transaction } from "./db";
import { platformOwner } from "./imports";
import { assertNoOverrides } from "./issuer";
import { assertSigns, listKeys, newKey, replace, rotate } from "./keys";
import { ownerIssuer } from "./migrate";
import { assertMigrated } from "./migrations";
import { assertNoStrangers } from "./rights";
import { addSecret, dropSecrets, loadSecrets, outerSecret } from "./secrets";

const USAGE = `Usage: bun src/keys-command.ts <command>
  list
  rotate [--after <hours>] --by <email>
  replace --by <email> --yes
  secret add --by <email>
  secret drop --by <email>`;

/** What throwing away a leaked key does, and what it leaves. In the README too. */
const REACHES = [
	"People stay signed in, and so do apps with a session key: neither uses a signing key.",
	"This service refuses tokens of the old keys within 5 seconds, and so does an app that asks for a live decision, unless it still holds an answer: up to 60 seconds.",
	"An app that only checks signatures takes a forged token until it reads the keys again: up to 10 minutes with the library `jose`.",
	"The Gateway and the server get new tokens of their own. For up to 30 seconds they may refuse people's new tokens.",
	"Whoever has the key may have the database and STELLARC_AUTH_SECRET too. This does not help against that.",
];

/** A change with who made it, asked in its transaction: a platform owner's address,
 * kept as their id. A claim, as `by` always is: whoever is here can write anything. */
const asOperator = <A, E>(
	sql: Sql,
	by: string,
	work: (by: string) => Effect.Effect<A, E>,
) =>
	Effect.gen(function* () {
		const owner = yield* platformOwner(sql, by);
		if (!owner) throw new Refused(403, "platform_owner_required");
		return yield* work(`user:${owner}`);
	});

/** The owner's commands for the signing keys and the instance secret. Refuses with
 * nothing written, or does all of it. */
export async function keysCommand(
	args: string[],
	env: Record<string, string | undefined>,
): Promise<unknown> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			after: { type: "string" },
			by: { type: "string" },
			yes: { type: "boolean" },
		},
		allowPositionals: true,
	});
	const command = positionals.join(" ");
	const { after = "24", by, yes } = values;
	if (
		!["list", "rotate", "replace", "secret add", "secret drop"].includes(
			command,
		) ||
		(values.after !== undefined && command !== "rotate") ||
		(yes && command !== "replace") ||
		(command === "list" ? by !== undefined : !by)
	)
		throw new Error(USAGE);
	const hours = Number(after);
	if (!/^\d{1,3}$/.test(after) || hours < 1 || hours > 168)
		throw new Error("--after is a whole number of hours, from 1 to 168");
	if (command === "replace" && !yes)
		throw new Error(
			"replace ends every token there is, at once. Say --yes if a key has leaked; to change one before its time, use rotate",
		);
	assertNoOverrides();
	const name = "STELLARC_AUTH_OWNER_DATABASE_URL";
	const url = env[name];
	if (!url) throw new Error(`${name} required`);
	const outer = command === "list" ? "" : outerSecret(env);
	const next =
		command === "secret add"
			? outerSecret(env, "STELLARC_AUTH_SECRET_NEW")
			: "";

	const { sql, close } = await openDatabase(url, {
		maxConnections: 1,
		connectTimeout: "30 seconds",
		startupParameters: {
			// Whoever waits here holds up a running issuer meanwhile.
			lock_timeout: "2000",
			idle_in_transaction_session_timeout: "30000",
		},
	});
	const pool = new Pool({ connectionString: url, max: 1 });
	const change = <A, E>(work: (by: string) => Effect.Effect<A, E>) =>
		transaction(sql, asOperator(sql, String(by), work));
	try {
		// As at a start: first what somebody else left there, then every step. It
		// refuses everybody but the tables' owner, so the running service's login too.
		await transaction(sql, assertNoStrangers(sql, true));
		await assertMigrated(sql);
		if (command === "list") return { keys: await listKeys(sql) };
		// Refuses a secret that does not open the database, before anything else.
		const secrets = await loadSecrets(sql, outer);
		if (command === "secret add")
			return {
				...(await change((who) => addSecret(sql, outer, next, who))),
				next: "Restart every issuer with the new STELLARC_AUTH_SECRET, one by one. Then run `secret drop` with it",
			};
		if (command === "secret drop")
			return await change((who) => dropSecrets(sql, outer, who));
		const [row] = await run(sql`SELECT origin FROM auth_instance`);
		const origin = String(row?.origin);
		const issuer = ownerIssuer({ origin, secrets, database: pool });
		if (command === "replace") {
			// No proof of the present key: a damaged one is a reason to be here.
			const key = await newKey(issuer);
			const done = await change((who) => replace(sql, key, who));
			return { ...done, reaches: REACHES };
		}
		// Asked first: this connection may write keys, and the proof would make one.
		if (!(await listKeys(sql)).some(({ state }) => state === "signing"))
			throw new Refused(409, "no_signing_key");
		await assertSigns(issuer, origin);
		const key = await newKey(issuer);
		return await change((who) => rotate(sql, key, hours, who));
	} catch (error) {
		// PostgreSQL's own words can have a row in them.
		const code = (error as { code?: unknown } | null)?.code;
		throw typeof code === "string"
			? new Error(`Nothing was changed: database error ${code}`)
			: error;
	} finally {
		await close();
		await pool.end();
	}
}

if (import.meta.main) {
	const reply = await keysCommand(process.argv.slice(2), process.env).catch(
		(error: unknown) => {
			if (!(error instanceof Refused)) throw error;
			process.exitCode = 1;
			return { error: error.reason, ...error.detail };
		},
	);
	console.log(JSON.stringify(reply, null, 2));
}
