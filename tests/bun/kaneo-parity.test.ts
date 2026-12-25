import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { isNative, kaneoNativeHandler } from "../../packages/kaneo/src/http";
import { Access, CurrentUser, DbLive } from "../../packages/kaneo/src/kernel";
import { runParity } from "../../packages/kaneo/test/parity";
import { disposablePostgres } from "../helpers/postgres";

/**
 * Effect-native Kaneo endpoints must be wire-identical to the lifted legacy
 * tree: same status codes and JSON for the same requests, for an instance
 * admin AND a plain org member (whose requests exercise the permission and
 * resource-privilege paths). One disposable PG, Kaneo's own migrations.
 */
const resources: Array<() => Promise<void>> = [];
let nativeBase = "";
let legacyBase = "";
let org = "";
let adminCookie = "";
let memberCookie = "";
let memberId = "";
let pg: Awaited<ReturnType<typeof disposablePostgres>>["sql"];

const ORIGIN = "http://localhost:5273";
const json = { "content-type": "application/json", origin: ORIGIN };
const cookieOf = (res: Response) =>
	res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");

const enter = async (path: string, body: { email: string; name?: string }) => {
	const res = await fetch(`${legacyBase}/api/auth/${path}/email`, {
		method: "POST",
		headers: json,
		body: JSON.stringify({ ...body, password: "ParityPass-12345!" }),
	});
	expect(res.status).toBe(200);
	return cookieOf(res);
};
const signUp = (email: string) =>
	enter("sign-up", { email, name: email.split("@")[0] });

beforeAll(async () => {
	const db = await disposablePostgres();
	resources.push(db.close);
	pg = db.sql;
	// Kaneo stores UTC in `timestamp` columns. A session elsewhere shows a
	// value that was bound as `timestamptz` and shifted on the way in.
	await pg`ALTER DATABASE postgres SET timezone TO 'Asia/Jakarta'`;
	const opts = db.sql.options as unknown as {
		host: string[];
		database: string;
		user: string;
	};
	const url = `postgresql://${opts.user}@localhost/${opts.database}?host=${encodeURIComponent(opts.host[0])}`;
	process.env.DATABASE_URL = url;
	process.env.AUTH_SECRET = "parity-test-secret-0123456789abcdef";
	process.env.KANEO_CLIENT_URL = ORIGIN;
	process.env.KANEO_API_URL = "http://localhost";
	// Hermetic: never inherit registration/login lockdowns from a host .env.
	process.env.DISABLE_REGISTRATION = "false";
	process.env.DISABLE_PASSWORD_REGISTRATION = "false";
	process.env.DISABLE_LOGIN_FORM = "false";
	// The legacy tree is loaded by path so the strict root typecheck never
	// crawls it (it keeps Kaneo's own compiler settings).
	const L = "../../packages/kaneo-legacy/src";
	const legacy = await import(`${L}/index.ts`);
	// Process-global plugin registry: another suite may have booted the legacy
	// tree already in this process. Reset before runStartupTasks() re-registers
	// (NEVR-604 defect 4: duplicate registration throws again, by design).
	const { __resetPluginRegistryForTests } = await import(
		`${L}/plugins/registry.ts`
	);
	__resetPluginRegistryForTests();
	await legacy.runStartupTasks();
	const { resolvePrincipal, domainPorts } = await import(
		`${L}/stellarc-auth.ts`
	);
	const native = kaneoNativeHandler({
		databaseUrl: url,
		resolvePrincipal,
		ports: domainPorts,
	});
	const legacySrv = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (r) => legacy.default.fetch(r),
	});
	const nativeSrv = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		// Native host: Effect handlers for the migrated surface; auth + org
		// creation still flow through the legacy tree (BetterAuth).
		fetch: (r) => (isNative(r) ? native.handler(r) : legacy.default.fetch(r)),
	});
	resources.push(async () => {
		legacySrv.stop(true);
		nativeSrv.stop(true);
		await native.dispose();
		const { getDatabasePool } = await import(`${L}/database/index.ts`);
		await getDatabasePool().end();
		const { closeSql } = await import(`${L}/database/effect-sql.ts`);
		await closeSql();
		const { shutdownScheduler } = await import(`${L}/scheduler/index.ts`);
		shutdownScheduler();
	});
	legacyBase = legacySrv.url.origin;
	nativeBase = nativeSrv.url.origin;

	await signUp("admin@parity.test");
	await db.sql`UPDATE "user" SET role='admin' WHERE email='admin@parity.test'`;
	// Session cookies cache the role: sign in again after promotion.
	adminCookie = await enter("sign-in", { email: "admin@parity.test" });
	const created = await fetch(`${legacyBase}/api/auth/organization/create`, {
		method: "POST",
		headers: { ...json, cookie: adminCookie },
		body: JSON.stringify({ name: "Parity Org", slug: "parity-org" }),
	});
	expect(created.status).toBe(200);
	org = ((await created.json()) as { id: string }).id;
	memberCookie = await signUp("member@parity.test");
	const [member] =
		await db.sql`SELECT id FROM "user" WHERE email='member@parity.test'`;
	memberId = member.id;
	await db.sql`INSERT INTO organization_member(id, organization_id, user_id, role, joined_at)
    VALUES ('m-parity', ${org}, ${member.id}, 'member', now())`;
	// A board the member can see, so lists are non-trivial.
	const board = await fetch(`${legacyBase}/api/board`, {
		method: "POST",
		headers: { ...json, cookie: adminCookie },
		body: JSON.stringify({
			name: "Seed",
			organizationId: org,
			icon: "Layout",
			slug: "seed",
		}),
	});
	expect(board.status).toBe(200);
}, 120_000);

afterAll(async () => {
	while (resources.length) await resources.pop()?.();
});

test("K1 board + column + label endpoints: native ≡ legacy for an instance admin", async () => {
	const rows = await runParity(nativeBase, legacyBase, adminCookie, org);
	expect(rows.filter((r) => !r.ok)).toEqual([]);
	expect(rows.length).toBe(48);
}, 60_000);

test("K2 board + column + label endpoints: native ≡ legacy for a plain member (permission paths)", async () => {
	const rows = await runParity(nativeBase, legacyBase, memberCookie, org);
	expect(rows.filter((r) => !r.ok)).toEqual([]);
	// members are denied board mutation: the denials themselves must match
	expect(rows.find((r) => r.name === "delete board")?.native).toBe(403);
	expect(rows.find((r) => r.name === "list foreign org")?.native).toBe(403);
}, 60_000);

test("K3 native label writes still reach board WebSocket subscribers via the shared bus", async () => {
	const h = { ...json, cookie: adminCookie };
	const boards = (await (
		await fetch(`${nativeBase}/api/board?organizationId=${org}`, { headers: h })
	).json()) as Array<{ id: string }>;
	const boardId = boards[0].id;
	const task = (await (
		await fetch(`${nativeBase}/api/task/${boardId}`, {
			method: "POST",
			headers: h,
			body: JSON.stringify({
				title: "ws host",
				description: "",
				status: "to-do",
				priority: "low",
				userId: "",
			}),
		})
	).json()) as { id: string };
	const { addConnection, removeConnection } = await import(
		`${"../../packages/kaneo-legacy/src"}/ws/index.ts`
	);
	const got: string[] = [];
	const conn = addConnection(
		boardId,
		{ send: (m: string) => got.push(JSON.parse(m).type) },
		"observer",
		"observer:w",
	);
	try {
		const label = await fetch(`${nativeBase}/api/label`, {
			method: "POST",
			headers: h,
			body: JSON.stringify({
				name: "ws-label",
				color: "#123",
				organizationId: org,
				taskId: task.id,
			}),
		});
		expect(label.status).toBe(200);
		// WS fan-out is batched per board; give the flush a moment.
		for (let i = 0; i < 40 && !got.includes("TASK_LABEL_UPDATED"); i++)
			await Bun.sleep(50);
		expect(got).toContain("TASK_LABEL_UPDATED");
	} finally {
		removeConnection(boardId, conn);
	}
}, 30_000);

/** The privilege a plain member must end up with on each board of `org`. */
const MEMBER_ACCESS = {
	"b-open": "edit",
	"b-archived": "edit",
	"b-none": "none",
	"b-view": "view",
	"b-edit": "edit",
	// Granted to the parent of the member's team.
	"b-team": "edit",
	// An explicit grant also takes away: without it this board is "manage".
	"b-team-less": "view",
	"b-user": "view",
	// Granted to the 12th and the 13th team up from the member's: 12 count.
	"b-depth-12": "edit",
	"b-depth-13": "none",
	// Granted to a team of others, to somebody else, for another kind of resource, by another org.
	"b-other-team": "none",
	"b-other-user": "none",
	"b-other-type": "none",
	"b-other-org": "none",
} as const;

const seedAccess = async () => {
	const baseline: Record<string, string> = {
		"b-view": "view",
		"b-edit": "edit",
		"b-open": "",
		"b-team-less": "",
		"b-archived": "",
	};
	await pg`INSERT INTO organization (id, name, slug, created_at, default_resource_privilege)
		VALUES ('org-2', 'Two', 'two', now(), 'view')`;
	for (const id of Object.keys(MEMBER_ACCESS))
		await pg`INSERT INTO board (id, name, slug, organization_id, org_privilege, archived_at)
			VALUES (${id}, ${id}, ${id}, ${org}, ${id in baseline ? baseline[id] || null : "none"},
				${id === "b-archived" ? "2026-01-02 03:04:05.678901" : null}::timestamp)`;
	await pg`INSERT INTO board (id, name, slug, organization_id) VALUES ('c-open', 'c', 'c', 'org-2')`;
	await pg`INSERT INTO "column" (id, board_id, name, slug, position)
		VALUES ('col-1', 'b-open', 'One', 'one', 0), ('col-2', 'b-open', 'Two', 'two', 1),
			('col-c', 'c-open', 'C', 'c', 0)`;
	await pg`INSERT INTO task (id, board_id, title, number, status, column_id, assignee_id,
			description_history, start_date, due_date, archived_at)
		VALUES ('t-1', 'b-open', 'one', 1, 'done', 'col-1', ${memberId},
				'[{"content":"was","editedAt":"2026-01-01T00:00:00.000Z","userId":"u"}]',
				'2026-02-01 00:00:00.123456', '2026-02-03 04:05:06', NULL),
			('t-2', 'b-open', 'two', 2, 'to-do', NULL, NULL, '[]', NULL, '2026-02-02 00:00:00', NULL),
			('t-3', 'b-open', 'three', 3, 'to-do', NULL, NULL, '[]', NULL, '2020-01-01 00:00:00', now()),
			('t-v', 'b-view', 'v', 1, 'to-do', NULL, NULL, '[]', NULL, NULL, NULL),
			('t-c', 'c-open', 'c', 1, 'to-do', NULL, NULL, '[]', NULL, NULL, NULL)`;
	await pg`INSERT INTO team (id, name, organization_id, parent_team_id, created_at)
		VALUES ('team-parent', 'P', ${org}, NULL, now()), ('team-child', 'C', ${org}, 'team-parent', now()),
			('team-other', 'O', ${org}, NULL, now())`;
	await pg`INSERT INTO team_member (id, team_id, user_id) VALUES ('tm', 'team-child', ${memberId})`;
	for (let up = 13; up >= 1; up--)
		await pg`INSERT INTO team (id, name, organization_id, parent_team_id, created_at)
			VALUES (${`up-${up}`}, ${`U${up}`}, ${org}, ${up === 13 ? null : `up-${up + 1}`}, now())`;
	await pg`INSERT INTO team_member (id, team_id, user_id) VALUES ('tm-up', 'up-1', ${memberId})`;
	const [admin] =
		await pg`SELECT id FROM "user" WHERE email = 'admin@parity.test'`;
	await pg`INSERT INTO team_member (id, team_id, user_id) VALUES ('tm-o', 'team-other', ${admin.id})`;
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, team_id, privilege)
		VALUES ('g1', ${org}, 'board', 'b-team', NULL, 'team-parent', 'edit'),
			('g6', ${org}, 'board', 'b-team-less', NULL, 'team-child', 'view'),
			('g7', ${org}, 'board', 'b-other-team', NULL, 'team-other', 'manage'),
			('g8', ${org}, 'board', 'b-depth-12', NULL, 'up-12', 'edit'),
			('g9', ${org}, 'board', 'b-depth-13', NULL, 'up-13', 'edit'),
			('g2', ${org}, 'board', 'b-user', ${memberId}, NULL, 'view'),
			('g3', ${org}, 'board', 'b-other-user', ${admin.id}, NULL, 'manage'),
			('g4', ${org}, 'repo', 'b-other-type', ${memberId}, NULL, 'manage'),
			('g5', 'org-2', 'board', 'b-other-org', ${memberId}, NULL, 'manage')`;
	// Roles of the member's org that would allow more, and the same role in
	// another org: neither is the member's.
	await pg`DELETE FROM organization_role WHERE role = 'member'`;
	const all = JSON.stringify({ board: ["create", "update", "delete"] });
	await pg`INSERT INTO organization_role (id, organization_id, role, permission)
		VALUES ('r1', ${org}, 'lead', ${all}), ('r2', 'org-2', 'member', ${all})`;
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		VALUES ('l-org', 'same', '#1', NULL, ${org}), ('l-task', 'same', '#1', 't-1', ${org}),
			('l-other', 'same', '#1', 't-c', 'org-2'), ('l-name', 'else', '#1', 't-1', ${org})`;
};

test("K4 every board, by privilege: native and legacy give the same bytes", async () => {
	await seedAccess();
	const ask = async (
		base: string,
		cookie: string,
		path: string,
		body?: object,
	) => {
		const res = await fetch(base + path, {
			method: body ? "PUT" : "GET",
			headers: { ...json, cookie },
			body: body && JSON.stringify(body),
		});
		const text = await res.text();
		return { status: res.status, text: res.ok ? text : "" };
	};
	const same = async (cookie: string, path: string, body?: object) => {
		const native = await ask(nativeBase, cookie, path, body);
		expect([path, native]).toEqual([
			path,
			await ask(legacyBase, cookie, path, body),
		]);
		return native;
	};
	const board = (id: string) => ({
		name: id,
		icon: "Box",
		slug: id,
		description: "",
		isPublic: false,
	});
	for (const [id, access] of Object.entries(MEMBER_ACCESS)) {
		const seen = access === "none" ? 404 : 200;
		expect((await same(memberCookie, `/api/board/${id}`)).status).toBe(seen);
		expect((await same(memberCookie, `/api/column/${id}`)).status).toBe(seen);
		// A member may never update a board; who may not edit it is not told
		// that it exists.
		expect(
			(await same(memberCookie, `/api/board/${id}`, board(id))).status,
			id,
		).toBe(access === "edit" ? 403 : 404);
		expect((await same(adminCookie, `/api/board/${id}`)).status).toBe(200);
		expect(
			(await same(adminCookie, `/api/board/${id}`, board(id))).status,
		).toBe(200);
	}
	const visible = async (query: string) =>
		(
			JSON.parse(
				(await same(memberCookie, `/api/board?organizationId=${org}${query}`))
					.text,
			) as Array<{ id: string }>
		)
			.map((b) => b.id)
			.filter((id) => id.startsWith("b-"))
			.sort();
	expect(await visible("")).toEqual([
		"b-depth-12",
		"b-edit",
		"b-open",
		"b-team",
		"b-team-less",
		"b-user",
		"b-view",
	]);
	expect(await visible("&includeArchived=true")).toContain("b-archived");
	expect(await visible("&teamId=team-parent")).toEqual([
		"b-edit",
		"b-open",
		"b-team",
		"b-view",
	]);
	expect(await visible("&teamId=team-child")).toEqual([
		"b-edit",
		"b-open",
		"b-team-less",
		"b-view",
	]);
	for (const cookie of [adminCookie, memberCookie]) {
		await same(cookie, `/api/board?organizationId=${org}&includeArchived=true`);
		await same(cookie, `/api/board?organizationId=${org}&teamId=team-child`);
		await same(cookie, "/api/label/task/t-1");
		await same(cookie, `/api/label/organization/${org}`);
		await same(cookie, "/api/label/l-task");
	}
	// Another org's member gets nothing here, whatever they are over there.
	for (const path of [
		"/api/board?organizationId=org-2",
		"/api/board/c-open",
		"/api/column/c-open",
		"/api/label/task/t-c",
		"/api/label/organization/org-2",
		"/api/label/l-other",
	])
		expect((await same(memberCookie, path)).status, path).toBe(403);
	const open = JSON.parse(
		(await same(memberCookie, "/api/board/b-open")).text,
	) as { tasks: Array<Record<string, unknown>> };
	expect(open.tasks).toHaveLength(3);
	expect(open.tasks[0]).toMatchObject({
		descriptionHistory: [
			{ content: "was", editedAt: "2026-01-01T00:00:00.000Z", userId: "u" },
		],
		startDate: "2026-02-01T00:00:00.123Z",
		dueDate: "2026-02-03T04:05:06.000Z",
	});
}, 60_000);

test("K5 Access asks the database: the key, the org, the role", async () => {
	await pg`INSERT INTO apikey (id, name, key, enabled, reference_id, created_at, updated_at)
		VALUES ('key-on', 'on', 'x', true, ${memberId}, now(), now()),
			('key-off', 'off', 'y', false, ${memberId}, now(), now())`;
	const opts = pg.options as unknown as { host: string[] };
	const url = `postgresql://stellarc_owner@localhost/postgres?host=${encodeURIComponent(opts.host[0])}`;
	const as = (
		check: (
			access: typeof Access.Service,
		) => Effect.Effect<unknown, unknown, CurrentUser>,
		key: string | null = null,
		userRole: string | null = null,
	) =>
		Effect.runPromiseExit(
			Effect.flatMap(Access, check).pipe(
				Effect.provideService(CurrentUser, {
					userId: memberId,
					userRole,
					apiKey: key ? { id: key, permissions: null, metadata: null } : null,
				}),
				Effect.provide(Access.layer),
				Effect.provide(DbLive(url)),
			),
		).then(Exit.isSuccess);
	expect(await as((a) => a.requireMember(org), "key-on")).toBe(true);
	expect(await as((a) => a.requireMember(org), "key-off")).toBe(false);
	expect(await as((a) => a.requireMember(org), "key-gone")).toBe(false);
	// Also for an instance admin: a switched-off key is nobody's.
	expect(await as((a) => a.requireMember(org), "key-off", "admin")).toBe(false);
	expect(await as((a) => a.requireMember("org-2"))).toBe(false);
	const update = { board: ["update"] };
	expect(await as((a) => a.requirePermission(org, update))).toBe(false);
	expect(await as((a) => a.requirePermission("org-2", update))).toBe(false);
	await pg`UPDATE organization_member SET role = 'lead' WHERE id = 'm-parity'`;
	expect(await as((a) => a.requirePermission(org, update))).toBe(true);
	await pg`UPDATE organization_member SET role = 'member' WHERE id = 'm-parity'`;
	// The baseline is the board's own org's: "view" there, "manage" here.
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-2', 'org-2', ${memberId}, 'member', now())`;
	for (const base of [nativeBase, legacyBase]) {
		const board = (method: string, body?: object) =>
			fetch(`${base}/api/board/c-open`, {
				method,
				headers: { ...json, cookie: memberCookie },
				body: body && JSON.stringify(body),
			}).then((res) => res.status);
		expect(await board("GET")).toBe(200);
		expect(
			await board("PUT", {
				name: "c",
				icon: "Box",
				slug: "c",
				description: "",
				isPublic: false,
			}),
		).toBe(404);
	}
	await pg`DELETE FROM organization_member WHERE id = 'm-2'`;
}, 30_000);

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

test("K6 native writes: UTC whatever the session's zone, all or nothing, in their own org", async () => {
	const call = async (method: string, path: string, body?: object) => {
		const res = await fetch(nativeBase + path, {
			method,
			headers: { ...json, cookie: adminCookie },
			body: body && JSON.stringify(body),
		});
		return { status: res.status, body: await res.json() };
	};
	const archived = await call("PUT", "/api/board/b-open/archive");
	expect(
		Math.abs(Date.parse(archived.body.archivedAt) - Date.now()),
	).toBeLessThan(60_000);
	expect(await age("board", "archived_at", "b-open")).toBeLessThan(60);

	await call("PUT", "/api/column/col-1", { name: "Uno" });
	expect(await age("column", "updated_at", "col-1")).toBeLessThan(60);

	// The second column is another board's: the first change is undone.
	const reorder = await call("PUT", "/api/column/reorder/b-open", {
		columns: [
			{ id: "col-2", position: 7 },
			{ id: "col-c", position: 8 },
		],
	});
	expect(reorder.status).toBe(400);
	expect(
		await pg`SELECT id, position FROM "column" WHERE id IN ('col-2', 'col-c') ORDER BY id`,
	).toEqual([
		{ id: "col-2", position: 1 },
		{ id: "col-c", position: 0 },
	] as never);

	// A board and its columns: the last column fails, so there is no board.
	await pg`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`;
	await pg`CREATE TRIGGER refuse BEFORE INSERT ON "column"
		FOR EACH ROW WHEN (NEW.slug = 'done') EXECUTE FUNCTION refuse()`;
	const half = await call("POST", "/api/board", {
		name: "half",
		organizationId: org,
		icon: "Box",
		slug: "half",
	});
	await pg`DROP TRIGGER refuse ON "column"`;
	expect(half.status).toBe(500);
	expect(await pg`SELECT 1 FROM board WHERE slug = 'half'`).toHaveLength(0);

	const labels = async () =>
		(await pg`SELECT id, name FROM label WHERE id LIKE 'l-%' ORDER BY id`).map(
			(l) => `${l.id}=${l.name}`,
		);
	const untouched = await labels();
	// The label on the task may not take a name that the task has already.
	const taken = await call("PUT", "/api/label/l-org", {
		name: "else",
		color: "#2",
	});
	expect(taken.status).toBe(500);
	expect(await labels()).toEqual(untouched);
	await call("PUT", "/api/label/l-org", { name: "renamed", color: "#2" });
	expect(await labels()).toEqual([
		"l-name=else",
		"l-org=renamed",
		"l-other=same",
		"l-task=renamed",
	]);
	expect(await age("label", "updated_at", "l-task")).toBeLessThan(60);
	await pg`UPDATE label SET name = 'renamed' WHERE id = 'l-other'`;
	const { addConnection, removeConnection } = await import(
		`${"../../packages/kaneo-legacy/src"}/ws/index.ts`
	);
	const told: string[] = [];
	const watch = ["b-open", "c-open"].map((id) => ({
		id,
		conn: addConnection(
			id,
			{ send: (m: string) => told.push(`${id} ${JSON.parse(m).type}`) },
			"o",
			`o:${id}`,
		),
	}));
	await call("DELETE", "/api/label/l-org");
	for (
		let i = 0;
		i < 40 && !told.some((t) => t.endsWith("TASK_LABEL_UPDATED"));
		i++
	)
		await Bun.sleep(50);
	await Bun.sleep(200);
	for (const { id, conn } of watch) removeConnection(id, conn);
	const changed = told.filter((t) => t.endsWith("TASK_LABEL_UPDATED"));
	expect([...new Set(changed)]).toEqual(["b-open TASK_LABEL_UPDATED"]);
	expect(await labels()).toEqual(["l-name=else", "l-other=renamed"]);
}, 30_000);

test("K7 legacy time entries: the same answers as before their queries were converted", async () => {
	const call = async (
		method: string,
		path: string,
		body?: object,
		cookie = adminCookie,
	) => {
		const res = await fetch(`${legacyBase}/api/time-entry${path}`, {
			method,
			headers: { ...json, cookie },
			body: body && JSON.stringify(body),
		});
		const text = await res.text();
		return { status: res.status, text, body: res.ok ? JSON.parse(text) : text };
	};
	const running = await call("POST", "", {
		taskId: "t-1",
		startTime: "2026-03-01T10:00:00.123+02:00",
	});
	expect(running.status).toBe(200);
	const id = running.body.id;
	expect(Object.keys(running.body)).toEqual([
		"id",
		"taskId",
		"userId",
		"description",
		"startTime",
		"endTime",
		"duration",
		"createdAt",
		"updatedAt",
	]);
	expect(running.body).toMatchObject({
		taskId: "t-1",
		description: "",
		startTime: "2026-03-01T08:00:00.123Z",
		endTime: null,
		duration: 0,
	});
	expect(
		(
			await pg`SELECT start_time::text AS at FROM time_entry WHERE id = ${id}`
		)[0].at,
	).toBe("2026-03-01 08:00:00.123");
	expect((await call("GET", `/${id}`)).text).toBe(running.text);

	const early = await call("POST", "", {
		taskId: "t-1",
		startTime: "2026-02-01T00:00:00Z",
		endTime: "2026-02-01T01:00:00Z",
		description: "early",
	});
	expect(early.body.endTime).toBe("2026-02-01T01:00:00.000Z");
	const list = await call("GET", "/task/t-1");
	expect(
		list.body.map((e: Record<string, unknown>) => [e.id, e.userName]),
	).toEqual([
		[early.body.id, "admin"],
		[id, "admin"],
	]);
	expect(Object.keys(list.body[0]).slice(0, 5)).toEqual([
		"id",
		"taskId",
		"userId",
		"userName",
		"description",
	]);
	// Whose user is gone stays in the list, without a name.
	await pg`UPDATE time_entry SET user_id = NULL WHERE id = ${early.body.id}`;
	expect((await call("GET", "/task/t-1")).body[0]).toMatchObject({
		userId: null,
		userName: null,
	});

	const stopped = await call("PUT", `/${id}`, {
		startTime: "2026-03-01T08:00:00Z",
		endTime: "2026-03-01T08:01:30.900Z",
		description: "done",
	});
	expect(stopped.body).toMatchObject({
		endTime: "2026-03-01T08:01:30.900Z",
		duration: 90,
		description: "done",
	});
	expect(await age("time_entry", "updated_at", id)).toBeLessThan(60);
	// Without an end or a description, both stay.
	const moved = await call("PUT", `/${id}`, {
		startTime: "2026-03-01T08:01:00Z",
	});
	expect(moved.body).toMatchObject({
		endTime: "2026-03-01T08:01:30.900Z",
		duration: 30,
		description: "done",
	});
	expect(
		(await call("PUT", `/${id}`, { startTime: "2026-03-02T00:00:00Z" })).status,
	).toBe(400);
	expect(
		(await call("PUT", `/${id}`, { startTime: "not a date" })).status,
	).toBe(500);
	// Years that PostgreSQL does not read from text are refused, not stored.
	for (const startTime of [
		"+012026-03-01T00:00:00Z",
		"-000044-03-15T00:00:00Z",
	]) {
		expect((await call("POST", "", { taskId: "t-1", startTime })).status).toBe(
			500,
		);
		expect(
			(await call("PUT", `/${id}`, { startTime, endTime: startTime })).status,
		).toBe(500);
	}
	expect((await call("GET", "/task/t-1")).body).toHaveLength(2);
	expect((await call("GET", "/nope")).status).toBe(400);
	await pg`INSERT INTO time_entry (id, task_id, start_time) VALUES ('te-c', 't-c', now())`;
	expect((await call("GET", "/te-c", undefined, memberCookie)).status).toBe(
		403,
	);
}, 30_000);

test("K8 runSql: one transaction for one Effect, and the caller gets the error itself", async () => {
	const { runSql, closeSql } = (await import(
		`${"../../packages/kaneo-legacy/src"}/database/effect-sql.ts`
	)) as {
		runSql: <A, E>(effect: Effect.Effect<A, E, SqlClient>) => Promise<A>;
		closeSql: () => Promise<void>;
	};
	const rename = (name: string, after: Effect.Effect<unknown, unknown>) =>
		runSql(
			Effect.flatMap(SqlClient, (sql) =>
				sql.withTransaction(
					Effect.gen(function* () {
						const one = yield* sql`SELECT pg_backend_pid() AS pid`;
						yield* sql`UPDATE board SET name = ${name} WHERE id = 'b-view'`;
						const two = yield* sql`SELECT pg_backend_pid() AS pid`;
						yield* after;
						return one[0].pid === two[0].pid;
					}),
				),
			),
		);
	const name = async () =>
		(await pg`SELECT name FROM board WHERE id = 'b-view'`)[0].name;
	expect(await rename("kept", Effect.void)).toBe(true);
	expect(await name()).toBe("kept");
	const refusal = new Error("refused");
	await expect(rename("lost", Effect.fail(refusal))).rejects.toBe(refusal);
	await expect(rename("lost", Effect.die(refusal))).rejects.toBe(refusal);
	expect(await name()).toBe("kept");

	const open = async () =>
		Number(
			(
				await pg`SELECT count(*) AS n FROM pg_stat_activity
					WHERE application_name = 'stellarc-kaneo-legacy'`
			)[0].n,
		);
	expect(await open()).toBeGreaterThan(0);
	await closeSql();
	for (let i = 0; i < 40 && (await open()); i++) await Bun.sleep(50);
	expect(await open()).toBe(0);
	expect(await rename("again", Effect.void)).toBe(true);
}, 30_000);

test("K9 an account cannot delete itself: the route answers 404 and the user stays", async () => {
	// Deleting takes a check that nobody else depends on the account (last owner
	// of an organization). There is none, so the route has to stay off.
	const count = async () =>
		(await pg`SELECT id FROM "user" WHERE id = ${memberId}`).length;
	expect(await count()).toBe(1);
	const res = await fetch(`${nativeBase}/api/auth/delete-user`, {
		method: "POST",
		headers: { ...json, cookie: memberCookie },
		body: "{}",
	});
	expect(res.status).toBe(404);
	expect(await count()).toBe(1);
}, 30_000);

test("K10 an instance admin who is one no more has no access left, whatever the session cookie caches", async () => {
	// Not a member of org-2: only the instance role opens its board.
	const read = (base: string) =>
		fetch(`${base}/api/board/c-open`, {
			headers: { cookie: adminCookie },
		}).then((res) => res.status);
	const role = (to: string) =>
		pg`UPDATE "user" SET role = ${to} WHERE email = 'admin@parity.test'`;
	expect(await read(nativeBase)).toBe(200);
	await role("user");
	expect(await read(legacyBase)).toBe(403);
	expect(await read(nativeBase)).toBe(403);
	await role("admin");
}, 30_000);

test("K11 a database connection that is lost between two queries of a transaction fails only that transaction", async () => {
	const { getDatabasePool } = await import(
		`${"../../packages/kaneo-legacy/src"}/database/index.ts`
	);
	// Unheard, the loss is an uncaught error: it ends the server.
	const client = await getDatabasePool().connect();
	const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
	await pg`SELECT pg_terminate_backend(${rows[0].pid})`;
	await Bun.sleep(200);
	await expect(client.query("SELECT 1")).rejects.toThrow();
	client.release(true);
	expect((await getDatabasePool().query("SELECT 1 AS n")).rows[0].n).toBe(1);
}, 30_000);

test("K12 native ≡ legacy: a label needs its task's board, a default assignee the organization", async () => {
	await pg`INSERT INTO board (id, name, slug, organization_id, org_privilege)
		VALUES ('k-look', 'look', 'k-look', ${org}, 'view'), ('k-hidden', 'hidden', 'k-hidden', ${org}, 'none'),
			('k-open', 'open', 'k-open', ${org}, 'edit')`;
	await pg`INSERT INTO task (id, board_id, title, number, status)
		VALUES ('k-tl', 'k-look', 'l', 1, 'to-do'), ('k-th', 'k-hidden', 'h', 1, 'to-do'), ('k-to', 'k-open', 'o', 1, 'to-do')`;
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		VALUES ('k-ll', 'l', '#1', 'k-tl', ${org}), ('k-lh', 'h', '#1', 'k-th', ${org}), ('k-lo', 'o', '#1', NULL, ${org})`;
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('k-org', 'K', 'k-org', now())`;
	await pg`INSERT INTO team (id, name, organization_id, created_at) VALUES ('k-team', 'T', 'k-org', now())`;
	const answers = (
		cookie: string,
		method: string,
		path: string,
		body?: object,
	) =>
		Promise.all(
			[nativeBase, legacyBase].map(async (base) => {
				const res = await fetch(`${base}/api${path}`, {
					method,
					headers: { ...json, cookie },
					body: body && JSON.stringify(body),
				});
				return [res.status, (await res.text()).includes("not")];
			}),
		);
	const rows = () =>
		pg`SELECT id, name, color, task_id FROM label WHERE organization_id = ${org} ORDER BY id`;
	const before = await rows();
	for (const [task, label] of [
		["k-tl", "k-ll"],
		["k-th", "k-lh"],
	])
		for (const [method, path, body] of [
			[
				"POST",
				"/label",
				{ name: "n", color: "#2", organizationId: org, taskId: task },
			],
			["PUT", "/label/k-lo/task", { taskId: task }],
			["PUT", `/label/${label}/task`, { taskId: "k-to" }],
			["DELETE", `/label/${label}/task`, undefined],
			["PUT", `/label/${label}`, { name: "n", color: "#2" }],
			["DELETE", `/label/${label}`, undefined],
		] as const)
			expect(
				[method, path, await answers(memberCookie, method, path, body)],
				task,
			).toEqual([
				method,
				path,
				[
					[404, true],
					[404, true],
				],
			]);
	expect(await rows()).toEqual(before);
	const [stranger] =
		await pg`INSERT INTO "user" (id, name, email, email_verified)
		VALUES ('k-stranger', 'S', 'stranger@parity.test', true) RETURNING id`;
	const settings = {
		name: "open",
		icon: "Box",
		slug: "k-open",
		description: "",
		isPublic: false,
	};
	for (const target of [
		{ defaultAssigneeId: stranger.id },
		{ defaultAssigneeTeamId: "k-team" },
	])
		expect(
			await answers(adminCookie, "PUT", "/board/k-open", {
				...settings,
				...target,
			}),
		).toEqual([
			[400, true],
			[400, true],
		]);
	const [open] =
		await pg`SELECT default_assignee_id, default_assignee_team_id FROM board WHERE id = 'k-open'`;
	expect(Object.values(open)).toEqual([null, null]);
	// Who may, still may.
	expect(
		await answers(adminCookie, "PUT", "/board/k-open", {
			...settings,
			defaultAssigneeId: memberId,
		}),
	).toEqual([
		[200, false],
		[200, false],
	]);
	const change = { name: "h2", color: "#2" };
	expect(await answers(adminCookie, "PUT", "/label/k-lh", change)).toEqual([
		[200, false],
		[200, false],
	]);
	// An organization's label takes along only what its caller may edit.
	expect(await answers(memberCookie, "GET", "/label/k-lh")).toEqual([
		[404, true],
		[404, true],
	]);
	for (const base of [nativeBase, legacyBase]) {
		await pg`DELETE FROM label WHERE organization_id = ${org}`;
		await pg`INSERT INTO label (id, name, color, task_id, organization_id) VALUES
			('k-1', 'all', '#1', NULL, ${org}), ('k-2', 'all', '#1', 'k-to', ${org}),
			('k-3', 'all', '#1', 'k-tl', ${org}), ('k-4', 'all', '#1', 'k-th', ${org})`;
		const ask = (method: string, path: string, body?: object) =>
			fetch(`${base}/api/label/${path}`, {
				method,
				headers: { ...json, cookie: memberCookie },
				body: body && JSON.stringify(body),
			});
		const seen = await (await ask("GET", `organization/${org}`)).json();
		expect(seen.map((l: { id: string }) => l.id).sort()).toEqual([
			"k-1",
			"k-2",
			"k-3",
		]);
		await ask("PUT", "k-1", { name: "both", color: "#2" });
		expect((await rows()).map((l) => `${l.id} ${l.name}`)).toEqual([
			"k-1 both",
			"k-2 both",
			"k-3 all",
			"k-4 all",
		]);
		await pg`UPDATE label SET name = 'both' WHERE organization_id = ${org}`;
		expect((await ask("DELETE", "k-1")).status, base).toBe(200);
		expect((await rows()).map((l) => l.id)).toEqual(["k-3", "k-4"]);

		// Each board has its own grant. A label goes with its copies or stays.
		await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, privilege) VALUES
			('k-g1', ${org}, 'board', 'k-look', ${memberId}, 'edit'), ('k-g2', ${org}, 'board', 'k-hidden', ${memberId}, 'view')`;
		await pg`INSERT INTO label (id, name, color, organization_id) VALUES ('k-1', 'both', '#1', ${org})`;
		await pg.unsafe(`CREATE FUNCTION k_no() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$;
			CREATE TRIGGER k_no BEFORE DELETE ON label FOR EACH ROW WHEN (OLD.id = 'k-3') EXECUTE FUNCTION k_no()`);
		expect((await ask("DELETE", "k-1")).status, base).toBe(500);
		expect((await rows()).map((l) => l.id)).toEqual(["k-1", "k-3", "k-4"]);
		await pg.unsafe("DROP TRIGGER k_no ON label; DROP FUNCTION k_no()");
		expect((await ask("DELETE", "k-1")).status, base).toBe(200);
		expect((await rows()).map((l) => l.id)).toEqual(["k-4"]);
		await pg`DELETE FROM resource_grant WHERE id IN ('k-g1', 'k-g2')`;
	}

	// More copies than a query has room for parameters.
	await pg`INSERT INTO task (id, board_id, title, number, status)
		SELECT 'k-many-' || n, 'k-open', 'm', n + 10, 'to-do' FROM generate_series(1, 66000) n`;
	await pg`INSERT INTO label (id, name, color, task_id, organization_id)
		SELECT 'k-many-' || n, 'many', '#1', 'k-many-' || n, ${org} FROM generate_series(1, 66000) n`;
	await pg`INSERT INTO label (id, name, color, organization_id) VALUES ('k-1', 'many', '#1', ${org})`;
	for (const [base, name] of [
		[nativeBase, "more"],
		[legacyBase, "most"],
	]) {
		const res = await fetch(`${base}/api/label/k-1`, {
			method: "PUT",
			headers: { ...json, cookie: memberCookie },
			body: JSON.stringify({ name, color: "#2" }),
		});
		expect(res.status, base).toBe(200);
		expect(
			await pg`SELECT 1 FROM label WHERE organization_id = ${org} AND name = ${name}`,
		).toHaveLength(66_001);
	}
	await pg`DELETE FROM task WHERE id LIKE 'k-many-%'`;
}, 60_000);
