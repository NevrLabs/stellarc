import {
	afterAll,
	beforeAll,
	beforeEach,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { createHash } from "node:crypto";
import { disposablePostgres } from "../helpers/postgres";

/**
 * Tasks, task relations and task templates of the old Kaneo tree, over HTTP.
 *
 * The snapshots were recorded from the Drizzle code before its queries became
 * plain SQL (ADR 0022): status, body bytes, published events and stored rows.
 * Generated ids and the current time are replaced; a time that is off by whole
 * hours stays visible as `<now+7h>`, because the database does not run in UTC.
 */
const L = "../../packages/kaneo-legacy/src";
// A case is many requests: on a busy machine they take their time.
setDefaultTimeout(60_000);
const resources: Array<() => Promise<void>> = [];
let base = "";
let pg: Awaited<ReturnType<typeof disposablePostgres>>["sql"];

type Who = "own" | "mem" | "view" | "out" | "two" | "key" | "none";
const RAW_KEY = "kaneo-sql-3-read-only-key";
const headers = (who: Who): Record<string, string> => ({
	"content-type": "application/json",
	...(who === "none"
		? {}
		: who === "key"
			? { "x-api-key": RAW_KEY }
			: { authorization: `Bearer session-token-of-${who}` }),
});

const published: string[] = [];
const EVENTS = [
	"task.created",
	"task.updated",
	"task.deleted",
	"task.restored",
	"task.permanently_deleted",
	"task.moved",
	"task.status_changed",
	"task.priority_changed",
	"task.assignee_changed",
	"task.unassigned",
	"task.due_date_changed",
	"task.title_changed",
	"task.description_changed",
	"task.label_assigned",
	"task.label_unassigned",
	"task-relation.created",
	"task-relation.deleted",
	"task-relation.refresh",
	"project.updated",
];

const ids = new Map<string, string>();
const plain = (text: string) =>
	text
		.replace(
			/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)?/g,
			(at) => {
				const hours =
					(Date.parse(`${at.slice(0, 19).replace(" ", "T")}Z`) - Date.now()) /
					3_600_000;
				const whole = Math.round(hours) || 0;
				if (Math.abs(hours) > 14 || Math.abs(hours - whole) > 0.1) return at;
				return whole ? `<now${whole > 0 ? "+" : ""}${whole}h>` : "<now>";
			},
		)
		.replace(/(?<![a-z0-9])[a-z][a-z0-9]{23}(?![a-z0-9])/g, (id) => {
			if (!ids.has(id)) ids.set(id, `<id ${ids.size + 1}>`);
			return ids.get(id) as string;
		});

const call = async (who: Who, method: string, path: string, body?: object) => {
	published.length = 0;
	const res = await fetch(`${base}/api${path}`, {
		method,
		headers: headers(who),
		body: body && JSON.stringify(body),
	});
	const text = await res.text();
	return {
		status: res.status,
		text,
		body:
			text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text,
	};
};
/** What a request answers and publishes. The text of a database error is the
 * driver's own, so of a 500 only the status counts. */
const said = async (
	who: Who,
	method: string,
	path: string,
	body?: object,
): Promise<string> => {
	const res = await call(who, method, path, body);
	return [
		`${res.status} ${res.status === 500 ? "" : plain(res.text)}`,
		...published.map(plain),
	].join("\n");
};
const stored = async (table: string, where: string, order = "id") =>
	(
		await pg.unsafe(
			`SELECT to_jsonb(t)::text AS row FROM "${table}" t WHERE ${where} ORDER BY ${order}`,
		)
	)
		.map((r) => plain(r.row))
		.join("\n");
const load = (path: string) => import(`${L}/${path}`);
/** The headers of an agent that is this user, for this organization only. */
const agentOf = async (user: string, organizationId: string) => {
	const key = `kaneo-sql-3-agent-${user}`;
	await pg`INSERT INTO apikey (id, name, key, enabled, reference_id, metadata, created_at, updated_at)
		VALUES (${`k-${user}`}, 'agent', ${createHash("sha256").update(key).digest("base64url")}, true, ${user},
			${JSON.stringify({ type: "agent", organizationId })}, now(), now())`;
	return { "content-type": "application/json", "x-api-key": key };
};

beforeAll(async () => {
	const db = await disposablePostgres();
	resources.push(db.close);
	pg = db.sql;
	// Not UTC: a `Date` bound as `timestamptz` would be stored shifted.
	await pg`ALTER DATABASE postgres SET timezone TO 'Asia/Jakarta'`;
	// Rows of a query without an order come as they lie in the table.
	await pg`ALTER SYSTEM SET autovacuum TO off`;
	await pg`SELECT pg_reload_conf()`;
	const opts = db.sql.options as unknown as {
		host: string[];
		database: string;
		user: string;
	};
	process.env.DATABASE_URL = `postgresql://${opts.user}@localhost/${opts.database}?host=${encodeURIComponent(opts.host[0])}`;
	process.env.AUTH_SECRET ??= "parity-test-secret-0123456789abcdef";
	process.env.KANEO_CLIENT_URL = "http://localhost:5273";
	process.env.KANEO_API_URL = "http://localhost";
	const s3 = {
		S3_ENDPOINT: "http://127.0.0.1:9",
		S3_BUCKET: "bucket",
		S3_ACCESS_KEY_ID: "id",
		S3_SECRET_ACCESS_KEY: "secret",
	};
	const before = Object.keys(s3).map((k) => [k, process.env[k]] as const);
	Object.assign(process.env, s3);
	resources.push(async () => {
		for (const [name, value] of before)
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	});
	const legacy = await load("index.ts");
	const { __resetPluginRegistryForTests } = await load("plugins/registry.ts");
	__resetPluginRegistryForTests();
	await legacy.runStartupTasks();
	// Its hourly purge would take the old trash of this fixture away.
	const { shutdownScheduler } = await load("scheduler/index.ts");
	shutdownScheduler();
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (r) => legacy.default.fetch(r),
	});
	base = server.url.origin;
	resources.push(async () => {
		server.stop(true);
		const { getDatabasePool } = await load("database/index.ts");
		await getDatabasePool().end();
		const { closeSql } = await load("database/effect-sql.ts");
		await closeSql();
	});
	const { subscribeToEvent } = await load("events/index.ts");
	for (const type of EVENTS)
		await subscribeToEvent(type, async (data: unknown) => {
			published.push(`~ ${type} ${JSON.stringify(data)}`);
		});
	await seed();
	// For a trigger that makes one statement of a transaction fail.
	await pg.unsafe(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
}, 120_000);

afterAll(async () => {
	while (resources.length) await resources.pop()?.();
});

beforeEach(() => ids.clear());

const seed = async () => {
	const key = createHash("sha256").update(RAW_KEY).digest("base64url");
	await pg.unsafe(`
		INSERT INTO organization (id, name, slug, created_at) VALUES
			('o1', 'Org One', 'one', '2021-01-01'), ('o2', 'Org Two', 'two', '2021-01-01');
		INSERT INTO "user" (id, name, email, email_verified, image) VALUES
			('u-own', 'Ann', 'ann@k3.test', true, NULL), ('u-mem', 'Ben', 'ben@k3.test', true, 'ben.png'),
			('u-view', 'Cid', 'cid@k3.test', true, NULL), ('u-out', 'Dee', 'dee@k3.test', true, NULL),
			('u-two', 'Eve', 'eve@k3.test', true, NULL);
		INSERT INTO organization_member (id, organization_id, user_id, role, joined_at) VALUES
			('om1', 'o1', 'u-own', 'owner', now()), ('om2', 'o1', 'u-mem', 'member', now()),
			('om3', 'o1', 'u-view', 'viewer', now()), ('om4', 'o2', 'u-out', 'owner', now()),
			('om5', 'o1', 'u-two', 'admin', now()), ('om6', 'o2', 'u-two', 'member', now());
		INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
			SELECT 's' || id, 'session-token-of-' || substr(id, 3), id, now() + interval '2 days', now(), now()
			FROM "user" WHERE id LIKE 'u-%';
		INSERT INTO apikey (id, name, key, enabled, reference_id, permissions, created_at, updated_at) VALUES
			('k-read', 'read', '${key}', true, 'u-own', '{"task":["read"]}', now(), now());
		INSERT INTO team (id, name, organization_id, created_at) VALUES
			('tm1', 'Core', 'o1', now()), ('tm2', 'Theirs', 'o2', now());
		INSERT INTO team_member (id, team_id, user_id) VALUES ('tmm1', 'tm1', 'u-mem');
		INSERT INTO board (id, organization_id, slug, name, description, created_at, is_public, org_privilege, last_task_number, default_assignee_id) VALUES
			('b1', 'o1', 'one', 'Main', 'about', '2021-01-01', false, NULL, 20, NULL),
			('b2', 'o1', 'two', 'Second', NULL, '2021-01-02', false, NULL, 1, NULL),
			('bw', 'o1', 'wri', 'Writes', NULL, '2021-01-03', false, NULL, 30, NULL),
			('bk', 'o1', 'blk', 'Bulk', NULL, '2021-01-04', false, NULL, 9, NULL),
			('b-pub', 'o1', 'pub', 'Public', NULL, '2021-01-05', true, NULL, 2, NULL),
			('b-hid', 'o1', 'hid', 'Hidden', NULL, '2021-01-06', false, 'none', 5, NULL),
			('b-vis', 'o1', 'vis', 'Visible', NULL, '2021-01-07', false, 'view', 5, NULL),
			('b-def', 'o1', 'def', 'Default', NULL, '2021-01-08', false, NULL, 0, 'u-mem'),
			('b-nocol', 'o1', 'noc', 'No columns', NULL, '2021-01-09', false, NULL, 0, NULL),
			('c1', 'o2', 'cee', 'Theirs', NULL, '2021-01-10', false, NULL, 1, NULL);
		INSERT INTO "column" (id, board_id, name, slug, position, icon, is_final)
			SELECT b.id || '-' || c.slug, b.id, c.name, c.slug, c.position, c.icon, c.slug = 'done'
			FROM board b CROSS JOIN (VALUES ('To Do', 'to-do', 0, NULL), ('In Progress', 'in-progress', 1, 'Zap'),
				('Done', 'done', 2, NULL)) AS c(name, slug, position, icon)
			WHERE b.id NOT IN ('b2', 'b-nocol');
		INSERT INTO "column" (id, board_id, name, slug, position) VALUES
			('b2-review', 'b2', 'Review', 'review', 0), ('b2-to-do', 'b2', 'To Do', 'to-do', 1);
		INSERT INTO milestone (id, board_id, name) VALUES ('ms1', 'b1', 'M1');
		INSERT INTO task (id, board_id, position, number, assignee_id, team_assignee_id, title, description, status, column_id,
				priority, milestone_id, archived_at, archived_by, deleted_at, deleted_by, start_date, due_date, created_at, updated_at) VALUES
			('t1', 'b1', 1, 1, 'u-mem', NULL, 'alpha', 'first', 'to-do', 'b1-to-do', 'urgent', 'ms1', NULL, NULL, NULL, NULL, '2021-02-01 00:00:00.123999', '2021-02-03 04:05:06', '2021-03-01 00:00:00.000999', '2021-04-09'),
			('t2', 'b1', 2, 2, NULL, 'tm1', 'charlie', NULL, 'to-do', 'b1-to-do', 'low', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2021-03-02', '2021-04-08'),
			('t3', 'b1', 3, 3, NULL, NULL, 'bravo', '', 'in-progress', 'b1-in-progress', 'high', NULL, NULL, NULL, NULL, NULL, NULL, '2021-01-01', '2021-03-03', '2021-04-07'),
			('t4', 'b1', 4, 4, NULL, NULL, 'delta', NULL, 'planned', NULL, 'medium', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2021-03-04', '2021-04-06'),
			('t5', 'b1', 5, 5, NULL, NULL, 'echo', NULL, 'triage', NULL, 'no-priority', NULL, NULL, NULL, NULL, NULL, NULL, '2091-01-01', '2021-03-05', '2021-04-05'),
			('t6', 'b1', 6, 6, 'u-mem', NULL, 'foxtrot', NULL, 'done', 'b1-done', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2021-03-06', '2021-04-04'),
			('t7', 'b1', 7, 7, 'u-own', NULL, 'golf', NULL, 'in-progress', 'b1-in-progress', 'low', NULL, '2021-05-05 05:05:05', 'u-two', NULL, NULL, NULL, NULL, '2021-03-07', '2021-04-03'),
			('t8', 'b1', 8, 8, 'u-mem', NULL, 'hotel', 'gone', 'to-do', 'b1-to-do', 'low', NULL, NULL, NULL, '2021-06-06', 'u-mem', NULL, NULL, '2021-03-08', '2021-04-02'),
			('t9', 'b1', NULL, NULL, NULL, NULL, 'india', NULL, 'to-do', 'b1-to-do', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2021-03-09', '2021-04-01'),
			('t-b2', 'b2', 1, 1, NULL, NULL, 'on two', NULL, 'to-do', 'b2-to-do', 'low', NULL, NULL, NULL, NULL, NULL, NULL, '2021-07-07', '2021-03-10', '2021-03-31'),
			('t-pub', 'b-pub', 1, 1, NULL, NULL, 'public', NULL, 'to-do', 'b-pub-to-do', 'low', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2021-03-11', '2021-03-30'),
			('t-pub-gone', 'b-pub', 2, 2, NULL, NULL, 'was public', NULL, 'to-do', 'b-pub-to-do', 'low', NULL, NULL, NULL, '2021-06-05', 'u-own', NULL, NULL, '2021-03-12', '2021-03-29'),
			('t-hid', 'b-hid', 1, 1, NULL, NULL, 'hidden', NULL, 'to-do', 'b-hid-to-do', 'low', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2021-03-13', '2021-03-28'),
			('t-hid-gone', 'b-hid', 2, 2, NULL, NULL, 'hidden and gone', NULL, 'to-do', 'b-hid-to-do', 'low', NULL, NULL, NULL, '2021-06-04', NULL, NULL, NULL, '2021-03-14', '2021-03-27'),
			('t-vis', 'b-vis', 1, 1, NULL, NULL, 'visible', NULL, 'to-do', 'b-vis-to-do', 'low', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2021-03-15', '2021-03-26'),
			('t-c', 'c1', 1, 1, NULL, NULL, 'theirs', NULL, 'to-do', 'c1-to-do', 'low', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2021-03-16', '2021-03-25');
		INSERT INTO task (id, board_id, number, title, status, deleted_at) VALUES ('t-c-gone', 'c1', NULL, 'theirs and gone', 'planned', '2091-01-01');
		INSERT INTO task (id, board_id, position, number, title, status, column_id, priority, created_at, updated_at)
			SELECT 'w' || n, 'bw', n, n, 'write ' || n, 'to-do', 'bw-to-do', 'low', '2021-08-01', '2021-08-02' FROM generate_series(1, 20) n;
		INSERT INTO task (id, board_id, position, number, title, status, column_id, priority, due_date, created_at, updated_at)
			SELECT 'k' || n, 'bk', n, n, 'bulk ' || n, 'to-do', 'bk-to-do', 'low', '2021-08-08', '2021-08-01', '2021-08-02' FROM generate_series(1, 9) n;
		INSERT INTO activity (id, task_id, type, user_id, content, created_at) VALUES
			('a1', 't2', 'created', 'u-own', NULL, '2021-01-01'), ('a2', 't3', 'created', 'u-mem', NULL, '2021-01-01'),
			('a3', 't4', 'comment', 'u-mem', 'hi', '2021-01-01');
		INSERT INTO task_follower (id, task_id, user_id) VALUES ('f1', 't5', 'u-mem'), ('f2', 't4', 'u-own');
		INSERT INTO label (id, name, color, source, task_id, organization_id, created_at, updated_at) VALUES
			('l-bug', 'bug', '#111', 'kaneo', NULL, 'o1', '2021-01-01', '2021-01-01'), ('l-t1', 'bug', '#111', 'kaneo', 't1', 'o1', '2021-01-01', '2021-01-01'),
			('l-repo', 'from repo', '#222', 'repo', 't1', 'o1', '2021-01-01', '2021-01-01'), ('l-theirs', 'their secret', '#333', 'kaneo', NULL, 'o2', '2021-01-01', '2021-01-01'),
			('l-k9', 'on nine', '#444', 'kaneo', 'k9', 'o1', '2021-01-01', '2021-01-01');
		INSERT INTO external_link (id, task_id, resource_type, external_id, url, title, metadata) VALUES
			('x1', 't1', 'link', 'https://x.test', 'https://x.test', 'X', '{"b":1,"a":[2]}'), ('x2', 't1', 'link', 'https://y.test', 'https://y.test', NULL, NULL);
		INSERT INTO flag_type (id, board_id, name, color, position) VALUES ('ft1', 'b1', 'Blocked', 'red', 1), ('ft2', 'b1', 'Help', NULL, 0);
		INSERT INTO task_flag (id, task_id, flag_type_id, flagged_by, target_user_id, resolved_at, created_at, updated_at) VALUES
			('fl1', 't1', 'ft1', 'u-own', 'u-mem', NULL, '2021-01-01', '2021-01-01'), ('fl2', 't1', 'ft2', 'u-own', NULL, NULL, '2021-01-02', '2021-01-02'),
			('fl3', 't2', 'ft1', 'u-own', NULL, '2021-01-03', '2021-01-01', '2021-01-01');
		INSERT INTO repo (id, organization_id, provider, owner, name, url) VALUES ('r1', 'o1', 'github', 'acme', 'app', 'https://g.test');
		INSERT INTO repo_issue (id, repo_id, number, title, state, url) VALUES ('ri1', 'r1', 7, 'Issue', 'open', 'https://g.test/7');
		INSERT INTO repo_pull_request (id, repo_id, number, title, state, url) VALUES ('rp1', 'r1', 8, 'Pull', 'open', 'https://g.test/8');
		INSERT INTO task_repo_item_link (id, task_id, repo_issue_id, repo_pull_request_id, sync_enabled, created_at) VALUES
			('rl1', 't1', 'ri1', NULL, true, '2021-01-01'), ('rl2', 't1', NULL, 'rp1', false, '2021-01-02');
		INSERT INTO task_relation (id, source_task_id, target_task_id, relation_type, created_at) VALUES
			('r-sub', 't1', 't2', 'subtask', '2021-01-01'), ('r-out', 't3', 't-b2', 'blocks', '2021-01-02'),
			('r-hid', 't-hid', 't3', 'subtask', '2021-01-03'), ('r-two', 't-b2', 't3', 'subtask', '2021-01-04'),
			('r-w', 'w1', 'w2', 'related', '2021-01-05'), ('r-del', 'w20', 'w19', 'blocks', '2021-01-06');
		INSERT INTO project (id, organization_id, slug, name, summary, lead_user_id, created_by) VALUES ('p1', 'o1', 'pro', 'Pro', 's', 'u-own', 'u-own');
		INSERT INTO project_ticket (id, project_id, task_id, added_by) VALUES ('pt1', 'p1', 'w10', 'u-own'), ('pt2', 'p1', 'w11', 'u-own');
		INSERT INTO asset (id, organization_id, board_id, task_id, object_key, filename, mime_type, size) VALUES
			('as1', 'o1', 'bw', 'w10', 'k/1', 'a.png', 'image/png', 1), ('as2', 'o1', 'bw', 'w11', 'k/2', 'b.png', 'image/png', 1);
		INSERT INTO task_reminder_sent (id, task_id, reminder_type) VALUES ('rs1', 'w5', 'day'), ('rs2', 'w6', 'day');
		INSERT INTO task_template (id, organization_id, name, data, created_at, updated_at) VALUES
			('tt2', 'o1', 'B', '{"title":"b"}', '2021-01-01', '2021-01-01'), ('tt1', 'o1', 'A', '{"title":"a","labels":["x"]}', '2021-01-01', '2021-01-01'),
			('tt3', 'o2', 'C', '{"title":"c"}', '2021-01-01', '2021-01-01');
	`);
};

test("S1 one board: every column of every task, and each filter, order and page", async () => {
	expect(await said("mem", "GET", "/task/tasks/b1")).toMatchSnapshot("board");
	const list = async (query: string) => {
		const { status, body } = await call(
			"mem",
			"GET",
			`/task/tasks/b1?${query}`,
		);
		if (status !== 200) return `${query}: ${status}`;
		const { columns, triageTasks, plannedTasks, archivedTasks } = body.data;
		return `${query}: ${[
			...columns.map((c: { tasks: unknown[] }) => c.tasks),
			triageTasks,
			plannedTasks,
			archivedTasks,
		]
			.map((ts: Array<{ id: string }>) => ts.map((t) => t.id).join(" "))
			.join(" | ")} ${JSON.stringify(body.pagination)}`;
	};
	const queries = [
		"status=to-do",
		"priority=low",
		"assigneeId=u-mem",
		"status=to-do&priority=low",
		"dueBefore=2021-02-03T04:05:06Z",
		"dueBefore=2021-02-03T06:05:05%2B02:00",
		"dueAfter=2021-02-03T04:05:06Z",
		"dueAfter=2021-01-02&dueBefore=2022-01-01",
		"dueBefore=garbage",
		"dueBefore=%2B012026-01-01T00:00:00Z",
		"limit=3",
		"limit=3&page=2",
		"limit=1000",
		"limit=abc",
		"limit=0.5",
		"page=abc",
		"page=1.01",
		"page=0",
		"page=Infinity",
	];
	// One page of three, so that the order decides what is in it.
	for (const by of [
		"createdAt",
		"priority",
		"dueDate",
		"position",
		"title",
		"number",
	])
		for (const order of ["asc", "desc"])
			queries.push(`limit=3&sortBy=${by}&sortOrder=${order}`);
	const lines: string[] = [];
	for (const query of queries) lines.push(await list(query));
	expect(lines.join("\n")).toMatchSnapshot("lists");
	expect((await call("mem", "GET", "/task/tasks/nope")).status).toBe(400);

	// A label from a repository shows only on a board that syncs one.
	await pg`INSERT INTO integration (id, board_id, type, config) VALUES ('in1', 'b1', 'github', '{}')`;
	const synced = await call("mem", "GET", "/task/tasks/b1?limit=100");
	await pg`DELETE FROM integration WHERE id = 'in1'`;
	expect(
		synced.body.data.columns[0].tasks[0].labels.map(
			(l: { id: string }) => l.id,
		),
	).toEqual(["l-t1", "l-repo"]);
	expect(await said("none", "GET", "/public-board/b-pub")).toMatchSnapshot(
		"public",
	);
	expect((await call("none", "GET", "/public-board/b1")).status).toBe(403);
	expect((await call("none", "GET", "/public-board/nope")).status).toBe(404);
});

test("S2 single tasks, export, trash, followers and the public embed", async () => {
	for (const path of [
		"/task/t1",
		"/task/t2",
		"/task/t7",
		"/task/t8",
		"/task/nope",
		"/task/t1/repo-links",
		"/task/trash/board/b1",
		"/task/following/t5",
		"/task/following/t1",
	])
		expect(await said("mem", "GET", path)).toMatchSnapshot(path);
	expect(await said("mem", "GET", "/task/export/b1")).toMatchSnapshot("export");
	expect(
		await said("own", "GET", "/task/parent-candidates/o1"),
	).toMatchSnapshot("parent candidates");
	expect(
		await said("own", "GET", "/task/trash/organization/o1"),
	).toMatchSnapshot("trash of the organization");
	const embed = (id: string) =>
		said("none", "GET", `/public-ticket-embed/${id}`);
	expect(await embed("t-pub")).toBe(
		'200 {"ticketKey":"PUB-1","title":"public","organizationName":"Org One"}',
	);
	expect(await embed("t1")).toBe("404 Ticket not found");
	expect(await embed("t-pub-gone")).toBe("404 Ticket not found");
	expect(await embed("nope")).toBe("404 Ticket not found");
});

test("S3 my tasks: each relation, page and organization", async () => {
	expect(await said("mem", "GET", "/task/my-tasks")).toMatchSnapshot("all");
	const mine = async (who: Who, query: string) => {
		const { status, body } = await call(who, "GET", `/task/my-tasks?${query}`);
		return `${who} ${query}: ${status === 200 ? body.map((t: { id: string }) => t.id).join(" ") : status}`;
	};
	const lines: string[] = [];
	for (const query of [
		"relation=assigned",
		"relation=created",
		"relation=team",
		"relation=followed",
		"includeCompleted=true",
		"organizationId=o1",
		"organizationId=o2",
		"limit=2",
		"limit=2&offset=1",
		"limit=0",
		"limit=abc",
		"limit=1.5",
		"offset=abc",
		"offset=-3",
		"offset=0.5",
	])
		lines.push(await mine("mem", query));
	for (const who of ["own", "view", "out"] as const)
		lines.push(
			await mine(who, "relation=all"),
			await mine(who, "relation=team"),
		);
	expect(lines.join("\n")).toMatchSnapshot("lists");
	// Who left the organization has no tasks there.
	await pg`DELETE FROM organization_member WHERE id = 'om2'`;
	expect((await call("mem", "GET", "/task/my-tasks")).body).toEqual([]);
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('om2', 'o1', 'u-mem', 'member', now())`;
	// An instance admin sees every board, but has tasks only as a member.
	await pg`UPDATE "user" SET role = 'admin' WHERE id = 'u-out'`;
	await pg`UPDATE task SET assignee_id = 'u-out' WHERE id = 't3'`;
	expect((await call("out", "GET", "/task/my-tasks")).body).toEqual([]);
	await pg`UPDATE task SET assignee_id = NULL WHERE id = 't3'`;
	await pg`UPDATE "user" SET role = NULL WHERE id = 'u-out'`;
});

test("S4 creating a task", async () => {
	const task = {
		title: "new",
		description: "",
		priority: "high",
		status: "in-progress",
	};
	const mention = '<kaneo-mention id="u-view"></kaneo-mention>';
	const cases: Array<[string, object]> = [
		["bw", task],
		[
			"bw",
			{
				...task,
				description: `hello ${mention}`,
				startDate: "2021-03-01T10:00:00.123+02:00",
				dueDate: "2021-03-02",
				userId: "u-mem",
			},
		],
		["bw", { ...task, status: "planned", teamId: "tm1" }],
		["bw", { ...task, status: "" }],
		["b-def", task],
		["b-def", { ...task, teamId: "tm1" }],
		["b-nocol", { ...task, status: "triage" }],
		["bw", { ...task, status: "nope" }],
		["bw", { ...task, dueDate: "garbage" }],
		["bw", { ...task, dueDate: "+012026-01-01T00:00:00Z" }],
	];
	for (const [board, body] of cases)
		expect(await said("mem", "POST", `/task/${board}`, body)).toMatchSnapshot();
	expect(await stored("task", "title = 'new'", "created_at")).toMatchSnapshot(
		"tasks",
	);
	expect(
		await stored(
			"task_follower",
			"task_id IN (SELECT id FROM task WHERE title = 'new')",
			"created_at, user_id",
		),
	).toMatchSnapshot("followers");
});

test("S5 task numbers: healed, one each, and not used up by a task that failed", async () => {
	const last = async (id: string) =>
		(await pg`SELECT last_task_number AS n FROM board WHERE id = ${id}`)[0].n;
	const { claimTaskNumber, default: claimTaskNumbers } = await load(
		"task/controllers/claim-task-numbers.ts",
	);
	// The counter fell behind the tasks: the next number is a free one.
	await pg`UPDATE board SET last_task_number = 3 WHERE id = 'b1'`;
	expect(await claimTaskNumbers("b1", 5)).toBe(9);
	expect(await last("b1")).toBe(13);
	expect(await claimTaskNumber("b1")).toBe(14);
	await expect(claimTaskNumber("nope")).rejects.toMatchObject({ status: 404 });

	const create = () =>
		call("mem", "POST", "/task/b2", {
			title: "race",
			description: "",
			priority: "low",
			status: "to-do",
		});
	const made = await Promise.all(Array.from({ length: 12 }, create));
	expect(made.map((r) => r.status)).toEqual(Array(12).fill(200));
	expect(new Set(made.map((r) => r.body.number)).size).toBe(12);
	const before = await last("b2");
	await pg`CREATE TRIGGER refuse BEFORE INSERT ON task FOR EACH ROW EXECUTE FUNCTION refuse()`;
	const refused = await create();
	await pg`DROP TRIGGER refuse ON task`;
	expect(refused.status).toBe(500);
	expect(await last("b2")).toBe(before);
	await pg`DELETE FROM task WHERE title = 'race'`;
});

test("S6 changing one task", async () => {
	const steps: Array<[string, string, object?]> = [
		[
			"PUT",
			"/task/w1",
			{
				title: "all of it",
				description: "text",
				startDate: "2021-03-01T10:00:00+02:00",
				dueDate: "2021-03-02",
				priority: "high",
				status: "in-progress",
				boardId: "bw",
				position: 4,
				userId: "u-mem",
			},
		],
		[
			"PUT",
			"/task/w1",
			{
				title: "less",
				description: "text",
				priority: "low",
				status: "planned",
				boardId: "bw",
				position: 5,
			},
		],
		[
			"PUT",
			"/task/w1",
			{
				title: "elsewhere",
				description: "",
				priority: "low",
				status: "to-do",
				boardId: "b1",
				position: 5,
			},
		],
		[
			"PUT",
			"/task/w1",
			{
				title: "between",
				description: "",
				priority: "low",
				status: "to-do",
				boardId: "bw",
				position: 1.5,
			},
		],
		[
			"PUT",
			"/task/w1",
			{
				title: "bad date",
				description: "",
				priority: "low",
				status: "to-do",
				boardId: "bw",
				position: 1,
				dueDate: "+012026-01-01T00:00:00Z",
			},
		],
		["PUT", "/task/status/w2", { status: "in-progress" }],
		["PUT", "/task/status/w2", { status: "duplicate" }],
		["PUT", "/task/status/w2", { status: "archived" }],
		["PUT", "/task/priority/w3", { priority: "urgent" }],
		["PUT", "/task/priority/w3", { priority: "nope" }],
		["PUT", "/task/assignee/w4", { userId: "u-mem" }],
		["PUT", "/task/assignee/w4", { userId: "u-mem" }],
		["PUT", "/task/assignee/w4", { teamId: "tm1" }],
		["PUT", "/task/assignee/w4", { userId: "u-mem", teamId: "tm1" }],
		["PUT", "/task/assignee/w4", { userId: "u-out" }],
		["PUT", "/task/assignee/w4", { teamId: "tm2" }],
		["PUT", "/task/assignee/w4", { userId: "" }],
		["PUT", "/task/due-date/w5", { dueDate: "2021-09-09T09:09:09.999Z" }],
		["PUT", "/task/due-date/w5", {}],
		["PUT", "/task/due-date/w6", { dueDate: "garbage" }],
		["PUT", "/task/archived/w7", { archived: true }],
		["PUT", "/task/archived/w7", { archived: true }],
		["PUT", "/task/archived/w8", { archived: true }],
		["PUT", "/task/archived/w8", { archived: false }],
		["PUT", "/task/following/w9", { following: true }],
		["PUT", "/task/following/w9", { following: true }],
	];
	for (const [method, path, body] of steps)
		expect(await said("own", method, path, body)).toMatchSnapshot(
			`${path} ${JSON.stringify(body)}`,
		);
	expect(
		await stored("task", "id IN ('w1','w2','w3','w4','w5','w6','w7','w8')"),
	).toMatchSnapshot("tasks");
	// A year that PostgreSQL does not read from text is refused, not stored.
	expect(
		await said("own", "PUT", "/task/due-date/w6", {
			dueDate: "+012026-01-01T00:00:00Z",
		}),
	).toBe("500 ");
	expect(
		await stored("task_follower", "task_id IN ('w4','w9')", "created_at"),
	).toMatchSnapshot("followers");
	// Clearing the reminders is the first thing a new due date does.
	expect(await stored("task_reminder_sent", "true")).toMatchSnapshot(
		"reminders",
	);
	// Following is one's own: another's stays, and does not count as mine.
	await call("mem", "PUT", "/task/following/w9", { following: true });
	await call("own", "PUT", "/task/following/w9", { following: false });
	expect(
		(await pg`SELECT user_id FROM task_follower WHERE task_id = 'w9'`).map(
			(f) => f.user_id,
		),
	).toEqual(["u-mem"]);
	expect((await call("own", "GET", "/task/following/w9")).body).toEqual({
		following: false,
	});
});

test("S7 a description keeps its history, a title its activity, in one transaction", async () => {
	const describe = (who: Who, description: string) =>
		said(who, "PUT", "/task/description/w12", { description });
	expect(await describe("mem", "one")).toMatchSnapshot("first");
	// The same author again: still the older restore point.
	await describe("mem", "two");
	await describe("own", "two");
	expect(
		await describe(
			"own",
			'three "\\ <kaneo-mention id="u-view"></kaneo-mention>',
		),
	).toMatchSnapshot("other author, with a mention");
	await call("own", "PUT", "/task/status/w12", { status: "done" });
	expect(await stored("task", "id = 'w12'")).toMatchSnapshot("sealed");
	expect(await stored("task_follower", "task_id = 'w12'")).toMatchSnapshot(
		"follower",
	);

	const activity = () =>
		stored(
			"activity",
			"task_id = 'w13' AND type = 'title_changed'",
			"created_at",
		);
	const rename = (who: Who, title: string) =>
		said(who, "PUT", "/task/title/w13", { title });
	expect(await rename("mem", "a")).toMatchSnapshot("title");
	expect(await activity()).toMatchSnapshot("renamed once");
	// `created_at` is the database's own clock, and this one is 7 hours ahead.
	await pg`UPDATE activity SET created_at = now() AT TIME ZONE 'UTC' WHERE task_id = 'w13'`;
	await rename("mem", "b");
	expect(await activity()).toMatchSnapshot("renamed again within the minute");
	await rename("mem", "b");
	await rename("own", "c");
	expect((await activity()).split("\n")).toHaveLength(2);

	await pg`CREATE TRIGGER refuse BEFORE INSERT ON activity FOR EACH ROW
		WHEN (NEW.type = 'title_changed') EXECUTE FUNCTION refuse()`;
	const refused = await rename("mem", "d");
	await pg`DROP TRIGGER refuse ON activity`;
	expect(refused).toBe("500 ");
	expect((await pg`SELECT title FROM task WHERE id = 'w13'`)[0].title).toBe(
		"c",
	);
});

test("S8 moving a task: number, place, assets and projects go along or nothing does", async () => {
	const move = (who: Who, id: string, body: object) =>
		said(who, "PUT", `/task/move/${id}`, body);
	const all = async (id: string) =>
		[
			await stored("task", `id = '${id}'`),
			await stored("asset", `task_id = '${id}'`),
			await stored("project_ticket", `task_id = '${id}'`),
		].join("\n");
	const untouched = await all("w10");
	await pg`CREATE TRIGGER refuse BEFORE UPDATE ON asset FOR EACH ROW EXECUTE FUNCTION refuse()`;
	expect(await move("mem", "w10", { destinationBoardId: "b2" })).toBe("500 ");
	await pg`DROP TRIGGER refuse ON asset`;
	expect(await all("w10")).toBe(untouched);

	for (const [who, id, body] of [
		["mem", "w10", { destinationBoardId: "bw" }],
		["mem", "w10", { destinationBoardId: "nope" }],
		["mem", "w10", { destinationBoardId: "b-nocol" }],
		["mem", "w10", { destinationBoardId: "b2", destinationStatus: "done" }],
		["mem", "w10", { destinationBoardId: "b2" }],
		// Eve is a member of both organizations.
		["two", "w11", { destinationBoardId: "c1", destinationStatus: "done" }],
	] as Array<[Who, string, object]>)
		expect(await move(who, id, body)).toMatchSnapshot(
			`${id} ${JSON.stringify(body)}`,
		);
	expect(await all("w10")).toMatchSnapshot("w10");
	expect(await all("w11")).toMatchSnapshot("w11 left its project");
});

test("S9 bulk changes", async () => {
	// The tasks are read without an order, so theirs is not promised.
	const bulk = async (
		operation: string,
		taskIds: string[],
		value?: string | null,
	) =>
		(await said("own", "PATCH", "/task/bulk", { operation, taskIds, value }))
			.split("\n")
			.sort()
			.join("\n");
	const steps: Array<[string, string[], (string | null)?]> = [
		["updateStatus", ["k1", "k2", "t-b2"], "to-do"],
		["updateStatus", ["k1", "k2"], "in-progress"],
		["updateStatus", ["k1"], "triage"],
		["updateStatus", ["k1"], "nope"],
		["updateStatus", ["k1"], ""],
		["updatePriority", ["k1", "k2", "gone"], "urgent"],
		["updatePriority", ["k1"], "nope"],
		["updateAssignee", ["k1", "k2"], "u-mem"],
		["updateAssignee", ["k2"], ""],
		["updateTeam", ["k2"], "tm1"],
		["updateTeam", ["k2"], null],
		["addLabel", ["k1", "k2"], "l-bug"],
		["addLabel", ["k2", "k3"], "l-bug"],
		["addLabel", ["k3"], "nope"],
		["removeLabel", ["k8"], "l-k9"],
		["removeLabel", ["k9"], "l-k9"],
		["updateDueDate", ["k3", "k4"], "2021-10-10T10:10:10+10:00"],
		["updateDueDate", ["k3"], null],
		["updateDueDate", ["k3"], "garbage"],
		["updateDueDate", ["k4"], "+012026-01-01T00:00:00Z"],
		["archive", ["k5", "k6"]],
		["archive", ["k5", "k7"]],
		["unarchive", ["k6", "k8"]],
		["delete", ["k7", "k8"]],
		["delete", ["k7"]],
		["updatePriority", ["k1"]],
		["updatePriority", ["k1", "t-c"], "low"],
	];
	for (const [operation, tasks, value] of steps)
		expect(await bulk(operation, tasks, value)).toMatchSnapshot(
			`${operation} ${tasks.join(",")} ${value}`,
		);
	expect(await stored("task", "board_id = 'bk'")).toMatchSnapshot("tasks");
	expect(
		await stored(
			"label",
			"task_id LIKE 'k%' OR id IN ('l-bug', 'l-k9')",
			"task_id, name",
		),
	).toMatchSnapshot("labels");
});

test("S10 order of a board: only its own tasks, each once, in a status it has", async () => {
	const reorder = (tasks: object[]) =>
		said("mem", "PATCH", "/task/reorder/bk", { tasks });
	const at = (id: string, position: number, status: string) => ({
		id,
		position,
		status,
	});
	for (const tasks of [
		[at("k1", 7, "done"), at("k2", 0, "planned"), at("k3", 3, "bk-to-do")],
		[at("k1", 1, "done"), at("k1", 2, "done")],
		[at("k1", 1, "done"), at("t1", 2, "done")],
		[at("k1", 1, "nope")],
		[at("k1", 3_000_000_000, "done")],
	])
		expect(await reorder(tasks)).toMatchSnapshot(JSON.stringify(tasks));
	expect(await stored("task", "id IN ('k1','k2','k3')")).toMatchSnapshot(
		"tasks",
	);
	expect((await call("mem", "GET", "/task/t1")).body.position).toBe(1);
});

test("S11 import: bad fields are mapped, a bad row does not stop the others", async () => {
	const { status, body } = await call("mem", "POST", "/task/import/b-nocol", {
		tasks: [
			{ title: "i1", status: "planned", priority: "high", userId: "u-mem" },
			{ title: "i2", status: "odd", priority: "odd", description: "d" },
			{ title: "i3", status: "triage", dueDate: "garbage" },
			{ title: "i4", status: "triage", dueDate: "+012026-01-01T00:00:00Z" },
			{
				title: "i5",
				status: "triage",
				startDate: "2021-01-01T00:00:00+07:00",
				dueDate: null,
			},
		],
	});
	expect(status).toBe(200);
	// The text of a database error is the driver's own.
	expect(typeof body.results.tasks[3].error).toBe("string");
	body.results.tasks[3].error = "<database error>";
	expect(
		[JSON.stringify(body), ...published].map(plain).join("\n"),
	).toMatchSnapshot("answer");
	expect(
		await stored("task", "board_id = 'b-nocol' AND title LIKE 'i%'", "number"),
	).toMatchSnapshot("tasks");
	expect(
		await said("mem", "POST", "/task/import/b-nocol", { tasks: [] }),
	).toMatchSnapshot("nothing");
});

test("S12 trash: deleted, restored, gone, and purged by age", async () => {
	for (const [method, path] of [
		["DELETE", "/task/w20"],
		["DELETE", "/task/w20"],
		["GET", "/task/w20"],
		["POST", "/task/trash/w20/restore"],
		["POST", "/task/trash/w20/restore"],
		["DELETE", "/task/trash/w20"],
		["DELETE", "/task/w20"],
		["DELETE", "/task/trash/w20"],
		["DELETE", "/task/trash/w20"],
	] as const)
		expect(await said("own", method, path)).toMatchSnapshot(
			`${method} ${path}`,
		);
	expect(await stored("task", "id = 'w20'")).toBe("");

	const { purgeTrashedTasks } = await load(
		"task/controllers/purge-trashed-tasks.ts",
	);
	await pg`UPDATE organization SET trash_retention_days = 10 WHERE id = 'o2'`;
	await pg`UPDATE task SET deleted_at = '2021-06-01 00:00:00' WHERE id IN ('w18', 't-c')`;
	await pg`UPDATE task SET deleted_at = '2021-06-01 00:00:01' WHERE id = 'w17'`;
	const at = (iso: string, organizationId?: string) =>
		purgeTrashedTasks({ now: new Date(iso), organizationId });
	expect(await at("2021-06-11T00:00:00Z")).toEqual({
		purgedCount: 0,
		purgedTaskIds: [],
	});
	expect(await at("2021-06-11T00:00:01Z", "o1")).toEqual({
		purgedCount: 0,
		purgedTaskIds: [],
	});
	expect(await at("2021-06-11T00:00:01Z")).toEqual({
		purgedCount: 1,
		purgedTaskIds: ["t-c"],
	});
	expect(await at("2021-07-01T00:00:01Z", "o1")).toEqual({
		purgedCount: 1,
		purgedTaskIds: ["w18"],
	});
	expect(await stored("task", "id = 't-c'")).toBe("");
	await pg`UPDATE task SET deleted_at = NULL WHERE id = 'w17'`;
	await pg`INSERT INTO task (id, board_id, number, title, column_id) VALUES ('t-c', 'c1', 1, 'theirs', 'c1-to-do')`;
});

test("S13 images of a task", async () => {
	const file = {
		filename: "Shot 1.PNG",
		contentType: "image/png",
		size: 12,
		surface: "description",
	};
	const upload = await call("mem", "PUT", "/task/image-upload/w14", file);
	expect(upload.status).toBe(200);
	const { key } = upload.body;
	expect(plain(key).replace(/\d{13}/, "<ms>")).toMatch(
		/^organization\/o1\/board\/bw\/task\/w14\/descriptions\/shot-1-<ms>-<id \d+>\.png$/,
	);
	const finalize = (body: object, who: Who = "mem") =>
		said(who, "POST", "/task/image-upload/w14/finalize", body);
	expect(await finalize({ ...file, key })).toMatchSnapshot("finalized");
	const asset = async () =>
		(await stored("asset", "task_id = 'w14'")).replace(/\d{13}/, "<ms>");
	expect(await asset()).toMatchSnapshot("image");
	expect(
		await finalize(
			{ ...file, key: ` ${key} `, contentType: "text/plain", size: 13 },
			"own",
		),
	).toMatchSnapshot("again: the same asset");
	expect(await asset()).toMatchSnapshot("attachment");
	expect(
		await finalize({ ...file, key: key.replace("w14", "w15") }),
	).toMatchSnapshot("a key of another task");
	expect(await finalize({ ...file, key, size: 1.5 })).toMatchSnapshot(
		"half a byte",
	);
	expect(await finalize({ ...file, key, size: 0 })).toMatchSnapshot("nothing");
});

test("S14 relations between tasks", async () => {
	const relate = (sourceTaskId: string, targetTaskId: string, type: string) =>
		said("own", "POST", "/task-relation", {
			sourceTaskId,
			targetTaskId,
			relationType: type,
		});
	expect(await said("own", "GET", "/task-relation/board/b1")).toMatchSnapshot(
		"board, for who sees every board",
	);
	expect(await said("mem", "GET", "/task-relation/board/b1")).toMatchSnapshot(
		"board, without the hidden parent",
	);
	expect(await said("mem", "GET", "/task-relation/board/b-nocol")).toBe(
		'200 {"relations":[],"foreignTasks":[]}',
	);
	expect(await said("own", "GET", "/task-relation/t1")).toMatchSnapshot("t1");
	expect(await said("own", "GET", "/task-relation/t4")).toBe("200 []");
	for (const [from, to, type] of [
		["w3", "w3", "blocks"],
		["w3", "nope", "blocks"],
		["nope", "w3", "blocks"],
		["w3", "t-c", "blocks"],
		["w3", "w4", "blocks"],
		["w3", "w4", "blocks"],
		["w4", "w3", "blocks"],
		["w3", "w4", "related"],
		["w3", "w4", "subtask"],
		["w4", "w5", "subtask"],
		["w5", "w6", "subtask"],
		["w6", "w7", "subtask"],
	])
		expect(await relate(from, to, type)).toMatchSnapshot(
			`${from} ${type} ${to}`,
		);
	await pg`UPDATE board SET subtask_depth_limit = 1 WHERE id = 'b2'`;
	expect(await relate("t-b2", "w8", "subtask")).toMatchSnapshot(
		"no nesting on this board",
	);
	expect(await said("own", "DELETE", "/task-relation/r-w")).toMatchSnapshot(
		"deleted",
	);
	expect(await said("own", "DELETE", "/task-relation/r-w")).toMatchSnapshot(
		"deleted twice",
	);
	expect(
		await stored("task_relation", "source_task_id LIKE 'w%'", "created_at"),
	).toMatchSnapshot("rows");
});

test("S15 templates of an organization, and of no other", async () => {
	const data = {
		title: "t",
		description: null,
		priority: null,
		startDate: null,
		dueDate: null,
		labels: ["b", "a"],
		dueDateOffset: "+2d",
	};
	const at = "/task-template/organization/o1";
	expect(await said("mem", "GET", at)).toMatchSnapshot("list");
	const made = await call("own", "POST", at, { name: " N ", data });
	expect(plain(made.text)).toMatchSnapshot("made");
	const id = made.body.id;
	expect((await call("own", "POST", at, { name: "N", data })).status).toBe(500);
	expect(
		await said("own", "PUT", `${at}/${id}`, {
			name: "M",
			data: { ...data, labels: [] },
		}),
	).toMatchSnapshot("changed");
	expect(await stored("task_template", `id = '${id}'`)).toMatchSnapshot("row");
	// Another organization's template is not found from here.
	for (const method of ["PUT", "DELETE"]) {
		const res = await call(
			"own",
			method,
			`${at}/tt3`,
			method === "PUT" ? { name: "X", data } : undefined,
		);
		expect([res.status, res.text]).toEqual([200, ""]);
	}
	expect(await stored("task_template", "id = 'tt3'")).toMatchSnapshot("theirs");
	expect(await said("own", "DELETE", `${at}/${id}`)).toMatchSnapshot("deleted");
	expect(await stored("task_template", `id = '${id}'`)).toBe("");
});

/** What another organization's owner, a viewer, a key that may only read, and
 * nobody get; and what a member gets for the same on a hidden board. */
test("S16 who is refused, on every route", async () => {
	const task = {
		title: "x",
		description: "",
		priority: "low",
		status: "to-do",
	};
	const data = {
		title: "",
		description: null,
		priority: null,
		startDate: null,
		dueDate: null,
	};
	const file = {
		filename: "a.png",
		contentType: "image/png",
		size: 1,
		surface: "comment",
		key: "k",
	};
	type Route = [method: string, path: string, body?: object];
	const reads: Array<(task: string, board: string) => Route> = [
		(_, b) => ["GET", `/task/tasks/${b}`],
		(t) => ["GET", `/task/${t}`],
		(t) => ["GET", `/task/${t}/repo-links`],
		(_, b) => ["GET", `/task/export/${b}`],
		(_, b) => ["GET", `/task/trash/board/${b}`],
		(t) => ["GET", `/task/following/${t}`],
		(_, b) => ["GET", `/task-relation/board/${b}`],
		(t) => ["GET", `/task-relation/${t}`],
	];
	const writes: Array<(task: string, board: string) => Route> = [
		(_, b) => ["POST", `/task/${b}`, task],
		(t, b) => [
			"PATCH",
			`/task/reorder/${b}`,
			{ tasks: [{ id: t, position: 0, status: "to-do" }] },
		],
		(t) => ["PUT", `/task/move/${t}`, { destinationBoardId: "b1" }],
		(t, b) => ["PUT", `/task/${t}`, { ...task, boardId: b, position: 1 }],
		(_, b) => ["POST", `/task/import/${b}`, { tasks: [] }],
		(t) => ["PUT", `/task/status/${t}`, { status: "done" }],
		(t) => ["PUT", `/task/archived/${t}`, { archived: true }],
		(t) => ["PUT", `/task/priority/${t}`, { priority: "low" }],
		(t) => ["PUT", `/task/due-date/${t}`, {}],
		(t) => ["PUT", `/task/title/${t}`, { title: "x" }],
		(t) => ["PUT", `/task/image-upload/${t}`, file],
		(t) => ["POST", `/task/image-upload/${t}/finalize`, file],
		(t) => ["PUT", `/task/description/${t}`, { description: "x" }],
		...["updateStatus", "updatePriority", "updateDueDate", "archive"].map(
			(operation) =>
				(t: string): Route => [
					"PATCH",
					"/task/bulk",
					{ operation, taskIds: [t], value: "done" },
				],
		),
	];
	// A member may not assign or delete, so an admin's own refusals are asked too.
	const more: Array<(task: string, board: string) => Route> = [
		(t) => ["PUT", `/task/assignee/${t}`, { userId: null }],
		(t) => ["DELETE", `/task/${t}`],
		(t) => ["POST", `/task/trash/${t}/restore`],
		(t) => ["DELETE", `/task/trash/${t}`],
		...["updateAssignee", "updateTeam", "delete"].map(
			(operation) =>
				(t: string): Route => [
					"PATCH",
					"/task/bulk",
					{ operation, taskIds: [t], value: null },
				],
		),
	];
	const rows = () => stored("task", "id IN ('w16', 't-hid')");
	const before = await rows();
	const got: string[] = [];
	const want: string[] = [];
	const ask = async (who: Who, route: Route, status: number) => {
		const name = `${who} ${route[0]} ${route[1]} ${route[2] ? JSON.stringify(route[2]) : ""}`;
		got.push(`${name} ${(await call(who, ...route)).status}`);
		want.push(`${name} ${status}`);
	};
	for (const route of reads) {
		await ask("none", route("w16", "bw"), 401);
		await ask("out", route("w16", "bw"), 403);
		await ask("view", route("w16", "bw"), 200);
		await ask("mem", route("t-hid", "b-hid"), 404);
		await ask("mem", route("t-vis", "b-vis"), 200);
	}
	for (const route of [...writes, ...more]) {
		await ask("none", route("w16", "bw"), 401);
		await ask("out", route("w16", "bw"), 403);
		await ask("view", route("w16", "bw"), 403);
		await ask("key", route("w16", "bw"), 403);
		await ask("mem", route("t-hid", "b-hid"), 404);
		// Seen, but not theirs to change.
		await ask("mem", route("t-vis", "b-vis"), 404);
	}
	for (const route of more) await ask("mem", route("w16", "bw"), 403);
	for (const [method, path, body] of [
		["GET", "/task/parent-candidates/o1"],
		["GET", "/task/trash/organization/o1"],
		["GET", "/task-template/organization/o1"],
	] as Route[])
		await ask("out", [method, path, body], 403);
	for (const route of [
		["POST", "/task-template/organization/o1", { name: "x", data }],
		["PUT", "/task-template/organization/o1/tt1", { name: "x", data }],
		["DELETE", "/task-template/organization/o1/tt1"],
	] as Route[]) {
		await ask("out", route, 403);
		await ask("mem", route, 403);
		await ask("key", route, 403);
	}
	await ask("out", ["DELETE", "/task-relation/r-sub"], 403);
	await ask("view", ["DELETE", "/task-relation/r-sub"], 403);
	await ask("key", ["DELETE", "/task-relation/r-sub"], 403);
	expect(got).toEqual(want);
	expect(await rows()).toBe(before);
	expect(await stored("task_relation", "id = 'r-sub'")).not.toBe("");
	expect(await stored("task_template", "id = 'tt1'")).toContain('"A"');
});

test("S17 what is on a hidden board shows nowhere else either", async () => {
	const ids = async (who: Who, path: string) =>
		(await call(who, "GET", path)).body.map((t: { id: string }) => t.id);
	const candidates = "/task/parent-candidates/o1";
	expect(await ids("own", candidates)).toContain("t-hid");
	expect(await ids("mem", candidates)).not.toContain("t-hid");
	expect(await ids("mem", candidates)).toContain("t-vis");
	const trash = "/task/trash/organization/o1";
	expect(await ids("own", trash)).toContain("t-hid-gone");
	expect(await ids("mem", trash)).not.toContain("t-hid-gone");
	expect(await ids("mem", trash)).toContain("t8");
	// A page is as long as asked, also when a hidden task would come first.
	await pg`UPDATE task SET assignee_id = 'u-mem', updated_at = '2031-01-01' WHERE id = 't-hid'`;
	expect(await ids("mem", "/task/my-tasks?limit=1")).toHaveLength(1);
	expect(await ids("mem", "/task/my-tasks")).not.toContain("t-hid");
	await pg`UPDATE board SET org_privilege = 'view' WHERE id = 'b-hid'`;
	expect(await ids("mem", "/task/my-tasks?limit=1")).toEqual(["t-hid"]);
	await pg`UPDATE board SET org_privilege = 'none' WHERE id = 'b-hid'`;
	const relations = "/task-relation/t3";
	expect((await ids("own", relations)).sort()).toEqual([
		"r-hid",
		"r-out",
		"r-two",
	]);
	expect((await ids("mem", relations)).sort()).toEqual(["r-out", "r-two"]);
	// A task that moved to another organization, relations and all.
	await pg`INSERT INTO task_relation (id, source_task_id, target_task_id, relation_type)
		VALUES ('r-far', 't4', 't-c', 'blocks')`;
	expect(await ids("own", "/task-relation/t4")).toEqual([]);
	const board = await call("own", "GET", "/task-relation/board/b1");
	expect(board.text).toContain("r-hid");
	expect(board.text).not.toContain("r-far");
	expect(board.text).not.toContain("theirs");

	// The badge of a parent, on a board that shows its child.
	const parents = async (who: Who, path: string) => {
		const { body } = await call(who, "GET", path);
		return (body.data ?? body).columns
			.flatMap((column: { tasks: unknown[] }) => column.tasks)
			.map((t: { parentTask: { id: string } | null }) => t.parentTask?.id);
	};
	const parent = (id: string) =>
		pg`UPDATE task_relation SET source_task_id = ${id} WHERE id IN ('r-p1', 'r-p2')`;
	await pg`INSERT INTO task_relation (id, source_task_id, target_task_id, relation_type)
		VALUES ('r-p1', 't-hid', 't-pub', 'subtask'), ('r-p2', 't-hid', 't-vis', 'subtask')`;
	expect(await parents("own", "/task/tasks/b-vis")).toEqual(["t-hid"]);
	expect(await parents("view", "/task/tasks/b-vis")).toEqual([undefined]);
	expect(await parents("none", "/public-board/b-pub")).toEqual([undefined]);
	for (const [id, inside, outside] of [
		["t-b2", "t-b2", undefined],
		["t-pub-gone", undefined, undefined],
		["t-c", undefined, undefined],
	] as const) {
		await parent(id);
		expect(await parents("own", "/task/tasks/b-vis"), id).toEqual([inside]);
		expect(await parents("none", "/public-board/b-pub"), id).toEqual([outside]);
	}
	await pg`UPDATE board SET is_public = true WHERE id = 'b2'`;
	await parent("t-b2");
	expect(await parents("none", "/public-board/b-pub")).toEqual(["t-b2"]);
	await pg`UPDATE board SET is_public = false WHERE id = 'b2'`;
	await pg`DELETE FROM task_relation WHERE id IN ('r-p1', 'r-p2')`;
});

test("S18 a move needs the destination too", async () => {
	const before = await stored("task", "id = 'w16'");
	const last = () =>
		pg`SELECT id, last_task_number FROM board ORDER BY id`.then((rows) =>
			JSON.stringify(rows),
		);
	const numbers = await last();
	const move = async (who: Who, destinationBoardId: string, query = "") =>
		(await call(who, "PUT", `/task/move/w16${query}`, { destinationBoardId }))
			.status;
	expect(await move("mem", "c1")).toBe(403);
	expect(await move("mem", "c1", "?destinationBoardId=b2")).toBe(403);
	expect(await move("mem", "b-hid")).toBe(404);
	expect(await move("mem", "b-vis")).toBe(404);
	// In both organizations, but there only to look.
	await pg`UPDATE organization_member SET role = 'viewer' WHERE id = 'om6'`;
	expect(await move("two", "c1")).toBe(403);
	// One who may change tasks there, but not add any.
	await pg`INSERT INTO organization_role (id, organization_id, role, permission)
		VALUES ('or-fix', 'o2', 'fixer', '{"task":["read","update"]}')`;
	await pg`UPDATE organization_member SET role = 'fixer' WHERE id = 'om6'`;
	expect(await move("two", "c1")).toBe(403);
	await pg`UPDATE organization_member SET role = 'member' WHERE id = 'om6'`;
	expect(await stored("task", "id = 'w16'")).toBe(before);
	expect(await last()).toBe(numbers);
	// What it had of the old organization stays there; who is in both stays on it.
	await pg`UPDATE task SET assignee_id = 'u-mem', team_assignee_id = 'tm1', milestone_id = 'ms1' WHERE id = 'w16'`;
	await pg`UPDATE task SET assignee_id = 'u-two' WHERE id = 'w17'`;
	await pg`INSERT INTO label (id, name, color, task_id, organization_id) VALUES ('l-w16', 'goes', '#1', 'w16', 'o1')`;
	// The old organization's repository writes to a task, and is written to.
	await pg.unsafe(`INSERT INTO integration (id, board_id, type, config) VALUES ('in-w16', 'bw', 'github', '{}');
		INSERT INTO task_repo_item_link (id, task_id, repo_issue_id, sync_enabled) VALUES ('ril-w16', 'w16', 'ri1', true);
		INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url) VALUES
			('x-sync', 'w16', 'in-w16', 'issue', '7', 'https://g.test/7'), ('x-hand', 'w16', NULL, 'link', 'h', 'https://h.test')`);
	const all = async (id: string) => ({
		...(
			await pg`SELECT board_id, assignee_id, team_assignee_id, milestone_id,
				ARRAY(SELECT organization_id FROM label WHERE task_id = task.id) AS labels,
				ARRAY(SELECT id FROM task_repo_item_link WHERE task_id = task.id) AS issues,
				ARRAY(SELECT id FROM external_link WHERE task_id = task.id ORDER BY id) AS links
				FROM task WHERE id = ${id}`
		)[0],
	});
	// Within the organization all of it stays.
	const kept = await all("w16");
	expect(await move("mem", "b2")).toBe(200);
	expect(await all("w16")).toEqual({ ...kept, board_id: "b2" });
	const byAgent = await fetch(`${base}/api/task/move/w16`, {
		method: "PUT",
		headers: await agentOf("u-two", "o1"),
		body: JSON.stringify({ destinationBoardId: "c1" }),
	});
	expect(byAgent.status).toBe(403);
	expect(await move("two", "c1")).toBe(200);
	expect(await all("w16")).toEqual({
		board_id: "c1",
		assignee_id: null,
		team_assignee_id: null,
		milestone_id: null,
		labels: ["o2"],
		issues: [],
		links: ["x-hand"],
	});
	const both = await call("two", "PUT", "/task/move/w17", {
		destinationBoardId: "c1",
	});
	expect(both.body.task.userId).toBe("u-two");
});

test("S19 a relation needs both tasks seen and one of them editable", async () => {
	await pg`INSERT INTO task (id, board_id, number, title) VALUES
		('t-vis2', 'b-vis', 3, 'also visible'), ('t-hid2', 'b-hid', 3, 'also hidden')`;
	const relate = async (who: Who, from: string, to: string) =>
		(
			await call(who, "POST", "/task-relation", {
				sourceTaskId: from,
				targetTaskId: to,
				relationType: "blocks",
			})
		).status;
	expect(await relate("none", "w15", "w14")).toBe(401);
	expect(await relate("out", "w15", "w14")).toBe(403);
	expect(await relate("view", "w15", "w14")).toBe(403);
	expect(await relate("key", "w15", "w14")).toBe(403);
	expect(await relate("mem", "t-hid", "w15")).toBe(404);
	expect(await relate("mem", "w15", "t-hid")).toBe(404);
	expect(await relate("mem", "t-vis", "t-vis2")).toBe(404);
	expect(
		await stored(
			"task_relation",
			"source_task_id IN ('w15', 't-vis', 't-hid')",
		),
	).toContain('"r-hid"');
	expect(await relate("mem", "t-vis", "w15")).toBe(200);
	// An agent's key is for its own organization.
	const agent = await agentOf("u-own", "o2");
	for (const [method, path, body] of [
		[
			"POST",
			"/task-relation",
			{ sourceTaskId: "w15", targetTaskId: "w14", relationType: "blocks" },
		],
		["DELETE", "/task-relation/r-two", undefined],
		[
			"PATCH",
			"/task/bulk",
			{ operation: "updatePriority", taskIds: ["w15"], value: "high" },
		],
	] as const) {
		const byAgent = await fetch(`${base}/api${path}`, {
			method,
			headers: agent,
			body: body && JSON.stringify(body),
		});
		expect(byAgent.status, path).toBe(403);
	}

	await pg`INSERT INTO task_relation (id, source_task_id, target_task_id, relation_type)
		VALUES ('r-vis', 't-vis', 't-vis2', 'related'), ('r-hid2', 't-hid', 't-hid2', 'related'), ('r-half', 't-hid', 'w15', 'related')`;
	const drop = async (id: string) =>
		(await call("mem", "DELETE", `/task-relation/${id}`)).status;
	expect(await drop("r-vis")).toBe(404);
	expect(await drop("r-hid2")).toBe(404);
	expect(await drop("r-half")).toBe(200);
	expect(await stored("task_relation", "id IN ('r-vis', 'r-hid2')")).toContain(
		'"r-vis"',
	);
});

test("S20 a bulk change is all or nothing, and stays within the organization", async () => {
	const bulk = async (
		who: Who,
		operation: string,
		taskIds: string[],
		value?: string,
	) => {
		const res = await call(who, "PATCH", "/task/bulk", {
			operation,
			taskIds,
			value,
		});
		return `${res.status} ${res.status === 200 ? res.body.updatedCount : res.text}`;
	};
	const before = await stored("task", "id IN ('k3', 't-hid', 't-vis')");
	for (const hidden of ["t-hid", "t-vis"])
		expect(await bulk("mem", "updatePriority", ["k3", hidden], "urgent")).toBe(
			"404 Board not found",
		);
	const stranger = "400 User does not belong to the organization";
	expect(await bulk("own", "updateAssignee", ["k3"], "u-out")).toBe(stranger);
	expect(await bulk("own", "updateTeam", ["k3"], "tm2")).toBe(
		"400 Team does not belong to the organization",
	);
	expect(await stored("task", "id IN ('k3', 't-hid', 't-vis')")).toBe(before);
	// A label is copied to the task, so another organization's would be read.
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		VALUES ('l-ours', 'ours', '#2', 'k4', 'o1')`;
	expect(await bulk("mem", "addLabel", ["k3"], "l-theirs")).toBe(
		"404 Label not found",
	);
	expect(await bulk("mem", "addLabel", ["k3"], "l-ours")).toBe("200 1");
	expect(await bulk("view", "addLabel", ["k3"], "l-bug")).toBe(
		"403 Insufficient permissions",
	);
	expect(await bulk("view", "removeLabel", ["k4"], "l-ours")).toBe(
		"403 Insufficient permissions",
	);
	// A member may change tasks, but not assign or delete them.
	for (const operation of ["updateAssignee", "updateTeam", "delete"])
		expect(await bulk("mem", operation, ["k3"], "")).toBe(
			"403 Insufficient permissions",
		);
	expect(await bulk("mem", "updatePriority", ["k3"], "urgent")).toBe("200 1");
	// As before, being an instance admin is not enough here.
	await pg`UPDATE "user" SET role = 'admin' WHERE id = 'u-out'`;
	expect(await bulk("out", "updatePriority", ["k3"], "low")).toStartWith(
		"403 ",
	);
	await pg`UPDATE "user" SET role = NULL WHERE id = 'u-out'`;
});

test("S21 a task is given to nobody outside its organization", async () => {
	const task = {
		title: "given",
		description: "",
		priority: "low",
		status: "to-do",
	};
	const numbers = async () =>
		(await pg`SELECT last_task_number AS n FROM board WHERE id = 'bw'`)[0].n;
	const before = await numbers();
	const user = "400 User does not belong to the organization";
	const team = "400 Team does not belong to the organization";
	expect(
		await said("mem", "POST", "/task/bw", { ...task, userId: "u-out" }),
	).toBe(user);
	expect(
		await said("mem", "POST", "/task/bw", { ...task, teamId: "tm2" }),
	).toBe(team);
	expect(await numbers()).toBe(before);
	const put = (userId: string) =>
		said("mem", "PUT", "/task/w15", {
			...task,
			boardId: "bw",
			position: 1,
			userId,
		});
	expect(await put("u-out")).toBe(user);
	expect(await stored("task", "title = 'given'")).toBe("");
	// Who left keeps the task when somebody else edits it.
	await pg`UPDATE task SET assignee_id = 'u-out' WHERE id = 'w15'`;
	expect(await put("u-out")).toStartWith("200 ");
	const imported = await call("mem", "POST", "/task/import/b2", {
		tasks: [
			{ title: "imported 1", status: "to-do", userId: "u-out" },
			{ title: "imported 2", status: "to-do", userId: "u-mem" },
		],
	});
	expect(
		imported.body.results.tasks.map(
			(r: { success: boolean; error?: string }) => r.error ?? r.success,
		),
	).toEqual(["User does not belong to the organization", true]);
	expect(await pg`SELECT 1 FROM task WHERE title = 'imported 1'`).toHaveLength(
		0,
	);

	// Nor is somebody outside told about it by a mention.
	const mention = (id: string) => `<kaneo-mention id="${id}"></kaneo-mention>`;
	const about = mention("u-out") + mention("nobody") + mention("u-view");
	const created = await call("mem", "POST", "/task/bw", {
		...task,
		description: about,
	});
	expect(created.status).toBe(200);
	const edited = await call("mem", "PUT", "/task/description/w14", {
		description: about,
	});
	expect(edited.status).toBe(200);
	for (const id of [created.body.id, "w14"]) {
		const told = await pg`SELECT user_id FROM notification
			WHERE resource_id = ${id} AND type = 'task_mention'`;
		expect(told.map((n) => n.user_id)).toEqual(["u-view"]);
		const following = await pg`SELECT user_id FROM task_follower
			WHERE task_id = ${id} AND user_id NOT IN ('u-mem', 'u-view')`;
		expect(following).toHaveLength(0);
	}
});

/** Answers `ask`, whose `waiting` statements meet a change that is not
 * committed yet and wait for it. */
const meanwhile = async <T>(
	change: (tx: typeof pg) => Promise<unknown>,
	ask: () => Promise<T>,
	waiting = 1,
): Promise<T> => {
	let answer: Promise<T> | undefined;
	await pg.begin(async (tx) => {
		await change(tx as unknown as typeof pg);
		answer = ask();
		const blocked = async () =>
			(await pg`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'`)
				.length;
		for (let i = 0; i < 100 && (await blocked()) < waiting; i++)
			await Bun.sleep(20);
		expect(await blocked()).toBe(waiting);
	});
	return answer as Promise<T>;
};

test("S22 what somebody else changed in the meantime counts", async () => {
	await pg`INSERT INTO task (id, board_id, number, title, status, deleted_at) VALUES
		('m1', 'bw', 901, 'm1', 'to-do', NULL), ('m2', 'bw', 902, 'm2', 'to-do', '2021-01-01'),
		('m3', 'bw', 903, 'm3', 'to-do', NULL), ('m4', 'bw', 904, 'm4', 'to-do', NULL)`;
	// Deleted twice at once: once.
	const twice = await meanwhile(
		(tx) => tx`SELECT 1 FROM task WHERE id = 'm1' FOR UPDATE`,
		() =>
			Promise.all([
				call("own", "DELETE", "/task/m1"),
				call("own", "DELETE", "/task/m1"),
			]),
		2,
	);
	expect(twice.map((r) => r.status).sort()).toEqual([200, 404]);

	// Restored while the purge was under way: kept.
	const { purgeTrashedTasks } = await load(
		"task/controllers/purge-trashed-tasks.ts",
	);
	const purged = await meanwhile(
		(tx) => tx`UPDATE task SET deleted_at = NULL WHERE id = 'm2'`,
		() =>
			purgeTrashedTasks({
				now: new Date("2021-03-01T00:00:00Z"),
				organizationId: "o1",
			}),
	);
	expect(purged).toEqual({ purgedCount: 0, purgedTaskIds: [] });
	expect(await stored("task", "id = 'm2'")).not.toBe("");

	// Moved away while its old board was put in order: left alone.
	const reordered = await meanwhile(
		(tx) => tx`UPDATE task SET board_id = 'b2' WHERE id = 'm3'`,
		() =>
			call("mem", "PATCH", "/task/reorder/bw", {
				tasks: [{ id: "m3", position: 77, status: "done" }],
			}),
	);
	expect(reordered.status).toBe(200);
	const [m3] =
		await pg`SELECT board_id, position, status FROM task WHERE id = 'm3'`;
	expect({ ...m3 }).toEqual({ board_id: "b2", position: 0, status: "to-do" });

	// Moved by somebody else in the meantime: what was checked holds no more.
	await pg`INSERT INTO task (id, board_id, number, title, status) VALUES ('m5', 'bw', 905, 'm5', 'to-do')`;
	const late = await meanwhile(
		(tx) => tx`UPDATE task SET board_id = 'c1' WHERE id = 'm5'`,
		() => call("mem", "PUT", "/task/move/m5", { destinationBoardId: "b2" }),
	);
	expect(late.status).toBe(409);
	expect(
		(await pg`SELECT board_id FROM task WHERE id = 'm5'`)[0].board_id,
	).toBe("c1");

	// Moved to a hidden board after the check: not changed, not deleted, and
	// nobody is told that it was.
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		VALUES ('l-m3', 'stays', '#111', 'm3', 'o1')`;
	const labels = await stored("label", "task_id = 'm3'");
	for (const [who, operation, value] of [
		["mem", "updateStatus", "review"],
		["mem", "updatePriority", "urgent"],
		["own", "updateAssignee", "u-mem"],
		["mem", "updateDueDate", "2027-01-01T00:00:00.000Z"],
		["mem", "addLabel", "l-bug"],
		["mem", "removeLabel", "l-m3"],
		["mem", "archive", undefined],
		["own", "delete", undefined],
	] as const) {
		published.length = 0;
		const bulk = await meanwhile(
			(tx) => tx`UPDATE task SET board_id = 'b-hid' WHERE id = 'm3'`,
			() =>
				call(who, "PATCH", "/task/bulk", {
					operation,
					taskIds: ["m3"],
					value,
				}),
		);
		expect([bulk.status, bulk.body.updatedCount], operation).toEqual([200, 0]);
		expect(
			published.filter((event) => event.includes('"m3"')),
			operation,
		).toEqual([]);
		expect(await stored("label", "task_id = 'm3'"), operation).toBe(labels);
		await pg`UPDATE task SET board_id = 'b2' WHERE id = 'm3'`;
	}

	// The same label twice at once: one label, and no error.
	const labelled = await meanwhile(
		(tx) => tx`INSERT INTO label (id, name, color, task_id, organization_id)
			VALUES ('l-m4', 'bug', '#111', 'm4', 'o1')`,
		() =>
			call("mem", "PATCH", "/task/bulk", {
				operation: "addLabel",
				taskIds: ["m4"],
				value: "l-bug",
			}),
	);
	expect([labelled.status, labelled.body.updatedCount]).toEqual([200, 0]);
	expect(await pg`SELECT 1 FROM label WHERE task_id = 'm4'`).toHaveLength(1);
});

test("S23 a board shows nothing of a repository that the reader may not see", async () => {
	await pg.unsafe(`
		INSERT INTO repo (id, organization_id, provider, owner, name, url, org_privilege, is_private) VALUES
			('r-hid', 'o1', 'github', 'acme', 'hush', 'https://g.test/acme/hush', 'none', false),
			('r-prv', 'o1', 'github', 'acme', 'own', 'https://g.test/acme/own/', NULL, true),
			('r-far', 'o2', 'github', 'far', 'far', 'https://g.test/far/far', NULL, false);
		INSERT INTO repo_issue (id, repo_id, number, title, state, url) VALUES
			('ri-hid', 'r-hid', 1, 'Hushed', 'open', 'https://g.test/acme/hush/issues/1'),
			('ri-far', 'r-far', 1, 'Far', 'open', 'https://g.test/far/far/issues/1');
		INSERT INTO repo_pull_request (id, repo_id, number, title, state, url) VALUES
			('rp-hid', 'r-hid', 2, 'Hushed too', 'open', 'https://g.test/acme/hush/pull/2');
	`);
	for (const task of ["t-vis", "t-pub"])
		await pg.unsafe(`
			INSERT INTO task_repo_item_link (id, task_id, repo_issue_id, repo_pull_request_id) VALUES
				('i-hid', '${task}', 'ri-hid', NULL), ('p-hid', '${task}', NULL, 'rp-hid'),
				('i-far', '${task}', 'ri-far', NULL), ('i-app', '${task}', 'ri1', NULL);
			INSERT INTO external_link (id, task_id, resource_type, external_id, url, title) VALUES
				('e-hid', '${task}', 'issue', '1', 'https://G.test/acme/Hush/issues/1', 'Hushed'),
				('e-prv', '${task}', 'pull_request', '3', 'https://g.test/acme/own/pull/3', 'Private'),
				('e-near', '${task}', 'issue', '4', 'https://g.test/acme/hush-hush/issues/4', 'Another'),
				('e-hand', '${task}', 'link', 'x', 'https://g.test/acme/hush/wiki', 'By hand');
			UPDATE external_link SET id = id || '-${task}' WHERE task_id = '${task}';
			UPDATE task_repo_item_link SET id = id || '-${task}' WHERE task_id = '${task}';
		`);
	const shown = async (who: Who, path: string) => {
		const { body } = await call(who, "GET", path);
		const tasks = (body.data ?? body).columns.flatMap(
			(column: { tasks: unknown[] }) => column.tasks,
		) as Array<Record<"repoLinks" | "externalLinks", Array<{ id: string }>>>;
		return tasks
			.flatMap((task) => [...task.repoLinks, ...task.externalLinks])
			.map((link) => link.id.replace(/-t-(vis|pub)$/, ""))
			.sort();
	};
	const hoursAgo = (hours: number) =>
		new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, -1);
	await pg`UPDATE repo SET visibility_checked_at = ${hoursAgo(0)}`;
	const board = "/task/tasks/b-vis";
	const all = ["e-hand", "e-hid", "e-near", "e-prv", "i-app", "i-hid", "p-hid"];
	expect(await shown("own", board)).toEqual(all);
	expect(await shown("view", board)).toEqual(
		all.filter((id) => !id.endsWith("-hid")),
	);
	// Nobody signed in for the public board: a private repository is not theirs.
	// Of one that the organization does not list, nobody knows.
	expect(await shown("none", "/public-board/b-pub")).toEqual([
		"e-hand",
		"i-app",
	]);
	await pg`UPDATE repo SET org_privilege = NULL WHERE id = 'r-hid'`;
	expect(await shown("none", "/public-board/b-pub")).toEqual([
		"e-hand",
		"e-hid",
		"i-app",
		"i-hid",
		"p-hid",
	]);
	// Nobody knows either of one whose provider was not heard for hours, or never.
	for (const checked of [hoursAgo(4), null]) {
		await pg`UPDATE repo SET visibility_checked_at = ${checked} WHERE id = 'r-hid'`;
		expect(await shown("none", "/public-board/b-pub")).toEqual([
			"e-hand",
			"i-app",
		]);
		expect(await shown("view", board)).toEqual(all);
	}
	await pg`UPDATE repo SET visibility_checked_at = ${hoursAgo(2)} WHERE id = 'r-hid'`;
	expect(await shown("none", "/public-board/b-pub")).toContain("i-hid");
	await pg`UPDATE repo SET org_privilege = 'none' WHERE id = 'r-hid'`;
	// The same repository, however its address was written, and under a new name.
	await pg`UPDATE repo SET name = 'other' WHERE id = 'r-hid'`;
	for (const url of [
		"http://www.G.test/Acme/Hush",
		"https://g.test/acme/hush.git",
		"https://g.test:8443/acme/hush/?tab=readme",
	]) {
		await pg`UPDATE repo SET url = ${url} WHERE id = 'r-hid'`;
		expect(await shown("view", board), url).not.toContain("e-hid");
	}
	await pg`UPDATE repo SET url = 'https://g.test/acme/was', name = 'hush' WHERE id = 'r-hid'`;
	expect(await shown("view", board)).not.toContain("e-hid");
	// Also where the server is not at the root of its host.
	await pg`UPDATE repo SET url = 'https://g.test/git/acme/was' WHERE id = 'r-hid'`;
	await pg`UPDATE external_link SET url = 'https://g.test/git/acme/hush/issues/1' WHERE id LIKE 'e-hid-%'`;
	expect(await shown("own", board)).toContain("e-hid");
	expect(await shown("view", board)).not.toContain("e-hid");
	// A repository that follows its organization is hidden with it, and with 'r1'
	// here all that is at its host.
	await pg`UPDATE organization SET default_resource_privilege = 'none' WHERE id = 'o1'`;
	expect(await shown("none", "/public-board/b-pub")).toEqual(["e-hand"]);
	await pg`UPDATE organization SET default_resource_privilege = 'manage' WHERE id = 'o1'`;
	await pg`DELETE FROM external_link WHERE id LIKE 'e-%'`;
	await pg`DELETE FROM repo WHERE id IN ('r-hid', 'r-prv', 'r-far')`;
	await pg`DELETE FROM task_repo_item_link WHERE id LIKE 'i-%'`;
});

test("S24 a public board says nothing of its flags", async () => {
	await pg`INSERT INTO flag_type (id, board_id, name) VALUES ('ft-pub', 'b-pub', 'Blocked')`;
	await pg`INSERT INTO task_flag (id, task_id, flag_type_id, flagged_by, target_user_id, note)
		VALUES ('fl-pub', 't-pub', 'ft-pub', 'u-own', 'u-mem', 'between us')`;
	const flags = (body: {
		columns: Array<{ tasks: Array<{ flags: Array<{ note: string }> }> }>;
	}) => body.columns.flatMap((c) => c.tasks).flatMap((t) => t.flags);
	const inside = await call("mem", "GET", "/task/tasks/b-pub");
	expect(flags(inside.body.data).map((f) => f.note)).toEqual(["between us"]);
	const outside = await call("none", "GET", "/public-board/b-pub");
	expect(outside.status).toBe(200);
	expect(flags(outside.body)).toEqual([]);
	await pg`DELETE FROM flag_type WHERE id = 'ft-pub'`;
});

test("S25 a new task goes to the board's default assignee only while they belong to the organization", async () => {
	const assigned = async (user: string | null, team: string | null) => {
		await pg`UPDATE board SET default_assignee_id = ${user}, default_assignee_team_id = ${team} WHERE id = 'b-def'`;
		const { status, body } = await call("own", "POST", "/task/b-def", {
			title: "by default",
			description: "",
			priority: "low",
			status: "to-do",
		});
		return [status, body.userId, body.teamId, body.assigneeName];
	};
	expect(await assigned("u-mem", null)).toEqual([200, "u-mem", null, "Ben"]);
	expect(await assigned(null, "tm1")).toEqual([200, null, "tm1", undefined]);
	expect(await assigned("u-out", null)).toEqual([200, null, null, undefined]);
	expect(await assigned(null, "tm2")).toEqual([200, null, null, undefined]);
	await pg`UPDATE board SET default_assignee_id = 'u-mem', default_assignee_team_id = NULL WHERE id = 'b-def'`;
});
