import { createHash } from "node:crypto";
import { Effect } from "effect";
import appsOff from "../migrations/apps-off.sql" with { type: "text" };
import auditPrivate from "../migrations/audit-private.sql" with {
	type: "text",
};
import auditRows from "../migrations/audit-rows.sql" with { type: "text" };
import signIns from "../migrations/audit-sign-ins.sql" with { type: "text" };
import baseline from "../migrations/baseline.sql" with { type: "text" };
import catalog from "../migrations/catalog.sql" with { type: "text" };
import expiryIndexes from "../migrations/expiry-indexes.sql" with {
	type: "text",
};
import importLinks from "../migrations/import-links.sql" with { type: "text" };
import instance from "../migrations/instance.sql" with { type: "text" };
import instanceSeal from "../migrations/instance-seal.sql" with {
	type: "text",
};
import instanceSecret from "../migrations/instance-secret.sql" with {
	type: "text",
};
import onePassword from "../migrations/invitations-one-password.sql" with {
	type: "text",
};
import members from "../migrations/members.sql" with { type: "text" };
import passwords from "../migrations/passwords.sql" with { type: "text" };
import roles from "../migrations/roles.sql" with { type: "text" };
import users from "../migrations/users.sql" with { type: "text" };
import { unready } from "./area";
import { areas } from "./areas";
import { run, type Sql } from "./db";
import { assertNoStrangers } from "./rights";

/** One change to the tables, in `migrations/<id>.sql`. It runs once per
 * database, in a transaction with every other step that is missing. */
export type Step = {
	id: string;
	/** Whether every build since the last step that says `false` still works on
	 * a database that has this one: any of them will start on it. If not, going
	 * back means restoring a backup. */
	old_code_ok: boolean;
	sql: string;
};

/** Every step, in the order they run. A new one goes at the end; a merged one
 * never changes, moves or goes away. Imported as text, not read from disk, so
 * a bundle carries them. */
export const steps: readonly Step[] = [
	{ id: "baseline", old_code_ok: false, sql: baseline },
	// An older build writes actors that the new CHECK refuses, and does not know
	// the new table and rights.
	{ id: "audit-rows", old_code_ok: false, sql: auditRows },
	// An older build signs tokens without the id, and starts at any address.
	{ id: "instance", old_code_ok: false, sql: instance },
	// An older build gives agents names that are no role.
	{ id: "roles", old_code_ok: false, sql: roles },
	// An older build only reads members, each of whom now has one row at most. For
	// going back, not for both at once: it does not take the platform org's lock.
	{ id: "members", old_code_ok: true, sql: members },
	// An older build only reads passwords.
	{ id: "invitations-one-password", old_code_ok: true, sql: onePassword },
	// An older build deletes an app's permissions and writes them again.
	{ id: "catalog", old_code_ok: false, sql: catalog },
	// An older build signs people in as before, and the database writes it down.
	{ id: "audit-sign-ins", old_code_ok: true, sql: signIns },
	// An older build writes no such field but the code of a refusal, which stays.
	{ id: "audit-private", old_code_ok: true, sql: auditPrivate },
	// An older build has no right on the new table and never asks for it.
	{ id: "import-links", old_code_ok: true, sql: importLinks },
	// An older build never asks where the database is, so it starts on a restored one.
	{ id: "instance-seal", old_code_ok: true, sql: instanceSeal },
	// An older build goes on with the secret it had, which is the first version of the
	// inner one now, also after the outer one was changed. `old_code_ok` holds until this
	// build makes a key (`rotate`, `replace`, a restore): it can't read that one, and
	// does not start.
	{ id: "instance-secret", old_code_ok: true, sql: instanceSecret },
	// An older build can't check a hash in the new format, which whoever signs in gets.
	{ id: "passwords", old_code_ok: false, sql: passwords },
	// An older build answers an app that is off: it looks at the client's row for new
	// tokens only, and not for one that the app already has.
	{ id: "apps-off", old_code_ok: false, sql: appsOff },
	// An older build deletes nothing by them, and compares the rights with this one's.
	{ id: "expiry-indexes", old_code_ok: true, sql: expiryIndexes },
	// To an older build a deactivated or deleted person is a banned one, whom it lets do
	// nothing.
	{ id: "users", old_code_ok: true, sql: users },
];

const checksum = (step: Step) =>
	createHash("sha256").update(step.sql).digest("hex");

type Applied = Pick<Step, "id" | "old_code_ok"> & {
	position: number;
	checksum: string;
};
/** What the ledger holds, oldest first. Nothing on a database without one. */
const applied = Effect.fnUntraced(function* (sql: Sql) {
	const [ledger] =
		yield* sql`SELECT to_regclass('public.auth_migration') IS NOT NULL AS found`;
	return ledger?.found
		? yield* sql<Applied>`SELECT position, id, checksum, old_code_ok FROM auth_migration ORDER BY position`
		: [];
});

/** Refuses a ledger that does not begin as the list does. What it holds after
 * the end of the list is the caller's to judge. */
function compare(rows: readonly Applied[]) {
	rows.forEach((row, i) => {
		const step = steps[i];
		if (row.position !== i + 1 || (step && step.id !== row.id))
			throw new Error(
				`migration_out_of_order: the database has ${row.id} as step ${row.position}, this build has ${step?.id ?? "nothing"} as step ${i + 1}`,
			);
		if (
			step &&
			(checksum(step) !== row.checksum || step.old_code_ok !== row.old_code_ok)
		)
			throw new Error(`migration_changed: ${step.id}`);
	});
}

/** Held by whoever migrates this database, or opens a restored one again. Neither it
 * nor a table is waited for longer than this: requests queue behind a waiting
 * migration. */
export const lockMigrations = Effect.fnUntraced(function* (sql: Sql) {
	yield* sql`SET LOCAL lock_timeout = '2s'`;
	yield* sql`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:migrate'))`;
});

/** Refuses a database with a step that this build does not have. One it lacks is fine:
 * a backup may be older than the build. */
export const assertNotNewer = Effect.fnUntraced(function* (sql: Sql) {
	const rows = yield* applied(sql);
	compare(rows);
	const newer = rows[steps.length];
	if (newer) throw new Error(`database_newer: ${newer.id}`);
	return rows;
});

/** SQL from a file or an area, any number of statements, in the caller's transaction.
 * Inside EXECUTE, PostgreSQL refuses COMMIT and its like, in any spelling. Sent as it
 * is, it could commit half of what the caller does. */
export const execute = Effect.fnUntraced(function* (sql: Sql, text: string) {
	yield* sql`SELECT set_config('stellarc.step', ${text}, true)`;
	yield* sql.unsafe(
		"DO $$ BEGIN EXECUTE current_setting('stellarc.step'); END $$",
	);
});

/** The owner's half, in the caller's transaction: runs the steps that are
 * missing, up to and including `last`. Returns the last step before and after. */
export const applySteps = Effect.fnUntraced(function* (
	sql: Sql,
	last?: string,
) {
	const end = last
		? steps.findIndex((step) => step.id === last) + 1
		: Number.POSITIVE_INFINITY;
	if (!end) throw new Error(`No such step: ${last}`);
	yield* assertNoStrangers(sql, true);
	yield* lockMigrations(sql);
	const rows = yield* assertNotNewer(sql);
	if (!rows.length) {
		const names = areas.flatMap((area) => Object.keys(area.restore));
		const found = yield* sql<{ name: string }>`
			SELECT name FROM unnest(${names}::text[]) AS name
			WHERE to_regclass('public.' || name) IS NOT NULL ORDER BY name`;
		if (found.length)
			throw new Error(
				`database_without_history: ${found.map((row) => row.name).join(", ")}`,
			);
	}
	const missing = steps.slice(rows.length, end);
	for (const [i, step] of missing.entries()) {
		yield* execute(sql, step.sql);
		yield* sql`
			INSERT INTO auth_migration(position, id, checksum, old_code_ok)
			VALUES (${rows.length + i + 1}, ${step.id}, ${checksum(step)}, ${step.old_code_ok})`;
	}
	return {
		from: rows.at(-1)?.id ?? null,
		to: missing.at(-1)?.id ?? null,
	};
});

/** The issuer's half, at every startup: the database has every step of this
 * build, unchanged. Later ones it does not know are fine if each of them says
 * so; their ids are returned. */
export async function assertMigrated(sql: Sql): Promise<string[]> {
	const rows = await run(applied(sql)).catch((error) => {
		// No right to read it: the migration was run without this role's name.
		throw error?.code === "42501" ? unready("migration") : error;
	});
	compare(rows);
	const missing = steps[rows.length];
	if (missing)
		throw new Error(
			`Migration step missing: ${missing.id}. Run the owner migration`,
		);
	const later = rows.slice(steps.length);
	const breaking = later.find((row) => !row.old_code_ok);
	if (breaking) throw new Error(`database_newer: ${breaking.id}`);
	return later.map((row) => row.id);
}
