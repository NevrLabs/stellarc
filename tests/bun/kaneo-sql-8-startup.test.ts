import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	cp,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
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
const URL_NAME = "DATABASE_URL";
/** The tree reads these once, for every test file of the process. */
const ENV: Record<string, string> = {
	AUTH_SECRET: "kaneo-sql-8-0123456789abcdef0123",
	KANEO_CLIENT_URL: "http://localhost:5273",
	KANEO_API_URL: "http://localhost",
	DISABLE_REGISTRATION: "false",
};
const before = [URL_NAME, ...Object.keys(ENV)].map(
	(name) => [name, process.env[name]] as const,
);
const folders: string[] = [];
let count = 0;

beforeAll(async () => {
	Object.assign(process.env, ENV);
	cluster = await disposablePostgres();
}, 60_000);
afterAll(async () => {
	for (const [name, value] of before)
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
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
	process.env[URL_NAME] = url;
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
		await (await load("database/migrate.ts")).migrate(pool, folder);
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

test("M2 a deployed database runs only what it lacks, and ends the same", async () => {
	let whole = {};
	await database(async (sql, url) => {
		await migrate(url, FOLDER);
		whole = await schema(sql);
	});
	const entries = await journal();
	for (const last of [77, 78, 79, 80])
		await database(async (sql, url) => {
			await migrate(url, await upTo(last));
			const had = await ledger(sql);
			await migrate(url, FOLDER);
			const now = await ledger(sql);
			expect(had).toHaveLength(entries.filter(({ idx }) => idx <= last).length);
			expect(now.slice(0, had.length)).toEqual(had);
			expect(now).toHaveLength(entries.length);
			expect(await schema(sql)).toEqual(whole);
			await migrate(url, FOLDER);
			expect(await ledger(sql)).toEqual(now);
		});
	// The repairs change nothing in what the folder made, but for two empty tables
	// that a migration has given shorter names since.
	await database(async (sql, url) => {
		await migrate(url, FOLDER);
		for (const [file, name] of [
			["migrate-organization-user-email", "migrateOrganizationUserEmail"],
			["migrate-session-column", "migrateSessionColumn"],
			["migrate-apikey-reference-id", "migrateApiKeyReferenceId"],
		])
			await (await load(`utils/${file}.ts`))[name]();
		expect(await schema(sql)).toEqual(whole);
		await (
			await load("utils/migrate-notification-preferences-schema.ts")
		).migrateNotificationPreferencesSchema();
		const {
			user_notification_organization_rule: rule,
			user_notification_organization_board: board,
			...rest
		} = await schema(sql);
		expect(rest).toEqual(whole);
		expect([rule, board].every(Boolean)).toBe(true);
	});
}, 60_000);

test("M3 a migration that fails halfway leaves nothing behind", async () => {
	const known = await journal();
	const last = Math.max(...known.map(({ when }) => when));
	const entry = (tag: string, later: number): Entry => ({
		idx: known.length + later,
		when: last + later,
		tag,
		breakpoints: true,
	});
	const folder = await copy(
		(entries) => [...entries, entry("9998_whole", 1), entry("9999_half", 2)],
		{
			"9998_whole": "CREATE TABLE whole (id text);",
			"9999_half":
				"CREATE TABLE half (id text);\n--> statement-breakpoint\nCREATE TABLE other (id text); SELECT nothing;",
		},
	);
	const tables = (sql: Sql) =>
		sql`SELECT table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')`;
	await database(async (sql, url) => {
		await expect(migrate(url, folder)).rejects.toThrow("nothing");
		expect(await tables(sql)).toHaveLength(0);
	});
	await database(async (sql, url) => {
		await migrate(url, await upTo(79));
		const [had, made] = [await ledger(sql), await tables(sql)];
		await expect(migrate(url, folder)).rejects.toThrow("nothing");
		expect(await ledger(sql)).toEqual(had);
		expect(await tables(sql)).toEqual(made);
		// What was wrong is put right: it goes on from there.
		await writeFile(join(folder, "9999_half.sql"), "CREATE TABLE half ();");
		await migrate(url, folder);
		expect(await ledger(sql)).toHaveLength(known.length + 2);
	});
}, 60_000);

test("M4 what counts is when a migration was made, not its name or its text", async () => {
	const folder = await copy(
		(entries) => [
			...entries,
			{ ...entries[0], tag: "9999_late", when: entries[0].when },
			{ ...entries[0], tag: "9999_same", when: entries.at(-1)?.when ?? 0 },
		],
		{
			"0000_confused_pixie": "SELECT nothing;",
			"9999_late": "SELECT nothing;",
			"9999_same": "SELECT nothing;",
		},
	);
	await database(async (sql, url) => {
		await migrate(url, FOLDER);
		const had = await ledger(sql);
		await migrate(url, folder);
		expect(await ledger(sql)).toEqual(had);
	});
	// A file that the journal names has to be there, also when it ran long ago.
	const without = await copy((entries) => [
		...entries,
		{ ...entries[0], tag: "9999_gone" },
	]);
	await database(async (_, url) => {
		await expect(migrate(url, without)).rejects.toThrow("9999_gone");
	});
}, 60_000);

test("M5 servers that start at the same moment migrate once", async () => {
	for (const from of [null, 78])
		await database(async (sql, url) => {
			if (from) await migrate(url, await upTo(from));
			await Promise.all([1, 2, 3].map(() => migrate(url, FOLDER)));
			const when =
				await sql`SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY id`;
			expect(when.map(({ created_at }) => Number(created_at))).toEqual(
				(await journal()).map(({ when }) => when),
			);
		});
}, 60_000);

test("M6 the links of a project: made where they lack, left alone where somebody made them", async () => {
	const seed = async (sql: Sql) => {
		await sql`INSERT INTO "user" (id, name, email, email_verified) VALUES ('ann', 'Ann', 'ann@x.test', true)`;
		await sql`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT})`;
		await sql`INSERT INTO board (id, name, slug, organization_id) VALUES ('b', 'b', 'b', 'o')`;
		for (const id of ["one", "two"]) {
			await sql`INSERT INTO project (id, organization_id, slug, name, summary, lead_user_id, created_by)
				VALUES (${id}, 'o', ${id}, ${id}, '', 'ann', 'ann')`;
			await sql`INSERT INTO project_milestone (id, project_id, name) VALUES (${`m-${id}`}, ${id}, 'm')`;
		}
		for (const [n, id] of ["mine", "none", "theirs"].entries())
			await sql`INSERT INTO task (id, board_id, title, number) VALUES (${id}, 'b', ${id}, ${n + 1})`;
		await sql`INSERT INTO project_ticket (id, project_id, task_id, added_by, project_milestone_id)
			VALUES ('mine', 'one', 'mine', 'ann', 'm-one'), ('none', 'one', 'none', 'ann', NULL)`;
	};
	const milestones = async (sql: Sql) =>
		Object.fromEntries(
			(await sql`SELECT id, project_milestone_id AS m FROM project_ticket`).map(
				({ id, m }) => [id, m],
			),
		);
	const answers = async () => {
		const { default: app } = await load("index.ts");
		const { status } = await app.fetch(
			new Request(
				"http://localhost/api/project/one/resources?organizationId=o",
				{
					headers: { authorization: "Bearer tok" },
				},
			),
		);
		return status;
	};
	let made = {};
	await database(async (sql, url) => {
		await migrate(url, await upTo(79));
		await seed(sql);
		await sql`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at) VALUES ('m', 'o', 'ann', 'owner', ${AT})`;
		await sql`INSERT INTO session (id, token, user_id, expires_at, updated_at) VALUES ('s', 'tok', 'ann', now() + interval '3 days', now())`;
		await sql`INSERT INTO project_ticket (id, project_id, task_id, added_by, project_milestone_id)
			VALUES ('theirs', 'one', 'theirs', 'ann', 'm-two')`;
		expect(await answers()).toBe(500);
		await migrate(url, FOLDER);
		expect(await answers()).toBe(200);
		// The milestone of another project is what the constraint forbids.
		expect(await milestones(sql)).toEqual({
			mine: "m-one",
			none: null,
			theirs: null,
		});
		await expect(
			sql`UPDATE project_ticket SET project_milestone_id = 'm-two' WHERE id = 'mine'`.execute(),
		).rejects.toThrow("project_ticket_project_milestone_project_id_fk");
		made = await schema(sql);
	});
	await database(async (sql, url) => {
		await migrate(url, await upTo(79));
		await seed(sql);
		for (const tag of ["0075_pale_kingpin", "0076_project_resource_links"])
			await sql.unsafe(await readFile(join(FOLDER, `${tag}.sql`), "utf8"));
		await sql`INSERT INTO project_board (id, organization_id, project_id, board_id, relationship, created_by)
			VALUES ('pb', 'o', 'one', 'b', 'context', 'ann')`;
		const [had, links] = [await schema(sql), await rows(sql, "project_board")];
		await migrate(url, await upTo(80));
		expect(await schema(sql)).toEqual(had);
		await migrate(url, FOLDER);
		expect(await schema(sql)).toEqual(made);
		expect(await rows(sql, "project_board")).toEqual(links);
		expect(await milestones(sql)).toEqual({ mine: "m-one", none: null });
	});
	// No other file is left out of the journal.
	const tags = (await journal()).map(({ tag }) => `${tag}.sql`);
	const files = (await readdir(FOLDER)).filter((name) => name.endsWith(".sql"));
	expect(files.filter((name) => !tags.includes(name)).sort()).toEqual([
		"0075_pale_kingpin.sql",
		"0076_project_resource_links.sql",
	]);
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
	const { migrateSessionColumn } = await load(
		"utils/migrate-session-column.ts",
	);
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
		const [{ n, d }] =
			await sql`SELECT count(*)::int AS n, count(DISTINCT (organization_id, role))::int AS d FROM organization_role`;
		expect([n, d]).toEqual([12_007, 12_007]);
	});
}, 60_000);
