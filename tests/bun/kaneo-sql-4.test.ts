import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { disposablePostgres } from "../helpers/postgres";

/**
 * The project part of the old Kaneo tree: `project`, `data-table`, `ai` and
 * `search`. The cases ran against its Drizzle queries first; the plain SQL
 * (ADR 0022) has to answer and store the same. Users, sessions and keys are
 * inserted: nobody signs up.
 */
const L = "../../packages/kaneo-legacy/src";
const ORIGIN = "http://localhost:5273";
type Sql = Awaited<ReturnType<typeof disposablePostgres>>["sql"];
/** `pm` has a role of its own that may change projects and tasks, and is
 * neither owner nor admin: what a board or project lets them do decides. */
type Who = "root" | "owner" | "pm" | "member" | "viewer" | "outsider";
type Caller = Who | "key" | "narrow-key" | "project-key" | "agent-key" | null;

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
	return {
		status: res.status,
		text,
		body: res.ok && text ? JSON.parse(text) : null,
	};
};

const TABLES = [
	"organization",
	"organization_member",
	"board",
	"task",
	"label",
	"project",
	"project_slug_alias",
	"project_milestone",
	"project_ticket",
	"project_update",
	"project_board",
	"project_repo",
	"project_table_link",
	"data_table",
	"data_table_field",
	"data_table_row",
];
/** Every row but those of `except`, for "and nothing else changed". */
const stored = async (tables = TABLES, except: string[] = []) => {
	const rows: Record<string, unknown> = {};
	for (const table of tables)
		rows[table] = (
			await pg`SELECT to_jsonb(t) AS row FROM ${pg(table)} t
				WHERE NOT id = ANY(${except}) ORDER BY id`
		).map((r) => r.row);
	if (tables === TABLES)
		rows.data_table_cell = (
			await pg`SELECT to_jsonb(t) AS row FROM data_table_cell t ORDER BY row_id, field_id`
		).map((r) => r.row);
	return rows;
};
const row = async (table: string, id: string) =>
	(await pg`SELECT to_jsonb(t) AS row FROM ${pg(table)} t WHERE id = ${id}`)[0]
		?.row;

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
	meanwhile?: () => Promise<unknown>,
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
		await meanwhile?.();
	});
	return pending as Promise<A>;
};

/** The AI provider: answers `reply`, and remembers what it was asked. */
let reply: unknown = {};
const asked: Array<{
	authorization: string | null;
	path: string;
	body: Record<string, unknown> & {
		messages: Array<{ role: string; content: string }>;
	};
}> = [];
let provider = "";

const AI_ENV = [
	"AI_API_KEY",
	"AIPROXY_API_KEY",
	"AI_API_URL",
	"AI_MODEL",
	"AI_SECRET_ENCRYPTION_KEY",
	"NOTIFICATION_SECRET_ENCRYPTION_KEY",
	"KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS",
];
const envBefore = Object.fromEntries(AI_ENV.map((k) => [k, process.env[k]]));

beforeAll(async () => {
	const db = await disposablePostgres();
	resources.push(db.close);
	pg = db.sql;
	// A value bound as `timestamptz` is stored shifted: this session shows it.
	await pg`ALTER DATABASE postgres SET timezone TO 'Asia/Jakarta'`;
	const { host } = pg.options as unknown as { host: string[] };
	process.env.DATABASE_URL = `postgresql://stellarc_owner@localhost/postgres?host=${encodeURIComponent(host[0])}`;
	process.env.AUTH_SECRET = "kaneo-sql-4-secret-0123456789abcdef";
	process.env.KANEO_CLIENT_URL = ORIGIN;
	process.env.KANEO_API_URL = "http://localhost";
	for (const key of AI_ENV) delete process.env[key];
	// The provider below listens on this machine.
	process.env.KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS = "true";
	const legacy = await import(`${L}/index.ts`);
	(await use("plugins/registry", "__resetPluginRegistryForTests"))();
	await legacy.runStartupTasks();
	// This migration is not in the journal, so nothing has run it.
	await pg.unsafe(
		await Bun.file(
			new URL(
				"../../packages/kaneo-legacy/drizzle/0076_project_resource_links.sql",
				import.meta.url,
			),
		).text(),
	);
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (r) => legacy.default.fetch(r),
	});
	base = server.url.origin;
	const ai = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (r) => {
			asked.push({
				authorization: r.headers.get("authorization"),
				path: new URL(r.url).pathname,
				body: await r.json(),
			});
			return Response.json({
				choices: [{ message: { content: JSON.stringify(reply) } }],
			});
		},
	});
	provider = `${ai.url.origin}/v1`;
	resources.push(async () => {
		server.stop(true);
		ai.stop(true);
		for (const key of AI_ENV)
			if (envBefore[key] === undefined) delete process.env[key];
			else process.env[key] = envBefore[key];
		const { getDatabasePool } = await import(`${L}/database/index.ts`);
		await getDatabasePool().end();
		await (await use("database/effect-sql", "closeSql"))();
		(await use("scheduler/index", "shutdownScheduler"))();
	});
	const subscribe = await use("events/index", "subscribeToEvent");
	for (const event of [
		"project.created",
		"project.updated",
		"project.archived",
		"project.unarchived",
		"project-update.created",
		"project-update.updated",
		"project-update.deleted",
	])
		await subscribe(event, async (data: Record<string, unknown>) => {
			told.push({ event, data });
		});

	for (const who of ["root", "owner", "pm", "member", "viewer", "outsider"]) {
		await pg`INSERT INTO "user" (id, name, email, email_verified, role)
			VALUES (${who}, ${`The ${who}`}, ${`${who}@projects.test`}, true,
				${who === "root" ? "admin" : "user"})`;
		await pg`INSERT INTO session (id, token, user_id, expires_at, updated_at)
			VALUES (${who}, ${`token-${who}`}, ${who}, now() + interval '1 day', now())`;
	}
	// All are the owner's; the agent's works in `o2` only.
	for (const [key, permissions, metadata] of [
		["key", null, null],
		["narrow-key", { task: ["read"] }, null],
		["project-key", { project: ["read", "update"] }, null],
		["agent-key", null, { type: "agent", organizationId: "o2" }],
	] as const)
		await pg`INSERT INTO apikey (id, name, key, enabled, reference_id, permissions, metadata, created_at, updated_at)
			VALUES (${key}, ${key}, ${createHash("sha256").update(`raw-${key}`).digest("base64url")},
				true, 'owner', ${permissions && JSON.stringify(permissions)},
				${metadata && JSON.stringify(metadata)}, now(), now())`;
}, 120_000);

afterAll(async () => {
	while (resources.length) await resources.pop()?.();
});

const D = "2026-01-01T00:00:00.000Z";

/** `o1` with an open, a hidden and a view-only board and project, and `o2` with
 * its own; the owner of `o1` is also a member of `o2`. */
beforeEach(async () => {
	told.length = 0;
	asked.length = 0;
	await pg`DELETE FROM project`;
	await pg`DELETE FROM organization`;
	await pg`INSERT INTO organization (id, name, slug, created_at, tables_enabled, ai_enabled)
		VALUES ('o1', 'Acme', 'acme', '2026-01-01', true, true),
			('o2', 'Globex', 'globex', '2026-01-02', true, true)`;
	await pg`INSERT INTO organization_role (id, organization_id, role, permission, created_at)
		VALUES ('role-pm', 'o1', 'pm', ${JSON.stringify({
			project: ["create", "read", "update"],
			task: ["create", "read", "update"],
		})}, now())`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m1', 'o1', 'owner', 'owner', '2026-01-01'), ('m2', 'o1', 'member', 'member', '2026-01-01'),
			('m3', 'o1', 'viewer', 'viewer', '2026-01-01'), ('m4', 'o2', 'outsider', 'owner', '2026-01-01'),
			('m5', 'o1', 'pm', 'pm', '2026-01-01'), ('m6', 'o2', 'owner', 'member', '2026-01-01')`;
	await pg`INSERT INTO team (id, name, organization_id, parent_team_id, created_at)
		VALUES ('crew', 'Crew', 'o1', NULL, now()), ('sub', 'Sub', 'o1', 'crew', now()),
			('team-x', 'X', 'o2', NULL, now())`;
	await pg`INSERT INTO team_member (id, team_id, user_id) VALUES ('tm1', 'sub', 'pm')`;
	await pg`INSERT INTO board (id, name, slug, icon, organization_id, org_privilege, created_at)
		VALUES ('b1', 'One', 'ONE', 'Box', 'o1', NULL, '2026-01-01'),
			('hidden', 'Hidden', 'HID', NULL, 'o1', 'none', '2026-01-02'),
			('look', 'Look', 'LOOK', NULL, 'o1', 'view', '2026-01-03'),
			('b2', 'Two', 'TWO', NULL, 'o2', NULL, '2026-01-04')`;
	await pg`INSERT INTO "column" (id, board_id, name, slug, position)
		VALUES ('c1', 'b1', 'To Do', 'to-do', 0), ('ch', 'hidden', 'To Do', 'to-do', 0),
			('cl', 'look', 'To Do', 'to-do', 0)`;
	await pg`INSERT INTO task (id, board_id, title, number, status, priority, start_date, due_date,
			deleted_at, archived_at, created_at, updated_at)
		VALUES ('t1', 'b1', 'first', 1, 'done', 'high', '2026-02-01 00:00:00.123456', '2026-02-03', NULL, NULL, '2026-01-01', '2026-01-01'),
			('t2', 'b1', 'second', 2, 'to-do', NULL, NULL, NULL, NULL, NULL, '2026-01-02', '2026-01-01'),
			('t3', 'b1', 'canceled', 3, 'canceled', NULL, NULL, NULL, NULL, NULL, '2026-01-03', '2026-01-01'),
			('t4', 'b1', 'gone', 4, 'done', NULL, NULL, NULL, '2026-01-05', NULL, '2026-01-04', '2026-01-01'),
			('t5', 'b1', 'archived', 5, 'done', NULL, NULL, NULL, NULL, '2026-01-06', '2026-01-05', '2026-01-01'),
			('t6', 'b1', 'free', 6, 'to-do', NULL, NULL, NULL, NULL, NULL, '2026-01-06', '2026-01-01'),
			('th', 'hidden', 'secret', 1, 'to-do', NULL, NULL, NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('th2', 'hidden', 'secret too', 2, 'to-do', NULL, NULL, NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('tl', 'look', 'looked at', 1, 'to-do', NULL, NULL, NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('tx', 'b2', 'theirs', 1, 'to-do', NULL, NULL, NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('tx2', 'b2', 'theirs too', 2, 'to-do', NULL, NULL, NULL, NULL, NULL, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO project (id, organization_id, slug, name, icon, summary, success_criteria, status,
			priority, lead_user_id, lead_team_id, start_date, org_privilege, archived_at, archived_by,
			created_by, created_at, updated_at)
		VALUES ('p1', 'o1', 'Apollo', 'Apollo', 'Rocket', 'To the moon', 'land', 'started', 'high', 'owner', 'crew',
				'2026-01-01', NULL, NULL, NULL, 'owner', '2026-01-03', '2026-01-01'),
			('p-hidden', 'o1', 'manhattan', 'Manhattan', NULL, '', NULL, 'planned', NULL, 'owner', NULL,
				NULL, 'none', NULL, NULL, 'owner', '2026-01-02', '2026-01-01'),
			('p-look', 'o1', 'gemini', 'Gemini', NULL, '', NULL, 'planned', NULL, 'member', NULL,
				NULL, 'view', NULL, NULL, 'owner', '2026-01-01', '2026-01-01'),
			('p-old', 'o1', 'mercury', 'Mercury', NULL, '', NULL, 'completed', NULL, 'owner', NULL,
				NULL, NULL, '2026-01-04 05:06:07.891234', 'member', 'owner', '2026-01-04', '2026-01-01'),
			('p2', 'o2', 'venus', 'Venus', NULL, '', NULL, 'planned', NULL, 'outsider', NULL,
				NULL, NULL, NULL, NULL, 'outsider', '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO project_slug_alias (id, organization_id, project_id, slug)
		VALUES ('a1', 'o1', 'p1', 'Moon'), ('a2', 'o1', 'p-hidden', 'secret'), ('a3', 'o2', 'p2', 'theirs')`;
	await pg`INSERT INTO project_milestone (id, project_id, name, description, target_date, rank,
			completed_at, completed_by, created_at, updated_at)
		VALUES ('pm2', 'p1', 'Land', NULL, '2026-07-20', 1, NULL, NULL, '2026-01-01', '2026-01-01'),
			('pm1', 'p1', 'Orbit', 'round', NULL, 0, '2026-01-05 06:07:08.910111', 'member', '2026-01-02', '2026-01-01'),
			('pm0', 'p1', 'Launch', NULL, NULL, 0, NULL, NULL, '2026-01-03', '2026-01-01'),
			('pmh', 'p-hidden', 'Hidden', NULL, NULL, 0, NULL, NULL, '2026-01-01', '2026-01-01'),
			('pmx', 'p2', 'Theirs', NULL, NULL, 0, NULL, NULL, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO project_ticket (id, project_id, task_id, project_milestone_id, rank, added_by, added_at)
		VALUES ('k1', 'p1', 't1', 'pm2', 1, 'owner', '2026-01-02'), ('k2', 'p1', 't2', NULL, 1, 'member', '2026-01-01'),
			('k3', 'p1', 't3', 'pm2', 0, 'owner', '2026-01-01'), ('k4', 'p1', 't4', 'pm2', 2, 'owner', '2026-01-01'),
			('k5', 'p1', 't5', NULL, 2, 'owner', '2026-01-01'), ('kh', 'p1', 'th', 'pm2', 3, 'owner', '2026-01-01'),
			('kx', 'p2', 'tx', 'pmx', 0, 'outsider', '2026-01-01')`;
	await pg`INSERT INTO project_update (id, organization_id, project_id, author_id, content, health, edit_history, created_at, updated_at)
		VALUES ('u1', 'o1', 'p1', 'owner', 'started', 'on-track', '[]', '2026-01-01', '2026-01-01'),
			('u2', 'o1', 'p1', 'member', 'late', 'at-risk', '[{"content":"x","editedAt":"y","userId":"member"}]', '2026-01-02 03:04:05.678912', '2026-01-02'),
			('u0', 'o1', 'p1', 'member', 'also', 'off-track', '[]', '2026-01-01', '2026-01-01'),
			('uh', 'o1', 'p-hidden', 'member', 'secret', 'on-track', '[]', '2026-01-01', '2026-01-01'),
			('ux', 'o2', 'p2', 'owner', 'theirs', 'on-track', '[]', '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO repo (id, organization_id, provider, owner, name, url, description, config, org_privilege, created_at, updated_at)
		VALUES ('r1', 'o1', 'github', 'acme', 'rocket', 'https://git/1', 'fast', '{"token":"s3cret"}', NULL, '2026-01-01', '2026-01-01'),
			('r-hidden', 'o1', 'gitea', 'acme', 'bomb', 'https://git/2', NULL, NULL, 'none', '2026-01-01', '2026-01-01'),
			('rx', 'o2', 'github', 'globex', 'theirs', 'https://git/3', NULL, NULL, NULL, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO data_table (id, organization_id, name, icon, org_privilege, created_at, updated_at)
		VALUES ('dt2', 'o1', 'Beta', NULL, NULL, '2026-01-01', '2026-01-01'),
			('dt1', 'o1', 'Alpha', 'Grid', NULL, '2026-01-01', '2026-01-01'),
			('dt-hidden', 'o1', 'Aaa', NULL, 'none', '2026-01-01', '2026-01-01'),
			('dt-look', 'o1', 'Look', NULL, 'view', '2026-01-01', '2026-01-01'),
			('dtx', 'o2', 'Theirs', NULL, NULL, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO data_table_field (id, table_id, name, position, created_at, updated_at)
		VALUES ('f2', 'dt1', 'Second', 1, '2026-01-01', '2026-01-01'), ('f1', 'dt1', 'First', 0, '2026-01-01', '2026-01-01'),
			('f-other', 'dt2', 'Other', 8, '2026-01-01', '2026-01-01'), ('fx', 'dtx', 'X', 9, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO data_table_row (id, table_id, position, created_at, updated_at)
		VALUES ('row2', 'dt1', 1, '2026-01-01', '2026-01-01'), ('row1', 'dt1', 0, '2026-01-01', '2026-01-01'),
			('row-other', 'dt2', 8, '2026-01-01', '2026-01-01'), ('rowx', 'dtx', 9, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO data_table_cell (row_id, field_id, value, created_at, updated_at)
		VALUES ('row1', 'f1', 'a', '2026-01-01', '2026-01-01'), ('row1', 'f2', NULL, '2026-01-01', '2026-01-01'),
			('row-other', 'f-other', 'o', '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO project_board (id, organization_id, project_id, board_id, relationship, label, note, rank, created_by, created_at)
		VALUES ('lb1', 'o1', 'p1', 'b1', 'context', 'L', NULL, 1, 'owner', '2026-01-01'),
			('lb-hidden', 'o1', 'p1', 'hidden', 'context', NULL, NULL, 0, 'owner', '2026-01-01'),
			('lb-other', 'o1', 'p-look', 'b1', 'context', NULL, NULL, 0, 'owner', '2026-01-01'),
			('lbx', 'o2', 'p2', 'b2', 'context', NULL, NULL, 0, 'outsider', '2026-01-01')`;
	await pg`INSERT INTO project_repo (id, organization_id, project_id, repo_id, relationship, label, note, rank, created_by, created_at)
		VALUES ('lr1', 'o1', 'p1', 'r1', 'dependency', NULL, 'N', 0, 'member', '2026-01-02'),
			('lr-hidden', 'o1', 'p1', 'r-hidden', 'context', NULL, NULL, 0, 'owner', '2026-01-01'),
			('lr-other', 'o1', 'p-look', 'r1', 'context', NULL, NULL, 0, 'owner', '2026-01-01')`;
	await pg`INSERT INTO project_table_link (id, organization_id, project_id, table_id, relationship, label, note, rank, created_by, created_at)
		VALUES ('lt1', 'o1', 'p1', 'dt1', 'deliverable', NULL, NULL, 0, 'owner', '2026-01-01'),
			('lt-hidden', 'o1', 'p1', 'dt-hidden', 'context', NULL, NULL, 0, 'owner', '2026-01-01'),
			('lt-other', 'o1', 'p-look', 'dt1', 'context', NULL, NULL, 0, 'owner', '2026-01-01')`;
});

const P1 = {
	id: "p1",
	organizationId: "o1",
	slug: "Apollo",
	name: "Apollo",
	icon: "Rocket",
	color: null,
	summary: "To the moon",
	description: null,
	successCriteria: "land",
	status: "started",
	priority: "high",
	leadUserId: "owner",
	leadUserName: "The owner",
	leadTeamId: "crew",
	leadTeamName: "Crew",
	startDate: "2026-01-01",
	targetDate: null,
	orgPrivilege: null,
	archivedAt: null,
	archivedBy: null,
	archivedByName: null,
	createdAt: "2026-01-03T00:00:00.000Z",
	updatedAt: D,
	createdBy: "owner",
};
/** What the hidden board adds is for the owner only. */
const FOR_OWNER = { completed: 1, eligible: 3, percent: (1 / 3) * 100 };
const FOR_MEMBER = { completed: 1, eligible: 2, percent: 50 };
const NONE = { completed: 0, eligible: 0, percent: null };
const settings = {
	name: "New",
	summary: "sum",
	status: "completed",
	priority: "low",
	icon: "I",
	color: "#1",
	description: "desc",
	successCriteria: "done",
	leadUserId: "member",
	leadTeamId: "sub",
	startDate: "2026-02-01",
	targetDate: "2026-03-01",
	orgPrivilege: "edit",
};
const post = { content: "c", health: "on-track" };
const table = "/data-table/organization/o1";

test("P1 who may not is refused on every route, and nothing is stored", async () => {
	// `role`: a viewer's role is not enough. `scope`: a key for reading tasks is
	// not. The routes under `project` answer 404 to who is outside.
	const routes: Array<
		[string, string, object | undefined, { role?: true; scope?: true }]
	> = [
		["GET", "/project?organizationId=o1", undefined, { scope: true }],
		[
			"POST",
			"/project",
			{ organizationId: "o1", name: "New", summary: "", leadUserId: "owner" },
			{ role: true, scope: true },
		],
		[
			"GET",
			"/project/resolve?organizationId=o1&slug=apollo",
			undefined,
			{ scope: true },
		],
		["GET", "/project/p1", undefined, { scope: true }],
		["PUT", "/project/p1", settings, { role: true, scope: true }],
		["PUT", "/project/p1/slug", { slug: "new" }, { role: true, scope: true }],
		["PUT", "/project/p1/archive", undefined, { role: true, scope: true }],
		["PUT", "/project/p-old/unarchive", undefined, { role: true, scope: true }],
		["GET", "/project/p1/tickets", undefined, { scope: true }],
		[
			"POST",
			"/project/p1/tickets",
			{ taskId: "t6" },
			{ role: true, scope: true },
		],
		[
			"DELETE",
			"/project/p1/tickets/t1",
			undefined,
			{ role: true, scope: true },
		],
		[
			"PUT",
			"/project/p1/tickets/t1",
			{ projectMilestoneId: null },
			{ role: true, scope: true },
		],
		["GET", "/project/p1/resources", undefined, { scope: true }],
		[
			"POST",
			"/project/p1/resources",
			{ resourceType: "board", resourceId: "look", relationship: "context" },
			{ role: true, scope: true },
		],
		[
			"PUT",
			"/project/p1/resources/lb1",
			{ relationship: "dependency" },
			{ role: true, scope: true },
		],
		[
			"DELETE",
			"/project/p1/resources/lb1",
			undefined,
			{ role: true, scope: true },
		],
		["GET", "/project/p1/milestones", undefined, { scope: true }],
		[
			"POST",
			"/project/p1/milestones",
			{ name: "n" },
			{ role: true, scope: true },
		],
		[
			"PUT",
			"/project/p1/milestones/pm2",
			{ name: "n", rank: 0 },
			{ role: true, scope: true },
		],
		[
			"DELETE",
			"/project/p1/milestones/pm2",
			undefined,
			{ role: true, scope: true },
		],
		[
			"PUT",
			"/project/p1/milestones/pm2/complete",
			undefined,
			{ role: true, scope: true },
		],
		[
			"PUT",
			"/project/p1/milestones/pm1/reopen",
			undefined,
			{ role: true, scope: true },
		],
		["GET", "/project/p1/updates", undefined, { scope: true }],
		["POST", "/project/p1/updates", post, { role: true, scope: true }],
		["PUT", "/project/p1/updates/u1", post, { role: true, scope: true }],
		[
			"DELETE",
			"/project/p1/updates/u1",
			undefined,
			{ role: true, scope: true },
		],
		["GET", table, undefined, {}],
		["POST", table, { name: "n" }, { role: true, scope: true }],
		["GET", `${table}/dt1`, undefined, {}],
		["PUT", `${table}/dt1`, { name: "n" }, { role: true, scope: true }],
		["DELETE", `${table}/dt1`, undefined, { role: true, scope: true }],
		["POST", `${table}/dt1/fields`, { name: "n" }, { role: true, scope: true }],
		[
			"PUT",
			`${table}/dt1/fields/f1`,
			{ name: "n" },
			{ role: true, scope: true },
		],
		[
			"DELETE",
			`${table}/dt1/fields/f1`,
			undefined,
			{ role: true, scope: true },
		],
		["POST", `${table}/dt1/rows`, {}, { role: true, scope: true }],
		[
			"DELETE",
			`${table}/dt1/rows/row1`,
			undefined,
			{ role: true, scope: true },
		],
		[
			"PUT",
			`${table}/dt1/rows/row1/cells/f1`,
			{ value: "v" },
			{ role: true, scope: true },
		],
		["GET", "/ai/organization/o1/settings", undefined, {}],
		["PATCH", "/ai/organization/o1/settings", { enabled: false }, {}],
		[
			"PATCH",
			"/ai/organization/o1/members/m2/limits",
			{ tokenLimit: 1, characterLimit: 1 },
			{},
		],
		["POST", "/ai/organization/o1/chat", { message: "hi" }, {}],
		["GET", "/search?q=first&organizationId=o1&limit=5", undefined, {}],
	];
	const before = await stored();
	for (const [method, path, body, gate] of routes) {
		const ask = async (who: Caller) => {
			const { status, text } = await call(who, method, path, body);
			return [`${who} ${method} ${path}`, status, text];
		};
		const is = (who: Caller, status: number, text: string) => [
			`${who} ${method} ${path}`,
			status,
			text,
		];
		const hides = path.startsWith("/project/p");
		expect(await ask(null)).toEqual(is(null, 401, "Unauthorized"));
		expect(await ask("outsider")).toEqual(
			hides
				? is("outsider", 404, "Project not found")
				: is("outsider", 403, "You don't have access to this organization"),
		);
		if (!path.includes("/milestones"))
			expect(await ask("agent-key")).toEqual(
				hides
					? is("agent-key", 404, "Project not found")
					: is(
							"agent-key",
							403,
							"Agent is not authorized for this organization",
						),
			);
		if (gate.role)
			expect(await ask("viewer")).toEqual(
				is("viewer", 403, "Insufficient permissions"),
			);
		if (gate.scope)
			expect(await ask("narrow-key")).toEqual(
				is("narrow-key", 403, "Insufficient API key scope"),
			);
	}
	// What is hidden is as if it did not exist, and what is only shown is not
	// changed.
	for (const [who, method, path, body] of [
		["pm", "GET", "/project/p-hidden", undefined],
		["pm", "PUT", "/project/p-hidden", settings],
		["pm", "PUT", "/project/p-look", settings],
		["pm", "PUT", "/project/p-look/archive", undefined],
		["pm", "GET", "/project/p-hidden/tickets", undefined],
		["pm", "POST", "/project/p-look/tickets", { taskId: "t6" }],
		["pm", "GET", "/project/p-hidden/resources", undefined],
		[
			"pm",
			"POST",
			"/project/p-look/resources",
			{ resourceType: "board", resourceId: "look", relationship: "context" },
		],
		["pm", "GET", "/project/p-hidden/milestones", undefined],
		["pm", "POST", "/project/p-look/milestones", { name: "n" }],
		["pm", "GET", "/project/p-hidden/updates", undefined],
		["pm", "POST", "/project/p-look/updates", post],
		["root", "GET", "/project/p1/milestones", undefined],
		["pm", "GET", "/project/none", undefined],
		["pm", "GET", "/project/none/milestones", undefined],
	] as Array<[Who, string, string, object | undefined]>)
		expect(
			[path, await call(who, method, path, body)],
			`${who} ${method}`,
		).toMatchObject([path, { status: 404, text: "Project not found" }]);
	for (const [method, path, body] of [
		["GET", `${table}/dt-hidden`, undefined],
		["PUT", `${table}/dt-look`, { name: "n" }],
		["DELETE", `${table}/dt-look`, undefined],
		["POST", `${table}/dt-look/fields`, { name: "n" }],
		["POST", `${table}/dt-look/rows`, {}],
		// Another organization's table, under this one's name.
		["GET", `${table}/dtx`, undefined],
		["PUT", `${table}/dtx`, { name: "n" }],
		["DELETE", `${table}/dtx`, undefined],
		["POST", `${table}/dtx/fields`, { name: "n" }],
		["PUT", `${table}/dtx/fields/fx`, { name: "n" }],
		["DELETE", `${table}/dtx/fields/fx`, undefined],
		["POST", `${table}/dtx/rows`, {}],
		["DELETE", `${table}/dtx/rows/rowx`, undefined],
		["PUT", `${table}/dtx/rows/rowx/cells/fx`, { value: "v" }],
	] as Array<[string, string, object | undefined]>)
		expect(
			[path, await call("member", method, path, body)],
			method,
		).toMatchObject([path, { status: 404, text: "Data table not found" }]);
	expect(await stored()).toEqual(before);
	expect(told).toEqual([]);
	expect(asked).toEqual([]);
}, 60_000);

test("P2 projects: one, all, and by an old or a present name", async () => {
	const answer = (progress: object, viewerPrivilege?: string) => ({
		...P1,
		...(viewerPrivilege && { viewerPrivilege }),
		progress,
		health: null,
	});
	expect((await call("owner", "GET", "/project/p1")).text).toBe(
		JSON.stringify(answer(FOR_OWNER, "manage")),
	);
	expect((await call("member", "GET", "/project/p1")).text).toBe(
		JSON.stringify(answer(FOR_MEMBER, "manage")),
	);
	expect((await call("project-key", "GET", "/project/p1")).status).toBe(200);
	expect((await call("member", "GET", "/project/p-look")).body).toMatchObject({
		viewerPrivilege: "view",
		progress: NONE,
		leadUserName: "The member",
		leadTeamId: null,
		leadTeamName: null,
	});
	expect((await call("member", "GET", "/project/p-old")).body).toMatchObject({
		archivedAt: "2026-01-04T05:06:07.891Z",
		archivedBy: "member",
		archivedByName: "The member",
	});

	const list = async (who: Who, query = "") =>
		(await call(who, "GET", `/project?organizationId=o1${query}`))
			.body as Array<typeof P1>;
	expect((await list("owner")).map((p) => p.id)).toEqual([
		"p-look",
		"p-hidden",
		"p1",
	]);
	const seen = await list("member");
	expect(JSON.stringify(seen[1])).toBe(JSON.stringify(answer(FOR_MEMBER)));
	expect(seen.map((p) => p.id)).toEqual(["p-look", "p1"]);
	expect(
		(await list("member", "&includeArchived=true")).map((p) => p.id),
	).toEqual(["p-look", "p1", "p-old"]);
	expect((await list("member", "&includeArchived=1")).map((p) => p.id)).toEqual(
		["p-look", "p1"],
	);
	await pg`DELETE FROM project WHERE organization_id = 'o1'`;
	expect(await list("member")).toEqual([]);
}, 30_000);

test("P3 a project's name leads to it in its own organization only", async () => {
	const resolve = (who: Who, slug: string, organization = "o1") =>
		call(
			who,
			"GET",
			`/project/resolve?organizationId=${organization}&slug=${slug}`,
		);
	expect((await resolve("member", "APOLLO")).text).toBe(
		JSON.stringify({
			...P1,
			progress: FOR_MEMBER,
			health: null,
			usedSlugAlias: false,
		}),
	);
	expect((await resolve("member", "moon")).text).toBe(
		JSON.stringify({
			...P1,
			viewerPrivilege: "manage",
			progress: FOR_MEMBER,
			health: null,
			usedSlugAlias: true,
		}),
	);
	for (const slug of ["manhattan", "secret", "venus", "theirs", "none"])
		expect(await resolve("member", slug), slug).toMatchObject({
			status: 404,
			text: "Project not found",
		});
	expect((await resolve("owner", "secret")).body.id).toBe("p-hidden");
	expect((await resolve("outsider", "venus", "o2")).body.id).toBe("p2");
	expect((await resolve("outsider", "theirs", "o2")).body.id).toBe("p2");
	// Both organizations have this old name.
	await pg`INSERT INTO project_slug_alias (id, organization_id, project_id, slug)
		VALUES ('a4', 'o2', 'p2', 'moon')`;
	expect((await resolve("outsider", "moon", "o2")).body.id).toBe("p2");
	expect((await resolve("member", "moon")).body.id).toBe("p1");
}, 30_000);

test("P4 creating a project", async () => {
	const create = (body: object, who: Who = "member") =>
		call(who, "POST", "/project", {
			organizationId: "o1",
			name: "  Skylab: 2nd  ",
			summary: "up",
			leadUserId: "member",
			...body,
		});
	const before = await stored();
	const least = await create({});
	expect(least.text).toBe(
		JSON.stringify({
			...P1,
			id: least.body.id,
			slug: "skylab-2nd",
			name: "  Skylab: 2nd  ",
			icon: null,
			summary: "up",
			successCriteria: null,
			status: "planned",
			priority: null,
			leadUserId: "member",
			leadUserName: "The member",
			leadTeamId: null,
			leadTeamName: null,
			startDate: null,
			createdAt: least.body.createdAt,
			updatedAt: least.body.updatedAt,
			createdBy: "member",
			viewerPrivilege: "manage",
			progress: NONE,
			health: null,
		}),
	);
	expect(told).toEqual([
		{
			event: "project.created",
			data: {
				organizationId: "o1",
				projectId: least.body.id,
				initiatorId: "member",
			},
		},
	]);
	const { orgPrivilege: _, ...all } = settings;
	const full = await create({ ...all, slug: "Full-Name" });
	expect(full.body).toMatchObject({ ...all, slug: "full-name" });
	expect(await row("project", full.body.id)).toMatchObject({
		organization_id: "o1",
		success_criteria: "done",
		lead_team_id: "sub",
		start_date: "2026-02-01",
		target_date: "2026-03-01",
		org_privilege: null,
		archived_at: null,
		created_by: "member",
	});
	expect(await stored(TABLES, [least.body.id, full.body.id])).toEqual(before);

	const after = await stored();
	for (const [body, code, text] of [
		[{ leadUserId: "outsider" }, 400, "Project lead must be an active member"],
		[{ leadTeamId: "team-x" }, 400, "Project lead team must belong to"],
		[{ leadTeamId: "none" }, 400, "Project lead team must belong to"],
		[{ status: "nope" }, 400, 'Invalid status "nope"'],
		[{ priority: "nope" }, 400, 'Invalid priority "nope"'],
		[{ name: "!!" }, 400, "Invalid project slug"],
		[{ slug: "a" }, 400, "Invalid project slug"],
		// Taken here: a present name and an old one, however they are spelled.
		[{ slug: "apollo" }, 409, "Project slug is already reserved"],
		[{ slug: "MOON" }, 409, "Project slug is already reserved"],
	] as Array<[object, number, string]>) {
		const res = await create(body);
		expect([body, res.status]).toEqual([body, code]);
		expect(res.text).toStartWith(text);
	}
	expect(await stored()).toEqual(after);
	// Another organization's are free, and its members do not lead here.
	expect((await create({ slug: "venus" })).status).toBe(200);
	expect((await create({ slug: "theirs" })).status).toBe(200);
	expect((await create({ leadTeamId: "", slug: "no-team" })).status).toBe(500);
}, 30_000);

test("P5 changing, archiving and renaming a project", async () => {
	const others = await stored(TABLES, ["p1"]);
	const changed = await call("pm", "PUT", "/project/p1", settings);
	expect(JSON.stringify(changed.body)).toBe(
		JSON.stringify({
			...P1,
			...settings,
			leadUserName: "The member",
			leadTeamName: "Sub",
			// In the order of the answer, not of `settings`.
			updatedAt: changed.body.updatedAt,
			viewerPrivilege: "edit",
			progress: FOR_MEMBER,
			health: null,
		}),
	);
	expect(await age("project", "updated_at", "p1")).toBeLessThan(60);
	const cleared = Object.fromEntries(
		[
			"priority",
			"icon",
			"color",
			"description",
			"successCriteria",
			"leadTeamId",
			"startDate",
			"targetDate",
			"orgPrivilege",
		].map((key) => [key, null]),
	);
	// It was open for everybody to manage; now `pm` may only edit it.
	const { orgPrivilege: _, ...rest } = cleared;
	expect(
		(await call("pm", "PUT", "/project/p1", { ...settings, ...rest })).body,
	).toMatchObject({ ...rest, name: "New" });
	for (const body of [
		{ status: "nope" },
		{ priority: "nope" },
		{ leadUserId: "outsider" },
		{ leadTeamId: "team-x" },
	])
		expect(
			(await call("pm", "PUT", "/project/p1", { ...settings, ...body })).status,
		).toBe(400);
	expect(told).toEqual([
		{
			event: "project.updated",
			data: { organizationId: "o1", projectId: "p1", initiatorId: "pm" },
		},
		{
			event: "project.updated",
			data: { organizationId: "o1", projectId: "p1", initiatorId: "pm" },
		},
	]);

	told.length = 0;
	await pg`UPDATE project SET updated_at = '2026-01-01' WHERE id = 'p1'`;
	const archived = await call("pm", "PUT", "/project/p1/archive");
	expect(archived.body).toMatchObject({
		status: "completed",
		archivedBy: "pm",
		archivedByName: "The pm",
	});
	for (const column of ["archived_at", "updated_at"])
		expect(await age("project", column, "p1")).toBeLessThan(60);
	await pg`UPDATE project SET updated_at = '2026-01-01' WHERE id = 'p1'`;
	const open = await call("pm", "PUT", "/project/p1/unarchive");
	expect([open.status, open.text]).toEqual([200, ""]);
	expect(await row("project", "p1")).toMatchObject({
		archived_at: null,
		archived_by: null,
		status: "completed",
	});
	expect(await age("project", "updated_at", "p1")).toBeLessThan(60);
	expect(told.map((t) => t.event)).toEqual([
		"project.archived",
		"project.unarchived",
	]);
	expect(
		(await call("pm", "PUT", "/project/p1/slug", { slug: "Next" })).body,
	).toMatchObject({ id: "p1", slug: "next", viewerPrivilege: "edit" });
	await pg`DELETE FROM project_slug_alias WHERE project_id = 'p1'`;
	(others.project_slug_alias as Array<{ id: string }>).splice(0, 1);
	expect(await stored(TABLES, ["p1"])).toEqual(others);

	// Under another organization's name there is no such project.
	const before = await stored();
	const C = "project/controllers";
	for (const run of [
		async () => (await use(`${C}/archive-project`))("p1", "o2", "owner"),
		async () => (await use(`${C}/unarchive-project`))("p-old", "o2", "owner"),
		async () => (await use(`${C}/get-project`))("o2", "p1", "owner"),
		async () =>
			(await use(`${C}/update-project`))("p1", {
				...settings,
				leadUserId: "owner",
				leadTeamId: null,
				organizationId: "o2",
				updatedBy: "owner",
			}),
	])
		expect(await status(run())).toBe(404);
	expect(await stored()).toEqual(before);
}, 30_000);

test("P27 only who manages a project decides who sees it", async () => {
	const put = (who: Who, orgPrivilege: string | null, name: string) =>
		call(who, "PUT", "/project/p1", { ...settings, orgPrivilege, name });
	await pg`UPDATE project SET org_privilege = 'edit' WHERE id = 'p1'`;
	for (const privilege of ["none", "view", "manage", null]) {
		const before = await stored();
		expect(await put("pm", privilege, "Taken")).toMatchObject({
			status: 403,
			text: "Only people who manage this project can change who sees it",
		});
		expect(await stored()).toEqual(before);
	}
	expect(told).toEqual([]);
	expect((await put("pm", "edit", "Same")).body.name).toBe("Same");
	// It follows the organization's default until somebody says otherwise.
	await pg`UPDATE project SET org_privilege = NULL WHERE id = 'p1'`;
	await pg`UPDATE organization SET default_resource_privilege = 'edit' WHERE id = 'o1'`;
	expect((await put("pm", "edit", "Taken")).status).toBe(403);
	expect((await put("pm", null, "Same")).status).toBe(200);

	// A person who manages it: by a grant, or as the owner.
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, privilege)
		VALUES ('g-pm', 'o1', 'project', 'p1', 'pm', 'manage')`;
	expect((await put("pm", "view", "Mine")).body.orgPrivilege).toBe("view");
	expect((await put("owner", "none", "Mine")).body.orgPrivilege).toBe("none");

	// Changed on the page for grants: whoever has the project open is told.
	told.length = 0;
	const at = "/resource-grant/o1/project/p1/org-privilege";
	expect(
		(await call("owner", "PUT", at, { orgPrivilege: "edit" })).status,
	).toBe(200);
	expect(told).toEqual([
		{
			event: "project.updated",
			data: { organizationId: "o1", projectId: "p1", initiatorId: "owner" },
		},
	]);

	// Deleted while it is saved: gone, not refused.
	expect(
		await during(
			(tx) => tx`DELETE FROM project WHERE id = 'p1'`,
			() => put("pm", "none", "Late"),
		),
	).toMatchObject({ status: 404, text: "Project not found" });
}, 30_000);

test("P28 a role that may only read changes nothing, whatever it is open for", async () => {
	const role = async (name: string, permission: object | null) => {
		await pg`DELETE FROM organization_role WHERE organization_id = 'o1' AND role = ${name}`;
		if (permission)
			await pg`INSERT INTO organization_role (id, organization_id, role, permission, created_at)
				VALUES (${`role-${name}`}, 'o1', ${name}, ${JSON.stringify(permission)}, now())`;
		await pg`UPDATE organization_member SET role = ${name}
			WHERE organization_id = 'o1' AND user_id = 'viewer'`;
	};
	const tries = async () => [
		(await call("viewer", "POST", `${table}/dt1/rows`, {})).status,
		(await call("viewer", "POST", "/project/p1/updates", post)).status,
	];
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, privilege)
		VALUES ('g-v1', 'o1', 'table', 'dt1', 'viewer', 'manage'),
			('g-v2', 'o1', 'project', 'p1', 'viewer', 'manage')`;
	expect(await tries()).toEqual([403, 403]);
	expect((await call("viewer", "GET", `${table}/dt1`)).status).toBe(200);
	for (const permission of [
		null,
		{ task: ["read"], project: ["read"] },
		{ ac: ["read"] },
	]) {
		await role("guest", permission);
		expect(await tries(), JSON.stringify(permission)).toEqual([403, 403]);
	}
	await role("helper", { task: ["read"], label: ["read", "update"] });
	expect(await tries()).toEqual([200, 200]);
	// What an admin made of the built-in role counts, not its name.
	await role("viewer", { task: ["read", "update"] });
	expect(await tries()).toEqual([200, 200]);
	await role("viewer", { task: ["read"] });
	expect(await tries()).toEqual([403, 403]);
}, 30_000);

const TICKET = {
	id: "t1",
	boardId: "b1",
	boardSlug: "ONE",
	boardName: "One",
	number: 1,
	key: "ONE-1",
	title: "first",
	status: "done",
	priority: "high",
	archivedAt: null,
	startDate: "2026-02-01T00:00:00.123Z",
	dueDate: "2026-02-03T00:00:00.000Z",
	projectMilestoneId: "pm2",
	rank: 1,
	addedAt: "2026-01-02T00:00:00.000Z",
	addedBy: "owner",
};
const placed = async () =>
	(
		await pg`SELECT project_id, task_id, project_milestone_id, rank, added_by
			FROM project_ticket ORDER BY id`
	).map((k) => Object.values(k).join(" "));

test("P6 a project's tickets, without those of boards the reader may not see", async () => {
	const list = async (who: Who) =>
		(await call(who, "GET", "/project/p1/tickets")).body as {
			tickets: Array<typeof TICKET>;
			progress: object;
		};
	const seen = await list("member");
	expect(seen.tickets.map((t) => t.id)).toEqual(["t3", "t2", "t1", "t4", "t5"]);
	expect(JSON.stringify(seen.tickets[2])).toBe(JSON.stringify(TICKET));
	expect(Object.keys(seen)).toEqual(["tickets", "progress"]);
	expect(seen.progress).toEqual(FOR_MEMBER);
	const all = await list("owner");
	expect(all.tickets.map((t) => t.id)).toEqual([
		"t3",
		"t2",
		"t1",
		"t4",
		"t5",
		"th",
	]);
	expect(all.progress).toEqual(FOR_OWNER);
	expect((await call("owner", "GET", "/project/p-hidden/tickets")).text).toBe(
		JSON.stringify({ tickets: [], progress: NONE }),
	);

	// Who holds the task, for the other parts that tell of its changes.
	const file = "project/publish-project-ticket-updates";
	const memberships = await use(file, "getProjectTicketMemberships");
	expect(await memberships("t1")).toEqual([
		{ projectId: "p1", organizationId: "o1" },
	]);
	expect(await memberships("t6")).toEqual([]);
	await (await use(file, "publishProjectTicketUpdates"))("tx");
	expect(told).toEqual([
		{
			event: "project.updated",
			data: { organizationId: "o2", projectId: "p2", initiatorId: undefined },
		},
	]);
}, 30_000);

test("P7 putting a ticket in a project and taking it out", async () => {
	const add = (who: Caller, taskId: string, body: object = {}) =>
		call(who, "POST", "/project/p1/tickets", { taskId, ...body });
	const remove = (who: Caller, taskId: string) =>
		call(who, "DELETE", `/project/p1/tickets/${taskId}`);
	const refused = async (
		run: Promise<{ status: number; text: string }>,
		code: number,
		text: string,
	) => expect(await run).toMatchObject({ status: code, text });

	const before = await stored();
	await refused(add("pm", "t1"), 409, "Ticket is already scoped to a Project");
	// In the other organization's project, which this one does not show.
	await refused(add("owner", "tx"), 404, "Task not found");
	await refused(add("owner", "tx2"), 404, "Task not found");
	await refused(add("pm", "tx2"), 404, "Task not found");
	await refused(add("pm", "none"), 404, "Task not found");
	await refused(add("pm", "th2"), 404, "Task not found");
	await refused(add("pm", "tl"), 404, "Task not found");
	for (const id of ["pmx", "pmh", "none"])
		await refused(
			add("pm", "t6", { projectMilestoneId: id }),
			404,
			"Project not found",
		);
	expect((await add("pm", "t6", { rank: 1.5 })).status).toBe(500);
	expect((await add("project-key", "t6")).text).toBe(
		"Insufficient API key scope",
	);
	expect(
		await status(
			(await use("project/controllers/add-project-ticket"))({
				projectId: "none",
				taskId: "t6",
				userId: "owner",
			}),
		),
	).toBe(404);
	expect(await stored()).toEqual(before);
	expect(told).toEqual([]);

	const made = await add("pm", "t6", { rank: 4, projectMilestoneId: "pm2" });
	expect(made.text).toBe(
		JSON.stringify({
			...TICKET,
			id: "t6",
			number: 6,
			key: "ONE-6",
			title: "free",
			status: "to-do",
			priority: null,
			startDate: null,
			dueDate: null,
			rank: 4,
			addedAt: made.body.addedAt,
			addedBy: "pm",
		}),
	);
	expect(told).toEqual([
		{
			event: "project.updated",
			data: { organizationId: "o1", projectId: "p1", initiatorId: "pm" },
		},
	]);
	const [added] = await pg`SELECT id FROM project_ticket WHERE task_id = 't6'`;
	expect(await stored(TABLES, [added.id])).toEqual(before);

	// What the board allows decides: a grant to the person, to a team above
	// theirs, the board's own setting and the organization's.
	const allowed = async (who: Who, taskId: string) => {
		const [put, out] = [await add(who, taskId), await remove(who, taskId)];
		expect([put.body?.id ?? put.text, out.text]).toEqual(
			put.status === 200
				? [taskId, '{"ok":true}']
				: ["Task not found", "Task not found"],
		);
		return put.status === 200;
	};
	const grant = (id: string, board: string, to: object) =>
		pg`INSERT INTO resource_grant ${pg({
			id,
			organization_id: "o1",
			resource_type: "board",
			resource_id: board,
			privilege: "edit",
			...to,
		})}`;
	expect(await allowed("root", "th2")).toBe(true);
	expect(await allowed("owner", "th2")).toBe(true);
	expect(await allowed("pm", "th2")).toBe(false);
	await grant("g0", "hidden", { user_id: "member" });
	await grant("g1", "look", { user_id: "pm", privilege: "view" });
	expect(await allowed("pm", "th2")).toBe(false);
	expect(await allowed("pm", "tl")).toBe(false);
	await grant("g2", "hidden", { user_id: "pm" });
	expect(await allowed("pm", "th2")).toBe(true);
	expect(await allowed("pm", "tl")).toBe(false);
	await grant("g3", "look", { team_id: "crew" });
	expect(await allowed("pm", "tl")).toBe(true);
	await remove("pm", "t6");
	await pg`UPDATE organization SET default_resource_privilege = 'view' WHERE id = 'o1'`;
	expect(await allowed("owner", "t6")).toBe(true);
	await pg`UPDATE project SET org_privilege = 'edit' WHERE id = 'p1'`;
	expect(await allowed("pm", "t6")).toBe(false);
	await pg`UPDATE board SET org_privilege = 'edit' WHERE id = 'b1'`;
	expect(await allowed("pm", "t6")).toBe(true);

	told.length = 0;
	const rows = await stored(TABLES, ["k1"]);
	await refused(remove("pm", "t6"), 404, "Membership not found");
	await refused(remove("owner", "tx"), 404, "Task not found");
	await refused(remove("pm", "none"), 404, "Task not found");
	expect(told).toEqual([]);
	expect((await remove("pm", "t1")).text).toBe('{"ok":true}');
	expect(told).toHaveLength(1);
	expect(await row("project_ticket", "k1")).toBeUndefined();
	expect(await stored()).toEqual(rows);
	// In another project of the same organization: not this one's to take out.
	await pg`UPDATE project_ticket SET project_id = 'p-hidden' WHERE id = 'k2'`;
	await refused(remove("pm", "t2"), 404, "Membership not found");
	expect(await row("project_ticket", "k2")).toBeDefined();
}, 60_000);

test("P8 a ticket's milestone is one of its own project", async () => {
	const assign = (
		who: Caller,
		taskId: string,
		projectMilestoneId: string | null,
	) =>
		call(who, "PUT", `/project/p1/tickets/${taskId}`, { projectMilestoneId });
	const rows = await stored(TABLES, ["k1"]);
	expect((await assign("pm", "t1", "pm0")).text).toBe(
		JSON.stringify({ ...TICKET, projectMilestoneId: "pm0" }),
	);
	expect((await assign("pm", "t1", null)).body.projectMilestoneId).toBeNull();
	expect((await assign("pm", "t1", "pm2")).body.projectMilestoneId).toBe("pm2");
	expect(told).toHaveLength(3);
	expect(await stored(TABLES, ["k1"])).toEqual(rows);

	const before = await placed();
	for (const [who, task, milestone, text] of [
		["pm", "t1", "pmh", "Project not found"],
		["owner", "t1", "pmx", "Project not found"],
		["pm", "t6", "pm0", "Membership not found"],
		["pm", "t6", null, "Membership not found"],
		["pm", "th", "pm0", "Task not found"],
		["pm", "none", "pm0", "Task not found"],
		["owner", "tx", null, "Task not found"],
	] as Array<[Who, string, string | null, string]>)
		expect(
			[who, task, milestone, await assign(who, task, milestone)],
			text,
		).toMatchObject([who, task, milestone, { status: 404, text }]);
	const direct = await use(
		"project/controllers/assign-project-ticket-milestone",
	);
	expect(await status(direct("o1", "none", "t1", null, "owner"))).toBe(404);
	// The ticket is in p1, not in p-hidden.
	expect(await status(direct("o1", "p-hidden", "t1", "pmh", "owner"))).toBe(
		404,
	);
	expect(await placed()).toEqual(before);
	expect(told).toHaveLength(3);

	// While its milestone is looked up, nobody else can take the ticket out.
	const held = await during(
		(tx) => tx`LOCK TABLE project_milestone IN ACCESS EXCLUSIVE MODE`,
		() => assign("pm", "t1", "pm0"),
		async () =>
			expect(
				await pg`SELECT id FROM project_ticket WHERE id = 'k1' FOR UPDATE SKIP LOCKED`,
			).toHaveLength(0),
	);
	expect(held.status).toBe(200);
	expect(told).toHaveLength(4);

	// It is taken out at the same moment: 404, and nobody is told.
	const late = await during(
		(tx) => tx`DELETE FROM project_ticket WHERE id = 'k1'`,
		() => assign("pm", "t1", "pm0"),
	);
	expect(late).toMatchObject({ status: 404, text: "Membership not found" });
	expect(told).toHaveLength(4);
}, 30_000);

const LAND = {
	id: "pm2",
	projectId: "p1",
	name: "Land",
	description: null,
	targetDate: "2026-07-20",
	rank: 1,
	completedAt: null,
	completedBy: null,
	createdAt: D,
	updatedAt: D,
	progress: { completed: 1, eligible: 1, percent: 100 },
};

test("P9 a project's milestones", async () => {
	const at = "/project/p1/milestones";
	expect((await call("viewer", "GET", at)).text).toBe(
		JSON.stringify([
			{
				...LAND,
				id: "pm1",
				name: "Orbit",
				description: "round",
				targetDate: null,
				rank: 0,
				completedAt: "2026-01-05T06:07:08.910Z",
				completedBy: { id: "member", name: "The member" },
				createdAt: "2026-01-02T00:00:00.000Z",
				progress: NONE,
			},
			{
				...LAND,
				id: "pm0",
				name: "Launch",
				targetDate: null,
				rank: 0,
				createdAt: "2026-01-03T00:00:00.000Z",
				progress: NONE,
			},
			LAND,
		]),
	);
	expect((await call("owner", "GET", at)).body[2].progress).toEqual({
		completed: 1,
		eligible: 2,
		percent: 50,
	});

	// The same rank and moment: by id.
	const places =
		await pg`SELECT id, rank, created_at::text AS at FROM project_milestone`;
	await pg`UPDATE project_milestone SET rank = 0, created_at = '2026-01-01'`;
	expect(
		(await call("viewer", "GET", at)).body.map((m: { id: string }) => m.id),
	).toEqual(["pm0", "pm1", "pm2"]);
	for (const m of places)
		await pg`UPDATE project_milestone SET rank = ${m.rank}, created_at = ${m.at}::text::timestamp
			WHERE id = ${m.id}`;

	const rows = await stored();
	const made = await call("pm", "POST", at, { name: " New " });
	expect(made.text).toBe(
		JSON.stringify({
			...LAND,
			id: made.body.id,
			name: "New",
			targetDate: null,
			rank: 0,
			createdAt: made.body.createdAt,
			updatedAt: made.body.updatedAt,
			progress: NONE,
		}),
	);
	const full = {
		name: "Full",
		description: "d",
		targetDate: "2026-08-01",
		rank: -3,
	};
	const second = await call("pm", "POST", at, full);
	expect(second.body).toMatchObject(full);
	expect(told).toHaveLength(2);
	expect(await stored(TABLES, [made.body.id, second.body.id])).toEqual(rows);
	for (const [body, code] of [
		[{ name: " " }, 400],
		[{ name: "n", targetDate: "soon" }, 400],
		[{ name: "n", rank: 1.5 }, 400],
		[{ name: "n", rank: 3_000_000_000 }, 500],
	] as Array<[object, number]>)
		expect([body, (await call("pm", "POST", at, body)).status]).toEqual([
			body,
			code,
		]);

	const change = (id: string, body: object) =>
		call("pm", "PUT", `${at}/${id}`, { name: "Land", rank: 1, ...body });
	expect((await change("pm2", { name: "Splash", rank: 7 })).body).toMatchObject(
		{ name: "Splash", rank: 7, targetDate: "2026-07-20", description: null },
	);
	expect(await age("project_milestone", "updated_at", "pm2")).toBeLessThan(60);
	expect(
		(await change("pm1", { description: null, targetDate: "2026-09-01" })).body,
	).toMatchObject({ description: null, targetDate: "2026-09-01" });
	expect(
		(await change("pm1", { description: "x", targetDate: null })).body,
	).toMatchObject({ description: "x", targetDate: null });
	expect((await change("pm2", { rank: 3_000_000_000 })).status).toBe(500);

	told.length = 0;
	await pg`UPDATE project_milestone SET updated_at = '2026-01-01'`;
	const done = await call("pm", "PUT", `${at}/pm2/complete`);
	expect(done.body.completedBy).toEqual({ id: "pm", name: "The pm" });
	for (const column of ["completed_at", "updated_at"])
		expect(await age("project_milestone", column, "pm2")).toBeLessThan(60);
	// Completed twice, it stays the first one's, at the same moment.
	const orbit = await row("project_milestone", "pm1");
	expect(
		(await call("pm", "PUT", `${at}/pm1/complete`)).body.completedBy,
	).toEqual({ id: "member", name: "The member" });
	expect(await row("project_milestone", "pm1")).toEqual(orbit);
	expect((await call("pm", "PUT", `${at}/pm1/reopen`)).body).toMatchObject({
		completedAt: null,
		completedBy: null,
	});
	expect(await age("project_milestone", "updated_at", "pm1")).toBeLessThan(60);
	const launch = await row("project_milestone", "pm0");
	expect((await call("pm", "PUT", `${at}/pm0/reopen`)).status).toBe(200);
	expect(await row("project_milestone", "pm0")).toEqual(launch);
	expect(told).toHaveLength(4);

	// Another project's milestone is not found, whatever is asked of it.
	const before = await stored();
	for (const id of ["pmx", "pmh", "none"])
		for (const [method, path, body] of [
			["PUT", "", { name: "n", rank: 0 }],
			["DELETE", "", undefined],
			["PUT", "/complete", undefined],
			["PUT", "/reopen", undefined],
		] as Array<[string, string, object | undefined]>)
			expect(
				await call("owner", method, `${at}/${id}${path}`, body),
				`${method} ${id}${path}`,
			).toMatchObject({ status: 404, text: "Project not found" });
	await pg`UPDATE project_milestone SET completed_at = now(), completed_by = 'owner' WHERE id = 'pmh'`;
	expect((await call("owner", "PUT", `${at}/pmh/reopen`)).status).toBe(404);
	await pg`UPDATE project_milestone SET completed_at = NULL, completed_by = NULL WHERE id = 'pmh'`;
	expect(await stored()).toEqual(before);
	expect(told).toHaveLength(4);
}, 30_000);

test("P10 deleting a milestone keeps its tickets, or does nothing at all", async () => {
	const at = "/project/p1/milestones/pm2";
	await pg`UPDATE project_ticket SET project_milestone_id = 'pm0' WHERE id = 'k2'`;
	const before = await stored();
	await pg`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'not now'; END $$`;
	await pg`CREATE TRIGGER refuse BEFORE DELETE ON project_milestone
		FOR EACH ROW EXECUTE FUNCTION refuse()`;
	try {
		expect((await call("pm", "DELETE", at)).status).toBe(500);
		expect(await stored()).toEqual(before);
		expect(told).toEqual([]);
	} finally {
		await pg`DROP FUNCTION refuse CASCADE`;
	}
	expect((await call("pm", "DELETE", at)).text).toBe('{"ok":true}');
	expect(await row("project_milestone", "pm2")).toBeUndefined();
	expect(await stored(["project_milestone"])).toEqual({
		project_milestone: (
			before.project_milestone as Array<{ id: string }>
		).filter((m) => m.id !== "pm2"),
	});
	expect(await placed()).toEqual([
		"p1 t1  1 owner",
		"p1 t2 pm0 1 member",
		"p1 t3  0 owner",
		"p1 t4  2 owner",
		"p1 t5  2 owner",
		"p1 th  3 owner",
		"p2 tx pmx 0 outsider",
	]);
	expect(told).toHaveLength(1);
}, 30_000);

const LINK = {
	id: "lb1",
	projectId: "p1",
	resourceType: "board",
	resourceId: "b1",
	relationship: "context",
	label: "L",
	note: null,
	rank: 1,
	createdBy: "owner",
	createdAt: D,
	resource: {
		id: "b1",
		slug: "ONE",
		name: "One",
		icon: "Box",
		archivedAt: null,
	},
};
const REPO = {
	id: "r1",
	owner: "acme",
	name: "rocket",
	provider: "github",
	url: "https://git/1",
	description: "fast",
	isActive: true,
};

test("P11 what a project is linked to, as far as the reader may see it", async () => {
	const at = "/project/p1/resources";
	const list = [
		{
			...LINK,
			id: "lt1",
			resourceType: "table",
			resourceId: "dt1",
			relationship: "deliverable",
			label: null,
			rank: 0,
			resource: { id: "dt1", name: "Alpha", icon: "Grid" },
		},
		{
			...LINK,
			id: "lr1",
			resourceType: "repo",
			resourceId: "r1",
			relationship: "dependency",
			label: null,
			note: "N",
			rank: 0,
			createdBy: "member",
			createdAt: "2026-01-02T00:00:00.000Z",
			resource: REPO,
		},
		LINK,
	];
	expect((await call("member", "GET", at)).text).toBe(JSON.stringify(list));
	expect(
		(await call("owner", "GET", at)).body.map((l: { id: string }) => l.id),
	).toEqual(["lb-hidden", "lr-hidden", "lt-hidden", "lt1", "lr1", "lb1"]);
	expect((await call("owner", "GET", "/project/p-hidden/resources")).text).toBe(
		"[]",
	);

	const rows = await stored();
	const link = (
		who: Caller,
		resourceType: string,
		resourceId: string,
		body = {},
	) =>
		call(who, "POST", at, {
			resourceType,
			resourceId,
			relationship: "context",
			...body,
		});
	const board = await link("pm", "board", "look", {
		label: "  l ",
		note: " ",
		rank: 2,
	});
	expect(board.text).toBe(
		JSON.stringify({
			...LINK,
			id: board.body.id,
			resourceId: "look",
			label: "l",
			rank: 2,
			createdBy: "pm",
			createdAt: board.body.createdAt,
			resource: {
				id: "look",
				slug: "LOOK",
				name: "Look",
				icon: null,
				archivedAt: null,
			},
		}),
	);
	const beta = await link("pm", "table", "dt2");
	expect(beta.body).toMatchObject({
		resourceType: "table",
		label: null,
		rank: 0,
		resource: { id: "dt2", name: "Beta", icon: null },
	});
	await pg`INSERT INTO repo (id, organization_id, provider, owner, name, url) VALUES ('r2', 'o1', 'gitea', 'a', 'b', 'u')`;
	const repo = await link("pm", "repo", "r2");
	expect(repo.body.resource).toEqual({
		id: "r2",
		owner: "a",
		name: "b",
		provider: "gitea",
		url: "u",
		description: null,
		isActive: true,
	});
	expect(await row("project_repo", repo.body.id)).toMatchObject({
		organization_id: "o1",
		project_id: "p1",
		repo_id: "r2",
		relationship: "context",
		created_by: "pm",
	});
	expect(told).toHaveLength(3);
	const mine = [board.body.id, beta.body.id, repo.body.id];
	expect(await stored(TABLES, mine)).toEqual(rows);
	const after = await stored();
	for (const [type, id] of [
		["board", "b1"],
		["repo", "r1"],
		["table", "dt1"],
	])
		expect(await link("pm", type, id)).toMatchObject({
			status: 409,
			text: "Resource already linked",
		});
	for (const [who, type, id] of [
		["owner", "board", "b2"],
		["owner", "repo", "rx"],
		["owner", "table", "dtx"],
		["pm", "board", "none"],
		// A board is no table.
		["pm", "table", "b1"],
	] as Array<[Who, string, string]>)
		expect(await link(who, type, id), id).toMatchObject({
			status: 404,
			text: "Resource not found",
		});
	await pg`DELETE FROM project_board WHERE id = 'lb-hidden'`;
	expect((await link("pm", "board", "hidden")).status).toBe(404);
	expect((await link("owner", "board", "hidden")).status).toBe(200);
	expect(
		(await link("pm", "board", "b1", { rank: 3_000_000_000 })).status,
	).toBe(500);
	expect(await stored(["project_repo", "project_table_link"])).toEqual({
		project_repo: after.project_repo,
		project_table_link: after.project_table_link,
	});
}, 30_000);

test("P12 changing and removing a link", async () => {
	const at = "/project/p1/resources";
	const change = (who: Caller, id: string, body = {}) =>
		call(who, "PUT", `${at}/${id}`, { relationship: "dependency", ...body });
	const rows = await stored(TABLES, ["lb1", "lr1", "lt1"]);
	expect(
		(await change("pm", "lb1", { label: "x", note: " n ", rank: 5 })).text,
	).toBe(
		JSON.stringify({
			...LINK,
			relationship: "dependency",
			label: "x",
			note: "n",
			rank: 5,
		}),
	);
	// What is left out is cleared.
	expect((await change("pm", "lb1")).body).toMatchObject({
		label: null,
		note: null,
		rank: 0,
	});
	const repo = await change("pm", "lr1", { label: "r" });
	expect(repo.body).toMatchObject({
		resourceType: "repo",
		resourceId: "r1",
		createdBy: "member",
		label: "r",
		note: null,
	});
	expect(JSON.stringify(repo.body.resource)).toBe(JSON.stringify(REPO));
	expect((await change("pm", "lt1", { rank: 3 })).body).toMatchObject({
		resourceType: "table",
		resourceId: "dt1",
		relationship: "dependency",
		rank: 3,
		resource: { id: "dt1", name: "Alpha", icon: "Grid" },
	});
	expect(told).toHaveLength(4);
	expect((await change("pm", "lb1", { rank: 3_000_000_000 })).status).toBe(500);
	expect(await stored(TABLES, ["lb1", "lr1", "lt1"])).toEqual(rows);

	const before = await stored();
	const remove = (who: Caller, id: string) =>
		call(who, "DELETE", `${at}/${id}`);
	// Hidden from this person, or another project's.
	for (const id of ["lb-hidden", "lr-hidden", "lt-hidden"]) {
		for (const run of [change, remove])
			expect(await run("pm", id), id).toMatchObject({
				status: 404,
				text: "Resource link not found",
			});
	}
	for (const id of ["lb-other", "lr-other", "lt-other", "lbx", "none"]) {
		expect((await change("owner", id)).status, id).toBe(404);
		expect(await remove("owner", id), id).toMatchObject({
			status: 204,
			text: "",
		});
	}
	// The project's, under the other organization's name.
	const direct = await use(
		"project/controllers/resources/delete-project-resource-link",
	);
	await pg`UPDATE project SET organization_id = 'o2' WHERE id = 'p-look'`.catch(
		() => {},
	);
	for (const linkId of ["lb1", "lr1", "lt1"])
		expect(
			await status(
				direct({
					organizationId: "o2",
					projectId: "p1",
					linkId,
					userId: "root",
				}),
			),
		).toBe(200);
	expect(await stored()).toEqual(before);
	expect(told).toHaveLength(4);

	for (const [index, id] of ["lb1", "lr1", "lt1"].entries()) {
		expect(await remove("pm", id)).toMatchObject({ status: 204, text: "" });
		expect(told).toHaveLength(5 + index);
	}
	expect(await stored(TABLES, ["lb1", "lr1", "lt1"])).toEqual(rows);
	expect(
		(await call("member", "GET", at)).body.map((l: { id: string }) => l.id),
	).toEqual([]);
	expect(await row("board", "b1")).toBeDefined();
}, 30_000);

test("P13 a project's updates belong to their author", async () => {
	const at = "/project/p1/updates";
	const LATE = {
		id: "u2",
		organizationId: "o1",
		projectId: "p1",
		authorId: "member",
		authorName: "The member",
		content: "late",
		health: "at-risk",
		// In the order of `jsonb`.
		editHistory: [{ userId: "member", content: "x", editedAt: "y" }],
		createdAt: "2026-01-02T03:04:05.678Z",
		updatedAt: "2026-01-02T00:00:00.000Z",
	};
	const list = await call("member", "GET", at);
	expect(JSON.stringify(list.body[0])).toBe(JSON.stringify(LATE));
	// The same moment: by id, the last first.
	expect(list.body.map((u: { id: string }) => u.id)).toEqual([
		"u2",
		"u1",
		"u0",
	]);
	expect((await call("owner", "GET", "/project/p-look/updates")).text).toBe(
		"[]",
	);

	const rows = await stored(TABLES, ["u2"]);
	const made = await call("member", "POST", at, {
		content: " fine ",
		health: "on-track",
	});
	expect(made.text).toBe(
		JSON.stringify({
			id: made.body.id,
			organizationId: "o1",
			projectId: "p1",
			authorId: "member",
			content: "fine",
			health: "on-track",
			editHistory: [],
			createdAt: made.body.createdAt,
			updatedAt: made.body.updatedAt,
		}),
	);
	expect(told).toEqual([
		{
			event: "project-update.created",
			data: {
				organizationId: "o1",
				projectId: "p1",
				updateId: made.body.id,
				health: "on-track",
				initiatorId: "member",
			},
		},
	]);
	expect(await stored(TABLES, ["u2", made.body.id])).toEqual(rows);

	const edit = (who: Caller, id: string, body = {}) =>
		call(who, "PUT", `${at}/${id}`, {
			content: "later",
			health: "off-track",
			...body,
		});
	const { authorName: _, ...late } = LATE;
	const edited = await edit("member", "u2");
	expect(edited.text).toBe(
		JSON.stringify({
			...late,
			content: "later",
			health: "off-track",
			editHistory: [
				...LATE.editHistory,
				{
					userId: "member",
					content: "late",
					editedAt: edited.body.editHistory[1].editedAt,
				},
			],
			updatedAt: edited.body.updatedAt,
		}),
	);
	expect(await age("project_update", "updated_at", "u2")).toBeLessThan(60);
	// Only the health: no new entry in the history.
	const health = await edit("member", "u2", { health: "on-track" });
	expect(health.body.editHistory).toHaveLength(2);
	expect(health.body.health).toBe("on-track");
	expect(told.map((t) => t.event).slice(1)).toEqual([
		"project-update.updated",
		"project-update.updated",
	]);

	const before = await stored();
	for (const [who, id] of [
		// Somebody else's, also for the owner; another project's and nobody's.
		["member", "u1"],
		["owner", "u2"],
		["member", "uh"],
		["owner", "ux"],
		["member", "none"],
	] as Array<[Who, string]>) {
		expect(await edit(who, id), `${who} ${id}`).toMatchObject({
			status: 404,
			text: "Project not found",
		});
		expect((await call(who, "DELETE", `${at}/${id}`)).status).toBe(404);
	}
	const C = "project/controllers";
	const as = (organizationId: string, projectId: string, updateId: string) => ({
		organizationId,
		projectId,
		updateId,
		userId: "owner",
		body: post,
	});
	const mine = await use(`${C}/list-project-updates`, "requireAuthoredUpdate");
	expect(await status(mine(as("o1", "p1", "u1")))).toBe(200);
	expect(await status(mine(as("o2", "p1", "u1")))).toBe(404);
	expect(await status(mine(as("o1", "p-look", "u1")))).toBe(404);
	const all = await use(
		"project/project-update-projection",
		"listProjectUpdates",
	);
	expect(await all("o2", "p1")).toEqual([]);
	const open = await use(`${C}/update-guards`, "requireAccessibleProject");
	expect(await status(open(as("o1", "p1", "")))).toBe(200);
	expect(await status(open(as("o2", "p1", "")))).toBe(404);
	const member = await use(
		`${C}/update-guards`,
		"requireCurrentOrganizationMember",
	);
	expect(await status(member({ organizationId: "o1", userId: "pm" }))).toBe(
		200,
	);
	expect(await status(member({ organizationId: "o2", userId: "pm" }))).toBe(
		404,
	);
	// An instance admin who is no member writes none.
	expect((await call("root", "POST", at, post)).status).toBe(404);
	expect(await stored()).toEqual(before);

	told.length = 0;
	expect((await call("member", "DELETE", `${at}/u2`)).text).toBe(
		'{"success":true}',
	);
	expect(await stored(TABLES, ["u2", made.body.id])).toEqual(rows);
	expect(await row("project_update", "u2")).toBeUndefined();
	expect(told).toEqual([
		{
			event: "project-update.deleted",
			data: {
				organizationId: "o1",
				projectId: "p1",
				updateId: "u2",
				health: "on-track",
				initiatorId: "member",
			},
		},
	]);
}, 30_000);

const ALPHA = {
	id: "dt1",
	organizationId: "o1",
	name: "Alpha",
	icon: "Grid",
	orgPrivilege: null,
	createdAt: D,
	updatedAt: D,
};
const FIRST = {
	id: "f1",
	tableId: "dt1",
	name: "First",
	position: 0,
	type: "text",
	createdAt: D,
	updatedAt: D,
};
const ROW1 = {
	id: "row1",
	tableId: "dt1",
	position: 0,
	createdAt: D,
	updatedAt: D,
};

test("P14 tables", async () => {
	expect(
		(await call("member", "GET", table)).body.map((t: { id: string }) => t.id),
	).toEqual(["dt1", "dt2", "dt-look"]);
	const all = await call("owner", "GET", table);
	expect(JSON.stringify(all.body[1])).toBe(JSON.stringify(ALPHA));
	expect(all.body.map((t: { id: string }) => t.id)).toEqual([
		"dt-hidden",
		"dt1",
		"dt2",
		"dt-look",
	]);
	expect((await call("member", "GET", `${table}/dt1`)).text).toBe(
		JSON.stringify({
			...ALPHA,
			fields: [FIRST, { ...FIRST, id: "f2", name: "Second", position: 1 }],
			rows: [
				{
					...ROW1,
					cells: [
						{ rowId: "row1", fieldId: "f1", value: "a" },
						{ rowId: "row1", fieldId: "f2", value: null },
					],
				},
				{ ...ROW1, id: "row2", position: 1, cells: [] },
			],
		}),
	);

	const rows = await stored();
	const made = await call("owner", "POST", table, { name: " New " });
	expect(made.text).toBe(
		JSON.stringify({
			...ALPHA,
			id: made.body.id,
			name: "New",
			icon: null,
			createdAt: made.body.createdAt,
			updatedAt: made.body.updatedAt,
		}),
	);
	expect(
		(await call("owner", "POST", table, { name: "I", icon: "x" })).body,
	).toMatchObject({ icon: "x" });
	await pg`DELETE FROM data_table WHERE name IN ('New', 'I')`;
	expect(await stored()).toEqual(rows);

	const others = await stored(TABLES, ["dt1"]);
	const change = (body: object) => call("member", "PUT", `${table}/dt1`, body);
	const renamed = await change({ name: "A" });
	expect(renamed.text).toBe(
		JSON.stringify({ ...ALPHA, name: "A", updatedAt: renamed.body.updatedAt }),
	);
	expect(await age("data_table", "updated_at", "dt1")).toBeLessThan(60);
	expect((await change({ icon: null })).body).toMatchObject({
		name: "A",
		icon: null,
	});
	await pg`UPDATE data_table SET updated_at = '2026-01-01' WHERE id = 'dt1'`;
	expect((await change({})).status).toBe(200);
	expect(await age("data_table", "updated_at", "dt1")).toBeLessThan(60);
	expect(await stored(TABLES, ["dt1"])).toEqual(others);

	// The queries themselves ask for the organization too.
	const as = async (name: string, ...args: unknown[]) =>
		status((await use("data-table/controllers", name))("o2", ...args));
	const before = await stored();
	for (const [name, ...args] of [
		["getDataTable", "dt1"],
		["updateDataTable", "dt1", { name: "n" }],
		["deleteDataTable", "dt1"],
		["addTextField", "dt1", { name: "n" }],
		["updateTextField", "dt1", "f1", { name: "n" }],
		["deleteTextField", "dt1", "f1"],
		["addRow", "dt1"],
		["deleteRow", "dt1", "row1"],
		["updateCell", "dt1", "row1", "f1", "v"],
	] as Array<[string, ...unknown[]]>)
		expect([name, await as(name, ...args)]).toEqual([name, 404]);
	expect(await stored()).toEqual(before);

	const gone = await call("member", "DELETE", `${table}/dt1`);
	expect(Object.keys(gone.body)).toEqual(Object.keys(ALPHA));
	expect(await stored(["data_table_field", "data_table_row"])).toEqual({
		data_table_field: [
			await row("data_table_field", "f-other"),
			await row("data_table_field", "fx"),
		],
		data_table_row: [
			await row("data_table_row", "row-other"),
			await row("data_table_row", "rowx"),
		],
	});

	await pg`UPDATE organization SET tables_enabled = false WHERE id = 'o1'`;
	for (const path of [table, `${table}/dt2`])
		expect(await call("owner", "GET", path)).toMatchObject({
			status: 404,
			text: "Tables feature is not enabled",
		});
	expect(
		(await call("outsider", "GET", "/data-table/organization/o2")).status,
	).toBe(200);
}, 30_000);

test("P15 a table's fields, rows and cells", async () => {
	const at = `${table}/dt1`;
	const rows = await stored();
	const field = await call("member", "POST", `${at}/fields`, { name: "New" });
	expect(field.text).toBe(
		JSON.stringify({
			...FIRST,
			id: field.body.id,
			name: "New",
			position: 2,
			createdAt: field.body.createdAt,
			updatedAt: field.body.updatedAt,
		}),
	);
	const line = await call("member", "POST", `${at}/rows`, {});
	expect(line.text).toBe(
		JSON.stringify({
			...ROW1,
			id: line.body.id,
			position: 2,
			createdAt: line.body.createdAt,
			updatedAt: line.body.updatedAt,
		}),
	);
	const placedField = await call("member", "POST", `${at}/fields`, {
		name: "At",
		position: 0,
	});
	const placedRow = await call("member", "POST", `${at}/rows`, { position: 0 });
	expect([placedField.body.position, placedRow.body.position]).toEqual([0, 0]);
	expect(
		await stored(TABLES, [
			field.body.id,
			line.body.id,
			placedField.body.id,
			placedRow.body.id,
		]),
	).toEqual(rows);
	// The first of a table is at 0, whatever other tables have.
	const [fresh] = await pg`INSERT INTO data_table (id, organization_id, name)
		VALUES ('dt3', 'o1', 'Empty') RETURNING id`;
	for (const [kind, body] of [
		["fields", { name: "n" }],
		["rows", {}],
	] as Array<[string, object]>)
		expect(
			(await call("member", "POST", `${table}/${fresh.id}/${kind}`, body)).body
				.position,
		).toBe(0);
	// `integer`: a fraction is refused, not rounded.
	for (const position of [1.5, 3_000_000_000])
		for (const [method, path, body] of [
			["POST", "/fields", { name: "n", position }],
			["PUT", "/fields/f1", { position }],
			["POST", "/rows", { position }],
		] as Array<[string, string, object]>)
			expect([
				method,
				path,
				(await call("member", method, at + path, body)).status,
			]).toEqual([method, path, 500]);

	const others = await stored(TABLES, ["f1"]);
	const change = (id: string, body: object) =>
		call("member", "PUT", `${at}/fields/${id}`, body);
	const moved = await change("f1", { name: " One ", position: 9 });
	expect(moved.text).toBe(
		JSON.stringify({
			...FIRST,
			name: "One",
			position: 9,
			updatedAt: moved.body.updatedAt,
		}),
	);
	expect(await age("data_table_field", "updated_at", "f1")).toBeLessThan(60);
	expect((await change("f1", { position: 1 })).body).toMatchObject({
		name: "One",
		position: 1,
	});
	const nothing = await change("f1", {});
	expect([nothing.status, nothing.text]).toEqual([
		500,
		'{"message":"Internal Server Error","error":"No values to set"}',
	]);
	expect(await stored(TABLES, ["f1"])).toEqual(others);

	const put = (rowId: string, fieldId: string, value: string | null) =>
		call("member", "PUT", `${at}/rows/${rowId}/cells/${fieldId}`, { value });
	const cell = await put("row1", "f1", "b");
	expect(cell.text).toBe(
		JSON.stringify({
			rowId: "row1",
			fieldId: "f1",
			value: "b",
			createdAt: D,
			updatedAt: cell.body.updatedAt,
		}),
	);
	expect(Math.abs(Date.now() - Date.parse(cell.body.updatedAt))).toBeLessThan(
		60_000,
	);
	expect((await put("row1", "f1", null)).body.value).toBeNull();
	expect((await put("row2", "f1", "new")).body).toMatchObject({
		rowId: "row2",
		fieldId: "f1",
		value: "new",
	});
	const cells = async () =>
		(
			await pg`SELECT row_id, field_id, value FROM data_table_cell ORDER BY 1, 2`
		).map((c) => Object.values(c).join(" "));
	expect(await cells()).toEqual([
		"row-other f-other o",
		"row1 f1 ",
		"row1 f2 ",
		"row2 f1 new",
	]);

	// Another table's field and row are not this one's.
	const before = await stored();
	for (const [run, text] of [
		[() => change("f-other", { name: "n" }), "Data table field not found"],
		[() => change("fx", { name: "n" }), "Data table field not found"],
		[
			() => call("member", "DELETE", `${at}/fields/f-other`),
			"Data table field not found",
		],
		[
			() => call("member", "DELETE", `${at}/rows/row-other`),
			"Data table row not found",
		],
		[() => put("row-other", "f1", "x"), "Data table row not found"],
		[() => put("row1", "f-other", "x"), "Data table field not found"],
		[() => put("none", "none", "x"), "Data table row not found"],
	] as Array<[() => ReturnType<typeof call>, string]>)
		expect(await run(), text).toMatchObject({ status: 404, text });
	expect(await stored()).toEqual(before);

	const noField = await call("member", "DELETE", `${at}/fields/f2`);
	expect(noField.text).toBe(
		JSON.stringify({ ...FIRST, id: "f2", name: "Second", position: 1 }),
	);
	const noRow = await call("member", "DELETE", `${at}/rows/row2`);
	expect(noRow.text).toBe(JSON.stringify({ ...ROW1, id: "row2", position: 1 }));
	expect(await cells()).toEqual(["row-other f-other o", "row1 f1 "]);
}, 30_000);

const ai = "/ai/organization/o1";

test("P16 the AI settings", async () => {
	const answer = {
		enabled: true,
		defaultTokenLimit: 1024,
		defaultCharacterLimit: 4000,
		providerBaseUrl: null,
		providerModel: null,
		memberTokenLimit: null,
		memberCharacterLimit: null,
		effectiveTokenLimit: 1024,
		effectiveCharacterLimit: 4000,
		providerApiKeySet: false,
		configured: false,
	};
	expect((await call("viewer", "GET", `${ai}/settings`)).text).toBe(
		JSON.stringify(answer),
	);
	expect(await call("root", "GET", `${ai}/settings`)).toMatchObject({
		status: 404,
		text: "Organization not found",
	});
	// `owner` is a member of both, with the settings of each.
	await pg`UPDATE organization SET ai_default_token_limit = 77 WHERE id = 'o2'`;
	for (const [id, limit] of [
		["o1", 1024],
		["o2", 77],
	])
		expect(
			(await call("owner", "GET", `/ai/organization/${id}/settings`)).body
				.defaultTokenLimit,
		).toBe(limit);
	const others = await stored(TABLES, ["o1", "m2"]);
	const set = (who: Caller, body: object) =>
		call(who, "PATCH", `${ai}/settings`, body);
	const limit = (who: Caller, id: string, body = {}) =>
		call(who, "PATCH", `${ai}/members/${id}/limits`, {
			tokenLimit: 7,
			characterLimit: null,
			...body,
		});
	for (const who of ["member", "viewer", "narrow-key"] as const) {
		expect(await set(who, { enabled: false })).toMatchObject({
			status: 403,
			text: "Forbidden",
		});
		expect((await limit(who, "m2")).text).toBe("Forbidden");
	}
	const own = {
		enabled: false,
		defaultTokenLimit: 5,
		defaultCharacterLimit: 6,
		providerBaseUrl: " https://ai.test/ ",
		providerModel: " m ",
		providerApiKey: " secret-1 ",
	};
	expect((await set("owner", own)).text).toBe(
		JSON.stringify({
			...answer,
			enabled: false,
			defaultTokenLimit: 5,
			defaultCharacterLimit: 6,
			providerBaseUrl: "https://ai.test/",
			providerModel: "m",
			effectiveTokenLimit: 5,
			effectiveCharacterLimit: 6,
			providerApiKeySet: true,
			configured: true,
		}),
	);
	const key = async () =>
		(await row("organization", "o1")).ai_provider_api_key as string | null;
	const kept = await key();
	expect(kept).toStartWith("enc:v1:");
	expect(await (await use("ai/secrets", "decryptAiSecret"))(kept)).toBe(
		"secret-1",
	);
	// What is not named stays; null and spaces clear.
	expect((await set("owner", { enabled: true })).body).toMatchObject({
		enabled: true,
		defaultTokenLimit: 5,
		providerModel: "m",
		providerApiKeySet: true,
	});
	expect(await key()).toBe(kept);
	// The key was given for this address: another one is not sent it.
	const at = async (providerBaseUrl: string | null) => {
		await set("owner", { providerBaseUrl });
		return key();
	};
	expect(await at("https://ai.test/")).toBe(kept);
	expect(await at("https://elsewhere.test/")).toBeNull();
	// A key for the instance's own provider has no address, and stays too.
	await set("owner", { providerBaseUrl: null, providerApiKey: "secret-2" });
	const plain = await key();
	expect(plain).toStartWith("enc:v1:");
	for (const none of [null, "", " "]) expect(await at(none)).toBe(plain);
	await set("owner", own);
	expect(
		(
			await set("owner", {
				providerBaseUrl: null,
				providerModel: " ",
				providerApiKey: null,
			})
		).body,
	).toMatchObject({
		providerBaseUrl: null,
		providerModel: null,
		providerApiKeySet: false,
	});
	const nothing = await set("owner", {});
	expect([nothing.status, nothing.text]).toEqual([
		500,
		'{"message":"Internal Server Error","error":"No values to set"}',
	]);

	const limited = await limit("owner", "m2", { characterLimit: 8 });
	expect(limited.text).toBe(
		JSON.stringify({
			id: "m2",
			organizationId: "o1",
			userId: "member",
			role: "member",
			aiTokenLimit: 7,
			aiCharacterLimit: 8,
			joinedAt: D,
		}),
	);
	expect((await call("member", "GET", `${ai}/settings`)).body).toMatchObject({
		memberTokenLimit: 7,
		memberCharacterLimit: 8,
		effectiveTokenLimit: 7,
		effectiveCharacterLimit: 8,
	});
	expect((await limit("owner", "m2")).body.aiCharacterLimit).toBeNull();
	for (const id of ["m4", "none"])
		expect(await limit("owner", id)).toMatchObject({
			status: 404,
			text: "Member not found",
		});
	expect(await stored(TABLES, ["o1", "m2"])).toEqual(others);
}, 30_000);

/** The organization's own provider, with its own key. */
const connect = () =>
	call("owner", "PATCH", `${ai}/settings`, {
		providerBaseUrl: `${provider}/`,
		providerModel: "small",
		providerApiKey: "org-key",
	});
const chat = (who: Caller, body: object = {}) =>
	call(who, "POST", `${ai}/chat`, { message: "hi", ...body });
type Seen = Record<
	"boards" | "members" | "labels" | "tasks",
	Array<Record<string, unknown>>
>;
const context = () =>
	JSON.parse(
		(asked.at(-1)?.body.messages[1].content ?? "").replace("CONTEXT=", ""),
	) as Seen;

test("P17 the AI chat: what it is told", async () => {
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		VALUES ('l1', 'bug', '#1', NULL, 'o1'), ('l2', 'on a task', '#2', 't1', 'o1'), ('l3', 'theirs', '#3', NULL, 'o2')`;
	reply = { message: "hello" };
	expect(await chat("member")).toMatchObject({
		status: 503,
		text: "AI is not configured",
	});
	await connect();
	await call("owner", "PATCH", `${ai}/members/m1/limits`, {
		tokenLimit: 9,
		characterLimit: 5,
	});
	expect((await chat("owner")).text).toBe(
		JSON.stringify({
			message: "hello",
			actions: [],
			limits: { tokenLimit: 9, characterLimit: 5 },
		}),
	);
	expect(asked).toHaveLength(1);
	expect(asked[0]).toMatchObject({
		authorization: "Bearer org-key",
		path: "/v1/chat/completions",
		body: { model: "small", max_tokens: 9 },
	});
	expect(asked[0].body.messages[2]).toEqual({ role: "user", content: "hi" });
	const all = context();
	expect(Object.keys(all)).toEqual(["boards", "members", "labels", "tasks"]);
	const ids = (rows: Array<Record<string, unknown>>) =>
		rows.map((r) => r.id).sort();
	expect(all.boards).toContainEqual({ id: "b1", name: "One" });
	expect(ids(all.boards)).toEqual(["b1", "hidden", "look"]);
	expect(all.members).toContainEqual({ id: "pm", name: "The pm" });
	expect(ids(all.members)).toEqual(["member", "owner", "pm", "viewer"]);
	expect(all.labels).toEqual([{ name: "bug", color: "#1" }]);
	expect(ids(all.tasks)).toEqual([
		"t1",
		"t2",
		"t3",
		"t4",
		"t5",
		"t6",
		"th",
		"th2",
		"tl",
	]);
	expect(JSON.stringify(all.tasks.find((t) => t.id === "t1"))).toBe(
		'{"id":"t1","number":1,"title":"first","status":"done","assigneeId":null,"boardId":"b1"}',
	);
	await chat("owner", { taskId: "t2" });
	expect(ids(context().tasks)).toEqual(["t2"]);
	await chat("owner", { taskId: "tx" });
	expect(context().tasks).toEqual([]);
	await pg`INSERT INTO task (id, board_id, title, number, status)
		SELECT 'many' || n, 'b1', 'many', 100 + n, 'to-do' FROM generate_series(1, 120) n`;
	await chat("owner");
	expect(context().tasks).toHaveLength(100);

	expect(await chat("owner", { message: "123456" })).toMatchObject({
		status: 400,
		text: "Message exceeds your character limit",
	});
	await pg`UPDATE organization SET ai_enabled = false WHERE id = 'o1'`;
	expect(await chat("owner")).toMatchObject({
		status: 503,
		text: "AI is disabled",
	});
	expect(asked).toHaveLength(4);

	// Without a provider of its own, the instance's.
	await pg`UPDATE organization SET ai_enabled = true, ai_provider_api_key = NULL,
		ai_provider_base_url = NULL, ai_provider_model = NULL WHERE id = 'o1'`;
	process.env.AI_API_KEY = "instance-key";
	process.env.AI_API_URL = provider;
	try {
		expect((await chat("member")).status).toBe(200);
		expect(asked[4]).toMatchObject({
			authorization: "Bearer instance-key",
			body: { model: "gpt-4o-mini", max_tokens: 1024 },
		});
		expect((await call("member", "GET", `${ai}/settings`)).body).toMatchObject({
			configured: true,
			providerApiKeySet: false,
		});
		// The same address, written in the organization's settings.
		await pg`UPDATE organization SET ai_provider_base_url = ${`${provider}/`} WHERE id = 'o1'`;
		expect((await chat("member")).status).toBe(200);
		expect(asked[5].authorization).toBe("Bearer instance-key");
	} finally {
		delete process.env.AI_API_KEY;
		delete process.env.AI_API_URL;
	}
}, 30_000);

test("P18 the AI chat: what it does", async () => {
	await connect();
	const act = (who: Caller, ...actions: object[]) => {
		reply = { message: "ok", actions };
		return chat(who);
	};
	const create = { type: "create_task", boardId: "b1", title: "made" };
	const assign = { type: "assign_task", taskId: "t1", assigneeId: "member" };
	const label = { type: "add_label", taskId: "t1", labelName: "hot" };

	const made = await act("member", { ...create, description: "d" });
	const [task] = await pg`SELECT * FROM task WHERE title = 'made'`;
	expect(made.body.actions).toEqual([
		{
			...create,
			description: "d",
			status: "to-do",
			priority: "no-priority",
			taskId: task.id,
			number: task.number,
		},
	]);
	expect(task).toMatchObject({ board_id: "b1", assignee_id: null });
	expect(
		(await act("owner", { ...create, title: "for pm", assigneeId: "pm" }))
			.status,
	).toBe(200);
	expect(
		(await pg`SELECT assignee_id FROM task WHERE title = 'for pm'`)[0]
			.assignee_id,
	).toBe("pm");
	expect((await act("owner", assign)).body.actions).toEqual([assign]);
	expect((await row("task", "t1")).assignee_id).toBe("member");
	await act("owner", { ...assign, assigneeId: null });
	expect((await row("task", "t1")).assignee_id).toBeNull();

	const labels = async () =>
		(
			await pg`SELECT name, color, task_id, organization_id FROM label ORDER BY name, task_id NULLS FIRST`
		).map((l) => Object.values(l).join(" "));
	expect((await act("member", label)).body.actions).toEqual([
		{ ...label, color: "#6b7280" },
	]);
	expect(await labels()).toEqual(["hot #6b7280  o1", "hot #6b7280 t1 o1"]);
	// The organization's label of that name gives the color: not a task's own,
	// and not another organization's.
	await pg`DELETE FROM label`;
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		VALUES ('l0', 'hot', '#task', 't2', 'o1'), ('l1', 'hot', '#theirs', NULL, 'o2'),
			('l2', 'else', '#else', NULL, 'o1'), ('l3', 'hot', '#ours', NULL, 'o1')`;
	expect(
		(await act("member", { ...label, color: "#asked" })).body.actions,
	).toEqual([{ ...label, color: "#ours" }]);
	expect(await labels()).toContain("hot #ours t1 o1");
	await pg`DELETE FROM label WHERE id = 'l3'`;
	expect(
		(await act("member", { ...label, taskId: "t6", color: "#asked" })).body
			.actions,
	).toEqual([{ ...label, taskId: "t6", color: "#asked" }]);

	const before = await stored();
	for (const [who, action, code, text] of [
		["owner", { ...create, boardId: "b2" }, 404, "Board not found"],
		["owner", { ...create, boardId: "none" }, 404, "Board not found"],
		["viewer", create, 403, "Forbidden"],
		["member", { ...create, assigneeId: "pm" }, 403, "Forbidden"],
		["owner", { ...create, assigneeId: "outsider" }, 404, "Assignee not found"],
		["owner", { ...assign, taskId: "tx" }, 404, "Task not found"],
		["owner", { ...assign, taskId: "none" }, 404, "Task not found"],
		["owner", { ...assign, assigneeId: "outsider" }, 404, "Assignee not found"],
		["member", assign, 403, "Forbidden"],
		["owner", { ...label, taskId: "tx" }, 404, "Task not found"],
		["viewer", label, 403, "Forbidden"],
		["pm", { ...label, labelName: "none" }, 403, "Cannot create labels"],
		["narrow-key", create, 403, "Forbidden"],
		["narrow-key", assign, 403, "Forbidden"],
		["narrow-key", label, 403, "Forbidden"],
	] as Array<[Caller, object, number, string]>) {
		const { status, text: said } = await act(who, action);
		expect([who, action, status, said]).toEqual([who, action, code, text]);
	}
	expect(await stored()).toEqual(before);
}, 60_000);

type Found = {
	results: Array<Record<string, unknown> & { id: string; type: string }>;
	totalCount: number;
	searchQuery: string;
};
/** The route needs a `limit`: without one it answers 400, as it did. */
const find = async (who: Caller, q: string, query = "", limit = 20) =>
	(
		await call(
			who,
			"GET",
			`/search?organizationId=o1&q=${encodeURIComponent(q)}${query}&limit=${limit}`,
		)
	).body as Found;
const hits = (found: Found) =>
	found.results.map((r) => `${r.id} ${r.relevanceScore}`);

test("P19 searching: tasks, boards and organizations", async () => {
	await pg`UPDATE board SET description = 'has a Comet' WHERE id = 'b1'`;
	await pg`UPDATE board SET name = 'Comet' WHERE id IN ('look', 'hidden', 'b2')`;
	await pg`UPDATE organization SET description = 'a comet' WHERE id = 'o1'`;
	await pg`UPDATE organization SET name = 'Comet Inc' WHERE id = 'o2'`;
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o3', 'Comet too', 'comet', now())`;
	await pg`UPDATE task SET title = 'A COMET', description = 'seen' WHERE id IN ('t1', 't3', 't4', 'th', 'tx')`;
	await pg`UPDATE task SET description = 'the comet', assignee_id = 'pm' WHERE id = 't2'`;

	const tasks = await find("member", "comet", "&type=tasks");
	expect(JSON.stringify(tasks)).toBe(
		JSON.stringify({
			results: [
				{
					id: "t3",
					type: "task",
					title: "A COMET",
					description: "seen",
					boardId: "b1",
					boardName: "One",
					boardSlug: "ONE",
					organizationId: "o1",
					organizationName: "Acme",
					createdAt: "2026-01-03T00:00:00.000Z",
					relevanceScore: 3,
					taskNumber: 3,
					status: "canceled",
				},
				{
					id: "t1",
					type: "task",
					title: "A COMET",
					description: "seen",
					boardId: "b1",
					boardName: "One",
					boardSlug: "ONE",
					organizationId: "o1",
					organizationName: "Acme",
					createdAt: D,
					relevanceScore: 3,
					taskNumber: 1,
					priority: "high",
					status: "done",
				},
				{
					id: "t2",
					type: "task",
					title: "second",
					description: "the comet",
					boardId: "b1",
					boardName: "One",
					boardSlug: "ONE",
					organizationId: "o1",
					organizationName: "Acme",
					userId: "pm",
					userName: "The pm",
					createdAt: "2026-01-02T00:00:00.000Z",
					relevanceScore: 2,
					taskNumber: 2,
					status: "to-do",
				},
			],
			totalCount: 3,
			searchQuery: "comet",
		}),
	);
	expect(hits(await find("owner", "comet", "&type=tasks"))).toEqual([
		"t3 3",
		"t1 3",
		"th 3",
		"t2 2",
	]);
	expect(
		hits(await find("owner", "comet", "&type=tasks&boardId=hidden")),
	).toEqual(["th 3"]);
	expect(hits(await find("owner", "comet", "&type=tasks", 1))).toEqual([
		"t3 3",
	]);
	// By number, and by key: that is the best hit, and not named twice.
	await pg`UPDATE task SET title = 'about 2' WHERE id = 't6'`;
	expect(hits(await find("member", "#2", "&type=tasks"))).toEqual(["t2 4"]);
	expect(hits(await find("member", "2", "&type=tasks"))).toEqual([
		"t2 4",
		"t6 3",
	]);
	await pg`UPDATE task SET description = 'see one-2' WHERE id IN ('t2', 't6')`;
	expect(hits(await find("member", "one-2", "&type=tasks"))).toEqual([
		"t2 10",
		"t6 2",
	]);
	expect(JSON.stringify((await find("member", "ONE-2")).results[0])).toBe(
		'{"id":"t2","type":"task","title":"second","description":"see one-2","boardId":"b1","boardName":"One","boardSlug":"ONE","organizationId":"o1","organizationName":"Acme","userId":"pm","userName":"The pm","createdAt":"2026-01-02T00:00:00.000Z","relevanceScore":10,"taskNumber":2,"status":"to-do"}',
	);
	// Deleted, hidden, on another board or in the other organization.
	for (const [who, key, query] of [
		["owner", "ONE-4", ""],
		["member", "HID-1", ""],
		["owner", "ONE-1", "&boardId=look"],
		["owner", "TWO-1", ""],
		["owner", "ONE-99", ""],
	] as Array<[Who, string, string]>)
		expect(
			[key, (await find(who, key, `&type=tasks${query}`)).results],
			who,
		).toEqual([key, []]);
	for (const key of ["3000000000", "ONE-3000000000"])
		expect(
			(await call("owner", "GET", `/search?organizationId=o1&limit=5&q=${key}`))
				.status,
		).toBe(500);

	const boards = await find("member", "comet", "&type=boards");
	expect(JSON.stringify(boards.results)).toBe(
		JSON.stringify([
			{
				id: "look",
				type: "board",
				title: "Comet",
				boardId: "look",
				boardSlug: "LOOK",
				organizationId: "o1",
				organizationName: "Acme",
				createdAt: "2026-01-03T00:00:00.000Z",
				relevanceScore: 3,
			},
			{
				id: "b1",
				type: "board",
				title: "One",
				description: "has a Comet",
				boardId: "b1",
				boardSlug: "ONE",
				organizationId: "o1",
				organizationName: "Acme",
				createdAt: D,
				relevanceScore: 2,
			},
		]),
	);
	expect(boards.totalCount).toBe(2);
	expect(hits(await find("owner", "comet", "&type=boards", 2))).toEqual([
		"look 3",
		"hidden 3",
	]);

	// Everyone's own organizations, once per member as before.
	const mine = await find("owner", "comet", "&type=organizations");
	expect(new Set(hits(mine))).toEqual(new Set(["o2 3", "o1 2"]));
	expect(mine.totalCount).toBe(6);
	expect(JSON.stringify(mine.results[5])).toBe(
		JSON.stringify({
			id: "o1",
			type: "organization",
			title: "Acme",
			description: "a comet",
			organizationId: "o1",
			organizationName: "Acme",
			createdAt: D,
			relevanceScore: 2,
		}),
	);
	expect(
		new Set(hits(await find("member", "comet", "&type=organizations"))),
	).toEqual(new Set(["o1 2"]));
	expect(
		(await call("owner", "GET", "/search?organizationId=o1&q=comet")).status,
	).toBe(400);
	// An instance admin who is a member of none finds nothing.
	expect(await find("root", "comet")).toEqual({
		results: [],
		totalCount: 0,
		searchQuery: "comet",
	});
	// Without an organization, as other callers of the function may ask.
	const search = await use("search/controllers/global-search");
	const ids = async (params: object) =>
		(
			(await search({ query: "comet", type: "boards", ...params })) as Found
		).results
			.map((r) => r.id)
			.sort();
	expect(await ids({ userId: "outsider" })).toEqual(["b2"]);
	// The newest is another organization's: it takes nobody's place.
	expect(await ids({ userId: "pm", limit: 1 })).toEqual(["look"]);
	expect(await ids({ userEmail: "owner@projects.test" })).toEqual([
		"b1",
		"b2",
		"hidden",
		"look",
	]);
	expect(await ids({ userEmail: "nobody@projects.test" })).toEqual([]);
	expect(await ids({})).toEqual([]);
}, 60_000);

test("P20 searching: comments, activities, repositories, issues and pull requests", async () => {
	await pg`INSERT INTO activity (id, task_id, type, user_id, content, event_data, created_at)
		VALUES ('x1', 't1', 'comment', 'member', 'A Comet!', NULL, '2026-01-01'),
			('x2', 't1', 'status_changed', NULL, NULL, '{"oldStatus":"to-do","newStatus":"comet_seen"}', '2026-01-02'),
			('x3', 't2', 'comment', 'pm', 'nothing', NULL, '2026-01-03'),
			('x4', 'th', 'comment', 'owner', 'comet', NULL, '2026-01-04'),
			('x5', 'tx', 'comment', 'owner', 'comet', NULL, '2026-01-05')`;
	await pg`UPDATE task SET title = 'on comets' WHERE id = 't2'`;
	const comments = await find("member", "comet", "&type=comments");
	expect(JSON.stringify(comments)).toBe(
		JSON.stringify({
			results: [
				{
					id: "x1",
					type: "comment",
					title: "Comment on first",
					content: "A Comet!",
					boardId: "b1",
					boardName: "One",
					boardSlug: "ONE",
					organizationId: "o1",
					organizationName: "Acme",
					userId: "member",
					userName: "The member",
					createdAt: D,
					relevanceScore: 2,
					taskNumber: 1,
				},
				{
					id: "x3",
					type: "comment",
					title: "Comment on on comets",
					content: "nothing",
					boardId: "b1",
					boardName: "One",
					boardSlug: "ONE",
					organizationId: "o1",
					organizationName: "Acme",
					userId: "pm",
					userName: "The pm",
					createdAt: "2026-01-03T00:00:00.000Z",
					relevanceScore: 1,
					taskNumber: 2,
				},
			],
			totalCount: 2,
			searchQuery: "comet",
		}),
	);
	const activities = await find("member", "comet", "&type=activities");
	expect(hits(activities)).toEqual(["x2 2", "x1 2", "x3 1"]);
	expect(activities.results[0]).toMatchObject({
		type: "activity",
		title: "status_changed on first",
		content: "changed status from To Do to Comet Seen",
	});
	expect(hits(await find("owner", "comet", "&type=comments"))).toEqual([
		"x4 2",
		"x1 2",
		"x3 1",
	]);
	expect(
		hits(await find("owner", "comet", "&type=comments&boardId=hidden")),
	).toEqual(["x4 2"]);
	expect(hits(await find("owner", "comet", "&type=comments", 1))).toEqual([
		"x4 2",
	]);

	const repos = (who: Who, q: string, limit?: number) =>
		find(who, q, "&type=repositories", limit);
	expect(JSON.stringify((await repos("member", "ROCK")).results)).toBe(
		JSON.stringify([
			{
				id: "r1",
				type: "repository",
				title: "acme/rocket",
				description: "fast",
				organizationId: "o1",
				organizationName: "Acme",
				createdAt: D,
				relevanceScore: 3,
				repoId: "r1",
				repoOwner: "acme",
				repoName: "rocket",
				repoProvider: "github",
				url: "https://git/1",
			},
		]),
	);
	for (const [who, q, expected] of [
		["member", "acme", ["r1 2"]],
		["member", "fast", ["r1 1"]],
		["member", "acme/rock", ["r1 1"]],
		["owner", "bomb", ["r-hidden 3"]],
		["member", "bomb", []],
		["owner", "theirs", []],
	] as Array<[Who, string, string[]]>)
		expect([q, hits(await repos(who, q))]).toEqual([q, expected]);
	await pg`UPDATE repo SET created_at = '2026-01-02' WHERE id = 'r-hidden'`;
	expect(hits(await repos("owner", "acme"))).toEqual(["r-hidden 2", "r1 2"]);
	expect(hits(await repos("owner", "acme", 1))).toEqual(["r-hidden 2"]);

	for (const [type, name, table, kind] of [
		["issues", "issue", "repo_issue", "I"],
		["pullRequests", "pull_request", "repo_pull_request", "P"],
	]) {
		await pg`INSERT INTO ${pg(table)} (id, repo_id, number, title, body, state, author_login, url, created_at)
			VALUES (${`${kind}1`}, 'r1', 12, 'Comet', NULL, 'open', 'ann', 'u1', '2026-01-01'),
				(${`${kind}2`}, 'r1', 13, 'else', 'comet 12', 'closed', NULL, 'u2', '2026-01-02'),
				(${`${kind}3`}, 'r-hidden', 12, 'comet', NULL, 'open', NULL, 'u3', '2026-01-03'),
				(${`${kind}4`}, 'rx', 12, 'comet', NULL, 'open', NULL, 'u4', '2026-01-04')`;
		const items = (who: Who, q: string, limit?: number) =>
			find(who, q, `&type=${type}`, limit);
		expect(JSON.stringify((await items("member", "comet")).results)).toBe(
			JSON.stringify([
				{
					id: `${kind}1`,
					type: name,
					title: "#12 Comet",
					organizationId: "o1",
					organizationName: "Acme",
					userName: "ann",
					createdAt: D,
					relevanceScore: 3,
					repoId: "r1",
					repoOwner: "acme",
					repoName: "rocket",
					repoProvider: "github",
					itemNumber: 12,
					state: "open",
					url: "u1",
				},
				{
					id: `${kind}2`,
					type: name,
					title: "#13 else",
					description: "comet 12",
					organizationId: "o1",
					organizationName: "Acme",
					createdAt: "2026-01-02T00:00:00.000Z",
					relevanceScore: 2,
					repoId: "r1",
					repoOwner: "acme",
					repoName: "rocket",
					repoProvider: "github",
					itemNumber: 13,
					state: "closed",
					url: "u2",
				},
			]),
		);
		expect(hits(await items("owner", "comet"))).toEqual([
			`${kind}3 3`,
			`${kind}1 3`,
			`${kind}2 2`,
		]);
		expect(hits(await items("member", "#12"))).toEqual([`${kind}1 4`]);
		expect(hits(await items("member", "12"))).toEqual([
			`${kind}1 4`,
			`${kind}2 2`,
		]);
		expect(hits(await items("owner", "comet", 1))).toEqual([`${kind}3 3`]);
		expect(
			(
				await call(
					"owner",
					"GET",
					`/search?organizationId=o1&limit=5&type=${type}&q=3000000000`,
				)
			).status,
		).toBe(500);
	}
	// All kinds at once: the best first, then the newest.
	const all = await find("member", "comet");
	expect(hits(all)).toEqual(
		["P1 3", "I1 3", "t2 3", "x2 2", "P2 2", "I2 2", "x1 2", "x3 1"].sort(
			(a, b) => hits(all).indexOf(a) - hits(all).indexOf(b),
		),
	);
	expect(all.totalCount).toBe(8);
	// Without an organization: those of the person.
	const search = await use("search/controllers/global-search");
	const ids = async (type: string) =>
		(
			(await search({ query: "comet", type, userId: "outsider" })) as Found
		).results.map((r) => r.id);
	expect(await ids("issues")).toEqual(["I4"]);
	expect(await ids("pullRequests")).toEqual(["P4"]);
	expect(await ids("comments")).toEqual(["x5"]);
}, 60_000);

test("P25 a search keeps the best hits, not the newest, when it cuts them off", async () => {
	await pg`UPDATE task SET title = 'comet' WHERE id = 't1'`;
	await pg`UPDATE task SET description = 'comet' WHERE id = 't2'`;
	await pg`UPDATE board SET name = 'Comet' WHERE id = 'b1'`;
	await pg`UPDATE board SET description = 'comet' WHERE id = 'look'`;
	await pg`UPDATE organization SET name = 'Comet' WHERE id = 'o1'`;
	await pg`UPDATE organization SET description = 'comet' WHERE id = 'o2'`;
	await pg`INSERT INTO activity (id, task_id, type, content, created_at)
		VALUES ('x1', 't1', 'comment', 'comet', '2026-01-01'), ('x2', 't1', 'comment', 'else', '2026-01-02')`;
	await pg`INSERT INTO repo (id, organization_id, provider, owner, name, url, created_at)
		VALUES ('r2', 'o1', 'github', 'else', 'comet', 'u', '2026-01-01'), ('r3', 'o1', 'github', 'comet', 'else', 'u', '2026-01-02')`;
	for (const [table, id] of [
		["repo_issue", "i"],
		["repo_pull_request", "p"],
	])
		await pg`INSERT INTO ${pg(table)} (id, repo_id, number, title, body, state, url, created_at)
			VALUES (${`${id}1`}, 'r1', 1, 'comet', NULL, 'open', 'u', '2026-01-01'),
				(${`${id}2`}, 'r1', 2, 'else', 'comet', 'open', 'u', '2026-01-02')`;
	for (const [type, best] of [
		["tasks", "t1 3"],
		["boards", "b1 3"],
		["organizations", "o1 3"],
		["comments", "x1 2"],
		["repositories", "r2 3"],
		["issues", "i1 3"],
		["pullRequests", "p1 3"],
	]) {
		const found = await find("owner", "comet", `&type=${type}`, 1);
		expect([type, hits(found), found.totalCount]).toEqual([type, [best], 1]);
	}
}, 30_000);

/** What the old code let through (P1 has what it refused already). */
test("P21 an agent's key stays in its organization", async () => {
	const at = "/project/p1/milestones";
	const before = await stored();
	for (const [method, path, body] of [
		["GET", at, undefined],
		["POST", at, { name: "n" }],
		["PUT", `${at}/pm2`, { name: "n", rank: 0 }],
		["DELETE", `${at}/pm2`, undefined],
		["PUT", `${at}/pm2/complete`, undefined],
		["PUT", `${at}/pm1/reopen`, undefined],
	] as Array<[string, string, object | undefined]>)
		expect(
			await call("agent-key", method, path, body),
			`${method} ${path}`,
		).toMatchObject({ status: 404, text: "Project not found" });
	expect(await stored()).toEqual(before);
	expect(
		(await call("agent-key", "GET", "/project/p2/milestones")).status,
	).toBe(200);
	expect((await call("key", "GET", at)).status).toBe(200);

	// `owner` is in both organizations; the agent is in one.
	await pg`UPDATE organization SET description = 'comet'`;
	const found = async (who: Caller) =>
		new Set(
			(
				await call(
					who,
					"GET",
					"/search?organizationId=o2&limit=5&type=organizations&q=comet",
				)
			).body.results.map((r: { id: string }) => r.id),
		);
	expect(await found("agent-key")).toEqual(new Set(["o2"]));
	expect(await found("key")).toEqual(new Set(["o1", "o2"]));
}, 30_000);

test("P22 a key with limits writes no update and no table without the scope", async () => {
	const routes: Array<[string, string, object | undefined]> = [
		["POST", "/project/p1/updates", post],
		["PUT", "/project/p1/updates/u1", post],
		["DELETE", "/project/p1/updates/u1", undefined],
		["PUT", `${table}/dt1`, { name: "n" }],
		["POST", `${table}/dt1/fields`, { name: "n" }],
		["PUT", `${table}/dt1/fields/f1`, { name: "n" }],
		["DELETE", `${table}/dt1/fields/f1`, undefined],
		["POST", `${table}/dt1/rows`, {}],
		["PUT", `${table}/dt1/rows/row1/cells/f2`, { value: "v" }],
		["DELETE", `${table}/dt1/rows/row1`, undefined],
		["DELETE", `${table}/dt1`, undefined],
	];
	const before = await stored();
	for (const [method, path, body] of routes)
		expect(
			[path, await call("narrow-key", method, path, body)],
			method,
		).toMatchObject([
			path,
			{ status: 403, text: "Insufficient API key scope" },
		]);
	expect((await call("project-key", "PUT", `${table}/dt1`, {})).status).toBe(
		403,
	);
	expect(await stored()).toEqual(before);
	// With the scope, without limits, and for a person: as before.
	expect(
		(await call("project-key", "POST", "/project/p1/updates", post)).status,
	).toBe(200);
	for (const [method, path, body] of routes)
		expect(
			[path, (await call("key", method, path, body)).status],
			method,
		).toEqual([path, 200]);
	expect(
		(await call("agent-key", "POST", "/project/p2/updates", post)).status,
	).toBe(200);
}, 30_000);

test("P23 the AI chat knows and changes only boards that the caller may", async () => {
	await connect();
	reply = { message: "ok" };
	await chat("pm");
	expect(new Set(context().boards.map((b) => b.id))).toEqual(
		new Set(["b1", "look"]),
	);
	expect(new Set(context().tasks.map((t) => t.boardId))).toEqual(
		new Set(["b1", "look"]),
	);
	await chat("pm", { taskId: "th" });
	expect(context().tasks).toEqual([]);

	await pg`INSERT INTO organization_role (id, organization_id, role, permission, created_at)
		VALUES ('role-all', 'o1', 'all', ${JSON.stringify({
			task: ["create", "read", "update", "assign"],
			label: ["create"],
		})}, now())`;
	await pg`UPDATE organization_member SET role = 'all' WHERE user_id = 'pm'`;
	const before = await stored();
	for (const [task, board] of [
		["th", "hidden"],
		["tl", "look"],
	])
		for (const [action, text] of [
			[{ type: "create_task", boardId: board, title: "n" }, "Board not found"],
			[
				{ type: "assign_task", taskId: task, assigneeId: "pm" },
				"Task not found",
			],
			[{ type: "add_label", taskId: task, labelName: "n" }, "Task not found"],
		] as Array<[object, string]>) {
			reply = { message: "ok", actions: [action] };
			expect([action, await chat("pm")]).toMatchObject([
				action,
				{ status: 404, text },
			]);
		}
	expect(await stored()).toEqual(before);
	reply = {
		message: "ok",
		actions: [{ type: "assign_task", taskId: "t1", assigneeId: "pm" }],
	};
	expect((await chat("pm")).status).toBe(200);
}, 60_000);

test("P24 the instance's AI key goes to the instance's provider only", async () => {
	process.env.AI_API_KEY = "instance-key";
	process.env.AI_API_URL = "http://127.0.0.1:9/v1";
	try {
		reply = { message: "ok" };
		await pg`UPDATE organization SET ai_provider_base_url = ${provider} WHERE id = 'o1'`;
		expect(await chat("member")).toMatchObject({
			status: 503,
			text: "AI is not configured",
		});
		expect(asked).toEqual([]);
		expect(
			(await call("member", "GET", `${ai}/settings`)).body.configured,
		).toBe(false);
		await connect();
		expect((await chat("member")).status).toBe(200);
		expect(asked[0].authorization).toBe("Bearer org-key");
	} finally {
		delete process.env.AI_API_KEY;
		delete process.env.AI_API_URL;
	}
}, 30_000);

test("P26 an organization's AI provider is asked at a public address only", async () => {
	const refused = { status: 502, text: "AI provider request failed" };
	const allow = "KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS";
	reply = { message: "ok" };
	const moved = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => Response.redirect(`${provider}/chat/completions`, 307),
	});
	try {
		await connect();
		delete process.env[allow];
		expect(await chat("member")).toMatchObject(refused);
		expect(asked).toEqual([]);
		// The platform's own provider may be internal.
		process.env.AI_API_URL = provider;
		expect((await chat("member")).status).toBe(200);
		process.env.AI_API_URL = "http://127.0.0.1:9/v1";
		expect(await chat("member")).toMatchObject(refused);
		// So may another one, when the platform's owner allows it.
		process.env[allow] = "true";
		expect((await chat("member")).status).toBe(200);
		expect(asked).toHaveLength(2);
		// It does not send the request on.
		await pg`UPDATE organization SET ai_provider_base_url = ${moved.url.origin} WHERE id = 'o1'`;
		expect(await chat("member")).toMatchObject(refused);
		expect(asked).toHaveLength(2);
	} finally {
		moved.stop(true);
		process.env[allow] = "true";
		delete process.env.AI_API_URL;
	}
}, 30_000);
