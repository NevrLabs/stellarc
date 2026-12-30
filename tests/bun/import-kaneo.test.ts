import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import { foundationHandler } from "../../apps/stellarc-api/src/http";
import {
	importKaneo,
	type Line,
	printed,
	type Report,
	readMap,
} from "../../apps/stellarc-api/src/import-kaneo";
import { TrackerApi } from "../../packages/contracts/src/tracker";
import { runMigration } from "../../packages/db/src/migrate";
import { STELLARC_DOMAIN_TABLES } from "../../packages/domain/src/stellarc";
import { migrate } from "../../packages/kaneo-legacy/src/database/migrate";
import { ShapeEngine } from "../../packages/sync/src/index";
import { disposablePostgres } from "../helpers/postgres";

/**
 * The one-time import of a Kaneo database (NEVR-431). The source is made with
 * Kaneo's own migrations. In it every id of org `ka` begins with `a` and every
 * id of `kb` with `b`, so that a row in the wrong org shows. Whatever belongs to
 * the board and the project that are hidden from `ka` has `hush` in it.
 */

const ROOT = join(import.meta.dir, "../..");
const SECRET = "s3cret-of-an-integration";
const ANSWER = {
	apply: true,
	errors: [],
	map: [
		{ kind: "org", ext: "ka", id: "org-a" },
		{ kind: "org", ext: "kb", id: "org-b" },
		{ kind: "user", ext: "u1", id: "person-1" },
		{ kind: "user", ext: "u2", id: "person-2" },
	],
};
const MAP = readMap(JSON.stringify(ANSWER), false);

const SEED = `
INSERT INTO "user" (id, name, email) VALUES ('u1', 'One', '1@x.test'),
	('u2', 'Two', '2@x.test'), ('u3', 'Not on the map', '3@x.test');
INSERT INTO organization (id, name, slug, created_at, ai_provider_api_key) VALUES
	('ka', 'Acme', 'acme', now(), '${SECRET}'), ('kb', 'Beta', 'beta', now(), NULL),
	('kc', 'Not on the map', 'lost', now(), NULL);
INSERT INTO team (id, name, organization_id, created_at) VALUES ('a-team', 'T', 'ka', now());
INSERT INTO board (id, organization_id, slug, name, description, created_at, archived_at,
	last_task_number, org_privilege) VALUES
	('a1', 'ka', 'ENG', 'Engineering', 'What we build', '2026-01-01 08:00:00.123456', NULL, 25, NULL),
	('a2', 'ka', 'OPS', 'Engineering', NULL, '2026-01-02', NULL, 8, NULL),
	('a3', 'ka', 'OLD', 'Old', NULL, '2026-01-03', '2026-02-01 10:00', 4, NULL),
	('a4', 'ka', 'NIL', 'Empty', NULL, '2026-01-04', NULL, 3, NULL),
	('a-hush', 'ka', 'HUSH', 'Hush board', 'Hush', '2026-01-05', NULL, 2, 'none'),
	('b1', 'kb', 'BET', 'Engineering', NULL, '2026-01-01', NULL, 8, NULL),
	('c1', 'kc', 'LOS', 'Lost', NULL, '2026-01-01', NULL, 1, NULL);
INSERT INTO "column" (id, board_id, name, slug, position, color, is_final, created_at)
	SELECT b.id || '-' || s.slug, b.id, s.name, s.slug, s.position, NULL, s.slug = 'done', '2026-01-01'
	FROM board b, (VALUES ('To Do', 'to-do', 0), ('Done', 'done', 3)) s (name, slug, position);
INSERT INTO "column" (id, board_id, name, slug, position, color, created_at) VALUES
	('a1-progress', 'a1', 'In Progress', 'in-progress', 1, '#34D399', '2026-01-01 01:00'),
	('a1-review', 'a1', 'In Progress', 'in-review', 2, 'no colour', '2026-01-01 02:00'),
	('a1-blank', 'a1', '', 'blank', 4, NULL, '2026-01-01 03:00');
INSERT INTO milestone (id, board_id, name, description, due_date, completed_at, created_at, updated_at) VALUES
	('a-m1', 'a1', 'First release', 'All of it', '2026-11-30', NULL, '2026-01-05', '2026-01-06'),
	('a-m2', 'a1', '', NULL, NULL, '2026-02-01', '2026-01-05', '2026-01-05'),
	('a-hush-m', 'a-hush', 'Hush release', NULL, NULL, NULL, '2026-01-05', '2026-01-05');
INSERT INTO task (id, board_id, number, title, status, column_id, priority, position, created_at, updated_at)
	SELECT b.id || '-' || n, b.id, n, b.slug || ' ticket ' || n, 'to-do', b.id || '-to-do',
		'no-priority', n, '2026-03-01', '2026-03-02'
	FROM board b JOIN (VALUES ('a1', 20), ('a2', 8), ('a3', 4), ('b1', 8), ('c1', 1), ('a-hush', 2)) c (id, most) USING (id),
		generate_series(1, c.most) n;
UPDATE task SET description = 'Ask <kaneo-mention id="u1">One</kaneo-mention>', status = 'in-progress',
	column_id = 'a1-progress', priority = 'urgent', start_date = '2026-11-01 17:00', due_date = '2026-11-05 17:00',
	assignee_id = 'u2', milestone_id = 'a-m1', updated_at = '2026-03-02 09:10:11.123456' WHERE id = 'a1-1';
UPDATE task SET title = '' WHERE id = 'a1-2';
UPDATE task SET start_date = '2026-05-09', due_date = '2026-05-01' WHERE id = 'a1-3';
UPDATE task SET deleted_at = now(), deleted_by = 'u1' WHERE id = 'a1-4';
UPDATE task SET status = 'planned', column_id = NULL WHERE id = 'a1-5';
UPDATE task SET assignee_id = 'u3' WHERE id = 'a1-6';
UPDATE task SET archived_at = '2026-04-01 12:00', due_date = '2026-05-01 10:07:03' WHERE id = 'a1-7';
UPDATE task SET column_id = 'a1-done' WHERE id = 'a1-8';
UPDATE task SET milestone_id = 'a-m1' WHERE id = 'b1-1';
UPDATE task SET milestone_id = 'a-hush-m' WHERE id = 'a1-10';
UPDATE task SET status = 'planned', column_id = NULL WHERE id = 'a-hush-2';
INSERT INTO task_relation (id, source_task_id, target_task_id, relation_type, created_at) VALUES
	('a-r1', 'a1-1', 'a1-2', 'blocks', '2026-03-03'), ('a-r2', 'a1-5', 'a1-6', 'related', '2026-03-03'),
	('a-r3', 'a1-1', 'a2-1', 'subtask', '2026-03-03'), ('a-r4', 'a1-1', 'a1-4', 'blocks', '2026-03-03'),
	('x-r5', 'a1-1', 'b1-1', 'related', '2026-03-03'), ('b-r1', 'b1-1', 'b1-2', 'blocks', '2026-03-03'),
	('a-hush-r', 'a1-1', 'a-hush-1', 'blocks', '2026-03-03');
INSERT INTO label (id, name, color, task_id, organization_id, created_at) VALUES
	('a-l1', 'bug', 'gray', 'a1-1', 'ka', '2026-03-01'), ('a-l0', 'bug', 'red', NULL, 'ka', '2026-03-02'),
	('a-l2', 'bug', 'red', 'a1-2', 'ka', '2026-03-03'), ('a-l3', 'ui', '#0969da', 'a1-1', 'ka', '2026-03-03'),
	('a-l4', 'bug', 'red', 'a1-4', 'ka', '2026-03-03'), ('a-l5', 'stray', 'red', 'b1-1', 'ka', '2026-03-03'),
	('b-l1', 'bug', 'teal', 'b1-1', 'kb', '2026-03-03'),
	('a-hush-l1', 'hush-hush', 'red', 'a-hush-1', 'ka', '2026-03-03'), ('a-hush-l2', 'bug', 'red', 'a-hush-1', 'ka', '2026-02-03');
INSERT INTO activity (id, task_id, type, user_id, content, event_data, created_at, updated_at) VALUES
	('a-e1', 'a1-1', 'created', 'u1', NULL, '{}', '2026-03-01', '2026-03-01'),
	('a-e2', 'a1-1', 'assignee_changed', 'u1', NULL, '{"newAssigneeId": "u2", "newAssignee": "Two"}', '2026-03-02', '2026-03-02'),
	('a-e3', 'a1-6', 'created', 'u3', NULL, '{}', '2026-03-01', '2026-03-01'),
	('a-e4', 'a1-2', 'created', NULL, NULL, '{}', '2026-03-01', '2026-03-01'),
	('a-e5', 'a1-10', 'moved', 'u1', NULL, '{"fromBoardId": "a-hush", "fromBoardName": "Hush board", "toBoardId": "a1",
		"toBoardName": "Engineering", "oldStatus": "hush-hour", "newStatus": "to-do"}', '2026-03-02', '2026-03-02'),
	('a-e6', 'a1-10', 'linked', 'u1', NULL, '{"ticket": "a-hush-1", "as": "blocks"}', '2026-03-02', '2026-03-02'),
	('a-hush-e', 'a-hush-1', 'created', 'u1', NULL, '{}', '2026-03-01', '2026-03-01'),
	('a-hush-c', 'a-hush-1', 'comment', 'u1', 'Hush', NULL, '2026-03-05', '2026-03-05'),
	('a-c1', 'a1-1', 'comment', 'u1', 'Hello <kaneo-mention id="u3">T</kaneo-mention>', NULL, '2026-03-04 01:02:03.000004', '2026-03-05'),
	('a-c2', 'a1-1', 'comment', 'u3', 'From somebody not on the map', NULL, '2026-03-05', '2026-03-05'),
	('a-c3', 'a1-1', 'comment', NULL, 'From a deleted person', NULL, '2026-03-05', '2026-03-05'),
	('a-c5', 'a1-1', 'comment', 'u1', '', NULL, '2026-03-05', '2026-03-05'),
	('a-c6', 'a1-4', 'comment', 'u1', 'On a deleted ticket', NULL, '2026-03-05', '2026-03-05'),
	('b-c1', 'b1-1', 'comment', 'u2', 'Beta', NULL, '2026-03-05', '2026-03-05');
INSERT INTO activity (id, task_id, type, content, external_user_name, external_source, external_url) VALUES
	('a-c4', 'a1-1', 'comment', 'From GitHub', 'octocat', 'github', 'https://github.test/1');
INSERT INTO task_follower (id, task_id, user_id, created_at) VALUES ('a-f1', 'a1-1', 'u2', '2026-03-06'),
	('a-f2', 'a1-1', 'u3', '2026-03-06'), ('b-f1', 'b1-1', 'u1', '2026-03-06'),
	('a-hush-f', 'a-hush-1', 'u2', '2026-03-06');
INSERT INTO project (id, organization_id, slug, name, summary, description, lead_user_id, created_by, created_at, updated_at, success_criteria) VALUES
	('a-p1', 'ka', 'launch', 'Launch', 'In short', 'At length', 'u2', 'u1', '2026-03-07', '2026-03-08', 'It works'),
	('b-p1', 'kb', 'launch', 'Launch', '', NULL, 'u2', 'u3', '2026-03-07', '2026-03-08', NULL),
	('a-hush-p', 'ka', 'hush', 'Hush project', 'Hush', NULL, 'u2', 'u1', '2026-03-07', '2026-03-08', NULL);
UPDATE project SET org_privilege = 'none' WHERE id = 'a-hush-p';
INSERT INTO project_board (id, organization_id, project_id, board_id, relationship, rank, created_by, created_at) VALUES
	('a-pb1', 'ka', 'a-p1', 'a1', 'deliverable', 2, 'u1', '2026-03-08'),
	('a-hush-pb1', 'ka', 'a-p1', 'a-hush', 'deliverable', 3, 'u1', '2026-03-08'),
	('a-hush-pb2', 'ka', 'a-hush-p', 'a1', 'deliverable', 1, 'u1', '2026-03-08');
INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, team_id, privilege, created_at) VALUES
	('a-g1', 'ka', 'board', 'a1', 'u2', NULL, 'edit', '2026-03-09'), ('a-g2', 'ka', 'board', 'a1', NULL, 'a-team', 'view', '2026-03-09'),
	('a-g3', 'ka', 'repo', 'a-repo', 'u2', NULL, 'view', '2026-03-09'), ('a-g4', 'ka', 'project', 'a-p1', 'u1', NULL, 'manage', '2026-03-09'),
	('a-g5', 'ka', 'board', 'a1', 'u3', NULL, 'view', '2026-03-09'), ('a-g6', 'ka', 'board', 'b1', 'u1', NULL, 'manage', '2026-03-09'),
	('a-hush-g1', 'ka', 'board', 'a-hush', 'u2', NULL, 'view', '2026-03-09'), ('a-hush-g2', 'ka', 'project', 'a-hush-p', 'u2', NULL, 'view', '2026-03-09');
INSERT INTO integration (id, board_id, type, config) VALUES ('a-i1', 'a1', 'github', '{"token":"${SECRET}"}');
INSERT INTO time_entry (id, task_id, start_time) VALUES ('a-t1', 'a1-1', now());
`;

let cluster: Awaited<ReturnType<typeof disposablePostgres>>;
let socket: string;
let copies = 0;
const open: Sql[] = [];
const connect = (database: string, schema: string) => {
	const sql = postgres({
		host: socket,
		username: "stellarc_owner",
		database,
		max: 4,
		onnotice: () => {},
		connection: { search_path: schema, TimeZone: "UTC" },
	});
	open.push(sql);
	return sql;
};

/** A Kaneo and an empty Stellarc of the test's own. */
async function databases() {
	const n = ++copies;
	await cluster.sql.unsafe(`CREATE DATABASE kaneo_${n} TEMPLATE kaneo`);
	await cluster.sql.unsafe(`CREATE DATABASE stellarc_${n} TEMPLATE stellarc`);
	const source = connect(`kaneo_${n}`, "public");
	const target = connect(`stellarc_${n}`, "stellarc");
	const run = (more: { org?: string; dryRun?: boolean } = {}) =>
		importKaneo({ source, target, map: MAP, ...more });
	return { n, source, target, run };
}

beforeAll(async () => {
	cluster = await disposablePostgres();
	socket = (cluster.sql.options as unknown as { host: string[] }).host[0];
	await cluster.sql.unsafe("CREATE DATABASE kaneo");
	await cluster.sql.unsafe("CREATE DATABASE stellarc");
	const pool = new Pool({
		host: socket,
		user: "stellarc_owner",
		database: "kaneo",
	});
	await migrate(pool, join(ROOT, "packages/kaneo-legacy/drizzle"));
	await pool.query(SEED);
	await pool.end();
	const sql = connect("stellarc", "stellarc");
	await sql`CREATE SCHEMA stellarc`;
	await runMigration(sql);
	await sql.end();
}, 120_000);

afterAll(async () => {
	await Promise.all(open.map((sql) => sql.end()));
	await cluster?.close();
});

/** Every row of every table the import writes, with the transaction that wrote it. */
async function dump(target: Sql) {
	const all: Record<string, Record<string, unknown>[]> = {};
	for (const table of [
		...STELLARC_DOMAIN_TABLES,
		"identity_import",
		"ticket_number",
	])
		all[table] = (
			await target.unsafe(
				`SELECT to_jsonb(t) AS row, xmin::text FROM "${table}" t ORDER BY to_jsonb(t)::text`,
			)
		).map(({ row, xmin }) => ({ ...row, xmin }));
	return all;
}
const lineTo = (report: Report, from: string, org = 0) =>
	report.orgs[org].lines.find((line) => line.from === from) as Line;
const counts = ({ read, created, updated, unchanged, leftOut }: Line) => [
	read,
	created,
	updated,
	unchanged,
	leftOut,
];
const table = (report: Report, org = 0) =>
	Object.fromEntries(
		report.orgs[org].lines.map((line) => [line.from, counts(line)]),
	);

test("what has a place here comes across, and the rest is counted and named", async () => {
	const { target, run } = await databases();
	const report = await run();
	expect(report.orgs.map(({ error }) => error)).toEqual([undefined, undefined]);
	//                                 read, created, updated, unchanged, left out
	expect(table(report)).toEqual({
		board: [5, 4, 0, 0, 1],
		column: [13, 11, 0, 0, 2],
		"task.status": [2, 1, 0, 0, 1],
		milestone: [3, 2, 0, 0, 1],
		task: [34, 31, 0, 0, 3],
		task_relation: [6, 3, 0, 0, 3],
		label: [8, 2, 0, 0, 6],
		"label (on a ticket)": [7, 3, 0, 0, 4],
		project: [2, 1, 0, 0, 1],
		project_board: [3, 1, 0, 0, 2],
		"activity (comments)": [7, 4, 0, 0, 3],
		activity: [7, 6, 0, 0, 1],
		task_follower: [3, 1, 0, 0, 2],
		resource_grant: [8, 2, 0, 0, 6],
	});
	expect(table(report, 1)).toMatchObject({
		board: [1, 1, 0, 0, 0],
		task: [8, 8, 0, 0, 0],
		task_relation: [2, 1, 0, 0, 1],
	});
	const rows = await dump(target);
	expect(
		Object.fromEntries(
			Object.entries(rows).map(([name, all]) => [name, all.length]),
		),
	).toEqual({
		board: 5,
		status: 14,
		ticket: 39,
		ticket_relation: 4,
		label: 3,
		ticket_label: 4,
		milestone: 2,
		project: 2,
		project_board: 1,
		comment: 5,
		activity: 6,
		subscriber: 2,
		grant: 2,
		identity_import: 89,
		ticket_number: 5,
	});

	// One row of every table, field by field.
	const one = (name: string, source: string) => {
		const { xmin: _, ...row } = rows[name].find(
			(each) => each.import_source === source,
		) ?? { xmin: "" };
		return row;
	};
	expect(one("board", "a1")).toEqual({
		id: "a1",
		org_id: "org-a",
		name: "Engineering",
		description: "What we build",
		position: 0,
		import_source: "a1",
		created_by: "kaneo:unknown",
		created_at: "2026-01-01T08:00:00.123456+00:00",
		updated_at: "2026-01-01T08:00:00.123456+00:00",
		archived_at: null,
		ticket_key: "ENG",
	});
	expect(one("board", "a3").archived_at).toBe("2026-02-01T10:00:00+00:00");
	expect(one("status", "a1-progress")).toEqual({
		id: "a1-progress",
		org_id: "org-a",
		board_id: "a1",
		name: "In Progress",
		color: "#34d399",
		position: 1,
		import_source: "a1-progress",
		created_at: "2026-01-01T01:00:00+00:00",
	});
	expect(one("milestone", "a-m1")).toEqual({
		id: "a-m1",
		org_id: "org-a",
		board_id: "a1",
		name: "First release",
		description: "All of it",
		due_date: "2026-11-30",
		completed_at: null,
		import_source: "a-m1",
		created_by: "kaneo:unknown",
		created_at: "2026-01-05T00:00:00+00:00",
		updated_at: "2026-01-06T00:00:00+00:00",
	});
	expect(one("ticket", "a1-1")).toEqual({
		id: "a1-1",
		org_id: "org-a",
		board_id: "a1",
		status_id: "a1-progress",
		key: "ENG",
		number: 1,
		title: "ENG ticket 1",
		description: 'Ask <kaneo-mention id="person-1">One</kaneo-mention>',
		priority: "urgent",
		assignee_principal_id: "person-2",
		milestone_id: "a-m1",
		// Midnight in Jakarta, on the day that was picked there.
		start_date: "2026-11-02",
		due_date: "2026-11-06",
		position: 1,
		import_source: "a1-1",
		created_by: "person-1",
		created_at: "2026-03-01T00:00:00+00:00",
		updated_at: "2026-03-02T09:10:11.123456+00:00",
		archived_at: null,
	});
	const relation = {
		id: "a-r1",
		org_id: "org-a",
		ticket_id: "a1-1",
		related_ticket_id: "a1-2",
		relation: "blocks",
		import_source: "a-r1",
		created_by: "kaneo:unknown",
		created_at: "2026-03-03T00:00:00+00:00",
	};
	expect(one("ticket_relation", "a-r1")).toEqual(relation);
	expect(one("ticket_relation", "a-r2").relation).toBe("relates_to");
	expect(one("ticket_relation", "a-r3")).toMatchObject({
		ticket_id: "a1-1",
		related_ticket_id: "a2-1",
		relation: "parent_of",
	});
	// The organization's own label, and not the older one on a ticket.
	expect(rows.label.find(({ id }) => id === "a-l0")).toMatchObject({
		org_id: "org-a",
		name: "bug",
		color: "#dc2626",
		import_source: "bug",
		created_by: "kaneo:unknown",
		created_at: "2026-03-02T00:00:00+00:00",
	});
	expect(one("ticket_label", "a-l1")).toEqual({
		org_id: "org-a",
		ticket_id: "a1-1",
		label_id: "a-l0",
		import_source: "a-l1",
		created_at: "2026-03-01T00:00:00+00:00",
	});
	expect(one("project", "a-p1")).toEqual({
		id: "a-p1",
		org_id: "org-a",
		name: "Launch",
		description: "In short\n\nAt length",
		position: 0,
		import_source: "a-p1",
		created_by: "person-1",
		created_at: "2026-03-07T00:00:00+00:00",
		updated_at: "2026-03-08T00:00:00+00:00",
		archived_at: null,
	});
	expect(one("project_board", "a-pb1")).toEqual({
		org_id: "org-a",
		project_id: "a-p1",
		board_id: "a1",
		position: 2,
		import_source: "a-pb1",
		created_at: "2026-03-08T00:00:00+00:00",
	});
	expect(one("comment", "a-c1")).toEqual({
		id: "a-c1",
		org_id: "org-a",
		ticket_id: "a1-1",
		body: 'Hello <kaneo-mention id="kaneo:u3">T</kaneo-mention>',
		import_source: "a-c1",
		created_by: "person-1",
		created_at: "2026-03-04T01:02:03.000004+00:00",
		updated_at: "2026-03-05T00:00:00+00:00",
	});
	expect(one("activity", "a-e2")).toEqual({
		id: "a-e2",
		org_id: "org-a",
		ticket_id: "a1-1",
		type: "assignee_changed",
		payload: { newAssigneeId: "person-2", newAssignee: "Two" },
		import_source: "a-e2",
		actor_principal_id: "person-1",
		created_at: "2026-03-02T00:00:00+00:00",
	});
	expect(one("subscriber", "a-f1")).toEqual({
		org_id: "org-a",
		ticket_id: "a1-1",
		principal_id: "person-2",
		import_source: "a-f1",
		created_at: "2026-03-06T00:00:00+00:00",
	});
	expect(one("grant", "a-g1")).toEqual({
		org_id: "org-a",
		principal_id: "person-2",
		resource_type: "board",
		resource_id: "a1",
		capability: "edit",
		import_source: "a-g1",
		created_at: "2026-03-09T00:00:00+00:00",
	});

	// What the CHECKs here refuse, and people who are not on the map.
	expect(one("board", "a2").name).toBe("Engineering (2)");
	expect(one("status", "a1-review")).toMatchObject({
		name: "In Progress (2)",
		color: null,
	});
	expect(one("status", "a1-blank").name).toBe("Untitled");
	expect(one("status", "a1:planned").name).toBe("Planned");
	expect(one("ticket", "a1-2").title).toBe("Untitled");
	expect(one("ticket", "a1-3")).toMatchObject({
		start_date: null,
		due_date: "2026-05-01",
	});
	expect(one("ticket", "a1-5").status_id).toBe(one("status", "a1:planned").id);
	expect(rows.board.map(({ id, position }) => [id, position]).sort()).toEqual([
		["a1", 0],
		["a2", 1],
		["a3", 2],
		["a4", 3],
		["b1", 0],
	]);
	expect(one("ticket", "a1-6")).toMatchObject({
		assignee_principal_id: "kaneo:u3",
		created_by: "kaneo:u3",
	});
	expect(one("ticket", "a1-7")).toMatchObject({
		due_date: "2026-05-01",
		status_id: "a1-to-do",
		archived_at: "2026-04-01T12:00:00+00:00",
	});
	expect(one("ticket", "a1-8").status_id).toBe("a1-to-do");
	expect(one("comment", "a-c2").created_by).toBe("kaneo:u3");
	expect(one("comment", "a-c3").created_by).toBe("kaneo:unknown");
	expect(one("comment", "a-c4").created_by).toBe("github:octocat");

	// Every row that was read is in one of the columns, and nothing is silent.
	for (const { lines } of report.orgs)
		for (const line of lines) {
			const [read, ...rest] = counts(line);
			expect(
				rest.reduce((a, b) => a + b),
				line.from,
			).toBe(read);
			expect(Object.values(line.why).flat(), line.from).toHaveLength(
				line.leftOut,
			);
		}
	const task = lineTo(report, "task");
	expect(task.why).toEqual({
		"is in Kaneo's trash": ["ENG-4"],
		"its board did not come across": ["HUSH-1", "HUSH-2"],
	});
	expect(task.notes).toMatchObject({
		"started after it was due: the start date is left out": [
			"ENG-3 (2026-05-09)",
		],
		"a date had a time of day: only the day is kept": ["ENG-7"],
	});
	expect(task.noHome).toEqual({ deleted_by: 1 });
	expect(lineTo(report, "project").noHome).toMatchObject({
		success_criteria: 1,
	});
	expect(lineTo(report, "resource_grant").why).toEqual({
		"is a team's: grants here are a person's": ["a-g2"],
		"is on a repo: no table for it here yet": ["a-g3"],
		"is of a person who is not on the map": ["a-g5"],
		"its board did not come across": ["a-g6", "a-hush-g1"],
		"its project did not come across": ["a-hush-g2"],
	});
	expect(report.missing).toEqual([
		{ ext: "kc", slug: "lost", boards: 1, tickets: 1 },
	]);
	const left = Object.fromEntries(
		report.tables.map(({ table: name, rows: n }) => [name, n]),
	);
	expect(left).toMatchObject({ time_entry: 1, integration: 1, user: 3 });
	expect(report.tables.map(({ reason }) => reason)).not.toContain(
		"this import does not know the table",
	);
	for (const text of [printed(report), JSON.stringify([report, rows])])
		expect(text).not.toContain(SECRET);
}, 60_000);

test("a second run changes nothing", async () => {
	const { target, run } = await databases();
	await run();
	const before = await dump(target);
	const report = await run();
	expect(await dump(target)).toEqual(before);
	for (const { lines } of report.orgs)
		for (const line of lines)
			expect([line.created, line.updated], line.from).toEqual([0, 0]);
	expect(lineTo(report, "task").unchanged).toBe(31);
}, 60_000);

test("Kaneo's later work comes across, and nobody's work here is lost", async () => {
	const { source, target, run } = await databases();
	await run();
	await source`UPDATE task SET title = 'New in Kaneo' WHERE id IN ('a1-1', 'a1-9', 'a1-10')`;
	await source`UPDATE task SET deleted_at = now() WHERE id = 'a1-12'`;
	await source`INSERT INTO task (id, board_id, number, title, status, column_id) VALUES
		('a1-26', 'a1', 26, 'Later', 'to-do', 'a1-to-do'), ('a1-27', 'a1', 27, 'Also later', 'to-do', 'a1-to-do')`;
	await source`INSERT INTO activity (id, task_id, type, user_id, content) VALUES
		('a-c7', 'a1-11', 'comment', 'u1', 'On a ticket that was deleted here')`;
	await source`INSERT INTO label (id, name, color, task_id, organization_id) VALUES
		('a-l7', 'made here', 'red', 'a1-1', 'ka')`;
	await source`UPDATE "column" SET name = 'Doing' WHERE id = 'a1-to-do'`;
	await source`INSERT INTO board (id, organization_id, slug, name) VALUES ('a5', 'ka', '', 'No key')`;
	await source`INSERT INTO task (id, board_id, number, title) VALUES ('a5-1', 'a5', 1, 'No key')`;

	await target`UPDATE ticket SET title = 'New here' WHERE id IN ('a1-9', 'a1-13')`;
	await target`DELETE FROM ticket WHERE id = 'a1-11'`;
	await target`UPDATE status SET name = 'Doing' WHERE id = 'a1-done'`;
	await target`INSERT INTO label (id, org_id, name, created_by) VALUES ('own', 'org-a', 'made here', 'person-1')`;
	await target`INSERT INTO ticket (id, org_id, board_id, status_id, key, number, title, created_by)
		VALUES ('own', 'org-a', 'a1', 'a1-to-do', 'ENG', 27, 'Made here', 'person-1')`;

	const report = await run();
	expect(report.orgs[0].error).toBeUndefined();
	const titles = Object.fromEntries(
		(await target`SELECT id, title FROM ticket WHERE org_id = 'org-a'`).map(
			({ id, title }) => [id, title],
		),
	);
	expect(titles).toMatchObject({
		"a1-1": "New in Kaneo",
		"a1-9": "New here",
		"a1-10": "New in Kaneo",
		"a1-12": "ENG ticket 12",
		"a1-13": "New here",
		"a1-26": "Later",
		own: "Made here",
	});
	expect(titles).not.toHaveProperty("a1-11");
	expect(titles).not.toHaveProperty("a1-27");
	const task = lineTo(report, "task");
	expect(counts(task)).toEqual([37, 2, 2, 25, 8]);
	expect(lineTo(report, "board").notes).toMatchObject({
		"had no key: it is NONE": ["a5"],
	});
	expect(task.why).toEqual({
		"is in Kaneo's trash": ["ENG-12", "ENG-4"],
		"its board did not come across": ["HUSH-1", "HUSH-2"],
		"changed here and in Kaneo: kept as it is here, without Kaneo's change": [
			"ENG-9",
		],
		"changed here since the last import: kept as it is here": ["ENG-13"],
		"deleted here since the last import": ["ENG-11"],
		"another row here has its place already": ["ENG-27"],
	});
	expect(task.notes).toMatchObject({
		"came with an earlier run and not with this one: it stays here": ["a1-12"],
	});
	expect(lineTo(report, "activity (comments)").why).toMatchObject({
		"its ticket did not come across": ["a-c6", "a-hush-c", "a-c7"],
	});
	const [name] = await target`SELECT name FROM status WHERE id = 'a1-to-do'`;
	expect(name.name).toBe("Doing (2)");
	const [link] =
		await target`SELECT label_id FROM ticket_label WHERE import_source = 'a-l7'`;
	expect(link.label_id).toBe("own");

	// And a run after that one has nothing left to do.
	const before = await dump(target);
	await run();
	expect(await dump(target)).toEqual(before);
}, 60_000);

test("a person who is on a later map gets what was kept for them", async () => {
	const { source, target, run } = await databases();
	const users = new Map([["u1", "person-1"]]);
	await importKaneo({ source, target, map: { ...MAP, users } });
	const who = async () => [
		...(await target`SELECT assignee_principal_id AS who FROM ticket WHERE id = 'a1-1'
			UNION ALL SELECT principal_id FROM subscriber WHERE import_source = 'a-f1'`),
	];
	expect(await who()).toEqual([{ who: "kaneo:u2" }]);
	const report = await run();
	expect(await who()).toEqual([{ who: "person-2" }, { who: "person-2" }]);
	expect(counts(lineTo(report, "task"))).toEqual([34, 0, 1, 30, 3]);
	expect(report.orgs[0].strangers).toEqual({ u3: 7 });
}, 60_000);

test("an id that is taken gets a new one, and what points at it follows", async () => {
	const { target, run } = await databases();
	await target`INSERT INTO board (id, org_id, name, created_by, ticket_key) VALUES ('a1', 'org-x', 'Taken', 'x', 'X')`;
	const report = await run();
	expect(report.orgs[0].error).toBeUndefined();
	const made = await target`SELECT id FROM board WHERE import_source = 'a1'`;
	expect(made).toHaveLength(1);
	const [board] = made;
	expect(board.id).not.toBe("a1");
	const [ticket] = await target`SELECT board_id FROM ticket WHERE id = 'a1-1'`;
	expect(ticket.board_id).toBe(board.id);
	expect(lineTo(report, "board").notes).toMatchObject({
		"its id is taken here, or cannot be in an address: it has a new one": [
			"a1",
		],
	});
}, 60_000);

test("what the organization does not see in Kaneo stays out", async () => {
	const { source, target, run } = await databases();
	await source`UPDATE board SET org_privilege = 'view' WHERE id = 'a2'`;
	// Here a board is hidden unless it says otherwise.
	await source`UPDATE organization SET default_resource_privilege = 'none' WHERE id = 'kb'`;
	await source`INSERT INTO board (id, organization_id, slug, name, org_privilege) VALUES ('b2', 'kb', 'SEE', 'Seen', 'edit')`;
	const first = await run();
	expect(first.orgs.map(({ error }) => error)).toEqual([undefined, undefined]);
	const rows = await dump(target);
	expect(JSON.stringify(rows)).not.toMatch(/hush/i);
	const hidden =
		"hidden from the organization in Kaneo: open it there and run again, or wait until Stellarc has permissions per board";
	const limit = (may: string) =>
		`everybody in the organization had "${may}" in Kaneo, and has no such limit here`;
	expect(lineTo(first, "board").why).toEqual({
		[hidden]: ["Hush board (a-hush)"],
	});
	expect(lineTo(first, "project").why).toEqual({
		[hidden]: ["Hush project (a-hush-p)"],
	});
	expect(lineTo(first, "board").notes[limit("view")]).toEqual(["a2"]);
	expect(lineTo(first, "board", 1).why).toEqual({
		[hidden]: ["Engineering (b1)"],
	});
	expect(lineTo(first, "board", 1).notes[limit("edit")]).toEqual(["b2"]);
	const ofBeta = Object.values(rows)
		.flat()
		.filter((row) => row.org_id === "org-b");
	expect(ofBeta.map((row) => row.id)).toEqual(["b2"]);
	const said = async () =>
		(
			await target`SELECT payload FROM activity WHERE id IN ('a-e5', 'a-e6') ORDER BY id`
		).map(({ payload }) => payload);
	const without = [
		{ toBoardId: "a1", toBoardName: "Engineering", newStatus: "to-do" },
		{ as: "blocks" },
	];
	expect(await said()).toEqual(without);
	expect(lineTo(first, "activity").notes).toMatchObject({
		"named a hidden board: that is left out": ["a-e5", "a-e6"],
	});

	// It is opened there, and all of it comes.
	const set = async (may: string | null) => {
		await source`UPDATE board SET org_privilege = ${may} WHERE id = 'a-hush'`;
		await source`UPDATE project SET org_privilege = ${may} WHERE id = 'a-hush-p'`;
	};
	await set(null);
	expect(counts(lineTo(await run(), "task"))).toEqual([34, 2, 1, 30, 1]);
	expect((await said())[0].fromBoardName).toBe("Hush board");

	// Hidden once more, and people go on there: nothing of that gets out.
	await set("none");
	await source.unsafe(`
		UPDATE board SET name = 'Hush too', last_task_number = 9 WHERE id = 'a-hush';
		UPDATE project SET name = 'Hush too' WHERE id = 'a-hush-p';
		UPDATE task SET title = 'Hush too' WHERE id = 'a-hush-1';
		UPDATE task SET board_id = 'a-hush', number = 4, title = 'Hush too', column_id = 'a-hush-to-do' WHERE id = 'a1-11';
		INSERT INTO task (id, board_id, number, title, status) VALUES ('a-hush-3', 'a-hush', 3, 'Hush', 'triage');
		INSERT INTO "column" (id, board_id, name, slug, position) VALUES ('a-hush-new', 'a-hush', 'Hush', 'new', 5);
		INSERT INTO milestone (id, board_id, name) VALUES ('a-hush-m2', 'a-hush', 'Hush');
		INSERT INTO task_relation (id, source_task_id, target_task_id, relation_type) VALUES ('a-hush-r2', 'a1-2', 'a-hush-1', 'blocks');
		INSERT INTO label (id, name, color, task_id, organization_id) VALUES ('a-hush-l3', 'hush too', 'red', 'a-hush-1', 'ka'),
			('a-hush-l4', 'ui', 'red', 'a-hush-1', 'ka');
		INSERT INTO activity (id, task_id, type, user_id, content) VALUES ('a-hush-c2', 'a-hush-1', 'comment', 'u1', 'Hush'),
			('a-hush-e2', 'a1-11', 'title_changed', 'u1', NULL);
		INSERT INTO task_follower (id, task_id, user_id) VALUES ('a-hush-f2', 'a-hush-1', 'u1');
		INSERT INTO project_board (id, organization_id, project_id, board_id, relationship, rank, created_by) VALUES
			('a-hush-pb3', 'ka', 'a-hush-p', 'a2', 'deliverable', 4, 'u1');
		INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, privilege) VALUES
			('a-hush-g3', 'ka', 'board', 'a-hush', 'u1', 'view');
	`);
	// All but what is said below of the open ticket that came from there.
	const rest = async () => {
		const {
			activity,
			identity_import: _,
			ticket,
			...others
		} = await dump(target);
		return {
			...others,
			ticket: ticket.filter(({ id }) => id !== "a1-10"),
			activity: activity.filter(({ ticket_id }) => ticket_id !== "a1-10"),
		};
	};
	const before = await rest();
	const last = await run();
	expect(last.orgs[0].error).toBeUndefined();
	expect(await rest()).toEqual(before);
	expect(await said()).toEqual(without);
	const [{ milestone_id: milestone }] =
		await target`SELECT milestone_id FROM ticket WHERE id = 'a1-10'`;
	expect(milestone).toBeNull();
	const still =
		"HIDDEN IN KANEO SINCE AN EARLIER RUN, AND STILL OPEN TO THE WHOLE ORGANIZATION HERE. Nothing new of it came across";
	expect(lineTo(last, "board").notes[still]).toEqual(["a-hush"]);
	expect(lineTo(last, "project").notes[still]).toEqual(["a-hush-p"]);
	expect(lineTo(last, "task").notes[still].sort()).toEqual([
		"a-hush-1",
		"a-hush-2",
		"a1-11",
	]);
	expect(printed(last)).toContain(`${still}: a-hush\n`);
}, 60_000);

test("a failure in the middle of an org leaves nothing of it", async () => {
	const { target, run } = await databases();
	await target.unsafe(`CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RAISE EXCEPTION 'the disk is full'; END $$;
		CREATE TRIGGER fail BEFORE INSERT ON comment FOR EACH ROW
			WHEN (NEW.org_id = 'org-a') EXECUTE FUNCTION fail()`);
	const report = await run();
	expect(report.orgs.map(({ error }) => error)).toEqual([
		"the disk is full",
		undefined,
	]);
	const rows = await dump(target);
	const orgs = Object.entries(rows).flatMap(([name, all]) =>
		all.map((row) => `${name} ${row.org_id ?? row.source_id}`),
	);
	expect(orgs.filter((row) => row.endsWith("org-a"))).toEqual([]);
	expect(rows.ticket).toHaveLength(8);
	expect(printed(report)).toContain(
		"FAILED, and nothing of it came across: the disk is full",
	);
}, 60_000);

test("a dry run tells the same and writes nothing", async () => {
	const { target, run } = await databases();
	const before = await dump(target);
	const dry = await run({ dryRun: true });
	expect(await dump(target)).toEqual(before);
	expect(Object.values(before).flat()).toEqual([]);
	expect({ ...(await run()), dryRun: true }).toEqual(dry);
}, 60_000);

test("Kaneo refuses a write on the connection that the import reads with", async () => {
	const { n, source, target, run } = await databases();
	// The import itself asks for the boards, and with that for a write.
	await source.unsafe(`CREATE TABLE written (at timestamptz);
		CREATE FUNCTION write() RETURNS boolean LANGUAGE plpgsql VOLATILE AS
			$$ BEGIN INSERT INTO written VALUES (now()); RETURN true; END $$;
		ALTER TABLE resource_grant ENABLE ROW LEVEL SECURITY;
		CREATE POLICY read ON resource_grant USING (write());
		CREATE ROLE reader LOGIN;
		GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader;
		GRANT INSERT ON written TO reader`);
	const reader = postgres({
		host: socket,
		username: "reader",
		database: `kaneo_${n}`,
		max: 1,
	});
	open.push(reader);
	// The role may write there: only the import's own transaction says no.
	expect(await reader`SELECT id FROM resource_grant`).toHaveLength(8);
	expect(await source`SELECT at FROM written`).toHaveLength(8);
	const report = await importKaneo({ source: reader, target, map: MAP });
	expect(report.orgs[0].error).toMatch(/read-only transaction/);
	expect(await source`SELECT at FROM written`).toHaveLength(8);
	expect((await run()).orgs[0].error).toBeUndefined();
}, 60_000);

test("a Kaneo that goes on working is read as it was at one moment", async () => {
	const { source, target, run } = await databases();
	let going: Promise<Report> | undefined;
	await target.begin(async (tx) => {
		await tx`LOCK TABLE board`;
		going = run();
		// It has read and wants to write the first org.
		for (;;) {
			const [{ waits }] =
				await tx`SELECT count(*)::int AS waits FROM pg_locks WHERE NOT granted`;
			if (waits) break;
			await Bun.sleep(20);
		}
		await source`INSERT INTO board (id, organization_id, slug, name) VALUES ('b9', 'kb', 'NEW', 'Too late')`;
	});
	const report = await going;
	expect(report && lineTo(report, "board", 1).read).toBe(1);
}, 60_000);

test("no row of one org ends up in another", async () => {
	const { target, run } = await databases();
	await run({ org: "beta" });
	const beta = await dump(target);
	expect(beta.board.map(({ id }) => id)).toEqual(["b1"]);
	const report = await run();
	expect(report.orgs.map(({ error }) => error)).toEqual([undefined, undefined]);
	const rows = await dump(target);
	for (const name of STELLARC_DOMAIN_TABLES)
		for (const row of rows[name]) {
			const source = String(name === "label" ? row.id : row.import_source);
			expect(`${name} ${source} ${row.org_id}`).toBe(
				`${name} ${source} org-${source[0]}`,
			);
		}
	// A relation, a milestone and a label that lead into the other org.
	expect(lineTo(report, "task_relation", 0).why).toEqual({
		"one of its tickets did not come across": ["a-hush-r", "a-r4", "x-r5"],
	});
	expect(lineTo(report, "task_relation", 1).why).toEqual({
		"one of its tickets did not come across": ["x-r5"],
	});
	expect(lineTo(report, "task", 1).notes).toMatchObject({
		"its milestone did not come across": ["BET-1"],
	});
	expect(rows.ticket_label.map((row) => row.import_source)).not.toContain(
		"a-l5",
	);
}, 60_000);

test("the tracker's API lists an imported org and goes on from it", async () => {
	const { source, target, run } = await databases();
	// Longer than a request may be, a key that no request may give, a year that no
	// day here has, and an id that is in no address.
	await source`UPDATE board SET slug = 'my-ops', name = ${"n".repeat(300)} WHERE id = 'a2'`;
	await source`UPDATE "column" SET name = ${"n".repeat(300)} WHERE id = 'a2-done'`;
	await source`UPDATE task SET title = ${"t".repeat(900)}, description = ${"d".repeat(60_000)},
		assignee_id = 'u3', due_date = '20226-05-01' WHERE id = 'a2-1'`;
	await source`UPDATE task SET title = '  ' WHERE id = 'a2-2'`;
	await source`UPDATE task SET id = 'a:2 3' WHERE id = 'a2-3'`;
	await source`UPDATE activity SET content = ${"c".repeat(60_000)} WHERE id = 'a-c2'`;
	await source`INSERT INTO label (id, name, color, task_id, organization_id) VALUES
		('a-l8', ${"l".repeat(300)}, 'red', 'a2-1', 'ka')`;
	await source`INSERT INTO task (id, board_id, number, title, status)
		SELECT 'a3-' || n, 'a3', n, 'Many', 'done' FROM generate_series(5, 230) n`;
	const report = await run();
	expect(report.orgs[0].error).toBeUndefined();

	const web = foundationHandler(target, new ShapeEngine(target), () => ({
		principal: "person-1",
		signIn: "one",
	}));
	const params = { org: "org-a" };
	const ask = <A, E>(
		work: (
			client: HttpApiClient.ForApi<typeof TrackerApi>,
		) => Effect.Effect<A, E>,
	) =>
		Effect.runPromise(
			HttpApiClient.make(TrackerApi, { baseUrl: "https://kernel.test" }).pipe(
				Effect.flatMap(work),
				Effect.provide(FetchHttpClient.layer),
				Effect.provideService(FetchHttpClient.Fetch, ((input, init) =>
					web.handler(new Request(input, init))) as typeof fetch),
			),
		);
	const statusesOf = (board: string) =>
		ask((client) => client.statuses.list({ params: { ...params, board } }));
	try {
		const { boards } = await ask((client) => client.boards.list({ params }));
		expect(boards.map(({ id, prefix }) => [id, prefix])).toEqual([
			["a1", "ENG"],
			["a2", "my-ops"],
			["a3", "OLD"],
			["a4", "NIL"],
		]);
		const seen: Record<string, number> = {};
		for (const { id: board, prefix } of boards) {
			const { statuses } = await statusesOf(board);
			let next: string | null | undefined;
			do {
				const page = await ask((client) =>
					client.tickets.list({
						params: { ...params, board },
						query: next ? { cursor: next } : {},
					}),
				);
				for (const ticket of page.tickets) {
					seen[board] = (seen[board] ?? 0) + 1;
					expect(ticket.prefix).toBe(prefix);
					expect(statuses.map(({ id }) => id)).toContain(ticket.statusId);
					expect(ticket.id).toMatch(/^[\w-]+$/);
				}
				next = page.next;
			} while (next);
		}
		// All but the archived one, which is still there by its id.
		expect(seen).toEqual({ a1: 18, a2: 8, a3: 230 });
		const { ticket: old } = await ask((client) =>
			client.tickets.get({ params: { ...params, ticket: "a1-7" } }),
		);
		expect(old.archivedAt).toEqual(new Date("2026-04-01T12:00:00Z"));
		const { comments } = await ask((client) =>
			client.comments.list({
				params: { ...params, ticket: "a1-1" },
				query: {},
			}),
		);
		expect(comments.map(({ body }) => body.length)).toContain(60_000);
		const { labels } = await ask((client) => client.labels.list({ params }));
		expect(labels).toHaveLength(3);
		const { ticket: long } = await ask((client) =>
			client.tickets.get({ params: { ...params, ticket: "a2-1" } }),
		);
		expect(long).toMatchObject({ assigneeId: "kaneo:u3", dueDate: null });
		expect([long.title.length, long.description.length]).toEqual([900, 60_000]);

		// Numbers go on after Kaneo's last, also where that ticket is gone.
		const made: [string, number][] = [];
		for (const { id: board } of boards) {
			const { statuses } = await statusesOf(board);
			const { ticket } = await ask((client) =>
				client.tickets.create({
					params: { ...params, board },
					payload: { title: "Made here", statusId: statuses[0].id },
				}),
			);
			made.push([ticket.prefix, ticket.number]);
		}
		expect(made).toEqual([
			["ENG", 26],
			["my-ops", 9],
			["OLD", 231],
			["NIL", 4],
		]);

		// One ticket goes to a status that Kaneo had in no table. That numbers its
		// column again, and is a change of this ticket only.
		const planned = (await statusesOf("a1")).statuses.at(-1);
		expect(planned?.name).toBe("Planned");
		await ask((client) =>
			client.tickets.move({
				params: { ...params, ticket: "a1-9" },
				payload: { statusId: planned?.id ?? "", position: 0 },
			}),
		);
		await ask((client) =>
			client.tickets.move({
				params: { ...params, ticket: "a1-10" },
				payload: { statusId: "a1-to-do", position: 0 },
			}),
		);
		const places =
			await target`SELECT id, position FROM ticket WHERE board_id = 'a1' ORDER BY id`;
		await source`UPDATE task SET title = 'New in Kaneo' WHERE id = 'a1-11'`;
		const task = lineTo(await run(), "task");
		expect([task.created, task.updated]).toEqual([0, 1]);
		expect(task.why).toEqual({
			"is in Kaneo's trash": ["ENG-4"],
			"its board did not come across": ["HUSH-1", "HUSH-2"],
			"changed here since the last import: kept as it is here": [
				"ENG-10",
				"ENG-9",
			],
		});
		expect([
			...(await target`SELECT id, position FROM ticket WHERE board_id = 'a1' ORDER BY id`),
		]).toEqual([...places]);
	} finally {
		await web.dispose();
	}
}, 60_000);

test("the import waits for a write of the tracker's API, and not in a ring", async () => {
	const { target, run } = await databases();
	await target`INSERT INTO org_event_counter (org) VALUES ('org-a')`;
	let going: Promise<Report> | undefined;
	let done = false;
	await target.begin(async (tx) => {
		await tx`SELECT 1 FROM org_event_counter WHERE org = 'org-a' FOR UPDATE`;
		going = run().finally(() => {
			done = true;
		});
		for (let waits = 0; !waits && !done; await Bun.sleep(20))
			[{ waits }] =
				await tx`SELECT count(*)::int AS waits FROM pg_locks WHERE NOT granted`;
		expect(done).toBe(false);
	});
	expect((await going)?.orgs[0].error).toBeUndefined();
}, 60_000);

test("the command takes its databases from the environment", async () => {
	const { n, target } = await databases();
	const dir = await mkdtemp(join(tmpdir(), "import-kaneo-"));
	const url = (name: string) =>
		`postgresql://stellarc_owner:pw-not-shown@localhost/${name}?host=${encodeURIComponent(socket)}`;
	const command = async (answer: unknown, args: string[], env = {}) => {
		await writeFile(join(dir, "map.json"), JSON.stringify(answer));
		const child = Bun.spawn(
			[
				process.execPath,
				join(ROOT, "apps/stellarc-api/src/import.ts"),
				...["kaneo", "--map", join(dir, "map.json"), ...args],
			],
			{
				env: {
					PATH: process.env.PATH,
					HOME: process.env.HOME,
					KANEO_DATABASE_URL: url(`kaneo_${n}`),
					DATABASE_URL: url(`stellarc_${n}`),
					...env,
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [out, err, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(out + err).not.toContain("pw-not-shown");
		expect(out + err).not.toContain(SECRET);
		return { out, err, code };
	};
	try {
		const dry = await command({ ...ANSWER, apply: false }, ["--dry-run"]);
		expect(dry).toMatchObject({ code: 0, err: "" });
		expect(dry.out).toStartWith("DRY RUN: nothing was written.");
		expect(await target`SELECT id FROM board`).toHaveLength(0);

		const wrong = await command({ ...ANSWER, apply: false }, []);
		expect(wrong).toMatchObject({
			code: 1,
			err: "error: The map is of an import that was not applied\n",
		});
		const other = await command(ANSWER, [], { DATABASE_URL: "pw-not-shown" });
		expect(other.err).toBe("error: DATABASE_URL is not a PostgreSQL URL\n");
		const none = await command(ANSWER, ["--org", "nobody"]);
		expect(none.err).toBe("error: Kaneo has no organization nobody\n");

		const one = await command(ANSWER, ["--org", "acme"]);
		expect(one).toMatchObject({ code: 0, err: "" });
		expect(one.out).toMatch(/task -> ticket +34 +31 +0 +0 +3\n/);
		const boards = await target`SELECT DISTINCT org_id FROM board`;
		expect(boards.map((row) => row.org_id)).toEqual(["org-a"]);
	} finally {
		await rm(dir, { recursive: true });
	}
}, 60_000);
