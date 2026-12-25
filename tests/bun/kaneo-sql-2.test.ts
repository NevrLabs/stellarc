import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { disposablePostgres } from "../helpers/postgres";

/**
 * The boards part of the old Kaneo tree: `identity`, `label`, `flag`,
 * `milestone`, `board`, `column` and `workflow-rule`. The cases ran against its
 * Drizzle queries first; the plain SQL (ADR 0022) has to answer and store the
 * same. Users, sessions and keys are inserted: nobody signs up.
 */
const L = "../../packages/kaneo-legacy/src";
const ORIGIN = "http://localhost:5273";
type Sql = Awaited<ReturnType<typeof disposablePostgres>>["sql"];
type Who = "root" | "owner" | "member" | "viewer" | "outsider";
type Caller = Who | "narrow-key" | "agent-key" | "key" | null;

const resources: Array<() => Promise<void>> = [];
const told: Array<{ event: string; data: Record<string, unknown> }> = [];
let pg: Sql;
let base = "";

/** A function of the old tree, called as its other callers do. */
const use = async (path: string, name = "default") =>
	(await import(`${L}/${path}.ts`))[name] as (
		...args: unknown[]
	) => Promise<unknown>;
const status = (run: Promise<unknown>) =>
	run.then(
		() => 200,
		(error: { status?: number }) => error.status ?? 500,
	);

const call = async (
	who: Caller,
	method: string,
	path: string,
	body?: object,
) => {
	const res = await fetch(`${base}/api${path}`, {
		method,
		headers: {
			"content-type": "application/json",
			origin: ORIGIN,
			...(who === null
				? {}
				: who.endsWith("key")
					? { "x-api-key": `raw-${who}` }
					: { authorization: `Bearer token-${who}` }),
		},
		body: body && JSON.stringify(body),
	});
	const text = await res.text();
	return { status: res.status, text, body: res.ok ? JSON.parse(text) : null };
};

const TABLES = [
	"organization",
	"organization_slug_alias",
	"board",
	"board_key_alias",
	"project",
	"project_slug_alias",
	"column",
	"workflow_rule",
	"milestone",
	"task",
	"flag_type",
	"task_flag",
	"label",
];
const stored = async (tables = TABLES) => {
	const rows: Record<string, unknown> = {};
	for (const table of tables)
		rows[table] = (
			await pg`SELECT to_jsonb(t) AS row FROM ${pg(table)} t ORDER BY id`
		).map((r) => r.row);
	return rows;
};

/** Seconds between a stored UTC `timestamp` and now. */
const age = async (table: string, column: string, id: string) =>
	Math.abs(
		Number(
			(
				await pg`SELECT extract(epoch FROM (now() AT TIME ZONE 'UTC') - ${pg(column)}) AS s
					FROM ${pg(table)} WHERE id = ${id}`
			)[0].s,
		),
	);

/** Runs `request` while an open transaction holds what `change` touched, and
 * commits once the request waits for it. */
const during = async <A>(
	change: (tx: Sql) => Promise<unknown>,
	request: () => Promise<A>,
): Promise<A> => {
	let pending: Promise<A> | undefined;
	await pg.begin(async (tx) => {
		await change(tx as unknown as Sql);
		pending = request();
		let waiting = false;
		for (let i = 0; i < 200 && !waiting; i++) {
			await Bun.sleep(25);
			waiting =
				(
					await pg`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'`
				).length > 0;
		}
		expect(waiting).toBe(true);
	});
	return pending as Promise<A>;
};

beforeAll(async () => {
	const db = await disposablePostgres();
	resources.push(db.close);
	pg = db.sql;
	// A value bound as `timestamptz` is stored shifted: this session shows it.
	await pg`ALTER DATABASE postgres SET timezone TO 'Asia/Jakarta'`;
	const { host } = pg.options as unknown as { host: string[] };
	process.env.DATABASE_URL = `postgresql://stellarc_owner@localhost/postgres?host=${encodeURIComponent(host[0])}`;
	process.env.AUTH_SECRET = "kaneo-sql-2-secret-0123456789abcdef";
	process.env.KANEO_CLIENT_URL = ORIGIN;
	process.env.KANEO_API_URL = "http://localhost";
	const legacy = await import(`${L}/index.ts`);
	(await use("plugins/registry", "__resetPluginRegistryForTests"))();
	await legacy.runStartupTasks();
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (r) => legacy.default.fetch(r),
	});
	base = server.url.origin;
	resources.push(async () => {
		server.stop(true);
		const { getDatabasePool } = await import(`${L}/database/index.ts`);
		await getDatabasePool().end();
		await (await use("database/effect-sql", "closeSql"))();
		(await use("scheduler/index", "shutdownScheduler"))();
	});
	const subscribe = await use("events/index", "subscribeToEvent");
	for (const event of [
		"task.label_created",
		"task.label_assigned",
		"task.label_unassigned",
		"task.label_deleted",
		"task.flag_raised",
		"task.flag_resolved",
	])
		await subscribe(event, async (data: Record<string, unknown>) => {
			told.push({ event, data });
		});

	for (const who of ["root", "owner", "member", "viewer", "outsider"]) {
		await pg`INSERT INTO "user" (id, name, email, email_verified, role)
			VALUES (${who}, ${`The ${who}`}, ${`${who}@boards.test`}, true,
				${who === "root" ? "admin" : "user"})`;
		await pg`INSERT INTO session (id, token, user_id, expires_at, updated_at)
			VALUES (${who}, ${`token-${who}`}, ${who}, now() + interval '1 day', now())`;
	}
	// All are the owner's; the agent's works in `o2` only.
	for (const [key, permissions, metadata] of [
		["key", null, null],
		["narrow-key", JSON.stringify({ task: ["read"] }), null],
		[
			"agent-key",
			null,
			JSON.stringify({ type: "agent", organizationId: "o2" }),
		],
	])
		await pg`INSERT INTO apikey (id, name, key, enabled, reference_id, permissions, metadata, created_at, updated_at)
			VALUES (${key}, ${key}, ${createHash("sha256").update(`raw-${key}`).digest("base64url")},
				true, 'owner', ${permissions}, ${metadata}, now(), now())`;
}, 120_000);

afterAll(async () => {
	while (resources.length) await resources.pop()?.();
});

/** `o1` with an open, a hidden and a view-only board, and `o2` with its own. */
beforeEach(async () => {
	told.length = 0;
	await pg`DELETE FROM project`;
	await pg`DELETE FROM organization`;
	await pg`INSERT INTO organization (id, name, slug, created_at)
		VALUES ('o1', 'Acme', 'Acme', now()), ('o2', 'Globex', 'Globex', now())`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m1', 'o1', 'owner', 'owner', now()), ('m2', 'o1', 'member', 'member', now()),
			('m3', 'o1', 'viewer', 'viewer', now()), ('m4', 'o2', 'outsider', 'owner', now())`;
	await pg`INSERT INTO board (id, name, slug, organization_id, org_privilege, created_at)
		VALUES ('b1', 'One', 'ONE', 'o1', NULL, '2026-01-01 10:00:00.123456'),
			('hidden', 'Hidden', 'HID', 'o1', 'none', '2026-01-02'),
			('look', 'Look', 'LOOK', 'o1', 'view', '2026-01-03'),
			('b2', 'Two', 'ONE', 'o2', NULL, '2026-01-04')`;
	await pg`INSERT INTO "column" (id, board_id, name, slug, position, created_at, updated_at)
		VALUES ('c1', 'b1', 'To Do', 'to-do', 0, '2026-01-01', '2026-01-01'),
			('c2', 'b1', 'Done', 'done', 1, '2026-01-01', '2026-01-01'),
			('cx', 'b2', 'Theirs', 'theirs', 7, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO task (id, board_id, title, number, status, column_id, assignee_id,
			description_history, start_date, due_date, deleted_at, archived_at, created_at, updated_at)
		VALUES ('t1', 'b1', 'first', 1, 'done', 'c1', 'member',
				'[{"content":null,"editedAt":"x","userId":"u"}]',
				'2026-02-01 00:00:00.123456', '2026-02-03 04:05:06', NULL, NULL, '2026-01-01', '2026-01-01'),
			('t2', 'b1', 'second', 2, 'to-do', NULL, NULL, '[]', NULL, '2026-02-02', NULL, NULL, '2026-01-01', '2026-01-01'),
			('t3', 'b1', 'gone', 3, 'to-do', NULL, NULL, '[]', NULL, NULL, '2026-01-05', '2026-01-05', '2026-01-01', '2026-01-01'),
			('th', 'hidden', 'secret', 1, 'to-do', NULL, NULL, '[]', NULL, NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('tl', 'look', 'look', 1, 'to-do', NULL, NULL, '[]', NULL, NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('tx', 'b2', 'theirs', 1, 'to-do', NULL, NULL, '[]', NULL, NULL, NULL, NULL, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO label (id, name, color, task_id, organization_id, created_at, updated_at)
		VALUES ('l-org', 'bug', '#1', NULL, 'o1', '2026-01-01', '2026-01-01'),
			('l-t1', 'bug', '#1', 't1', 'o1', '2026-01-01', '2026-01-01'),
			('l-t2', 'bug', '#1', 't2', 'o1', '2026-01-01', '2026-01-01'),
			('l-else', 'else', '#1', 't1', 'o1', '2026-01-01', '2026-01-01'),
			('l-x', 'bug', '#1', 'tx', 'o2', '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO flag_type (id, board_id, name, color, icon, position, created_at, updated_at)
		VALUES ('ft1', 'b1', 'Blocked', '#f00', 'ban', 1, '2026-01-01', '2026-01-01'),
			('ft0', 'b1', 'Help', NULL, NULL, 0, '2026-01-01', '2026-01-01'),
			('fth', 'hidden', 'Hidden', NULL, NULL, 0, '2026-01-01', '2026-01-01'),
			('ftx', 'b2', 'Theirs', NULL, NULL, 0, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO milestone (id, board_id, name, position, created_at, updated_at)
		VALUES ('ms2', 'b1', 'Beta', 1, '2026-01-01', '2026-01-01'),
			('ms1', 'b1', 'Alpha', 0, '2026-01-02', '2026-01-01'),
			('ms0', 'b1', 'Zero', 0, '2026-01-01', '2026-01-01'),
			('msx', 'b2', 'Theirs', 0, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO workflow_rule (id, board_id, integration_type, event_type, column_id, created_at, updated_at)
		VALUES ('w1', 'b1', 'github', 'opened', 'c1', '2026-01-01', '2026-01-01'),
			('wx', 'b2', 'github', 'opened', 'cx', '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO team (id, name, organization_id, parent_team_id, created_at)
		VALUES ('parent', 'Parent', 'o1', NULL, now()), ('child', 'Child', 'o1', 'parent', now()),
			('others', 'Others', 'o1', NULL, now()), ('team-x', 'X', 'o2', NULL, now())`;
	await pg`INSERT INTO team_member (id, team_id, user_id)
		VALUES ('tm1', 'child', 'member'), ('tm2', 'others', 'viewer'), ('tm3', 'team-x', 'member')`;
	await pg`INSERT INTO project (id, organization_id, slug, name, summary, lead_user_id, created_by, updated_at)
		VALUES ('p1', 'o1', 'Apollo', 'Apollo', '', 'owner', 'owner', '2026-01-01'),
			('p1b', 'o1', 'Gemini', 'Gemini', '', 'owner', 'owner', '2026-01-01'),
			('p2', 'o2', 'mercury', 'Mercury', '', 'outsider', 'outsider', '2026-01-01')`;
});

const BOARD_KEYS = [
	"id",
	"organizationId",
	"slug",
	"icon",
	"name",
	"description",
	"createdAt",
	"isPublic",
	"archivedAt",
	"lastTaskNumber",
	"orgPrivilege",
	"taskStatusOrder",
	"backlogStatusOrder",
	"subtaskDepthLimit",
	"defaultAssigneeId",
	"defaultAssigneeTeamId",
];
const TASK_KEYS = [
	"id",
	"boardId",
	"position",
	"number",
	"userId",
	"teamId",
	"title",
	"description",
	"descriptionHistory",
	"status",
	"columnId",
	"priority",
	"milestoneId",
	"archivedAt",
	"archivedBy",
	"deletedAt",
	"deletedBy",
	"startDate",
	"dueDate",
	"createdAt",
	"updatedAt",
];
const D = "2026-01-01T00:00:00.000Z";
const settings = {
	name: "New",
	icon: "Box",
	slug: "NEW",
	description: "d",
	isPublic: true,
};

test("B1 who may not is refused on every route, and nothing is stored", async () => {
	// `gated`: the route also asks for a permission that a viewer's role and a
	// key for reading tasks do not have.
	const routes: Array<[string, string, object | undefined, boolean]> = [
		["GET", "/board?organizationId=o1", undefined, false],
		["GET", "/board/b1", undefined, false],
		["POST", "/board", { ...settings, organizationId: "o1" }, true],
		["PUT", "/board/b1", settings, true],
		["PUT", "/board/b1/key", { key: "UNO" }, true],
		["PUT", "/board/b1/archive", undefined, true],
		["PUT", "/board/b1/unarchive", undefined, true],
		["DELETE", "/board/b1", undefined, true],
		["GET", "/column/b1", undefined, false],
		["POST", "/column/b1", { name: "New" }, true],
		[
			"PUT",
			"/column/reorder/b1",
			{ columns: [{ id: "c1", position: 5 }] },
			true,
		],
		["PUT", "/column/c1", { name: "New" }, true],
		["DELETE", "/column/c2", undefined, true],
		["GET", "/workflow-rule/b1", undefined, false],
		[
			"PUT",
			"/workflow-rule/b1",
			{ integrationType: "github", eventType: "opened", columnId: "c2" },
			true,
		],
		["DELETE", "/workflow-rule/w1", undefined, true],
		["GET", "/label/task/t1", undefined, false],
		["GET", "/label/organization/o1", undefined, false],
		["GET", "/label/l-org", undefined, false],
		[
			"POST",
			"/label",
			{ name: "n", color: "c", organizationId: "o1", taskId: "t1" },
			true,
		],
		["PUT", "/label/l-org/task", { taskId: "t2" }, true],
		["DELETE", "/label/l-t1/task", undefined, true],
		["PUT", "/label/l-org", { name: "n", color: "c" }, true],
		["DELETE", "/label/l-org", undefined, true],
		["GET", "/milestone/board/b1", undefined, false],
		["GET", "/milestone/board/b1/ms1", undefined, false],
		["POST", "/milestone/board/b1", { name: "n" }, true],
		["PUT", "/milestone/board/b1/ms1", { name: "n" }, true],
		["PUT", "/milestone/board/b1/task/t1", { milestoneId: "ms1" }, true],
		["DELETE", "/milestone/board/b1/ms1", undefined, true],
		["GET", "/flag/type/board/b1", undefined, false],
		["POST", "/flag/type", { boardId: "b1", name: "n" }, true],
		["GET", "/flag/task/t1", undefined, false],
		[
			"POST",
			"/flag/task/t1",
			{ flagTypeId: "ft1", targetUserId: "owner" },
			true,
		],
		["GET", "/organization/o1/identity-aliases", undefined, false],
		["PUT", "/organization/o1/slug", { slug: "acme-two" }, false],
	];
	const before = await stored();
	for (const [method, path, body, gated] of routes) {
		const ask = async (who: Caller) => {
			const { status, text } = await call(who, method, path, body);
			return [`${who} ${method} ${path}`, status, text];
		};
		const is = (who: Caller, status: number, text: string) => [
			`${who} ${method} ${path}`,
			status,
			text,
		];
		expect(await ask(null)).toEqual(is(null, 401, "Unauthorized"));
		expect(await ask("outsider")).toEqual(
			is("outsider", 403, "You don't have access to this organization"),
		);
		if (!gated) continue;
		expect(await ask("viewer")).toEqual(
			is("viewer", 403, "Insufficient permissions"),
		);
		expect(await ask("narrow-key")).toEqual(
			is("narrow-key", 403, "Insufficient API key scope"),
		);
	}
	for (const [who, method, path, body, code] of [
		// A board that is hidden from the member, or only shown.
		["member", "GET", "/board/hidden", undefined, 404],
		["member", "GET", "/column/hidden", undefined, 404],
		["member", "GET", "/label/task/th", undefined, 404],
		["member", "GET", "/milestone/board/hidden", undefined, 404],
		["member", "GET", "/flag/type/board/hidden", undefined, 404],
		["member", "GET", "/flag/task/th", undefined, 404],
		["member", "GET", "/workflow-rule/hidden", undefined, 404],
		["member", "GET", "/organization/acme/ticket/HID-1", undefined, 404],
		["member", "POST", "/flag/type", { boardId: "look", name: "n" }, 404],
		[
			"member",
			"POST",
			"/flag/task/tl",
			{ flagTypeId: "ft1", targetUserId: "owner" },
			404,
		],
		["outsider", "GET", "/organization/acme/ticket/ONE-1", undefined, 404],
		["outsider", "PUT", "/project/p1/slug", { slug: "new" }, 404],
		["member", "PUT", "/project/p1/slug", { slug: "new" }, 403],
		["narrow-key", "PUT", "/project/p1/slug", { slug: "new" }, 403],
		["owner", "PUT", "/organization/o1/slug", { slug: "acme-two" }, 403],
	] as Array<[Who, string, string, object | undefined, number]>)
		expect(
			[path, (await call(who, method, path, body)).status],
			`${who} ${method}`,
		).toEqual([path, code]);
	expect(await stored()).toEqual(before);
	expect(told).toEqual([]);
}, 60_000);

test("B2 boards: read, list and change", async () => {
	const one = await call("member", "GET", "/board/b1");
	expect(Object.keys(one.body)).toEqual([...BOARD_KEYS, "tasks"]);
	expect(one.body).toMatchObject({
		id: "b1",
		icon: "Layout",
		description: null,
		createdAt: "2026-01-01T10:00:00.123Z",
		archivedAt: null,
		taskStatusOrder: [
			"to-do",
			"in-progress",
			"in-review",
			"done",
			"canceled",
			"duplicate",
		],
		subtaskDepthLimit: 4,
	});
	expect(one.body.tasks.map((t: { id: string }) => t.id)).toEqual([
		"t1",
		"t2",
		"t3",
	]);
	expect(Object.keys(one.body.tasks[0])).toEqual(TASK_KEYS);
	expect(one.body.tasks[0]).toMatchObject({
		userId: "member",
		descriptionHistory: [{ content: null, editedAt: "x", userId: "u" }],
		startDate: "2026-02-01T00:00:00.123Z",
		dueDate: "2026-02-03T04:05:06.000Z",
		deletedAt: null,
	});
	expect((await call("owner", "GET", "/board/hidden")).body.tasks).toHaveLength(
		1,
	);

	const created = await call("member", "POST", "/board", {
		...settings,
		organizationId: "o1",
	});
	expect(created.status).toBe(200);
	expect(Object.keys(created.body)).toEqual(BOARD_KEYS);
	expect(created.body).toMatchObject({
		organizationId: "o1",
		name: "New",
		icon: "Box",
		slug: "NEW",
		isPublic: false,
		lastTaskNumber: 0,
	});
	const id = created.body.id;
	expect(id).toMatch(/^[a-z0-9]{24}$/);
	expect(
		(
			await pg`SELECT name, slug, position, is_final FROM "column"
				WHERE board_id = ${id} ORDER BY position`
		).map((c) => ({ ...c })),
	).toEqual([
		{ name: "To Do", slug: "to-do", position: 0, is_final: false },
		{ name: "In Progress", slug: "in-progress", position: 1, is_final: false },
		{ name: "In Review", slug: "in-review", position: 2, is_final: false },
		{ name: "Done", slug: "done", position: 3, is_final: true },
	]);

	const updated = await call("owner", "PUT", "/board/b1", {
		...settings,
		slug: "UNO",
		subtaskDepthLimit: 2,
		taskStatusOrder: ["done", "to-do"],
		backlogStatusOrder: ["planned"],
		defaultAssigneeId: "member",
		defaultAssigneeTeamId: "child",
	});
	expect(Object.keys(updated.body)).toEqual(BOARD_KEYS);
	expect(updated.body).toMatchObject({
		slug: "UNO",
		description: "d",
		isPublic: true,
		subtaskDepthLimit: 2,
		taskStatusOrder: ["done", "to-do"],
		backlogStatusOrder: ["planned"],
		defaultAssigneeId: "member",
		defaultAssigneeTeamId: "child",
	});
	expect(
		(
			await pg`SELECT jsonb_typeof(task_status_order) AS a, jsonb_typeof(backlog_status_order) AS b
				FROM board WHERE id = 'b1'`
		)[0],
	).toEqual({ a: "array", b: "array" } as never);
	// What is not sent stays; null clears.
	const kept = await call("owner", "PUT", "/board/b1", {
		...settings,
		slug: "UNO",
		defaultAssigneeId: null,
	});
	expect(kept.body).toMatchObject({
		subtaskDepthLimit: 2,
		taskStatusOrder: ["done", "to-do"],
		defaultAssigneeId: null,
		defaultAssigneeTeamId: "child",
	});

	const archived = await call("owner", "PUT", "/board/b1/archive");
	expect(
		Math.abs(Date.parse(archived.body.archivedAt) - Date.now()),
	).toBeLessThan(60_000);
	expect(await age("board", "archived_at", "b1")).toBeLessThan(60);

	const list = async (who: Who, query: string) =>
		(await call(who, "GET", `/board?organizationId=o1${query}`)).body as Array<{
			id: string;
			statistics: unknown;
			tasks: unknown[];
		}>;
	const ids = async (who: Who, query: string) =>
		(await list(who, query)).map((b) => b.id);
	expect(await ids("owner", "")).toEqual(["hidden", "look", id]);
	expect(await ids("member", "")).toEqual(["look", id]);
	expect(await ids("owner", "&includeArchived=true")).toEqual([
		"hidden",
		"look",
		id,
		"b1",
	]);
	const [last] = (await list("owner", "&includeArchived=true")).slice(-1);
	expect(Object.keys(last)).toEqual([
		...BOARD_KEYS,
		"tasks",
		"statistics",
		"archivedTasks",
		"plannedTasks",
		"triageTasks",
		"columns",
	]);
	expect(last.tasks).toHaveLength(3);
	expect(last.statistics).toEqual({
		completionPercentage: 50,
		totalTasks: 2,
		dueDate: "2026-02-02T00:00:00.000Z",
		startsAt: "2026-02-01T00:00:00.123Z",
		endsAt: "2026-02-03T04:05:06.000Z",
	});
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o3', 'E', 'e', now())`;
	expect((await call("root", "GET", "/board?organizationId=o3")).body).toEqual(
		[],
	);

	expect(
		(await call("owner", "PUT", "/board/b1/unarchive")).body.archivedAt,
	).toBeNull();
	const deleted = await call("owner", "DELETE", "/board/b1");
	expect(Object.keys(deleted.body)).toEqual([...BOARD_KEYS, "tasks"]);
	expect(deleted.body.tasks).toHaveLength(3);
	expect(
		await pg`SELECT id FROM board WHERE organization_id = 'o1' AND id = 'b1'`,
	).toHaveLength(0);
	expect((await call("owner", "GET", "/board/b1")).status).toBe(400);
}, 30_000);

test("B3 boards: all or nothing, and only in the organization that was asked", async () => {
	const before = await stored();
	// The last column of a new board fails, so there is no board.
	await pg`CREATE FUNCTION refuse2() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`;
	await pg`CREATE TRIGGER refuse2 BEFORE INSERT ON "column"
		FOR EACH ROW WHEN (NEW.slug = 'done') EXECUTE FUNCTION refuse2()`;
	const half = await call("owner", "POST", "/board", {
		...settings,
		organizationId: "o1",
	});
	await pg`DROP TRIGGER refuse2 ON "column"`;
	await pg`DROP FUNCTION refuse2()`;
	expect(half.status).toBe(500);
	expect(JSON.parse(half.text).message).toBe("Internal Server Error");
	// A key that is taken, in any case.
	expect(
		(
			await call("owner", "POST", "/board", {
				...settings,
				slug: "one",
				organizationId: "o1",
			})
		).status,
	).toBe(500);

	for (const [path, args] of [
		["get-board", ["b1", "o2"]],
		["archive-board", ["b1", "o2"]],
		["unarchive-board", ["b1", "o2"]],
		["delete-board", ["b1", "o2"]],
		["update-board", ["b1", "n", "i", "s", "d", true, "o2"]],
	] as const)
		expect(
			[path, await status((await use(`board/controllers/${path}`))(...args))],
			path,
		).toEqual([path, 404]);
	expect(await stored()).toEqual(before);
}, 30_000);

test("B4 columns", async () => {
	const keys = [
		"id",
		"boardId",
		"name",
		"slug",
		"position",
		"icon",
		"color",
		"isFinal",
		"createdAt",
		"updatedAt",
	];
	await pg`UPDATE "column" SET position = 4 WHERE id = 'c1'`;
	const list = await call("member", "GET", "/column/b1");
	expect(list.body).toEqual([
		{
			id: "c2",
			boardId: "b1",
			name: "Done",
			slug: "done",
			position: 1,
			icon: null,
			color: null,
			isFinal: false,
			createdAt: D,
			updatedAt: D,
		},
		expect.objectContaining({ id: "c1", position: 4 }),
	]);
	expect(Object.keys(list.body[0])).toEqual(keys);

	const create = (body: object, board = "b1") =>
		call("owner", "POST", `/column/${board}`, body);
	const made = await create({ name: "In QA!", icon: "", color: "#fff" });
	expect(Object.keys(made.body)).toEqual(keys);
	expect(made.body).toMatchObject({
		slug: "in-qa",
		position: 5,
		icon: null,
		color: "#fff",
		isFinal: false,
	});
	// The first column of a board is at 0, whatever other boards have.
	expect(
		(await create({ name: "A", isFinal: true }, "look")).body,
	).toMatchObject({ position: 0, isFinal: true });
	// Another board's slug is free here; this board's is not.
	expect((await create({ name: "Theirs" })).status).toBe(200);
	expect(await create({ name: "in qa" })).toMatchObject({
		status: 409,
		text: 'Column with slug "in-qa" already exists in this board',
	});
	expect((await create({ name: "Planned" })).status).toBe(409);
	expect((await create({ name: "!!" })).status).toBe(400);

	const change = await call("owner", "PUT", "/column/c1", {
		name: "Todo",
		icon: "x",
		isFinal: true,
	});
	expect(Object.keys(change.body)).toEqual(keys);
	expect(change.body).toMatchObject({
		name: "Todo",
		slug: "to-do",
		icon: "x",
		color: null,
		isFinal: true,
		createdAt: D,
	});
	expect(await age("column", "updated_at", "c1")).toBeLessThan(60);
	expect(
		(await call("owner", "PUT", "/column/c1", { icon: null })).body,
	).toMatchObject({ name: "Todo", icon: null, isFinal: true });
	const nothing = await call("owner", "PUT", "/column/c1", {});
	expect([nothing.status, nothing.text]).toEqual([
		500,
		'{"message":"Internal Server Error","error":"No values to set"}',
	]);

	const reorder = (columns: object[]) =>
		call("owner", "PUT", "/column/reorder/b1", { columns });
	const sorted = await reorder([
		{ id: "c1", position: 9 },
		{ id: "c2", position: 8 },
	]);
	expect(Object.keys(sorted.body[0])).toEqual(keys);
	expect(
		sorted.body.map((c: { id: string; position: number }) => c.position),
	).toEqual([5, 6, 8, 9]);
	expect(await age("column", "updated_at", "c2")).toBeLessThan(60);
	// Old behaviour, kept: there is no transaction, so the first change stays.
	expect(
		await reorder([
			{ id: "c2", position: 2 },
			{ id: "cx", position: 3 },
		]),
	).toMatchObject({
		status: 400,
		text: "Column cx does not belong to this board",
	});
	const positions = async () =>
		(
			await pg`SELECT id, position FROM "column" WHERE id IN ('c1', 'c2', 'cx') ORDER BY id`
		).map((c) => c.position);
	expect(await positions()).toEqual([9, 2, 7]);
	// `integer`: a fraction is refused, not rounded.
	for (const position of [1.5, 3_000_000_000])
		expect((await reorder([{ id: "c1", position }])).status).toBe(500);
	expect(await positions()).toEqual([9, 2, 7]);

	const full = await call("owner", "DELETE", "/column/c1");
	expect(full).toMatchObject({
		status: 409,
		text: "Cannot delete column that contains tasks. Move or delete tasks first.",
	});
	const removed = await call("owner", "DELETE", "/column/c2");
	expect(Object.keys(removed.body)).toEqual(keys);
	expect(await positions()).toEqual([9, 7]);
	expect((await call("owner", "DELETE", "/column/c2")).status).toBe(400);
	expect(
		await status((await use("column/controllers/delete-column"))("no")),
	).toBe(404);
	expect(
		await status((await use("column/controllers/update-column"))("no", {})),
	).toBe(404);
}, 30_000);

test("B5 workflow rules", async () => {
	const keys = [
		"id",
		"boardId",
		"integrationType",
		"eventType",
		"columnId",
		"createdAt",
		"updatedAt",
	];
	expect((await call("member", "GET", "/workflow-rule/b1")).text).toBe(
		JSON.stringify([
			{
				id: "w1",
				boardId: "b1",
				integrationType: "github",
				eventType: "opened",
				columnId: "c1",
				columnName: "To Do",
				columnSlug: "to-do",
				createdAt: D,
				updatedAt: D,
			},
		]),
	);
	const put = (body: object) =>
		call("owner", "PUT", "/workflow-rule/b1", {
			integrationType: "github",
			eventType: "opened",
			columnId: "c2",
			...body,
		});
	const moved = await put({});
	expect(Object.keys(moved.body)).toEqual(keys);
	expect(moved.body).toMatchObject({ id: "w1", columnId: "c2", createdAt: D });
	expect(await age("workflow_rule", "updated_at", "w1")).toBeLessThan(60);
	// Another event and another integration are rules of their own.
	const event = await put({ eventType: "closed" });
	const kind = await put({ integrationType: "gitea" });
	expect(Object.keys(event.body)).toEqual(keys);
	expect(new Set(["w1", event.body.id, kind.body.id]).size).toBe(3);
	expect(await put({ columnId: "cx" })).toMatchObject({
		status: 400,
		text: "Column does not belong to the provided board",
	});
	expect(
		(await pg`SELECT column_id FROM workflow_rule WHERE id = 'wx'`)[0]
			.column_id,
	).toBe("cx");
	// On a board without this rule, the other board's rule is not taken.
	await pg`INSERT INTO "column" (id, board_id, name, slug) VALUES ('cl', 'look', 'L', 'l')`;
	const first = await call("owner", "PUT", "/workflow-rule/look", {
		integrationType: "github",
		eventType: "opened",
		columnId: "cl",
	});
	expect(["w1", "wx"]).not.toContain(first.body.id);

	const gone = await call("owner", "DELETE", "/workflow-rule/w1");
	expect(Object.keys(gone.body)).toEqual(keys);
	expect(
		(await pg`SELECT id FROM workflow_rule WHERE id IN ('w1', 'wx')`).map(
			(r) => r.id,
		),
	).toEqual(["wx"]);
	expect(
		await status(
			(await use("workflow-rule/controllers/delete-workflow-rule"))("w1"),
		),
	).toBe(404);
}, 30_000);

const LABEL_KEYS = [
	"id",
	"name",
	"color",
	"source",
	"createdAt",
	"updatedAt",
	"taskId",
	"organizationId",
];
const labels = async () =>
	(
		await pg`SELECT id, name, color, task_id FROM label WHERE id LIKE 'l-%' ORDER BY id`
	).map((l) => `${l.id} ${l.name} ${l.color} ${l.task_id}`);

test("B6 labels: read, create, attach and detach", async () => {
	const one = await call("viewer", "GET", "/label/l-t1");
	expect(one.text).toBe(
		`{"id":"l-t1","name":"bug","color":"#1","source":"kaneo","createdAt":"${D}","updatedAt":"${D}","taskId":"t1","organizationId":"o1"}`,
	);
	expect(
		(await call("member", "GET", "/label/task/t1")).body.map(
			(l: { id: string }) => l.id,
		),
	).toEqual(["l-t1", "l-else"]);
	const all = await call("member", "GET", "/label/organization/o1");
	expect(all.body.map((l: { id: string }) => l.id)).toEqual([
		"l-org",
		"l-t1",
		"l-t2",
		"l-else",
	]);
	expect(Object.keys(all.body[0])).toEqual(LABEL_KEYS);
	expect((await call("member", "GET", "/label/none")).status).toBe(400);
	expect(await (await use("label/controllers/get-label"))("none")).toBe(
		undefined,
	);

	const create = (body: object) =>
		call("member", "POST", "/label", {
			name: "new",
			color: "#2",
			organizationId: "o1",
			...body,
		});
	const made = await create({ taskId: "t2" });
	expect(Object.keys(made.body)).toEqual(LABEL_KEYS);
	expect(made.body).toMatchObject({
		name: "new",
		color: "#2",
		source: "kaneo",
		taskId: "t2",
		organizationId: "o1",
	});
	expect(told).toEqual([
		{
			event: "task.label_created",
			data: {
				boardId: "b1",
				taskId: "t2",
				userId: "member",
				type: "label_created",
				initiatorId: "member",
			},
		},
	]);
	// The same again is the label that is there, and nobody is told.
	expect((await create({ taskId: "t2", color: "#3" })).text).toBe(made.text);
	expect((await create({ taskId: "t1", name: "bug" })).body.id).toBe("l-t1");
	expect((await create({ name: "bug" })).body.id).toBe("l-org");
	expect(told).toHaveLength(1);
	// Another organization's label of that name is not the one.
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('a0', 'A', 'a', now())`;
	await pg`INSERT INTO label (id, name, color, organization_id, created_at)
		VALUES ('a-first', 'bug', '#1', 'a0', '2020-01-01')`;
	// Stored last, so a query that asks for too little finds another one first.
	await pg`DELETE FROM label WHERE id = 'l-org'`;
	await pg`INSERT INTO label (id, name, color, organization_id, created_at, updated_at)
		VALUES ('l-org', 'bug', '#1', 'o1', ${D}, ${D})`;
	expect((await create({ name: "bug" })).body.id).toBe("l-org");
	const org = await create({});
	expect(org.body).toMatchObject({ taskId: null, organizationId: "o1" });
	expect(await create({ taskId: "tx" })).toMatchObject({
		status: 404,
		text: "Task not found",
	});
	expect((await create({ taskId: "none" })).status).toBe(404);

	told.length = 0;
	const attached = await call("member", "PUT", "/label/l-org/task", {
		taskId: "t3",
	});
	expect(Object.keys(attached.body)).toEqual(LABEL_KEYS);
	expect(attached.body).toMatchObject({ id: "l-org", taskId: "t3" });
	expect(await age("label", "updated_at", "l-org")).toBeLessThan(60);
	const label = (taskId: string | null, updatedAt: string) => ({
		id: "l-org",
		name: "bug",
		color: "#1",
		source: "kaneo",
		createdAt: new Date(D),
		updatedAt: new Date(updatedAt),
		taskId,
		organizationId: "o1",
	});
	expect(told[0]).toEqual({
		event: "task.label_assigned",
		data: {
			label: label("t3", attached.body.updatedAt),
			task: { id: "t3", boardId: "b1", organizationId: "o1" },
			boardId: "b1",
			taskId: "t3",
			userId: "member",
			type: "label_assigned",
			initiatorId: "member",
		},
	});
	await pg`UPDATE label SET updated_at = ${D} WHERE id = 'l-org'`;
	const detached = await call("member", "DELETE", "/label/l-org/task");
	expect(detached.body).toMatchObject({ id: "l-org", taskId: null });
	expect(await age("label", "updated_at", "l-org")).toBeLessThan(60);
	expect(told[1]).toEqual({
		event: "task.label_unassigned",
		data: {
			label: label(null, detached.body.updatedAt),
			task: { id: "t3", boardId: "b1", organizationId: "o1" },
			boardId: "b1",
			taskId: "t3",
			userId: "member",
			type: "label_unassigned",
			initiatorId: "member",
		},
	});
	const attach = (taskId: string) =>
		call("member", "PUT", "/label/l-org/task", { taskId });
	expect(await attach("tx")).toMatchObject({
		status: 400,
		text: "Label and task must belong to the same organization",
	});
	expect(await attach("none")).toMatchObject({
		status: 404,
		text: "Task not found",
	});
	// The task has a label of that name already.
	expect((await attach("t1")).status).toBe(500);
	expect(await call("member", "DELETE", "/label/l-org/task")).toMatchObject({
		status: 400,
		text: "Label is not assigned to a task",
	});
	expect(await labels()).toEqual([
		"l-else else #1 t1",
		"l-org bug #1 null",
		"l-t1 bug #1 t1",
		"l-t2 bug #1 t2",
		"l-x bug #1 tx",
	]);
}, 30_000);

test("B7 labels: a change of the organization's label reaches its copies, in that organization only", async () => {
	// 'l-t1' may not take the name 'else': its task has it. So nothing changes.
	const before = await labels();
	const put = (id: string, name: string) =>
		call("member", "PUT", `/label/${id}`, { name, color: "#9" });
	expect((await put("l-org", "else")).status).toBe(500);
	expect(await labels()).toEqual(before);
	// A label on a task changes alone.
	expect((await put("l-t2", "only")).body).toMatchObject({
		id: "l-t2",
		name: "only",
		color: "#9",
	});
	expect(await labels()).toEqual([
		"l-else else #1 t1",
		"l-org bug #1 null",
		"l-t1 bug #1 t1",
		"l-t2 only #9 t2",
		"l-x bug #1 tx",
	]);
	const renamed = await put("l-org", "defect");
	expect(Object.keys(renamed.body)).toEqual(LABEL_KEYS);
	expect(await labels()).toEqual([
		"l-else else #1 t1",
		"l-org defect #9 null",
		"l-t1 defect #9 t1",
		"l-t2 only #9 t2",
		"l-x bug #1 tx",
	]);
	for (const id of ["l-org", "l-t1"])
		expect(await age("label", "updated_at", id)).toBeLessThan(60);
	expect(
		await status(
			(await use("label/controllers/update-label"))("none", "n", "c"),
		),
	).toBe(404);

	const alone = await call("member", "DELETE", "/label/l-else");
	expect(Object.keys(alone.body)).toEqual(LABEL_KEYS);
	expect(told).toEqual([
		{
			event: "task.label_deleted",
			data: {
				label: expect.objectContaining({ id: "l-else", taskId: "t1" }),
				task: { id: "t1", boardId: "b1", organizationId: "o1" },
				boardId: "b1",
				taskId: "t1",
				userId: "member",
				type: "label_deleted",
				initiatorId: "member",
			},
		},
	]);
	told.length = 0;
	await pg`UPDATE label SET name = 'defect' WHERE id IN ('l-x', 'l-t2')`;
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		VALUES ('l-y', 'kept', '#1', 't1', 'o1')`;
	expect((await call("member", "DELETE", "/label/l-org")).body).toMatchObject({
		id: "l-org",
		name: "defect",
	});
	expect(await labels()).toEqual(["l-x defect #1 tx", "l-y kept #1 t1"]);
	expect(told.map((t) => t.data.taskId).sort()).toEqual(["t1", "t2"]);
	const first = told.find((t) => t.data.taskId === "t1");
	expect(first?.data).toEqual({
		label: {
			id: "l-t1",
			name: "defect",
			color: "#9",
			source: "kaneo",
			createdAt: new Date(D),
			updatedAt: expect.any(Date),
			taskId: "t1",
			organizationId: "o1",
		},
		task: { id: "t1", boardId: "b1" },
		boardId: "b1",
		taskId: "t1",
		userId: "member",
		type: "label_deleted",
		initiatorId: "member",
	});
	for (const path of ["delete-label", "unassign-label-from-task"])
		expect(
			await status((await use(`label/controllers/${path}`))("none", "member")),
		).toBe(404);
	expect(
		await status(
			(await use("label/controllers/assign-label-to-task"))("none", "t1", "u"),
		),
	).toBe(404);
}, 30_000);

const TYPE_KEYS = [
	"id",
	"boardId",
	"name",
	"color",
	"icon",
	"position",
	"createdAt",
	"updatedAt",
];
const DEFAULT_TYPES = ["Blocked", "Need Approval", "Need Help", "Need Input"];
const names = (rows: Array<{ name: string }>) => rows.map((r) => r.name);

test("B8 flag types", async () => {
	const list = await call("viewer", "GET", "/flag/type/board/b1");
	expect(names(list.body)).toEqual(["Help", "Blocked"]);
	expect(list.body[1]).toEqual({
		id: "ft1",
		boardId: "b1",
		name: "Blocked",
		color: "#f00",
		icon: "ban",
		position: 1,
		createdAt: D,
		updatedAt: D,
	});
	expect(Object.keys(list.body[0])).toEqual(TYPE_KEYS);

	const create = (body: object) =>
		call("owner", "POST", "/flag/type", { boardId: "b1", ...body });
	const made = await create({ name: "New" });
	expect(Object.keys(made.body)).toEqual(TYPE_KEYS);
	expect(made.body).toMatchObject({ color: null, icon: null, position: 0 });
	expect(await create({ name: "New" })).toMatchObject({
		status: 409,
		text: "A flag type with this name already exists on this board",
	});
	// The same name on another board is free.
	expect((await create({ name: "Theirs", position: 3 })).status).toBe(200);
	expect((await create({ name: "Half", position: 1.5 })).status).toBe(500);
	expect(
		await status(
			(await use("flag/controllers/create-flag-type"))({
				boardId: "none",
				name: "n",
			}),
		),
	).toBe(404);

	const change = (id: string, body: object) =>
		call("owner", "PUT", `/flag/type/${id}`, body);
	const changed = await change("ft1", { name: "Stuck", icon: null });
	expect(Object.keys(changed.body)).toEqual(TYPE_KEYS);
	expect(changed.body).toMatchObject({
		name: "Stuck",
		color: "#f00",
		icon: null,
		position: 1,
	});
	expect(await age("flag_type", "updated_at", "ft1")).toBeLessThan(60);
	expect((await change("ft1", {})).body).toMatchObject({ name: "Stuck" });
	expect((await change("ft1", { position: 5 })).body.position).toBe(5);
	expect((await change("ft1", { position: 1.5 })).status).toBe(500);
	expect((await change("ft1", { name: "Help" })).status).toBe(500);
	expect(await change("none", { name: "n" })).toMatchObject({
		status: 404,
		text: "Flag type not found",
	});
	const gone = await call("owner", "DELETE", "/flag/type/ft1");
	expect(Object.keys(gone.body)).toEqual(TYPE_KEYS);
	expect(await call("owner", "DELETE", "/flag/type/ft1")).toMatchObject({
		status: 404,
		text: "Flag type not found",
	});

	// A board without any gets the four defaults, once.
	const seeded = await call("viewer", "GET", "/flag/type/board/look");
	expect(names(seeded.body)).toEqual(DEFAULT_TYPES);
	expect(seeded.body[3]).toMatchObject({
		boardId: "look",
		color: "#8b5cf6",
		icon: "message-circle-question",
		position: 3,
	});
	expect((await call("viewer", "GET", "/flag/type/board/look")).text).toBe(
		seeded.text,
	);
	// Somebody else seeds at the same moment: no error, and the same four.
	await pg`DELETE FROM flag_type WHERE board_id = 'look'`;
	const both = await during(
		async (tx) => {
			for (const [i, name] of DEFAULT_TYPES.entries())
				await tx`INSERT INTO flag_type (id, board_id, name, position)
					VALUES (${`d${i}`}, 'look', ${name}, ${i})`;
		},
		() => call("viewer", "GET", "/flag/type/board/look"),
	);
	expect(both.body.map((t: { id: string }) => t.id)).toEqual([
		"d0",
		"d1",
		"d2",
		"d3",
	]);
	expect(
		await status(
			(await use("flag/controllers/get-flag-types-by-board-id"))("none"),
		),
	).toBe(404);
}, 30_000);

const FLAG_KEYS = [
	"id",
	"taskId",
	"flagTypeId",
	"flaggedBy",
	"targetUserId",
	"targetTeamId",
	"note",
	"resolveNote",
	"resolvedAt",
	"resolvedBy",
	"createdAt",
	"updatedAt",
];
const raise = (who: Caller, task: string, body: object) =>
	call(who, "POST", `/flag/task/${task}`, { flagTypeId: "ft1", ...body });
const resolve = (who: Caller, id: string) =>
	call(who, "POST", `/flag/${id}/resolve`, { resolveNote: " done " });

test("B9 flags: raise, read and resolve", async () => {
	const raised = await raise("member", "t1", {
		targetUserId: "owner",
		note: "look",
	});
	expect(Object.keys(raised.body)).toEqual(FLAG_KEYS);
	expect(raised.body).toMatchObject({
		taskId: "t1",
		flaggedBy: "member",
		targetUserId: "owner",
		targetTeamId: null,
		note: "look",
		resolvedAt: null,
	});
	const id = raised.body.id;
	expect(told).toEqual([
		{
			event: "task.flag_raised",
			data: {
				boardId: "b1",
				taskId: "t1",
				userId: "member",
				type: "flag_raised",
				flagId: id,
				flagTypeId: "ft1",
				flagTypeName: "Blocked",
				flagTypeColor: "#f00",
				flagTypeIcon: "ban",
				targetUserId: "owner",
				targetTeamId: null,
				note: "look",
				initiatorId: "member",
			},
		},
	]);
	expect(await raise("owner", "t1", { targetUserId: "owner" })).toMatchObject({
		status: 409,
		text: "This flag is already active for that target",
	});
	// Another target, type or task is another flag.
	const team = await raise("member", "t1", { targetTeamId: "parent" });
	expect(team.body).toMatchObject({
		targetUserId: null,
		targetTeamId: "parent",
	});
	expect((await raise("member", "t1", { targetTeamId: "parent" })).status).toBe(
		409,
	);
	expect((await raise("member", "t1", { targetUserId: "viewer" })).status).toBe(
		200,
	);
	const help = await raise("member", "t1", {
		flagTypeId: "ft0",
		targetUserId: "owner",
	});
	expect(help.status).toBe(200);
	expect((await raise("member", "t2", { targetUserId: "owner" })).status).toBe(
		200,
	);
	expect(
		await raise("member", "t1", { flagTypeId: "ftx", targetUserId: "owner" }),
	).toMatchObject({ status: 404, text: "Flag type not found on this board" });
	expect((await raise("member", "t1", {})).status).toBe(400);
	expect(
		await status(
			(await use("flag/controllers/raise-task-flag"))({
				taskId: "none",
				flagTypeId: "ft1",
				flaggedBy: "member",
				targetUserId: "owner",
			}),
		),
	).toBe(404);

	// Who may only read does not take it away either.
	expect(await resolve("viewer", id)).toMatchObject({
		status: 403,
		text: "Insufficient permissions",
	});
	expect(await resolve("narrow-key", id)).toMatchObject({
		status: 403,
		text: "Insufficient API key scope",
	});
	const resolved = await resolve("owner", id);
	expect(Object.keys(resolved.body)).toEqual(FLAG_KEYS);
	expect(resolved.body).toMatchObject({
		id,
		resolveNote: "done",
		resolvedBy: "owner",
		note: "look",
	});
	for (const column of ["resolved_at", "updated_at"])
		expect(await age("task_flag", column, id)).toBeLessThan(60);
	expect(told[told.length - 1]).toEqual({
		event: "task.flag_resolved",
		data: {
			boardId: "b1",
			taskId: "t1",
			userId: "owner",
			type: "flag_resolved",
			flagId: id,
			flagTypeId: "ft1",
			flagTypeName: "Blocked",
			flagTypeColor: "#f00",
			flagTypeIcon: "ban",
			resolvedBy: "owner",
			resolveNote: "done",
			targetUserId: "owner",
			targetTeamId: null,
			initiatorId: "owner",
		},
	});
	expect(await resolve("member", id)).toMatchObject({
		status: 409,
		text: "Flag is already resolved",
	});
	expect(await resolve("member", "none")).toMatchObject({
		status: 404,
		text: "Flag not found",
	});
	// Resolved, so it may be raised again.
	const again = await raise("member", "t1", { targetUserId: "owner" });
	expect(again.status).toBe(200);

	await pg`UPDATE task_flag SET created_at = '2026-01-01' WHERE id = ${team.body.id}`;
	await pg`UPDATE task_flag SET created_at = '2026-01-02 03:04:05.678901' WHERE id = ${id}`;
	const active = await call("viewer", "GET", "/flag/task/t1");
	expect(active.body).toHaveLength(4);
	expect(active.body[0].id).toBe(help.body.id);
	expect(active.body[3]).toMatchObject({
		id: team.body.id,
		flagTypeName: "Blocked",
		flaggedByName: "The member",
		targetUserName: null,
		targetTeamName: "Parent",
		resolvedAt: null,
		resolvedByName: null,
		createdAt: D,
	});
	const history = await call(
		"viewer",
		"GET",
		"/flag/task/t1?includeResolved=true",
	);
	expect(history.body).toHaveLength(5);
	expect(history.body[3]).toMatchObject({
		id,
		targetUserName: "The owner",
		resolvedBy: "owner",
		resolvedByName: "The owner",
		createdAt: "2026-01-02T03:04:05.678Z",
	});
	expect(Object.keys(history.body[3])).toEqual([
		"id",
		"taskId",
		"flagTypeId",
		"flagTypeName",
		"flagTypeColor",
		"flagTypeIcon",
		"flaggedBy",
		"flaggedByName",
		"targetUserId",
		"targetUserName",
		"targetTeamId",
		"targetTeamName",
		"note",
		"resolvedAt",
		"resolvedBy",
		"resolvedByName",
		"createdAt",
		"updatedAt",
	]);
	// As the task list asks: several tasks, or none.
	const flags = (await use("flag/controllers/get-task-flags")) as (
		ids: string[],
	) => Promise<Array<{ taskId: string }>>;
	expect((await flags(["t1", "t2"])).map((f) => f.taskId).sort()).toEqual([
		"t1",
		"t1",
		"t1",
		"t1",
		"t2",
	]);
	expect(await flags(["t2", "tx"])).toHaveLength(1);
	expect(await flags([])).toEqual([]);

	// Two resolve it at once: the first one stays.
	const late = await during(
		(
			tx,
		) => tx`UPDATE task_flag SET resolved_at = '2026-01-01', resolved_by = 'owner',
			resolve_note = 'mine' WHERE id = ${again.body.id}`,
		() => resolve("member", again.body.id),
	);
	expect(late).toMatchObject({ status: 409, text: "Flag is already resolved" });
	expect(
		(
			await pg`SELECT resolved_by, resolve_note FROM task_flag WHERE id = ${again.body.id}`
		)[0],
	).toEqual({ resolved_by: "owner", resolve_note: "mine" } as never);
	// The activity feed is written after the answer.
	for (let i = 0; i < 80; i++) {
		const [{ n }] =
			await pg`SELECT count(*)::int AS n FROM activity WHERE type LIKE 'flag_%'`;
		if (n >= 7) break;
		await Bun.sleep(50);
	}
}, 30_000);

const flagged = (rows: Array<[string, string, string | null, string | null]>) =>
	Promise.all(
		rows.map(
			([id, task, user, team], i) =>
				pg`INSERT INTO task_flag (id, task_id, flag_type_id, flagged_by, target_user_id, target_team_id, note, created_at)
					VALUES (${id}, ${task}, ${task === "tx" ? "ftx" : task === "th" ? "fth" : "ft1"},
						'owner', ${user}, ${team}, 'n', ${`2026-01-0${9 - i}`})`,
		),
	);

test("B10 my flags: mine and my teams', active, in the organization that was asked", async () => {
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m5', 'o2', 'member', 'member', now())`;
	await flagged([
		["f-me", "t1", "member", null],
		["f-parent", "t2", null, "parent"],
		["f-x", "tx", "member", null],
		["f-x-team", "tx", null, "team-x"],
		["f-crossed", "t1", null, "team-x"],
		["f-else", "t1", "viewer", null],
		["f-others", "t1", null, "others"],
		["f-done", "t2", "member", null],
	]);
	await pg`UPDATE task_flag SET resolved_at = now() WHERE id = 'f-done'`;
	const mine = async (who: Who, query = "") =>
		(await call(who, "GET", `/flag/mine${query}`)).body.map(
			(f: { id: string }) => f.id,
		);
	expect(await mine("member")).toEqual([
		"f-me",
		"f-parent",
		"f-x",
		"f-x-team",
		"f-crossed",
	]);
	expect(await mine("member", "?organizationId=o1")).toEqual([
		"f-me",
		"f-parent",
	]);
	expect(await mine("member", "?organizationId=o2")).toEqual([
		"f-x",
		"f-x-team",
	]);
	// Without a team, only what names the user.
	expect(await mine("owner")).toEqual([]);
	expect(await mine("viewer")).toEqual(["f-else", "f-others"]);
	expect((await call("member", "GET", "/flag/mine")).text).toStartWith(
		`[${JSON.stringify({
			id: "f-me",
			taskId: "t1",
			taskTitle: "first",
			taskNumber: 1,
			boardId: "b1",
			boardName: "One",
			organizationId: "o1",
			flagTypeId: "ft1",
			flagTypeName: "Blocked",
			flagTypeColor: "#f00",
			flagTypeIcon: "ban",
			flaggedBy: "owner",
			targetUserId: "member",
			targetTeamId: null,
			note: "n",
			createdAt: "2026-01-09T00:00:00.000Z",
		})},`,
	);
}, 30_000);

const MILESTONE_KEYS = [
	"id",
	"boardId",
	"name",
	"description",
	"dueDate",
	"status",
	"position",
	"completedAt",
	"createdAt",
	"updatedAt",
];

test("B11 milestones", async () => {
	const at = "/milestone/board/b1";
	const list = await call("viewer", "GET", at);
	expect(names(list.body)).toEqual(["Zero", "Alpha", "Beta"]);
	expect((await call("viewer", "GET", `${at}/ms0`)).text).toBe(
		`{"id":"ms0","boardId":"b1","name":"Zero","description":null,"dueDate":null,"status":"planned","position":0,"completedAt":null,"createdAt":"${D}","updatedAt":"${D}"}`,
	);
	expect(await call("viewer", "GET", `${at}/msx`)).toMatchObject({
		status: 404,
		text: "Milestone not found",
	});

	const create = (body: object) => call("owner", "POST", at, body);
	const made = await create({ name: "Dated", dueDate: "2026-03-01" });
	expect(Object.keys(made.body)).toEqual(MILESTONE_KEYS);
	expect(made.body).toMatchObject({
		description: null,
		dueDate: "2026-03-01T00:00:00.000Z",
		status: "planned",
		position: 0,
		completedAt: null,
	});
	expect(
		(
			await pg`SELECT due_date::text AS due FROM milestone WHERE id = ${made.body.id}`
		)[0].due,
	).toBe("2026-03-01 00:00:00");
	expect(
		(await create({ name: "Theirs", description: "d" })).body,
	).toMatchObject({ description: "d", dueDate: null });
	expect(await create({ name: "Dated" })).toMatchObject({
		status: 409,
		text: "A milestone with this name already exists on this board",
	});
	// Dates that PostgreSQL or JavaScript cannot read are refused.
	for (const dueDate of ["0000-01-01", "2026-13-45"]) {
		expect((await create({ name: dueDate, dueDate })).status).toBe(500);
		expect((await call("owner", "PUT", `${at}/ms1`, { dueDate })).status).toBe(
			500,
		);
	}
	expect(
		await status(
			(await use("milestone/controllers/create-milestone"))({
				boardId: "none",
				name: "n",
			}),
		),
	).toBe(404);

	const change = (id: string, body: object) =>
		call("owner", "PUT", `${at}/${id}`, body);
	const done = await change("ms1", {
		status: "completed",
		dueDate: "2026-04-01",
		description: "x",
		position: 6,
	});
	expect(Object.keys(done.body)).toEqual(MILESTONE_KEYS);
	expect(done.body).toMatchObject({
		name: "Alpha",
		status: "completed",
		dueDate: "2026-04-01T00:00:00.000Z",
		position: 6,
	});
	expect(await age("milestone", "completed_at", "ms1")).toBeLessThan(60);
	expect(await age("milestone", "updated_at", "ms1")).toBeLessThan(60);
	// It stays completed at the same moment, to the millisecond.
	await pg`UPDATE milestone SET completed_at = '2026-01-05 06:07:08.910111' WHERE id = 'ms1'`;
	expect((await change("ms1", { name: "Alpha" })).body).toMatchObject({
		completedAt: "2026-01-05T06:07:08.910Z",
		description: "x",
		dueDate: "2026-04-01T00:00:00.000Z",
	});
	expect(
		(
			await pg`SELECT completed_at::text AS at FROM milestone WHERE id = 'ms1'`
		)[0].at,
	).toBe("2026-01-05 06:07:08.91");
	expect(
		(await change("ms1", { status: "active", dueDate: null })).body,
	).toMatchObject({ completedAt: null, dueDate: null });
	expect((await change("ms1", { name: "Beta" })).status).toBe(409);
	expect((await change("ms1", { position: 1.5 })).status).toBe(500);
	expect((await change("ms2", { name: "Theirs too" })).status).toBe(200);
	const before = await stored(["milestone"]);
	expect((await change("msx", { name: "n" })).status).toBe(404);
	expect((await call("owner", "DELETE", `${at}/msx`)).status).toBe(404);
	expect(await stored(["milestone"])).toEqual(before);
	// The name is free: only another board has it.
	await pg`UPDATE milestone SET name = 'Shared' WHERE id = 'msx'`;
	expect((await change("ms2", { name: "Shared" })).status).toBe(200);

	await pg`UPDATE task SET milestone_id = 'ms2' WHERE id = 't1'`;
	const gone = await call("owner", "DELETE", `${at}/ms2`);
	expect(Object.keys(gone.body)).toEqual(MILESTONE_KEYS);
	expect(
		(await pg`SELECT milestone_id FROM task WHERE id = 't1'`)[0].milestone_id,
	).toBeNull();
}, 30_000);

test("B12 a task's milestone goes to its subtasks on the same board", async () => {
	await pg`INSERT INTO task_relation (id, source_task_id, target_task_id, relation_type)
		VALUES ('r1', 't1', 't2', 'subtask'), ('r2', 't2', 'tl', 'subtask'),
			('r3', 't2', 't1', 'subtask'), ('r4', 't1', 't3', 'blocks')`;
	const assign = (task: string, milestoneId: string | null) =>
		call("member", "PUT", `/milestone/board/b1/task/${task}`, { milestoneId });
	const placed = async () =>
		Object.fromEntries(
			(await pg`SELECT id, milestone_id FROM task ORDER BY id`).map((t) => [
				t.id,
				t.milestone_id,
			]),
		);
	const none = { t1: null, t2: null, t3: null, th: null, tl: null, tx: null };
	const set = await assign("t1", "ms1");
	expect(Object.keys(set.body)).toEqual(TASK_KEYS);
	expect(set.body).toMatchObject({
		id: "t1",
		milestoneId: "ms1",
		startDate: "2026-02-01T00:00:00.123Z",
		descriptionHistory: [{ content: null, editedAt: "x", userId: "u" }],
		createdAt: D,
	});
	expect(await placed()).toEqual({ ...none, t1: "ms1", t2: "ms1" });
	for (const id of ["t1", "t2"])
		expect(await age("task", "updated_at", id)).toBeLessThan(60);
	expect((await assign("t3", "ms2")).status).toBe(200);
	expect(await assign("t1", "msx")).toMatchObject({
		status: 400,
		text: "Milestone does not belong to the task's board",
	});
	expect(await assign("t1", "none")).toMatchObject({
		status: 404,
		text: "Milestone not found",
	});
	for (const task of ["tl", "tx", "none"])
		expect(await assign(task, null)).toMatchObject({
			status: 404,
			text: "Task not found on this board",
		});
	expect(await placed()).toEqual({
		...none,
		t1: "ms1",
		t2: "ms1",
		t3: "ms2",
	});
	expect((await assign("t1", null)).body.milestoneId).toBeNull();
	expect(await placed()).toEqual({ ...none, t3: "ms2" });
}, 30_000);

test("B13 a ticket by its key, by an old key and by its id", async () => {
	await pg`INSERT INTO organization_slug_alias (id, organization_id, slug)
		VALUES ('a1', 'o1', 'Old-Acme')`;
	await pg`INSERT INTO board_key_alias (id, organization_id, board_id, key)
		VALUES ('k1', 'o1', 'b1', 'UNO'), ('k2', 'o2', 'b2', 'DUE')`;
	const get = (who: Who, path: string) =>
		call(who, "GET", `/organization/${path}`);
	const answer = (used: [boolean, boolean, boolean]) =>
		JSON.stringify({
			ticketId: "t1",
			ticketKey: "ONE-1",
			number: 1,
			title: "first",
			organization: { id: "o1", slug: "Acme" },
			board: { id: "b1", key: "ONE" },
			resolution: {
				usedOrganizationAlias: used[0],
				usedBoardAlias: used[1],
				usedLegacyId: used[2],
			},
		});
	for (const [path, ...used] of [
		["acme/ticket/one-1", false, false, false],
		["o1/ticket/ONE-1", false, false, false],
		["old-acme/ticket/ONE-1", true, false, false],
		["ACME/ticket/uno-1", false, true, false],
		["old-acme/ticket/UNO-1", true, true, false],
		["acme/ticket/t1", false, false, true],
	] as Array<[string, boolean, boolean, boolean]>)
		expect([path, (await get("viewer", path)).text]).toEqual([
			path,
			answer(used),
		]);
	for (const path of [
		"nope/ticket/ONE-1",
		"acme/ticket/NOPE-1",
		"acme/ticket/ONE-9",
		// Deleted, by key and by id.
		"acme/ticket/ONE-3",
		"acme/ticket/t3",
		// The other organization's, by its old key and by id.
		"acme/ticket/DUE-1",
		"acme/ticket/tx",
	])
		expect(await get("root", path), path).toMatchObject({
			status: 404,
			text: "Ticket not found",
		});
	expect((await get("root", "globex/ticket/ONE-1")).body.ticketId).toBe("tx");
	// Past `integer`: the old answer.
	expect((await get("viewer", "acme/ticket/ONE-3000000000")).status).toBe(500);

	await pg`INSERT INTO organization_slug_alias (id, organization_id, slug)
		VALUES ('a2', 'o1', 'aardvark'), ('a3', 'o2', 'theirs')`;
	await pg`INSERT INTO board_key_alias (id, organization_id, board_id, key)
		VALUES ('k3', 'o1', 'b1', 'EINS')`;
	const inventory = await get("owner", "o1/identity-aliases");
	expect(inventory.text).toBe(
		JSON.stringify({
			organization: { currentSlug: "Acme", aliases: ["aardvark", "Old-Acme"] },
			boards: [
				{
					boardId: "hidden",
					boardName: "Hidden",
					currentKey: "HID",
					aliases: [],
				},
				{ boardId: "look", boardName: "Look", currentKey: "LOOK", aliases: [] },
				{
					boardId: "b1",
					boardName: "One",
					currentKey: "ONE",
					aliases: ["EINS", "UNO"],
				},
			],
		}),
	);
	// A board that one may not see is not in it.
	expect((await get("member", "o1/identity-aliases")).body).toEqual({
		...inventory.body,
		boards: inventory.body.boards.slice(1),
	});
	expect((await get("root", "none/identity-aliases")).status).toBe(404);
}, 30_000);

/** The three renames follow one rule; each case names what differs. */
const RENAMES = {
	organization: {
		put: (name: string) =>
			call("root", "PUT", "/organization/o1/slug", { slug: name }),
		table: "organization",
		id: "o1",
		alias: "organization_slug_alias",
		aliases: () =>
			pg`SELECT slug AS name FROM organization_slug_alias
				WHERE organization_id = 'o1' ORDER BY slug`,
		add: (name: string, mine: boolean) =>
			pg`INSERT INTO organization_slug_alias (id, organization_id, slug)
				VALUES (${`x-${name}`}, ${mine ? "o1" : "o2"}, ${name})`,
		first: "Acme",
		taken: "globex",
		message: "Organization slug is already reserved",
		answer: (name: string) => ({ id: "o1", slug: name }),
		spell: (name: string) => name.toLowerCase(),
	},
	board: {
		put: (name: string) => call("owner", "PUT", "/board/b1/key", { key: name }),
		table: "board",
		id: "b1",
		alias: "board_key_alias",
		aliases: () =>
			pg`SELECT key AS name FROM board_key_alias WHERE board_id = 'b1' ORDER BY key`,
		add: (name: string, mine: boolean) =>
			pg`INSERT INTO board_key_alias (id, organization_id, board_id, key)
				VALUES (${`x-${name}`}, 'o1', ${mine ? "b1" : "look"}, ${name})`,
		first: "ONE",
		taken: "look",
		message: "Board key is already reserved",
		answer: (name: string) => ({ id: "b1", key: name }),
		spell: (name: string) => name.toUpperCase(),
	},
	project: {
		put: async (name: string) => {
			const res = await call("owner", "PUT", "/project/p1/slug", {
				slug: name,
			});
			return res.body
				? { ...res, body: { id: res.body.id, slug: res.body.slug } }
				: res;
		},
		table: "project",
		id: "p1",
		alias: "project_slug_alias",
		aliases: () =>
			pg`SELECT slug AS name FROM project_slug_alias WHERE project_id = 'p1' ORDER BY slug`,
		add: (name: string, mine: boolean) =>
			pg`INSERT INTO project_slug_alias (id, organization_id, project_id, slug)
				VALUES (${`x-${name}`}, 'o1', ${mine ? "p1" : "p1b"}, ${name})`,
		first: "Apollo",
		taken: "gemini",
		message: "Project slug is already reserved",
		answer: (name: string) => ({ id: "p1", slug: name }),
		spell: (name: string) => name.toLowerCase(),
	},
};
for (const [kind, it] of Object.entries(RENAMES))
	test(`B14 renaming a ${kind}: the old name still leads there, and nobody else's is taken`, async () => {
		const old = async () => (await it.aliases()).map((a) => a.name);
		const now = async () =>
			(await pg`SELECT slug FROM ${pg(it.table)} WHERE id = ${it.id}`)[0].slug;
		expect((await it.put("no spaces")).status).toBe(400);
		// Only the case differs: nothing changes.
		expect((await it.put(it.first.toLowerCase())).status).toBe(200);
		expect([await now(), await old()]).toEqual([it.first, []]);

		const renamed = await it.put("next");
		expect(renamed.body).toEqual(it.answer(it.spell("next")));
		expect([await now(), await old()]).toEqual([it.spell("next"), [it.first]]);
		if (kind === "project")
			expect(await age("project", "updated_at", "p1")).toBeLessThan(60);
		// Back to its own old name, which is then no alias any more.
		expect((await it.put(it.first)).status).toBe(200);
		expect([await now(), await old()]).toEqual([
			it.spell(it.first),
			[it.spell("next")],
		]);

		await it.add("Theirs", false);
		for (const name of [it.taken, "theirs"])
			expect(await it.put(name), name).toMatchObject({
				status: 409,
				text: it.message,
			});
		expect(await now()).toBe(it.spell(it.first));
		// Its present name is an alias already: that is no error.
		await it.add(it.spell(it.first), true);
		expect((await it.put("last")).status).toBe(200);
		expect(await old()).toEqual(
			[it.spell(it.first), it.spell("next")].sort((a, b) => (a < b ? -1 : 1)),
		);
		expect(
			await pg`SELECT 1 FROM ${pg(it.alias)} WHERE id = 'x-Theirs'`,
		).toHaveLength(1);

		// Somebody renames it at the same moment: the name they gave becomes the
		// alias, not the one from before.
		const both = await during(
			(tx) =>
				tx`UPDATE ${tx(it.table)} SET slug = ${it.spell("between")} WHERE id = ${it.id}`,
			() => it.put("after"),
		);
		expect(both.status).toBe(200);
		expect(await now()).toBe(it.spell("after"));
		expect(await old()).toContain(it.spell("between"));
		expect(await old()).not.toContain(it.spell("last"));
	}, 30_000);

test("B15 a name is reserved in its own organization only", async () => {
	const board = await use("identity/rename-identity", "renameBoardKey");
	const project = await use("identity/rename-identity", "renameProjectSlug");
	await pg`INSERT INTO board_key_alias (id, organization_id, board_id, key)
		VALUES ('k', 'o2', 'b2', 'DUE')`;
	await pg`INSERT INTO project_slug_alias (id, organization_id, project_id, slug)
		VALUES ('s', 'o2', 'p2', 'venus')`;
	await pg`UPDATE board SET slug = 'TWO' WHERE id = 'b2'`;
	const before = await stored();
	expect(await status(board("b1", "o2", "NEW"))).toBe(404);
	expect(await status(project("p1", "o2", "new"))).toBe(404);
	expect(
		await status(
			(await use("identity/rename-identity", "renameOrganizationSlug"))(
				"none",
				"new",
			),
		),
	).toBe(404);
	expect(await stored()).toEqual(before);
	// The other organization's names, present and old, are free here.
	for (const key of ["TWO", "DUE"])
		expect(await board("b1", "o1", key)).toEqual({ id: "b1", key });
	for (const slug of ["mercury", "venus"])
		expect(await project("p1", "o1", slug)).toEqual({ id: "p1", slug });
	expect(await pg`SELECT 1 FROM board_key_alias WHERE id = 'k'`).toHaveLength(
		1,
	);
	expect(
		await pg`SELECT 1 FROM project_slug_alias WHERE id = 's'`,
	).toHaveLength(1);
}, 30_000);

/** What the old code let through (B1 has what it refused already). */
test("B16 nobody changes a flag type or resolves a flag of a board they may not change", async () => {
	await flagged([
		["f-1", "t1", "owner", null],
		["f-look", "tl", "owner", null],
		["f-hidden", "th", "owner", null],
	]);
	await pg`INSERT INTO flag_type (id, board_id, name) VALUES ('ftl', 'look', 'Look')`;
	const before = await stored();
	const refused = async (
		who: Caller,
		type: string,
		flag: string,
		code: number,
		texts = ["Flag type not found", "Flag not found"],
	) => {
		const at = `/flag/type/${type}`;
		for (const [text, run] of [
			[texts[0], () => call(who, "PUT", at, { name: "n" })],
			[texts[0], () => call(who, "DELETE", at)],
			[texts[1], () => resolve(who, flag)],
		] as const)
			expect(await run(), `${who} ${type}`).toMatchObject({
				status: code,
				text,
			});
	};
	await refused(null, "ft1", "f-1", 401, ["Unauthorized", "Unauthorized"]);
	// As if they did not exist.
	await refused("outsider", "ft1", "f-1", 404);
	await refused("agent-key", "ft1", "f-1", 404);
	await refused("member", "fth", "f-hidden", 404);
	await refused("member", "ftl", "f-look", 404);
	// A flag type is a setting of the board, and goes with everybody's flags.
	for (const [who, text] of [
		["viewer", "Insufficient permissions"],
		["member", "Insufficient permissions"],
		["narrow-key", "Insufficient API key scope"],
	] as const)
		for (const run of [
			() => call(who, "PUT", "/flag/type/ft1", { name: "n" }),
			() => call(who, "DELETE", "/flag/type/ft1"),
		])
			expect(await run(), who).toMatchObject({ status: 403, text });
	// The guard looked at one board and the handler wrote to the other.
	expect(
		(
			await call("owner", "POST", "/flag/type?boardId=b1", {
				boardId: "b2",
				name: "n",
			})
		).status,
	).toBe(400);
	expect(await stored()).toEqual(before);
	expect(told).toEqual([]);

	// Who may, still may: also with a key, and an instance admin.
	expect((await resolve("key", "f-1")).status).toBe(200);
	expect(
		(await call("root", "PUT", "/flag/type/ftx", { name: "n" })).status,
	).toBe(200);
	expect(
		(
			await call("owner", "POST", "/flag/type?boardId=b1", {
				boardId: "b1",
				name: "n",
			})
		).status,
	).toBe(200);
}, 30_000);

test("B17 my flags show no task that I may not read", async () => {
	await flagged([
		["f-1", "t1", "member", null],
		["f-hidden", "th", "member", null],
		["f-left", "tx", "member", null],
		["f-look", "tl", "member", null],
	]);
	const mine = async (who: Caller, query = "") =>
		(await call(who, "GET", `/flag/mine${query}`)).body.map(
			(f: { id: string }) => f.id,
		);
	expect(await mine("member")).toEqual(["f-1", "f-look"]);
	expect(await mine("member", "?organizationId=o2")).toEqual([]);
	await pg`UPDATE task_flag SET target_user_id = 'root' WHERE id = 'f-left'`;
	expect(await mine("root")).toEqual(["f-left"]);
	await pg`UPDATE task_flag SET target_user_id = 'owner' WHERE id = 'f-1'`;
	expect(await mine("key")).toEqual(["f-1"]);
	expect(await mine("agent-key")).toEqual([]);
}, 30_000);

test("B18 a label of a task changes only for who may edit the task's board", async () => {
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		VALUES ('l-th', 'secret', '#1', 'th', 'o1'), ('l-tl', 'look', '#1', 'tl', 'o1')`;
	const before = await labels();
	for (const [task, label] of [
		["th", "l-th"],
		["tl", "l-tl"],
	])
		for (const [method, path, body] of [
			[
				"POST",
				"",
				{ name: "n", color: "#2", organizationId: "o1", taskId: task },
			],
			// Onto the task, and away from it.
			["PUT", "/l-org/task", { taskId: task }],
			["PUT", `/${label}/task`, { taskId: "t2" }],
			["DELETE", `/${label}/task`, undefined],
			["PUT", `/${label}`, { name: "n", color: "#2" }],
			["DELETE", `/${label}`, undefined],
		] as const) {
			const got = await call("member", method, `/label${path}`, body);
			expect([task, method, path, got.status, got.text]).toEqual([
				task,
				method,
				path,
				404,
				"Task not found",
			]);
		}
	expect(await labels()).toEqual(before);
	expect(told).toEqual([]);

	// Who may edit the board, still may.
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, privilege)
		VALUES ('g-look', 'o1', 'board', 'look', 'member', 'edit')`;
	expect(
		(await call("member", "PUT", "/label/l-tl", { name: "n", color: "#2" }))
			.status,
	).toBe(200);
	expect((await call("member", "DELETE", "/label/l-tl/task")).status).toBe(200);
	expect((await call("owner", "DELETE", "/label/l-th")).status).toBe(200);
}, 30_000);

test("B21 an organization's label is shown and changed with its copies only on boards that one may see and edit", async () => {
	await pg`INSERT INTO label (id, name, color, task_id, organization_id) VALUES
		('l-mine', 'shared', '#1', NULL, 'o1'), ('l-c1', 'shared', '#1', 't1', 'o1'),
		('l-cl', 'shared', '#1', 'tl', 'o1'), ('l-ch', 'shared', '#1', 'th', 'o1')`;
	const copies = async () =>
		(await labels()).filter((l) => /^l-(mine|c.) /.test(l));
	const seen = async (who: Parameters<typeof call>[0]) =>
		(await call(who, "GET", "/label/organization/o1")).body
			.map((l: { id: string }) => l.id)
			.filter((id: string) => /^l-(mine|c.)$/.test(id))
			.sort();
	expect(await seen("owner")).toEqual(["l-c1", "l-ch", "l-cl", "l-mine"]);
	expect(await seen("member")).toEqual(["l-c1", "l-cl", "l-mine"]);
	expect((await call("member", "GET", "/label/l-cl")).status).toBe(200);
	expect((await call("member", "GET", "/label/l-ch")).status).toBe(404);

	await call("member", "PUT", "/label/l-mine", { name: "new", color: "#2" });
	expect(await copies()).toEqual([
		"l-c1 new #2 t1",
		"l-ch shared #1 th",
		"l-cl shared #1 tl",
		"l-mine new #2 null",
	]);
	await pg`UPDATE label SET name = 'new' WHERE id IN ('l-ch', 'l-cl')`;
	told.length = 0;
	await call("member", "DELETE", "/label/l-mine");
	expect(await copies()).toEqual(["l-ch new #1 th", "l-cl new #1 tl"]);
	expect(told).toHaveLength(1);

	await pg`INSERT INTO label (id, name, color, organization_id) VALUES ('l-mine', 'new', '#1', 'o1')`;
	await call("owner", "DELETE", "/label/l-mine");
	expect(await copies()).toEqual([]);
}, 30_000);

test("B19 a flag is aimed at a member or a team of the board's organization", async () => {
	for (const [target, text] of [
		[{ targetUserId: "outsider" }, "User does not belong to the organization"],
		[{ targetUserId: "none" }, "User does not belong to the organization"],
		[{ targetTeamId: "team-x" }, "Team does not belong to the organization"],
	] as const)
		expect(await raise("member", "t1", target)).toMatchObject({
			status: 400,
			text,
		});
	expect(await pg`SELECT id FROM task_flag`).toHaveLength(0);
	expect(told).toEqual([]);
}, 30_000);

test("B20 a board's default assignee is a member or a team of its organization", async () => {
	const put = (body: object) =>
		call("owner", "PUT", "/board/b1", { ...settings, ...body });
	const before = await stored(["board"]);
	expect(await put({ defaultAssigneeId: "outsider" })).toMatchObject({
		status: 400,
		text: "User does not belong to the organization",
	});
	expect(await put({ defaultAssigneeTeamId: "team-x" })).toMatchObject({
		status: 400,
		text: "Team does not belong to the organization",
	});
	expect(await stored(["board"])).toEqual(before);
	for (const body of [
		{ defaultAssigneeId: "member", defaultAssigneeTeamId: null },
		{ defaultAssigneeId: null, defaultAssigneeTeamId: "child" },
	])
		expect((await put(body)).body).toMatchObject(body);
}, 30_000);
