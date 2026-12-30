import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { type Context, Hono } from "hono";
import { disposablePostgres } from "../helpers/postgres";

/**
 * Who may see and change what in the old Kaneo tree, and people's accounts.
 * Written against the Drizzle queries and kept through their conversion to
 * plain SQL (ADR 0022): status, body bytes, stored rows, and every refusal.
 *
 * People and sessions are inserted with SQL: the tree's sign-up limit is shared
 * by every file of the test process.
 */
const L = "../../packages/kaneo-legacy/src";
const ORIGIN = "http://localhost:5273";
const AT = "2026-01-02 03:04:05.678";
const AT_JSON = "2026-01-02T03:04:05.678Z";
const resources: Array<() => Promise<void> | void> = [];
let pg: Awaited<ReturnType<typeof disposablePostgres>>["sql"];
let api: (request: Request) => Promise<Response>;

const sha = (key: string) =>
	createHash("sha256").update(key).digest("base64url");
const load = (path: string) => import(`${L}/${path}`);

/** Sets variables for the whole file and puts back what was there. */
const env = (values: Record<string, string | undefined>) => {
	const before = Object.fromEntries(
		Object.keys(values).map((name) => [name, process.env[name]]),
	);
	const set = (all: Record<string, string | undefined>) => {
		for (const [name, value] of Object.entries(all))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	};
	set(values);
	return () => set(before);
};

const ask = async (
	who: string | null,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
) => {
	const res = await api(
		new Request(`http://localhost/api${path}`, {
			method,
			headers: {
				origin: ORIGIN,
				...(who ? { authorization: `Bearer tok-${who}` } : {}),
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...headers,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);
	return { status: res.status, text: await res.text(), headers: res.headers };
};
const get = (who: string | null, path: string) => ask(who, "GET", path);

/** Seconds between a stored UTC `timestamp` and now: hours, if it was shifted.
 * Not a number when there is none, which is less than nothing. */
const age = async (table: string, column: string, id: string, key = "id") => {
	const [{ s }] =
		await pg`SELECT extract(epoch FROM (now() AT TIME ZONE 'UTC') - ${pg(column)}) AS s
			FROM ${pg(table)} WHERE ${pg(key)} = ${id}`;
	return s === null ? Number.NaN : Math.abs(Number(s));
};
/** `hours` from now, as the UTC text that Kaneo stores. */
const inHours = (hours: number) =>
	new Date(Date.now() + hours * 3_600_000).toISOString().replace("Z", "");

/** Refuses the matching change of a row, to see what the rest of it leaves. */
const refusing = async (
	event: string,
	table: string,
	when: string,
	run: () => Promise<void>,
) => {
	await pg.unsafe(
		`CREATE TRIGGER refuse BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION refuse()`,
	);
	try {
		await run();
	} finally {
		await pg.unsafe(`DROP TRIGGER refuse ON ${table}`);
	}
};

const PEOPLE: Array<[string, string | null]> = [
	["owner", null],
	["admin", "user"],
	["member", "user"],
	["viewer", "user"],
	["other", "user"],
	["nobody", "user"],
	["inst", "admin"],
];

const seed = async () => {
	for (const [id, role] of PEOPLE) {
		await pg`INSERT INTO "user" (id, name, email, email_verified, image, role, created_at, updated_at)
			VALUES (${id}, ${`Name ${id}`}, ${`${id}@sql1.test`}, true, ${id === "owner" ? "pic" : null}, ${role}, ${AT}, ${AT})`;
		await pg`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
			VALUES (${`s-${id}`}, ${`tok-${id}`}, ${id}, ${inHours(200)}, ${inHours(0)}, ${inHours(0)})`;
	}
	await pg`INSERT INTO organization (id, name, slug, logo, created_at, default_resource_privilege)
		VALUES ('org-a', 'Alpha', 'alpha', 'logo-a', ${AT}, 'edit'), ('org-b', 'Beta', 'beta', NULL, ${AT}, 'manage')`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-owner', 'org-a', 'owner', 'owner', ${AT}), ('m-admin', 'org-a', 'admin', 'admin', ${AT}),
			('m-member', 'org-a', 'member', 'member', ${AT}), ('m-viewer', 'org-a', 'viewer', 'viewer', ${AT}),
			('m-other', 'org-b', 'other', 'owner', ${AT})`;
	await pg`INSERT INTO board (id, name, slug, organization_id, org_privilege)
		VALUES ('open', 'open', 'open', 'org-a', NULL), ('view', 'view', 'view', 'org-a', 'view'),
			('hidden', 'hidden', 'hidden', 'org-a', 'none'), ('beta', 'beta', 'beta', 'org-b', NULL)`;
	for (const board of ["open", "view", "hidden", "beta"]) {
		const org = board === "beta" ? "org-b" : "org-a";
		await pg`INSERT INTO "column" (id, board_id, name, slug, position) VALUES (${`column-${board}`}, ${board}, 'C', 'c', 0)`;
		await pg`INSERT INTO task (id, board_id, title, number) VALUES (${`task-${board}`}, ${board}, 't', 1)`;
		await pg`INSERT INTO label (id, name, color, task_id, organization_id)
			VALUES (${`label-${board}`}, 'l', '#1', ${`task-${board}`}, ${org})`;
		await pg`INSERT INTO time_entry (id, task_id, start_time) VALUES (${`time-${board}`}, ${`task-${board}`}, ${AT})`;
		await pg`INSERT INTO activity (id, task_id, type, content)
			VALUES (${`comment-${board}`}, ${`task-${board}`}, 'comment', 'c'), (${`activity-${board}`}, ${`task-${board}`}, 'title', 'a')`;
		await pg`INSERT INTO workflow_rule (id, board_id, integration_type, event_type, column_id)
			VALUES (${`rule-${board}`}, ${board}, 'github', 'pr', ${`column-${board}`})`;
		await pg`INSERT INTO project (id, organization_id, slug, name, summary, lead_user_id, created_by, org_privilege)
			VALUES (${`project-${board}`}, ${org}, ${board}, ${board}, '', 'owner', 'owner',
				${board === "view" ? "view" : board === "hidden" ? "none" : null})`;
	}
	// Keys of an org's admin that are for one thing only.
	await pg`INSERT INTO apikey (id, key, reference_id, enabled, permissions, created_at, updated_at)
		VALUES ('k-task', ${sha("k-task")}, 'admin', true, '{"task":["update"]}', ${AT}, ${AT}),
			('k-team', ${sha("k-team")}, 'admin', true, '{"team":["update"]}', ${AT}, ${AT})`;
	await pg`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`;
};

beforeAll(async () => {
	const db = await disposablePostgres();
	resources.push(db.close);
	pg = db.sql;
	// Kaneo stores UTC in `timestamp` columns. A session elsewhere shows a value
	// that was bound as `timestamptz` and shifted on the way in.
	await pg`ALTER DATABASE postgres SET timezone TO 'Asia/Jakarta'`;
	const { host, user } = pg.options as unknown as {
		host: string[];
		user: string;
	};
	resources.push(
		env({
			DATABASE_URL: `postgresql://${user}@localhost/postgres?host=${encodeURIComponent(host[0])}`,
			AUTH_SECRET: "kaneo-sql-1-0123456789abcdef0123",
			KANEO_CLIENT_URL: ORIGIN,
			KANEO_API_URL: "http://localhost",
			DISABLE_REGISTRATION: "false",
			SINGLE_ORG_MODE: undefined,
			GITHUB_APP_ID: undefined,
			GITHUB_APP_NAME: undefined,
			GITHUB_APP_CLIENT_ID: undefined,
			GITHUB_APP_CLIENT_SECRET: undefined,
			GITHUB_OAUTH_CLIENT_ID: "oauth-id",
			GITHUB_OAUTH_CLIENT_SECRET: "oauth-secret",
		}),
	);
	const legacy = await load("index.ts");
	const { __resetPluginRegistryForTests } = await load("plugins/registry.ts");
	__resetPluginRegistryForTests();
	await legacy.runStartupTasks();
	api = async (request) => legacy.default.fetch(request);
	resources.push(async () => {
		await (await load("database/index.ts")).getDatabasePool().end();
		await (await load("database/effect-sql.ts")).closeSql();
		(await load("scheduler/index.ts")).shutdownScheduler();
	});
	await seed();
}, 120_000);

afterAll(async () => {
	while (resources.length) await resources.pop()?.();
});

/** The tree's middlewares around a handler that only says which org it got. */
const guarded = async (
	who: string,
	method: string,
	path: string,
	guard: (c: Context, next: () => Promise<void>) => Promise<unknown>,
	{ route = "/:id", apiKey, user, body, org }: GuardOptions = {},
) => {
	const app = new Hono<{ Variables: Record<string, unknown> }>();
	app.use(async (c, next) => {
		c.set("userId", who);
		if (apiKey) c.set("apiKey", apiKey);
		if (user) c.set("user", user);
		if (org) c.set("organizationId", org);
		await next();
	});
	app.all(route, guard as never, (c) =>
		c.text(`org ${c.get("organizationId")}`),
	);
	const res = await app.request(path, {
		method,
		body: body && JSON.stringify(body),
	});
	return `${res.status} ${await res.text()}`;
};
type GuardOptions = {
	route?: string;
	apiKey?: Record<string, unknown>;
	user?: Record<string, unknown>;
	body?: Record<string, unknown>;
	org?: string;
};

const LOOKUPS: Array<[string, (board: string) => string]> = [
	["fromBoard", (b) => b],
	["fromTask", (b) => `task-${b}`],
	["fromTimeEntry", (b) => `time-${b}`],
	["fromActivity", (b) => `activity-${b}`],
	["fromActivity", (b) => `comment-${b}`],
	["fromComment", (b) => `comment-${b}`],
	["fromColumn", (b) => `column-${b}`],
	["fromWorkflowRule", (b) => `rule-${b}`],
	["fromProject", (b) => `project-${b}`],
];

test("A1 every lookup finds the org of its own resource, and refuses by privilege", async () => {
	const { organizationAccess } = await load(
		"utils/organization-access-middleware.ts",
	);
	for (const [kind, id] of LOOKUPS) {
		const go = (who: string, board: string, method = "GET", query = "") =>
			guarded(
				who,
				method,
				`/${id(board)}${query}`,
				organizationAccess[kind]("id"),
			);
		const project = kind === "fromProject";
		const hidden = project ? "404 Project not found" : "404 Board not found";
		const foreign = project
			? "404 Project not found"
			: "403 You don't have access to this organization";
		expect([
			kind,
			await go("member", "open"),
			await go("member", "open", "POST"),
			await go("member", "view"),
			await go("member", "view", "POST"),
			await go("member", "hidden"),
			await go("member", "beta"),
			await go("other", "open"),
			await go("nobody", "open"),
			await go("other", "beta", "POST"),
			await go("admin", "hidden", "POST"),
			await go("inst", "hidden", "POST"),
			await go("member", "gone"),
		]).toEqual([
			kind,
			"200 org org-a",
			"200 org org-a",
			"200 org org-a",
			hidden,
			hidden,
			foreign,
			foreign,
			foreign,
			"200 org org-b",
			"200 org org-a",
			"200 org org-a",
			project
				? "404 Project not found"
				: "400 Organization ID could not be determined",
		]);
		if (project || kind === "fromBoard") continue;
		// An org named next to it counts only when the resource has none.
		const named = "?organizationId=org-a";
		expect(await go("member", "gone", "GET", named), kind).toBe(
			"404 Resource not found",
		);
		expect(await go("member", "beta", "GET", named), kind).toBe(foreign);
	}
	// Something of the task that is no comment is not one.
	const comment = (query = "") =>
		guarded(
			"member",
			"GET",
			`/activity-open${query}`,
			organizationAccess.fromComment("id"),
		);
	expect(await comment()).toBe("400 Organization ID could not be determined");
	expect(await comment("?organizationId=org-a")).toBe("404 Resource not found");
	// A label has an org and no board to ask.
	const label = (who: string, board: string) =>
		guarded(who, "GET", `/label-${board}`, organizationAccess.fromLabel("id"));
	expect(await label("member", "hidden")).toBe("200 org org-a");
	expect(await label("member", "beta")).toBe(
		"403 You don't have access to this organization",
	);
	expect(await label("member", "gone")).toBe(
		"400 Organization ID could not be determined",
	);
	// The id may come in the body.
	expect(
		await guarded("member", "POST", "/", organizationAccess.fromTaskId(), {
			route: "/",
			body: { taskId: "task-view" },
		}),
	).toBe("404 Board not found");
	// No user, no answer.
	expect(
		await guarded("", "GET", "/open", organizationAccess.fromBoard()),
	).toBe("401 Unauthorized");
});

test("A2 a project is looked up in the org that was checked", async () => {
	const { organizationAccessMiddleware } = await load(
		"utils/organization-access-middleware.ts",
	);
	const go = (project: string) =>
		guarded(
			"admin",
			"GET",
			`/org-a/${project}`,
			organizationAccessMiddleware({
				sources: [
					{ type: "param", key: "org" },
					{ type: "lookup", resource: "project", idKey: "id" },
				],
			}),
			{ route: "/:org/:id" },
		);
	expect(await go("project-hidden")).toBe("200 org org-a");
	expect(await go("project-beta")).toBe("404 Project not found");
});

test("A7 fixed: the resource that was checked is the one that is changed", async () => {
	const start = "2026-05-01T00:00:00.000Z";
	const calls: Array<[string, string, string, (id: string) => object]> = [
		[
			"POST",
			"/time-entry",
			"taskId",
			(taskId) => ({ taskId, startTime: start }),
		],
		[
			"POST",
			"/activity/comment",
			"taskId",
			(taskId) => ({ taskId, comment: "x" }),
		],
		["POST", "/flag/type", "boardId", (boardId) => ({ boardId, name: "x" })],
	];
	const written = async () =>
		(
			await pg`SELECT (SELECT count(*) FROM time_entry)::int AS times,
				(SELECT count(*) FROM activity)::int AS comments, (SELECT count(*) FROM flag_type)::int AS flags`
		)[0];
	const before = await written();
	for (const [method, path, key, body] of calls) {
		const [mine, theirs] =
			key === "boardId" ? ["open", "beta"] : ["task-open", "task-beta"];
		// Flag types are for whoever may change the board itself.
		const who = key === "boardId" ? "owner" : "member";
		const go = async (query: string, id: string) =>
			(await ask(who, method, `${path}${query}`, body(id))).status;
		// The id in the query is mine, the one in the body another org's.
		expect(await go(`?${key}=${mine}`, theirs), path).toBe(400);
		expect(await go(`?${key}=${theirs}`, mine), path).toBe(400);
		expect(await go("", theirs), path).toBe(403);
		expect(await written()).toEqual(before);
		expect(await go(`?${key}=${mine}`, mine), path).toBe(200);
		await pg`DELETE FROM time_entry WHERE start_time = ${start.replace("Z", "")}`;
		await pg`DELETE FROM activity WHERE content = 'x'`;
		await pg`DELETE FROM flag_type WHERE name = 'x'`;
	}
});

test("A9 fixed: a guard whose lookup fails lets nobody in", async () => {
	const path = "/task/task-open?organizationId=org-b";
	expect((await get("other", path)).status).toBe(403);
	const { waiting } = await pg.begin(async (tx) => {
		// The lookup waits for the board, and loses its connection meanwhile.
		await tx`LOCK TABLE board`;
		const waiting = get("other", path);
		for (let cut = 0; !cut; await Bun.sleep(10))
			cut = (
				await pg`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
					WHERE wait_event_type = 'Lock' AND query LIKE '%FROM task JOIN board%'`
			).length;
		return { waiting };
	});
	const answer = await waiting;
	expect(answer.status).toBe(500);
	expect(answer.text).not.toContain("task-open");
});

test("A8 access to an org: the membership, the key and what the key is for", async () => {
	const { validateOrganizationAccess } = await load(
		"utils/validate-organization-access.ts",
	);
	const key = (
		id: string,
		reference: string,
		user: string | null,
		enabled: boolean | null,
		metadata: string | null,
	) =>
		pg`INSERT INTO apikey (id, key, reference_id, user_id, enabled, metadata, created_at, updated_at)
			VALUES (${id}, ${sha(id)}, ${reference}, ${user}, ${enabled}, ${metadata}, ${AT}, ${AT})`;
	const agentOf = (organizationId: string) =>
		JSON.stringify({ type: "agent", organizationId });
	await key("k-ref", "member", null, true, null);
	await key("k-user", "nobody", "member", true, "not json");
	await key("k-off", "member", null, false, null);
	await key("k-null", "member", null, null, null);
	await key("k-theirs", "admin", null, true, null);
	await key("k-agent-a", "member", null, true, agentOf("org-a"));
	await key("k-agent-b", "member", null, true, agentOf("org-b"));
	await key("k-inst", "inst", null, true, agentOf("org-a"));
	const go = (who: string, org: string, apiKeyId?: string) =>
		validateOrganizationAccess(who, org, apiKeyId).then(
			() => "ok",
			(e: { status: number; message: string }) => `${e.status} ${e.message}`,
		);
	const invalid = "403 Invalid API key for this organization";
	const outside = "403 You don't have access to this organization";
	const unauthorized = "403 Agent is not authorized for this organization";
	expect(await go("member", "org-a")).toBe("ok");
	expect(await go("viewer", "org-a")).toBe("ok");
	expect(await go("member", "org-b")).toBe(outside);
	expect(await go("other", "org-a")).toBe(outside);
	expect(await go("nobody", "org-a")).toBe(outside);
	expect(await go("gone", "org-a")).toBe(outside);
	expect(await go("inst", "org-b")).toBe("ok");
	expect(await go("member", "org-a", "k-ref")).toBe("ok");
	expect(await go("member", "org-a", "k-user")).toBe("ok");
	expect(await go("member", "org-b", "k-ref")).toBe(outside);
	expect(await go("member", "org-a", "k-off")).toBe(invalid);
	expect(await go("member", "org-a", "k-null")).toBe(invalid);
	expect(await go("member", "org-a", "k-theirs")).toBe(invalid);
	expect(await go("member", "org-a", "k-gone")).toBe(invalid);
	expect(await go("member", "org-a", "k-agent-a")).toBe("ok");
	expect(await go("member", "org-a", "k-agent-b")).toBe(unauthorized);
	// Also for an instance admin.
	expect(await go("inst", "org-b", "k-inst")).toBe(unauthorized);
	expect(await go("inst", "org-b", "k-off")).toBe(invalid);
	await pg`DELETE FROM apikey WHERE id IN ('k-agent-a', 'k-agent-b', 'k-inst')`;
});

test("A4 a permission is the member's own role in that org, and the key's scope", async () => {
	const { requireOrganizationPermission } = await load(
		"utils/require-organization-permission.ts",
	);
	const go = (
		who: string,
		needs: Record<string, string[]>,
		options: GuardOptions = {},
	) =>
		guarded(who, "GET", "/x", requireOrganizationPermission(needs), {
			org: "org-a",
			...options,
		});
	const yes = "200 org org-a";
	const no = "403 Insufficient permissions";
	const manage = { organization: ["manage_settings"] };
	// Without rows, the roles as they ship.
	expect(await go("owner", { organization: ["delete"] })).toBe(yes);
	expect(await go("admin", manage)).toBe(yes);
	expect(await go("admin", { organization: ["delete"] })).toBe(no);
	expect(await go("member", { task: ["update"] })).toBe(yes);
	expect(await go("member", { task: ["update", "delete"] })).toBe(no);
	expect(await go("viewer", { task: ["read"] })).toBe(yes);
	expect(await go("viewer", { task: ["update"] })).toBe(no);
	expect(await go("other", { task: ["read"] })).toBe(no);
	expect(await go("nobody", { task: ["read"] })).toBe(no);
	expect(await go("inst", { organization: ["delete"] })).toBe(yes);
	expect(await go("member", {}, { org: undefined })).toStartWith("500 ");
	expect(await go("", manage)).toBe("401 Unauthorized");
	// A key says less than its owner, never more; an agent's key says nothing.
	const scope = (permissions: object | null, type?: string) => ({
		apiKey: { id: "k", permissions, metadata: type ? { type } : null },
	});
	expect(await go("admin", manage, scope({ organization: ["read"] }))).toBe(
		"403 Insufficient API key scope",
	);
	expect(await go("inst", manage, scope({ task: ["read"] }))).toBe(
		"403 Insufficient API key scope",
	);
	expect(await go("admin", manage, scope(manage))).toBe(yes);
	expect(await go("viewer", manage, scope(manage))).toBe(no);
	expect(await go("admin", manage, scope(null))).toBe(yes);
	expect(await go("admin", manage, scope({ task: ["read"] }, "agent"))).toBe(
		yes,
	);
	expect(await go("viewer", manage, scope(manage, "agent"))).toBe(no);
	// A row replaces the role: of this org and of this role only.
	const all = JSON.stringify({ task: ["update", "delete"], label: "all" });
	await pg`INSERT INTO organization_role (id, organization_id, role, permission)
		VALUES ('r-b', 'org-b', 'member', ${all}), ('r-lead', 'org-a', 'lead', ${all})`;
	expect(await go("member", { task: ["delete"] })).toBe(no);
	await pg`INSERT INTO organization_role (id, organization_id, role, permission)
		VALUES ('r-a', 'org-a', 'member', ${all})`;
	expect(await go("member", { task: ["delete"] })).toBe(yes);
	expect(await go("member", { task: ["read"] })).toBe(no);
	expect(await go("member", { label: ["a"] })).toBe(no);
	expect(await go("viewer", { task: ["delete"] })).toBe(no);
	// One that cannot be read counts as none.
	await pg`UPDATE organization_role SET permission = '[]' WHERE id = 'r-a'`;
	expect(await go("member", { task: ["read"] })).toBe(yes);
	await pg`DELETE FROM organization_role WHERE id IN ('r-a', 'r-b', 'r-lead')`;
});

test("A5 an API key: only while it is on and has not run out, with every field", async () => {
	const { verifyApiKey } = await load("utils/verify-api-key.ts");
	const { resolvePrincipal } = await load("stellarc-auth.ts");
	await pg`INSERT INTO apikey (id, name, prefix, start, key, reference_id, user_id, enabled, expires_at,
			refill_interval, refill_amount, last_refill_at, remaining, last_request, request_count, permissions, metadata, created_at, updated_at)
		VALUES ('v-full', 'Full', 'pre', 'sta', ${sha("v-full")}, 'admin', 'member', true, ${inHours(1)},
			7, 8, ${AT}, 9, ${AT}, 3, '{"task":["read"]}', '{"a":1}', ${AT}, ${AT})`;
	await pg`INSERT INTO apikey (id, key, reference_id, enabled, expires_at, permissions, created_at, updated_at)
		VALUES ('v-plain', ${sha("v-plain")}, 'inst', true, NULL, 'broken', ${AT}, ${AT}),
			('v-old', ${sha("v-old")}, 'admin', true, ${inHours(-1)}, NULL, ${AT}, ${AT}),
			('v-off', ${sha("v-off")}, 'admin', false, NULL, NULL, ${AT}, ${AT})`;
	const full = await verifyApiKey("v-full");
	expect(full.key.expiresAt).toBeInstanceOf(Date);
	expect(Math.abs(full.key.expiresAt - Date.now() - 3_600_000)).toBeLessThan(
		60_000,
	);
	expect({ ...full, key: { ...full.key, expiresAt: null } }).toStrictEqual({
		valid: true,
		key: {
			id: "v-full",
			userId: "admin",
			name: "Full",
			prefix: "pre",
			start: "sta",
			enabled: true,
			expiresAt: null,
			permissions: { task: ["read"] },
			refillInterval: 7,
			refillAmount: 8,
			lastRefillAt: new Date(AT_JSON),
			rateLimitEnabled: true,
			rateLimitTimeWindow: 86_400_000,
			rateLimitMax: 10,
			requestCount: 3,
			remaining: 9,
			lastRequest: new Date(AT_JSON),
			metadata: { a: 1 },
		},
	});
	expect((await verifyApiKey("v-plain")).key).toMatchObject({
		permissions: {},
		expiresAt: null,
		metadata: null,
	});
	for (const key of ["v-old", "v-off", "v-gone", sha("v-full"), ""])
		expect(await verifyApiKey(key), key).toBeNull();

	const as = (headers: Record<string, string>) =>
		resolvePrincipal(new Headers(headers));
	const keyed = {
		userId: "admin",
		userRole: "user",
		apiKey: {
			id: "v-full",
			permissions: { task: ["read"] },
			metadata: { a: 1 },
		},
	};
	expect(await as({ "x-api-key": "v-full" })).toStrictEqual(keyed);
	expect(await as({ authorization: "Bearer v-full" })).toStrictEqual(keyed);
	expect(await as({ "x-api-key": "v-plain" })).toMatchObject({
		userRole: "admin",
	});
	expect(await as({ authorization: "Bearer tok-inst" })).toStrictEqual({
		userId: "inst",
		userRole: "admin",
		apiKey: null,
	});
	expect(await as({ authorization: "Bearer tok-owner" })).toMatchObject({
		userRole: null,
	});
	expect(await as({ "x-api-key": "v-old" })).toBeNull();
	expect(await as({ authorization: "Bearer v-off" })).toBeNull();
	expect(await as({})).toBeNull();
	expect((await ask(null, "GET", "/organization")).status).toBe(401);
	expect(
		(
			await ask(null, "GET", "/organization", undefined, {
				"x-api-key": "v-old",
			})
		).status,
	).toBe(401);
});

const seedTeams = async () => {
	const team = (id: string, parent: string | null, org = "org-a") =>
		pg`INSERT INTO team (id, name, organization_id, parent_team_id, created_at)
			VALUES (${id}, ${`Team ${id}`}, ${org}, ${parent}, ${AT})`;
	await team("parent", null);
	await team("child", "parent");
	await team("side", null);
	await team("beta-team", null, "org-b");
	for (let up = 13; up >= 1; up--)
		await team(`up-${up}`, up === 13 ? null : `up-${up + 1}`);
	// A cycle, which the API refuses and the table does not.
	await team("ring-1", null);
	await team("ring-2", "ring-1");
	await pg`UPDATE team SET parent_team_id = 'ring-2' WHERE id = 'ring-1'`;
	const join = (team: string, user: string) =>
		pg`INSERT INTO team_member (id, team_id, user_id) VALUES (${`tm-${team}-${user}`}, ${team}, ${user})`;
	await join("child", "member");
	await join("child", "viewer");
	await join("parent", "viewer");
	await join("side", "admin");
	await join("up-1", "member");
	await join("ring-1", "nobody");
};

test("A6 the privilege on a board, repo, table and project: grants, teams, baseline, org", async () => {
	await seedTeams();
	const {
		getResourcePrivilege,
		listAccessibleResourceIds,
		requireResourcePrivilege,
	} = await load("resource-access.ts");
	const { getEffectiveTeamIdsForUser } = await load(
		"team/effective-membership.ts",
	);
	expect((await getEffectiveTeamIdsForUser("member")).sort()).toEqual(
		[
			"child",
			"parent",
			...Array.from({ length: 12 }, (_, i) => `up-${i + 1}`),
		].sort(),
	);
	expect((await getEffectiveTeamIdsForUser("nobody")).sort()).toEqual([
		"ring-1",
		"ring-2",
	]);
	expect(await getEffectiveTeamIdsForUser("inst")).toEqual([]);

	const add = {
		board: (id: string, org: string, own: string | null) =>
			pg`INSERT INTO board (id, name, slug, organization_id, org_privilege) VALUES (${id}, ${id}, ${id}, ${org}, ${own})`,
		repo: (id: string, org: string, own: string | null) =>
			pg`INSERT INTO repo (id, organization_id, provider, owner, name, url, org_privilege) VALUES (${id}, ${org}, 'github', 'o', ${id}, 'u', ${own})`,
		table: (id: string, org: string, own: string | null) =>
			pg`INSERT INTO data_table (id, organization_id, name, org_privilege) VALUES (${id}, ${org}, ${id}, ${own})`,
		project: (id: string, org: string, own: string | null) =>
			pg`INSERT INTO project (id, organization_id, slug, name, summary, lead_user_id, created_by, org_privilege)
				VALUES (${id}, ${org}, ${id}, ${id}, '', 'owner', 'owner', ${own})`,
	};
	const kinds = Object.keys(add) as Array<keyof typeof add>;
	const grant = (
		type: string,
		resource: string,
		who: { user?: string; team?: string },
		privilege: string,
		org = "org-a",
	) =>
		pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, team_id, privilege)
			VALUES (${`${type}-${resource}-${who.user ?? who.team}-${org}`}, ${org}, ${type}, ${resource},
				${who.user ?? null}, ${who.team ?? null}, ${privilege})`;
	for (const kind of kinds) {
		for (const own of [null, "none", "view", "edit", "manage"])
			await add[kind](`${kind}_${own}`, "org-a", own);
		await add[kind](`${kind}_b`, "org-b", "view");
		await grant(kind, `${kind}_none`, { user: "member" }, "view");
		await grant(kind, `${kind}_manage`, { team: "parent" }, "view");
		await grant(kind, `${kind}_manage`, { team: "side" }, "edit");
		// Neither of another kind, nor by another org.
		const other = kinds[(kinds.indexOf(kind) + 1) % kinds.length];
		await grant(other, `${kind}_view`, { user: "member" }, "manage");
		await grant(kind, `${kind}_view`, { user: "member" }, "manage", "org-b");
	}
	await grant("board", "board_edit", { team: "up-13" }, "manage");
	await grant("board", "board_edit", { team: "up-12" }, "view");
	await grant("board", "board_null", { user: "member" }, "view");
	await grant("board", "board_null", { team: "child" }, "manage");
	for (const kind of kinds) {
		const has = (who: string, own: string | null, organizationId = "org-a") =>
			getResourcePrivilege({
				organizationId,
				resourceType: kind,
				resourceId: `${kind}_${own}`,
				userId: who,
			});
		expect(
			[
				kind,
				await has("member", null),
				await has("member", "none"),
				await has("member", "view"),
				await has("member", "edit"),
				await has("member", "manage"),
				await has("viewer", "none"),
				await has("viewer", "manage"),
				await has("viewer", "edit"),
			].join(),
		).toBe(
			[
				kind,
				// The org says "edit" where the resource says nothing.
				kind === "board" ? "manage" : "edit",
				"view",
				"view",
				kind === "board" ? "view" : "edit",
				"view",
				"none",
				"view",
				"edit",
			].join(),
		);
		expect([
			await has("owner", "none"),
			await has("admin", "none"),
			await has("inst", "none"),
			await has("nobody", "manage"),
			await has("other", "manage"),
			await has("other", "b", "org-b"),
			await has("gone", "manage"),
		]).toEqual([
			"manage",
			"manage",
			"manage",
			"none",
			"none",
			"manage",
			"none",
		]);
		// Another org's resource is not asked: this org's own rule applies.
		expect(await has("member", "b")).toBe("edit");
	}
	const boards = ["none", "view", "edit", "manage", "null"].map(
		(own) => `board_${own}`,
	);
	const list = (userId: string, teamId?: string | null, resourceIds = boards) =>
		listAccessibleResourceIds({
			organizationId: "org-a",
			resourceType: "board",
			userId,
			resourceIds,
			teamId,
		});
	expect(await list("member")).toEqual(boards);
	expect(await list("viewer")).toEqual([
		"board_view",
		"board_edit",
		"board_manage",
		"board_null",
	]);
	// A team sees what nobody was granted, and what it was granted itself.
	expect(await list("member", "parent")).toEqual([
		"board_view",
		"board_manage",
	]);
	expect(await list("member", "child")).toEqual(["board_view", "board_null"]);
	expect(await list("viewer", "side")).toEqual(["board_view", "board_manage"]);
	expect(await list("nobody", "side")).toEqual([]);
	expect(await list("member", null, [])).toEqual([]);
	const allows = (userId: string, required: string) =>
		requireResourcePrivilege({
			organizationId: "org-a",
			resourceType: "table",
			resourceId: "table_view",
			userId,
			required,
		});
	expect(await allows("member", "view")).toBe(true);
	expect(await allows("member", "edit")).toBe(false);
	expect(await allows("admin", "manage")).toBe(true);
});

test("B1 teams: the parents, the members with where they come from, and no cycle", async () => {
	const { getEffectiveTeamMembers, wouldCreateTeamCycle } = await load(
		"team/effective-membership.ts",
	);
	const query = "organizationId=org-a";
	const hierarchy = await get("viewer", `/team/hierarchy?${query}`);
	expect(hierarchy.status).toBe(200);
	expect(JSON.parse(hierarchy.text).slice(0, 4)).toEqual([
		{ id: "parent", parentTeamId: null },
		{ id: "child", parentTeamId: "parent" },
		{ id: "side", parentTeamId: null },
		{ id: "up-13", parentTeamId: null },
	]);
	expect(hierarchy.text).not.toContain("beta-team");
	expect((await get("other", `/team/hierarchy?${query}`)).status).toBe(403);
	expect((await get("nobody", `/team/hierarchy?${query}`)).status).toBe(403);

	const members = await get(
		"viewer",
		`/team/parent/effective-members?${query}`,
	);
	expect(members.text).toBe(
		JSON.stringify([
			{ userId: "member", viaTeamId: "child", viaTeamName: "Team child" },
			{ userId: "viewer", viaTeamId: null, viaTeamName: null },
		]),
	);
	expect(
		(await get("other", `/team/parent/effective-members?${query}`)).status,
	).toBe(403);
	const theirs = await get(
		"member",
		`/team/beta-team/effective-members?${query}`,
	);
	expect([theirs.status, theirs.text]).toEqual([404, "Team not found"]);
	// Twelve teams down, not thirteen; and a cycle ends.
	expect((await getEffectiveTeamMembers("up-12")).length).toBe(1);
	expect(await getEffectiveTeamMembers("up-13")).toEqual([]);
	expect(await getEffectiveTeamMembers("ring-2")).toEqual([
		{ userId: "nobody", viaTeamId: "ring-1", viaTeamName: "Team ring-1" },
	]);
	expect(await wouldCreateTeamCycle("side", "side")).toBe(true);
	expect(await wouldCreateTeamCycle("parent", "child")).toBe(true);
	expect(await wouldCreateTeamCycle("child", "parent")).toBe(false);
	expect(await wouldCreateTeamCycle("up-12", "up-1")).toBe(true);
	expect(await wouldCreateTeamCycle("ring-1", "side")).toBe(false);

	const nest = async (
		who: string,
		team: string,
		parentTeamId: string | null,
		organizationId = "org-a",
	) => {
		const res = await ask(who, "PUT", `/team/${team}/parent`, {
			organizationId,
			parentTeamId,
		});
		return `${res.status} ${res.text}`;
	};
	const parentOf = async (team: string) =>
		(await pg`SELECT parent_team_id AS p FROM team WHERE id = ${team}`)[0].p;
	expect(await nest("admin", "side", "parent")).toBe(
		'200 {"id":"side","parentTeamId":"parent"}',
	);
	expect(await parentOf("side")).toBe("parent");
	expect(await age("team", "updated_at", "side")).toBeLessThan(60);
	expect(await nest("admin", "side", null)).toBe(
		'200 {"id":"side","parentTeamId":null}',
	);
	expect(await parentOf("side")).toBeNull();
	expect(await nest("admin", "parent", "child")).toStartWith("409 ");
	expect(await nest("admin", "beta-team", null)).toBe("404 Team not found");
	expect(await nest("admin", "side", "beta-team")).toBe(
		"404 Parent team not found",
	);
	expect(await nest("admin", "side", "gone")).toBe("404 Parent team not found");
	expect(await nest("other", "side", null)).toStartWith("403 ");
	expect(await nest("nobody", "side", null)).toStartWith("403 ");
	expect(await parentOf("beta-team")).toBeNull();
	expect(await parentOf("parent")).toBeNull();
});

test("B2 fixed: who may not manage teams cannot nest one under a team with more access", async () => {
	const { getResourcePrivilege } = await load("resource-access.ts");
	const has = () =>
		getResourcePrivilege({
			organizationId: "org-a",
			resourceType: "board",
			resourceId: "hidden",
			userId: "member",
		});
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, team_id, privilege)
		VALUES ('g-side', 'org-a', 'board', 'hidden', 'side', 'manage')`;
	expect(await has()).toBe("none");
	for (const who of ["member", "viewer"]) {
		const res = await ask(who, "PUT", "/team/parent/parent", {
			organizationId: "org-a",
			parentTeamId: "side",
		});
		expect([res.status, res.text]).toEqual([403, "Insufficient permissions"]);
	}
	expect(await has()).toBe("none");
	// Nor with an admin's key that is not for teams.
	const keyed = (key: string) =>
		ask(
			null,
			"PUT",
			"/team/parent/parent",
			{ organizationId: "org-a", parentTeamId: "side" },
			{ "x-api-key": key },
		);
	expect((await keyed("k-task")).status).toBe(403);
	expect(await has()).toBe("none");
	expect((await keyed("k-team")).status).toBe(200);
	expect(await has()).toBe("manage");
	await pg`UPDATE team SET parent_team_id = NULL WHERE id = 'parent'`;
	await pg`DELETE FROM resource_grant WHERE id = 'g-side'`;
});

test("C1 grants on a resource: read, give, change and take, in the org that was asked", async () => {
	const at = "/resource-grant/org-a/board/open";
	// The same id in another org and of another kind, and another board.
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, privilege)
		VALUES ('g-beta', 'org-b', 'board', 'open', 'member', 'view'), ('g-repo', 'org-a', 'repo', 'open', 'member', 'view'),
			('g-view', 'org-a', 'board', 'view', 'member', 'view')`;
	expect((await get("owner", at)).text).toBe("[]");
	const give = async (body: object, path = at, who = "owner") => {
		const res = await ask(who, "PUT", path, body);
		return { ...res, body: res.status === 200 ? JSON.parse(res.text) : null };
	};
	const user = { principalType: "user", principalId: "member" };
	const first = await give({ ...user, privilege: "view" });
	expect(first.status).toBe(200);
	const id = first.body.id;
	expect(id).toMatch(/^[a-z0-9]{24}$/);
	const [stored] =
		await pg`SELECT *, created_at = updated_at AS same FROM resource_grant WHERE id = ${id}`;
	expect(stored).toMatchObject({
		organization_id: "org-a",
		resource_type: "board",
		resource_id: "open",
		user_id: "member",
		team_id: null,
		privilege: "view",
		same: true,
	});
	expect(first.text).toBe(
		JSON.stringify({
			id,
			organizationId: "org-a",
			resourceType: "board",
			resourceId: "open",
			userId: "member",
			teamId: null,
			privilege: "view",
			createdAt: first.body.createdAt,
			updatedAt: first.body.updatedAt,
		}),
	);
	await pg`UPDATE resource_grant SET created_at = ${AT}, updated_at = ${AT} WHERE id = ${id}`;
	const again = await give({ ...user, privilege: "manage" });
	expect(again.body).toMatchObject({
		id,
		privilege: "manage",
		createdAt: AT_JSON,
	});
	expect(await age("resource_grant", "updated_at", id)).toBeLessThan(60);
	expect(Math.abs(Date.parse(again.body.updatedAt) - Date.now())).toBeLessThan(
		60_000,
	);
	const team = await give({
		principalType: "team",
		principalId: "child",
		privilege: "edit",
	});
	expect(team.body).toMatchObject({ userId: null, teamId: "child" });
	// The same person on another resource is another grant.
	const project = "/resource-grant/org-a/project/project-open";
	const elsewhere = await give({ ...user, privilege: "edit" }, project);
	expect(elsewhere.body.id).not.toBe(id);
	expect(
		JSON.parse((await get("admin", at)).text)
			.map((g: { id: string }) => g.id)
			.sort(),
	).toEqual([id, team.body.id].sort());
	expect(JSON.parse((await get("admin", project)).text)).toEqual([
		elsewhere.body,
	]);
	// The privilege on it says which grants count: these ones do.
	const { getResourcePrivilege } = await load("resource-access.ts");
	expect(
		await getResourcePrivilege({
			organizationId: "org-a",
			resourceType: "board",
			resourceId: "open",
			userId: "viewer",
		}),
	).toBe("edit");

	const refused = [
		await give({ ...user, principalId: "other", privilege: "view" }),
		await give({
			principalType: "team",
			principalId: "beta-team",
			privilege: "view",
		}),
		await give(
			{ ...user, privilege: "view" },
			"/resource-grant/org-a/board/beta",
		),
		await give(
			{ ...user, privilege: "view" },
			"/resource-grant/org-a/table/open",
		),
		await get("owner", "/resource-grant/org-a/board/beta"),
	];
	expect(refused.map((r) => `${r.status} ${r.text}`)).toEqual([
		"400 User is not an organization member",
		"400 Team does not belong to the organization",
		"404 Resource not found",
		"404 Resource not found",
		"404 Resource not found",
	]);
	for (const [who, status] of [
		["member", 403],
		["viewer", 403],
		["other", 403],
		["nobody", 403],
		["inst", 200],
	] as const) {
		expect((await get(who, at)).status, who).toBe(status);
		if (status === 200) continue;
		expect((await give({ ...user, privilege: "view" }, at, who)).status).toBe(
			status,
		);
		expect((await ask(who, "DELETE", `${at}/${id}`)).status).toBe(status);
	}
	const scoped = (key: string) =>
		ask(null, "GET", at, undefined, { "x-api-key": key });
	const byKey = await scoped("k-task");
	expect([byKey.status, byKey.text]).toEqual([
		403,
		"Insufficient API key scope",
	]);

	// Taking one: only through its own org, kind and resource.
	for (const grantId of [
		"g-beta",
		"g-repo",
		"g-view",
		elsewhere.body.id,
		"gone",
	]) {
		const res = await ask("owner", "DELETE", `${at}/${grantId}`);
		expect([res.status, res.text], grantId).toEqual([404, "Grant not found"]);
	}
	expect(
		(await ask("owner", "DELETE", "/resource-grant/org-a/board/beta/g-beta"))
			.text,
	).toBe("Resource not found");
	expect((await ask("owner", "DELETE", `${at}/${id}`)).text).toBe(
		JSON.stringify({ id }),
	);
	expect(
		(
			await pg`SELECT id FROM resource_grant
				WHERE id IN ('g-beta', 'g-repo', 'g-view', ${id}, ${team.body.id}, ${elsewhere.body.id}) ORDER BY id`
		).map((g) => g.id),
	).toEqual(
		["g-beta", "g-repo", "g-view", team.body.id, elsewhere.body.id].sort(),
	);
	await pg`DELETE FROM resource_grant WHERE id IN ('g-beta', 'g-repo', 'g-view', ${team.body.id}, ${elsewhere.body.id})`;
});

test("C2 what a resource gives its org by itself", async () => {
	const of = (type: string, id: string) =>
		`/resource-grant/org-a/${type}/${id}/org-privilege`;
	const tables = {
		board: "board",
		repo: "repo",
		table: "data_table",
		project: "project",
	};
	for (const [type, table] of Object.entries(tables)) {
		const path = of(type, `${type}_view`);
		expect((await get("admin", path)).text).toBe('{"orgPrivilege":"view"}');
		const set = (orgPrivilege: string | null, who = "admin", at = path) =>
			ask(who, "PUT", at, { orgPrivilege });
		if (type !== "board")
			await pg`UPDATE ${pg(table)} SET updated_at = ${AT} WHERE id = ${`${type}_view`}`;
		expect((await set("none")).text).toBe('{"orgPrivilege":"none"}');
		if (type !== "board")
			expect(await age(table, "updated_at", `${type}_view`)).toBeLessThan(60);
		expect((await set(null)).text).toBe('{"orgPrivilege":null}');
		expect((await get("admin", path)).text).toBe('{"orgPrivilege":null}');
		for (const who of ["member", "viewer", "other", "nobody"])
			expect((await set("manage", who)).status, who).toBe(403);
		// Another org's resource is not there.
		expect((await get("admin", of(type, `${type}_b`))).status).toBe(404);
		expect((await set("manage", "admin", of(type, `${type}_b`))).status).toBe(
			404,
		);
		expect(
			await pg`SELECT id, org_privilege AS p FROM ${pg(table)}
				WHERE id IN (${`${type}_b`}, ${`${type}_view`}, ${`${type}_edit`}) ORDER BY id`,
		).toEqual([
			{ id: `${type}_b`, p: "view" },
			{ id: `${type}_edit`, p: "edit" },
			{ id: `${type}_view`, p: null },
		] as never);
		await set("view");
	}
});

test("D1 agents: made whole or not at all, listed and removed by the org's admins", async () => {
	const expiresAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
	const input = {
		organizationId: "org-a",
		name: "Robot",
		expiresAt,
		permissions: { task: ["read", "read", "update"] },
	};
	const made = await ask("admin", "POST", "/agent", input);
	expect(made.status).toBe(201);
	const agent = JSON.parse(made.text);
	expect(agent.key).toMatch(/^kaneo_agent_[\w-]{43}$/);
	expect(made.text).toBe(
		JSON.stringify({
			id: agent.id,
			name: "Robot",
			key: agent.key,
			start: agent.key.slice(0, 16),
			expiresAt,
			permissions: { task: ["read", "update"] },
			type: "agent",
		}),
	);
	const [key] = await pg`SELECT *, expires_at::text AS expires,
		created_at = updated_at AS same FROM apikey WHERE id = ${agent.id}`;
	expect(key).toMatchObject({
		config_id: "default",
		name: "Robot",
		start: agent.start,
		prefix: null,
		key: sha(agent.key),
		user_id: null,
		enabled: true,
		rate_limit_enabled: true,
		rate_limit_time_window: 86_400_000,
		rate_limit_max: 10,
		request_count: 0,
		remaining: null,
		permissions: '{"task":["read","update"]}',
		same: true,
	});
	// To the second: PostgreSQL prints no fraction when it is zero.
	expect(key.expires.replace(" ", "T").slice(0, 19)).toBe(
		expiresAt.slice(0, 19),
	);
	expect(await age("apikey", "created_at", agent.id)).toBeLessThan(60);
	const robot = key.reference_id;
	expect(key.metadata).toBe(
		JSON.stringify({
			type: "agent",
			organizationId: "org-a",
			createdBy: "admin",
			agentUserId: robot,
		}),
	);
	expect(
		(
			await pg`SELECT name, email, email_verified, image, role, is_anonymous, banned FROM "user" WHERE id = ${robot}`
		)[0],
	).toEqual({
		name: "Robot",
		email: `agent-${robot}@agents.invalid`,
		email_verified: false,
		image: null,
		role: "agent",
		is_anonymous: false,
		banned: false,
	});
	expect(
		(
			await pg`SELECT organization_id, role, ai_token_limit FROM organization_member WHERE user_id = ${robot}`
		)[0],
	).toEqual({ organization_id: "org-a", role: "member", ai_token_limit: null });
	expect(
		await age("organization_member", "joined_at", robot, "user_id"),
	).toBeLessThan(60);

	// Newest first, and only this org's.
	await pg`INSERT INTO apikey (id, name, key, reference_id, enabled, permissions, metadata, created_at, updated_at)
		VALUES ('old-agent', 'Old', 'x', 'member', false, NULL, '{"type":"agent","organizationId":"org-a"}', ${AT}, ${AT}),
			('beta-agent', 'B', 'x', 'other', true, NULL, '{"type":"agent","organizationId":"org-b"}', ${AT}, ${AT}),
			('no-agent', 'N', 'x', 'member', true, NULL, '{"organizationId":"org-a"}', ${AT}, ${AT})`;
	const list = await get("owner", "/agent?organizationId=org-a");
	const createdAt = JSON.parse(list.text)[0].createdAt;
	expect(list.text).toBe(
		JSON.stringify([
			{
				id: agent.id,
				name: "Robot",
				start: agent.start,
				enabled: true,
				expiresAt,
				createdAt,
				permissions: { task: ["read", "update"] },
				type: "agent",
			},
			{
				id: "old-agent",
				name: "Old",
				start: null,
				enabled: false,
				expiresAt: null,
				createdAt: AT_JSON,
				permissions: {},
				type: "agent",
			},
		]),
	);

	for (const who of ["member", "viewer", "other", "nobody", "inst"]) {
		for (const res of [
			await get(who, "/agent?organizationId=org-a"),
			await ask(who, "POST", "/agent", input),
			await ask(who, "DELETE", `/agent/${agent.id}`),
		])
			expect([who, res.status, res.text]).toEqual([
				who,
				403,
				"Organization admin access required",
			]);
	}
	for (const id of ["gone", "no-agent"])
		expect((await ask("admin", "DELETE", `/agent/${id}`)).status, id).toBe(404);

	// Another agent, which the changes below leave alone.
	await pg`INSERT INTO "user" (id, name, email, email_verified, role) VALUES ('robot-2', 'R', 'r2@agents.invalid', false, 'agent')`;
	const people = async () =>
		Number((await pg`SELECT count(*) AS n FROM "user"`)[0].n);
	const before = await people();
	await refusing("INSERT", "apikey", "NEW.name = 'Robot'", async () => {
		expect((await ask("admin", "POST", "/agent", input)).status).toBe(500);
	});
	expect(await people()).toBe(before);
	expect(
		await pg`SELECT 1 FROM organization_member m LEFT JOIN "user" u ON u.id = m.user_id WHERE u.id IS NULL`,
	).toHaveLength(0);
	await refusing("DELETE", '"user"', `OLD.id = '${robot}'`, async () => {
		expect((await ask("admin", "DELETE", `/agent/${agent.id}`)).status).toBe(
			500,
		);
	});
	expect(await pg`SELECT 1 FROM apikey WHERE id = ${agent.id}`).toHaveLength(1);
	expect((await ask("admin", "DELETE", `/agent/${agent.id}`)).text).toBe(
		'{"success":true}',
	);
	expect(await people()).toBe(before - 1);
	// Its key goes, and nobody else's; one that names no user takes none along.
	expect((await ask("admin", "DELETE", "/agent/old-agent")).status).toBe(200);
	expect(await people()).toBe(before - 1);
	expect(
		(
			await pg`SELECT id FROM apikey WHERE id IN (${agent.id}, 'old-agent', 'beta-agent', 'no-agent') ORDER BY id`
		).map((k) => k.id),
	).toEqual(["beta-agent", "no-agent"]);
	await pg`DELETE FROM "user" WHERE id = 'robot-2'`;
});

test("E1 organizations: whose they are, who is in them, and the default privilege", async () => {
	const alpha = { id: "org-a", name: "Alpha", slug: "alpha", logo: "logo-a" };
	const list = (who: string) => get(who, "/organization");
	expect((await list("viewer")).text).toBe(
		JSON.stringify([{ ...alpha, role: "viewer" }]),
	);
	expect((await list("nobody")).text).toBe("[]");
	expect((await list("inst")).text).toBe("[]");
	// An agent's key: its own org, without a role.
	const { default: listOrganizations } = await load(
		"organization/controllers/list-organizations.ts",
	);
	const meta = { type: "agent", organizationId: "org-a" };
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-both', 'org-b', 'member', 'member', ${AT})`;
	expect(JSON.stringify(await listOrganizations("member", meta))).toBe(
		JSON.stringify([alpha]),
	);
	expect(await listOrganizations("member", JSON.stringify(meta))).toEqual([
		alpha,
	]);
	await pg`DELETE FROM organization_member WHERE id = 'm-both'`;
	expect(await listOrganizations("member", "broken")).toEqual([
		{ ...alpha, role: "member" },
	]);

	const people = ["owner", "admin", "member", "viewer"];
	const profile = (id: string) => ({
		id,
		name: `Name ${id}`,
		email: `${id}@sql1.test`,
		image: id === "owner" ? "pic" : null,
	});
	expect((await get("viewer", "/organization/org-a/members")).text).toBe(
		JSON.stringify(people.map((id) => ({ ...profile(id), role: id }))),
	);
	await pg`UPDATE "user" SET role = 'agent' WHERE id = 'viewer'`;
	expect(
		JSON.parse(
			(await get("member", "/organization/org-a/principals")).text,
		).sort(
			(a: { id: string }, b: { id: string }) =>
				people.indexOf(a.id) - people.indexOf(b.id),
		),
	).toEqual(
		people.map((id) => ({
			...profile(id),
			kind: id === "viewer" ? "agent" : "user",
		})),
	);
	await pg`UPDATE "user" SET role = 'user' WHERE id = 'viewer'`;
	for (const path of ["members", "principals", "visibility-defaults"])
		for (const who of ["other", "nobody"])
			expect((await get(who, `/organization/org-a/${path}`)).status).toBe(403);

	const defaults = "/organization/org-a/visibility-defaults";
	const types = ["board", "repo", "table", "project"];
	expect((await get("admin", defaults)).text).toBe(
		JSON.stringify({ defaultResourcePrivilege: "edit", resourceTypes: types }),
	);
	const set = (who: string, at = defaults) =>
		ask(who, "PUT", at, { defaultResourcePrivilege: "view" });
	for (const who of ["member", "viewer", "other", "nobody"])
		expect((await set(who)).status, who).toBe(403);
	expect((await get("viewer", defaults)).status).toBe(403);
	expect((await set("admin")).text).toBe(
		JSON.stringify({ defaultResourcePrivilege: "view", resourceTypes: types }),
	);
	const gone = "/organization/gone/visibility-defaults";
	for (const res of [await get("inst", gone), await set("inst", gone)])
		expect([res.status, res.text]).toEqual([404, "Organization not found"]);
	expect(
		await pg`SELECT id, default_resource_privilege AS p FROM organization ORDER BY id`,
	).toEqual([
		{ id: "org-a", p: "view" },
		{ id: "org-b", p: "manage" },
	] as never);
	await pg`UPDATE organization SET default_resource_privilege = 'edit' WHERE id = 'org-a'`;
});

test("E2 fixed: an agent that was removed from its org does not see it in the list", async () => {
	const { default: listOrganizations } = await load(
		"organization/controllers/list-organizations.ts",
	);
	expect(
		await listOrganizations("nobody", {
			type: "agent",
			organizationId: "org-a",
		}),
	).toEqual([]);
});

test("F1 the instance: its status, its counts and its organizations, for its admin", async () => {
	expect((await get(null, "/instance/status")).text).toBe(
		'{"hasUsers":true,"hasAdmin":true}',
	);
	const { default: status } = await load(
		"instance/controllers/get-instance-status.ts",
	);
	await pg`UPDATE "user" SET role = 'user' WHERE id = 'inst'`;
	expect(await status()).toStrictEqual({ hasUsers: true, hasAdmin: false });
	await pg`UPDATE "user" SET role = 'admin' WHERE id = 'inst'`;
	await pg`INSERT INTO organization_github_installation
			(id, organization_id, installation_id, account_id, account_login, account_type, permissions, created_at, updated_at)
		VALUES ('i-1', 'org-a', 11, 1, 'acme', 'Organization', '{"b":"x","a":"y"}', ${AT}, ${AT}),
			('i-2', 'org-a', 12, 2, 'solo', 'User', NULL, ${AT}, ${AT}),
			('i-3', 'org-b', 11, 1, 'acme', 'Organization', NULL, ${AT}, ${AT})`;
	const [{ n }] = await pg`SELECT count(*)::int AS n FROM "user"`;
	expect(JSON.parse((await get("inst", "/admin/status")).text)).toMatchObject({
		counts: { users: n, organizations: 2, githubInstallations: 3 },
		githubApp: { installationCount: 3 },
	});
	const row = (
		id: string,
		name: string,
		memberCount: number,
		githubInstallationCount: number,
	) => ({
		id,
		name,
		slug: name.toLowerCase(),
		reposEnabled: false,
		createdAt: AT_JSON,
		memberCount,
		githubInstallationCount,
	});
	expect((await get("inst", "/admin/organizations")).text).toBe(
		JSON.stringify([row("org-a", "Alpha", 4, 2), row("org-b", "Beta", 1, 1)]),
	);
	for (const who of ["owner", "admin", "member", "other", "nobody"])
		for (const path of ["/admin/status", "/admin/organizations"]) {
			const res = await get(who, path);
			expect([who, res.status, res.text]).toEqual([
				who,
				403,
				"Instance administrator required",
			]);
		}
	const { isInstanceAdmin } = await load("utils/is-instance-admin.ts");
	const is = (values: Record<string, unknown>) =>
		isInstanceAdmin({ get: (name: string) => values[name] });
	expect(await is({ userId: "inst" })).toBe(true);
	expect(await is({ userId: "admin" })).toBe(false);
	expect(await is({ userId: "owner", user: { role: null } })).toBe(false);
	expect(await is({ userId: "gone" })).toBe(false);
	expect(await is({ userId: "" })).toBe(false);
});

test("F2 fixed: a role that only the session cookie remembers makes nobody an instance admin", async () => {
	// The cookies of a browser: the signed token, and what the server said about
	// the session, which it takes from there for five minutes.
	const { auth } = await load("auth.ts");
	const signed = `tok-inst.${createHmac("sha256", auth.options.secret).update("tok-inst").digest("base64")}`;
	const token = `better-auth.session_token=${encodeURIComponent(signed)}`;
	const session = await ask(null, "GET", "/auth/get-session", undefined, {
		cookie: token,
	});
	const cached = session.headers.getSetCookie().map((c) => c.split(";")[0]);
	const cookie = [token, ...cached].join("; ");
	const read = async () =>
		(await ask(null, "GET", "/admin/organizations", undefined, { cookie }))
			.status;
	const found = async (slug: string) =>
		(
			await ask(
				null,
				"POST",
				"/auth/organization/create",
				{ name: slug, slug },
				{ cookie, origin: ORIGIN },
			)
		).status;
	expect([await read(), await found("made-by-inst")]).toEqual([200, 200]);
	await pg`DELETE FROM organization WHERE slug = 'made-by-inst'`;
	await pg`UPDATE "user" SET role = 'user' WHERE id = 'inst'`;
	const demoted = [await read(), await found("made-later")];
	await pg`UPDATE "user" SET role = 'admin' WHERE id = 'inst'`;
	expect(demoted).toEqual([403, 403]);
	// A ban deletes the sessions: they end at once, whatever the cookie holds.
	await pg`UPDATE session SET token = 'gone' WHERE id = 's-inst'`;
	const ended = await read();
	await pg`UPDATE session SET token = 'tok-inst' WHERE id = 's-inst'`;
	expect(ended).toBe(401);
	const { hasOrganizationPermission } = await load(
		"utils/require-organization-permission.ts",
	);
	const stale: Record<string, unknown> = {
		organizationId: "org-a",
		userId: "member",
		user: { role: "admin" },
	};
	expect(
		await hasOrganizationPermission(
			{ get: (name: string) => stale[name] },
			{ organization: ["manage_settings"] },
		),
	).toBe(false);
});

test("F3 fixed: a banned person's API key opens nothing while the ban lasts", async () => {
	const { verifyApiKey } = await load("utils/verify-api-key.ts");
	await pg`INSERT INTO apikey (id, key, reference_id, user_id, enabled, created_at, updated_at)
		VALUES ('k-ban', ${sha("k-ban")}, 'member', 'admin', true, ${AT}, ${AT})`;
	const works = async () => (await verifyApiKey("k-ban")) !== null;
	expect(await works()).toBe(true);
	await pg`UPDATE "user" SET banned = true WHERE id = 'member'`;
	expect(await works()).toBe(false);
	expect(
		(
			await ask(null, "GET", "/organization", undefined, {
				"x-api-key": "k-ban",
			})
		).status,
	).toBe(401);
	await pg`UPDATE "user" SET ban_expires = ${inHours(1)} WHERE id = 'member'`;
	expect(await works()).toBe(false);
	await pg`UPDATE "user" SET ban_expires = ${inHours(-1)} WHERE id = 'member'`;
	expect(await works()).toBe(true);
	await pg`UPDATE "user" SET banned = NULL, ban_expires = NULL WHERE id = 'member'`;
	expect(await works()).toBe(true);
	await pg`UPDATE "user" SET banned = true WHERE id = 'admin'`;
	expect(await works()).toBe(true);
	await pg`UPDATE "user" SET banned = false WHERE id IN ('admin', 'member')`;

	// Better Auth takes keys too, of 64 characters and more.
	const long = "k".repeat(64);
	await pg`INSERT INTO apikey (id, key, reference_id, enabled, permissions, created_at, updated_at)
		VALUES ('k-long', ${sha(long)}, 'member', true, '{"task":["read"]}', ${AT}, ${AT})`;
	const { resolvePrincipal } = await load("stellarc-auth.ts");
	const opens = async (path: string, headers: Record<string, string>) =>
		(await ask(null, "GET", path, undefined, headers)).status;
	const key = { "x-api-key": long };
	const both = { ...key, authorization: "Bearer x" };
	expect(await opens("/organization", key)).toBe(200);
	expect(await opens("/auth/organization/list", key)).toBe(200);
	// A bearer token decides alone: the key beside it would lose its scope.
	expect(await opens("/organization", both)).toBe(401);
	expect(await resolvePrincipal(new Headers(both))).toBeNull();
	await pg`UPDATE "user" SET banned = true WHERE id = 'member'`;
	const banned = [
		await opens("/organization", key),
		await opens("/organization", both),
		await opens("/auth/organization/list", key),
		await opens("/auth/organization/list", { authorization: `Bearer ${long}` }),
	];
	await pg`UPDATE "user" SET banned = false WHERE id = 'member'`;
	await pg`DELETE FROM apikey WHERE id = 'k-long'`;
	expect(banned).toEqual([401, 401, 403, 403]);
});

test("F4 fixed: a guest invites nobody, however they sign in", async () => {
	const restore = env({ KANEO_CLOUD: "true" });
	const long = "g".repeat(64);
	await pg`INSERT INTO "user" (id, name, email, email_verified, is_anonymous, created_at, updated_at)
		VALUES ('guest', 'Guest', 'guest@sql1.test', false, true, ${AT}, ${AT})`;
	await pg`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
		VALUES ('s-guest', 'tok-guest', 'guest', ${inHours(200)}, ${inHours(0)}, ${inHours(0)})`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-guest', 'org-a', 'guest', 'admin', ${AT})`;
	await pg`INSERT INTO apikey (id, key, reference_id, enabled, created_at, updated_at)
		VALUES ('k-guest', ${sha(long)}, 'guest', true, ${AT}, ${AT})`;
	const { auth } = await load("auth.ts");
	const signed = `tok-guest.${createHmac("sha256", auth.options.secret).update("tok-guest").digest("base64")}`;
	const cookie = `better-auth.session_token=${encodeURIComponent(signed)}`;
	const invite = async (
		who: string | null,
		headers: Record<string, string> = {},
		body: object = {},
	) =>
		(
			await ask(
				who,
				"POST",
				"/auth/organization/invite-member",
				{
					email: "new@sql1.test",
					role: "member",
					organizationId: "org-a",
					...body,
				},
				headers,
			)
		).status;
	try {
		expect(await invite("guest")).toBe(403);
		expect(await invite(null, { "x-api-key": long })).toBe(403);
		// The first question about the session loses its connection.
		const { waiting } = await pg.begin(async (tx) => {
			await tx`LOCK TABLE session`;
			const waiting = invite(null, { cookie });
			for (let cut = 0; !cut; await Bun.sleep(10))
				cut = (
					await pg`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
						WHERE wait_event_type = 'Lock' AND query LIKE '%session%'`
				).length;
			return { waiting };
		});
		expect(await waiting).toBe(500);
		expect(
			await pg`SELECT id FROM invitation WHERE email = 'new@sql1.test'`,
		).toHaveLength(0);
		// Somebody with an account may, and a guest cannot send it once more.
		expect(await invite("owner")).toBe(200);
		expect(await invite("guest", {}, { resend: true })).toBe(403);
	} finally {
		restore();
		await pg`DELETE FROM invitation WHERE email = 'new@sql1.test'`;
		await pg`DELETE FROM "user" WHERE id = 'guest'`;
	}
});

test("G1 sign-in identities and the ID token are the caller's own", async () => {
	await pg`INSERT INTO account (id, account_id, provider_id, user_id, access_token, id_token, password, created_at, updated_at)
		VALUES ('a-1', 'mail', 'credential', 'member', 'hush', NULL, 'hush', ${AT}, ${AT}),
			('a-2', 'gh', 'github', 'member', 'hush', 'not-custom', NULL, ${AT}, ${AT}),
			('a-3', 'zit', 'custom', 'member', 'hush', 'my-token', NULL, ${AT}, ${AT}),
			('a-4', 'zit4', 'custom', 'admin', 'hush', 'their-token', NULL, ${AT}, ${AT}),
			('a-5', 'gh5', 'github', 'viewer', 'hush', 'not-custom', NULL, ${AT}, ${AT})`;
	const mine = await get("member", "/account-authentication/identities");
	const { identities } = JSON.parse(mine.text);
	expect(JSON.stringify(identities.slice(0, 2))).toBe(
		JSON.stringify([
			{
				id: "a-1",
				providerId: "credential",
				providerName: "Email and password",
				accountId: "mail",
				linkedAt: AT_JSON,
			},
			{
				id: "a-2",
				providerId: "github",
				providerName: "GitHub",
				accountId: "gh",
				linkedAt: AT_JSON,
			},
		]),
	);
	expect(identities).toHaveLength(3);
	expect(mine.text).not.toContain("hush");
	expect(mine.text).not.toContain("token");
	const token = async (who: string) => (await get(who, "/oauth/id-token")).text;
	expect(await token("member")).toBe('{"idToken":"my-token"}');
	expect(await token("admin")).toBe('{"idToken":"their-token"}');
	expect(await token("viewer")).toBe('{"idToken":null}');
	expect(await token("nobody")).toBe('{"idToken":null}');
});

test("G2 an avatar: one for each person, new address when it changes, bytes as they came", async () => {
	const png = (fill: number, size = 300) =>
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 92]),
			Buffer.alloc(size, fill),
		]);
	const put = (who: string, bytes: Buffer, contentType = "image/png") =>
		ask(who, "PUT", "/user/avatar", {
			contentType,
			data: bytes.toString("base64"),
		});
	const first = JSON.parse((await put("member", png(1))).text);
	expect(first).toEqual({
		id: first.id,
		url: `/api/user/avatar/${first.id}`,
		size: 311,
	});
	const theirs = JSON.parse((await put("viewer", png(2, 9))).text);
	const [before] =
		await pg`SELECT *, created_at = updated_at AS same FROM user_avatar WHERE id = ${first.id}`;
	expect(before).toMatchObject({
		user_id: "member",
		mime_type: "image/png",
		size: 311,
		same: true,
	});
	expect(before.data.equals(png(1))).toBe(true);
	await pg`UPDATE user_avatar SET created_at = ${AT}, updated_at = ${AT} WHERE id = ${first.id}`;
	const shown = async (id: string) => {
		const res = await api(
			new Request(`http://localhost/api/user/avatar/${id}`),
		);
		return { res, bytes: Buffer.from(await res.arrayBuffer()) };
	};
	const old = await shown(first.id);
	expect(old.bytes.equals(png(1))).toBe(true);
	expect(old.res.headers.get("last-modified")).toBe(
		"Fri, 02 Jan 2026 03:04:05 GMT",
	);
	expect(old.res.headers.get("content-length")).toBe("311");
	expect(old.res.headers.get("content-type")).toBe("image/png");
	const second = JSON.parse((await put("member", png(3, 20))).text);
	expect(second.id).not.toBe(first.id);
	expect((await shown(first.id)).res.status).toBe(404);
	expect((await shown(second.id)).bytes.equals(png(3, 20))).toBe(true);
	const rows =
		await pg`SELECT id, size, created_at::text AS created FROM user_avatar WHERE user_id = 'member'`;
	expect([...rows]).toEqual([{ id: second.id, size: 31, created: AT }]);
	expect(await age("user_avatar", "updated_at", second.id)).toBeLessThan(60);
	expect((await put("member", Buffer.from("no image"))).status).toBe(400);
	const drop = (who: string) => ask(who, "DELETE", "/user/avatar");
	expect((await drop("member")).text).toBe('{"deleted":true}');
	expect((await drop("member")).text).toBe('{"deleted":false}');
	expect((await shown(theirs.id)).res.status).toBe(200);
	expect((await ask(null, "DELETE", "/user/avatar")).status).toBe(401);
});

test("H1 an invitation lets in only who it is for, while it is open", async () => {
	const invite = (
		id: string,
		email: string,
		status: string,
		hours: number,
		created = AT,
	) =>
		pg`INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id)
			VALUES (${id}, 'org-a', ${email}, 'member', ${status}, ${inHours(hours)}, ${created}, 'owner')`;
	await invite("inv-new", "new@sql1.test", "pending", 1);
	await invite("inv-late", "late@sql1.test", "pending", -1);
	await invite("inv-used", "used@sql1.test", "accepted", 1);
	await invite("inv-off", "off@sql1.test", "canceled", 1);
	const {
		checkRegistrationAllowed: check,
		hasPendingInvitationForEmail: pending,
	} = await load("utils/check-registration-allowed.ts");
	for (const [email, open] of [
		["new@sql1.test", true],
		["NEW@sql1.test", true],
		["late@sql1.test", false],
		["used@sql1.test", false],
		["off@sql1.test", false],
		["none@sql1.test", false],
	] as const)
		expect(await pending(email), email).toBe(open);

	expect(await check("anyone@sql1.test")).toEqual({
		allowed: true,
		reason: "Registration is enabled",
	});
	const restore = env({ DISABLE_REGISTRATION: "true" });
	try {
		const found = await check("New@sql1.test", "inv-new");
		expect(found.invitation.expiresAt).toBeInstanceOf(Date);
		expect(found).toStrictEqual({
			allowed: true,
			reason: "Valid invitation found",
			invitation: {
				id: "inv-new",
				email: "new@sql1.test",
				organizationId: "org-a",
				organizationName: "Alpha",
				inviterName: "Name owner",
				expiresAt: found.invitation.expiresAt,
				status: "pending",
			},
		});
		const allowed = async (
			email?: string,
			id?: string,
			allowInvitationByEmail = false,
		) => (await check(email, id, { allowInvitationByEmail })).allowed;
		expect(await allowed(undefined, "inv-new")).toBe(true);
		expect(await allowed("new@sql1.test", undefined, true)).toBe(true);
		expect(await allowed("new@sql1.test")).toBe(false);
		expect(await allowed("someone@sql1.test", "inv-new")).toBe(false);
		expect(await allowed("someone@sql1.test", undefined, true)).toBe(false);
		expect(await allowed("late@sql1.test", "inv-late")).toBe(false);
		expect(await allowed("used@sql1.test", "inv-used")).toBe(false);
		expect(await allowed("off@sql1.test", "inv-off")).toBe(false);
		expect(await allowed("new@sql1.test", "gone")).toBe(false);
	} finally {
		restore();
	}

	const open = async (id: string) => {
		const res = await get(null, `/invitation/public/${id}`);
		expect(res.status).toBe(200);
		return res.text;
	};
	const [{ at }] =
		await pg`SELECT to_char(expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM invitation WHERE id = 'inv-new'`;
	expect(await open("inv-new")).toBe(
		JSON.stringify({
			valid: true,
			invitation: {
				id: "inv-new",
				email: "new@sql1.test",
				organizationName: "Alpha",
				inviterName: "Name owner",
				expiresAt: at,
				status: "pending",
				expired: false,
			},
		}),
	);
	expect(JSON.parse(await open("inv-late"))).toMatchObject({
		valid: false,
		invitation: { expired: true },
		error: "This invitation has expired",
	});
	expect(await open("inv-used")).toBe(
		'{"valid":false,"error":"This invitation has already been accepted"}',
	);
	expect(await open("inv-off")).toBe(
		'{"valid":false,"error":"This invitation has been canceled"}',
	);
	expect(await open("gone")).toBe(
		'{"valid":false,"error":"Invitation not found"}',
	);

	// Mine: oldest first, only the open ones, and only for a checked address.
	await invite("mine-2", "nobody@sql1.test", "pending", 1, "2026-02-01");
	await invite("mine-1", "nobody@sql1.test", "pending", 1, "2026-01-01");
	await invite("mine-late", "nobody@sql1.test", "pending", -1);
	await invite("mine-used", "nobody@sql1.test", "accepted", 1);
	const mine = JSON.parse((await get("nobody", "/invitation/pending")).text);
	expect(mine.map((i: { id: string }) => i.id)).toEqual(["mine-1", "mine-2"]);
	expect(JSON.stringify(mine[0])).toBe(
		JSON.stringify({
			id: "mine-1",
			email: "nobody@sql1.test",
			organizationId: "org-a",
			organizationName: "Alpha",
			inviterName: "Name owner",
			expiresAt: mine[0].expiresAt,
			createdAt: "2026-01-01T00:00:00.000Z",
			status: "pending",
		}),
	);
	expect((await get("member", "/invitation/pending")).text).toBe("[]");
	await pg`UPDATE "user" SET email_verified = false WHERE id = 'nobody'`;
	expect((await get("nobody", "/invitation/pending")).text).toBe("[]");
});

test("I1 the claim mapping: the instance admin's, for teams the IdP keeps", async () => {
	await pg`INSERT INTO team (id, name, organization_id, source, created_at)
		VALUES ('idp-1', 'I1', 'org-a', 'oidc', ${AT}), ('idp-2', 'I2', 'org-a', 'oidc', ${AT}),
			('idp-3', 'I3', 'org-a', 'oidc', ${AT}), ('idp-b', 'IB', 'org-b', 'oidc', ${AT})`;
	const path = "/oidc-team-sync";
	expect((await get("inst", path)).status).toBe(404);
	const restore = env({ SINGLE_ORG_MODE: "true" });
	try {
		const map = (teamId: string, role = "dev") => ({ role, teamId });
		const save = (
			roleMappings: object[],
			who = "inst",
			organizationId = "org-a",
			claimPath = "realm.roles",
		) => ask(who, "PUT", path, { organizationId, claimPath, roleMappings });
		for (const who of ["owner", "admin", "member", "other"]) {
			expect((await get(who, path)).status, who).toBe(403);
			expect((await save([], who)).status, who).toBe(403);
		}
		const first = await save([map("idp-1"), map("idp-2", "ops")]);
		expect(first.text).toBe(
			JSON.stringify({
				organizationId: "org-a",
				claimPath: "realm.roles",
				roleMappings: [map("idp-1"), map("idp-2", "ops")],
				updatedAt: JSON.parse(first.text).updatedAt,
			}),
		);
		expect(
			(
				await pg`SELECT jsonb_typeof(role_mappings) AS t, role_mappings->0->>'teamId' AS id FROM oidc_team_sync_config`
			)[0],
		).toEqual({ t: "array", id: "idp-1" });
		await pg`UPDATE oidc_team_sync_config SET updated_at = ${AT}`;
		const second = JSON.parse((await save([map("idp-1")])).text);
		expect(second.roleMappings).toEqual([map("idp-1")]);
		expect(
			await age(
				"oidc_team_sync_config",
				"updated_at",
				"org-a",
				"organization_id",
			),
		).toBeLessThan(60);
		// Not a team people keep themselves, and not another org's.
		for (const teamId of ["side", "idp-b", "gone"]) {
			const res = await save([map("idp-1"), map(teamId)]);
			expect([teamId, res.status, res.text]).toEqual([
				teamId,
				400,
				"Mappings may only target IdP-synced teams in this organization",
			]);
		}
		expect((await save([], "inst", "gone")).status).toBe(500);
		const all = JSON.parse((await get("inst", path)).text);
		expect(Object.keys(all)).toEqual(["configs", "teams"]);
		expect(all.configs).toEqual([second]);
		expect(
			JSON.stringify(all.teams.find((t: { id: string }) => t.id === "idp-b")),
		).toBe(
			JSON.stringify({
				id: "idp-b",
				name: "IB",
				source: "oidc",
				organizationId: "org-b",
				organizationName: "Beta",
			}),
		);
		expect(all.teams).toHaveLength((await pg`SELECT id FROM team`).length);
	} finally {
		restore();
	}
});

test("I2 signing in moves a person between the mapped teams only, all or nothing", async () => {
	const { syncOidcTeams } = await load("oidc-team-sync/service.ts");
	const sync = async (user: string, claims: object) => {
		const token = `.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`;
		await pg`DELETE FROM account WHERE id = 'i2'`;
		await pg`INSERT INTO account (id, account_id, provider_id, user_id, id_token, updated_at)
			VALUES ('i2', 'i2', 'custom', ${user}, ${token}, now())`;
		await syncOidcTeams(user);
	};
	const roles = (...names: string[]) => ({ realm: { roles: names } });
	const map = (role: string, teamId: string) => ({ role, teamId });
	const configure = (org: string, ...mappings: object[]) =>
		pg`INSERT INTO oidc_team_sync_config (organization_id, claim_path, role_mappings)
			VALUES (${org}, 'realm.roles', ${pg.json(mappings as never)})
			ON CONFLICT (organization_id) DO UPDATE SET role_mappings = excluded.role_mappings`;
	const teams = async (user = "viewer") =>
		(
			await pg`SELECT team_id FROM team_member WHERE user_id = ${user} ORDER BY team_id`
		).map((t) => t.team_id);
	await configure(
		"org-a",
		map("dev", "idp-1"),
		map("dev", "idp-2"),
		map("lead", "idp-2"),
		// Neither may be given this way, whatever was once stored.
		map("dev", "side"),
		map("dev", "idp-b"),
	);
	await configure("org-b", map("dev", "idp-b"));
	await sync("viewer", roles("dev"));
	expect(await teams()).toEqual(["child", "parent"]);

	const restore = env({ SINGLE_ORG_MODE: "true" });
	try {
		await pg`INSERT INTO team_member (id, team_id, user_id) VALUES ('tm-idp-3', 'idp-3', 'viewer'), ('tm-m-1', 'idp-1', 'member')`;
		await sync("viewer", roles("dev", "lead"));
		expect(await teams()).toEqual([
			"child",
			"idp-1",
			"idp-2",
			"idp-3",
			"parent",
		]);
		const [joined] =
			await pg`SELECT id FROM team_member WHERE user_id = 'viewer' AND team_id = 'idp-1'`;
		expect(joined.id).toMatch(/^[a-z0-9]{24}$/);
		expect(await age("team_member", "created_at", joined.id)).toBeLessThan(60);
		// Already there: nothing is written again.
		await sync("viewer", roles("dev", "lead"));
		expect(
			await pg`SELECT 1 FROM team_member WHERE id = ${joined.id}`,
		).toHaveLength(1);
		expect(await teams()).toHaveLength(5);
		await sync("viewer", roles("lead"));
		expect(await teams()).toEqual(["child", "idp-2", "idp-3", "parent"]);
		expect(await teams("member")).toContain("idp-1");
		// One team to leave and one to join; joining fails, so it stays put.
		await configure("org-a", map("dev", "idp-1"), map("lead", "idp-2"));
		await refusing(
			"INSERT",
			"team_member",
			"NEW.team_id = 'idp-1'",
			async () => {
				await expect(sync("viewer", roles("dev"))).rejects.toThrow();
			},
		);
		expect(await teams()).toEqual(["child", "idp-2", "idp-3", "parent"]);
		await sync("viewer", {});
		expect(await teams()).toEqual(["child", "idp-3", "parent"]);
		await sync("nobody", roles("dev"));
		expect(await teams("nobody")).toEqual(["ring-1"]);
	} finally {
		await pg`DELETE FROM account WHERE id = 'i2'`;
		restore();
	}
});

test("J1 an image is deleted when nothing of its own task shows it any more", async () => {
	const removed: string[] = [];
	const s3 = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (r) => {
			const key = new URL(r.url).pathname.split("/").pop() ?? "";
			if (r.method === "DELETE") removed.push(key);
			return new Response(null, { status: key === "stuck" ? 403 : 204 });
		},
	});
	const restore = env({
		S3_ENDPOINT: s3.url.origin,
		S3_BUCKET: "bucket",
		S3_ACCESS_KEY_ID: "id",
		S3_SECRET_ACCESS_KEY: "secret",
		S3_FORCE_PATH_STYLE: "true",
	});
	try {
		const { deleteOrphanedAssets, getTaskAssetKeys } = await load(
			"storage/cleanup-assets.ts",
		);
		const asset = (id: string, task = "task-open") =>
			pg`INSERT INTO asset (id, organization_id, board_id, task_id, object_key, filename, mime_type, size)
				VALUES (${id}, 'org-a', 'open', ${task}, ${id}, 'f', 'image/png', 1)`;
		for (const id of ["loose", "kept", "described", "said", "done", "stuck"])
			await asset(id);
		await asset("foreign", "task-view");
		const link = (...ids: string[]) =>
			ids.map((id) => `![](/api/asset/${id})`).join(" ");
		await pg`UPDATE task SET description = ${link("described")} WHERE id = 'task-open'`;
		await pg`INSERT INTO comment (id, task_id, user_id, content) VALUES ('co-1', 'task-open', 'member', ${link("said")}),
			('co-2', 'task-view', 'member', ${link("loose")})`;
		await pg`INSERT INTO activity (id, task_id, type, content) VALUES ('ac-1', 'task-open', 'comment', ${link("done")}),
			('ac-2', 'task-view', 'comment', ${link("loose")}), ('ac-3', 'task-open', 'comment', ${link("loose2")})`;
		await pg`UPDATE task SET description = ${link("loose")} WHERE id = 'task-view'`;
		expect((await getTaskAssetKeys("task-open")).sort()).toEqual(
			["loose", "kept", "described", "said", "done", "stuck"].sort(),
		);
		expect(await getTaskAssetKeys("task-view")).toEqual(["foreign"]);
		expect(await getTaskAssetKeys("gone")).toEqual([]);
		await deleteOrphanedAssets(
			link("loose", "kept", "described", "said", "done", "stuck", "foreign"),
			link("kept"),
			{ taskId: "task-open" },
		);
		expect(removed.sort()).toEqual(["loose", "stuck"]);
		expect(
			(await pg`SELECT id FROM asset ORDER BY id`).map((a) => a.id),
		).toEqual(["described", "done", "foreign", "kept", "said", "stuck"]);
		await deleteOrphanedAssets(null, null, { taskId: "task-open" });
		await deleteOrphanedAssets(link("gone"), "", { taskId: "task-open" });
		expect(removed).toHaveLength(2);
	} finally {
		restore();
		await s3.stop(true);
	}
});

/** Answers for GitHub, and refuses every other address. */
const github = async (
	answers: Record<string, (init: { body: string; auth: string }) => Response>,
	run: (asked: string[]) => Promise<void>,
) => {
	const real = globalThis.fetch;
	const asked: string[] = [];
	globalThis.fetch = (async (
		input: Request | string | URL,
		init?: RequestInit,
	) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		const name = `${request.method} ${url.host}${url.pathname}`;
		asked.push(name);
		const answer = answers[name];
		if (!answer) throw new Error(`unexpected request: ${name}`);
		const response = answer({
			body: await request.text(),
			auth: request.headers.get("authorization") ?? "",
		});
		return Object.defineProperty(response, "url", { value: request.url });
	}) as typeof fetch;
	try {
		await run(asked);
	} finally {
		globalThis.fetch = real;
	}
};
const TOKEN = "POST github.com/login/oauth/access_token";
const USER = "GET api.github.com/user";
const REVOKE = "DELETE api.github.com/applications/oauth-id/token";

test("K1 acting as a GitHub user: one state, for one session, once", async () => {
	const start = async (who: string) => {
		const res = await ask(who, "GET", "/github-delegation/initiate");
		expect(res.status).toBe(302);
		return (
			new URL(res.headers.get("location") ?? "").searchParams.get("state") ?? ""
		);
	};
	const back = async (who: string, state: string) => {
		const res = await get(
			who,
			`/github-delegation/callback?code=c&state=${state}`,
		);
		expect(res.status).toBe(303);
		return new URL(res.headers.get("location") ?? "").searchParams.get(
			"github-delegation",
		);
	};
	const hash = (state: string) =>
		createHash("sha256").update(state).digest("hex");
	const states = () =>
		pg`SELECT id, user_id, session_id, state_hash FROM github_delegation_state ORDER BY user_id`;
	const lost = await start("member");
	const state = await start("member");
	const theirs = await start("admin");
	const rows = await states();
	expect(rows.map((r) => [r.user_id, r.session_id, r.state_hash])).toEqual([
		["admin", "s-admin", hash(theirs)],
		["member", "s-member", hash(state)],
	]);
	expect(rows[0].id).toMatch(/^[a-z0-9]{24}$/);
	const left =
		-600 +
		Number(
			(
				await pg`SELECT extract(epoch FROM expires_at - (now() AT TIME ZONE 'UTC')) AS s
					FROM github_delegation_state WHERE user_id = 'member'`
			)[0].s,
		);
	expect(Math.abs(left)).toBeLessThan(60);
	expect(
		(
			await ask(null, "GET", "/github-delegation/initiate", undefined, {
				"x-api-key": "k-ref",
			})
		).status,
	).toBe(401);

	const status = async (who: string) =>
		(await get(who, "/github-delegation/status")).text;
	const none =
		'{"connected":false,"githubLogin":null,"scope":null,"accessTokenExpiresAt":null,"refreshTokenExpiresAt":null}';
	expect(await status("member")).toBe(none);
	let grant: Record<string, unknown> = {
		access_token: "t-1",
		refresh_token: "r-1",
		expires_in: 28_800,
		refresh_token_expires_in: 1_000_000,
		scope: "repo",
	};
	let login = "octo";
	const answers = {
		[TOKEN]: () => Response.json(grant),
		[USER]: () => Response.json({ id: 42, login }),
	};
	await github({}, async (asked) => {
		// Another person's, another session's, a replaced one, an old one.
		expect(await back("admin", state)).toBe("failed");
		await pg`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
			VALUES ('s-member-2', 'tok-member-2', 'member', ${inHours(200)}, ${inHours(0)}, ${inHours(0)})`;
		expect(await back("member-2", state)).toBe("failed");
		expect(await back("member", lost)).toBe("failed");
		await pg`UPDATE github_delegation_state SET expires_at = ${inHours(-1)} WHERE user_id = 'member'`;
		expect(await back("member", state)).toBe("failed");
		// One that names this session and somebody else.
		await pg`INSERT INTO github_delegation_state (id, user_id, session_id, state_hash, expires_at)
			VALUES ('odd', 'viewer', 's-member', ${hash("odd")}, ${inHours(1)})`;
		expect(await back("member", "odd")).toBe("failed");
		await pg`DELETE FROM github_delegation_state WHERE id = 'odd'`;
		expect(await states()).toHaveLength(2);
		expect(asked).toEqual([]);
	});
	await pg`UPDATE github_delegation_state SET expires_at = ${inHours(1)} WHERE user_id = 'member'`;
	await github(answers, async () => {
		expect(await back("member", state)).toBe("connected");
		expect(await back("member", state)).toBe("failed");
	});
	expect((await states()).map((r) => r.user_id)).toEqual(["admin"]);
	const stored = async () =>
		(
			await pg`SELECT id, provider_id, github_user_id, github_login, access_token, refresh_token, scope,
				round(extract(epoch FROM access_token_expires_at - (now() AT TIME ZONE 'UTC')) / 3600)::int AS access_hours,
				round(extract(epoch FROM refresh_token_expires_at - (now() AT TIME ZONE 'UTC')) / 3600)::int AS refresh_hours
				FROM github_user_grant WHERE user_id = 'member'`
		)[0];
	const first = await stored();
	expect(first).toEqual({
		id: first.id,
		provider_id: "github-delegation",
		github_user_id: "42",
		github_login: "octo",
		access_token: "t-1",
		refresh_token: "r-1",
		scope: "repo",
		access_hours: 8,
		refresh_hours: 278,
	});
	const shown = JSON.parse(await status("member"));
	expect(await status("member")).toBe(
		JSON.stringify({
			connected: true,
			githubLogin: "octo",
			scope: "repo",
			accessTokenExpiresAt: shown.accessTokenExpiresAt,
			refreshTokenExpiresAt: shown.refreshTokenExpiresAt,
		}),
	);
	expect(
		Math.abs(Date.parse(shown.accessTokenExpiresAt) - Date.now() - 28_800_000),
	).toBeLessThan(60_000);
	expect(await status("admin")).toBe(none);
	// Connecting again replaces it, also with less.
	await pg`UPDATE github_user_grant SET updated_at = ${AT}`;
	grant = { access_token: "t-2" };
	login = "octo-2";
	const next = await start("member");
	await github(answers, async () => {
		expect(await back("member", next)).toBe("connected");
	});
	expect(await stored()).toEqual({
		...first,
		github_login: "octo-2",
		access_token: "t-2",
		refresh_token: null,
		scope: null,
		access_hours: null,
		refresh_hours: null,
	});
	expect(await age("github_user_grant", "updated_at", first.id)).toBeLessThan(
		60,
	);
});

test("K2 a GitHub user token: renewed in time, kept to its owner, revoked on the way out", async () => {
	const { getUsableDelegatedToken: usable } = await load(
		"github-delegation/index.ts",
	);
	await pg`INSERT INTO github_user_grant (id, user_id, provider_id, github_user_id, github_login, access_token, refresh_token, access_token_expires_at)
		VALUES ('gg-admin', 'admin', 'github-delegation', '7', 'boss', 'admin-token', 'admin-refresh', ${inHours(1)}),
			('gg-other', 'member', 'another-provider', '8', 'x', 'wrong-token', 'wrong-refresh', NULL),
			('gg-viewer', 'viewer', 'another-provider', '9', 'y', 'wrong-token-2', 'wrong-refresh', NULL)`;
	const refresh = (who: string) =>
		ask(who, "POST", "/github-delegation/refresh");
	await github({}, async () => {
		expect(await usable("member")).toBe("t-2");
		expect(await usable("admin")).toBe("admin-token");
		expect(await usable("viewer")).toBeNull();
		// No refresh token: it cannot be renewed.
		expect((await refresh("member")).status).toBe(409);
		expect((await refresh("viewer")).status).toBe(409);
		await pg`UPDATE github_user_grant SET access_token_expires_at = ${inHours(0.05)} WHERE user_id = 'member'`;
		expect(await usable("member")).toBeNull();
	});
	await pg`UPDATE github_user_grant SET refresh_token = 'r-2', scope = 'old', updated_at = ${AT}
		WHERE user_id = 'member' AND provider_id = 'github-delegation'`;
	let answer: Record<string, unknown> = {
		access_token: "t-3",
		expires_in: 7200,
	};
	const sent: string[] = [];
	const answers = {
		[TOKEN]: ({ body }: { body: string }) => {
			sent.push(new URLSearchParams(body).get("refresh_token") ?? "");
			return Response.json(answer);
		},
	};
	const stored = async () =>
		(
			await pg`SELECT access_token, refresh_token, scope,
				round(extract(epoch FROM access_token_expires_at - (now() AT TIME ZONE 'UTC')) / 60)::int AS minutes
				FROM github_user_grant WHERE user_id = 'member' AND provider_id = 'github-delegation'`
		)[0];
	await github(answers, async () => {
		expect(await usable("member")).toBe("t-3");
		expect(await stored()).toEqual({
			access_token: "t-3",
			refresh_token: "r-2",
			scope: "old",
			minutes: 120,
		});
		answer = {
			access_token: "t-4",
			refresh_token: "r-4",
			refresh_token_expires_in: 60,
			scope: "new",
		};
		expect((await refresh("member")).status).toBe(204);
	});
	expect(sent).toEqual(["r-2", "r-2"]);
	expect(await stored()).toEqual({
		access_token: "t-4",
		refresh_token: "r-4",
		scope: "new",
		minutes: null,
	});
	const [{ id }] =
		await pg`SELECT id FROM github_user_grant WHERE access_token = 't-4'`;
	expect(await age("github_user_grant", "updated_at", id)).toBeLessThan(60);

	const leave = (who: string) =>
		ask(who, "DELETE", "/github-delegation/disconnect");
	const revoked: string[] = [];
	const left = async () =>
		(await pg`SELECT access_token AS t FROM github_user_grant ORDER BY t`).map(
			(g) => g.t,
		);
	await github(
		{ [REVOKE]: () => new Response(null, { status: 500 }) },
		async () => {
			expect((await leave("member")).status).toBe(502);
		},
	);
	expect(await left()).toEqual([
		"admin-token",
		"t-4",
		"wrong-token",
		"wrong-token-2",
	]);
	await github(
		{
			[REVOKE]: ({ body }) => {
				revoked.push(JSON.parse(body).access_token);
				return new Response(null, { status: 204 });
			},
		},
		async () => {
			expect((await leave("member")).status).toBe(204);
			expect((await leave("viewer")).status).toBe(204);
		},
	);
	expect(revoked).toEqual(["t-4"]);
	expect(await left()).toEqual(["admin-token", "wrong-token", "wrong-token-2"]);
});

const INSTALLS = "GET api.github.com/user/installations";
const installation = (id: number, login = "acme") => ({
	id,
	account: { id: 500 + id, login, type: "Organization", avatar_url: "pic" },
	repository_selection: "selected",
	permissions: { issues: "write", contents: "read" },
});

test("L1 an org's GitHub installations: seen by its members, linked by who administers both", async () => {
	const query = "organizationId=org-a";
	const list = await get("viewer", `/organization-github?${query}`);
	const row = (
		id: string,
		installationId: number,
		login: string,
		type: string,
		permissions: object | null,
	) => ({
		id,
		organizationId: "org-a",
		installationId,
		accountId: installationId - 10,
		accountLogin: login,
		accountType: type,
		accountAvatarUrl: null,
		repositorySelection: null,
		permissions,
		createdAt: AT_JSON,
		updatedAt: AT_JSON,
	});
	expect(list.text).toBe(
		JSON.stringify([
			row("i-1", 11, "acme", "Organization", { a: "y", b: "x" }),
			row("i-2", 12, "solo", "User", null),
		]),
	);
	for (const who of ["other", "nobody"])
		for (const path of ["", "/repositories", "/available", "/install-url"])
			expect(
				(await get(who, `/organization-github${path}?${query}`)).status,
			).toBe(403);
	const link = (who: string, installationId: number) =>
		ask(who, "POST", "/organization-github", {
			organizationId: "org-a",
			installationId,
		});
	expect((await link("admin", 20)).status).toBe(503);
	expect(
		(await get("viewer", `/organization-github/repositories?${query}`)).status,
	).toBe(503);

	const restore = env({
		GITHUB_APP_ID: "1",
		GITHUB_APP_NAME: "app",
		// The process keeps one App: `kaneo-sql-6` signs its webhooks with this.
		GITHUB_WEBHOOK_SECRET: "app-webhook-secret-33dd",
		GITHUB_PRIVATE_KEY: generateKeyPairSync("rsa", {
			modulusLength: 2048,
			publicKeyEncoding: { type: "spki", format: "pem" },
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
		}).privateKey,
	});
	resources.push(restore);
	const answers = {
		[INSTALLS]: ({ auth }: { auth: string }) => {
			expect(auth).toBe("token admin-token");
			return Response.json({
				total_count: 2,
				installations: [installation(20), installation(11)],
			});
		},
		"GET api.github.com/app/installations/20": () =>
			Response.json(installation(20, "renamed")),
		"GET api.github.com/app/installations/11": () =>
			Response.json(installation(11, "acme-2")),
	};
	await github(answers, async () => {
		for (const who of ["member", "viewer", "other", "nobody"])
			expect((await link(who, 20)).status, who).toBe(403);
		const made = await link("admin", 20);
		const saved = JSON.parse(made.text);
		expect(made.text).toBe(
			JSON.stringify({
				id: saved.id,
				organizationId: "org-a",
				installationId: 20,
				accountId: 520,
				accountLogin: "renamed",
				accountType: "Organization",
				accountAvatarUrl: "pic",
				repositorySelection: "selected",
				permissions: { issues: "write", contents: "read" },
				createdAt: saved.createdAt,
				updatedAt: saved.updatedAt,
			}),
		);
		expect(saved.id).toMatch(/^[a-z0-9]{24}$/);
		// Linking again refreshes it, and touches no other org's.
		expect(JSON.parse((await link("admin", 11)).text)).toMatchObject({
			id: "i-1",
			accountId: 511,
			accountLogin: "acme-2",
			accountAvatarUrl: "pic",
			createdAt: AT_JSON,
		});
		expect(
			await age("organization_github_installation", "updated_at", "i-1"),
		).toBeLessThan(60);
		expect(
			(
				await pg`SELECT account_login AS l FROM organization_github_installation WHERE id = 'i-3'`
			)[0].l,
		).toBe("acme");
		const theirs = await link("admin", 99);
		expect([theirs.status, theirs.text]).toEqual([
			403,
			"You do not administer this GitHub App installation",
		]);
	});

	const repos: string[] = [];
	const token = (id: number) => ({
		[`POST api.github.com/app/installations/${id}/access_tokens`]: () => {
			repos.push(String(id));
			return Response.json(
				{
					token: `i-${id}`,
					expires_at: "2099-01-01T00:00:00Z",
					permissions: {},
				},
				{ status: 201 },
			);
		},
	});
	await github(
		{
			...token(11),
			...token(12),
			...token(20),
			"GET api.github.com/installation/repositories": () =>
				Response.json({ total_count: 0, repositories: [] }),
		},
		async () => {
			expect(
				(await get("viewer", `/organization-github/repositories?${query}`))
					.text,
			).toBe("[]");
		},
	);
	expect(repos.sort()).toEqual(["11", "12", "20"]);

	const unlink = (who: string, id: string | number) =>
		ask(who, "DELETE", `/organization-github/${id}?${query}`);
	for (const who of ["member", "viewer", "other", "nobody"])
		expect((await unlink(who, 11)).status, who).toBe(403);
	expect((await unlink("admin", 11)).text).toBe('{"success":true}');
	expect((await unlink("admin", 999)).status).toBe(200);
	// Not an integer that the column can hold: refused, as before.
	for (const id of ["abc", "1.5", "99999999999"])
		expect((await unlink("admin", id)).status, id).toBe(500);
	expect(
		await pg`SELECT organization_id AS org, installation_id AS i FROM organization_github_installation ORDER BY 1, 2`,
	).toEqual([
		{ org: "org-a", i: 12 },
		{ org: "org-a", i: 20 },
		{ org: "org-b", i: 11 },
	] as never);
});

const installed = async (
	who: string,
	installationId: number,
	state: string,
) => {
	const res = await get(
		who,
		`/organization-github/install-callback?installation_id=${installationId}&state=${encodeURIComponent(state)}`,
	);
	expect(res.status).toBe(303);
	return new URL(res.headers.get("location") ?? "").searchParams.get(
		"github-install",
	);
};
const installState = async (who: string) =>
	new URL(
		JSON.parse(
			(await get(who, "/organization-github/install-url?organizationId=org-a"))
				.text,
		).url,
	).searchParams.get("state") ?? "";
const linkedTo = async (installationId: number) =>
	(
		await pg`SELECT organization_id AS org FROM organization_github_installation WHERE installation_id = ${installationId}`
	).map((r) => r.org);

test("L2 coming back from GitHub links the installation the person administers", async () => {
	const state = await installState("admin");
	expect(
		(
			await get(
				"viewer",
				"/organization-github/install-url?organizationId=org-a",
			)
		).status,
	).toBe(403);
	const answers = {
		[INSTALLS]: () =>
			Response.json({ total_count: 1, installations: [installation(30)] }),
		"GET api.github.com/app/installations/30": () =>
			Response.json(installation(30)),
	};
	await github(answers, async () => {
		expect(await installed("owner", 30, state)).toBe("failed");
		expect(await linkedTo(30)).toEqual([]);
		expect(await installed("admin", 30, state)).toBe("connected");
	});
	expect(await linkedTo(30)).toEqual(["org-a"]);
});

test("L3 fixed: coming back from GitHub cannot link an installation of somebody else", async () => {
	const answers = {
		[INSTALLS]: () =>
			Response.json({ total_count: 1, installations: [installation(31)] }),
		"GET api.github.com/app/installations/31": () =>
			Response.json(installation(31)),
		"GET api.github.com/app/installations/40": () =>
			Response.json(installation(40, "victim")),
	};
	await github(answers, async () => {
		const state = await installState("admin");
		// The number is in the address, so whoever has a state can choose it.
		expect(await installed("admin", 40, state)).toBe("failed");
		expect(await linkedTo(40)).toEqual([]);
		// Without a GitHub identity there is nothing to check it against.
		expect(await installed("owner", 31, await installState("owner"))).toBe(
			"failed",
		);
		// The person may have lost the right since the link was made.
		await pg`UPDATE organization_member SET role = 'member' WHERE id = 'm-admin'`;
		expect(await installed("admin", 31, state)).toBe("failed");
		await pg`UPDATE organization_member SET role = 'admin' WHERE id = 'm-admin'`;
		expect(await linkedTo(31)).toEqual([]);
		expect(await installed("admin", 31, state)).toBe("connected");
	});
	expect(await linkedTo(31)).toEqual(["org-a"]);
});
