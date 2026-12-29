import { parseArgs } from "node:util";
import { memoryAdapter } from "better-auth/adapters/memory";
import { Effect } from "effect";
import type { Pool } from "pg";
import { Refused } from "./area";
import { areas } from "./areas";
import { audit } from "./audit";
import { type Sql, transaction } from "./db";
import { assertSealed, seal, sealOf } from "./instance";
import { assertNoOverrides } from "./issuer";
import { assertSigns } from "./keys";
import { ownerIssuer } from "./migrate";
import { assertNotNewer, execute, lockMigrations } from "./migrations";
import {
	asOwner,
	assertOwnerLogin,
	command,
	operator,
	setting,
} from "./owner-command";

/** A signing key, made by the same library with the same settings as a migration's,
 * and not stored: the library can't write in a transaction of ours. */
async function newKey(origin: string, secret: string) {
	const made: Record<string, Record<string, unknown>[]> = { jwks: [] };
	const { handler } = ownerIssuer({
		origin,
		secret,
		database: memoryAdapter(made),
	});
	await handler(new Request(`${origin}/api/auth/jwks`));
	const [key] = made.jwks;
	if (!key) throw new Error("No signing key was made");
	return key;
}

/** Nobody may be served from a database while it is opened again: whoever holds a
 * connection keeps the old keys for a while. The role as the migration takes it, and
 * whoever else may write a session, in case that is another name than the service's.
 * Asked of this database alone, so a restore can be rehearsed beside the real one. */
const assertStopped = Effect.fnUntraced(function* (sql: Sql, role: string) {
	const [running] = yield* sql`
		SELECT 1 FROM pg_stat_activity a JOIN pg_roles r ON r.oid = a.usesysid
		WHERE a.datname = current_database() AND r.rolname <> current_user AND (r.rolname = ${role}
			OR NOT r.rolsuper AND has_table_privilege(r.oid, 'public.session', 'INSERT'))
		LIMIT 1`;
	if (running) throw new Refused(409, "service_running");
});

/** Every table in `public`, but an extension's, by what its area says a restore does to
 * it. One that no area names is refused: nobody has decided. One that is named and not
 * there comes with a step that the backup is from before. */
const classified = Effect.fnUntraced(function* (sql: Sql) {
	const rules = new Map(areas.flatMap((area) => Object.entries(area.restore)));
	const tables = (yield* sql<{ name: string }>`
		SELECT quote_ident(t.table_name) AS name FROM information_schema.tables t
		WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND NOT EXISTS (
			SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.deptype = 'e'
				AND d.objid = to_regclass('public.' || quote_ident(t.table_name)))
		ORDER BY t.table_name COLLATE "C"`).map(({ name }) => name);
	const unknown = tables.filter((name) => !rules.has(name));
	if (unknown.length)
		throw new Error(`unclassified_tables: ${unknown.join(", ")}`);
	return tables.flatMap((name) => {
		const rule = rules.get(name);
		return rule ? [{ name, rule }] : [];
	});
});

type Owner = { origin: string; sql: Sql; runtimeRole: string; by: string };

/** The row and its seal. A backup from before there was one has no such columns. */
const sealHere = Effect.fnUntraced(function* (sql: Sql) {
	const rows = yield* assertNotNewer(sql);
	if (!rows.some(({ id }) => id === "instance-seal"))
		throw new Error(
			"This database has no seal: run the owner migration. If it is a restored backup, see README, Backup and restore, for one from before the step instance-seal",
		);
	return yield* sealOf(sql);
});

/** What both commands ask first, in their transaction and under the migration's lock.
 * A seal that fits is refused: then nothing was restored. */
const notWhereItWas = Effect.fnUntraced(function* (
	sql: Sql,
	origin: string,
	role: string,
) {
	yield* lockMigrations(sql);
	const row = yield* sealHere(sql);
	if (!row.differs.length || row.origin !== origin) {
		// Another address, and no seal at all.
		yield* assertSealed(sql, origin);
		throw new Refused(409, "not_restored");
	}
	// What it may read is sealed, so it has to be the one that will start.
	const [found] = yield* sql`
		SELECT 1 FROM pg_roles WHERE rolname = ${role} AND rolname <> current_user`;
	if (!found)
		throw new Error("STELLARC_AUTH_RUNTIME_ROLE: no such role, or the owner");
	return row;
});

/** Owner-only, with the service stopped. Opens a restored backup again: what must not
 * come back is ended as each area says, everybody's sessions with it; the signing key is
 * a new one, so that one that was replaced since stays dead; and the database gets a new
 * seal. One transaction: before it is committed nothing starts. */
export async function restored({
	origin,
	secret,
	sql,
	database,
	runtimeRole,
	by,
}: Owner & { secret: string; database: Pool }) {
	const who = operator(by);
	assertNoOverrides();
	await assertOwnerLogin(sql);
	const key = await newKey(origin, secret);
	return transaction(
		sql,
		Effect.gen(function* () {
			const { id, restores, differs } = yield* notWhereItWas(
				sql,
				origin,
				runtimeRole,
			);
			yield* assertStopped(sql, runtimeRole);
			const tables = yield* classified(sql);
			// With another secret the new key would be one that the service can't use, and
			// nothing would say so until the start. The old one proves it.
			const [old] = yield* sql`SELECT 1 FROM jwks LIMIT 1`;
			if (old)
				yield* Effect.promise(() =>
					assertSigns(ownerIssuer({ origin, secret, database }), origin),
				);
			// Not a row of an owner command: a migration or a command run on the
			// restored database before this one would say that nothing was lost.
			const [last] = yield* sql<{ id: string; at: Date }>`
				SELECT id::text, at FROM auth_audit
				WHERE actor <> 'system:owner-command' AND kind NOT LIKE '%.deny' ORDER BY auth_audit.id DESC LIMIT 1`;
			// A new installation, or right after an import: no row to name.

			const count = Effect.fnUntraced(function* (names: string[]) {
				const found: Record<string, number> = {};
				for (const name of names) {
					const [{ n }] = yield* sql.unsafe<{ n: number }>(
						`SELECT count(*)::int AS n FROM ${name}`,
					);
					found[name.replaceAll('"', "")] = n;
				}
				return found;
			});
			const cleared = tables
				.filter(({ rule }) => rule === "clear")
				.map(({ name }) => name);
			for (const { rule } of tables)
				if (typeof rule === "object") yield* execute(sql, rule.sql);
			const ended = yield* count(cleared);
			// All in one go, whatever hangs on what. PostgreSQL refuses it when a table
			// that is kept hangs on one of these.
			yield* sql.unsafe(`TRUNCATE ${cleared.join(", ")}`);
			yield* sql`
				INSERT INTO jwks(id, "publicKey", "privateKey", "createdAt", "expiresAt", alg, crv)
				SELECT id, "publicKey", "privateKey", "createdAt", "expiresAt", alg, crv
				FROM jsonb_populate_record(NULL::jwks, ${sql.json(key)}::jsonb)`;
			const kept = yield* count(
				tables.filter(({ rule }) => rule !== "clear").map(({ name }) => name),
			);
			yield* seal(sql, runtimeRole, true);
			yield* audit(
				sql,
				"system:owner-command",
				"instance.restored",
				"platform",
				{
					by: who,
					instance: id,
					restores: restores + 1,
					last_id: last ? Number(last.id) : null,
					last_at: last ? last.at.toISOString() : null,
					differs,
					ended,
				},
			);
			return {
				lost_after: last?.at ?? null,
				last_id: last ? Number(last.id) : null,
				ended,
				kept,
			};
		}),
	);
}

/** Owner-only. Seals a database again that was moved with nothing lost, and changes
 * nothing else: everybody stays signed in. Whether nothing was lost is the operator's
 * word, so they have to say it. */
export async function accept({
	origin,
	sql,
	runtimeRole,
	by,
	nothingLost,
}: Owner & { nothingLost: boolean }) {
	const who = operator(by);
	if (!nothingLost) throw new Refused(400, "confirmation_required");
	await assertOwnerLogin(sql);
	return transaction(
		sql,
		Effect.gen(function* () {
			const { id, differs } = yield* notWhereItWas(sql, origin, runtimeRole);
			yield* seal(sql, runtimeRole);
			yield* audit(
				sql,
				"system:owner-command",
				"instance.accepted",
				"platform",
				{ by: who, instance: id, differs },
			);
			return { differs };
		}),
	);
}

/** Where the database was sealed and where it is. Changes nothing. */
export async function status(sql: Sql) {
	await assertOwnerLogin(sql);
	return transaction(sql, sealHere(sql));
}

const list = (counts: Record<string, number>) =>
	Object.entries(counts).map(([name, n]) => `  ${name}: ${n}`);

/** `bun src/instance-command.ts status | restored --by <name> | accept --nothing-lost --by <name>` */
if (import.meta.main)
	await command(async () => {
		const usage =
			"Usage: bun src/instance-command.ts status | restored --by <your name> | accept --nothing-lost --by <your name>";
		const { values, positionals } = (() => {
			try {
				return parseArgs({
					options: {
						by: { type: "string" },
						"nothing-lost": { type: "boolean" },
					},
					allowPositionals: true,
				});
			} catch {
				throw new Error(usage);
			}
		})();
		const [what, ...more] = positionals;
		if (more.length || !["status", "restored", "accept"].includes(what))
			throw new Error(usage);
		return asOwner(async ({ sql, database }) => {
			if (what === "status") {
				const { id, origin, restores, sealed, here, differs } =
					await status(sql);
				if (differs.length) process.exitCode = 1;
				return [
					`Instance ${id} at ${origin}, restored ${restores} times`,
					...Object.entries(sealed).map(
						([part, was]) =>
							`  ${part}: ${was === null ? "not compared: it cannot be read from here, or this is a standby" : was}${was !== null && was !== here[part as keyof typeof here] ? `, but here it is ${here[part as keyof typeof here] ?? "not to be read"}` : ""}`,
					),
					differs.length
						? "This is not where the database was sealed: Stellarc Auth does not start"
						: "This is where the database was sealed",
				].join("\n");
			}
			const owner = {
				sql,
				origin: setting("STELLARC_AUTH_ORIGIN"),
				runtimeRole: setting("STELLARC_AUTH_RUNTIME_ROLE"),
				by: values.by ?? "",
			};
			if (what === "accept") {
				const nothingLost = values["nothing-lost"] === true;
				const { differs } = await accept({ ...owner, nothingLost });
				return `Sealed here, with nothing else changed (it differed in: ${differs.join(", ")})`;
			}
			const { lost_after, last_id, ended, kept } = await restored({
				...owner,
				database,
				secret: setting("STELLARC_AUTH_SECRET"),
			});
			return [
				`The newest row in the trail, not counting owner commands and refusals: ${lost_after ? `${lost_after.toISOString()} (audit row ${last_id})` : "no row of the service; the backup is of a new installation, or of an import"}.`,
				"Everything done after the backup is lost. The backup's own moment is the truth (pg_restore -l shows it),",
				"and anything run on this database since the restore, a migration included, makes the loss start earlier.",
				"Ended, by table and rows:",
				...list(ended),
				"Came back as it was then. Check it by hand (README, Backup and restore):",
				...list(kept),
				"The signing key is a new one. Stellarc Auth can start.",
			].join("\n");
		});
	});
