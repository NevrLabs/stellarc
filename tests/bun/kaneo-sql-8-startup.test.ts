import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import type { Sql } from "postgres";
import postgres from "postgres";
import { disposablePostgres } from "../helpers/postgres";

/**
 * What happens to a database when the server starts: the migrator, and the
 * repairs around it. The snapshots of the schema and of the ledger were made by
 * Drizzle's migrator, those of the repairs by the queries they had with Drizzle
 * (ADR 0022).
 */
const L = "../../packages/kaneo-legacy/src";
const FOLDER = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../packages/kaneo-legacy/drizzle",
);
const AT = "2020-01-02 03:04:05.678";
const load = (path: string) => import(`${L}/${path}`);
type Entry = { idx: number; when: number; tag: string; breakpoints: boolean };

let cluster: Awaited<ReturnType<typeof disposablePostgres>>;
const before = process.env.DATABASE_URL;
const folders: string[] = [];
let count = 0;

beforeAll(async () => {
	cluster = await disposablePostgres();
}, 60_000);
afterAll(async () => {
	if (before === undefined) delete process.env.DATABASE_URL;
	else process.env.DATABASE_URL = before;
	for (const folder of folders) await rm(folder, { recursive: true });
	await cluster.close();
});

/** An empty database of its own, which is also the one Kaneo uses meanwhile. */
const database = async (run: (sql: Sql, url: string) => Promise<void>) => {
	const name = `d${++count}`;
	await cluster.sql.unsafe(`CREATE DATABASE ${name}`);
	await cluster.sql.unsafe(
		`ALTER DATABASE ${name} SET timezone TO 'Asia/Jakarta'`,
	);
	const { host, user } = cluster.sql.options as unknown as {
		host: string[];
		user: string;
	};
	const url = `postgresql://${user}@localhost/${name}?host=${encodeURIComponent(host[0])}`;
	const sql = postgres({
		host: host[0],
		username: user,
		database: name,
		max: 2,
		onnotice: () => {},
	});
	process.env.DATABASE_URL = url;
	try {
		await run(sql, url);
	} finally {
		await sql.end();
		await (await load("database/index.ts")).getDatabasePool().end();
		await (await load("database/effect-sql.ts")).closeSql();
	}
};

const journal = async (folder = FOLDER): Promise<Entry[]> =>
	JSON.parse(await readFile(join(folder, "meta/_journal.json"), "utf8"))
		.entries;
/** A copy of the migrations, with another journal. */
const copy = async (
	change: (entries: Entry[]) => Entry[],
	files: Record<string, string> = {},
) => {
	const folder = await mkdtemp(join(tmpdir(), "kaneo-migrations-"));
	folders.push(folder);
	await cp(FOLDER, folder, { recursive: true });
	for (const [tag, text] of Object.entries(files))
		await writeFile(join(folder, `${tag}.sql`), text);
	await writeFile(
		join(folder, "meta/_journal.json"),
		JSON.stringify({ entries: change(await journal()) }),
	);
	return folder;
};
const upTo = (last: number) =>
	copy((entries) => entries.filter(({ idx }) => idx <= last));

const migrate = async (url: string, folder: string) => {
	const pool = new Pool({ connectionString: url, max: 2 });
	try {
		const { drizzle } = await import("drizzle-orm/node-postgres");
		const orm = await import("drizzle-orm/node-postgres/migrator");
		await orm.migrate(drizzle(pool), { migrationsFolder: folder });
	} finally {
		await pool.end();
	}
};

const ledger = async (sql: Sql) =>
	(
		await sql`SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id`
	).map(({ id, hash, created_at }) => `${id} ${created_at} ${hash}`);

/** Every table with a digest of its columns, constraints, indexes and triggers. */
const schema = async (sql: Sql) => {
	const parts = await sql`
		SELECT table_name AS "table", concat_ws(' ', 'column', column_name, data_type, udt_name,
				is_nullable, column_default) AS part
			FROM information_schema.columns WHERE table_schema = 'public'
		UNION ALL SELECT conrelid::regclass::text, concat_ws(' ', 'constraint', conname, pg_get_constraintdef(oid))
			FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype IN ('p', 'u', 'f', 'c')
		UNION ALL SELECT tablename, concat_ws(' ', 'index', indexdef) FROM pg_indexes WHERE schemaname = 'public'
		UNION ALL SELECT tgrelid::regclass::text, pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
		UNION ALL SELECT 'functions', p.oid::regprocedure::text FROM pg_proc p WHERE pronamespace = 'public'::regnamespace`;
	const tables = new Map<string, string[]>();
	for (const { table, part } of parts) {
		const name = String(table).replaceAll('"', "");
		tables.set(name, [...(tables.get(name) ?? []), String(part)]);
	}
	return Object.fromEntries(
		[...tables]
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([name, list]) => [
				name,
				`${list.length} ${createHash("sha256").update(list.sort().join("\n")).digest("hex").slice(0, 16)}`,
			]),
	);
};

/** Rows as they are stored, without what differs from run to run. */
const rows = async (sql: Sql, table: string) =>
	(
		await sql.unsafe(
			`SELECT row_to_json(t)::text AS row FROM (SELECT * FROM ${table} ORDER BY ctid) t`,
		)
	)
		.map(({ row }) =>
			String(row)
				.replace(/"[a-z][a-z0-9]{23}"/g, '"<id>"')
				.replace(/\d{4}-\d\d-\d\dT[\d:.]+/g, (text) => {
					const hours = (Date.parse(`${text}Z`) - Date.now()) / 3_600_000;
					if (Math.abs(hours) > 1000) return text;
					return Math.abs(hours) < 0.1 ? "<now>" : `<${Math.round(hours)}h>`;
				}),
		)
		.sort();

test("M1 an empty database becomes what Drizzle made of it, with the same ledger", async () => {
	for (const last of [77, 78, 79])
		await database(async (sql, url) => {
			await migrate(url, await upTo(last));
			expect(await schema(sql)).toMatchSnapshot(`schema at ${last}`);
			if (last === 79) expect(await ledger(sql)).toMatchSnapshot("ledger");
		});
}, 60_000);

// ---- The repairs: a database in the state each one is for, and once more. ----

const twice = async (
	sql: Sql,
	repair: () => Promise<void>,
	tables: string[],
) => {
	const state = async () => {
		const all: Record<string, unknown> = { schema: await schema(sql) };
		for (const table of tables) all[table] = await rows(sql, table);
		return all;
	};
	await repair();
	const once = await state();
	await repair();
	expect(await state()).toEqual(once);
	return once;
};

test("R1 members that were named by their address get the id of their person", async () => {
	const { migrateOrganizationUserEmail } = await load(
		"utils/migrate-organization-user-email.ts",
	);
	const states = {
		address: "user_email text",
		both: "user_email text, user_id text",
		id: "user_id text",
		neither: "role text",
	};
	for (const [name, columns] of Object.entries(states))
		await database(async (sql) => {
			// Nothing to repair, and nothing that fails.
			await migrateOrganizationUserEmail();
			await sql.unsafe(`CREATE TABLE "user" (id text, email text)`);
			await sql`INSERT INTO "user" VALUES ('ann', 'ann@x.test'), ('ben', 'ben@x.test')`;
			await sql.unsafe(
				`CREATE TABLE organization_member (id text, ${columns})`,
			);
			const add = (row: Record<string, string | null>) =>
				sql`INSERT INTO organization_member ${sql(row)}`;
			if (columns.includes("user_email")) {
				await add({ id: "1", user_email: "ann@x.test" });
				await add({ id: "2", user_email: "nobody@x.test" });
				await add({ id: "3", user_email: null });
				await add({ id: "4", user_email: "" });
			}
			if (name === "both")
				await add({ id: "5", user_email: "ben@x.test", user_id: "ann" });
			if (columns.includes("user_id")) {
				await add({ id: "6", user_id: "ben" });
				await add({ id: "7", user_id: null });
			}
			if (name === "neither") await add({ id: "8" });
			expect(
				await twice(sql, migrateOrganizationUserEmail, ["organization_member"]),
			).toMatchSnapshot(name);
		});
}, 30_000);

test("R2 invitations from before they had a date get one", async () => {
	const { migrateSessionColumn } = await load("utils/migrate-session-column.ts");
	await database(async (sql) => {
		await migrateSessionColumn();
		await sql`CREATE TABLE invitation (id text, expires_at timestamp)`;
		await sql`INSERT INTO invitation VALUES ('a', ${AT}), ('b', NULL)`;
		expect(
			await twice(sql, migrateSessionColumn, ["invitation"]),
		).toMatchSnapshot("without");
	});
	await database(async (sql) => {
		await sql`CREATE TABLE invitation (id text, expires_at timestamp, created_at timestamp)`;
		await sql`INSERT INTO invitation VALUES ('a', ${AT}, NULL)`;
		expect(
			await twice(sql, migrateSessionColumn, ["invitation"]),
		).toMatchSnapshot("with");
	});
}, 30_000);

test("R3 API keys that only name their user", async () => {
	const { migrateApiKeyReferenceId } = await load(
		"utils/migrate-apikey-reference-id.ts",
	);
	await database(async (sql) => {
		await migrateApiKeyReferenceId();
		await sql`CREATE TABLE apikey (id text, key text, user_id text NOT NULL)`;
		await sql`INSERT INTO apikey VALUES ('a', 'k', 'ann')`;
		expect(
			await twice(sql, migrateApiKeyReferenceId, ["apikey"]),
		).toMatchSnapshot("old");
	});
	await database(async (sql) => {
		await sql`CREATE TABLE apikey (id text, key text, user_id text, reference_id text, config_id text)`;
		await sql`CREATE INDEX "apikey_key_idx" ON apikey (key)`;
		await sql`INSERT INTO apikey VALUES ('a', 'k', 'ann', 'ben', 'mine'), ('b', 'l', 'ann', NULL, NULL), ('c', 'm', NULL, NULL, NULL)`;
		expect(
			await twice(sql, migrateApiKeyReferenceId, ["apikey"]),
		).toMatchSnapshot("half");
	});
	await database(async (sql) => {
		await sql`CREATE TABLE apikey (id text, key text, reference_id text)`;
		expect(
			await twice(sql, migrateApiKeyReferenceId, ["apikey"]),
		).toMatchSnapshot("new");
	});
}, 30_000);

test("R4 notification preferences that were made halfway", async () => {
	const { migrateNotificationPreferencesSchema } = await load(
		"utils/migrate-notification-preferences-schema.ts",
	);
	const people = async (sql: Sql) => {
		await sql`CREATE TABLE "user" (id text PRIMARY KEY)`;
		await sql`CREATE TABLE organization (id text PRIMARY KEY)`;
		await sql`INSERT INTO "user" VALUES ('ann')`;
		await sql`INSERT INTO organization VALUES ('o')`;
	};
	const tables = [
		"user_notification_preference",
		"user_notification_organization_rule",
		"user_notification_organization_board",
	];
	await database(async (sql) => {
		await people(sql);
		expect(
			await twice(sql, migrateNotificationPreferencesSchema, tables),
		).toMatchSnapshot("none");
	});
	await database(async (sql) => {
		await people(sql);
		await sql`CREATE TABLE user_notification_preference (id text PRIMARY KEY, user_id text NOT NULL)`;
		await sql`INSERT INTO user_notification_preference VALUES ('p', 'ann')`;
		await sql`CREATE TABLE user_notification_organization_rule (id text PRIMARY KEY, user_id text NOT NULL, organization_id text NOT NULL)`;
		await sql`INSERT INTO user_notification_organization_rule VALUES ('r', 'ann', 'o')`;
		expect(
			await twice(sql, migrateNotificationPreferencesSchema, tables),
		).toMatchSnapshot("some");
	});
	// Nobody has a table to point at.
	await database(async () => {
		await expect(migrateNotificationPreferencesSchema()).rejects.toThrow();
	});
}, 30_000);

const world = async (sql: Sql) => {
	await sql`INSERT INTO "user" (id, name, email, email_verified) VALUES ('ann', 'Ann', 'ann@x.test', true)`;
	await sql`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT}), ('p', 'P', 'p', ${AT})`;
	for (const board of ["bare", "own", "rules", "broken", "off"])
		await sql`INSERT INTO board (id, name, slug, organization_id, created_at) VALUES (${board}, ${board}, ${board}, 'o', ${AT})`;
	const column = (id: string, board: string, slug: string) =>
		sql`INSERT INTO "column" (id, board_id, name, slug, position, created_at, updated_at)
			VALUES (${id}, ${board}, ${slug}, ${slug}, 0, ${AT}, ${AT})`;
	await column("c-own", "own", "mine");
	for (const board of ["rules", "broken", "off"])
		for (const slug of ["to-do", "in-review", "done"])
			await column(`c-${board}-${slug}`, board, slug);
	let number = 0;
	const task = (id: string, board: string, status: string, columnId?: string) =>
		sql`INSERT INTO task (id, board_id, title, number, status, column_id, created_at, updated_at)
			VALUES (${id}, ${board}, ${id}, ${++number}, ${status}, ${columnId ?? null}, ${AT}, ${AT})`;
	await task("t-bare", "bare", "to-do");
	await task("t-bare-odd", "bare", "nowhere");
	await task("t-own", "own", "mine");
	await task("t-own-todo", "own", "to-do", "c-own");
	await task("t-rules-wrong", "rules", "done", "c-rules-to-do");
	await task("t-rules-right", "rules", "done", "c-rules-done");
	const integration = (
		id: string,
		board: string,
		type: string,
		config: string,
		active = true,
	) =>
		sql`INSERT INTO integration (id, board_id, type, config, is_active, created_at, updated_at)
			VALUES (${id}, ${board}, ${type}, ${config}, ${active}, ${AT}, ${AT})`;
	await integration(
		"i-github",
		"rules",
		"github",
		'{"statusTransitions":{"onBranchPush":"in-review","onPROpen":"nowhere","onPRMerge":"done"}}',
	);
	await integration("i-gitea", "rules", "gitea", "{}");
	await integration("i-slack", "rules", "slack", "{}");
	await integration("i-broken", "broken", "github", "{");
	await integration("i-off", "off", "github", "{}", false);
	await sql`INSERT INTO workflow_rule (id, board_id, integration_type, event_type, column_id, created_at, updated_at)
		VALUES ('w', 'rules', 'github', 'issue_opened', 'c-rules-in-review', ${AT}, ${AT})`;
	await sql`INSERT INTO organization_role (id, organization_id, role, permission, created_at, updated_at)
		VALUES ('r', 'o', 'member', '{"mine":[]}', ${AT}, ${AT}), ('s', 'o', 'tester', '{}', ${AT}, ${AT})`;
};

test("R5 boards without columns get them, tasks their column, and integrations their rules", async () => {
	const { migrateColumns } = await load("migrations/column-migration.ts");
	await database(async (sql, url) => {
		await migrate(url, FOLDER);
		await migrateColumns();
		await world(sql);
		const { schema: _, ...found } = await twice(sql, migrateColumns, [
			'"column"',
			"task",
			"workflow_rule",
		]);
		expect(found).toMatchSnapshot();
	});
}, 30_000);

test("R6 organizations get the roles they lack, and keep those they changed", async () => {
	const { seedDefaultOrganizationRoles } = await load(
		"utils/seed-default-organization-roles.ts",
	);
	await database(async (sql, url) => {
		await seedDefaultOrganizationRoles();
		await migrate(url, FOLDER);
		await seedDefaultOrganizationRoles();
		await world(sql);
		const { schema: _, ...found } = await twice(
			sql,
			seedDefaultOrganizationRoles,
			["organization_role"],
		);
		expect(found).toMatchSnapshot();
		// More rows than one statement may bind values for.
		await sql`INSERT INTO organization (id, name, slug, created_at)
			SELECT 'n' || n, 'N', 'n' || n, ${AT} FROM generate_series(1, 4000) n`;
		await seedDefaultOrganizationRoles();
		expect(
			await sql`SELECT count(*)::int AS n, count(DISTINCT (organization_id, role))::int AS d FROM organization_role`,
		).toEqual([{ n: 12_007, d: 12_007 }]);
	});
}, 60_000);
