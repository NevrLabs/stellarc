import {
	afterAll,
	beforeAll,
	beforeEach,
	expect,
	setDefaultTimeout,
	spyOn,
	test,
} from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { websocket } from "@hono/bun";
import { HTTPException } from "hono/http-exception";
import nodemailer from "nodemailer";
import { disposablePostgres, quiet } from "../helpers/postgres";

/**
 * Activity, comments, notifications, external links, the chat and webhook
 * integrations and the scheduler of the old Kaneo tree.
 *
 * The snapshots were recorded from the Drizzle code before its queries became
 * plain SQL (ADR 0022): status, body bytes, published events, stored rows and
 * what was sent out. Generated ids and the current time are replaced; a time
 * that is off by whole hours stays visible as `<now+7h>`, because the database
 * does not run in UTC.
 *
 * Nothing leaves this process: `fetch` and the mail transport are fakes.
 */
const L = "../../packages/kaneo-legacy/src";
setDefaultTimeout(60_000);
const resources: Array<() => Promise<void> | void> = [];
let base = "";
let pg: Awaited<ReturnType<typeof disposablePostgres>>["sql"];

type Who = "own" | "mem" | "fol" | "view" | "out" | "gone" | "key" | "none";
const RAW_KEY = "kaneo-sql-5-read-only-key";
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
	"comment.created",
	"comment.updated",
	"comment.deleted",
	"notification.created",
	"integration.created",
	"integration.updated",
	"integration.deleted",
];

const plain = (text: string) =>
	text
		.replace(
			/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+\d\d:\d\d)?/g,
			(at) => {
				const zoned = /\+\d\d:\d\d$/.test(at) ? at : `${at.slice(0, 19)}Z`;
				const hours =
					(Date.parse(zoned.replace(" ", "T")) - Date.now()) / 3_600_000;
				const whole = Math.round(hours) || 0;
				if (Math.abs(hours) > 14 || Math.abs(hours - whole) > 0.1) return at;
				return whole ? `<now${whole > 0 ? "+" : ""}${whole}h>` : "<now>";
			},
		)
		.replace(/(?<![a-z0-9])[a-z][a-z0-9]{23}(?![a-z0-9])/g, "<id>");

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
		body: /^[{[]/.test(text) ? JSON.parse(text) : text,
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
		...published.map(plain).sort(),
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
/** Notifications as they were stored, without their ids. */
const told = async (where = "true") =>
	(
		await pg.unsafe(`SELECT user_id, type, title, content, event_data, is_read, resource_type, resource_id
			FROM notification WHERE id NOT LIKE 'n-%' AND ${where}
			ORDER BY user_id, type, resource_id, event_data::text`)
	).map((row) => plain(JSON.stringify(row)));
const forget = () => pg`DELETE FROM notification WHERE id NOT LIKE 'n-%'`;
const load = (path: string) => import(`${L}/${path}`);
const publish = async (type: string, data: object) =>
	(await load("events/index.ts")).publishEvent(type, data);

/** What was sent out: `url`, headers that matter, body. */
type Sent = { url: string; headers: Record<string, string>; body: string };
const sent: Sent[] = [];
const SECRETS: Record<string, string> = {
	"https://hook.test/in": "a long secret",
	"https://hook.test/mem": "s3",
};
/** Urls that answer 500. */
const broken = new Set<string>();
/** Urls that send a request on to another. */
const moved = new Map<string, string>();
/** Happens while a message is on its way. */
let whileSending: (() => Promise<unknown>) | undefined;
const outbox = () => {
	const lines = sent.map(
		(s) => `${s.url} ${JSON.stringify(s.headers)} ${s.body}`,
	);
	sent.length = 0;
	return lines.map(plain).sort();
};

/** Events and deliveries run after the answer: wait until nothing changes. */
const settled = () => quiet(pg, () => sent.length);

const setEnv = (values: Record<string, string>) => {
	const before = Object.keys(values).map((k) => [k, process.env[k]] as const);
	Object.assign(process.env, values);
	resources.push(() => {
		for (const [name, value] of before)
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	});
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
	setEnv({
		KANEO_CLIENT_URL: "http://localhost:5273",
		KANEO_API_URL: "http://localhost",
		NOTIFICATION_SECRET_ENCRYPTION_KEY: "kaneo-sql-5-secret",
		// The destinations below exist only in the fake `fetch`.
		KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS: "true",
		// Nothing connects to it: `sendMail` is replaced below.
		SMTP_HOST: "127.0.0.1",
		SMTP_FROM: "kaneo@k5.test",
	});

	const real = globalThis.fetch;
	const fake = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const url = input instanceof Request ? input.url : String(input);
		if (base && url.startsWith(base)) return real(input, init);
		const {
			authorization,
			title,
			click,
			"x-kaneo-signature": signature,
		} = Object.fromEntries(new Headers(init?.headers)) as Record<
			string,
			string
		>;
		const body = String(init?.body ?? "");
		const signed =
			signature &&
			(signature ===
			createHmac("sha256", SECRETS[url] ?? "")
				.update(body)
				.digest("hex")
				? "right"
				: "wrong");
		const shown = Object.entries({ authorization, title, click, signed });
		sent.push({
			url,
			headers: Object.fromEntries(shown.filter(([, value]) => value)),
			body,
		});
		await Promise.race([
			whileSending?.(),
			new Promise((_, reject) =>
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				),
			),
		]);
		const to = moved.get(url);
		if (to)
			return init?.redirect === "manual"
				? Response.redirect(to, 307)
				: fake(to, init);
		return broken.has(url)
			? new Response("no", { status: 500 })
			: Response.json({ ok: true });
	};
	globalThis.fetch = Object.assign(fake, real) as typeof fetch;
	resources.push(() => {
		globalThis.fetch = real;
	});
	const mail = spyOn(
		Object.getPrototypeOf(nodemailer.createTransport({})),
		"sendMail",
	).mockImplementation((async (message: { to: string; subject: string }) => {
		sent.push({
			url: `mailto:${message.to}`,
			headers: {},
			body: message.subject,
		});
	}) as never);
	resources.push(() => mail.mockRestore());

	const legacy = await load("index.ts");
	const { __resetPluginRegistryForTests } = await load("plugins/registry.ts");
	__resetPluginRegistryForTests();
	await legacy.runStartupTasks();
	// Its jobs would find the reminders of this fixture first.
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
}, 120_000);

afterAll(async () => {
	while (resources.length) await resources.pop()?.();
});

beforeEach(() => {
	sent.length = 0;
	broken.clear();
	moved.clear();
	whileSending = undefined;
});

const seed = async () => {
	const key = createHash("sha256").update(RAW_KEY).digest("base64url");
	await pg.unsafe(`
		INSERT INTO organization (id, name, slug, created_at) VALUES
			('o1', 'Org One', 'one', '2021-01-01'), ('o2', 'Org Two', 'two', '2021-01-01');
		INSERT INTO "user" (id, name, email, email_verified, image, locale) VALUES
			('u-own', 'Ann', 'ann@k5.test', true, NULL, NULL), ('u-mem', 'Ben', 'ben@k5.test', true, 'ben.png', 'de-DE'),
			('u-fol', 'Flo', 'flo@k5.test', true, NULL, NULL), ('u-view', 'Cid', 'cid@k5.test', true, NULL, NULL),
			('u-out', 'Dee', 'dee@k5.test', true, NULL, NULL), ('u-gone', 'Gus', 'gus@k5.test', true, NULL, NULL);
		INSERT INTO organization_member (id, organization_id, user_id, role, joined_at) VALUES
			('om1', 'o1', 'u-own', 'owner', now()), ('om2', 'o1', 'u-mem', 'member', now()),
			('om3', 'o1', 'u-view', 'viewer', now()), ('om4', 'o2', 'u-out', 'owner', now()),
			('om5', 'o1', 'u-fol', 'member', now());
		INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
			SELECT 's' || id, 'session-token-of-' || substr(id, 3), id, now() + interval '2 days', now(), now()
			FROM "user" WHERE id LIKE 'u-%';
		INSERT INTO apikey (id, name, key, enabled, reference_id, permissions, created_at, updated_at) VALUES
			('k-read', 'read', '${key}', true, 'u-own', '{"task":["read"],"organization":["read"]}', now(), now());
		INSERT INTO board (id, organization_id, slug, name, created_at, org_privilege) VALUES
			('b1', 'o1', 'one', 'Main <1>', '2021-01-01', NULL), ('b2', 'o1', 'two', 'Second', '2021-01-02', NULL),
			('b3', 'o1', 'thr', 'Third', '2021-01-03', NULL), ('b-due', 'o1', 'due', 'Due', '2021-01-04', NULL),
			('b-hid', 'o1', 'hid', 'Hidden', '2021-01-05', 'none'), ('b-vis', 'o1', 'vis', 'Visible', '2021-01-06', 'view'),
			('c1', 'o2', 'cee', 'Their board', '2021-01-07', NULL);
		INSERT INTO "column" (id, board_id, name, slug, position, icon, is_final) VALUES
			('b1-doing', 'b1', 'In Arbeit', 'in-progress', 1, 'Zap', false), ('b1-done', 'b1', 'Done', 'done', 2, NULL, true),
			('b2-doing', 'b2', 'Elsewhere', 'in-progress', 1, 'X', false), ('b-due-doing', 'b-due', 'Doing', 'in-progress', 1, NULL, false),
			('b-due-done', 'b-due', 'Done', 'done', 2, NULL, true), ('c1-doing', 'c1', 'Their column', 'in-progress', 1, NULL, false);
		INSERT INTO task (id, board_id, number, assignee_id, title, status, column_id, priority, created_at, updated_at) VALUES
			('t1', 'b1', 1, 'u-mem', 'alpha & <b>', 'in-progress', 'b1-doing', 'no-priority', '2021-03-01', '2021-04-09'),
			('t2', 'b1', 2, NULL, 'bravo', 'planned', NULL, NULL, '2021-03-02', '2021-04-08'),
			('t3', 'b1', NULL, NULL, 'charlie', 'done', 'b1-done', 'high', '2021-03-03', '2021-04-07'),
			('t4', 'b1', 4, NULL, 'delta', 'in-progress', 'b2-doing', 'low', '2021-03-04', '2021-04-06'),
			('t5', 'b1', 5, 'u-mem', 'echo', 'in-progress', 'b1-doing', 'low', '2021-03-05', '2021-04-05'),
			('t6', 'b2', 6, 'u-mem', 'foxtrot', 'in-progress', 'b2-doing', 'low', '2021-03-06', '2021-04-04'),
			('t-hid', 'b-hid', 1, NULL, 'hidden', 'planned', NULL, 'low', '2021-03-07', '2021-04-03'),
			('t-vis', 'b-vis', 1, NULL, 'visible', 'planned', NULL, 'low', '2021-03-08', '2021-04-02'),
			('t-c', 'c1', 1, NULL, 'their task', 'in-progress', 'c1-doing', 'low', '2021-03-09', '2021-04-01');
		INSERT INTO activity (id, task_id, type, user_id, content, event_data, edit_history, external_user_name,
				external_user_avatar, external_source, external_url, created_at, updated_at) VALUES
			('a1', 't2', 'created', 'u-own', NULL, '{"b":1,"a":[2]}', '[]', NULL, NULL, NULL, NULL, '2021-05-01 00:00:00.123999', '2021-05-01'),
			('a2', 't2', 'comment', 'u-mem', E'one\\n\\ntwo', NULL, '[{"content":"zero","editedAt":"2021-05-02T00:00:00.000Z","userId":"u-mem"}]', NULL, NULL, NULL, NULL, '2021-05-03', '2021-05-04'),
			('a3', 't2', 'comment', NULL, 'from afar', 'null', '[]', 'octo', 'octo.png', 'github', 'https://g.test/1', '2021-05-02', '2021-05-02'),
			('a4', 't2', 'comment', NULL, 'from nobody', NULL, '[]', NULL, NULL, NULL, NULL, '2021-05-04', '2021-05-04'),
			('a5', 't2', 'comment', 'u-mem', NULL, NULL, '[]', NULL, NULL, NULL, NULL, '2021-05-05', '2021-05-05'),
			('a6', 't2', 'comment', 'u-own', 'by the owner', NULL, '[]', 'shadow', 'shadow.png', NULL, NULL, '2021-05-06', '2021-05-06'),
			('a7', 't2', 'status_changed', 'u-mem', 'not a comment', NULL, '[]', NULL, NULL, NULL, NULL, '2021-05-07', '2021-05-07'),
			('a8', 't-hid', 'comment', 'u-mem', 'on hidden', NULL, '[]', NULL, NULL, NULL, NULL, '2021-05-08', '2021-05-08'),
			('a9', 't-c', 'comment', 'u-out', 'theirs', NULL, '[]', NULL, NULL, NULL, NULL, '2021-05-09', '2021-05-09');
		INSERT INTO flag_type (id, board_id, name, color, position) VALUES ('ft1', 'b1', 'Blocked', 'red', 1), ('ft2', 'b1', 'Help', NULL, 0),
			('ft-c', 'c1', 'Their flag', 'blue', 0);
		INSERT INTO task_flag (id, task_id, flag_type_id, flagged_by, resolved_at, created_at, updated_at) VALUES
			('fl1', 't1', 'ft2', 'u-own', NULL, '2021-01-01', '2021-01-01'), ('fl2', 't1', 'ft1', 'u-own', NULL, '2021-01-02', '2021-01-02'),
			('fl3', 't1', 'ft2', 'u-own', '2021-01-04', '2021-01-03', '2021-01-04'), ('fl4', 't2', 'ft2', 'u-own', NULL, '2021-01-03', '2021-01-03'),
			('fl-c', 't-c', 'ft-c', 'u-out', NULL, '2021-01-01', '2021-01-01');
	`);
};

test("A1 activities and comments of a task: every column, in order", async () => {
	for (const path of ["/activity/t2", "/comment/t2", "/activity/t3"])
		expect(await said("view", "GET", path)).toMatchSnapshot(path);
});

test("A2 recording an activity", async () => {
	const create = (body: object) =>
		said("mem", "POST", "/activity/create", {
			taskId: "t3",
			userId: "u-mem",
			message: "hello",
			type: "note",
			...body,
		});
	expect(await create({})).toMatchSnapshot("plain");
	expect(await create({ message: null, eventData: null })).toMatchSnapshot(
		"nothing",
	);
	expect(
		await create({ eventData: { z: [1, { y: null }], a: "ü" } }),
	).toMatchSnapshot("with data");
	expect(
		await stored("activity", "task_id = 't3'", "created_at"),
	).toMatchSnapshot("stored");
	await pg`DELETE FROM activity WHERE task_id = 't3'`;
});

test("A3 what happens to a task is recorded as an activity", async () => {
	const by = { taskId: "t3", userId: "u-mem" };
	await publish("task.created", {
		taskId: "t3",
		currentUserId: "u-mem",
		type: "created",
		content: "ignored",
	});
	await publish("task.created", { taskId: "t3", type: "created" });
	await publish("task.moved", {
		...by,
		type: "moved",
		fromBoardId: "b2",
		fromBoardName: "Second",
		toBoardId: "b1",
		toBoardName: "Main",
		oldStatus: "a",
		newStatus: "b",
		extra: 1,
	});
	await publish("task.due_date_changed", {
		...by,
		type: "due_date_changed",
		oldDueDate: null,
		newDueDate: new Date("2021-09-09T09:09:09.009Z"),
	});
	await publish("task.assignee_changed", {
		...by,
		type: "assignee_changed",
		newAssigneeId: "u-mem",
		newAssignee: "Ben",
	});
	await publish("task.flag_resolved", {
		...by,
		type: "flag_resolved",
		flagId: "fl1",
		flagTypeId: "ft1",
		targetUserId: null,
		targetTeamId: null,
		resolveNote: "fixed",
	});
	await settled();
	expect(await stored("activity", "task_id = 't3'", "type")).toMatchSnapshot();
	await pg`DELETE FROM activity WHERE task_id = 't3'`;
	await forget();
});

const mention = (id: string) => `<kaneo-mention id="${id}"></kaneo-mention>`;

test("A4 a comment: its answer, followers, and who is told", async () => {
	await pg`INSERT INTO task_follower (id, task_id, user_id) VALUES ('f1', 't5', 'u-fol'), ('f2', 't5', 'u-mem')`;
	await pg`INSERT INTO activity (id, task_id, type, user_id, created_at) VALUES ('a-t5', 't5', 'created', 'u-view', '2021-01-01'),
		('a-t5b', 't5', 'status_changed', 'u-view', '2021-01-02'), ('a-t5c', 't5', 'synced', NULL, '2021-01-03')`;
	const long = "x".repeat(200);
	expect(
		await said("own", "POST", "/activity/comment", {
			taskId: "t5",
			comment: long,
		}),
	).toMatchSnapshot("activity/comment");
	await settled();
	// The assignee, a follower and somebody who took part; not the author.
	expect(await told()).toMatchSnapshot("told of a comment");
	await forget();

	const about = `hi ${mention("u-fol")} ${mention("u-own")} ${mention("u-fol")}`;
	expect(
		await said("own", "POST", "/comment/t5", { content: about }),
	).toMatchSnapshot("comment/:taskId");
	await settled();
	expect(await told()).toMatchSnapshot("told of a mention");
	await forget();
	await said("mem", "POST", "/comment/t5", { content: "by the assignee" });
	await settled();
	expect(await told()).toMatchSnapshot("told by the assignee");
	await forget();
	expect(
		(
			await pg`SELECT user_id FROM task_follower WHERE task_id = 't5' ORDER BY user_id`
		).map((f) => f.user_id),
	).toEqual(["u-fol", "u-mem", "u-own"]);
	expect(
		await stored("activity", "task_id = 't5'", "created_at"),
	).toMatchSnapshot("stored");
	expect((await call("own", "POST", "/comment/t5", {})).status).toBe(400);
	expect(
		(await call("own", "POST", "/comment/t5", { content: "" })).status,
	).toBe(400);
});

test("A5 a comment goes to the issue that the task follows, and to no other", async () => {
	await pg.unsafe(`
		INSERT INTO repo (id, organization_id, provider, owner, name, url) VALUES ('r1', 'o1', 'github', 'acme', 'app', 'https://g.test');
		INSERT INTO repo_issue (id, repo_id, number, title, state, url) VALUES ('ri1', 'r1', 7, 'Issue', 'open', 'https://g.test/7');
		INSERT INTO task_repo_item_link (id, task_id, repo_issue_id, sync_enabled) VALUES ('rl1', 't4', 'ri1', true), ('rl2', 't3', 'ri1', false);
	`);
	const comment = async (task: string) =>
		(await call("mem", "POST", `/comment/${task}`, { content: "to github?" }))
			.status;
	// This instance has no GitHub app, so the attempt itself is the sign.
	expect(await comment("t4")).toBeGreaterThanOrEqual(400);
	expect(await comment("t3")).toBe(200);
	expect(await comment("t5")).toBe(200);
	// A link to its issue means that the integration mirrors the comment.
	await pg`INSERT INTO external_link (id, task_id, resource_type, external_id, url) VALUES
		('x-pr', 't4', 'pull_request', '8', 'https://g.test/8'), ('x-other', 't5', 'issue', '7', 'https://g.test/7')`;
	expect(await comment("t4")).toBeGreaterThanOrEqual(400);
	await pg`UPDATE external_link SET resource_type = 'issue' WHERE id = 'x-pr'`;
	expect(await comment("t4")).toBe(200);
	expect(sent).toEqual([]);
	await settled();
	await pg`DELETE FROM external_link`;
	await pg`DELETE FROM repo`;
	await pg`DELETE FROM activity WHERE content = 'to github?'`;
	await pg`DELETE FROM task_follower WHERE task_id IN ('t3', 't4')`;
	await forget();
});

test("A6 a comment is changed and deleted by its author only", async () => {
	await pg`INSERT INTO activity (id, task_id, type, user_id, content, created_at, updated_at) VALUES
		('e1', 't3', 'comment', 'u-mem', 'first', '2021-06-01', '2021-06-01'), ('e2', 't3', 'comment', 'u-mem', 'second', '2021-06-02', '2021-06-02'),
		('e3', 't3', 'comment', 'u-own', 'the owner''s', '2021-06-03', '2021-06-03'), ('e4', 't3', 'status_changed', 'u-mem', 'an event', '2021-06-04', '2021-06-04')`;
	const put = (activityId: string, comment: string) =>
		said("mem", "PUT", "/activity/comment", { activityId, comment });
	expect(await put("e1", "changed")).toMatchSnapshot("changed");
	expect(await put("e1", "changed")).toMatchSnapshot("the same again");
	expect(
		await said("mem", "PUT", "/comment/e1", { content: "changed twice" }),
	).toMatchSnapshot("changed by the other route");
	const refusal = "404 Comment not found or you are not the author";
	expect(await put("e3", "mine now")).toBe(refusal);
	expect(await put("e4", "not a comment")).toBe(refusal);
	expect(await said("mem", "PUT", "/comment/e3", { content: "mine now" })).toBe(
		refusal,
	);
	const drop = (activityId: string) =>
		said("mem", "DELETE", "/activity/comment", { activityId });
	expect(await drop("e3")).toBe(refusal);
	expect(await drop("e4")).toBe(refusal);
	expect(await said("mem", "DELETE", "/comment/e3")).toBe(refusal);
	expect(await stored("activity", "id LIKE 'e_'")).toMatchSnapshot("stored");
	expect(await drop("e1")).toMatchSnapshot("deleted");
	expect(await said("mem", "DELETE", "/comment/e2")).toMatchSnapshot(
		"deleted by the other route",
	);
	expect(
		(await pg`SELECT id FROM activity WHERE id LIKE 'e_' ORDER BY id`).map(
			(a) => a.id,
		),
	).toEqual(["e3", "e4"]);
	await pg`DELETE FROM activity WHERE task_id = 't3'`;
	// The event names the board of the comment's own task.
	await pg`INSERT INTO activity (id, task_id, type, user_id, content) VALUES ('e6', 't6', 'comment', 'u-mem', 'elsewhere')`;
	for (const answer of [await put("e6", "changed"), await drop("e6")])
		expect(answer).toContain('"boardId":"b2"');
});

test("A7 who may not is refused, and nothing is stored", async () => {
	const rows = async () =>
		JSON.stringify([
			await stored("activity", "true"),
			await stored("external_link", "true"),
			await stored("integration", "true"),
			await stored("task_follower", "true"),
		]);
	await pg`INSERT INTO external_link (id, task_id, resource_type, external_id, url) VALUES ('x-ref', 't2', 'link', 'https://x.test', 'https://x.test')`;
	const slack = {
		webhookUrl: "https://hooks.slack.com/services/A/B/C",
	};
	const chat = (name: string, body: object) =>
		(
			[
				["GET", undefined],
				["POST", body],
				["PATCH", { isActive: false }],
				["DELETE", undefined],
			] as const
		).map(
			([method, sent]) =>
				[method, `/${name}-integration/board/`, sent, "board"] as const,
		);
	const routes = [
		["GET", "/activity/", undefined, "task"],
		["POST", "/activity/create", { userId: "?", message: "m", type: "x" }, ""],
		["POST", "/activity/comment", { comment: "c" }, ""],
		["GET", "/comment/", undefined, "task"],
		["POST", "/comment/", { content: "c" }, "task"],
		["GET", "/external-link/task/", undefined, "task"],
		["POST", "/external-link", { url: "https://y.test" }, ""],
		...chat("slack", slack),
		...chat("discord", {
			webhookUrl: "https://discord.com/api/webhooks/1/abc",
		}),
		...chat("generic-webhook", { webhookUrl: "https://hook.test/x" }),
		...chat("telegram", {
			botToken: `12345678:${"a".repeat(35)}`,
			chatId: "1",
		}),
	] as const;
	const before = await rows();
	const lines: string[] = [];
	for (const [method, path, body, on] of routes)
		for (const [who, task, board] of [
			["none", "t2", "b1"],
			["out", "t2", "b1"],
			["gone", "t2", "b1"],
			["mem", "t-c", "c1"],
			["mem", "t-hid", "b-hid"],
			["mem", "t-vis", "b-vis"],
			["mem", "nope", "nope"],
			["view", "t2", "b1"],
			["key", "t2", "b1"],
		] as const) {
			// Reading is allowed there.
			if (method === "GET" && (task === "t-vis" || who === "view")) continue;
			if (method === "GET" && who === "key") continue;
			// Fixed on the way, see E4.
			if (path === "/external-link" && (who === "view" || who === "key"))
				continue;
			const at = on === "task" ? task : on === "board" ? board : "";
			const res = await call(
				who,
				method,
				`${path}${at}`,
				body && {
					...body,
					...(on === "" && { taskId: task }),
					...("userId" in body && { userId: `u-${who}` }),
				},
			);
			lines.push(`${method} ${path} ${who} ${task}: ${res.status} ${res.text}`);
			expect(res.status).toBeGreaterThanOrEqual(400);
		}
	for (const [who, id] of [
		["none", "a2"],
		["out", "a2"],
		["gone", "a2"],
		["out", "a9x"],
		["mem", "a8"],
		["mem", "a9"],
	] as const)
		for (const [method, path, body] of [
			["PUT", "/activity/comment", { activityId: id, comment: "c" }],
			["DELETE", "/activity/comment", { activityId: id }],
			["PUT", `/comment/${id}`, { content: "c" }],
			["DELETE", `/comment/${id}`, undefined],
		] as const) {
			const res = await call(who, method, path, body);
			lines.push(`${method} ${path} ${who} ${id}: ${res.status} ${res.text}`);
			expect(res.status).toBeGreaterThanOrEqual(400);
		}
	for (const [who, task] of [
		["none", "t2"],
		["out", "t2"],
		["mem", "t1"],
	] as const) {
		const path = `/external-link/x-ref?taskId=${task}`;
		lines.push(`DELETE ${path} ${who}: ${await said(who, "DELETE", path)}`);
	}
	expect(lines.join("\n")).toMatchSnapshot();
	expect(await rows()).toBe(before);
	await pg`DELETE FROM external_link`;
});

test("N1 the inbox: fifty newest, with the task as it is now", async () => {
	await pg.unsafe(`
		INSERT INTO notification (id, user_id, title, content, type, event_data, is_read, resource_id, resource_type, created_at, updated_at) VALUES
			('n-1', 'u-mem', 'T', 'C', 'info', NULL, false, NULL, NULL, '2021-01-01 00:00:00.123999+00', '2021-01-01'),
			('n-2', 'u-mem', NULL, NULL, 'task_flag_raised', '{"flagTypeName":"Old name","flagTypeColor":"old","boardName":"Old","z":1}', true, 't1', 'task', '2021-01-02', '2021-01-02'),
			('n-3', 'u-mem', NULL, NULL, 'task_comment', NULL, NULL, 't2', 'task', '2021-01-03', '2021-01-03'),
			('n-4', 'u-mem', NULL, NULL, 'task_comment', '[1,2]', false, 't3', 'task', '2021-01-04', '2021-01-04'),
			('n-5', 'u-mem', NULL, NULL, 'task_comment', '{"boardId":"b-old"}', false, 'purged', 'task', '2021-01-05', '2021-01-05'),
			('n-6', 'u-mem', NULL, NULL, 'organization_created', '{"organizationName":"x"}', false, 't1', 'organization', '2021-01-06', '2021-01-06'),
			('n-own', 'u-own', NULL, NULL, 'info', NULL, false, NULL, NULL, '2021-01-07', '2021-01-07');
	`);
	expect(await said("mem", "GET", "/notification")).toMatchSnapshot("inbox");
	expect(await said("mem", "GET", "/notification/unread-count")).toBe(
		'200 {"count":4}',
	);
	await pg`INSERT INTO notification (id, user_id, type, is_read, created_at)
		SELECT 'n-many-' || n, 'u-view', 'info', n % 5 = 0, '2021-01-01'::timestamptz + n * interval '1 minute' FROM generate_series(1, 60) n`;
	const { body } = await call("view", "GET", "/notification");
	expect(body.map((n: { id: string }) => n.id)).toEqual(
		Array.from({ length: 50 }, (_, i) => `n-many-${60 - i}`),
	);
	expect(await said("view", "GET", "/notification/unread-count")).toBe(
		'200 {"count":48}',
	);
	expect(await said("gone", "GET", "/notification/unread-count")).toBe(
		'200 {"count":0}',
	);
});

test("N2 reading and clearing touch one's own notifications only", async () => {
	const others = () => stored("notification", "user_id <> 'u-mem'");
	const before = await others();
	expect(await said("mem", "PATCH", "/notification/n-1/read")).toMatchSnapshot(
		"read",
	);
	expect(await said("mem", "PATCH", "/notification/n-own/read")).toBe(
		"404 Notification not found",
	);
	expect(await said("mem", "PATCH", "/notification/nope/read")).toBe(
		"404 Notification not found",
	);
	expect(await said("mem", "DELETE", "/notification/n-own")).toBe(
		'200 {"success":true}',
	);
	expect(await said("mem", "DELETE", "/notification/n-6")).toBe(
		'200 {"success":true}',
	);
	const mine = () => stored("notification", "user_id = 'u-mem'");
	expect(await mine()).toMatchSnapshot("one read, one deleted");
	expect(await said("mem", "PATCH", "/notification/read-all")).toBe(
		'200 {"success":true}',
	);
	expect(await mine()).toMatchSnapshot("all read");
	expect(await said("mem", "DELETE", "/notification/clear-all")).toBe(
		'200 {"success":true}',
	);
	expect(await mine()).toBe("");
	expect(await others()).toBe(before);
	for (const [method, path] of [
		["GET", ""],
		["GET", "/unread-count"],
		["POST", ""],
		["PATCH", "/n-own/read"],
		["PATCH", "/read-all"],
		["DELETE", "/clear-all"],
		["DELETE", "/n-own"],
	] as const)
		expect(
			(
				await call("none", method, `/notification${path}`, { type: "x" }).catch(
					() => ({ status: 401 }),
				)
			).status,
		).toBe(401);
	expect(await others()).toBe(before);
});

test("N3 a notification is created, unless its kind is turned off", async () => {
	const create = (body: object) =>
		said("mem", "POST", "/notification", { type: "info", ...body });
	expect(
		await create({
			title: "T",
			message: "M",
			eventData: { b: 1, a: { c: [] } },
			relatedEntityId: "t1",
			relatedEntityType: "task",
		}),
	).toMatchSnapshot("everything");
	expect(
		await create({
			type: "",
			title: null,
			eventData: null,
			relatedEntityId: "",
			relatedEntityType: "",
		}),
	).toMatchSnapshot("nothing");
	await settled();
	expect(
		await stored("notification", "user_id = 'u-mem'", "type, title"),
	).toMatchSnapshot("stored");
	await forget();

	const kinds = [
		"task_assignee_changed",
		"task_created",
		"task_comment",
		"task_mention",
		"task_status_changed",
		"task_label_unassigned",
		"due_date_reminder",
		"task_overdue",
		"time_entry_created",
	];
	const lines: string[] = [];
	for (const off of [
		"task_assignment_enabled",
		"task_comment_enabled",
		"task_status_change_enabled",
		"due_date_reminder_enabled",
	]) {
		await pg.unsafe(
			`INSERT INTO user_notification_preference (id, user_id, ${off}) VALUES ('p-mem', 'u-mem', false), ('p-own', 'u-own', true)`,
		);
		for (const type of kinds)
			if ((await create({ type })).startsWith("200 null"))
				lines.push(`${off}: ${type}`);
		await pg`DELETE FROM user_notification_preference`;
	}
	expect(lines.join("\n")).toMatchSnapshot("turned off");
	await settled();
	await forget();
});

test("N4 who is told what about a task", async () => {
	await pg`INSERT INTO task_follower (id, task_id, user_id) VALUES ('f-1', 't1', 'u-fol')`;
	const on = { taskId: "t1", userId: "u-own", type: "x", title: "alpha" };
	const lines: string[] = [];
	const events: Array<[string, object]> = [
		["task.created", { ...on, userId: "u-mem", boardId: "b1" }],
		[
			"task.created",
			{ ...on, userId: "u-mem", currentUserId: "u-mem", boardId: "b1" },
		],
		["organization.created", { organizationId: "o1", organizationName: "One" }],
		[
			"organization.created",
			{ organizationId: "o1", organizationName: "One", ownerId: "u-own" },
		],
		[
			"task.status_changed",
			{ ...on, oldStatus: "a", newStatus: "b", assigneeId: "u-view" },
		],
		["task.assignee_changed", { ...on, newAssigneeId: "u-mem" }],
		["task.assignee_changed", { ...on, newAssigneeId: "u-own" }],
		[
			"task.assignee_changed",
			{ ...on, taskId: "nope", newAssigneeId: "u-mem" },
		],
		["task.title_changed", { ...on, oldTitle: "a", newTitle: "b" }],
		["task.title_changed", { ...on, taskId: "nope" }],
		["task.description_changed", on],
		["task.priority_changed", { ...on, oldPriority: "a", newPriority: "b" }],
		[
			"task.due_date_changed",
			{ ...on, oldDueDate: null, newDueDate: new Date("2021-09-09") },
		],
		[
			"task.flag_raised",
			{ ...on, flagTypeName: "F", note: "n", targetUserId: "u-view" },
		],
		["task.flag_resolved", { ...on, flagTypeName: "F", resolveNote: "r" }],
		["task.unassigned", on],
		["task.moved", { ...on, fromBoardName: "A", toBoardName: "B" }],
		["task.label_assigned", on],
		["task.label_unassigned", on],
		[
			"time-entry.created",
			{ ...on, timeEntryId: "x", taskOwnerId: "u-mem", taskTitle: "alpha" },
		],
		["time-entry.created", { ...on, taskOwnerId: "u-own" }],
	];
	for (const [event, data] of events) {
		await publish(event, data);
		await settled();
		lines.push(`# ${event}`, ...(await told()));
		await forget();
	}
	expect(lines.join("\n")).toMatchSnapshot();
	// Nobody has anything to do with this one.
	await publish("task.title_changed", { ...on, taskId: "t3" });
	await settled();
	expect(await told()).toEqual([]);
	await publish("task.title_changed", { ...on, taskId: "t6" });
	await settled();
	const [elsewhere] = await told();
	expect(elsewhere).toContain('"taskTitle":"foxtrot"');
	expect(elsewhere).toContain('"boardId":"b2"');
	await forget();
	await pg`DELETE FROM activity WHERE task_id = 't1'`;
	await pg`DELETE FROM task_follower WHERE task_id = 't1'`;
});

const PREFERENCES = "/notification-preferences";

test("N5 a change that nobody here made is news for the assignee and the followers", async () => {
	// Ann and Ben took part in this task. An issue that is closed has no actor.
	await pg`INSERT INTO task_follower (id, task_id, user_id) VALUES ('f-n5', 't2', 'u-view')`;
	const told = async (userId: string | null) => {
		await publish("task.status_changed", {
			taskId: "t2",
			userId,
			oldStatus: "planned",
			newStatus: "done",
			title: "bravo",
			assigneeId: "u-fol",
			type: "status_changed",
		});
		await settled();
		const rows =
			await pg`SELECT user_id FROM notification WHERE id NOT LIKE 'n-%' ORDER BY 1`;
		await forget();
		return rows.map((n) => n.user_id);
	};
	expect(await told(null)).toEqual(["u-fol", "u-view"]);
	expect(await told("u-own")).toEqual(["u-fol", "u-mem", "u-view"]);
	await pg`DELETE FROM task_follower WHERE id = 'f-n5'`;
	await pg`DELETE FROM activity WHERE task_id = 't2' AND type = 'status_changed' AND id <> 'a7'`;
});

test("N6 one notification that fails keeps nobody else from hearing", async () => {
	const { notifyEach } = await load(
		"notification/controllers/create-notification.ts",
	);
	const nobody = ["x1", "x2", "x3", "x4"];
	const all = notifyEach([...nobody, "u-fol", "u-mem"], { type: "info" });
	await expect(all).rejects.toThrow();
	await settled();
	const rows =
		await pg`SELECT user_id FROM notification WHERE id NOT LIKE 'n-%' ORDER BY 1`;
	expect(rows.map((n) => n.user_id)).toEqual(["u-fol", "u-mem"]);
	await forget();
});

test("P1 preferences: defaults, each channel, secrets and what they switch", async () => {
	expect(await said("mem", "GET", PREFERENCES)).toMatchSnapshot("defaults");
	const rules = `
		INSERT INTO user_notification_org_rule (id, user_id, organization_id, is_active, email_enabled, created_at, updated_at) VALUES
			('ru-1', 'u-mem', 'o1', true, true, '2021-01-02', '2021-01-02'), ('ru-off', 'u-mem', 'o2', false, true, '2021-01-01', '2021-01-01'),
			('ru-own', 'u-own', 'o1', true, true, '2021-01-01', '2021-01-01');
		INSERT INTO user_notification_org_board (id, organization_id, org_rule_id, board_id) VALUES ('rb-1', 'o1', 'ru-1', 'b2'), ('rb-2', 'o1', 'ru-1', 'b1')`;
	await pg.unsafe(rules);
	const secrets = async () =>
		(
			await pg`SELECT ntfy_token, gotify_token, webhook_secret FROM user_notification_preference WHERE user_id = 'u-mem'`
		).map((row) => Object.values(row).map((v) => v?.slice(0, 7) ?? null));
	const put = async (body: object) => [
		await said("mem", "PUT", PREFERENCES, body),
		JSON.stringify(await secrets()),
		await stored("user_notification_org_rule", "true"),
	];
	expect(await put({ emailEnabled: true })).toMatchSnapshot("email on");
	// Nothing left to tell the rule: every channel of it is off.
	expect(await put({ emailEnabled: false })).toMatchSnapshot("email off");
	await pg`UPDATE user_notification_org_rule SET email_enabled = true`;
	expect(
		await put({
			ntfyEnabled: true,
			ntfyServerUrl: " https://ntfy.test/ ",
			ntfyTopic: " topic ",
			ntfyToken: "tk_0123456789",
		}),
	).toMatchSnapshot("ntfy on");
	expect(
		await put({
			gotifyEnabled: true,
			gotifyServerUrl: "https://gotify.test",
			gotifyToken: "short",
			webhookEnabled: true,
			webhookUrl: "https://hook.test/mine",
			webhookSecret: "hook-secret-1",
		}),
	).toMatchSnapshot("gotify and webhook on");
	expect(
		await put({
			ntfyToken: null,
			gotifyEnabled: false,
			taskAssignmentEnabled: false,
			taskCommentEnabled: false,
			taskStatusChangeEnabled: false,
			dueDateReminderEnabled: false,
			dueDateReminderLeadTimeMinutes: 60,
		}),
	).toMatchSnapshot("one off, one secret gone");
	expect(await put({})).toMatchSnapshot("nothing changes");
	const row = () => stored("user_notification_preference", "true");
	const before = await row();
	expect(before).toContain('"due_date_reminder_lead_time_minutes": 60');
	for (const [body, name] of [
		[{ dueDateReminderLeadTimeMinutes: 5.5 }, "half a minute"],
		[{ dueDateReminderLeadTimeMinutes: 4 }, "too soon"],
		[{ ntfyServerUrl: "nonsense" }, "no address"],
		[{ gotifyToken: "" }, "no token"],
		[{ webhookUrl: "ftp://x.test" }, "not http"],
	] as const)
		expect(await said("mem", "PUT", PREFERENCES, body)).toMatchSnapshot(name);
	expect(await row()).toBe(before);
	expect(await said("view", "PUT", PREFERENCES, { webhookEnabled: true })).toBe(
		"400 Webhook notifications require an endpoint URL",
	);
	await pg`DELETE FROM user_notification_org_rule`;
	await pg`DELETE FROM user_notification_preference`;
});

test("P2 the rule of an organization", async () => {
	const path = `${PREFERENCES}/organizations/`;
	const off = {
		isActive: true,
		emailEnabled: false,
		ntfyEnabled: false,
		gotifyEnabled: false,
		webhookEnabled: false,
		boardMode: "all",
	};
	const put = (body: object, org = "o1", who: Who = "mem") =>
		said(who, "PUT", `${path}${org}`, { ...off, ...body });
	expect(await put({})).toMatchSnapshot("created");
	for (const channel of ["email", "ntfy", "gotify", "webhook"])
		expect(await put({ [`${channel}Enabled`]: true })).toMatchSnapshot(
			`${channel} is off`,
		);
	await said("mem", "PUT", PREFERENCES, {
		emailEnabled: true,
		ntfyEnabled: true,
		ntfyServerUrl: "https://ntfy.test",
		ntfyTopic: "t",
		gotifyEnabled: true,
		gotifyServerUrl: "https://gotify.test",
		gotifyToken: "gotify-token",
		webhookEnabled: true,
		webhookUrl: "https://hook.test",
	});
	const all = {
		emailEnabled: true,
		ntfyEnabled: true,
		gotifyEnabled: true,
		webhookEnabled: true,
	};
	expect(
		await put({
			...all,
			boardMode: "selected",
			selectedBoardIds: ["b2", "b1"],
		}),
	).toMatchSnapshot("changed");
	expect(
		await stored("user_notification_org_board", "true", "board_id"),
	).toMatchSnapshot("its boards");
	const wrong = "400 One or more selected boards are invalid";
	const select = (selectedBoardIds?: string[]) =>
		put({ boardMode: "selected", selectedBoardIds });
	expect(await select(["b1", "c1"])).toBe(wrong);
	expect(await select(["b1", "nope"])).toBe(wrong);
	expect(await select(["b1", "b1"])).toBe(wrong);
	expect(await select([])).toBe(
		"400 Select at least one board for selected board mode",
	);
	expect(await select()).toBe(
		"400 Select at least one board for selected board mode",
	);
	expect(await said("mem", "GET", PREFERENCES)).toMatchSnapshot(
		"unchanged by what was refused",
	);
	// Somebody else's rule of the same organization stays as it is.
	await put({ isActive: false }, "o1", "own");
	expect(await select(["b1"])).toMatchSnapshot("one board");
	expect(await put({ isActive: false })).toMatchSnapshot("all boards, and off");
	expect(
		await stored("user_notification_org_rule", "true", "user_id"),
	).toMatchSnapshot("both rules");
	expect(await pg`SELECT 1 FROM user_notification_org_board`).toHaveLength(0);

	const no = "403 You don't have access to this organization";
	expect(await put({}, "o2")).toBe(no);
	expect(await put({}, "o1", "gone")).toBe(no);
	expect(await said("mem", "DELETE", `${path}o2`)).toBe(no);
	expect(await said("view", "DELETE", `${path}o1`)).toBe(
		"404 Organization notification rule not found",
	);
	expect((await call("none", "DELETE", `${path}o1`)).status).toBe(401);
	expect((await call("none", "GET", PREFERENCES)).status).toBe(401);
	expect(await said("mem", "DELETE", `${path}o1`)).toMatchSnapshot("deleted");
	expect(
		(await pg`SELECT user_id FROM user_notification_org_rule`).map(
			(r) => r.user_id,
		),
	).toEqual(["u-own"]);
	await pg`DELETE FROM user_notification_org_rule`;
	await pg`DELETE FROM user_notification_preference`;
});

/** `who` gets everything on every channel, by the rule of organization o1. */
const subscribe = async (who: string) => {
	await pg`INSERT INTO user_notification_preference (id, user_id, email_enabled, ntfy_enabled, ntfy_server_url, ntfy_topic, ntfy_token,
			gotify_enabled, gotify_server_url, gotify_token, webhook_enabled, webhook_url, webhook_secret)
		VALUES (${`p-${who}`}, ${`u-${who}`}, true, true, 'https://ntfy.test/', 'my topic', 'tk', true, 'https://gotify.test', 'g&t', true,
			${`https://hook.test/${who}`}, 's3')`;
	await pg`INSERT INTO user_notification_org_rule (id, user_id, organization_id, email_enabled, ntfy_enabled, gotify_enabled, webhook_enabled)
		VALUES (${`r-${who}`}, ${`u-${who}`}, 'o1', true, true, true, true)`;
};
const unsubscribe = async () => {
	await pg`DELETE FROM user_notification_org_rule`;
	await pg`DELETE FROM user_notification_preference`;
	await forget();
};
/** The mail is rendered first, so what is expected is waited for. */
const notify = async (input: object, expected = 0) => {
	const { default: create } = await load(
		"notification/controllers/create-notification.ts",
	);
	await create(input);
	for (let i = 0; i < 200 && sent.length < expected; i++) await Bun.sleep(25);
	await settled();
};

test("P3 a notification is delivered by the rule of its organization", async () => {
	await subscribe("mem");
	const about = {
		userId: "u-mem",
		type: "task_comment",
		eventData: { taskTitle: "alpha", commenterName: "Ann" },
		resourceId: "t1",
		resourceType: "task",
	};
	await notify(about, 4);
	expect(outbox()).toMatchSnapshot("everywhere");
	await notify(
		{
			userId: "u-mem",
			type: "organization_created",
			eventData: { organizationName: "X" },
			resourceId: "o1",
			resourceType: "organization",
		},
		4,
	);
	expect(outbox()).toMatchSnapshot("about an organization");

	const count = async (input = about, expected = 0) => {
		await notify(input, expected);
		return outbox().length;
	};
	expect(await count(about, 4)).toBe(4);
	for (const resource of [
		{ resourceId: "nope", resourceType: "organization" },
		{ resourceId: undefined, resourceType: undefined },
		{ resourceId: "o1", resourceType: "board" },
	])
		expect(await count({ ...about, ...resource } as typeof about)).toBe(0);
	// Nobody else's rule or preference counts.
	expect(await count({ ...about, userId: "u-own" })).toBe(0);
	// Also not one's own rule for another organization that one belongs to.
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at) VALUES ('om-two', 'o2', 'u-mem', 'member', now())`;
	await pg`UPDATE user_notification_org_rule SET organization_id = 'o2'`;
	expect(await count()).toBe(0);
	await pg`DELETE FROM organization_member WHERE id = 'om-two'`;
	await pg`UPDATE user_notification_org_rule SET organization_id = 'o1', is_active = false`;
	expect(await count()).toBe(0);
	await pg`UPDATE user_notification_org_rule SET is_active = true, board_mode = 'selected'`;
	expect(await count()).toBe(0);
	await pg`INSERT INTO user_notification_org_board (id, organization_id, org_rule_id, board_id) VALUES ('rb', 'o1', 'r-mem', 'b2')`;
	expect(await count()).toBe(0);
	await pg`UPDATE user_notification_org_board SET board_id = 'b1'`;
	expect(await count(about, 4)).toBe(4);
	for (const channel of ["email", "ntfy", "gotify", "webhook"]) {
		await pg.unsafe(
			`UPDATE user_notification_org_rule SET ${channel}_enabled = false`,
		);
		await notify(
			about,
			["email", "ntfy", "gotify", "webhook"].reverse().indexOf(channel),
		);
		expect(outbox().map((line) => line.split(" ")[0])).toMatchSnapshot(
			`without ${channel} in the rule`,
		);
	}
	await pg`UPDATE user_notification_org_rule SET email_enabled = true, webhook_enabled = true, ntfy_enabled = true, gotify_enabled = true`;
	await pg`UPDATE user_notification_preference SET email_enabled = false, ntfy_topic = NULL, gotify_enabled = false`;
	await notify(about);
	expect(outbox().map((line) => line.split(" ")[0])).toEqual([
		"https://hook.test/mem",
	]);
	// Two people, each by their own preference, about the task that is meant.
	await subscribe("own");
	await notify({ ...about, userId: "u-own", resourceId: "t6" }, 4);
	const hook = sent.find((s) => s.url === "https://hook.test/own");
	expect(hook?.body).toContain("/board/b2/task/t6");
	await unsubscribe();
});

test("P4 what one person saves changes nothing of another's, or for another organization", async () => {
	await subscribe("own");
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at) VALUES ('om-two', 'o2', 'u-mem', 'member', now())`;
	await pg.unsafe(`
		INSERT INTO user_notification_preference (id, user_id, email_enabled) VALUES ('p-mem', 'u-mem', true);
		INSERT INTO user_notification_org_rule (id, user_id, organization_id, email_enabled, board_mode) VALUES ('r-far', 'u-mem', 'o2', true, 'selected');
		INSERT INTO user_notification_org_board (id, organization_id, org_rule_id, board_id) VALUES ('rb-far', 'o2', 'r-far', 'c1');
	`);
	const others = async () =>
		[
			await stored("user_notification_preference", "user_id = 'u-own'"),
			await stored(
				"user_notification_org_rule",
				"user_id = 'u-own' OR organization_id = 'o2'",
			),
			await stored("user_notification_org_board", "organization_id = 'o2'"),
		].join("\n");
	const before = await others();
	const path = `${PREFERENCES}/organizations/o1`;
	const rule = {
		isActive: false,
		emailEnabled: false,
		ntfyEnabled: false,
		gotifyEnabled: false,
		webhookEnabled: false,
		boardMode: "all",
	};
	// Created, changed and deleted.
	for (const [method, body] of [
		["PUT", rule],
		["PUT", rule],
		["DELETE", undefined],
	] as const) {
		expect((await call("mem", method, path, body)).status).toBe(200);
		expect(await others()).toBe(before);
	}
	const saved = await call("mem", "PUT", PREFERENCES, {
		taskCommentEnabled: false,
	});
	expect(saved.status).toBe(200);
	expect(await others()).toBe(before);
	// A channel turned off in one rule stays off when something else is saved,
	// and a rule without any channel gets none when one is turned on.
	const channels = async () =>
		Object.values(
			(
				await pg`SELECT email_enabled, ntfy_enabled FROM user_notification_org_rule WHERE id = 'r-own'`
			)[0],
		);
	await pg`UPDATE user_notification_org_rule SET email_enabled = false WHERE id = 'r-own'`;
	await call("own", "PUT", PREFERENCES, { taskCommentEnabled: true });
	expect(await channels()).toEqual([false, true]);
	await pg`UPDATE user_notification_org_rule SET ntfy_enabled = false, gotify_enabled = false, webhook_enabled = false WHERE id = 'r-own'`;
	await call("own", "PUT", PREFERENCES, { emailEnabled: false });
	await call("own", "PUT", PREFERENCES, { emailEnabled: true });
	expect(await channels()).toEqual([false, false]);
	// Off for one is not off for the other.
	const comment = { type: "task_comment" };
	expect(await said("mem", "POST", "/notification", comment)).toBe("200 null");
	expect(
		(await call("own", "POST", "/notification", comment)).body.id,
	).toBeString();
	await settled();
	await pg`DELETE FROM organization_member WHERE id = 'om-two'`;
	await unsubscribe();
});

test("X1 links of a task: listed, added once, removed by hand only", async () => {
	await pg.unsafe(`
		INSERT INTO integration (id, board_id, type, config) VALUES ('in-x', 'b1', 'gitea', '{"token":"plain secret"}');
		INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url, title, metadata, created_at, updated_at) VALUES
			('x1', 't2', 'in-x', 'issue', '7', 'https://g.test/7', 'Seven', '{"b":1,"a":[2]}', '2021-01-01', '2021-01-02'),
			('x2', 't2', NULL, 'link', 'https://x.test', 'https://x.test', NULL, NULL, '2021-01-03', '2021-01-03'),
			('x3', 't-c', NULL, 'link', 'https://c.test', 'https://c.test', 'theirs', NULL, '2021-01-03', '2021-01-03');
	`);
	const list = await said("view", "GET", "/external-link/task/t2");
	expect(list).toMatchSnapshot("list");
	expect(list).not.toContain("secret");
	expect(await said("mem", "GET", "/external-link/task/t3")).toBe("200 []");
	const add = (body: object, taskId = "t2") =>
		said("mem", "POST", "/external-link", { taskId, ...body });
	expect(
		await add({ url: " https://y.test/a?b ", title: " Why " }),
	).toMatchSnapshot("added");
	expect(
		await add({ url: "https://y.test/a?b", title: "Again" }),
	).toMatchSnapshot("there already");
	expect(await add({ url: "https://g.test/7" })).toMatchSnapshot(
		"there already, from an integration",
	);
	expect(
		await add({ url: "https://y.test/a?b", title: " " }, "t3"),
	).toMatchSnapshot("on another task");
	expect((await add({ url: "javascript:alert(1)" })).slice(0, 3)).toBe("400");
	expect(await stored("external_link", "true", "task_id, url")).toMatchSnapshot(
		"stored",
	);
	const drop = (id: string, taskId = "t2") =>
		said("mem", "DELETE", `/external-link/${id}?taskId=${taskId}`);
	expect(await drop("x1")).toBe(
		"400 Only manually added resource links can be removed",
	);
	expect(await drop("x3")).toBe("404 Resource link not found");
	expect(await drop("x2", "t3")).toBe("404 Resource link not found");
	expect(await drop("nope")).toBe("404 Resource link not found");
	expect(await drop("x2")).toBe('200 {"success":true}');
	expect(
		(
			await pg`SELECT id FROM external_link WHERE id LIKE 'x%' AND length(id) = 2 ORDER BY id`
		).map((x) => x.id),
	).toEqual(["x1", "x3"]);
	await pg`DELETE FROM external_link`;
	await pg`DELETE FROM integration`;
});

const BOT = `12345678:${"a".repeat(35)}`;
const CHATS = [
	[
		"slack",
		{
			webhookUrl: "https://hooks.slack.com/services/T0/B0/abcdefghijkl",
			channelName: " #dev ",
		},
		{ channelName: null, events: { taskDeleted: true, taskCreated: false } },
	],
	[
		"discord",
		{
			webhookUrl: "https://discord.com/api/webhooks/123/abcdefghijkl",
			channelName: "dev",
		},
		{ events: { taskTitleChanged: true } },
	],
	[
		"generic-webhook",
		{
			webhookUrl: "https://hook.test/in",
			secret: "a long secret",
			dueDateReminderLeadTimeMinutes: 30,
		},
		{ secret: null, events: { dueDateReminder: true } },
	],
	[
		"telegram",
		{ botToken: BOT, chatId: " 42 ", threadId: 3, chatLabel: "Dev" },
		{ threadId: null, chatId: "43" },
	],
] as const;

test("I1 the four integrations of a board: saved, read, changed, deleted", async () => {
	// One of another board and one of another kind stay as they are.
	for (const [type] of CHATS)
		await pg`INSERT INTO integration (id, board_id, type, config, created_at, updated_at) VALUES (${`in-${type}`}, 'b3', ${type}, '{"other":1}', '2021-01-01', '2021-01-01')`;
	for (const [type, config, change] of CHATS) {
		const path = `/${type}-integration/board/b1`;
		const say = (method: string, body?: object, who: Who = "own") =>
			said(who, method, path, body);
		const row = () =>
			stored("integration", `board_id = 'b1' AND type = '${type}'`);
		expect(await say("GET")).toBe("200 null");
		expect(await say("PATCH", {})).toMatchSnapshot(`${type}: nothing yet`);
		expect(await say("DELETE")).toMatchSnapshot(`${type}: nothing to delete`);
		expect(await say("POST", config)).toMatchSnapshot(`${type}: created`);
		expect(await row()).toMatchSnapshot(`${type}: stored`);
		expect(await say("GET", undefined, "view")).toMatchSnapshot(
			`${type}: read`,
		);
		expect(await say("PATCH", { isActive: false })).toMatchSnapshot(
			`${type}: turned off`,
		);
		expect(await say("PATCH", change)).toMatchSnapshot(`${type}: changed`);
		await pg`UPDATE integration SET updated_at = '2021-01-01', created_at = '2021-01-01' WHERE board_id = 'b1'`;
		expect(
			await say("PATCH", { webhookUrl: "nonsense", botToken: "nonsense" }),
		).toMatchSnapshot(`${type}: refused`);
		expect(await say("PATCH", {})).toMatchSnapshot(`${type}: empty change`);
		expect(await say("POST", config)).toMatchSnapshot(`${type}: replaced`);
		expect(await row()).toMatchSnapshot(`${type}: stored again`);
		expect(await say("DELETE")).toMatchSnapshot(`${type}: deleted`);
		expect(await row()).toBe("");
	}
	expect(await stored("integration", "true")).toMatchSnapshot(
		"the other board",
	);
	await pg`DELETE FROM integration`;
});

const ALL_EVENTS = Object.fromEntries(
	[
		"taskCreated",
		"taskStatusChanged",
		"taskPriorityChanged",
		"taskTitleChanged",
		"taskDescriptionChanged",
		"taskCommentCreated",
		"taskDeleted",
		"taskMoved",
		"taskDueDateChanged",
		"taskAssigneeChanged",
		"taskUnassigned",
		"dueDateReminder",
	].map((name) => [name, true]),
);
const connect = async (
	id: string,
	board: string,
	type: string,
	config: object,
	isActive = true,
) =>
	pg`INSERT INTO integration (id, board_id, type, config, is_active)
		VALUES (${id}, ${board}, ${type}, ${JSON.stringify({ events: ALL_EVENTS, ...config })}, ${isActive})`;

test("I2 what the integrations send about a task", async () => {
	for (const [type, config] of CHATS)
		await connect(`in-${type}`, "b1", type, { ...config });
	const registry = await load("plugins/registry.ts");
	const send = async (name: string, event: object) => {
		await registry[`broadcast${name}`](event);
		await settled();
		return outbox();
	};
	const on = {
		taskId: "t1",
		boardId: "b1",
		userId: "u-own",
		title: "alpha",
	};
	const events: Array<[string, object]> = [
		[
			"TaskCreated",
			{ ...on, description: "d", priority: "low", status: "to-do", number: 1 },
		],
		["TaskStatusChanged", { ...on, oldStatus: "to-do", newStatus: "done" }],
		["TaskPriorityChanged", { ...on, oldPriority: "low", newPriority: "high" }],
		["TaskTitleChanged", { ...on, oldTitle: "a", newTitle: "b" }],
		[
			"TaskDescriptionChanged",
			{ ...on, oldDescription: null, newDescription: "x  y" },
		],
		["TaskCommentCreated", { ...on, comment: "c", authorName: "Ann" }],
		["TaskDeleted", on],
		[
			"TaskMoved",
			{
				...on,
				fromBoardId: "b2",
				fromBoardName: "Second",
				toBoardId: "b1",
				toBoardName: "Main",
				oldStatus: "a",
				newStatus: "b",
			},
		],
		[
			"TaskDueDateChanged",
			{ ...on, oldDueDate: null, newDueDate: new Date("2021-09-09") },
		],
		[
			"TaskAssigneeChanged",
			{
				...on,
				oldAssignee: null,
				newAssignee: "Ben",
				newAssigneeId: "u-mem",
			},
		],
		["TaskUnassigned", { ...on, userId: null }],
	];
	for (const [name, event] of events)
		expect(await send(name, event)).toMatchSnapshot(name);
	// No column, a column of another board, no number; nobody, or somebody who is no more.
	const status = { ...on, oldStatus: "a", newStatus: "b" };
	for (const [taskId, userId] of [
		["t2", null],
		["t3", "nobody"],
		["t4", "u-out"],
	] as const)
		expect(
			await send("TaskStatusChanged", { ...status, taskId, userId }),
		).toMatchSnapshot(taskId);
	// A task that is not on that board, or on none.
	for (const taskId of ["t6", "nope"])
		expect(await send("TaskStatusChanged", { ...status, taskId })).toEqual([]);
	expect(await send("TaskDeleted", { ...on, boardId: "nope" })).toEqual([]);
	expect(await send("TaskCreated", { ...on, boardId: "b2" })).toEqual([]);
	await pg`UPDATE integration SET is_active = false WHERE type = 'slack'`;
	await pg`UPDATE integration SET is_active = NULL WHERE type = 'discord'`;
	expect(
		(await send("TaskCreated", { ...on, description: null })).map(
			(line) => line.split(" ")[0],
		),
	).toEqual([
		`https://api.telegram.org/bot${BOT}/sendMessage`,
		"https://hook.test/in",
	]);

	// The health of a webhook is kept in its row, and only there.
	await connect("in-other", "b2", "generic-webhook", {
		webhookUrl: "https://hook.test/other",
	});
	const rows = () =>
		stored("integration", "type = 'generic-webhook'").then((text) =>
			text.replace(/\\n[^"]*/g, "<stack>"),
		);
	expect(await rows()).toMatchSnapshot("healthy");
	broken.add("https://hook.test/in");
	await send("TaskUnassigned", on);
	await send("TaskUnassigned", on);
	expect(await rows()).toMatchSnapshot("broken twice");
	// Turned off meanwhile, it stays off.
	whileSending = () =>
		pg`UPDATE integration SET is_active = false WHERE id = 'in-other'`;
	const [gone] = await send("TaskDeleted", { ...on, boardId: "b2" });
	expect(gone).toContain('"board":{"id":"b2","name":"Second"');
	whileSending = undefined;
	const [other] =
		await pg`SELECT is_active, config FROM integration WHERE id = 'in-other'`;
	expect(other.is_active).toBe(false);
	expect(other.config).toContain("lastSuccessAt");
	await pg`DELETE FROM integration`;
});

test("I3 a task that follows an issue tells that issue's integration too", async () => {
	const hook = (name: string) => ({ webhookUrl: `https://hook.test/${name}` });
	await connect("in-1", "b1", "generic-webhook", hook("own"));
	await connect("in-2", "b2", "generic-webhook", hook("followed"));
	await connect("in-3", "b3", "generic-webhook", hook("off"), false);
	await connect("in-4", "b-due", "generic-webhook", hook("unlinked"));
	await pg.unsafe(`
		INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url) VALUES
			('x1', 't1', 'in-1', 'issue', '1', 'https://g.test/1'), ('x2', 't1', 'in-2', 'issue', '2', 'https://g.test/2'),
			('x3', 't1', 'in-3', 'issue', '3', 'https://g.test/3'), ('x4', 't1', NULL, 'link', '4', 'https://g.test/4'),
			('x5', 't2', 'in-4', 'issue', '5', 'https://g.test/5');
		INSERT INTO repo (id, organization_id, provider, owner, name, url) VALUES ('r1', 'o1', 'github', 'acme', 'app', 'https://g.test');
		INSERT INTO repo_issue (id, repo_id, number, title, state, url) VALUES ('ri1', 'r1', 7, 'Issue', 'open', 'https://g.test/7');
		INSERT INTO task_repo_item_link (id, task_id, repo_issue_id, sync_enabled) VALUES ('rl1', 't1', 'ri1', false), ('rl2', 't2', 'ri1', true);
	`);
	const registry = await load("plugins/registry.ts");
	const reached = async (taskId: string) => {
		await registry.broadcastTaskTitleChanged({
			taskId,
			boardId: "b1",
			userId: null,
			oldTitle: "a",
			newTitle: "b",
		});
		await settled();
		return outbox().map((line) => line.split(" ")[0].split("/").pop());
	};
	expect(await reached("t1")).toEqual(["own"]);
	expect(await reached("t2")).toEqual(["own", "unlinked"]);
	await pg`UPDATE task_repo_item_link SET sync_enabled = true`;
	expect(await reached("t1")).toEqual(["followed", "own"]);
	await pg`DELETE FROM external_link`;
	expect(await reached("t1")).toEqual(["own"]);
	const resolved = await registry.resolveIntegrationsForTask("t1", "b1");
	expect(resolved.map((i: { id: string }) => i.id)).toEqual(["in-1"]);
	await pg`DELETE FROM repo`;
	await pg`DELETE FROM integration`;
});

const minutes = (n: number) => new Date(Date.now() + n * 60_000);
const due = async (
	id: string,
	at: number | null,
	assignee: string | null,
	column: string | null = null,
	board = "b-due",
) =>
	pg`INSERT INTO task (id, board_id, number, title, status, column_id, assignee_id, due_date) VALUES
		(${id}, ${board}, NULL, ${`title of ${id}`}, 'x', ${column}, ${assignee}, ${at === null ? null : minutes(at).toISOString()})`;

/** Runs `job` while another run has recorded this reminder but not committed. */
const whileAnotherRunSends = async (
	taskId: string,
	reminderType: string,
	job: () => Promise<void>,
) => {
	let running: Promise<void> | undefined;
	await pg.begin(async (tx) => {
		await tx`INSERT INTO task_reminder_sent (id, task_id, reminder_type) VALUES (${`rs-${taskId}`}, ${taskId}, ${reminderType})`;
		running = job();
		const waiting = async () =>
			(await pg`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'`)
				.length;
		for (let i = 0; i < 100 && !(await waiting()); i++) await Bun.sleep(20);
		expect(await waiting()).toBe(1);
	});
	await running;
};

test("T1 due dates: in the window, once, and for who wants it", async () => {
	await pg`INSERT INTO user_notification_preference (id, user_id, due_date_reminder_lead_time_minutes, due_date_reminder_enabled) VALUES
		('p-mem', 'u-mem', 60, true), ('p-view', 'u-view', 60, false)`;
	const DAY = 1440;
	await due("d-lead", 55, "u-mem");
	await due("d-lead-col", 55, "u-mem", "b-due-doing");
	await due("d-early", 65, "u-mem");
	await due("d-passed", 45, "u-mem");
	await due("d-day", DAY - 5, "u-own");
	await due("d-day-early", DAY + 5, "u-own");
	await due("d-final", 55, "u-mem", "b-due-done");
	await due("d-off", 55, "u-view");
	await due("d-nobody", DAY - 5, null);
	await due("d-none", null, "u-own");
	await due("d-over", -5, "u-own");
	await due("d-long-over", -15, "u-own");
	await due("d-over-final", -5, "u-own", "b-due-done");
	await due("d-sent", 55, "u-mem");
	await due("d-sent-other", 55, "u-mem");
	await pg`INSERT INTO task_reminder_sent (id, task_id, reminder_type) VALUES ('rs1', 'd-sent', 'configured_before'), ('rs2', 'd-sent-other', 'overdue')`;
	const { checkDueDateReminders } = await load(
		"scheduler/due-date-reminders.ts",
	);
	await checkDueDateReminders();
	await settled();
	const rows = async () =>
		(
			await pg`SELECT resource_id, user_id, type, event_data FROM notification WHERE resource_id LIKE 'd-%' ORDER BY resource_id, type`
		).map(({ event_data: { dueDate, ...data }, ...n }) => {
			// The moment itself, as the task has it.
			expect(Math.abs(Date.parse(dueDate) - Date.now())).toBeLessThan(
				DAY * 60_000,
			);
			return `${n.resource_id} ${n.user_id} ${n.type} ${JSON.stringify(data)}`;
		});
	const first = await rows();
	expect(first).toMatchSnapshot("told");
	const [lead] =
		await pg`SELECT event_data ->> 'dueDate' AS said, to_char(due_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS stored
			FROM notification JOIN task ON task.id = resource_id WHERE resource_id = 'd-lead'`;
	expect(lead.said).toBe(lead.stored);
	expect(
		plain(await stored("task_reminder_sent", "true", "task_id, reminder_type")),
	).toMatchSnapshot("sent");
	await checkDueDateReminders();
	await settled();
	expect(await rows()).toEqual(first);
	// Another run is just sending this one: its row is not committed yet.
	await due("d-race", 55, "u-mem");
	await whileAnotherRunSends(
		"d-race",
		"configured_before",
		checkDueDateReminders,
	);
	await settled();
	expect(await rows()).toEqual(first);
	await pg`DELETE FROM task WHERE id LIKE 'd-%'`;
	await pg`DELETE FROM user_notification_preference`;
	await forget();
});

test("T2 due dates by webhook: each integration its own, and again after a failure", async () => {
	await pg`UPDATE board SET name = name`;
	const hook = (name: string, more = {}) => ({
		webhookUrl: `https://hook.test/${name}`,
		dueDateReminderLeadTimeMinutes: 60,
		...more,
	});
	await connect("in-due", "b-due", "generic-webhook", hook("due"));
	await connect("in-b1", "b1", "generic-webhook", hook("b1"), false);
	await connect("in-b2", "b2", "generic-webhook", hook("b2", { events: {} }));
	await connect("in-slack", "b-due", "slack", hook("slack"));
	await pg`INSERT INTO integration (id, board_id, type, config) VALUES ('in-bad', 'b3', 'generic-webhook', 'not json')`;
	await due("d-in", 55, null);
	await due("d-in-col", 58, "u-mem", "b-due-doing");
	await due("d-early", 65, null);
	await due("d-late", 45, null);
	await due("d-final", 55, null, "b-due-done");
	await due("d-sent", 55, null);
	await due("d-other-sent", 55, null);
	await due("d-b1", 55, null, null, "b1");
	await due("d-b2", 55, null, null, "b2");
	await pg`INSERT INTO task_reminder_sent (id, task_id, reminder_type) VALUES ('rs1', 'd-sent', 'generic_webhook:in-due'), ('rs2', 'd-other-sent', 'overdue')`;
	const { checkBoardWebhookReminders } = await load(
		"scheduler/board-webhook-reminders.ts",
	);
	const run = async () => {
		await checkBoardWebhookReminders();
		await settled();
		return sent
			.splice(0)
			.map((s) => {
				const { event, task, data } = JSON.parse(s.body);
				const left = Math.round((Date.parse(data.dueDate) - Date.now()) / 6e4);
				return `${s.url} ${event} ${task.id} ${data.leadTimeMinutes} ${left > 50 && left < 60}`;
			})
			.sort();
	};
	const kept = async () =>
		(
			await pg`SELECT task_id, reminder_type FROM task_reminder_sent ORDER BY task_id`
		).map((r) => `${r.task_id} ${r.reminder_type}`);
	broken.add("https://hook.test/due");
	const first = await run();
	expect(first).toMatchSnapshot("tried");
	expect(await kept()).toEqual([
		"d-other-sent overdue",
		"d-sent generic_webhook:in-due",
	]);
	broken.clear();
	expect(await run()).toEqual(first);
	expect(await kept()).toMatchSnapshot("sent");
	expect(await run()).toEqual([]);
	await due("d-race", 55, null);
	await whileAnotherRunSends(
		"d-race",
		"generic_webhook:in-due",
		checkBoardWebhookReminders,
	);
	expect(await run()).toEqual([]);
	await pg`DELETE FROM task WHERE id LIKE 'd-%'`;
	await pg`DELETE FROM integration`;
});

test("T3 only active repositories that were not synced lately are synced", async () => {
	await pg.unsafe(`INSERT INTO repo (id, organization_id, provider, owner, name, url, is_active, last_synced_at) VALUES
		('r-never', 'o1', 'gitea', 'a', 'never', 'https://g.test', true, NULL),
		('r-old', 'o1', 'gitea', 'a', 'old', 'https://g.test', true, (now() AT TIME ZONE 'utc') - interval '40 minutes'),
		('r-new', 'o1', 'gitea', 'a', 'new', 'https://g.test', true, (now() AT TIME ZONE 'utc') - interval '20 minutes'),
		('r-off', 'o1', 'gitea', 'a', 'off', 'https://g.test', false, NULL)`);
	const { syncStaleRepos } = await load("scheduler/sync-stale-repos.ts");
	// There is no Gitea to ask, so each attempt fails.
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		await syncStaleRepos();
		expect(
			errors.mock.calls
				.map(([text]) => String(text))
				.filter((text) => text.startsWith("[Scheduler]"))
				.sort(),
		).toEqual([
			"[Scheduler] Repo resync failed for never:",
			"[Scheduler] Repo resync failed for old:",
		]);
	} finally {
		errors.mockRestore();
	}
	await pg`DELETE FROM repo`;
});

test("W1 news of projects and repositories go to the organization's members", async () => {
	const ws = await load("ws/index.ts");
	const got: string[] = [];
	const open = ["own", "mem", "view", "out", "gone"].map((who) => ({
		who: `u-${who}`,
		conn: ws.addUserConnection(`u-${who}`, {
			send: (text: string) => got.push(`${who} ${text}`),
		}),
	}));
	// Another suite in this process may have subscribed as well.
	const news = async (type: string, data: object) => {
		await publish(type, data);
		await settled();
		return [...new Set(got.splice(0))].sort();
	};
	for (const [type, data] of [
		["project.updated", { organizationId: "o1", projectId: "p1" }],
		["project.updated", { organizationId: "o1" }],
		["project-update.created", { organizationId: "o2", projectId: "p2" }],
		["repo.synced", { organizationId: "o1", repoId: "r1" }],
		["repo.synced", { repoId: "r1" }],
	] as const)
		expect(await news(type, data)).toMatchSnapshot();
	for (const { who, conn } of open) ws.removeUserConnection(who, conn);
});

/**
 * From here on: requests that got more than they may. Each of these fails on
 * the Drizzle code.
 */
const NOT_THEIRS = ["u-out", "u-gone", "u-view"];

test("E1 nobody records an activity in somebody else's name", async () => {
	const before = await stored("activity", "true");
	for (const [who, userId] of [
		["mem", "u-own"],
		["own", "u-out"],
		["own", "nobody"],
	] as const)
		expect(
			await said(who, "POST", "/activity/create", {
				taskId: "t2",
				userId,
				message: "not my words",
				type: "comment",
			}),
		).toBe("403 You can only record your own activity");
	expect(await stored("activity", "true")).toBe(before);
});

test("E2 a mention reaches members who may see the board, and nobody else", async () => {
	const about = ["u-out", "u-gone", "nobody", "u-view", "u-mem"].map(mention);
	for (const [task, reached] of [
		["t3", ["u-mem", "u-view"]],
		["t-hid", []],
	] as const) {
		const res = await call("own", "POST", `/comment/${task}`, {
			content: about.join(" "),
		});
		expect(res.status).toBe(200);
		await settled();
		const rows =
			await pg`SELECT user_id FROM notification WHERE id NOT LIKE 'n-%' AND resource_id = ${task} ORDER BY 1`;
		expect(rows.map((n) => n.user_id)).toEqual([...reached]);
		const following =
			await pg`SELECT user_id FROM task_follower WHERE task_id = ${task} ORDER BY 1`;
		expect(following.map((f) => f.user_id)).toEqual(
			[...reached, "u-own"].sort(),
		);
		await forget();
	}
	await pg`DELETE FROM task_follower WHERE task_id IN ('t3', 't-hid')`;
	await pg`DELETE FROM activity WHERE task_id IN ('t3', 't-hid') AND user_id = 'u-own'`;
});

test("E3 who left, or may not see the board, is told nothing about its tasks", async () => {
	// `u-gone` left the organization; `u-view` is in it, but `b-hid` is hidden.
	await pg`UPDATE task SET assignee_id = 'u-gone' WHERE id = 't-hid'`;
	await pg`INSERT INTO task_follower (id, task_id, user_id) VALUES ('f-e1', 't-hid', 'u-gone'), ('f-e2', 't-hid', 'u-view'), ('f-e3', 't-hid', 'u-own'), ('f-e4', 't-hid', 'u-out')`;
	await pg`INSERT INTO activity (id, task_id, type, user_id) VALUES ('ac-1', 't-hid', 'x', 'u-gone'), ('ac-2', 't-hid', 'x', 'u-view'), ('ac-3', 't-hid', 'x', 'u-out')`;
	const told = async () => {
		await settled();
		const rows =
			await pg`SELECT DISTINCT user_id FROM notification WHERE id NOT LIKE 'n-%' ORDER BY 1`;
		await forget();
		return rows.map((n) => n.user_id);
	};
	const on = { taskId: "t-hid", userId: "u-fol", type: "x", title: "hidden" };
	await publish("task.title_changed", { ...on, oldTitle: "a", newTitle: "b" });
	expect(await told()).toEqual(["u-own"]);
	for (const id of NOT_THEIRS) {
		await publish("task.status_changed", { ...on, assigneeId: id });
		expect(await told()).toEqual(["u-own"]);
		await publish("task.created", { ...on, userId: id, boardId: "b-hid" });
		await publish("task.assignee_changed", { ...on, newAssigneeId: id });
		await publish("time-entry.created", { ...on, taskOwnerId: id });
		expect(await told()).toEqual([]);
	}
	// An instance admin sees every board, but hears of an organization's tasks
	// only as a member.
	await pg`UPDATE "user" SET role = 'admin' WHERE id = 'u-out'`;
	await publish("task.title_changed", { ...on, oldTitle: "a", newTitle: "b" });
	expect(await told()).toEqual(["u-own"]);
	await pg`UPDATE "user" SET role = NULL WHERE id = 'u-out'`;
	// Granted the board, one is told again.
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, privilege) VALUES ('g1', 'o1', 'board', 'b-hid', 'u-view', 'view')`;
	await publish("task.title_changed", { ...on, oldTitle: "a", newTitle: "b" });
	expect(await told()).toEqual(["u-own", "u-view"]);
	await pg`DELETE FROM resource_grant`;

	await due("d-gone", 1435, "u-gone");
	await due("d-gone-over", -5, "u-gone");
	await due("d-hid", 1435, "u-view", null, "b-hid");
	await due("d-own", 1435, "u-own", null, "b-hid");
	const { checkDueDateReminders } = await load(
		"scheduler/due-date-reminders.ts",
	);
	await checkDueDateReminders();
	expect(await told()).toEqual(["u-own"]);
	await pg`DELETE FROM task WHERE id LIKE 'd-%'`;
	await pg`UPDATE task SET assignee_id = NULL WHERE id = 't-hid'`;
	await pg`DELETE FROM task_follower WHERE task_id = 't-hid'`;
	await pg`DELETE FROM activity WHERE id LIKE 'ac-%'`;
});

test("E4 changing a comment or a link needs what changing the task needs", async () => {
	await pg`INSERT INTO activity (id, task_id, type, user_id, content) VALUES ('ro-own', 't2', 'comment', 'u-own', 'the owner''s'), ('ro-view', 't2', 'comment', 'u-view', 'from before')`;
	await pg`INSERT INTO external_link (id, task_id, resource_type, external_id, url) VALUES ('ro-link', 't2', 'link', 'https://x.test', 'https://x.test')`;
	const rows = async () =>
		(await stored("activity", "true")) +
		(await stored("external_link", "true"));
	const before = await rows();
	for (const [who, refusal] of [
		["view", "403 Insufficient permissions"],
		["key", "403 Insufficient API key scope"],
	] as const)
		for (const [method, path, body] of [
			[
				"PUT",
				"/activity/comment",
				{ activityId: who === "key" ? "ro-own" : "ro-view", comment: "c" },
			],
			[
				"DELETE",
				"/activity/comment",
				{ activityId: who === "key" ? "ro-own" : "ro-view" },
			],
			[
				"PUT",
				`/comment/${who === "key" ? "ro-own" : "ro-view"}`,
				{ content: "c" },
			],
			["DELETE", `/comment/${who === "key" ? "ro-own" : "ro-view"}`, undefined],
			["POST", "/external-link", { taskId: "t2", url: "https://z.test" }],
			["DELETE", "/external-link/ro-link?taskId=t2", undefined],
		] as const)
			expect(`${method} ${path} ${await said(who, method, path, body)}`).toBe(
				`${method} ${path} ${refusal}`,
			);
	expect(await rows()).toBe(before);
	await pg`DELETE FROM activity WHERE id LIKE 'ro-%'`;
	await pg`DELETE FROM external_link`;
});

test("E5 the inbox says nothing about a task that one may not see", async () => {
	await pg`DELETE FROM notification`;
	const kept = '{"taskTitle": "as it was told"}';
	await pg`INSERT INTO notification (id, user_id, type, event_data, resource_id, resource_type, created_at) VALUES
		('n-far', 'u-mem', 'task_comment', ${kept}::text::jsonb, 't-c', 'task', '2021-01-05'), ('n-hid', 'u-mem', 'task_comment', ${kept}::text::jsonb, 't-hid', 'task', '2021-01-04'),
		('n-none', 'u-mem', 'task_comment', ${kept}::text::jsonb, 'nope', 'task', '2021-01-03'), ('n-near', 'u-mem', 'task_comment', ${kept}::text::jsonb, 't-vis', 'task', '2021-01-02'),
		('n-gone', 'u-gone', 'task_comment', ${kept}::text::jsonb, 't1', 'task', '2021-01-01'), ('n-out', 'u-out', 'task_comment', ${kept}::text::jsonb, 't-hid', 'task', '2021-01-01')`;
	const shown = async (who: Who) =>
		(await call(who, "GET", "/notification")).body.map(
			(n: { id: string; eventData: { boardName?: string } }) =>
				`${n.id} ${n.eventData.boardName ?? Object.keys(n.eventData)}`,
		);
	expect(await shown("mem")).toEqual([
		"n-far taskTitle",
		"n-hid taskTitle",
		"n-none taskTitle",
		"n-near Visible",
	]);
	expect(await shown("gone")).toEqual(["n-gone taskTitle"]);
	expect(await shown("out")).toEqual(["n-out taskTitle"]);
	// An instance admin sees every board, a member of its organization or not.
	await pg`UPDATE "user" SET role = 'admin' WHERE id = 'u-out'`;
	expect(await shown("out")).toEqual(["n-out Hidden"]);
	await pg`UPDATE "user" SET role = NULL WHERE id = 'u-out'`;

	// Nor does making one: a task that is hidden, foreign or missing is one answer.
	await subscribe("mem");
	const make = (relatedEntityId: string) =>
		said("mem", "POST", "/notification", {
			type: "info",
			relatedEntityId,
			relatedEntityType: "task",
		});
	for (const id of ["t-c", "t-hid", "nope"])
		expect(await make(id)).toBe("200 null");
	await settled();
	expect(sent).toEqual([]);
	expect(await make("t-vis")).toContain('"resourceId":"t-vis"');
	await settled();
	await unsubscribe();
	await pg`DELETE FROM notification`;
});

test("E6 a rule ends with the membership", async () => {
	await subscribe("gone");
	await subscribe("own");
	const reached = async (who: string, expected: number) => {
		await notify(
			{
				userId: `u-${who}`,
				type: "info",
				resourceId: "o1",
				resourceType: "organization",
			},
			expected,
		);
		return outbox().length;
	};
	expect(await reached("own", 4)).toBe(4);
	expect(await reached("gone", 0)).toBe(0);
	await unsubscribe();
});

test("E7 a task that moved to another organization lets go of the old one's issue", async () => {
	await connect("in-old", "b1", "generic-webhook", {
		webhookUrl: "https://hook.test/old",
	});
	await connect("in-new", "c1", "generic-webhook", {
		webhookUrl: "https://hook.test/new",
	});
	await pg.unsafe(`
		INSERT INTO repo (id, organization_id, provider, owner, name, url) VALUES ('r1', 'o1', 'github', 'acme', 'app', 'https://g.test');
		INSERT INTO repo_issue (id, repo_id, number, title, state, url) VALUES ('ri1', 'r1', 7, 'Issue', 'open', 'https://g.test/7');
		INSERT INTO task_repo_item_link (id, task_id, repo_issue_id, sync_enabled) VALUES ('rl1', 't-c', 'ri1', true);
		INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url) VALUES ('x1', 't-c', 'in-old', 'pull_request', '7', 'https://g.test/7');
	`);
	const registry = await load("plugins/registry.ts");
	await registry.broadcastTaskTitleChanged({
		taskId: "t-c",
		boardId: "c1",
		userId: "u-out",
		oldTitle: "a",
		newTitle: "b",
	});
	await settled();
	expect(outbox().map((line) => line.split(" ")[0])).toEqual([
		"https://hook.test/new",
	]);
	// Posting it there would fail: this instance has no GitHub app.
	const res = await call("out", "POST", "/comment/t-c", { content: "ours" });
	expect(res.status).toBe(200);
	await settled();
	await pg`DELETE FROM external_link`;
	await pg`DELETE FROM repo`;
	await pg`DELETE FROM integration`;
	await forget();
});

test("P5 what is sent to an address that somebody entered goes nowhere else", async () => {
	await subscribe("mem");
	const about = {
		userId: "u-mem",
		type: "task_comment",
		eventData: { taskTitle: "alpha", commenterName: "Ann" },
		resourceId: "t1",
		resourceType: "task",
	};
	const urls = async () =>
		sent
			.splice(0)
			.map((s) => s.url)
			.filter((url) => !url.startsWith("mailto:"))
			.sort();
	await notify(about, 4);
	const first = await urls();
	expect(first).toHaveLength(3);
	for (const url of first) moved.set(url, "http://inside.test/");
	await notify(about, 4);
	expect(await urls()).toEqual(first);
	await unsubscribe();

	await connect("in-moved", "b1", "generic-webhook", {
		webhookUrl: "https://hook.test/moved",
	});
	moved.set("https://hook.test/moved", "http://inside.test/");
	await (await load("plugins/registry.ts")).broadcastTaskCreated({
		taskId: "t1",
		boardId: "b1",
		userId: "u-own",
		title: "alpha",
		description: "d",
		priority: "low",
		status: "to-do",
		number: 1,
	});
	await settled();
	expect(await urls()).toEqual(["https://hook.test/moved"]);
	const [{ config }] =
		await pg`SELECT config FROM integration WHERE id = 'in-moved'`;
	expect(config).toContain("was redirected (HTTP 307)");
	await pg`DELETE FROM integration`;

	// The rule for a public address is one, when it is saved and when it is used.
	const allow = "KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS";
	const { assertPublicWebhookDestination } = await load(
		"plugins/generic-webhook/config.ts",
	);
	const { fetchPublic, isDisallowedAddress } = await load(
		"utils/assert-public-destination.ts",
	);
	for (const [address, refused] of [
		["::", true],
		["::1", true],
		["::ffff:0:7f00:1", true],
		["fe80::1", true],
		["fec0::1", true],
		["fd00::1", true],
		["ff02::1", true],
		["2002:7f00:1::", true],
		["64:ff9b::7f00:1", true],
		["64:ff9b::10.0.0.1", true],
		["64:ff9b::808:808", false],
		["2606:4700::1111", false],
		["3fff::1", false],
	])
		expect(isDisallowedAddress(address), String(address)).toBe(refused);
	delete process.env[allow];
	try {
		for (const url of [
			"http://127.0.0.1/",
			"http://[::1]/",
			"http://[::ffff:127.0.0.1]/",
			"http://100.64.0.1/",
			"http://192.0.0.192/",
			"http://198.19.0.1/",
			"http://224.0.0.1/",
			"http://255.255.255.255/",
		]) {
			const refusal = "destination resolves to a non-routable address";
			await expect(assertPublicWebhookDestination(url), url).rejects.toThrow(
				refusal,
			);
			await expect(fetchPublic(url, "Test", {}), url).rejects.toThrow(refusal);
		}
	} finally {
		process.env[allow] = "true";
	}
	expect(sent).toEqual([]);
	whileSending = () => new Promise(() => {});
	await expect(
		fetchPublic("https://hook.test/slow", "Test", {}, 30),
	).rejects.toThrow("Test request timed out after 30ms");
	whileSending = undefined;
	sent.length = 0;
});

test("X2 the links of a task show nothing of a repository that the reader may not see", async () => {
	await pg.unsafe(`
		INSERT INTO repo (id, organization_id, provider, owner, name, url, org_privilege)
			VALUES ('r-hush', 'o1', 'github', 'acme', 'hush', 'https://g.test/acme/hush', 'none');
		INSERT INTO external_link (id, task_id, resource_type, external_id, url, title) VALUES
			('x1', 't2', 'issue', '7', 'https://g.test/acme/hush/issues/7', 'Seven'),
			('x2', 't2', 'issue', '8', 'https://g.test/acme/app/issues/8', 'Eight');
	`);
	const titles = async (who: Who) =>
		(await call(who, "GET", "/external-link/task/t2")).body
			.map((link: { title: string }) => link.title)
			.sort();
	expect(await titles("own")).toEqual(["Eight", "Seven"]);
	expect(await titles("mem")).toEqual(["Eight"]);
	// Adding the address again does not show it either.
	const add = (who: Who, number: number, repo: string) =>
		call(who, "POST", "/external-link", {
			taskId: "t2",
			url: `https://g.test/acme/${repo}/issues/${number}`,
		});
	expect((await add("mem", 8, "app")).body).toMatchObject({ id: "x2" });
	const added = await add("mem", 7, "hush");
	expect([added.status, added.body.title]).toEqual([200, null]);
	expect((await add("mem", 7, "hush")).body.id).toBe(added.body.id);
	expect(added.body.id).not.toBe("x1");
	expect(await titles("own")).toEqual(["Eight", "Seven", null]);
	await pg`DELETE FROM external_link`;
	await pg`DELETE FROM repo WHERE id = 'r-hush'`;
});

test("W2 a board's socket is for who may see the board, and closes when that ends", async () => {
	const legacy = await load("index.ts");
	const ws = await load("ws/index.ts");
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (r, self) => legacy.default.fetch(r, self),
		websocket,
	});
	const agent = (id: string, organizationId: string) =>
		pg`INSERT INTO apikey (id, name, key, enabled, reference_id, metadata, created_at, updated_at)
			VALUES (${id}, 'agent', ${createHash("sha256").update(id).digest("base64url")}, true, 'u-own',
				${JSON.stringify({ type: "agent", organizationId })}, now(), now())`;
	await agent("agent-one", "o1");
	await agent("agent-two", "o2");
	await pg`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
		VALUES ('s-ends', 'session-that-ends', 'u-mem', now() + interval '2 days', now(), now())`;
	/** How the socket was closed, once it was; `null` when it never opened. */
	const open = (header: Record<string, string>, board = "b1") =>
		// "user" is a person's own socket.
		new Promise<{ closed?: number } | null>((resolve) => {
			const state: { closed?: number } = {};
			const socket = new WebSocket(
				`${server.url.origin.replace("http", "ws")}/api/ws/${board}`,
				{ headers: header } as never,
			);
			let opened = false;
			socket.onopen = () => {
				opened = true;
				resolve(state);
			};
			socket.onclose = (event) => {
				state.closed = event.code;
				if (!opened) resolve(null);
			};
		});
	const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
	const as = (who: string, board?: string) =>
		open(bearer(`session-token-of-${who}`), board);
	try {
		expect(await open({})).toBeNull();
		expect(await as("out")).toBeNull();
		expect(await as("mem", "b-hid")).toBeNull();
		expect(await open({ "x-api-key": "agent-two" })).toBeNull();

		const owner = await as("own");
		const member = await as("mem");
		const viewer = await as("view");
		const key = await open({ "x-api-key": "agent-one" });
		const session = await open(bearer("session-that-ends"));
		const own = await open(bearer("session-that-ends"), "user");
		const closed = async () => {
			await ws.closeEndedConnections();
			await Bun.sleep(100);
			return [owner, member, viewer, key, session].map((s) => s?.closed);
		};
		const still = undefined;
		// Old enough to be extended by who uses it, which an open socket does not.
		const ends = () =>
			pg`SELECT expires_at::text FROM session WHERE id = 's-ends'`;
		await pg`UPDATE session SET expires_at = now() + interval '2 days' WHERE id = 's-ends'`;
		const before = await ends();
		expect(await closed()).toEqual([still, still, still, still, still]);
		expect(await ends()).toEqual(before);
		await pg`DELETE FROM session WHERE id = 's-ends'`;
		expect(own?.closed).toBeUndefined();
		expect(await closed()).toEqual([still, still, still, still, 1008]);
		expect(own?.closed).toBe(1008);
		await pg`UPDATE apikey SET enabled = false WHERE id = 'agent-one'`;
		expect(await closed()).toEqual([still, still, still, 1008, 1008]);
		await pg`DELETE FROM organization_member WHERE id = 'om3'`;
		expect(await closed()).toEqual([still, still, 1008, 1008, 1008]);

		// The server asks by itself, every minute.
		const every = spyOn(globalThis, "setInterval");
		await ws.shutdownWebSocketAdapter();
		await ws.initializeWebSocketAdapter();
		const round = every.mock.calls.find(([, ms]) => ms === 60_000)?.[0];
		every.mockRestore();
		await pg`UPDATE board SET org_privilege = 'none' WHERE id = 'b1'`;
		await (round as unknown as () => Promise<void>)();
		await Bun.sleep(100);
		expect([owner, member].map((s) => s?.closed)).toEqual([still, 1008]);

		// A question that fails closes nothing.
		let left = 0;
		let asked = 0;
		const quietly = spyOn(console, "error").mockImplementation(() => {});
		const conns = [
			() => Promise.reject(new Error("no database")),
			() => Promise.reject(new HTTPException(500)),
			() => new Promise<void>(() => {}),
		].map((answer) =>
			ws.addConnection(
				"b1",
				{ send: () => {}, close: () => left++ },
				"u-own",
				"u-own",
				() => {
					asked++;
					return answer();
				},
			),
		);
		// One that never answers does not keep the round from ending.
		await ws.closeEndedConnections(50);
		expect([asked, left]).toEqual([3, 0]);
		// Nor does a second round start beside one that still runs.
		ws.removeConnection("b1", conns.pop());
		const again = round as unknown as () => Promise<void>;
		await Promise.all([again(), again()]);
		expect(asked).toBe(5);
		quietly.mockRestore();
		for (const conn of conns) ws.removeConnection("b1", conn);
	} finally {
		server.stop(true);
		await pg`UPDATE board SET org_privilege = NULL WHERE id = 'b1'`;
		await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
			VALUES ('om3', 'o1', 'u-view', 'viewer', now()) ON CONFLICT DO NOTHING`;
		await pg`DELETE FROM apikey WHERE id LIKE 'agent-%'`;
	}
});

test("W3 a successful upgrade answers 101, not 200 (@hono/bun 1.0.4)", async () => {
	// Before @hono/bun 1.0.4 the Bun adapter answered a WebSocket upgrade
	// with `new Response(null)` — status 200 — so everything that looks at
	// the answer (middleware, the API's response status telemetry) took a
	// successful upgrade for an empty 200. The 1.0.4 fix answers 101, the
	// status the upgrade really has.
	const legacy = await load("index.ts");
	/** The statuses the app answered WebSocket upgrades with. */
	const answered: number[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, self) => {
			const answer = legacy.default.fetch(request, self);
			if (request.headers.get("upgrade")?.toLowerCase() === "websocket")
				void answer.then(
					(response: Response) => answered.push(response.status),
					() => {},
				);
			return answer;
		},
		websocket,
	});
	try {
		const socket = new WebSocket(
			`${server.url.origin.replace("http", "ws")}/api/ws/b1`,
			{ headers: { authorization: "Bearer session-token-of-mem" } } as never,
		);
		const opened = new Promise<boolean>((resolve) => {
			socket.onopen = () => resolve(true);
			socket.onclose = () => resolve(false);
			socket.onerror = () => resolve(false);
		});
		expect(await opened).toBeTrue();
		socket.close(1000);
		for (let i = 0; i < 200 && answered.length === 0; i++) await Bun.sleep(25);
		expect(answered).toEqual([101]);
	} finally {
		server.stop(true);
	}
});
