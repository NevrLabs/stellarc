import { afterAll, beforeAll, expect, test } from "bun:test";
import { Schema } from "effect";
import type { Sql } from "postgres";
import { runMigration } from "../../packages/db/src/migrate";
import {
	Activity,
	Board,
	Comment,
	File,
	Grant,
	Label,
	Milestone,
	Project,
	ProjectBoard,
	STELLARC_DOMAIN_TABLES,
	Status,
	Subscriber,
	Ticket,
	TicketLabel,
	TicketRelation,
} from "../../packages/domain/src/stellarc";
import { disposablePostgres } from "../helpers/postgres";

/**
 * NEVR-430: the Stellarc domain migration (0008) applies on a disposable
 * PostgreSQL from zero, every table is org-scoped and import-keyed, and one
 * row per table round-trips through its Effect Schema class in
 * packages/domain/src/stellarc.ts. The duplicate-ticket test pins the
 * (org_id, key, number) uniqueness the Kaneo import relies on; its negative
 * control (dropping ticket_org_key_number_unique) must turn it red.
 */

const TS = (s: string) => new Date(s);
const ORG = "org_nevr430";
const P1 = "principal_alice";
const P2 = "principal_bob";

const board = {
	id: "board_eng",
	org_id: ORG,
	name: "Engineering",
	description: "Stellarc engineering",
	position: 0,
	import_source: null,
	created_by: P1,
	created_at: TS("2026-11-02T10:00:00Z"),
	updated_at: TS("2026-11-02T10:00:00Z"),
	archived_at: null,
	ticket_key: "NEVR",
};

const status = {
	id: "status_progress",
	org_id: ORG,
	board_id: board.id,
	name: "In progress",
	color: "#34d399",
	position: 1,
	import_source: "kaneo:column_77",
	finished: true,
	created_at: TS("2026-11-02T10:01:00Z"),
};

const ticket = {
	id: "ticket_430",
	org_id: ORG,
	board_id: board.id,
	status_id: status.id,
	key: "NEVR",
	number: 430,
	title: "Stellarc domain schema",
	description: "migrations + Effect Schema models",
	priority: "urgent",
	assignee_principal_id: P2,
	milestone_id: "milestone_schema",
	start_date: "2026-11-02",
	due_date: "2026-11-06",
	position: 3,
	import_source: null,
	created_by: P1,
	created_at: TS("2026-11-02T10:02:00Z"),
	updated_at: TS("2026-11-02T10:02:00Z"),
	archived_at: null,
};

const ticketRelation = {
	id: "relation_1",
	org_id: ORG,
	ticket_id: "ticket_431",
	related_ticket_id: ticket.id,
	relation: "blocks",
	import_source: null,
	created_by: P1,
	created_at: TS("2026-11-02T10:03:00Z"),
};

const label = {
	id: "label_ui",
	org_id: ORG,
	name: "UI",
	color: "#8b5cf6",
	import_source: "kaneo:label_3",
	created_by: P1,
	created_at: TS("2026-11-02T10:04:00Z"),
};

const ticketLabel = {
	org_id: ORG,
	ticket_id: ticket.id,
	label_id: label.id,
	import_source: null,
	created_at: TS("2026-11-02T10:05:00Z"),
};

const milestone = {
	id: "milestone_schema",
	org_id: ORG,
	board_id: board.id,
	name: "v2 schema",
	description: "boards on the new domain",
	due_date: "2026-11-30",
	completed_at: null,
	import_source: null,
	created_by: P1,
	created_at: TS("2026-11-02T10:06:00Z"),
	updated_at: TS("2026-11-02T10:06:00Z"),
};

const project = {
	id: "project_v2",
	org_id: ORG,
	name: "Stellarc v2",
	description: "agent-native successor",
	position: 0,
	import_source: null,
	created_by: P1,
	created_at: TS("2026-11-02T10:07:00Z"),
	updated_at: TS("2026-11-02T10:07:00Z"),
	archived_at: null,
};

const projectBoard = {
	org_id: ORG,
	project_id: project.id,
	board_id: board.id,
	position: 0,
	import_source: null,
	created_at: TS("2026-11-02T10:08:00Z"),
};

const comment = {
	id: "comment_1",
	org_id: ORG,
	ticket_id: ticket.id,
	body: "schema looks good",
	import_source: "kaneo:comment_9",
	created_by: P2,
	created_at: TS("2026-11-02T10:09:00Z"),
	updated_at: TS("2026-11-02T10:09:00Z"),
};

const activity = {
	id: "activity_1",
	org_id: ORG,
	ticket_id: null,
	type: "ticket.created",
	payload: { key: "NEVR-430", board: board.id },
	import_source: null,
	actor_principal_id: P1,
	created_at: TS("2026-11-02T10:10:00Z"),
};

const subscriber = {
	org_id: ORG,
	ticket_id: ticket.id,
	principal_id: P2,
	import_source: null,
	created_at: TS("2026-11-02T10:11:00Z"),
};

const grant = {
	org_id: ORG,
	principal_id: P2,
	resource_type: "board",
	resource_id: board.id,
	capability: "edit",
	import_source: null,
	created_at: TS("2026-11-02T10:12:00Z"),
};

const file = {
	id: "file_1",
	org_id: ORG,
	ticket_id: ticket.id,
	name: "a picture.png",
	bytes: Buffer.from("89504e47", "hex"),
	import_source: "kaneo:asset_5",
	created_by: P1,
	created_at: TS("2026-11-02T10:13:00Z"),
};

let sql: Sql;

beforeAll(async () => {
	const db = await disposablePostgres();
	sql = db.sql;
	await runMigration(sql);
	// No org and no person is stored first: both are Stellarc Auth's (0013).
}, 60000);

afterAll(async () => {
	await sql?.end();
});

/** Quote one of our own identifiers (never user input). */
const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function insert(
	table: string,
	row: Record<string, unknown>,
	options?: { onConflictDoNothing?: boolean },
) {
	const keys = Object.keys(row);
	const params = keys.map((k) =>
		typeof row[k] === "object" &&
		row[k] !== null &&
		!(row[k] instanceof Date) &&
		!Buffer.isBuffer(row[k])
			? sqlJSON(row[k])
			: row[k],
	);
	const placeholders = keys.map((_, i) => `$${i + 1}`).join(", ");
	return sql.unsafe(
		`INSERT INTO ${q(table)} (${keys.map(q).join(", ")}) VALUES (${placeholders})${
			options?.onConflictDoNothing ? " ON CONFLICT DO NOTHING" : ""
		} RETURNING *`,
		params as Parameters<typeof sql.unsafe>[1],
	);
}

/** Idempotent ticket prerequisites so the duplicate test stands alone. */
async function ensureTicketFixture() {
	await insert("board", board, { onConflictDoNothing: true });
	await insert("status", status, { onConflictDoNothing: true });
	await insert("milestone", milestone, { onConflictDoNothing: true });
	await insert("ticket", ticket, { onConflictDoNothing: true });
}

// sql.json marks a parameter as jsonb (OID 3802); resolved lazily from the
// shared sql instance so this module has no import cycle with the fixture.
let sqlJson: ((value: unknown) => unknown) | undefined;
function sqlJSON(value: unknown) {
	sqlJson ??= (sql as unknown as { json: (v: unknown) => unknown }).json.bind(
		sql,
	);
	return sqlJson(value);
}

/** Read a row back with calendar-date columns as canonical text. */
async function selectRow(
	table: string,
	where: string,
	params: unknown[],
	dateColumns: readonly string[],
) {
	const catalog = await columnsOf(table);
	const selection = Object.keys(catalog)
		.map((c) => (dateColumns.includes(c) ? `${q(c)}::text` : q(c)))
		.join(", ");
	const rows = await sql.unsafe<Record<string, unknown>[]>(
		`SELECT ${selection} FROM ${q(table)} WHERE ${where}`,
		params as Parameters<typeof sql.unsafe>[1],
	);
	return rows[0];
}

async function columnsOf(table: string) {
	const rows = await sql<{ column_name: string }[]>`
		SELECT column_name FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = ${table}`;
	return Object.fromEntries(rows.map((r) => [r.column_name, true]));
}

/** Dates compare by instant; everything else structurally. */
function comparable(value: unknown): unknown {
	if (value instanceof Date) return { __instant: value.getTime() };
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [k, comparable(v)]),
		);
	}
	return value;
}

test("migrates a disposable PostgreSQL from zero", async () => {
	const versions = await sql<{ version: string; checksum: string }[]>`
		SELECT version, checksum FROM stellarc_migration ORDER BY version`;
	expect(versions.map((v) => v.version)).toEqual([
		"0001_foundation",
		"0002_identity",
		"0003_agents",
		"0004_budgets",
		"0005_pushes",
		"0006_permissions",
		"0007_resumed_from",
		"0008_stellarc_domain",
		"0009_context_receipt",
		"0010_app_registry",
		"0011_issuer_binding",
		"0012_permission_request_id",
		"0013_domain_issuer_ids",
		"0014_ticket_numbers",
		"0015_kaneo_import",
		"0016_task_messages",
		"0017_finished_statuses",
		"0018_files",
		"0019_board_views",
	]);
	for (const v of versions) expect(v.checksum).toMatch(/^[0-9a-f]{64}$/);
});

test("0015 runs on a database that has tickets", async () => {
	const old = await disposablePostgres();
	try {
		await runMigration(old.sql);
		// As 0014 left it.
		await old.sql.unsafe(`
			DELETE FROM stellarc_migration WHERE version = '0015_kaneo_import';
			ALTER TABLE ticket DROP COLUMN archived_at;
			ALTER TABLE ticket_relation DROP CONSTRAINT ticket_relation_relation_check;
			ALTER TABLE ticket_relation ADD CONSTRAINT ticket_relation_relation_check
				CHECK (relation IN ('blocks', 'blocked_by', 'relates_to', 'duplicates'));
			INSERT INTO board (id, org_id, name, created_by, ticket_key) VALUES ('b', 'o', 'B', 'x', 'B');
			INSERT INTO status (id, org_id, board_id, name) VALUES ('s', 'o', 'b', 'S');
			INSERT INTO ticket (id, org_id, board_id, status_id, key, number, title, created_by)
				SELECT 't' || n, 'o', 'b', 's', 'B', n, 'T', 'x' FROM generate_series(1, 2) n;
			INSERT INTO ticket_relation (id, org_id, ticket_id, related_ticket_id, relation, created_by)
				VALUES ('r', 'o', 't1', 't2', 'blocks', 'x')`);
		await runMigration(old.sql);
		await old.sql`INSERT INTO ticket_relation (id, org_id, ticket_id, related_ticket_id, relation, created_by)
			VALUES ('p', 'o', 't1', 't2', 'parent_of', 'x')`;
		expect([
			...(await old.sql`SELECT id, archived_at FROM ticket ORDER BY id`),
		]).toEqual([
			{ id: "t1", archived_at: null },
			{ id: "t2", archived_at: null },
		]);
		expect(await old.sql`SELECT id FROM ticket_relation`).toHaveLength(2);
	} finally {
		await old.close();
	}
}, 30_000);

test("0017 runs on a database that has statuses, and they are not finished", async () => {
	const old = await disposablePostgres();
	try {
		await runMigration(old.sql);
		// As 0015 left it.
		await old.sql.unsafe(`
			DELETE FROM stellarc_migration WHERE version = '0017_finished_statuses';
			ALTER TABLE status DROP COLUMN finished;
			INSERT INTO board (id, org_id, name, created_by, ticket_key) VALUES ('b', 'o', 'B', 'x', 'B');
			INSERT INTO status (id, org_id, board_id, name) VALUES ('s', 'o', 'b', 'Done')`);
		await runMigration(old.sql);
		const read = async () => [
			...(await old.sql`SELECT name, finished FROM status`),
		];
		expect(await read()).toEqual([{ name: "Done", finished: false }]);
		// A later start leaves what was set since.
		await old.sql`UPDATE status SET finished = true`;
		await runMigration(old.sql);
		expect(await read()).toEqual([{ name: "Done", finished: true }]);
	} finally {
		await old.close();
	}
}, 30_000);

test("every domain table is org-scoped and carries import_source", async () => {
	const columns = await sql<
		{ table_name: string; column_name: string; is_nullable: string }[]
	>`
		SELECT table_name, column_name, is_nullable FROM information_schema.columns
		WHERE table_schema = 'public'
			AND column_name IN ('org_id', 'import_source')
			AND table_name = ANY(${[...STELLARC_DOMAIN_TABLES]})`;
	const byTable = new Map<string, { org_id: string; import_source: string }>(
		STELLARC_DOMAIN_TABLES.map((t) => [t, { org_id: "", import_source: "" }]),
	);
	for (const c of columns) {
		const entry = byTable.get(c.table_name);
		expect(entry, `${c.table_name} is a 0008 table`).toBeDefined();
		if (!entry) continue;
		if (c.column_name === "org_id") {
			expect(c.is_nullable, `${c.table_name}.org_id must be NOT NULL`).toBe(
				"NO",
			);
			entry.org_id = "present";
		} else {
			expect(
				c.is_nullable,
				`${c.table_name}.import_source must be nullable`,
			).toBe("YES");
			entry.import_source = "present";
		}
	}
	for (const [table, entry] of byTable)
		expect(entry, `${table} must define both columns`).toEqual({
			org_id: "present",
			import_source: "present",
		});

	// Orgs and people are Stellarc Auth's: no key leads to a local copy.
	const local = await sql`
		SELECT conrelid::regclass::text AS table_name FROM pg_constraint
		WHERE contype = 'f' AND conrelid::regclass::text = ANY(${STELLARC_DOMAIN_TABLES.map((t) => (t === "grant" ? '"grant"' : t))})
			AND confrelid IN ('organization'::regclass, 'principal'::regclass)`;
	expect(local).toHaveLength(0);
});

test("round-trips one row per table through the Effect Schema", async () => {
	const cases = [
		{
			table: "board",
			schema: Board,
			row: board,
			where: "id = $1",
			params: [board.id],
			dates: [],
		},
		{
			table: "status",
			schema: Status,
			row: status,
			where: "id = $1",
			params: [status.id],
			dates: [],
		},
		{
			table: "milestone",
			schema: Milestone,
			row: milestone,
			where: "id = $1",
			params: [milestone.id],
			dates: ["due_date"],
		},
		{
			table: "ticket",
			schema: Ticket,
			row: ticket,
			where: "id = $1",
			params: [ticket.id],
			dates: ["start_date", "due_date"],
		},
		// A second ticket (no milestone, plain fields) so ticket_relation has
		// a legal non-self edge target; it round-trips through Ticket too.
		{
			table: "ticket",
			schema: Ticket,
			row: {
				...ticket,
				id: "ticket_431",
				number: 431,
				title: "Kaneo one-shot import",
				milestone_id: null,
				import_source: "kaneo:task_431",
			},
			where: "id = $1",
			params: ["ticket_431"],
			dates: ["start_date", "due_date"],
		},
		{
			table: "ticket_relation",
			schema: TicketRelation,
			row: ticketRelation,
			where: "id = $1",
			params: [ticketRelation.id],
			dates: [],
		},
		{
			table: "label",
			schema: Label,
			row: label,
			where: "id = $1",
			params: [label.id],
			dates: [],
		},
		{
			table: "ticket_label",
			schema: TicketLabel,
			row: ticketLabel,
			where: "ticket_id = $1 AND label_id = $2",
			params: [ticketLabel.ticket_id, ticketLabel.label_id],
			dates: [],
		},
		{
			table: "project",
			schema: Project,
			row: project,
			where: "id = $1",
			params: [project.id],
			dates: [],
		},
		{
			table: "project_board",
			schema: ProjectBoard,
			row: projectBoard,
			where: "project_id = $1 AND board_id = $2",
			params: [projectBoard.project_id, projectBoard.board_id],
			dates: [],
		},
		{
			table: "comment",
			schema: Comment,
			row: comment,
			where: "id = $1",
			params: [comment.id],
			dates: [],
		},
		{
			table: "activity",
			schema: Activity,
			row: activity,
			where: "id = $1",
			params: [activity.id],
			dates: [],
		},
		{
			table: "subscriber",
			schema: Subscriber,
			row: subscriber,
			where: "ticket_id = $1 AND principal_id = $2",
			params: [subscriber.ticket_id, subscriber.principal_id],
			dates: [],
		},
		{
			table: "grant",
			schema: Grant,
			row: grant,
			where:
				"org_id = $1 AND principal_id = $2 AND resource_type = $3 AND resource_id = $4 AND capability = $5",
			params: [
				grant.org_id,
				grant.principal_id,
				grant.resource_type,
				grant.resource_id,
				grant.capability,
			],
			dates: [],
		},
		{
			table: "file",
			schema: File,
			row: file,
			where: "id = $1",
			params: [file.id],
			dates: [],
		},
	] as const;

	for (const c of cases) {
		// Write the domain row, read it back, decode through the Schema, and
		// demand the decode equal what we wrote: the round trip.
		await insert(c.table, c.row);
		const read = await selectRow(c.table, c.where, [...c.params], c.dates);
		expect(read, `${c.table}: row not read back`).toBeDefined();
		const decoded = Schema.decodeUnknownSync(
			c.schema as Parameters<typeof Schema.decodeUnknownSync>[0],
		)(read);
		expect(comparable(decoded), `${c.table} round-trip`).toEqual(
			comparable(c.row),
		);
	}
}, 30000);

test("rejects a duplicate (org_id, key, number) ticket", async () => {
	await ensureTicketFixture();
	await expect(
		insert("ticket", { ...ticket, id: "ticket_dup", title: "duplicate key" }),
	).rejects.toThrow(/ticket_org_key_number_unique/);
}, 30000);

test("no row can point at another org's row", async () => {
	await ensureTicketFixture();
	for (const [table, row] of [
		["status", { ...status, id: "status_x", name: "x" }],
		["ticket", { ...ticket, id: "ticket_x", number: 9001 }],
		["comment", { ...comment, id: "comment_x" }],
		["milestone", { ...milestone, id: "milestone_x", name: "x" }],
		["file", { ...file, id: "file_x" }],
	] as const)
		await expect(
			insert(table, { ...row, org_id: "org_other" }),
			table,
		).rejects.toThrow(/foreign key/);
}, 30000);

test("a file has between one byte and 10 MB, and goes away with its ticket", async () => {
	await ensureTicketFixture();
	for (const bytes of [Buffer.alloc(0), Buffer.alloc(10 * 1024 * 1024 + 1)])
		await expect(
			insert("file", { ...file, id: "file_size", bytes }),
		).rejects.toThrow(/file_bytes_check/);
	await insert("ticket", { ...ticket, id: "ticket_f", number: 9002 });
	await insert("file", { ...file, id: "file_f", ticket_id: "ticket_f" });
	await sql`DELETE FROM ticket WHERE id = 'ticket_f'`;
	expect(await sql`SELECT id FROM file WHERE id = 'file_f'`).toHaveLength(0);
}, 30000);

test("a saved view is of a board in its own org, one of a name there, and goes away with it", async () => {
	await ensureTicketFixture();
	const view = {
		id: "view_1",
		org_id: ORG,
		board_id: board.id,
		name: "Mine",
		kind: "list",
		created_by: P1,
	};
	await expect(
		insert("board_view", { ...view, org_id: "org_other" }),
	).rejects.toThrow(/foreign key/);
	const [made] = await insert("board_view", view);
	expect(made).toMatchObject({ filters: [], display: {} });
	await expect(insert("board_view", { ...view, id: "view_2" })).rejects.toThrow(
		/board_view_board_id_name_key/,
	);
	await insert("board", { ...board, id: "board_v", name: "With a view" });
	await insert("board_view", { ...view, id: "view_3", board_id: "board_v" });
	await sql`DELETE FROM board WHERE id = 'board_v'`;
	expect(await sql`SELECT id FROM board_view`).toHaveLength(1);
}, 30000);
