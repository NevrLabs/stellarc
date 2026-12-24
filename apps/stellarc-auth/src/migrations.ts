import { createHash } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import baseline from "../migrations/baseline.sql" with { type: "text" };
import { unready } from "./area";
import { areas } from "./areas";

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
];

const checksum = (step: Step) =>
	createHash("sha256").update(step.sql).digest("hex");

/** What the ledger holds, oldest first. Nothing on a database without one. */
async function applied(sql: Sql | TransactionSql) {
	const [ledger] =
		await sql`SELECT to_regclass('public.auth_migration') IS NOT NULL AS found`;
	return ledger?.found
		? sql`SELECT position, id, checksum, old_code_ok FROM auth_migration ORDER BY position`
		: [];
}

/** Refuses a ledger that does not begin as the list does. What it holds after
 * the end of the list is the caller's to judge. */
function compare(rows: Awaited<ReturnType<typeof applied>>) {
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

/** The owner's half, in the caller's transaction: runs the steps that are
 * missing, up to and including `last`. Returns the last step before and after. */
export async function applySteps(tx: TransactionSql, last?: string) {
	const end = last
		? steps.findIndex((step) => step.id === last) + 1
		: Number.POSITIVE_INFINITY;
	if (!end) throw new Error(`No such step: ${last}`);
	// Neither a table nor another migration is waited for longer than this:
	// requests queue behind a waiting migration.
	await tx`SET LOCAL lock_timeout = '2s'`;
	await tx`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:migrate'))`;
	// The steps name no schema; the ledger is looked for in `public`.
	const [at] = await tx`SELECT current_schema() AS name`;
	if (at?.name !== "public")
		throw new Error(`wrong_schema: ${at?.name}, not public`);
	const rows = await applied(tx);
	compare(rows);
	const newer = rows[steps.length];
	if (newer) throw new Error(`database_newer: ${newer.id}`);
	if (!rows.length) {
		const names = areas.flatMap((area) => Object.keys(area.restore));
		const found = await tx`
			SELECT name FROM unnest(${names}::text[]) AS name
			WHERE to_regclass('public.' || name) IS NOT NULL ORDER BY name`;
		if (found.length)
			throw new Error(
				`database_without_history: ${found.map((row) => row.name).join(", ")}`,
			);
	}
	const missing = steps.slice(rows.length, end);
	const transaction = async () =>
		(await tx`SELECT pg_current_xact_id()::text AS id`)[0]?.id;
	const ours = await transaction();
	for (const [i, step] of missing.entries()) {
		await tx.unsafe(step.sql);
		// Too late to undo it here, but the checks run every step before a merge.
		if ((await transaction()) !== ours)
			throw new Error(`migration_ends_the_transaction: ${step.id}`);
		await tx`
			INSERT INTO auth_migration(position, id, checksum, old_code_ok)
			VALUES (${rows.length + i + 1}, ${step.id}, ${checksum(step)}, ${step.old_code_ok})`;
	}
	return {
		from: rows.at(-1)?.id ?? null,
		to: missing.at(-1)?.id ?? null,
	};
}

/** The issuer's half, at every startup: the database has every step of this
 * build, unchanged. Later ones it does not know are fine if each of them says
 * so; their ids are returned. */
export async function assertMigrated(sql: Sql): Promise<string[]> {
	const rows = await applied(sql).catch((error) => {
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
	return later.map((row) => String(row.id));
}
