import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import type { Area } from "./area";
import { areas } from "./areas";
import {
	build,
	check,
	createRuntimeRole,
	failures,
	migrate,
	migrateTo,
	origin,
	owner,
	ownerDsn,
	ownerPool,
	roleName,
	rows,
	runtime,
	runtimeSql,
	scenario,
	secret,
	seed,
	sqlState,
} from "./check-harness";
import { openDatabase, transaction } from "./db";
import { libraryPlan } from "./migrate";
import { applySteps, assertMigrated, type Step, steps } from "./migrations";

/** Everything a migration may touch: tables, rights, functions, the ledger,
 * the settings and the audit trail. */
const state = async () =>
	JSON.stringify(
		await Promise.all([
			owner`
				SELECT c.relname, c.relkind, c.relacl::text, a.attname, a.attacl::text, a.attnotnull,
					format_type(a.atttypid, a.atttypmod) AS type, pg_get_expr(d.adbin, d.adrelid) AS value
				FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
				LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
				WHERE c.relnamespace = 'public'::regnamespace ORDER BY c.relname, a.attnum`,
			owner`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
			owner`SELECT tgname, tgenabled, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1`,
			owner`SELECT proname, prosrc, proacl::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1`,
			owner`SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public'`,
			owner`SELECT * FROM auth_migration ORDER BY position`,
			owner`SELECT * FROM auth_settings`,
			owner`SELECT * FROM auth_instance`,
			owner`SELECT * FROM auth_audit ORDER BY id`,
			owner`SELECT id FROM jwks ORDER BY id`,
		]),
	);
const planted = (id: string, sql: string, old_code_ok = true): Step => ({
	id,
	old_code_ok,
	sql,
});
/** Runs with another list of steps, as another build has, and an area for the
 * table they make. */
async function having(list: readonly Step[], run: () => Promise<void>) {
	const real = [...steps];
	const set = (to: readonly Step[]) =>
		(steps as Step[]).splice(0, steps.length, ...to);
	set(list);
	(areas as Area[]).push({ restore: { planted: "clear" } });
	try {
		await run();
	} finally {
		(areas as Area[]).pop();
		set(real);
	}
}
const refused = async (run: () => Promise<unknown>, reason: RegExp) => {
	const before = await state();
	await assert.rejects(run(), reason);
	assert.equal(await state(), before, `${reason}: nothing changed`);
};

await check(async () => {
	await createRuntimeRole();

	// The steps an older build must refuse the database for, each for its own reason (`migrations.ts`).
	assert.deepEqual(
		steps.filter((step) => !step.old_code_ok).map((step) => step.id),
		[
			"baseline",
			"audit-rows",
			"instance",
			"roles",
			"catalog",
			"passwords",
			"apps-off",
		],
	);

	await scenario("tables-without-a-ledger-are-refused", async () => {
		await owner`CREATE TABLE session(id text)`;
		await assert.rejects(migrate(), /database_without_history: session$/);
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'`,
			),
			1,
			"nothing is added to it",
		);
		await owner`DROP TABLE session`;
	});

	await scenario("only-public-is-migrated", async () => {
		await owner`CREATE SCHEMA elsewhere`;
		const lost = await openDatabase(ownerDsn, {
			maxConnections: 1,
			startupParameters: { search_path: "elsewhere, public" },
		});
		try {
			await assert.rejects(
				transaction(lost.sql, applySteps(lost.sql)),
				/wrong_schema: elsewhere/,
			);
		} finally {
			await lost.close();
		}
		// Empty, or this fails.
		await owner`DROP SCHEMA elsewhere`;
	});

	const ledger = () =>
		owner`SELECT position, id FROM auth_migration ORDER BY position`.then(
			(all) => all.map((row) => `${row.position} ${row.id}`),
		);
	const made = steps.map((step, i) => `${i + 1} ${step.id}`);
	const last = steps.at(-1)?.id;
	const audits = () =>
		owner`SELECT detail FROM auth_audit WHERE kind='platform.migrate' ORDER BY id`.then(
			(all) => all.map((row) => row.detail),
		);
	await scenario(
		"two-first-migrations-at-once-run-each-step-once",
		async () => {
			await Promise.all([migrate(), migrate()]);
			assert.deepEqual(await ledger(), made);
			assert.deepEqual(await audits(), [{ from: null, to: last }]);
		},
	);
	await scenario("a-second-migration-writes-nothing", async () => {
		const before = await state();
		await migrate();
		assert.equal(await state(), before);
	});
	// The issuer runs from here on: what it refuses below, it refuses alone.
	await seed();
	const starts = async () => (await build()).dispose();

	await scenario("every-table-says-what-a-restore-does-to-it", async () => {
		const bare = (name: string) => name.replaceAll('"', "");
		const named = areas.flatMap((area) => Object.keys(area.restore)).map(bare);
		const wrong = async () => {
			const real = (
				await owner`SELECT relname AS name FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r', 'p')`
			).map((row) => String(row.name));
			return [
				...real.filter((name) => !named.includes(name)),
				...named.filter(
					(name, i) => !real.includes(name) || named.indexOf(name) !== i,
				),
			];
		};
		assert.deepEqual(await wrong(), [], "each table in one area, once");
		await owner`CREATE TABLE unclassified(i integer)`;
		assert.deepEqual(await wrong(), ["unclassified"]);
		await owner`DROP TABLE unclassified`;
		// Clearing a table must not take rows that are kept with it.
		const cleared = areas
			.flatMap((area) => Object.entries(area.restore))
			.flatMap(([name, what]) => (what === "clear" ? [bare(name)] : []));
		assert.ok(cleared.includes("session"));
		const links = await owner`
			SELECT child.relname AS child, parent.relname AS parent FROM pg_constraint c
			JOIN pg_class child ON child.oid = c.conrelid JOIN pg_class parent ON parent.oid = c.confrelid
			WHERE c.contype = 'f'`;
		assert.deepEqual(
			links.filter(
				(link) =>
					cleared.includes(link.parent) && !cleared.includes(link.child),
			),
			[],
		);
	});

	const pair = '"oauthClientResource_clientId_resourceId_uidx"';
	await scenario("better-auth-wants-nothing-after-the-last-step", async () => {
		const plan = () => libraryPlan({ origin, database: ownerPool });
		const nothing = { sql: "", problems: [] };
		assert.deepEqual(await plan(), nothing);
		// What the plan prints is what a new step needs.
		// Not one that a CHECK of ours names: that would go with it.
		await owner`ALTER TABLE "user" DROP COLUMN "role"`;
		await owner.unsafe(`DROP INDEX ${pair}`);
		const { sql } = await plan();
		assert.match(sql, /add column "role"/);
		assert.match(sql, /create unique index "oauthClientResource_/);
		await owner.unsafe(sql);
		assert.deepEqual(await plan(), nothing);
		// A column of ours that the library's own inserts would fail on.
		await owner`ALTER TABLE verification ADD COLUMN ours text NOT NULL`;
		assert.equal((await plan()).problems.length, 1);
		await owner`ALTER TABLE verification DROP COLUMN ours`;
	});
	await scenario("the-steps-make-all-that-better-auth-would", async () => {
		// Its plan says nothing of an index, a type or a link that changed on a
		// column that is there. So it makes its own tables, beside ours.
		const facts = async (sql: Sql) =>
			(
				await sql`
					SELECT format('%s.%s %s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod)) AS fact
					FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
					WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
					UNION ALL
					SELECT format('%s.%s not null', c.relname, a.attname)
					FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND a.attnotnull
					WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
					UNION ALL
					SELECT format('%s %s', conrelid::regclass, pg_get_constraintdef(oid)) FROM pg_constraint
					WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
					UNION ALL
					SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'`
			).map((row) => String(row.fact));
		await owner`CREATE DATABASE library_only`;
		const url = new URL(ownerDsn);
		url.pathname = "/library_only";
		const theirs = postgres(url.toString(), { max: 1, onnotice: () => {} });
		const pool = new Pool({ connectionString: url.toString(), max: 1 });
		try {
			await theirs.unsafe((await libraryPlan({ origin, database: pool })).sql);
			const wanted = await facts(theirs);
			assert.ok(wanted.length > 200, `${wanted.length} facts`);
			const missing = async () => {
				const ours = new Set(await facts(owner));
				return wanted.filter((fact) => !ours.has(fact));
			};
			assert.deepEqual(await missing(), []);
			await owner`DROP INDEX "member_userId_idx"`;
			const [index] = await missing();
			assert.match(String(index), /"member_userId_idx"/);
			await owner.unsafe(String(index));
			assert.deepEqual(await missing(), []);
		} finally {
			await theirs.end();
			await pool.end();
		}
	});
	await scenario("the-plan-is-printed-and-not-run", async () => {
		await owner.unsafe(`DROP INDEX ${pair}`);
		const before = await state();
		const child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				`${import.meta.dir}/migrate.ts`,
				"--plan",
			],
			{
				env: {
					STELLARC_AUTH_OWNER_DATABASE_URL: ownerDsn,
					STELLARC_AUTH_ORIGIN: origin,
					STELLARC_AUTH_SECRET: secret,
				},
				stdout: "pipe",
				stderr: "inherit",
			},
		);
		const printed = await new Response(child.stdout).text();
		assert.equal(await child.exited, 0);
		assert.equal(
			printed,
			`create unique index ${pair} on "oauthClientResource" ("clientId", "resourceId");\n`,
		);
		assert.equal(await state(), before);
		await owner.unsafe(printed);
	});

	await scenario("the-steps-are-the-files", async () => {
		const folder = new URL("../migrations/", import.meta.url);
		assert.deepEqual(
			readdirSync(folder).sort(),
			steps.map((step) => `${step.id}.sql`).sort(),
		);
		for (const { id, sql } of steps) {
			assert.equal(sql, readFileSync(new URL(`${id}.sql`, folder), "utf8"), id);
			assert.ok(!sql.includes("\r"), `${id}: one checksum on every machine`);
		}
	});

	const real = [...steps];
	const a = planted("a", "CREATE TABLE planted(i integer) -- no line end");
	const b = planted("b", "INSERT INTO planted VALUES (1)");
	const undo = async () => {
		await owner`DROP TABLE IF EXISTS planted`;
		await owner`DELETE FROM auth_migration WHERE position > ${real.length}`;
	};

	await scenario("a-failed-upgrade-changes-nothing", async () => {
		await having([...real, a, planted("bad", "SELECT 1/0")], () =>
			refused(migrate, /division by zero/),
		);
		// A step that commits would leave half an upgrade.
		for (const end of ["COMMIT", "END", "ROLLBACK", "COMMIT; BEGIN"])
			await having(
				[...real, a, planted("ends", `CREATE TABLE half(i integer); ${end}`)],
				() => refused(migrate, /EXECUTE of transaction commands/),
			);
		// Nor when only the grants after the steps fail.
		const area: Area = {
			restore: {},
			grants: { planted: "SELECT", missing: "SELECT" },
		};
		(areas as Area[]).push(area);
		try {
			await having([...real, a], () => refused(migrate, /"missing"/));
		} finally {
			(areas as Area[]).pop();
		}
	});

	await scenario(
		"a-held-lock-ends-the-migration-after-two-seconds",
		async () => {
			const alter = planted("alter", "ALTER TABLE auth_app ADD extra integer");
			const late = async () => {
				const since = Date.now();
				await refused(migrate, /lock timeout/);
				const took = Date.now() - since;
				assert.ok(took > 1_900 && took < 4_000, `${took} ms`);
			};
			await having([...real, a, alter], () =>
				// As a request that reads the table does.
				runtime.begin(async (tx) => {
					await tx`SELECT 1 FROM auth_app`;
					await late();
				}),
			);
			await runtime.begin(async (tx) => {
				await tx`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:migrate'))`;
				await late();
			});
		},
	);

	await scenario("an-issuer-starts-only-on-its-own-steps", async () => {
		await having([...real, a, b], async () => {
			await assert.rejects(starts(), /Migration step missing: a\./);
			await Promise.all([migrate(), migrate()]);
			assert.deepEqual(await ledger(), [
				...made,
				`${made.length + 1} a`,
				`${made.length + 2} b`,
			]);
			assert.equal(
				await rows(owner`SELECT count(*)::int AS n FROM planted`),
				1,
			);
			assert.deepEqual((await audits()).slice(1), [{ from: last, to: "b" }]);
			await starts();
		});
		// The build before: it runs, and says what it found; it migrates nothing.
		assert.deepEqual(await assertMigrated(runtimeSql), ["a", "b"]);
		await starts();
		await refused(migrate, /database_newer: a/);
		// One later step that it cannot run with is enough.
		await owner`UPDATE auth_migration SET old_code_ok=false WHERE id='a'`;
		await assert.rejects(starts(), /database_newer: a/);
		await owner`UPDATE auth_migration SET old_code_ok=true WHERE id='a'`;
		for (const [list, reason] of [
			[[...real, { ...a, sql: `${a.sql}.` }, b], /migration_changed: a/],
			[[...real, { ...a, old_code_ok: false }, b], /migration_changed: a/],
			[[...real, planted("new", "SELECT 1"), a, b], /migration_out_of_order/],
			[[...real, b, a], /migration_out_of_order/],
		] as const)
			await having(list, async () => {
				await refused(migrate, reason);
				await assert.rejects(starts(), reason);
			});
		await owner`DELETE FROM auth_migration WHERE id='a'`;
		await having([...real, a, b], async () => {
			await refused(migrate, /migration_out_of_order/);
			await assert.rejects(starts(), /migration_out_of_order/);
		});
		await undo();
	});

	// Its rights are compared too, with the lists of the build that migrated.
	await scenario("an-older-build-knows-the-later-rights", async () => {
		const add = planted("add", "ALTER TABLE auth_app ADD extra integer");
		const area: Area = {
			restore: {},
			grants: { planted: "SELECT, INSERT", auth_app: "UPDATE (extra)" },
		};
		await having([...real, a, add], async () => {
			(areas as Area[]).push(area);
			try {
				await migrate();
			} finally {
				(areas as Area[]).pop();
			}
		});
		await starts();
		const role = `"${roleName}"`;
		for (const [change, back, reason] of [
			[
				`GRANT DELETE ON planted TO ${role}`,
				`REVOKE DELETE ON planted FROM ${role}`,
				/wrong_rights: planted DELETE is held/,
			],
			[
				`GRANT DELETE ON auth_audit TO ${role}`,
				`REVOKE DELETE ON auth_audit FROM ${role}`,
				/wrong_rights: auth_audit DELETE is held/,
			],
			[
				`REVOKE INSERT ON planted FROM ${role}`,
				`GRANT INSERT ON planted TO ${role}`,
				/wrong_rights: planted INSERT is missing/,
			],
			[
				"GRANT SELECT ON planted TO PUBLIC",
				"REVOKE SELECT ON planted FROM PUBLIC",
				/wrong_rights: planted SELECT is held by PUBLIC/,
			],
			["CREATE TABLE more()", "DROP TABLE more", /foreign_tables: more$/],
		] as const) {
			await owner.unsafe(change);
			await assert.rejects(starts(), reason, change);
			await owner.unsafe(back);
		}
		// What this build itself needs may not be gone from them.
		const [{ text }] =
			await owner`SELECT obj_description('auth_migration'::regclass) AS text`;
		await owner.unsafe(`REVOKE SELECT ON member FROM ${role}`);
		const less = String(text).replace('"member SELECT",', "");
		await owner.unsafe(`COMMENT ON TABLE auth_migration IS '${less}'`);
		await assert.rejects(starts(), /wrong_rights: member SELECT is missing/);
		await owner`ALTER TABLE auth_app DROP COLUMN extra`;
		await undo();
		await migrate();
		await starts();
	});

	await scenario("rows-can-go-in-before-a-step", async () => {
		const c = planted("c", "UPDATE planted SET i = i + 40");
		await having([...real, a, b, c], async () => {
			await migrateTo("b");
			await owner`INSERT INTO planted VALUES (2)`;
			await migrate();
			const all = await owner`SELECT i FROM planted ORDER BY i`;
			assert.deepEqual(
				all.map((row) => row.i),
				[41, 42],
			);
			await assert.rejects(migrateTo("d"), /No such step: d/);
		});
		await undo();
	});

	await scenario("the-runtime-role-only-reads-the-ledger", async () => {
		await runtime`SELECT 1 FROM auth_migration`;
		for (const write of [
			"INSERT INTO auth_migration VALUES (9, 'x', 'x', true)",
			"UPDATE auth_migration SET checksum = 'x'",
			"DELETE FROM auth_migration",
			"TRUNCATE auth_migration",
		])
			assert.equal(await sqlState(() => runtime.unsafe(write)), "42501", write);
		// As after a migration that was not told the role's name.
		await owner.unsafe(`REVOKE SELECT ON auth_migration FROM "${roleName}"`);
		await assert.rejects(
			starts(),
			/migration privileges: run the owner migration/,
		);
		await migrate();
		await starts();
	});
	// A database whose ledger is gone is refused as one that never had any.
	await scenario("an-issuer-needs-a-ledger", async () => {
		await owner`ALTER TABLE auth_migration RENAME TO hidden`;
		await assert.rejects(starts(), /Migration step missing: baseline/);
		await assert.rejects(migrate(), /database_without_history: "oauthAccess/);
		await owner`ALTER TABLE hidden RENAME TO auth_migration`;
		await starts();
	});
	assert.deepEqual(failures, [], "ledger cases");
});
