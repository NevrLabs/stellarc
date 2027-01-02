import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Pool } from "pg";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { foundationHandler } from "../../apps/stellarc-api/src/http";
import {
	importKaneo,
	type Line,
	printed,
	type Report,
	readMap,
	said,
} from "../../apps/stellarc-api/src/import-kaneo";
import type { Source } from "../../apps/stellarc-api/src/import-kaneo-files";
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
		{ kind: "user", ext: "u4", id: "person-4" },
	],
};
const MAP = readMap(JSON.stringify(ANSWER), false);

const SEED = `
INSERT INTO "user" (id, name, email) VALUES ('u1', 'One', '1@x.test'),
	('u2', 'Two', '2@x.test'), ('u3', 'Not on the map', '3@x.test'), ('u4', 'Has left', '4@x.test');
INSERT INTO organization (id, name, slug, created_at, ai_provider_api_key) VALUES
	('ka', 'Acme', 'acme', now(), '${SECRET}'), ('kb', 'Beta', 'beta', now(), NULL),
	('kc', 'Not on the map', 'lost', now(), NULL);
INSERT INTO organization_member (id, organization_id, user_id, joined_at)
	SELECT o.id || u.id, o.id, u.id, now() FROM organization o, "user" u WHERE u.id <> 'u4';
INSERT INTO team (id, name, organization_id, created_at) VALUES ('a-team', 'T', 'ka', now());
INSERT INTO board (id, organization_id, slug, name, description, created_at, archived_at,
	last_task_number, org_privilege) VALUES
	('a1', 'ka', 'ENG', 'Engineering', 'What we build', '2026-01-01 08:00:00.123456', NULL, 25, NULL),
	('a2', 'ka', 'ops', 'Engineering', NULL, '2026-01-02', NULL, 5, NULL),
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
UPDATE task SET start_date = '2026-11-04 12:00', due_date = '2026-11-05 11:00' WHERE id = 'a1-16';
UPDATE task SET status = 'planned', column_id = 'a1-done' WHERE id = 'a1-12';
UPDATE task SET status = 'of-old', column_id = 'a1-done' WHERE id = 'a1-14';
UPDATE task SET number = 12, deleted_at = now() WHERE id = 'b1-8';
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
	('a-e7', 'a1-15', 'create', 'u2', NULL, NULL, '2026-03-01', '2026-03-01'),
	('a-e8', 'a1-11', 'moved', 'u1', NULL, '{"fromBoardId": "c1", "fromBoardName": "Lost", "toProjectId": "a1",
		"toProjectName": "Engineering", "oldStatus": "of-lost", "newStatus": "to-do"}', '2026-03-02', '2026-03-02'),
	('a-e9', 'a1-11', 'moved', 'u1', NULL, '{"oldStatus": "of-somewhere", "newStatus": "to-do"}', '2026-03-03', '2026-03-03'),
	('a-hush-e', 'a-hush-1', 'created', 'u1', NULL, '{}', '2026-03-01', '2026-03-01'),
	('a-hush-c', 'a-hush-1', 'comment', 'u1', 'Hush', NULL, '2026-03-05', '2026-03-05'),
	('a-c1', 'a1-1', 'comment', 'u1', 'Hello <kaneo-mention id="u3">T</kaneo-mention>', NULL, '2026-03-04 01:02:03.000004', '2026-03-05'),
	('a-c2', 'a1-1', 'comment', 'u3', 'From somebody not on the map', NULL, '2026-03-05', '2026-03-05'),
	('a-c3', 'a1-1', 'comment', NULL, 'From a deleted person', '{"from": "mail"}', '2026-03-05', '2026-03-05'),
	('a-c5', 'a1-1', 'comment', 'u1', '', NULL, '2026-03-05', '2026-03-05'),
	('a-c6', 'a1-4', 'comment', 'u1', 'On a deleted ticket', NULL, '2026-03-05', '2026-03-05'),
	('b-c1', 'b1-1', 'comment', 'u2', 'Beta', NULL, '2026-03-05', '2026-03-05');
INSERT INTO activity (id, task_id, type, content, external_user_name, external_source, external_url) VALUES
	('a-c4', 'a1-1', 'comment', 'From GitHub', 'octocat', 'github', 'https://github.test/1');
INSERT INTO task_follower (id, task_id, user_id, created_at) VALUES ('a-f1', 'a1-1', 'u2', '2026-03-06'),
	('a-f2', 'a1-1', 'u3', '2026-03-06'), ('a-f3', 'a1-1', 'u4', '2026-03-06'), ('b-f1', 'b1-1', 'u1', '2026-03-06'),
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
	('a-g7', 'ka', 'board', 'a1', 'u4', NULL, 'manage', '2026-03-09'), ('a-hush-g1', 'ka', 'board', 'a-hush', 'u2', NULL, 'view', '2026-03-09'), ('a-hush-g2', 'ka', 'project', 'a-hush-p', 'u2', NULL, 'view', '2026-03-09');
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
	const run = (more: { org?: string; dryRun?: boolean; files?: Source } = {}) =>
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
		"org_event_counter",
	])
		all[table] = (
			await target.unsafe(
				`SELECT to_jsonb(t) AS row, xmin::text FROM "${table}" t ORDER BY to_jsonb(t)::text`,
			)
		).map(({ row, xmin }) => ({ ...row, xmin }));
	return all;
}
/** The same without what differs from run to run: who wrote it, and the ids that
 * are made up. */
async function plain(target: Sql) {
	const rows: Record<string, string[]> = {};
	for (const [table, all] of Object.entries(await dump(target)))
		rows[table] = all
			.map(({ xmin: _, ...row }) =>
				JSON.stringify(row).replace(
					/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g,
					"new",
				),
			)
			.sort();
	return rows;
}
/** All that is there of one org, its record and its counter too. */
const ofA = (all: Awaited<ReturnType<typeof dump>>) =>
	Object.values(all)
		.flat()
		.filter((row) => [row.org_id, row.org, row.digest].includes("org-a"));
/** The tracker's API as somebody of the org uses it. */
function api(target: Sql) {
	const web = foundationHandler(target, new ShapeEngine(target), () => ({
		principal: "person-1",
		signIn: "one",
	}));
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
	return { ask, web };
}
/** Until so many wait for a lock. */
async function waiting(sql: Sql | TransactionSql, many: number) {
	for (let waits = 0; waits < many; await Bun.sleep(20))
		[{ waits }] =
			await sql`SELECT count(*)::int AS waits FROM pg_locks WHERE NOT granted`;
}
const lineTo = (report: Report, from: string, org = 0) =>
	report.orgs[org].lines.find((line) => line.from === from) as Line;
const counts = ({ read, created, leftOut }: Line) => [read, created, leftOut];
const table = (report: Report, org = 0) =>
	Object.fromEntries(
		report.orgs[org].lines.map((line) => [line.from, counts(line)]),
	);

test("what has a place here comes across, and the rest is counted and named", async () => {
	const { target, run } = await databases();
	const report = await run();
	expect(report.orgs.map(({ error }) => error)).toEqual([undefined, undefined]);
	//                                 read, created, left out
	expect(table(report)).toEqual({
		board: [5, 4, 1],
		column: [13, 11, 2],
		"task.status": [2, 1, 1],
		milestone: [3, 2, 1],
		task: [34, 31, 3],
		task_relation: [6, 3, 3],
		label: [8, 2, 6],
		"label (on a ticket)": [7, 3, 4],
		project: [2, 1, 1],
		project_board: [3, 1, 2],
		"activity (comments)": [7, 4, 3],
		activity: [10, 9, 1],
		task_follower: [4, 1, 3],
		resource_grant: [9, 2, 7],
		asset: [0, 0, 0],
	});
	expect(table(report, 1)).toMatchObject({
		board: [1, 1, 0],
		task: [8, 7, 1],
		task_relation: [2, 1, 1],
	});
	const rows = await dump(target);
	expect(
		Object.fromEntries(
			Object.entries(rows).map(([name, all]) => [name, all.length]),
		),
	).toEqual({
		board: 5,
		status: 14,
		ticket: 38,
		ticket_relation: 4,
		label: 3,
		ticket_label: 4,
		milestone: 2,
		project: 2,
		project_board: 1,
		comment: 5,
		activity: 9,
		subscriber: 2,
		grant: 2,
		file: 0,
		identity_import: 2,
		ticket_number: 5,
		org_event_counter: 2,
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
		finished: false,
	});
	expect(one("status", "a1-done").finished).toBe(true);
	expect(one("status", "a1:planned").finished).toBe(false);
	expect(lineTo(report, "column").noHome).not.toHaveProperty("is_final");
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
		position: 0,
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
	// Where its status says, and in its column only if no status is called that.
	expect(one("ticket", "a1-8").status_id).toBe("a1-to-do");
	expect(one("ticket", "a1-12").status_id).toBe(one("status", "a1:planned").id);
	expect(one("ticket", "a1-14").status_id).toBe("a1-done");
	expect(one("ticket", "a1-15").created_by).toBe("person-2");
	// The 5th in Samoa, or the 6th in Auckland: the row does not say which.
	expect(one("ticket", "a1-16")).toMatchObject({
		start_date: "2026-11-05",
		due_date: "2026-11-05",
	});
	// The highest number there is, also in the trash, where a counter is behind.
	expect(rows.ticket_number.map(({ key, last }) => [key, last])).toEqual([
		["BET", 12],
		["ENG", 25],
		["NIL", 3],
		["OLD", 4],
		["OPS", 8],
	]);
	expect([one("board", "a2").ticket_key, one("ticket", "a2-1").key]).toEqual([
		"OPS",
		"OPS",
	]);
	// A move names a board only if it is here, and Kaneo often does not say.
	expect(one("activity", "a-e8").payload).toEqual({
		toProjectId: "a1",
		toProjectName: "Engineering",
		newStatus: "to-do",
	});
	expect(one("activity", "a-e9").payload).toEqual({});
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
		"a date may be a day early, if it was picked in UTC+13 or +14": ["ENG-16"],
		"its column is not that of its status: it is where Kaneo shows it": [
			"ENG-12 (planned)",
			"ENG-8 (to-do)",
		],
		"its status is not known: it is in its column": ["ENG-14 (of-old)"],
	});
	expect(task.noHome).toEqual({ deleted_by: 1 });
	expect(lineTo(report, "project").noHome).toMatchObject({
		success_criteria: 1,
	});
	expect(lineTo(report, "label").notes).toEqual({
		"had another colour than the label that stands for its name": [
			"bug (a-l1, gray)",
		],
	});
	expect(lineTo(report, "board").notes).toEqual({
		"had a name that is taken: a number was added": ["Engineering (2) (a2)"],
	});
	expect(lineTo(report, "activity (comments)").noHome).toEqual({
		event_data: 1,
	});
	expect(lineTo(report, "task_follower").why).toMatchObject({
		"is of a person who is not in the organization": ["a-f3"],
	});
	expect(lineTo(report, "activity").notes).toEqual({
		"named a board or ticket that did not come across: that is left out": [
			"a-e5",
			"a-e6",
			"a-e8",
			"a-e9",
		],
	});
	expect(lineTo(report, "resource_grant").why).toEqual({
		"is a team's: grants here are a person's": ["a-g2"],
		"is on a repo: no table for it here yet": ["a-g3"],
		"is of a person who is not on the map": ["a-g5"],
		"is of a person who is not in the organization": ["a-g7"],
		"its board did not come across": ["a-g6", "a-hush-g1"],
		"its project did not come across": ["a-hush-g2"],
	});
	expect(report.missing).toEqual([
		{
			ext: "kc",
			name: "Not on the map",
			slug: "lost",
			boards: 1,
			tickets: 1,
		},
	]);
	const left = Object.fromEntries(
		report.tables.map(({ table: name, rows: n }) => [name, n]),
	);
	expect(left).toMatchObject({ time_entry: 1, integration: 1, user: 4 });
	expect(report.tables.map(({ reason }) => reason)).not.toContain(
		"this import does not know the table",
	);
	// By this name a wrong map is seen in the dry run.
	expect(printed(report)).toContain("Organization Acme (acme, ka), here org-a");
	for (const text of [printed(report), JSON.stringify([report, rows])])
		expect(text).not.toContain(SECRET);
}, 60_000);

test("a status is finished if Kaneo says so, whatever it is called", async () => {
	const { source, target, run } = await databases();
	await source`UPDATE "column" SET name = 'Shipped' WHERE id = 'a1-done'`;
	await source`UPDATE "column" SET is_final = false WHERE id = 'a2-done'`;
	// Without a column, Kaneo goes by the status itself.
	await source`DELETE FROM "column" WHERE id = 'a3-done'`;
	for (const [id, status] of [
		["a1-10", "canceled"],
		["a1-11", "duplicate"],
		["a1-13", "triage"],
		["a3-1", "done"],
	])
		await source`UPDATE task SET status = ${status}, column_id = NULL WHERE id = ${id}`;
	const report = await run();
	const finished = await target`SELECT board_id || ' ' || name AS at FROM status
		WHERE finished AND org_id = 'org-a' ORDER BY at`;
	expect(finished.map(({ at }) => at)).toEqual([
		"a1 Canceled",
		"a1 Duplicate",
		"a1 Shipped",
		"a3 Done",
		"a4 Done",
	]);
	expect(printed(report)).toContain(
		"    2 finished, as in Kaneo: ENG Shipped, NIL Done\n",
	);
	expect(lineTo(report, "task.status").notes).toEqual({
		"finished, as in Kaneo": ["ENG Canceled", "ENG Duplicate", "OLD Done"],
	});

	// Somebody changes their mind there, and imports again.
	await source`UPDATE "column" SET is_final = NOT is_final WHERE id IN ('a1-done', 'a1-progress')`;
	await run();
	expect([
		...(await target`SELECT name FROM status
			WHERE finished AND board_id = 'a1' ORDER BY name`),
	]).toEqual([
		{ name: "Canceled" },
		{ name: "Duplicate" },
		{ name: "In Progress" },
	]);
}, 60_000);

test("the rows of Kaneo's data tables are counted, and must be readable", async () => {
	const { n, source, target, run } = await databases();
	// As a later Kaneo keeps them.
	await source.unsafe(`CREATE SCHEMA kaneo_tables;
		CREATE TABLE kaneo_tables.t_one (id text); INSERT INTO kaneo_tables.t_one VALUES ('1'), ('2');
		CREATE TABLE kaneo_tables."l_odd ""one" (id text);
		CREATE ROLE counter LOGIN;
		GRANT SELECT ON ALL TABLES IN SCHEMA public TO counter;
		GRANT SELECT ON kaneo_tables.t_one TO counter`);
	const report = await run();
	const reason = "of the data tables: later (phase 2)";
	expect(
		report.tables.filter(({ table: name }) => name.startsWith("kaneo_tables.")),
	).toEqual([
		{ table: 'kaneo_tables.l_odd "one', rows: 0, reason },
		{ table: "kaneo_tables.t_one", rows: 2, reason },
	]);
	expect(printed(report)).toMatch(/ {2}kaneo_tables\.t_one +2 {2}of the data/);

	const before = await dump(target);
	const counter = postgres({
		host: socket,
		username: "counter",
		database: `kaneo_${n}`,
		max: 1,
	});
	open.push(counter);
	const refused = (names: string) =>
		expect(importKaneo({ source: counter, target, map: MAP })).rejects.toThrow(
			`Kaneo's ${names} cannot be read`,
		);
	await refused('kaneo_tables.l_odd "one, kaneo_tables.t_one');
	await source`GRANT USAGE ON SCHEMA kaneo_tables TO counter`;
	await refused('kaneo_tables.l_odd "one');
	expect(await dump(target)).toEqual(before);
}, 60_000);

test("a table that is only counted must be readable too", async () => {
	const { n, source, target, run } = await databases();
	await run();
	const before = await dump(target);
	expect(before.ticket.length).toBeGreaterThan(0);
	await source.unsafe(`CREATE ROLE most LOGIN;
		GRANT SELECT ON ALL TABLES IN SCHEMA public TO most;
		REVOKE SELECT ON integration FROM most`);
	const most = postgres({
		host: socket,
		username: "most",
		database: `kaneo_${n}`,
		max: 1,
	});
	open.push(most);
	const refused = (names: string) =>
		expect(importKaneo({ source: most, target, map: MAP })).rejects.toThrow(
			`Kaneo's ${names} cannot be read`,
		);
	await refused("integration");
	// Some of its columns, or another right than to read it, is not enough.
	await source.unsafe(`GRANT SELECT (id) ON integration TO most;
		REVOKE SELECT ON time_entry FROM most; GRANT INSERT ON time_entry TO most`);
	await refused("integration, time_entry");
	await source`GRANT SELECT ON integration, time_entry TO most`;

	// Nor is it if rows are hidden from the login: they would be gone here.
	await source.unsafe(`ALTER TABLE activity ENABLE ROW LEVEL SECURITY;
		CREATE POLICY quiet ON activity USING (type <> 'comment')`);
	await refused("activity");
	await expect(
		importKaneo({ source: most, target, map: MAP, dryRun: true }),
	).rejects.toThrow("Kaneo's activity cannot be read");
	expect(await dump(target)).toEqual(before);

	await source`ALTER TABLE activity DISABLE ROW LEVEL SECURITY`;
	const report = await importKaneo({ source: most, target, map: MAP });
	expect(report.orgs.map(({ error }) => error)).toEqual([undefined, undefined]);
}, 60_000);

test("every table is counted once, by its schema", async () => {
	const { source, run } = await databases();
	await source.unsafe(`CREATE SCHEMA kaneo_tables;
		CREATE TABLE kaneo_tables.integration (id text);
		CREATE TABLE kaneo_tables.task (id text); INSERT INTO kaneo_tables.task VALUES ('1'), ('2');
		CREATE TABLE kaneo_tables.parts (id text) PARTITION BY LIST (id);
		CREATE TABLE kaneo_tables.parts_a PARTITION OF kaneo_tables.parts FOR VALUES IN ('a');
		INSERT INTO kaneo_tables.parts VALUES ('a');
		CREATE TABLE "constructor" (id text)`);
	const { tables } = await run({ dryRun: true });
	const names = tables.map(({ table: name }) => name);
	expect(new Set(names).size).toBe(names.length);
	expect(
		tables
			.filter(({ table: name }) => /^kaneo_|^integration$|^con/.test(name))
			.map(({ table: name, rows }) => [name, rows]),
	).toEqual([
		["constructor", 0],
		["integration", 1],
		["kaneo_tables.integration", 0],
		["kaneo_tables.parts", 1],
		["kaneo_tables.task", 2],
	]);
}, 60_000);

test("a later run leaves what a first one would", async () => {
	const { source, target, run } = await databases();
	await run();
	const before = await plain(target);
	// Something else than the tracker had an event, which is nobody's work in it.
	await target`INSERT INTO event (org, seq, plugin_type, actor, payload, schema_version, txid)
		VALUES ('org-a', 1, 'foundation:probe', 'person-1', '{}', 1, 1)`;
	expect((await run()).orgs.map(({ error }) => error)).toEqual([
		undefined,
		undefined,
	]);
	expect(await plain(target)).toEqual(before);

	// Changed, moved, renamed, hidden, deleted, made anew and new.
	await source.unsafe(`
		UPDATE task SET title = 'New in Kaneo', position = 30 - position WHERE id IN ('a1-1', 'a1-9', 'a1-10');
		UPDATE task SET deleted_at = now() WHERE id = 'a1-13';
		DELETE FROM activity WHERE id = 'a-c1';
		DELETE FROM label WHERE id = 'a-l1';
		DELETE FROM resource_grant WHERE id = 'a-g1';
		INSERT INTO label (id, name, color, task_id, organization_id) VALUES ('a-l9', 'bug', 'gray', 'a1-1', 'ka');
		INSERT INTO task (id, board_id, number, title, status, column_id) VALUES ('a1-26', 'a1', 26, 'Later', 'to-do', 'a1-to-do');
		UPDATE "column" SET name = 'Doing', position = 9 WHERE id = 'a1-to-do';
		UPDATE board SET slug = 'NEW' WHERE id = 'a1';
		UPDATE board SET org_privilege = 'none' WHERE id = 'a2';
		INSERT INTO board (id, organization_id, slug, name) VALUES ('a5', 'ka', '', 'No key');
		INSERT INTO task (id, board_id, number, title) VALUES ('a5-1', 'a5', 1, 'No key');
	`);
	const report = await run();
	expect(report.orgs[0].error).toBeUndefined();
	const after = await plain(target);
	expect(after).not.toEqual(before);
	const { target: fresh } = await databases();
	await importKaneo({ source, target: fresh, map: MAP });
	expect(after).toEqual(await plain(fresh));
	expect(lineTo(report, "board").notes).toMatchObject({
		"had no key: it is NONE": ["a5"],
	});
	const keys = await target`SELECT DISTINCT key FROM ticket
		JOIN board ON board.id = board_id AND key = ticket_key WHERE board_id IN ('a1', 'a5') ORDER BY key`;
	expect(keys.map(({ key }) => key)).toEqual(["NEW", "NONE"]);
}, 60_000);

test("an org that people work in is refused, and what they did stays", async () => {
	const { source, target, run } = await databases();
	await run();
	const { ask, web } = api(target);
	const params = { org: "org-a" };
	const make = () =>
		ask((client) =>
			client.tickets.create({
				params: { ...params, board: "a1" },
				payload: { title: "Made here", statusId: "a1-to-do" },
			}),
		);
	const label = { ...params, ticket: "a1-1", label: "a-l0" };
	try {
		// A number is given out and its ticket deleted, a ticket is edited, a label
		// taken off. Kaneo goes on with the same things.
		const { ticket } = await make();
		expect(ticket.number).toBe(26);
		await ask((client) =>
			client.tickets.delete({ params: { ...params, ticket: ticket.id } }),
		);
		await ask((client) =>
			client.tickets.update({
				params: { ...params, ticket: "a1-9" },
				payload: { title: "New here" },
			}),
		);
		await ask((client) => client.tickets.removeLabel({ params: label }));
		await source.unsafe(`
			UPDATE board SET slug = 'NEW' WHERE id = 'a1';
			INSERT INTO task (id, board_id, number, title, status) VALUES ('a1-26', 'a1', 26, 'Later', 'to-do');
			DELETE FROM label WHERE id = 'a-l1';
			INSERT INTO label (id, name, color, task_id, organization_id) VALUES ('a-l9', 'bug', 'gray', 'a1-1', 'ka');
			UPDATE task SET title = 'New in Kaneo' WHERE id = 'b1-1';
		`);
		const before = await dump(target);
		const report = await run();
		const [{ day }] =
			await target`SELECT (now() AT TIME ZONE 'UTC')::date::text AS day`;
		expect(report.orgs.map(({ error }) => error)).toEqual([
			`people work in it since ${day}`,
			undefined,
		]);
		const text = printed(report);
		expect(text).toStartWith("NOTHING WAS WRITTEN: a run is all or nothing.");
		for (const words of [
			`Organization Acme (acme, ka), here org-a\n  people work in it since ${day}`,
			"Organization Beta (beta, kb), here org-b\n  nothing against it, but not imported either",
			"--org <id or slug> imports one of the others alone",
		])
			expect(text).toContain(words);
		expect(await dump(target)).toEqual(before);
		// The other org has nobody at work, and can be replaced alone.
		expect((await run({ org: "beta" })).orgs[0].error).toBeUndefined();
		const [other] = await target`SELECT title FROM ticket WHERE id = 'b1-1'`;
		expect(other.title).toBe("New in Kaneo");
		expect(ofA(await dump(target))).toEqual(ofA(before));

		expect((await make()).ticket.number).toBe(27);
		const [{ keys }] =
			await target`SELECT count(DISTINCT (key, ticket_key))::int AS keys
			FROM ticket JOIN board ON board.id = board_id WHERE board_id = 'a1'`;
		expect(keys).toBe(1);
		const { ticket: bare } = await ask((client) =>
			client.tickets.get({ params: label }),
		);
		expect(bare.labelIds).not.toContain("a-l0");
	} finally {
		await web.dispose();
	}
}, 60_000);

test("an org whose only work is a saved view is refused, and the view stays", async () => {
	const { target, run } = await databases();
	await run();
	const { ask, web } = api(target);
	try {
		await ask((client) =>
			client.views.create({
				params: { org: "org-a", board: "a1" },
				payload: { name: "Mine", kind: "list", filters: [], display: {} },
			}),
		);
		const report = await run();
		expect(report.orgs.map(({ error }) => error)).toEqual([
			expect.stringMatching(/^people work in it since /),
			undefined,
		]);
		expect(await target`SELECT name FROM board_view`).toEqual([
			{ name: "Mine" },
		] as never);
	} finally {
		await web.dispose();
	}
}, 60_000);

test("what an import did not bring is never replaced", async () => {
	const swapped = {
		...MAP,
		orgs: new Map([
			["ka", "org-b"],
			["kb", "org-a"],
		]),
	};
	const refused = async (
		before: (target: Sql) => Promise<unknown>,
		map: typeof MAP,
		...errors: (string | undefined)[]
	) => {
		const { source, target } = await databases();
		await before(target);
		const rows = await dump(target);
		const report = await importKaneo({ source, target, map });
		expect(report.orgs.map(({ error }) => error)).toEqual(errors);
		expect(await dump(target)).toEqual(rows);
	};
	const first = async (target: Sql) => {
		const { source } = await databases();
		await importKaneo({ source, target, map: MAP });
	};
	const board = (target: Sql, source: string | null) =>
		target`INSERT INTO board (id, org_id, name, created_by, ticket_key, import_source)
			VALUES ('own', 'org-a', 'Own', 'x', 'X', ${source})`;
	const own = "it has a board that no import brought";
	// Rows without a record of where they are from, or without a source.
	await refused((target) => board(target, "x"), MAP, own, undefined);
	await refused(
		async (target) => {
			await first(target);
			await board(target, null);
		},
		MAP,
		own,
		undefined,
	);
	await refused(
		(target) => target`INSERT INTO ticket_number VALUES ('org-a', 'ENG', 3)`,
		MAP,
		"it has a ticket_number that no import brought",
		undefined,
	);
	// Orgs that changed places, one that has another here now, and a second
	// tracker's org.
	const not = "the map is not the one of that run";
	await refused(
		first,
		swapped,
		expect.stringContaining(not),
		expect.stringContaining(not),
	);
	const { source, target, run } = await databases();
	await run();
	const before = await dump(target);
	for (const [ext, id, error] of [
		["ka", "org-new", `an earlier run brought Kaneo's ka into org-a: ${not}`],
		["kc", "org-a", `an earlier run brought Kaneo's ka into org-a: ${not}`],
	]) {
		const map = { ...MAP, orgs: new Map([[ext, id]]) };
		const report = await importKaneo({ source, target, map, org: ext });
		expect(report.orgs.map((org) => org.error)).toEqual([error]);
		expect(await dump(target)).toEqual(before);
	}
}, 60_000);

test("of two imports at once with different maps one is refused", async () => {
	const { source, target } = await databases();
	const into = (org: string) =>
		importKaneo({
			source,
			target,
			map: { ...MAP, orgs: new Map([["ka", org]]) },
			org: "ka",
		});
	let both: Promise<Report[]> | undefined;
	// Both have begun, and neither can write yet who came into which org.
	await target.begin(async (tx) => {
		await tx`LOCK TABLE identity_import IN SHARE MODE`;
		both = Promise.all([into("org-a"), into("org-x")]);
		await waiting(tx, 2);
	});
	const errors = (await both)?.map(({ orgs }) => orgs[0].error);
	expect(errors).toHaveLength(2);
	expect(errors).toContain(undefined);
	expect(errors).toContainEqual(
		expect.stringContaining("the map is not the one of that run"),
	);
	expect(await target`SELECT DISTINCT org_id FROM ticket`).toHaveLength(1);
}, 60_000);

/** Moves a ticket as Kaneo does (its `move-task.ts`), to a To Do. */
const move = (source: Sql, id: string, board: string, number: number) =>
	source.begin(async (tx) => {
		await tx`UPDATE task SET team_assignee_id = NULL, milestone_id = NULL WHERE id = ${id}`;
		await tx`UPDATE label SET organization_id =
			(SELECT organization_id FROM board WHERE id = ${board}) WHERE task_id = ${id}`;
		await tx`UPDATE task SET board_id = ${board}, status = 'to-do',
			column_id = ${`${board}-to-do`}, number = ${number} WHERE id = ${id}`;
	});

test("a ticket that moved to another org in Kaneo is here once", async () => {
	const { source, target, run } = await databases();
	await run();
	const where = async (id: string) =>
		(
			await target`SELECT id || ' ' || org_id AS at FROM ticket WHERE import_source = ${id}`
		).map(({ at }) => at);
	// To an org that comes later in a run, and to one that comes before.
	await move(source, "a1-1", "b1", 20);
	await move(source, "b1-1", "a1", 40);
	const dry = await run({ dryRun: true });
	const both = await run();
	expect(both.orgs.map(({ error }) => error)).toEqual([undefined, undefined]);
	expect({ ...both, dryRun: true }).toEqual(dry);
	expect(await where("a1-1")).toEqual(["a1-1 org-b"]);
	expect(await where("b1-1")).toEqual(["b1-1 org-a"]);
	const moved =
		await target`SELECT 'comment' AS what, org_id FROM comment WHERE id = 'a-c1'
		UNION ALL SELECT name, label.org_id FROM label JOIN ticket_label ON label_id = label.id
			WHERE ticket_id = 'a1-1' ORDER BY what`;
	expect([...moved]).toEqual([
		{ what: "bug", org_id: "org-b" },
		{ what: "comment", org_id: "org-b" },
		{ what: "ui", org_id: "org-b" },
	]);

	// The old org is not in the run, and has something that no import brought.
	await target`INSERT INTO comment (id, org_id, ticket_id, body, created_by)
		VALUES ('own', 'org-b', 'b1-2', 'By hand', 'x')`;
	await move(source, "b1-2", "a1", 41);
	const before = await dump(target);
	const all = await run();
	expect(all.orgs.map(({ error }) => error)).toEqual([
		undefined,
		"it has a comment that no import brought",
	]);
	expect(await dump(target)).toEqual(before);
	const ofB = async () =>
		Object.values(await dump(target))
			.flat()
			.filter((row) => [row.org_id, row.org, row.digest].includes("org-b"));
	const rows = await ofB();
	const alone = await run({ org: "ka" });
	expect(alone.orgs[0].error).toBeUndefined();
	expect(await where("b1-2")).toEqual(["b1-2 org-b"]);
	expect(await ofB()).toEqual(rows);
	expect(lineTo(alone, "task").why).toMatchObject({
		"was moved here in Kaneo, and is still in org-b here, which this run does not import: run without --org and with that org on the map, or, if people work there, move it by hand":
			["ENG-41"],
	});

	// The other way round: it leaves, for an org that is not in the run.
	await move(source, "a1-9", "b1", 42);
	const left = await run({ org: "ka" });
	expect(await where("a1-9")).toEqual([]);
	expect(lineTo(left, "task").notes).toMatchObject({
		"was here, and was moved in Kaneo to Beta, which this run does not import: it is in no org here until a run brings that one":
			["a1-9"],
	});
}, 60_000);

test("a table that the login may not read is not taken for an empty one", async () => {
	const { n, source, target, run } = await databases();
	await run();
	const before = await dump(target);
	await source.unsafe(`CREATE ROLE half LOGIN;
		GRANT SELECT ON ALL TABLES IN SCHEMA public TO half;
		REVOKE SELECT ON activity, project_board FROM half`);
	const half = postgres({
		host: socket,
		username: "half",
		database: `kaneo_${n}`,
		max: 1,
	});
	open.push(half);
	await expect(importKaneo({ source: half, target, map: MAP })).rejects.toThrow(
		"Kaneo's activity, project_board cannot be read",
	);
	expect(await dump(target)).toEqual(before);

	// Some Kaneos never had this one.
	await source`DROP TABLE project_board`;
	const report = await run();
	expect(report.orgs.map(({ error }) => error)).toEqual([undefined, undefined]);
	expect(report.tables).toContainEqual({
		table: "project_board",
		rows: 0,
		reason: "this Kaneo does not have it",
	});
	expect((await dump(target)).activity).toHaveLength(before.activity.length);
	// Without any other it is no Kaneo that this import knows, and one of that name
	// among the data tables is another.
	await source.unsafe(`CREATE SCHEMA kaneo_tables;
		ALTER TABLE task_follower SET SCHEMA kaneo_tables`);
	await expect(run()).rejects.toThrow("Kaneo's task_follower cannot be read");
}, 60_000);

test("a run that waits for another reads the later Kaneo", async () => {
	const { source, target, run } = await databases();
	let late: Promise<Report> | undefined;
	await target.begin(async (tx) => {
		await tx`SELECT pg_advisory_xact_lock(7414030915)`;
		late = run();
		await waiting(tx, 1);
		await source`UPDATE task SET title = 'Later' WHERE id = 'a1-1'`;
	});
	expect((await late)?.orgs[0].error).toBeUndefined();
	const [{ title }] = await target`SELECT title FROM ticket WHERE id = 'a1-1'`;
	expect(title).toBe("Later");
}, 60_000);

test("two boards with one key and one number stop the run", async () => {
	const { source, target, run } = await databases();
	await source.unsafe(`
		INSERT INTO board (id, organization_id, slug, name) VALUES ('a5', 'ka', '', 'No key'), ('a6', 'ka', 'none', 'Called none');
		INSERT INTO task (id, board_id, number, title) VALUES ('a5-1', 'a5', 1, 'x'), ('a5-2', 'a5', 2, 'x'), ('a6-3', 'a6', 3, 'x')`);
	const before = await dump(target);
	expect((await run({ dryRun: true })).orgs[0].error).toBeUndefined();
	await source`INSERT INTO task (id, board_id, number, title) VALUES ('a6-1', 'a6', 1, 'x'), ('a6-2', 'a6', 2, 'x')`;
	const report = await run();
	expect(report.orgs[0].error).toBe(
		'the boards No key (a5, key "") and Called none (a6, key "none") have one key here, and both have a ticket 1, 2: give one another key in Kaneo',
	);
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
		"named a board or ticket that did not come across: that is left out":
			expect.arrayContaining(["a-e5", "a-e6"]),
	});

	// It is opened there, and all of it comes. Hidden again, and all of it goes.
	const before = await plain(target);
	const set = async (may: string | null) => {
		await source`UPDATE board SET org_privilege = ${may} WHERE id = 'a-hush'`;
		await source`UPDATE project SET org_privilege = ${may} WHERE id = 'a-hush-p'`;
	};
	await set(null);
	expect(counts(lineTo(await run(), "task"))).toEqual([34, 33, 1]);
	expect((await said())[0].fromBoardName).toBe("Hush board");

	await set("none");
	await run();
	expect(await plain(target)).toEqual(before);
}, 60_000);

test("a failure in the second org leaves both as they were", async () => {
	const { source, target, run } = await databases();
	await target.unsafe(`CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RAISE EXCEPTION 'the disk is full'; END $$;
		CREATE TRIGGER fail BEFORE INSERT ON comment FOR EACH ROW
			WHEN (NEW.org_id = 'org-b') EXECUTE FUNCTION fail()`);
	const fails = async () => {
		const before = await dump(target);
		const report = await run();
		expect(report.orgs.map(({ error }) => error)).toEqual([
			undefined,
			"the disk is full",
		]);
		expect(printed(report)).toStartWith("NOTHING WAS WRITTEN");
		expect(await dump(target)).toEqual(before);
		return Object.values(before).flat().length;
	};
	expect(await fails()).toBe(0);
	// And what an earlier run brought is there again.
	await target`ALTER TABLE comment DISABLE TRIGGER fail`;
	expect((await run()).orgs[0].error).toBeUndefined();
	await target`ALTER TABLE comment ENABLE TRIGGER fail`;
	await source`UPDATE task SET title = 'New in Kaneo'`;
	expect(await fails()).toBeGreaterThan(80);
}, 60_000);

test("a dry run tells the same and writes nothing", async () => {
	const { source, target, run } = await databases();
	// Names that this import has never heard of, and that need their quotes.
	await source.unsafe(`CREATE TABLE "odd ""one" (id int);
		ALTER TABLE task ADD "odd ""too" text; UPDATE task SET "odd ""too" = 'x' WHERE id = 'a1-1'`);
	const before = await dump(target);
	const dry = await run({ dryRun: true });
	expect(await dump(target)).toEqual(before);
	expect(Object.values(before).flat()).toEqual([]);
	expect(lineTo(dry, "task").noHome).toMatchObject({ 'odd "too': 1 });
	expect(dry.tables).toContainEqual({
		table: 'odd "one',
		rows: 0,
		reason: "this import does not know the table",
	});
	expect({ ...(await run()), dryRun: true }).toEqual(dry);
}, 60_000);

test("Kaneo refuses a write on the connection that the import reads with", async () => {
	const { n, source, target, run } = await databases();
	// The import itself asks for times as text, and with that for a write: this
	// login finds another to_char before PostgreSQL's own.
	await source.unsafe(`CREATE TABLE written (at timestamptz);
		CREATE FUNCTION public.to_char(at timestamp, form text) RETURNS text LANGUAGE plpgsql VOLATILE AS
			$$ BEGIN INSERT INTO written VALUES (now()); RETURN pg_catalog.to_char(at, form); END $$;
		CREATE ROLE reader LOGIN;
		ALTER ROLE reader SET search_path = public, pg_catalog;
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
	await reader`SELECT to_char(now()::timestamp, 'YYYY')`;
	expect(await source`SELECT at FROM written`).toHaveLength(1);
	const report = await importKaneo({ source: reader, target, map: MAP });
	expect(report.orgs[0].error).toMatch(/read-only transaction/);
	expect(await source`SELECT at FROM written`).toHaveLength(1);
	expect((await run()).orgs[0].error).toBeUndefined();
}, 60_000);

test("a Kaneo that goes on working is read as it was at one moment", async () => {
	const { source, target, run } = await databases();
	let going: Promise<Report> | undefined;
	await target.begin(async (tx) => {
		await tx`LOCK TABLE board`;
		going = run();
		// It has begun to read, and looks at the first org here.
		await waiting(tx, 1);
		await source`INSERT INTO board (id, organization_id, slug, name) VALUES ('b9', 'kb', 'NEW', 'Too late')`;
	});
	const report = await going;
	expect(report && lineTo(report, "board", 1).read).toBe(1);
}, 60_000);

test("no row of one org ends up in another", async () => {
	const { source, target, run } = await databases();
	await source`INSERT INTO organization (id, name, slug, created_at) VALUES ('beta', 'Third', 'third', now())`;
	await expect(run({ org: "beta" })).rejects.toThrow(
		"--org beta fits two organizations: Third (third, beta) and Beta (beta, kb)",
	);
	await source`DELETE FROM organization WHERE id = 'beta'`;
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
	// The last position there is, and one below the first.
	await source`UPDATE task SET position = 2147483647 WHERE id = 'a1-10'`;
	await source`UPDATE task SET position = -3 WHERE id = 'a1-11'`;
	await source`UPDATE "column" SET position = 2147483647 WHERE id = 'a1-blank'`;
	await source`UPDATE activity SET content = ${"c".repeat(60_000)} WHERE id = 'a-c2'`;
	await source`INSERT INTO label (id, name, color, task_id, organization_id) VALUES
		('a-l8', ${"l".repeat(300)}, 'red', 'a2-1', 'ka')`;
	await source`INSERT INTO task (id, board_id, number, title, status)
		SELECT 'a3-' || n, 'a3', n, 'Many', 'done' FROM generate_series(5, 230) n`;
	const report = await run();
	expect(report.orgs[0].error).toBeUndefined();

	const { ask, web } = api(target);
	const params = { org: "org-a" };
	const statusesOf = (board: string) =>
		ask((client) => client.statuses.list({ params: { ...params, board } }));
	try {
		const { boards } = await ask((client) => client.boards.list({ params }));
		expect(boards.map(({ id, prefix }) => [id, prefix])).toEqual([
			["a1", "ENG"],
			["a2", "MY-OPS"],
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
			["MY-OPS", 9],
			["OLD", 231],
			["NIL", 4],
		]);

		const order = await target`SELECT id, title FROM ticket
			WHERE status_id = 'a1-to-do' AND archived_at IS NULL ORDER BY position, id`;
		expect(order[0].id).toBe("a1-11");
		expect(order.slice(-2).map(({ id, title }) => title || id)).toEqual([
			"ENG ticket 10",
			"Made here",
		]);

		// A status that Kaneo had in no table can be moved to.
		const planned = (await statusesOf("a1")).statuses.at(-1);
		expect(planned?.name).toBe("Planned");
		await ask((client) =>
			client.tickets.move({
				params: { ...params, ticket: "a1-9" },
				payload: { statusId: planned?.id ?? "", position: 0 },
			}),
		);
		const { status } = await ask((client) =>
			client.statuses.create({
				params: { ...params, board: "a1" },
				payload: { name: "After all" },
			}),
		);
		expect((await statusesOf("a1")).statuses.at(-1)?.id).toBe(status.id);
	} finally {
		await web.dispose();
	}
}, 60_000);

test("the import waits for a write of the tracker's API, and not in a ring", async () => {
	const { target, run } = await databases();
	await run();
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
		// It holds nothing yet that this write may still need.
		expect(
			await tx`SELECT 1 FROM ticket WHERE id = 'a1-1' FOR UPDATE NOWAIT`,
		).toHaveLength(1);
	});
	expect((await going)?.orgs[0].error).toBeUndefined();
}, 60_000);

/** A GIF of 64 by 32. */
const PICTURE = Buffer.from(
	"474946383961400020000000002c00000000400020000002024401003b",
	"hex",
).toString("latin1");
/** What activities of `ka` have for a content, and it is no text. */
const KEPT = {
	"a-e1": { url: "/api/asset/a-shot", n: [1, null] },
	"a-e4": ["/api/asset/a-shot", "x"],
};
/** Ten files of `ka` and one of `kb`, with texts that link to them, and a directory
 * that holds what the storage would. */
async function withFiles(source: Sql) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kaneo-files-")));
	const put = async (key: string, bytes: string) => {
		await mkdir(dirname(join(root, key)), { recursive: true });
		await writeFile(join(root, key), bytes);
	};
	const key = (ticket: string, name: string) =>
		`organization/k${ticket[0]}/board/${ticket.split("-")[0]}/task/${ticket}/descriptions/${name}`;
	await source`INSERT INTO repo (id, organization_id, provider, owner, name, url)
		VALUES ('a-repo', 'ka', 'github', 'o', 'n', 'u')`;
	for (const [id, ticket, size, more] of [
		["a-shot", "a1-1", 8, { filename: 'shot "1"\n.png' }],
		["a-doc", "a1-2", 8, { surface: "comment", created_by: "u3" }],
		["a-gone", "a1-2", 8, {}],
		["a-empty", "a1-3", 8, {}],
		["a-size", "a1-3", 9, {}],
		["a-up", "a1-3", 8, { object_key: "organization/ka/../kb/x" }],
		["a-trash", "a1-4", 8, {}],
		["a-hush", "a-hush-1", 8, {}],
		["a-media", "", 8, { repo_id: "a-repo", board_id: null, task_id: null }],
		// Of a ticket that came from a board that not everybody sees.
		["a-moved", "a1-5", 8, { board_id: "a-hush" }],
		["b-shot", "b1-1", PICTURE.length, {}],
	] as const) {
		const row = {
			id,
			organization_id: `k${id[0]}`,
			board_id: ticket.replace(/-\d+$/, ""),
			task_id: ticket,
			object_key: key(ticket || "a-", `${id}.png`),
			filename: `${id}.png`,
			mime_type: "image/png",
			size,
			created_by: "u1",
			created_at: "2026-03-10",
			...more,
		};
		await source`INSERT INTO asset ${source(row)}`;
		if (id === "a-empty") await put(row.object_key, "");
		else if (id === "b-shot") await put(row.object_key, PICTURE);
		else if (id !== "a-gone" && id !== "a-up")
			await put(row.object_key, `bytes ${id[0]}${id.length % 10}`);
	}
	await put("organization/kb/x", "of kb!!!");
	const at = "https://kaneo.example/api/asset";
	await source`UPDATE task SET description =
		${`See ![a shot](${at}/a-shot) and ![gone](${at}/a-gone).\n<kaneo-attachment url="/api/asset/a-doc" filename="doc" mime-type="x" size="8 />\n![not ours](https://other.example/api/asset/zzz) ![alike](https://kaneo.example.evil/api/asset/a-shot) ![of kb](${at}/b-shot)`}
		WHERE id = 'a1-1'`;
	await source`UPDATE task SET description = ${`![](${at}/b-shot)`} WHERE id = 'b1-1'`;
	await source`UPDATE activity SET content = ${`[file](${at}/a-doc)`} WHERE id = 'a-c1'`;
	await source`UPDATE activity SET content = ${`was ${at}/a-shot`} WHERE id = 'a-e2'`;
	for (const [id, content] of Object.entries(KEPT))
		await source`UPDATE activity SET event_data = ${source.json({ content })} WHERE id = ${id}`;
	await source`UPDATE board SET description = ${`${at}/a-shot`} WHERE id = 'a1'`;
	await source`UPDATE milestone SET description = ${`${at}/a-shot`} WHERE id = 'a-m1'`;
	await source`UPDATE project SET description = ${`${at}/a-shot`} WHERE id = 'a-p1'`;
	return {
		put,
		key,
		files: { root, addresses: ["https://kaneo.example/"] },
		done: () => rm(root, { recursive: true }),
	};
}

test("files come across with their tickets, links lead to them, and what stays is named", async () => {
	const { source, target, run } = await databases();
	const { put, key, files, done } = await withFiles(source);
	// Somebody else's file has the id of one of these.
	await target.unsafe(`
		INSERT INTO board (id, org_id, name, created_by, ticket_key) VALUES ('x', 'org-x', 'X', 'x', 'X');
		INSERT INTO status (id, org_id, board_id, name) VALUES ('x', 'org-x', 'x', 'X');
		INSERT INTO ticket (id, org_id, board_id, status_id, key, number, title, created_by)
			VALUES ('x', 'org-x', 'x', 'x', 'X', 1, 'X', 'x');
		INSERT INTO file (id, org_id, ticket_id, name, bytes, created_by) VALUES ('a-doc', 'org-x', 'x', 'x', 'x', 'x')`);
	try {
		const before = await dump(target);
		const dry = await run({ dryRun: true, files });
		expect(await dump(target)).toEqual(before);
		const report = await run({ files });
		expect(report.orgs.map(({ error }) => error)).toEqual([
			undefined,
			undefined,
		]);
		expect({ ...report, dryRun: true }).toEqual(dry);

		const line = lineTo(report, "asset");
		expect(counts(line)).toEqual([10, 2, 8]);
		const ref = (ticket: string, id: string) =>
			`"${key(ticket, `${id}.png`)}" (${id})`;
		expect(line.why).toEqual({
			"is not in the directory": [ref("a1-2", "a-gone")],
			"is empty": [ref("a1-3", "a-empty")],
			"has another size than Kaneo says": [ref("a1-3", "a-size")],
			"its object_key leads out of the directory": [
				'"organization/ka/../kb/x" (a-up)',
			],
			"its ticket did not come across": [
				ref("a-hush-1", "a-hush"),
				ref("a1-4", "a-trash"),
			],
			"is of a repository: no table for those here yet": [ref("a-", "a-media")],
			"its ticket came across, but Kaneo has it on a board that did not": [
				ref("a1-5", "a-moved"),
			],
		});
		expect(counts(lineTo(report, "asset", 1))).toEqual([1, 1, 0]);
		expect(line.noHome).toEqual({ surface: 1 });

		const rows =
			await target`SELECT id, org_id, ticket_id, name, bytes::text, import_source,
			created_by, created_at FROM file WHERE org_id <> 'org-x' ORDER BY import_source`;
		const doc = rows[0].id;
		expect(doc).toMatch(/^[\da-f-]{36}$/);
		const hex = (text: string) => `\\x${Buffer.from(text).toString("hex")}`;
		const created_at = new Date("2026-03-10T00:00:00Z");
		expect([...rows]).toEqual([
			{
				id: doc,
				org_id: "org-a",
				ticket_id: "a1-2",
				name: "a-doc.png",
				bytes: hex("bytes a5"),
				import_source: "a-doc",
				created_by: "kaneo:u3",
				created_at,
			},
			{
				id: "a-shot",
				org_id: "org-a",
				ticket_id: "a1-1",
				name: 'shot "1"\n.png',
				bytes: hex("bytes a6"),
				import_source: "a-shot",
				created_by: "person-1",
				created_at,
			},
			{
				id: "b-shot",
				org_id: "org-b",
				ticket_id: "b1-1",
				name: "b-shot.png",
				bytes: hex(PICTURE),
				import_source: "b-shot",
				created_by: "person-1",
				created_at,
			},
		]);

		// Every text that had a link, and nothing else in it changed.
		const shot = "/orgs/org-a/v1/files/a-shot";
		const at = "https://kaneo.example/api/asset";
		const texts = async () => {
			const [row] = await target`SELECT
				(SELECT description FROM ticket WHERE id = 'a1-1') AS ticket,
				(SELECT body FROM comment WHERE id = 'a-c1') AS comment,
				(SELECT payload FROM activity WHERE id = 'a-e2') AS activity,
				(SELECT description FROM board WHERE id = 'a1') AS board,
				(SELECT description FROM milestone WHERE id = 'a-m1') AS milestone,
				(SELECT description FROM project WHERE id = 'a-p1') AS project`;
			return row;
		};
		expect(await texts()).toEqual({
			ticket: `See ![a shot](${shot}) and ![gone](${at}/a-gone).\n<kaneo-attachment url="/orgs/org-a/v1/files/${doc}" filename="doc" mime-type="x" size="8 />\n![not ours](https://other.example/api/asset/zzz) ![alike](https://kaneo.example.evil/api/asset/a-shot) ![of kb](${at}/b-shot)`,
			comment: `[file](/orgs/org-a/v1/files/${doc})`,
			activity: {
				newAssigneeId: "person-2",
				newAssignee: "Two",
				content: `was ${shot}`,
			},
			board: shot,
			milestone: shot,
			project: `In short\n\n${shot}`,
		});
		// A picture has its size there, for the place that it needs.
		const [{ description }] =
			await target`SELECT description FROM ticket WHERE id = 'b1-1'`;
		expect(description).toBe("![](/orgs/org-b/v1/files/b-shot#64x32)");
		expect(line.notes).toEqual({
			"its id is taken here, or cannot be in an address: it has a new one": [
				"a-doc",
			],
			"links in texts lead to the file here now": [
				"ENG-1 (a-shot)",
				"ENG-1 (a-doc)",
				"project Launch (a-shot)",
				"milestone First release (a-shot)",
				"ENG-1 comment a-c1 (a-doc)",
				"board Engineering (a-shot)",
				"ENG-1 activity a-e2 (a-shot)",
			],
			"links to a file that did not come across are as they were": [
				"ENG-1 (a-gone)",
				"ENG-1 (b-shot)",
			],
			"look at these: the address of a file that came across is as it was, for it is of another server than --kaneo-url says, or where no link can be, as in code, or in a text that is left whole":
				[
					"ENG-1 (a-shot)",
					"ENG-1 activity a-e1 (a-shot)",
					"ENG-2 activity a-e4 (a-shot)",
				],
		});
		// An object or a list is not made a text.
		for (const [id, content] of Object.entries(KEPT)) {
			const [row] = await target`SELECT payload FROM activity WHERE id = ${id}`;
			expect(row.payload).toEqual({ content });
		}
		expect(printed(report)).toMatch(/asset -> file +10 +2 +8\n/);

		// Who may read tickets gets it, by the address in the text.
		const { web } = api(target);
		const got = await web.handler(new Request(`https://kernel.test${shot}`));
		expect([got.status, await got.text()]).toEqual([200, "bytes a6"]);
		await web.dispose();

		// Again, and with what was put right meanwhile.
		const first = await plain(target);
		await run({ files });
		expect(await plain(target)).toEqual(first);
		await put(key("a1-2", "a-gone.png"), "is there");
		await put(key("a1-1", "a-shot.png"), "another!");
		const again = await run({ files });
		expect(counts(lineTo(again, "asset"))).toEqual([10, 3, 7]);
		expect((await texts()).ticket).toContain(
			"![gone](/orgs/org-a/v1/files/a-gone)",
		);
		const [{ bytes }] =
			await target`SELECT bytes::text FROM file WHERE id = 'a-shot'`;
		expect(bytes).toBe(hex("another!"));

		// Without the directory none is left of this org, and another keeps its own.
		await run({ org: "ka" });
		const owners = await target`SELECT org_id FROM file ORDER BY org_id`;
		expect(owners.map((row) => row.org_id)).toEqual(["org-b", "org-x"]);

		// Without the directory all of them stay, and the links with them.
		const without = await run();
		expect(counts(lineTo(without, "asset"))).toEqual([10, 0, 10]);
		expect(
			lineTo(without, "asset").why[
				"no directory with the files was given (--files): it stays in Kaneo"
			],
		).toHaveLength(6);
		expect(
			lineTo(without, "asset").notes[
				"links to a file that did not come across are as they were"
			],
		).toContain("ENG-1 comment a-c1 (a-doc)");
		expect((await texts()).comment).toBe(`[file](${at}/a-doc)`);
		expect((await texts()).ticket).not.toContain("/orgs/");
	} finally {
		await done();
	}
}, 60_000);

test("the command takes its databases from the environment", async () => {
	const { n, source, target } = await databases();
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
		// An empty variable of the shell's does not mean all of them.
		const blank = await command(ANSWER, ["--org", ""]);
		expect(blank).toMatchObject({ code: 1, out: "" });
		expect(await target`SELECT id FROM board`).toHaveLength(0);

		const one = await command(ANSWER, ["--org", "acme"]);
		expect(one).toMatchObject({ code: 0, err: "" });
		expect(one.out).toMatch(/task -> ticket +34 +31 +3\n/);
		const boards = await target`SELECT DISTINCT org_id FROM board`;
		expect(boards.map((row) => row.org_id)).toEqual(["org-a"]);

		// The files' directory and Kaneo's address, or neither.
		const { files, done } = await withFiles(source);
		const at = ["--files", files.root];
		const where = ["--kaneo-url", "https://kaneo.example/"];
		for (const args of [at, where])
			expect(await command(ANSWER, args)).toMatchObject({
				code: 1,
				out: "",
				err: expect.stringContaining("--files <directory> --kaneo-url"),
			});
		const nowhere = await command(ANSWER, ["--files", "", ...where]);
		expect(nowhere.err).toBe("error: --files is not a directory\n");
		const all = await command(ANSWER, [
			...[...at, ...where, "--kaneo-url", "http://old.example"],
			...["--org", "acme"],
		]);
		expect(all).toMatchObject({ code: 0, err: "" });
		expect(all.out).toMatch(/asset -> file +10 +2 +8\n/);
		await done();

		await target`INSERT INTO event (org, seq, plugin_type, actor, payload, schema_version, txid)
			VALUES ('org-a', 1, 'tracker:label-created', 'person-1', '{}', 1, 1)`;
		await target`ALTER TABLE file RENAME TO later`;
		const early = await command(ANSWER, ["--org", "acme"]);
		expect(early.err).toContain("has not all of Stellarc's tables");
		await target`ALTER TABLE later RENAME TO file`;
		const late = await command(ANSWER, ["--org", "acme"]);
		expect(late.code).toBe(1);
		expect(late.out).toContain("people work in it since");

		// Where a server is, is not told: also not by the driver, and not later.
		for (const name of ["KANEO_DATABASE_URL", "DATABASE_URL"])
			for (const [at, code] of [
				["127.0.0.1:1/x", "ECONNREFUSED"],
				[`localhost/x?host=${encodeURIComponent(`${dir}/none`)}`, "ENOENT"],
			]) {
				const lost = await command(ANSWER, [], {
					[name]: `postgresql://somebody@${at}`,
				});
				expect(lost.err).toBe(`error: ${name}: no connection (${code})\n`);
				expect(lost).toMatchObject({ code: 1, out: "" });
			}
		const broken = new Error("write CONNECTION_CLOSED db.internal:5432");
		expect(said(Object.assign(broken, { code: "CONNECTION_CLOSED" }))).toBe(
			"the connection to a database failed (CONNECTION_CLOSED)",
		);
	} finally {
		await rm(dir, { recursive: true });
	}
}, 60_000);
