import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { disposablePostgres, quiet } from "../helpers/postgres";

/**
 * The repositories part of the old Kaneo tree: `repo` and `plugins/gitea`. The
 * cases ran against its Drizzle queries first; the plain SQL (ADR 0022) has to
 * answer and store the same. Users, sessions and keys are inserted: nobody
 * signs up. GitHub and Gitea are faked: a request to any other host fails.
 */
const L = "../../packages/kaneo-legacy/src";
const ORIGIN = "http://localhost:5273";
const GITEA = "http://203.0.113.7";
/** What a server inside the network says: not for who made us ask it. */
const INNER = "inner-network-answer-11cc";
/** None of these may be in an answer, an event or a log. */
const SECRETS = {
	gitea: "gitea-token-9f1c",
	hook1: "hook-secret-o1-77aa",
	hook2: "hook-secret-o2-88bb",
	app: "app-webhook-secret-33dd",
	installation: "ghs-installation-55ee",
	delegated: "ghu-delegated-66ff",
};
type Sql = Awaited<ReturnType<typeof disposablePostgres>>["sql"];
type Who = "root" | "owner" | "editor" | "member" | "viewer" | "outsider";
type Caller = Who | "narrow-key" | "agent-key" | "key" | null;
type Json = Record<string, unknown>;

const resources: Array<() => Promise<void>> = [];
const told: Array<{ event: string; data: Json }> = [];
const logged: string[] = [];
const answers: string[] = [];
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
	answers.push(text);
	return { status: res.status, text, body: res.ok ? JSON.parse(text) : null };
};

// ---- GitHub and Gitea ----

type Asked = { method: string; url: string; auth: string; body: Json };
const asked: Asked[] = [];
let remote: Record<string, (asked: Asked) => unknown> = {};
const asks = (method: string, url: string) =>
	asked.filter((a) => a.method === method && a.url.startsWith(url));
const realFetch = globalThis.fetch;
const provider = async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (`${url.origin}` === base) return realFetch(input, init);
	const text = await request.text();
	const one = {
		method: request.method,
		url: `${url.origin === "https://api.github.com" ? "" : url.origin}${url.pathname}${url.search}`,
		auth: request.headers.get("authorization") ?? "",
		body: text ? JSON.parse(text) : {},
	};
	asked.push(one);
	const answer = remote[`${one.method} ${one.url.split("?")[0]}`];
	if (!answer) return Response.json({ message: "Not Found" }, { status: 404 });
	const result = await answer(one);
	return result instanceof Response ? result : Response.json(result);
};

const issue = (number: number, more: Json = {}) => ({
	id: 9000 + number,
	node_id: `N${number}`,
	number,
	title: `Issue ${number}`,
	body: `Body ${number}`,
	state: "open",
	user: { login: "octo", avatar_url: "https://a.test/octo" },
	assignees: [{ login: "ann" }, {}],
	labels: [{ name: "bug", color: "f00" }, { name: "" }, { name: "plain" }],
	comments: 2,
	html_url: `https://github.com/acme/app/issues/${number}`,
	created_at: "2026-03-01T01:02:03Z",
	updated_at: "2026-03-02T01:02:03Z",
	closed_at: null,
	...more,
});
const pull = (number: number, more: Json = {}) => ({
	...issue(number),
	title: `Pull ${number}`,
	draft: true,
	head: { ref: "topic" },
	base: { ref: "main" },
	merged_at: null,
	html_url: `https://github.com/acme/app/pull/${number}`,
	...more,
});
/** The App, installed on `acme` (7) and on `globex` (8). */
const github = (): typeof remote => ({
	"GET /users/acme/installation": () => ({
		id: 7,
		account: { id: 700, login: "acme" },
	}),
	"GET /users/globex/installation": () => ({
		id: 8,
		account: { id: 800, login: "globex" },
	}),
	...Object.fromEntries(
		[7, 8, 9].map((id) => [
			`POST /app/installations/${id}/access_tokens`,
			() => ({
				token: `${SECRETS.installation}-${id}`,
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
				permissions: {},
				repository_selection: "all",
			}),
		]),
	),
	"GET /repos/acme/app": () => found("acme", 11, "app"),
	"GET /repos/acme/app/issues": () => [],
	"GET /repos/acme/app/pulls": () => [],
	[`GET ${GITEA}/api/v1/repos/acme/app`]: () => ({ id: 5, private: true }),
});

const TABLES = [
	"repo",
	"repo_issue",
	"repo_pull_request",
	"task_repo_item_link",
	"task",
	"asset",
	"external_link",
];
const stored = async (tables = TABLES) => {
	const rows: Record<string, unknown> = {};
	for (const table of tables)
		rows[table] = (
			await pg`SELECT to_jsonb(t) AS row FROM ${pg(table)} t ORDER BY id`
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

/** Makes every write to `table` that matches `when` fail, for one `run`. */
const refusing = async <A>(
	table: string,
	on: string,
	when: string,
	run: () => Promise<A>,
) => {
	await pg`CREATE FUNCTION refuse6() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`;
	await pg.unsafe(`CREATE TRIGGER refuse6 BEFORE ${on} ON ${table}
		FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION refuse6()`);
	try {
		return await run();
	} finally {
		await pg.unsafe(`DROP TRIGGER refuse6 ON ${table}`);
		await pg`DROP FUNCTION refuse6()`;
	}
};

/** Runs `request` while an open transaction holds what `hold` touched. Once the
 * request waits for it, `change` happens, and both are committed. */
const during = async <A>(
	hold: (tx: Sql) => Promise<unknown>,
	change: (tx: Sql) => Promise<unknown>,
	request: () => Promise<A>,
): Promise<A> => {
	let pending: Promise<A> | undefined;
	await pg.begin(async (tx) => {
		await hold(tx as unknown as Sql);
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
		await change(tx as unknown as Sql);
	});
	return pending as Promise<A>;
};

const env: Record<string, string> = {
	AUTH_SECRET: "kaneo-sql-6-secret-0123456789abcdef",
	KANEO_CLIENT_URL: ORIGIN,
	KANEO_API_URL: "http://localhost",
	GITHUB_APP_ID: "1",
	GITHUB_WEBHOOK_SECRET: SECRETS.app,
	S3_ENDPOINT: "http://203.0.113.8",
	S3_BUCKET: "media",
	S3_ACCESS_KEY_ID: "id",
	S3_SECRET_ACCESS_KEY: "key",
};
const kept = new Map<string, string | undefined>();

beforeAll(async () => {
	const db = await disposablePostgres();
	resources.push(db.close);
	pg = db.sql;
	// A value bound as `timestamptz` is stored shifted: this session shows it.
	await pg`ALTER DATABASE postgres SET timezone TO 'Asia/Jakarta'`;
	const { host } = pg.options as unknown as { host: string[] };
	env.DATABASE_URL = `postgresql://stellarc_owner@localhost/postgres?host=${encodeURIComponent(host[0])}`;
	env.GITHUB_PRIVATE_KEY = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	}).privateKey;
	for (const name of [
		...Object.keys(env),
		"KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS",
	]) {
		kept.set(name, process.env[name]);
		if (env[name]) process.env[name] = env[name];
		else delete process.env[name];
	}
	resources.push(async () => {
		for (const [name, value] of kept)
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	});
	for (const level of ["log", "info", "warn", "error"] as const) {
		const real = console[level];
		console[level] = (...args: unknown[]) => {
			logged.push(Bun.inspect(args, { depth: 10 }));
		};
		resources.push(async () => {
			console[level] = real;
		});
	}

	const legacy = await import(`${L}/index.ts`);
	(await use("plugins/registry", "__resetPluginRegistryForTests"))();
	await legacy.runStartupTasks();
	(await use("scheduler/index", "shutdownScheduler"))();
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (r) => legacy.default.fetch(r),
	});
	base = server.url.origin;
	globalThis.fetch = provider as typeof fetch;
	resources.push(async () => {
		globalThis.fetch = realFetch;
		server.stop(true);
		const { getDatabasePool } = await import(`${L}/database/index.ts`);
		await getDatabasePool().end();
		await (await use("database/effect-sql", "closeSql"))();
	});
	const subscribe = await use("events/index", "subscribeToEvent");
	for (const event of ["repo.synced", "task.status_changed"])
		await subscribe(event, async (data: Json) => {
			told.push({ event, data });
		});

	for (const who of [
		"root",
		"owner",
		"editor",
		"member",
		"viewer",
		"outsider",
	]) {
		await pg`INSERT INTO "user" (id, name, email, email_verified, role)
			VALUES (${who}, ${`The ${who}`}, ${`${who}@repos.test`}, true,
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

const config = (more: Json) => pg.json(more as never);
/** `o1` with an open, a hidden and a view-only repository and board; `o2` with
 * its own, among them a Gitea repository of the same name. */
beforeEach(async () => {
	await settled();
	told.length = 0;
	asked.length = 0;
	remote = github();
	await pg`DELETE FROM organization`;
	await pg`DELETE FROM github_user_grant`;
	await pg`INSERT INTO organization (id, name, slug, repos_enabled, created_at)
		VALUES ('o1', 'Acme', 'acme', true, now()), ('o2', 'Globex', 'globex', true, now()),
			('off', 'Off', 'off', false, now())`;
	// `editor`: a role that changes boards and has no access to hidden ones.
	await pg`INSERT INTO organization_role (id, organization_id, role, permission, created_at)
		VALUES ('role-editor', 'o1', 'editor', ${JSON.stringify({
			board: ["create", "read", "update"],
			task: ["create", "read", "update"],
		})}, now())`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m1', 'o1', 'owner', 'owner', now()), ('m2', 'o1', 'member', 'member', now()),
			('m3', 'o1', 'viewer', 'viewer', now()), ('m4', 'o2', 'outsider', 'owner', now()),
			('m5', 'o1', 'editor', 'editor', now()), ('m6', 'off', 'owner', 'owner', now())`;
	await pg`INSERT INTO organization_github_installation
			(id, organization_id, installation_id, account_id, account_login, account_type)
		VALUES ('in1', 'o1', 7, 700, 'acme', 'Organization'),
			('in2', 'o2', 8, 800, 'globex', 'Organization')`;
	await pg`INSERT INTO board (id, name, slug, organization_id, org_privilege)
		VALUES ('b1', 'One', 'ONE', 'o1', NULL), ('hidden', 'Hidden', 'HID', 'o1', 'none'),
			('look', 'Look', 'LOOK', 'o1', 'view'), ('b2', 'Two', 'TWO', 'o2', NULL)`;
	await pg`INSERT INTO "column" (id, board_id, name, slug, position)
		VALUES ('c1', 'b1', 'Later', 'later', 0), ('c2', 'b1', 'Done', 'done', 1),
			('cx', 'b2', 'Theirs', 'theirs', 0)`;
	await pg`INSERT INTO task (id, board_id, title, description, number, position, status, assignee_id, deleted_at, created_at, updated_at)
		VALUES ('t1', 'b1', 'first', 'text', 4, 7, 'to-do', 'member', NULL, '2026-01-01', '2026-01-01'),
			('t2', 'b1', 'second', NULL, 2, 2, 'to-do', NULL, NULL, '2026-01-01', '2026-01-01'),
			('t3', 'b1', 'gone', NULL, 3, 3, 'to-do', NULL, '2026-01-05', '2026-01-01', '2026-01-01'),
			('th', 'hidden', 'secret plan', 'hidden text', 1, 1, 'to-do', NULL, NULL, '2026-01-01', '2026-01-01'),
			('tl', 'look', 'look', NULL, 1, 1, 'to-do', NULL, NULL, '2026-01-01', '2026-01-01'),
			('tx', 'b2', 'theirs', NULL, 1, 1, 'to-do', NULL, NULL, '2026-01-01', '2026-01-01')`;
	const gitea = {
		baseUrl: `${GITEA}/`,
		accessToken: SECRETS.gitea,
		note: "kept",
	};
	const repos = [
		// First, so that it is what a search by name alone finds.
		[
			"rg2",
			"o2",
			"gitea",
			"acme",
			"app",
			{ ...gitea, webhookSecret: SECRETS.hook2 },
			null,
			null,
		],
		["r1", "o1", "github", "acme", "app", { installationId: 7 }, null, "11"],
		[
			"rg",
			"o1",
			"gitea",
			"acme",
			"app",
			{ ...gitea, webhookSecret: SECRETS.hook1 },
			null,
			"5",
		],
		[
			"rh",
			"o1",
			"github",
			"acme",
			"vault",
			{ installationId: 7 },
			"none",
			"12",
		],
		["rl", "o1", "github", "acme", "look", { installationId: 7 }, "view", "13"],
		["r2", "o2", "github", "globex", "site", { installationId: 8 }, null, "21"],
		["r0", "off", "github", "off", "off", { installationId: 7 }, null, "31"],
	] as const;
	for (const [id, org, kind, owner, name, conf, privilege, external] of repos)
		await pg`INSERT INTO repo (id, organization_id, provider, owner, name, url, external_id,
				description, default_branch, config, org_privilege, created_at, updated_at)
			VALUES (${id}, ${org}, ${kind}, ${owner}, ${name}, ${`https://x.test/${id}`}, ${external},
				NULL, 'main', ${config(conf as Json)}, ${privilege}, '2026-01-01 10:00:00.123456', '2026-01-01')`;
	await pg`INSERT INTO repo_issue (id, repo_id, number, external_id, title, body, state, author_login,
			assignee_logins, labels, comment_count, url, external_created_at, external_updated_at, closed_at, created_at, updated_at)
		VALUES ('i1', 'r1', 1, '901', 'One', 'text', 'open', 'octo', '["ann"]', '[{"name":"bug","color":"f00"}]',
				3, 'https://github.com/acme/app/issues/1', '2026-01-02 00:00:00.123456', '2026-01-03', NULL, '2026-01-01', '2026-01-01'),
			('i2', 'r1', 2, NULL, 'Two', NULL, 'closed', NULL, NULL, NULL, 0, 'https://github.com/acme/app/issues/2',
				NULL, NULL, '2026-01-04', '2026-01-01', '2026-01-01'),
			('ig', 'rg', 1, NULL, 'Gitea one', NULL, 'open', NULL, '[]', '[]', 0, ${`${GITEA}/acme/app/issues/1`},
				NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('ig2', 'rg2', 1, NULL, 'Theirs one', NULL, 'open', NULL, '[]', '[]', 0, 'u',
				NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('ih', 'rh', 1, NULL, 'Hidden issue', NULL, 'open', NULL, '[]', '[]', 0, 'uh',
				NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('ix', 'r2', 1, NULL, 'Other', NULL, 'open', NULL, '[]', '[]', 0, 'ux',
				NULL, NULL, NULL, '2026-01-01', '2026-01-01')`;
	await pg`INSERT INTO repo_pull_request (id, repo_id, number, title, body, state, is_draft, head_branch, base_branch,
			labels, additions, deletions, changed_files, url, external_updated_at, merged_at, created_at, updated_at)
		VALUES ('p3', 'r1', 3, 'Three', 'b', 'open', true, 'topic', 'main', '[]', 1, 2, 3, 'u3', '2026-03-02 01:02:03', NULL, '2026-01-01', '2026-01-01'),
			('p4', 'r1', 4, 'Four', NULL, 'merged', false, NULL, NULL, NULL, NULL, NULL, NULL, 'u4', NULL, '2026-01-05', '2026-01-01', '2026-01-01'),
			('p5', 'r1', 5, 'Five', NULL, 'open', false, NULL, NULL, NULL, NULL, NULL, NULL, 'u5', NULL, NULL, '2026-01-01', '2026-01-01')`;
});

/** Work that a handler left behind has ended. */
const settled = () => quiet(pg, () => asked.length);
const link = (
	id: string,
	taskId: string,
	item: { issue?: string; pull?: string },
	sync = false,
) =>
	pg`INSERT INTO task_repo_item_link (id, task_id, repo_issue_id, repo_pull_request_id, sync_enabled, sync_broken_at, sync_broken_reason, created_at)
		VALUES (${id}, ${taskId}, ${item.issue ?? null}, ${item.pull ?? null}, ${sync},
			${sync ? "2026-01-06" : null}, ${sync ? "broken" : null}, '2026-01-02')`;

const REPO_KEYS = [
	"id",
	"organizationId",
	"provider",
	"owner",
	"name",
	"externalId",
	"url",
	"description",
	"defaultBranch",
	"isPrivate",
	"config",
	"isActive",
	"orgPrivilege",
	"lastSyncedAt",
	"createdAt",
	"updatedAt",
];
const ISSUE_KEYS = [
	"id",
	"repoId",
	"number",
	"externalId",
	"title",
	"body",
	"state",
	"authorLogin",
	"authorAvatarUrl",
	"assigneeLogins",
	"labels",
	"commentCount",
	"url",
	"externalCreatedAt",
	"externalUpdatedAt",
	"closedAt",
	"createdAt",
	"updatedAt",
];
const PULL_KEYS = [
	"id",
	"repoId",
	"number",
	"externalId",
	"title",
	"body",
	"state",
	"isDraft",
	"authorLogin",
	"authorAvatarUrl",
	"headBranch",
	"baseBranch",
	"labels",
	"commentCount",
	"additions",
	"deletions",
	"changedFiles",
	"url",
	"externalCreatedAt",
	"externalUpdatedAt",
	"mergedAt",
	"closedAt",
	"createdAt",
	"updatedAt",
];
const LINK_KEYS = [
	"id",
	"taskId",
	"repoIssueId",
	"repoPullRequestId",
	"syncEnabled",
	"syncBrokenAt",
	"syncBrokenReason",
	"createdAt",
];
const TASK_LINK_KEYS = [
	"id",
	"taskId",
	"createdAt",
	"syncEnabled",
	"syncBrokenAt",
	"syncBrokenReason",
	"task",
];
const media = {
	filename: "a.png",
	contentType: "image/png",
	size: 12,
	surface: "description",
};
const KEY = (repo: string) =>
	`organization/o1/repo/${repo}/descriptions/a-${repo}.png`;

const reads = [
	"",
	"/issues",
	"/pull-requests",
	"/issues/1",
	"/pull-requests/3",
	"/contents",
	"/tree",
	"/pull-requests/3/files",
	"/pull-requests/3/commits",
	"/pull-requests/3/checks",
	"/pull-requests/3/reviews",
	"/releases",
	"/packages",
	"/github-metadata",
	"/milestones",
];
const writes = (repo: string): Array<[string, string, object?]> => [
	["PATCH", "", { description: "new" }],
	["DELETE", ""],
	["POST", "/pull-requests/3/reviews", { event: "APPROVE" }],
	["POST", "/pull-requests/3/review-comments/1/replies", { body: "b" }],
	["POST", "/issues/1/task-links", { taskId: "t1" }],
	["DELETE", "/issues/1/task-links/t1"],
	["PUT", "/media-upload", media],
	["POST", "/media-upload/finalize", { ...media, key: KEY(repo) }],
	["POST", "/synced-issues", { taskId: "t1" }],
	["POST", "/issues/1/synced-tasks", { boardId: "b1" }],
	["POST", "/issues/1/synced-tasks/t1/retry"],
	["DELETE", "/issues/1/synced-tasks/t1"],
	["POST", "/sync"],
	["POST", "/milestones", { title: "m" }],
	["PATCH", "/milestones/1", { title: "m" }],
	["POST", "/issues/1/close", { reason: "completed" }],
	["POST", "/issues/1/reopen"],
	["POST", "/issues/1/sub-issues", { subIssueNumber: 2 }],
	["DELETE", "/issues/1/sub-issues/2"],
	["POST", "/issues/1/duplicate", { canonicalNumber: 2 }],
	["DELETE", "/issues/1/duplicate"],
	["PATCH", "/issues/1", { title: "t" }],
	["POST", "/issues/1/comments", { body: "b" }],
	["PATCH", "/pull-requests/3", { title: "t" }],
	["POST", "/pull-requests/3/comments", { body: "b" }],
	["POST", "/pull-requests/3/merge", {}],
];

test("R1 who may not is refused on every route: nothing is stored or asked of a provider", async () => {
	await link("l1", "t1", { issue: "i1" }, true);
	const before = await stored();
	const is = async (
		who: Caller,
		method: string,
		path: string,
		body: object | undefined,
		code: number,
		message: string,
	) => {
		const { status, text } = await call(who, method, path, body);
		expect([`${who} ${method} ${path}`, status, text]).toEqual([
			`${who} ${method} ${path}`,
			code,
			message,
		]);
	};
	const NO = "You don't have access to this organization";
	const gone = "Repo not found";
	const create = {
		organizationId: "o1",
		provider: "gitea",
		owner: "a",
		name: "n",
		url: "u",
	};
	await is(
		null,
		"GET",
		"/repo?organizationId=o1",
		undefined,
		401,
		"Unauthorized",
	);
	await is("outsider", "GET", "/repo?organizationId=o1", undefined, 403, NO);
	await is(null, "POST", "/repo", create, 401, "Unauthorized");
	await is("outsider", "POST", "/repo", create, 403, NO);
	await is("viewer", "POST", "/repo", create, 403, "Insufficient permissions");
	await is(
		"narrow-key",
		"POST",
		"/repo",
		create,
		403,
		"Insufficient API key scope",
	);
	await is(
		"owner",
		"POST",
		"/repo",
		{ ...create, organizationId: "off" },
		404,
		"Repos is not enabled for this organization",
	);
	for (const path of reads) {
		await is(null, "GET", `/repo/r1${path}`, undefined, 401, "Unauthorized");
		await is("outsider", "GET", `/repo/r1${path}`, undefined, 403, NO);
		await is("member", "GET", `/repo/r2${path}`, undefined, 403, NO);
		await is(
			"agent-key",
			"GET",
			`/repo/r1${path}`,
			undefined,
			403,
			"Agent is not authorized for this organization",
		);
		await is("member", "GET", `/repo/rh${path}`, undefined, 404, gone);
		await is("viewer", "GET", `/repo/rh${path}`, undefined, 404, gone);
		await is("owner", "GET", `/repo/none${path}`, undefined, 404, gone);
		await is(
			"owner",
			"GET",
			`/repo/r0${path}`,
			undefined,
			404,
			"Repos is not enabled for this organization",
		);
	}
	for (const [method, path, body] of writes("r1")) {
		await is(null, method, `/repo/r1${path}`, body, 401, "Unauthorized");
		await is("outsider", method, `/repo/r1${path}`, body, 403, NO);
		for (const who of ["viewer", "member"] as const)
			await is(
				who,
				method,
				`/repo/r1${path}`,
				body,
				403,
				"Insufficient permissions",
			);
		await is(
			"narrow-key",
			method,
			`/repo/r1${path}`,
			body,
			403,
			"Insufficient API key scope",
		);
		// Hidden from the editor, or only shown.
		await is("editor", method, `/repo/rh${path}`, body, 404, gone);
		await is("editor", method, `/repo/rl${path}`, body, 404, gone);
	}
	expect(await stored()).toEqual(before);
	expect(asked).toEqual([]);
	expect(told).toEqual([]);
}, 120_000);

test("R2 repositories: list and read, without what they hold in secret", async () => {
	const list = async (who: Caller, query = "") =>
		(await call(who, "GET", `/repo?organizationId=o1${query}`)).body as Json[];
	const names = async (who: Caller, query = "") =>
		(await list(who, query)).map((r) => r.id).sort();
	const all = await list("owner");
	expect(Object.keys(all[0])).toEqual([
		...REPO_KEYS,
		"openIssueCount",
		"openPullRequestCount",
	]);
	expect(all.map((r) => r.name)).toEqual(["app", "app", "look", "vault"]);
	expect(all.find((r) => r.id === "r1")).toMatchObject({
		config: { installationId: 7 },
		openIssueCount: 1,
		openPullRequestCount: 2,
		isPrivate: false,
		isActive: true,
		lastSyncedAt: null,
		createdAt: "2026-01-01T10:00:00.123Z",
	});
	expect(all.find((r) => r.id === "rl")).toMatchObject({
		openIssueCount: 0,
		openPullRequestCount: 0,
	});
	expect(all.find((r) => r.id === "rg")?.config).toEqual({
		baseUrl: `${GITEA}/`,
		note: "kept",
	});
	expect(await names("member")).toEqual(["r1", "rg", "rl"]);
	expect(await names("key")).toEqual(["r1", "rg", "rh", "rl"]);
	// A team sees what no grant was made for, and its own.
	await pg`INSERT INTO team (id, name, organization_id, created_at) VALUES ('team', 'T', 'o1', now()), ('else', 'E', 'o1', now())`;
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, team_id, privilege)
		VALUES ('g1', 'o1', 'repo', 'r1', 'else', 'view'), ('g2', 'o1', 'repo', 'rh', 'team', 'view')`;
	expect(await names("owner", "&teamId=team")).toEqual(["rg", "rh", "rl"]);
	expect((await call("owner", "GET", "/repo?organizationId=off")).body).toEqual(
		[],
	);

	const one = await call("viewer", "GET", "/repo/rg");
	expect(Object.keys(one.body)).toEqual(REPO_KEYS);
	expect(one.body.config).toEqual({ baseUrl: `${GITEA}/`, note: "kept" });
	expect((await call("member", "GET", "/repo/rl")).status).toBe(200);
	expect(
		await status((await use("repo/controllers/get-repo"))("r1", "o2")),
	).toBe(404);
}, 30_000);

test("R3 repositories: connect a Gitea one, change and delete", async () => {
	const input = {
		organizationId: "o1",
		provider: "gitea",
		owner: "acme",
		name: "new",
		url: "https://x.test/new",
		config: {
			baseUrl: GITEA,
			accessToken: SECRETS.gitea,
			webhookSecret: SECRETS.hook1,
			list: [1, { a: null }],
		},
	};
	const created = await call("member", "POST", "/repo", input);
	expect(created.status).toBe(200);
	expect(Object.keys(created.body)).toEqual(REPO_KEYS);
	expect(created.body).toMatchObject({
		organizationId: "o1",
		provider: "gitea",
		externalId: null,
		description: null,
		defaultBranch: null,
		isPrivate: false,
		isActive: true,
		orgPrivilege: null,
		lastSyncedAt: null,
		config: { baseUrl: GITEA, list: [1, { a: null }] },
	});
	const id = created.body.id;
	expect(id).toMatch(/^[a-z0-9]{24}$/);
	expect((await row("repo", id)).config).toEqual(input.config);
	const again = await call("member", "POST", "/repo", input);
	expect([again.status, again.text]).toEqual([
		409,
		"acme/new is already connected to this organization",
	]);
	const bare = await call("owner", "POST", "/repo", {
		organizationId: "o1",
		provider: "gitea",
		owner: "acme",
		name: "bare",
		url: "u",
		externalId: "77",
		description: "d",
		defaultBranch: "trunk",
		isPrivate: true,
	});
	expect(bare.body).toMatchObject({
		externalId: "77",
		description: "d",
		defaultBranch: "trunk",
		isPrivate: true,
		config: null,
	});

	const patched = await call("editor", "PATCH", `/repo/${id}`, {
		description: "text",
		isActive: false,
		config: { icon: "Box", accessToken: "x" },
	});
	expect(Object.keys(patched.body)).toEqual(REPO_KEYS);
	expect(patched.body).toMatchObject({
		name: "new",
		description: "text",
		isActive: false,
		config: { baseUrl: GITEA, list: [1, { a: null }], icon: "Box" },
	});
	expect((await row("repo", id)).config).toEqual({
		...input.config,
		icon: "Box",
	});
	expect(await age("repo", "updated_at", "rg")).toBeGreaterThan(60);
	expect(
		(await call("editor", "PATCH", "/repo/rg", { name: "renamed" })).body.name,
	).toBe("renamed");
	expect(await age("repo", "updated_at", "rg")).toBeLessThan(60);
	const was = await row("repo", "r1");
	expect((await call("owner", "PATCH", "/repo/r1", {})).body.id).toBe("r1");
	expect(await row("repo", "r1")).toEqual(was);
	const cleared = await call("owner", "PATCH", `/repo/${bare.body.id}`, {
		config: { icon: null },
	});
	expect(cleared.body.config).toEqual({ icon: null });
	// A name that is taken: nothing changes.
	expect(
		(await call("owner", "PATCH", `/repo/${id}`, { name: "bare" })).status,
	).not.toBe(200);
	expect((await row("repo", id)).name).toBe("new");

	await link("l1", "t1", { issue: "i1" });
	const deleted = await call("editor", "DELETE", "/repo/r1");
	expect(Object.keys(deleted.body)).toEqual(REPO_KEYS);
	expect(deleted.body.id).toBe("r1");
	expect(await row("repo", "r1")).toBeUndefined();
	expect(await row("repo_issue", "i1")).toBeUndefined();
	expect(await row("task_repo_item_link", "l1")).toBeUndefined();
	expect(await row("repo", "rg2")).toBeDefined();
	expect((await call("owner", "GET", "/repo/r1")).status).toBe(404);

	for (const [path, args] of [
		["delete-repo", ["rg", "o2"]],
		["update-repo", ["rg", "o2", { name: "n" }]],
		["list-repo-issues", ["rg", "o2"]],
		["list-repo-pull-requests", ["rg", "o2"]],
	] as const)
		expect(
			await status((await use(`repo/controllers/${path}`))(...args)),
			path,
		).toBe(404);
	expect((await row("repo", "rg")).name).toBe("renamed");
}, 30_000);

test("R4 issues and pull requests: list, page and filter", async () => {
	const issues = async (query = "") =>
		(await call("viewer", "GET", `/repo/r1/issues${query}`)).body;
	const all = await issues();
	expect(Object.keys(all)).toEqual(["data", "pagination"]);
	expect(all.data.map((i: Json) => i.number)).toEqual([2, 1]);
	expect(Object.keys(all.data[0])).toEqual(ISSUE_KEYS);
	expect(all.data[1]).toMatchObject({
		assigneeLogins: ["ann"],
		labels: [{ name: "bug", color: "f00" }],
		commentCount: 3,
		externalCreatedAt: "2026-01-02T00:00:00.123Z",
		closedAt: null,
	});
	expect(all.pagination).toEqual({
		total: 2,
		page: 1,
		pageSize: 50,
		totalPages: 1,
	});
	const page = await issues("?page=2&limit=1");
	expect(page.data.map((i: Json) => i.number)).toEqual([1]);
	expect(page.pagination).toEqual({
		total: 2,
		page: 2,
		pageSize: 1,
		totalPages: 2,
	});
	expect((await issues("?page=9")).data).toEqual([]);
	expect((await issues("?page=-1&limit=0")).pagination.pageSize).toBe(50);
	expect((await issues("?limit=1000")).pagination.pageSize).toBe(100);
	expect((await issues("?page=x&limit=y")).data).toHaveLength(2);
	expect((await issues("?state=open")).pagination.total).toBe(1);
	expect((await issues("?state=closed")).data[0].id).toBe("i2");
	expect((await issues("?state=all")).data).toHaveLength(2);

	const pulls = async (query = "") =>
		(await call("viewer", "GET", `/repo/r1/pull-requests${query}`)).body;
	const every = await pulls();
	expect(every.data.map((p: Json) => p.number)).toEqual([5, 4, 3]);
	expect(Object.keys(every.data[0])).toEqual(PULL_KEYS);
	expect((await pulls("?state=merged")).data[0].id).toBe("p4");
	expect((await pulls("?state=open&limit=1&page=2")).data[0].id).toBe("p3");
	expect((await pulls("?state=open&limit=1")).pagination).toEqual({
		total: 2,
		page: 1,
		pageSize: 1,
		totalPages: 2,
	});
	for (const query of ["limit=1.5", "page=1e300", "page=Infinity"])
		for (const list of ["issues", "pull-requests"])
			expect(
				(await call("viewer", "GET", `/repo/r1/${list}?${query}`)).status,
				`${list} ${query}`,
			).toBe(500);
	for (const number of ["x", "1.5", "99999999999"])
		for (const kind of ["issues", "pull-requests"])
			expect(
				(await call("viewer", "GET", `/repo/r1/${kind}/${number}`)).status,
				`${kind} ${number}`,
			).toBe(500);
	expect((await call("viewer", "GET", "/repo/r1/issues/99")).text).toBe(
		"Issue not found",
	);
	expect((await call("viewer", "GET", "/repo/r1/pull-requests/1")).text).toBe(
		"Pull request not found",
	);
}, 30_000);

const integration = (id: string, board: string, type: string, conf: Json) =>
	pg`INSERT INTO integration (id, board_id, type, config) VALUES (${id}, ${board}, ${type}, ${JSON.stringify(conf)})`;

test("R5 one issue or pull request, with the tasks that point at it", async () => {
	await link("l1", "t1", { issue: "i1" }, true);
	await link("l3", "t3", { issue: "i1" });
	await link("lx", "tx", { issue: "i1" });
	await link("lp", "t2", { pull: "p3" });
	await integration("n1", "b1", "github", {});
	await pg`INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url, created_at)
		VALUES ('e1', 't1', 'n1', 'issue', '1', 'https://github.com/acme/app/issues/1', '2026-01-03'),
			('e2', 't2', 'n1', 'issue', '1', 'https://github.com/acme/app/issues/1', '2026-01-03'),
			('e3', 't2', 'n1', 'link', '1', 'https://github.com/acme/app/issues/1', '2026-01-03'),
			('e4', 't3', 'n1', 'issue', '1', 'https://github.com/acme/app/issues/1', '2026-01-03'),
			('e5', 'tx', NULL, 'issue', '1', 'https://github.com/acme/app/issues/1', '2026-01-03')`;
	const one = await call("member", "GET", "/repo/r1/issues/1");
	expect(Object.keys(one.body)).toEqual([...ISSUE_KEYS, "taskLinks"]);
	expect(one.body.taskLinks).toEqual([
		{
			id: "l1",
			taskId: "t1",
			createdAt: "2026-01-02T00:00:00.000Z",
			syncEnabled: true,
			syncBrokenAt: "2026-01-06T00:00:00.000Z",
			syncBrokenReason: "broken",
			task: {
				id: "t1",
				title: "first",
				status: "to-do",
				priority: "low",
				number: 4,
				boardId: "b1",
			},
		},
		{
			id: "e2",
			taskId: "t2",
			createdAt: "2026-01-03T00:00:00.000Z",
			syncEnabled: true,
			syncBrokenAt: null,
			syncBrokenReason: null,
			task: {
				id: "t2",
				title: "second",
				status: "to-do",
				priority: "low",
				number: 2,
				boardId: "b1",
			},
		},
	]);
	expect(Object.keys(one.body.taskLinks[0])).toEqual(TASK_LINK_KEYS);
	expect(Object.keys(one.body.taskLinks[1])).toEqual([
		"id",
		"taskId",
		"createdAt",
		"task",
		"syncEnabled",
		"syncBrokenAt",
		"syncBrokenReason",
	]);
	const pr = await call("member", "GET", "/repo/r1/pull-requests/3");
	expect(Object.keys(pr.body)).toEqual([...PULL_KEYS, "taskLinks"]);
	expect(pr.body.taskLinks.map((l: Json) => l.id)).toEqual(["lp"]);
	expect(
		(await call("member", "GET", "/repo/rg/issues/1")).body.taskLinks,
	).toEqual([]);

	// With GitHub's own view of it.
	remote["GET /repos/acme/app/issues/1"] = () =>
		issue(1, { milestone: { number: 4, title: "M" }, state_reason: "x" });
	remote["GET /repos/acme/app/issues/1/comments"] = () => [{ id: 1 }];
	remote["GET /repos/acme/app/issues/1/timeline"] = () => [
		{
			source: {
				issue: {
					number: 3,
					title: "P",
					html_url: "h",
					state: "open",
					pull_request: {},
				},
			},
		},
		{ event: "labeled" },
	];
	const rich = await call("member", "GET", "/repo/r1/issues/1");
	expect(Object.keys(rich.body)).toEqual([
		...ISSUE_KEYS,
		"taskLinks",
		"github",
	]);
	expect(rich.body.github).toMatchObject({
		comments: [{ id: 1 }],
		linkedPullRequests: [
			{ number: 3, title: "P", url: "h", state: "open", mergedAt: null },
		],
		milestone: { number: 4, title: "M" },
		stateReason: "x",
		parent: null,
		parentSupported: false,
	});

	const links = await use(
		"repo/controllers/repo-task-links",
		"getTaskRepoItemLinks",
	);
	expect(await links("t1", "o1", "member")).toEqual([
		{
			id: "l1",
			createdAt: new Date("2026-01-02T00:00:00Z"),
			syncEnabled: true,
			itemType: "issues",
			repoId: "r1",
			number: 1,
			title: "One",
			state: "open",
			url: "https://github.com/acme/app/issues/1",
		},
	]);
	expect(await links("t2", "o1", "member")).toMatchObject([
		{ itemType: "pull-requests", number: 3, syncEnabled: false },
	]);
	expect(await links("t1", "o2", "outsider")).toEqual([]);
	const byTask = await call("member", "GET", "/task/t2/repo-links");
	expect(byTask.body.map((l: Json) => l.id)).toEqual(["lp"]);
}, 30_000);

test("R6 a link between a task and an issue or pull request", async () => {
	const made = await call("editor", "POST", "/repo/r1/issues/1/task-links", {
		taskId: "t1",
	});
	expect(made.status).toBe(200);
	expect(Object.keys(made.body)).toEqual(LINK_KEYS);
	expect(made.body).toMatchObject({
		taskId: "t1",
		repoIssueId: "i1",
		repoPullRequestId: null,
		syncEnabled: false,
		syncBrokenAt: null,
	});
	expect(made.body.id).toMatch(/^[a-z0-9]{24}$/);
	const again = await call("editor", "POST", "/repo/r1/issues/1/task-links", {
		taskId: "t1",
	});
	expect(again.body).toEqual(made.body);
	const pr = await call(
		"editor",
		"POST",
		"/repo/r1/pull-requests/3/task-links",
		{
			taskId: "t1",
		},
	);
	expect(pr.body).toMatchObject({ repoIssueId: null, repoPullRequestId: "p3" });

	const before = await stored();
	for (const [method, path, body, code, text] of [
		["POST", "issues/1/task-links", { taskId: "tx" }, 404, "Task not found"],
		["POST", "issues/1/task-links", { taskId: "no" }, 404, "Task not found"],
		["POST", "issues/3/task-links", { taskId: "t1" }, 404, "Issue not found"],
		[
			"POST",
			"pull-requests/1/task-links",
			{ taskId: "t1" },
			404,
			"Pull request not found",
		],
		["DELETE", "issues/2/task-links/t1", undefined, 404, "Task link not found"],
		["DELETE", "issues/1/task-links/t2", undefined, 404, "Task link not found"],
		[
			"DELETE",
			"../rg/issues/1/task-links/t1",
			undefined,
			404,
			"Task link not found",
		],
	] as const) {
		const got = await call("editor", method, `/repo/r1/${path}`, body);
		expect([path, got.status, got.text]).toEqual([path, code, text]);
	}
	// A task of another organization, whoever linked it.
	await link("lx", "tx", { issue: "i1" });
	expect(
		(await call("owner", "DELETE", "/repo/r1/issues/1/task-links/tx")).status,
	).toBe(404);
	await pg`DELETE FROM task_repo_item_link WHERE id = 'lx'`;
	expect(await stored()).toEqual(before);

	const gone = await call(
		"editor",
		"DELETE",
		"/repo/r1/issues/1/task-links/t1",
	);
	expect(gone.body).toEqual({ id: made.body.id });
	expect(
		(await pg`SELECT id FROM task_repo_item_link`).map((r) => r.id),
	).toEqual([pr.body.id]);
}, 30_000);

test("R7 a task that follows an issue: start, stop and retry", async () => {
	const path = "/repo/r1/issues/1/synced-tasks";
	const made = await call("editor", "POST", path, {
		boardId: "b1",
		columnId: "c1",
	});
	expect(made.status).toBe(200);
	expect(Object.keys(made.body)).toHaveLength(21);
	expect(made.body).toMatchObject({
		boardId: "b1",
		title: "One",
		description: "text",
		descriptionHistory: [],
		status: "later",
		columnId: "c1",
		position: 8,
		number: 5,
		priority: "low",
		userId: null,
	});
	const id = made.body.id;
	expect(id).toMatch(/^[a-z0-9]{24}$/);
	expect(await row("task", id)).toMatchObject({ title: "One", number: 5 });
	expect(
		(await pg`SELECT * FROM task_repo_item_link WHERE task_id = ${id}`)[0],
	).toMatchObject({ repo_issue_id: "i1", sync_enabled: true });
	const second = await call("editor", "POST", path, { boardId: "b1" });
	expect([second.status, second.text]).toEqual([
		409,
		`Board already follows this issue with task ${id}`,
	]);
	const bare = await call("editor", "POST", "/repo/r1/issues/2/synced-tasks", {
		boardId: "b1",
	});
	expect(bare.body).toMatchObject({
		status: "to-do",
		columnId: null,
		description: "",
	});
	for (const [url, body, text] of [
		["/repo/r1/issues/9/synced-tasks", { boardId: "b1" }, "Issue not found"],
		[path, { boardId: "b2" }, "Board not found"],
		[path, { boardId: "no" }, "Board not found"],
	] as const)
		expect((await call("owner", "POST", url, body)).text).toBe(text);
	await pg`UPDATE task_repo_item_link SET sync_enabled = false WHERE task_id = ${id}`;
	expect(
		(await call("owner", "POST", path, { boardId: "b1", columnId: "cx" })).text,
	).toBe("Column not found on this board");
	await pg`UPDATE task_repo_item_link SET sync_enabled = true, sync_broken_at = now(), sync_broken_reason = 'x' WHERE task_id = ${id}`;
	await pg`UPDATE task SET updated_at = '2026-01-01' WHERE id = ${id}`;

	remote["GET /repos/acme/app/issues/1"] = () =>
		issue(1, { title: "Renamed", body: null });
	const retried = await call("editor", "POST", `${path}/${id}/retry`);
	expect(retried.body).toMatchObject({ id, title: "Renamed", description: "" });
	expect(Object.keys(retried.body)).toEqual(Object.keys(made.body));
	expect(await age("task", "updated_at", id)).toBeLessThan(60);
	const linked = async () =>
		(
			await pg`SELECT id, sync_enabled, sync_broken_at, sync_broken_reason FROM task_repo_item_link WHERE task_id = ${id}`
		)[0];
	expect(await linked()).toMatchObject({
		sync_broken_at: null,
		sync_broken_reason: null,
	});
	expect((await call("editor", "POST", `${path}/t1/retry`)).status).toBe(409);
	remote["GET /repos/acme/app/issues/1"] = () => issue(1, { pull_request: {} });
	expect((await call("editor", "POST", `${path}/${id}/retry`)).text).toBe(
		"Pull requests cannot be synced as tasks",
	);
	// GitHub does not answer for it any more: the link says so.
	delete remote["GET /repos/acme/app/issues/1"];
	expect((await call("editor", "POST", `${path}/${id}/retry`)).status).toBe(
		500,
	);
	expect((await linked()).sync_broken_reason).toBe(
		"GitHub access lost — the App may have been uninstalled",
	);
	expect(
		await age("task_repo_item_link", "sync_broken_at", (await linked()).id),
	).toBeLessThan(60);

	// Not through another repository, nor a task of another organization.
	await link("lx", "tx", { issue: "i1" }, true);
	for (const other of [
		`/repo/rg/issues/1/synced-tasks/${id}`,
		`/repo/r1/issues/2/synced-tasks/${id}`,
		`${path}/tx`,
	]) {
		expect((await call("owner", "DELETE", other)).status, other).toBe(404);
		expect((await call("owner", "POST", `${other}/retry`)).status, other).toBe(
			409,
		);
	}
	expect((await linked()).sync_enabled).toBe(true);
	const stopped = await call("editor", "DELETE", `${path}/${id}`);
	expect(stopped.body).toEqual({ id: (await linked()).id });
	expect(await linked()).toMatchObject({
		sync_enabled: false,
		sync_broken_at: null,
		sync_broken_reason: null,
	});
	expect((await call("editor", "DELETE", `${path}/${id}`)).status).toBe(404);
	expect(await row("task", id)).toBeDefined();
}, 30_000);

test("R8 a GitHub issue made from a task", async () => {
	remote["POST /repos/acme/app/issues"] = ({ body }) =>
		issue(50, { title: body.title, body: body.body });
	const path = "/repo/r1/synced-issues";
	const made = await call("owner", "POST", path, { taskId: "t1" });
	expect(made.status).toBe(200);
	expect(Object.keys(made.body)).toEqual([
		"taskId",
		"repoId",
		"issueId",
		"number",
		"htmlUrl",
	]);
	expect(made.body).toMatchObject({ taskId: "t1", repoId: "r1", number: 50 });
	expect(asks("POST", "/repos/")).toMatchObject([
		{
			auth: `token ${SECRETS.installation}-7`,
			body: { title: "first", body: "text" },
		},
	]);
	expect(await row("repo_issue", made.body.issueId)).toMatchObject({
		repo_id: "r1",
		number: 50,
		title: "first",
	});
	expect(
		(await pg`SELECT * FROM task_repo_item_link WHERE task_id = 't1'`)[0],
	).toMatchObject({ repo_issue_id: made.body.issueId, sync_enabled: true });
	const again = await call("owner", "POST", path, { taskId: "t1" });
	expect([again.status, again.text]).toEqual([
		409,
		"This task already follows a GitHub issue",
	]);
	expect((await call("owner", "POST", path, { taskId: "tx" })).text).toBe(
		"Task not found",
	);
	expect(
		await status(
			(
				await use(
					"repo/controllers/create-synced-issue-for-task",
					"createSyncedIssueForTask",
				)
			)({
				taskId: "t2",
				repoId: "r2",
				organizationId: "o1",
				viewer: { userId: "owner", organizationId: "o1" },
			}),
		),
	).toBe(404);
	expect(
		(await call("owner", "POST", "/repo/rg/synced-issues", { taskId: "t2" }))
			.status,
	).toBe(400);
	expect(asks("POST", "/repos/")).toHaveLength(1);

	// The issue is there, and its row or its link is not: it says so.
	remote["POST /repos/acme/app/issues"] = () => issue(51);
	const failed = async (table: string, when: string) =>
		(
			await refusing(table, "INSERT", when, () =>
				call("owner", "POST", path, { taskId: "t2" }),
			)
		).text;
	expect(await failed("repo_issue", "true")).toStartWith(
		"Created GitHub issue #51 (https://github.com/acme/app/issues/51) but mirroring it failed: ",
	);
	expect(await failed("task_repo_item_link", "true")).toStartWith(
		"Created and mirrored GitHub issue #51 but linking it to the task failed: ",
	);
}, 30_000);

test("R9 Gitea: what it has is stored, and a second time changed", async () => {
	remote[`GET ${GITEA}/api/v1/repos/acme/app/issues`] = ({ url }) =>
		url.includes("page=1&")
			? [
					issue(1, {
						title: "Changed",
						created_at: "2027-01-01T00:00:00Z",
						id: 5,
					}),
					issue(7, {
						user: null,
						assignees: null,
						labels: null,
						comments: undefined,
						closed_at: "bad",
					}),
					issue(8, { pull_request: {} }),
				]
			: [];
	remote[`GET ${GITEA}/api/v1/repos/acme/app/pulls`] = () => [
		pull(8, { merged_at: "2026-03-05T00:00:00.123456Z", state: "closed" }),
	];
	const synced = await call("editor", "POST", "/repo/rg/sync");
	expect([synced.status, synced.text]).toEqual([
		200,
		'{"issues":2,"pullRequests":1}',
	]);
	expect(asked.map((a) => a.auth)).toEqual([
		`token ${SECRETS.gitea}`,
		`token ${SECRETS.gitea}`,
		`token ${SECRETS.gitea}`,
	]);
	expect(asked[1].url).toBe(
		`${GITEA}/api/v1/repos/acme/app/issues?state=all&type=issues&page=1&limit=50`,
	);
	// What was there keeps its id, its number upstream and its first date.
	expect(await row("repo_issue", "ig")).toMatchObject({
		title: "Changed",
		body: "Body 1",
		external_id: null,
		external_created_at: null,
		external_updated_at: "2026-03-02T01:02:03",
		assignee_logins: ["ann"],
		labels: [{ name: "bug", color: "f00" }, { name: "plain" }],
		comment_count: 2,
		author_login: "octo",
		created_at: "2026-01-01T00:00:00",
	});
	expect(await age("repo_issue", "updated_at", "ig")).toBeLessThan(60);
	const [seven] =
		await pg`SELECT id, to_jsonb(i) AS row FROM repo_issue i WHERE repo_id = 'rg' AND number = 7`;
	expect(seven.id).toMatch(/^[a-z0-9]{24}$/);
	expect(seven.row).toMatchObject({
		external_id: "9007",
		author_login: null,
		assignee_logins: [],
		labels: [],
		comment_count: 0,
		external_created_at: "2026-03-01T01:02:03",
		closed_at: null,
	});
	const [eight] =
		await pg`SELECT id, to_jsonb(i) AS row FROM repo_pull_request i WHERE repo_id = 'rg'`;
	expect(eight.row).toMatchObject({
		number: 8,
		state: "merged",
		is_draft: true,
		head_branch: "topic",
		base_branch: "main",
		merged_at: "2026-03-05T00:00:00.123",
		additions: null,
	});
	expect(await age("repo", "last_synced_at", "rg")).toBeLessThan(60);
	expect(await age("repo", "updated_at", "rg")).toBeLessThan(60);
	expect(told).toEqual([
		{
			event: "repo.synced",
			data: {
				repoId: "rg",
				organizationId: "o1",
				initiatorId: "editor",
			},
		},
	]);
	remote[`GET ${GITEA}/api/v1/repos/acme/app/pulls`] = () => [
		pull(8, { title: "Again", draft: false, head: null, state: "closed" }),
	];
	await call("editor", "POST", "/repo/rg/sync");
	expect(await row("repo_pull_request", eight.id)).toMatchObject({
		title: "Again",
		state: "closed",
		is_draft: false,
		head_branch: null,
		merged_at: null,
	});
	// The repository of the same name in the other organization is not touched.
	expect((await row("repo_issue", "ig2")).title).toBe("Theirs one");
	expect((await row("repo", "rg2")).last_synced_at).toBeNull();

	const late = await call("editor", "POST", "/repo/rg/sync?background=true");
	expect([late.status, late.text]).toEqual([202, '{"started":true}']);
	await settled();
	expect(told).toHaveLength(3);
	remote[`GET ${GITEA}/api/v1/repos/acme/app/pulls`] = () => new Response("");
	expect((await call("editor", "POST", "/repo/rg/sync")).status).toBe(500);
	expect(told).toHaveLength(3);
	await pg`UPDATE repo SET config = NULL WHERE id = 'rg'`;
	expect((await call("editor", "POST", "/repo/rg/sync")).status).toBe(500);
}, 30_000);

test("R10 GitHub: what it has is stored, with the size of a change", async () => {
	remote["GET /repos/acme/app/issues"] = () => [
		issue(1, {
			state: "closed",
			closed_at: "2026-03-03T00:00:00Z",
			labels: ["a"],
		}),
		issue(3, { pull_request: {} }),
	];
	remote["GET /repos/acme/app/pulls"] = () => [pull(3), pull(5), pull(6)];
	const size = { additions: 10, deletions: 20, changed_files: 30 };
	remote["GET /repos/acme/app/pulls/5"] = () => pull(5, size);
	const synced = await call("owner", "POST", "/repo/r1/sync");
	expect(synced.body).toEqual({ issues: 1, pullRequests: 3 });
	expect(await row("repo_issue", "i1")).toMatchObject({
		state: "closed",
		closed_at: "2026-03-03T00:00:00",
		labels: [{ name: "a" }],
		external_id: "901",
	});
	expect(await row("repo_issue", "i2")).toMatchObject({ state: "closed" });
	// #3 did not change upstream, #5 had no size, #6 cannot be read.
	expect(await row("repo_pull_request", "p3")).toMatchObject({
		title: "Pull 3",
		additions: 1,
		deletions: 2,
		changed_files: 3,
	});
	expect(await row("repo_pull_request", "p5")).toMatchObject(size);
	expect(asks("GET", "/repos/acme/app/pulls/").map((a) => a.url)).toEqual([
		"/repos/acme/app/pulls/5",
		"/repos/acme/app/pulls/6",
	]);
	const [six] =
		await pg`SELECT to_jsonb(p) AS row FROM repo_pull_request p WHERE number = 6`;
	expect(six.row).toMatchObject({ additions: null, external_id: "9006" });
	remote["GET /repos/acme/app/pulls"] = () => [
		pull(3, { updated_at: "2026-04-01T00:00:00Z" }),
	];
	remote["GET /repos/acme/app/pulls/3"] = () => pull(3, size);
	await call("owner", "POST", "/repo/r1/sync");
	expect(await row("repo_pull_request", "p3")).toMatchObject({
		...size,
		external_updated_at: "2026-04-01T00:00:00",
	});
	expect(await age("repo", "last_synced_at", "r1")).toBeLessThan(60);
	expect(told[0]).toEqual({
		event: "repo.synced",
		data: { repoId: "r1", organizationId: "o1", initiatorId: "owner" },
	});
	const sync = await use("repo/services/sync-gitea-repo", "syncGiteaRepo");
	expect(await status(sync("r1"))).toBe(500);
	expect(
		await status(
			(await use("repo/services/sync-gitea-repo", "syncRepo"))("no"),
		),
	).toBe(500);
}, 30_000);

test("R29 whether anybody may read a repository is asked of its provider", async () => {
	const site = `GET ${GITEA}/api/v1/repos/acme/app`;
	const check = await use(
		"scheduler/check-repo-visibility",
		"checkRepoVisibility",
	);
	const refuse = (code: number) => new Response("{}", { status: code });
	const state = async (id: string) => {
		const { is_private, visibility_checked_at, external_id } = await row(
			"repo",
			id,
		);
		return [is_private, visibility_checked_at !== null, external_id];
	};
	/** After one look, from either stored value: private, looked at, id. */
	const after = async (
		id: string,
		external: string | null,
		answer: unknown,
	) => {
		remote[id === "r1" ? "GET /repos/acme/app" : site] =
			typeof answer === "function" ? (answer as () => unknown) : () => answer;
		const states: unknown[] = [];
		for (const before of [true, false]) {
			await pg`UPDATE repo SET is_private = ${before}, visibility_checked_at = NULL,
				external_id = ${external} WHERE id = ${id}`;
			await check();
			states.push(await state(id));
		}
		return states;
	};
	const twice = (...one: unknown[]) => [one, one];
	const unknown = (external: string | null) => [
		[true, false, external],
		[false, false, external],
	];
	await pg`UPDATE repo SET is_active = false WHERE id NOT IN ('r1', 'rg')`;
	const open = twice(false, true, "11");
	const shut = twice(true, true, "11");
	const app = (more: Json) => found("acme", 11, "app", more);
	expect(await after("r1", "11", app({ private: false }))).toEqual(open);
	expect(await after("r1", "11", app({ private: true }))).toEqual(shut);
	// The name went to another repository, or nobody knows which it was.
	const other = app({ id: 99, private: false });
	expect(await after("r1", "11", other)).toEqual(shut);
	expect(await after("r1", null, other)).toEqual(twice(true, true, null));
	expect(await after("r1", "11", () => refuse(404))).toEqual(shut);
	for (const code of [403, 451])
		expect(await after("r1", "11", () => refuse(code))).toEqual(unknown("11"));

	expect(await after("rg", "11", { id: 11, private: false })).toEqual(open);
	expect(await after("rg", "11", { id: 99, private: false })).toEqual(shut);
	expect(await after("rg", "11", () => new Response(""))).toEqual(shut);
	expect(await after("rg", "11", { id: 11, private: true })).toEqual(shut);
	// With the token it says that it is public, whoever else may see it.
	for (const code of [401, 403, 404]) {
		const members = ({ auth }: Asked) =>
			auth ? { id: 11, private: false, internal: false } : refuse(code);
		expect(await after("rg", "11", members)).toEqual(shut);
	}
	for (const code of [429, 500, 301])
		expect(await after("rg", "11", () => refuse(code))).toEqual(unknown("11"));
	// It never asks with the token, and takes no id from an answer.
	asked.length = 0;
	await pg`UPDATE repo SET is_active = false WHERE id = 'r1'`;
	expect(await after("rg", "11", { id: 11, private: false })).toEqual(open);
	expect(asked.map((a) => a.auth)).toEqual(["", ""]);
	expect(await after("rg", null, { id: 11, private: false })).toEqual(
		twice(true, true, null),
	);
	expect(await after("rg", "11", { id: 99, private: false })).toEqual(shut);

	// An older question whose answer comes late changes nothing.
	let answer = (_: unknown) => {};
	remote[site] = () => new Promise((resolve) => (answer = resolve));
	asked.length = 0;
	const slow = check();
	while (!asked.length) await Bun.sleep(5);
	remote[site] = () => refuse(404);
	await check();
	answer({ id: 11, private: false });
	await slow;
	expect(await state("rg")).toEqual([true, true, "11"]);

	// Nor does one about a name that was changed meanwhile; and what was known
	// of the old name is gone. The same name again changes nothing.
	const known = async (name: string) => {
		await pg`UPDATE repo SET is_private = false, visibility_checked_at = now() AT TIME ZONE 'utc' WHERE id = 'rg'`;
		const got = await call("editor", "PATCH", "/repo/rg", { name });
		expect(got.status).toBe(200);
		return state("rg");
	};
	expect(await known("app")).toEqual([false, true, "11"]);
	remote[site] = () => new Promise((resolve) => (answer = resolve));
	asked.length = 0;
	const old = check();
	while (!asked.length) await Bun.sleep(5);
	expect(await known("secret")).toEqual([false, false, "11"]);
	answer({ id: 11, private: false });
	await old;
	expect(await state("rg")).toEqual([false, false, "11"]);
	await known("app");

	// The time is the database's, not that of a server whose clock is ahead.
	remote[site] = () => ({ id: 11, private: false });
	const clock = spyOn(Date, "now").mockReturnValue(
		Date.now() + 30 * 86_400_000,
	);
	const RealDate = globalThis.Date;
	try {
		globalThis.Date = class extends RealDate {
			constructor(...args: [] | [number]) {
				super(...((args.length ? args : [RealDate.now()]) as [number]));
			}
		} as DateConstructor;
		await check();
	} finally {
		globalThis.Date = RealDate;
		clock.mockRestore();
	}
	expect(await age("repo", "visibility_checked_at", "rg")).toBeLessThan(60);

	// One that never answers does not keep the round from ending.
	remote[site] = () => new Promise(() => {});
	await check(50);
	expect(await state("rg")).toEqual([false, true, "11"]);

	// The scheduler does this, and one round at a time.
	const { initializeScheduler, jobs, shutdownScheduler } = await import(
		`${L}/scheduler/index.ts`
	);
	shutdownScheduler();
	initializeScheduler();
	try {
		const [job, ...more] = jobs.filter(
			(one: { options: { protect?: unknown } }) => one.options.protect,
		);
		expect(more).toEqual([]);
		remote[site] = () => refuse(404);
		await job.trigger();
		expect(await state("rg")).toEqual([true, true, "11"]);
	} finally {
		shutdownScheduler();
	}

	// Paused, it is not asked.
	await pg`UPDATE repo SET is_active = false`;
	asked.length = 0;
	await check();
	expect(asked).toEqual([]);
}, 30_000);

test("R30 a sync stores nothing of another repository that has the name now", async () => {
	remote["GET /repos/acme/app"] = () => found("acme", 99, "app");
	remote[`GET ${GITEA}/api/v1/repos/acme/app`] = () => ({ id: 99 });
	for (const path of ["/repos/acme/app", `${GITEA}/api/v1/repos/acme/app`]) {
		remote[`GET ${path}/issues`] = () => [issue(1, { title: "Theirs" })];
		remote[`GET ${path}/pulls`] = () => [];
	}
	const before = await stored();
	for (const id of ["r1", "rg"]) {
		const got = await call("owner", "POST", `/repo/${id}/sync`);
		expect([got.status, got.text]).toEqual([
			409,
			"acme/app is another repository now. Connect it again, or change its name to the new one.",
		]);
	}
	expect(await stored()).toEqual(before);
	expect(told).toEqual([]);
}, 30_000);

test("R31 a sync keeps a missing id, but only before the first content", async () => {
	const site = `GET ${GITEA}/api/v1/repos/acme/app`;
	const sync = async () =>
		(await call("owner", "POST", "/repo/rg/sync")).status;
	const id = async () => (await row("repo", "rg")).external_id;
	remote[site] = () => ({ id: 11 });
	remote[`${site}/issues`] = () => [];
	remote[`${site}/pulls`] = () => [];

	// What is there may be from another repository: an issue, or a pull request.
	await pg`UPDATE repo SET external_id = NULL WHERE id = 'rg'`;
	await pg`DELETE FROM repo_pull_request WHERE repo_id = 'rg'`;
	expect(
		(await pg`SELECT 1 FROM repo_issue WHERE repo_id = 'rg'`).length,
	).toBeGreaterThan(0);
	expect([await sync(), await id()]).toEqual([200, null]);
	await pg`DELETE FROM repo_issue WHERE repo_id = 'rg'`;
	await pg`INSERT INTO repo_pull_request (id, repo_id, number, title, state, url)
		VALUES ('rg-pull', 'rg', 7, 'Theirs', 'open', 'u')`;
	expect([await sync(), await id()]).toEqual([200, null]);
	await pg`DELETE FROM repo_pull_request WHERE repo_id = 'rg'`;

	// Two at once: the later one hears of another repository.
	let answer = (_: unknown) => {};
	remote[site] = () => new Promise((resolve) => (answer = resolve));
	asked.length = 0;
	const slow = sync();
	while (!asked.length) await Bun.sleep(5);
	remote[site] = () => ({ id: 11 });
	expect([await sync(), await id()]).toEqual([200, "11"]);
	answer({ id: 99 });
	expect([await slow, await id()]).toEqual([409, "11"]);
}, 30_000);

test("R11 a GitHub App that was installed again is found, and remembered", async () => {
	remote["GET /users/acme/installation"] = () => ({
		id: 9,
		account: { id: 700, login: "acme" },
	});
	await pg`UPDATE repo SET config = ${config({ installationId: 7, icon: "Box" })} WHERE id = 'r1'`;
	expect((await call("owner", "GET", "/repo/r1/milestones")).status).toBe(500);
	expect((await row("repo", "r1")).config).toEqual({
		installationId: 9,
		icon: "Box",
	});
	expect(await age("repo", "updated_at", "r1")).toBeLessThan(60);
	const once = await row("repo", "r1");
	await call("owner", "GET", "/repo/r1/milestones");
	expect(await row("repo", "r1")).toEqual(once);
	delete remote["GET /users/acme/installation"];
	const not = await call("owner", "GET", "/repo/r1/milestones");
	expect(not.status).toBe(422);
}, 30_000);

test("R12 what goes to GitHub, and in whose name", async () => {
	await pg`INSERT INTO github_user_grant (id, user_id, provider_id, github_user_id, github_login, access_token)
		VALUES ('g', 'owner', 'github-delegation', '1', 'octo', ${SECRETS.delegated})`;
	const answer = { id: 3, html_url: "h", created_at: "2026-03-01T00:00:00Z" };
	remote["POST /repos/acme/app/issues/1/comments"] = () => answer;
	remote["GET /repos/acme/app/issues/1"] = () => issue(1, { comments: 9 });
	const comment = await call("owner", "POST", "/repo/r1/issues/1/comments", {
		body: "hello",
	});
	expect(comment.body).toEqual({
		id: "3",
		url: "h",
		createdAt: "2026-03-01T00:00:00.000Z",
		author: "github-user",
	});
	expect(asks("POST", "/repos/")[0]).toMatchObject({
		auth: `token ${SECRETS.delegated}`,
		body: { body: "hello\n\n> The owner (sent from kaneo)" },
	});
	const bot = await call("editor", "POST", "/repo/r1/issues/1/comments", {
		body: "hello",
	});
	expect(bot.body.author).toBe("github-app");
	expect(asks("POST", "/repos/")[1]).toMatchObject({
		auth: `token ${SECRETS.installation}-7`,
		body: { body: "hello\n\n> The editor (sent from kaneo)" },
	});
	await settled();
	expect((await row("repo_issue", "i1")).comment_count).toBe(9);

	remote["PATCH /repos/acme/app/issues/1"] = () => issue(1);
	const closed = await call("owner", "POST", "/repo/r1/issues/1/close", {
		reason: "not_planned",
	});
	expect(closed.body).toMatchObject({ id: "i1", taskLinks: [] });
	const edited = await call("owner", "PATCH", "/repo/r1/issues/1", {
		title: "New",
	});
	expect(edited.body).toMatchObject({ id: "i1", taskLinks: [] });
	expect(asks("PATCH", "/repos/").at(-1)?.auth).toBe(
		`token ${SECRETS.delegated}`,
	);
	expect((await call("owner", "PATCH", "/repo/r1/issues/1", {})).status).toBe(
		400,
	);
	remote["PUT /repos/acme/app/pulls/3/merge"] = () => ({
		merged: false,
		message: "No",
	});
	const merge = await call(
		"owner",
		"POST",
		"/repo/r1/pull-requests/3/merge",
		{},
	);
	expect([merge.status, merge.text]).toEqual([409, "No"]);
	remote["PUT /repos/acme/app/pulls/3/merge"] = () => ({ merged: true });
	const done = await call(
		"owner",
		"POST",
		"/repo/r1/pull-requests/3/merge",
		{},
	);
	expect(done.body).toMatchObject({ id: "p3", taskLinks: [] });

	remote["GET /repos/acme/app/releases"] = () => [];
	remote["GET /users/acme/packages"] = () => [];
	remote["GET /repos/acme/app/labels"] = () => [{ name: "a", color: "b" }];
	remote["GET /repos/acme/app/assignees"] = () => [];
	remote["GET /repos/acme/app/milestones"] = () => [];
	for (const [repo, path, body] of [
		["r1", "releases", []],
		["r1", "packages", []],
		["rg", "releases", []],
		["rg", "packages", []],
		[
			"r1",
			"github-metadata",
			{
				labels: [{ name: "a", color: "b", description: null }],
				assignableUsers: [],
				milestones: [],
			},
		],
		[
			"rg",
			"github-metadata",
			{ labels: [], assignableUsers: [], milestones: [] },
		],
	] as const)
		expect((await call("viewer", "GET", `/repo/${repo}/${path}`)).body).toEqual(
			body as never,
		);
	const mutated = await call("viewer", "GET", "/repo/rg/milestones");
	expect([mutated.status, mutated.text]).toEqual([
		400,
		"GitHub mutations are only supported for GitHub repos",
	]);
	for (const path of ["repo/controllers/list-github-repo-resources"])
		expect(
			await status((await use(path, "listGitHubRepoReleases"))("no")),
		).toBe(404);
}, 60_000);

const found = (owner: string, id: number, name: string, more: Json = {}) => ({
	id,
	name,
	owner: { login: owner, id: owner === "acme" ? 700 : 800 },
	html_url: `https://github.com/${owner}/${name}`,
	description: null,
	default_branch: "trunk",
	private: true,
	...more,
});

test("R13 a GitHub repository is connected through the organization's own account", async () => {
	const input = { organizationId: "o1", provider: "github" };
	remote["GET /repos/acme/fresh"] = () => found("acme", 44, "Fresh");
	const made = await call("member", "POST", "/repo", {
		...input,
		owner: "acme",
		name: "fresh",
		installationId: 7,
		url: "ignored",
		config: { accessToken: "ignored" },
	});
	expect(made.body).toMatchObject({
		owner: "acme",
		name: "Fresh",
		externalId: "44",
		url: "https://github.com/acme/Fresh",
		description: null,
		defaultBranch: "trunk",
		isPrivate: true,
		config: { installationId: 7 },
	});
	remote["GET /repos/acme/app"] = () => found("acme", 11, "app");
	expect(
		(
			await call("member", "POST", "/repo", {
				...input,
				owner: "acme",
				name: "app",
				installationId: 7,
			})
		).status,
	).toBe(409);
	// Renamed on GitHub since: the hidden one that is here, not a new one.
	remote["GET /repos/acme/vault2"] = () => found("acme", 12, "vault2");
	const renamed = await call("member", "POST", "/repo", {
		...input,
		owner: "acme",
		name: "vault2",
		installationId: 7,
	});
	expect([renamed.status, renamed.text]).toEqual([
		409,
		"acme/vault2 is already connected to this organization, maybe under a former name",
	]);
	const other = await call("member", "POST", "/repo", {
		...input,
		owner: "globex",
		name: "site",
		installationId: 8,
	});
	expect([other.status, other.text]).toEqual([
		400,
		"GitHub account is not connected to this organization",
	]);
	const absent = await call("member", "POST", "/repo", {
		...input,
		owner: "acme",
		name: "none",
		installationId: 7,
	});
	expect([absent.status, absent.text]).toEqual([
		404,
		"Repository is not available to this GitHub account",
	]);
}, 30_000);

const hook = async (payload: unknown, secret: string | null) => {
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const res = await fetch(`${base}/api/repo/webhook/gitea`, {
		method: "POST",
		headers: secret
			? {
					"x-gitea-signature": createHmac("sha256", secret)
						.update(body)
						.digest("hex"),
				}
			: {},
		body,
	});
	const text = await res.text();
	answers.push(text);
	return [res.status, text];
};
const BAD = [400, '{"error":"Invalid webhook signature"}'];
const OK = [200, '{"status":"success"}'];

test("R14 a Gitea webhook refreshes the repository whose secret signed it", async () => {
	for (const kind of ["issues", "pulls"])
		remote[`GET ${GITEA}/api/v1/repos/acme/app/${kind}`] = () => [];
	const payload = { repository: { name: "app", owner: { login: "acme" } } };
	await pg`DELETE FROM repo WHERE id = 'rg2'`;
	expect(await hook("{", SECRETS.hook1)).toEqual([
		400,
		'{"error":"Invalid JSON payload"}',
	]);
	for (const missing of [{}, null, { repository: { name: "app" } }])
		expect(await hook(missing, SECRETS.hook1)).toEqual([
			400,
			'{"error":"Webhook repository is missing"}',
		]);
	expect(await hook(payload, null)).toEqual(BAD);
	expect(await hook(payload, "wrong")).toEqual(BAD);
	expect(
		await hook({ repository: { name: "x", owner: { login: "acme" } } }, null),
	).toEqual(OK);
	expect(asked).toEqual([]);
	expect(await hook(payload, SECRETS.hook1)).toEqual(OK);
	expect(told.map((t) => t.data.repoId)).toEqual(["rg"]);
	expect(
		await hook(
			{ repository: { name: "app", owner: { username: "acme" } } },
			SECRETS.hook1,
		),
	).toEqual(OK);
	expect(told).toHaveLength(2);
	await pg`UPDATE repo SET is_active = false WHERE id = 'rg'`;
	expect(await hook(payload, SECRETS.hook1)).toEqual(OK);
	await pg`UPDATE repo SET is_active = true, config = config - 'webhookSecret' WHERE id = 'rg'`;
	expect(await hook(payload, SECRETS.hook1)).toEqual(BAD);
	expect(told).toHaveLength(2);
	expect((await row("repo", "r1")).last_synced_at).toBeNull();
}, 30_000);

const githubHook = async (event: string, payload: object, secret: string) => {
	const body = JSON.stringify(payload);
	const res = await fetch(`${base}/api/repo/webhook/github`, {
		method: "POST",
		headers: {
			"x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
			"x-github-event": event,
			"x-github-delivery": "d",
		},
		body,
	});
	const text = await res.text();
	answers.push(text);
	return res.status;
};

test("R15 a GitHub webhook reaches the tasks that follow the issue", async () => {
	await pg`DELETE FROM repo WHERE provider = 'gitea'`;
	await link("l1", "t1", { issue: "i1" }, true);
	await link("l2", "t2", { issue: "i1" });
	const payload = (action: string, more: Json = {}) => ({
		action,
		issue: issue(1, { title: "From GitHub", body: null }),
		changes: { title: { from: "x" } },
		installation: { id: 7 },
		repository: {
			name: "app",
			full_name: "acme/app",
			owner: { login: "acme" },
		},
		...more,
	});
	expect(await githubHook("issues", payload("edited"), "wrong")).not.toBe(200);
	expect((await row("task", "t1")).title).toBe("first");
	expect(await githubHook("issues", payload("edited"), SECRETS.app)).toBe(200);
	expect(await row("task", "t1")).toMatchObject({
		title: "From GitHub",
		description: "",
		status: "to-do",
	});
	expect(await age("task", "updated_at", "t1")).toBeLessThan(60);
	expect((await row("task", "t2")).title).toBe("second");
	expect(await row("task_repo_item_link", "l1")).toMatchObject({
		sync_broken_at: null,
		sync_broken_reason: null,
	});
	// The mirror of the repository was refreshed too.
	expect(told.map((t) => t.event)).toEqual(["repo.synced"]);

	expect(await githubHook("issues", payload("closed"), SECRETS.app)).toBe(200);
	expect((await row("task", "t1")).status).toBe("done");
	expect((await row("task", "t2")).status).toBe("to-do");
	expect(told.filter((t) => t.event === "task.status_changed")).toEqual([
		{
			event: "task.status_changed",
			data: {
				taskId: "t1",
				boardId: "b1",
				userId: null,
				oldStatus: "to-do",
				newStatus: "done",
				title: "From GitHub",
				assigneeId: "member",
				type: "status_changed",
				initiatorId: undefined,
			},
		},
	]);
	const follow = await use(
		"repo/controllers/sync-follower-status-for-issue",
		"syncFollowerStatusForIssue",
	);
	const event = {
		owner: "acme",
		repo: "app",
		issueNumber: 1,
		organizationIds: ["o1"],
		eventType: "issue_reopened",
		fallbackStatus: "later",
	};
	expect(await follow({ ...event, fallbackStatus: "done" })).toEqual([]);
	expect(await follow({ ...event, alreadyHandledTaskIds: ["t1"] })).toEqual([]);
	expect(await follow({ ...event, issueNumber: 2 })).toEqual([]);
	for (const organizationIds of [[], ["o2"]])
		expect(await follow({ ...event, organizationIds })).toEqual([]);
	expect(await follow(event)).toEqual(["t1"]);
	expect((await row("task", "t1")).status).toBe("later");
}, 30_000);

test("R16 followers change all together or not at all", async () => {
	await link("l1", "t1", { issue: "i1" }, true);
	await link("l2", "t2", { issue: "i1" }, true);
	const before = await stored();
	const followers = await use(
		"repo/controllers/sync-task-from-issue",
		"syncFollowersForIssue",
	);
	const change = { repoIssueId: "i1", title: "New", body: "new" };
	expect(
		await refusing("task_repo_item_link", "UPDATE", "true", () =>
			status(followers(change)),
		),
	).toBe(500);
	expect(await stored()).toEqual(before);
	expect(
		((await followers(change)) as Array<{ taskId: string }>)
			.map((f) => f.taskId)
			.sort(),
	).toEqual(["t1", "t2"]);
	expect(await row("task", "t2")).toMatchObject({
		title: "New",
		description: "new",
	});

	// One task, asked for by a person.
	remote["GET /repos/acme/app/issues/1"] = () => issue(1, { title: "Newer" });
	const was = await stored();
	const retry = "/repo/r1/issues/1/synced-tasks/t1/retry";
	const failed = await refusing("task_repo_item_link", "UPDATE", "true", () =>
		call("owner", "POST", retry),
	);
	expect(failed.status).toBe(500);
	expect(await stored()).toEqual(was);
	expect((await call("owner", "POST", retry)).body.title).toBe("Newer");
	expect((await row("task", "t2")).title).toBe("New");
}, 30_000);

test("R17 media of a repository", async () => {
	const path = "/repo/r1/media-upload/finalize";
	const made = await call("editor", "POST", path, {
		...media,
		key: ` ${KEY("r1")} `,
	});
	expect(Object.keys(made.body)).toEqual(["id", "repoId", "url"]);
	const id = made.body.id;
	expect(id).toMatch(/^[a-z0-9]{24}$/);
	expect(made.body).toEqual({ id, repoId: "r1", url: `/api/asset/${id}` });
	const { created_at, ...asset } = await row("asset", id);
	expect(created_at).toBeString();
	expect(asset).toEqual({
		id,
		organization_id: "o1",
		board_id: null,
		repo_id: "r1",
		task_id: null,
		activity_id: null,
		object_key: KEY("r1"),
		filename: "a.png",
		mime_type: "image/png",
		size: 12,
		kind: "image",
		surface: "description",
		created_by: "editor",
	});
	const pdf = await call("editor", "POST", path, {
		...media,
		contentType: "application/pdf",
		key: `${KEY("r1")}2`,
	});
	expect((await row("asset", pdf.body.id)).kind).toBe("attachment");
	const before = await stored();
	for (const key of [
		KEY("rh"),
		KEY("r1").replace("o1", "o2"),
		KEY("r1").replace("descriptions", "comments"),
	]) {
		const got = await call("editor", "POST", path, { ...media, key });
		expect([got.status, got.text]).toEqual([
			400,
			'{"message":"Upload key does not match repo context"}',
		]);
	}
	expect(
		(
			await call("editor", "POST", path, {
				...media,
				size: 1.5,
				key: `${KEY("r1")}3`,
			})
		).status,
	).toBe(500);
	expect(
		(await call("editor", "POST", path, { ...media, key: KEY("r1") })).status,
	).toBe(500);
	expect(await stored()).toEqual(before);
	const url = await call("editor", "PUT", "/repo/r1/media-upload", media);
	expect(url.body.key).toStartWith("organization/o1/repo/r1/descriptions/a-");
}, 30_000);

const label = {
	add: () => use("plugins/gitea/utils/sync-label-to-gitea", "syncLabelToGitea"),
	remove: () =>
		use("plugins/gitea/utils/sync-label-to-gitea", "removeLabelFromGitea"),
};
const giteaBoard = {
	baseUrl: GITEA,
	accessToken: SECRETS.gitea,
	repositoryOwner: "acme",
	repositoryName: "app",
};

test("R18 a label goes to the Gitea issue of its task", async () => {
	const repo = `${GITEA}/api/v1/repos/acme/app`;
	remote[`GET ${repo}/labels`] = () => [{ id: 5, name: "bug" }];
	remote[`GET ${repo}/issues/1`] = () => issue(1, { labels: [] });
	remote[`POST ${repo}/issues/1/labels`] = () => [];
	remote[`DELETE ${repo}/issues/1/labels/5`] = () =>
		new Response(null, { status: 204 });
	const add = await label.add();
	await integration("n1", "b1", "github", giteaBoard);
	await integration("n2", "b1", "gitea", giteaBoard);
	await pg`INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url)
		VALUES ('e0', 't1', NULL, 'issue', '9', 'u'), ('e1', 't1', 'n1', 'issue', '9', 'u'),
			('e2', 't1', 'n2', 'branch', '9', 'u')`;
	await add("t1", "bug", "red");
	expect(asked).toEqual([]);
	await pg`INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url)
		VALUES ('e3', 't1', 'n2', 'issue', '1', 'u')`;
	await add("t2", "bug", "red");
	expect(asked).toEqual([]);
	await add("t1", "bug", "red");
	expect(asks("POST", repo)).toMatchObject([
		{ auth: `token ${SECRETS.gitea}`, body: { labels: [5] } },
	]);
	await (await label.remove())("t1", "bug");
	expect(asks("DELETE", repo)).toHaveLength(1);
	asked.length = 0;
	for (const [column, value] of [
		["config", "{"],
		["config", JSON.stringify({ ...giteaBoard, accessToken: "" })],
	]) {
		await pg`UPDATE integration SET ${pg(column)} = ${value} WHERE id = 'n2'`;
		await add("t1", "bug", "red");
	}
	expect(asked).toEqual([]);
}, 30_000);

// ---- What the Drizzle queries let through, and must not. ----

test("R19 a task on a hidden or a read-only board is not shown, linked or sent", async () => {
	await link("lh", "th", { issue: "i1" }, true);
	await link("ll", "tl", { issue: "i1" }, true);
	await link("l1", "t1", { issue: "i1" });
	await link("lp", "th", { pull: "p3" });
	await pg`INSERT INTO external_link (id, task_id, resource_type, external_id, url)
		VALUES ('e1', 'th', 'issue', '1', 'https://github.com/acme/app/issues/1')`;
	const links = async (who: Caller, path: string) =>
		(await call(who, "GET", `/repo/r1/${path}`)).body.taskLinks
			.map((l: Json) => l.taskId)
			.sort();
	expect(await links("owner", "issues/1")).toEqual(["t1", "th", "tl"]);
	expect(await links("editor", "issues/1")).toEqual(["t1", "tl"]);
	expect(await links("viewer", "issues/1")).toEqual(["t1", "tl"]);
	expect(await links("owner", "pull-requests/3")).toEqual(["th"]);
	expect(await links("member", "pull-requests/3")).toEqual([]);

	remote["GET /repos/acme/app/issues/1"] = () => issue(1);
	remote["POST /repos/acme/app/issues"] = () => issue(50);
	const before = await stored();
	for (const [task, board] of [
		["th", "hidden"],
		["tl", "look"],
	])
		for (const [method, path, body, text] of [
			["POST", "/issues/2/task-links", { taskId: task }, "Task not found"],
			[
				"DELETE",
				`/issues/1/task-links/${task}`,
				undefined,
				"Task link not found",
			],
			["POST", "/issues/2/synced-tasks", { boardId: board }, "Board not found"],
			["POST", "/issues/1/synced-tasks", { boardId: board }, "Board not found"],
			[
				"DELETE",
				`/issues/1/synced-tasks/${task}`,
				undefined,
				"Synced task not found",
			],
			["POST", "/synced-issues", { taskId: task }, "Task not found"],
		] as const) {
			const got = await call("editor", method, `/repo/r1${path}`, body);
			expect([task, path, got.status, got.text]).toEqual([
				task,
				path,
				404,
				text,
			]);
		}
	const retry = await call(
		"editor",
		"POST",
		"/repo/r1/issues/1/synced-tasks/th/retry",
	);
	expect([retry.status, retry.text]).toEqual([
		409,
		"Task is not a synced follower of this issue",
	]);
	expect(await stored()).toEqual(before);
	expect(
		asked.filter((a) => a.method !== "GET" && a.url.startsWith("/repos/")),
	).toEqual([]);
	// Who may see the board, still may.
	expect(
		(
			await call("owner", "POST", "/repo/r1/issues/2/task-links", {
				taskId: "th",
			})
		).status,
	).toBe(200);
	expect(
		(await call("owner", "DELETE", "/repo/r1/issues/1/synced-tasks/th")).status,
	).toBe(200);
}, 60_000);

test("R20 the links of a task show nothing of another organization, or of a hidden repository", async () => {
	await link("l1", "t1", { issue: "i1" });
	await link("lh", "t1", { issue: "ih" });
	await link("lx", "t1", { issue: "ix" });
	const ids = async (who: Caller) =>
		((await call(who, "GET", "/task/t1/repo-links")).body as unknown as Json[])
			.map((l) => l.id)
			.sort();
	expect(await ids("owner")).toEqual(["l1", "lh"]);
	expect(await ids("member")).toEqual(["l1"]);
}, 30_000);

test("R21 a GitHub repository of another account cannot be connected or reached", async () => {
	// A token for `acme` can read any public repository.
	remote["GET /repos/globex/site"] = () =>
		found("globex", 21, "site", { private: false });
	const made = await call("owner", "POST", "/repo", {
		organizationId: "o1",
		provider: "github",
		owner: "globex",
		name: "site",
		installationId: 7,
	});
	expect([made.status, made.text]).toEqual([
		404,
		"Repository is not available to this GitHub account",
	]);
	// One that was connected before: its account is not the organization's.
	await pg`INSERT INTO repo (id, organization_id, provider, owner, name, url, external_id, config)
		VALUES ('stray', 'o1', 'github', 'globex', 'site', 'u', '21', ${config({ installationId: 7 })}),
			('stray2', 'o1', 'github', 'globex', 'site2', 'u', '22', ${config({ installationId: 8 })})`;
	const before = await stored();
	remote["GET /repos/globex/site/milestones"] = () => [];
	remote["GET /repos/globex/site2/milestones"] = () => [];
	for (const id of ["stray", "stray2"]) {
		const got = await call("owner", "GET", `/repo/${id}/milestones`);
		expect([id, got.status, got.text]).toEqual([
			id,
			422,
			'GitHub account "globex" is not connected to this organization',
		]);
		expect((await call("owner", "POST", `/repo/${id}/sync`)).status).toBe(422);
	}
	expect(asked.map((a) => a.url)).not.toContain(
		"/app/installations/8/access_tokens",
	);
	expect(await stored()).toEqual(before);
	expect((await call("outsider", "POST", "/repo/r2/sync")).status).toBe(500);
}, 30_000);

test("R22 a GitHub repository keeps its place under a new name", async () => {
	remote["GET /repos/acme/VAULT"] = () => found("acme", 12, "vault");
	remote["GET /repos/acme/moved"] = () => found("acme", 11, "moved");
	const before = await stored();
	for (const name of ["VAULT", "none"]) {
		const got = await call("editor", "PATCH", "/repo/r1", {
			name,
			description: "d",
		});
		expect([name, got.status, got.text]).toEqual([
			name,
			409,
			`acme/${name} is another repository on GitHub`,
		]);
	}
	expect(await stored()).toEqual(before);
	expect(
		(await call("editor", "PATCH", "/repo/r1", { name: "moved" })).body.name,
	).toBe("moved");
	asked.length = 0;
	const same = { name: "moved", description: "d" };
	expect((await call("editor", "PATCH", "/repo/r1", same)).status).toBe(200);
	expect(asked).toEqual([]);
	// GitHub leads an old name to the same repository: its real name is kept.
	remote["GET /repos/acme/APP"] = () => found("acme", 11, "moved");
	expect(
		(await call("editor", "PATCH", "/repo/r1", { name: "APP" })).body.name,
	).toBe("moved");
	// It went to another account, which gave it the name of a hidden one here.
	remote["GET /repos/acme/APP"] = () => found("globex", 11, "Vault");
	for (const id of ["11", null]) {
		await pg`UPDATE repo SET external_id = ${id}, name = 'app' WHERE id = 'r1'`;
		remote["GET /repos/acme/app"] = remote["GET /repos/acme/APP"];
		const gone = await call("editor", "PATCH", "/repo/r1", { name: "APP" });
		expect([gone.status, (await row("repo", "r1")).name]).toEqual([409, "app"]);
	}
	remote["GET /repos/acme/APP"] = () => found("acme", 11, "moved");
	// Connected before ids were stored.
	await pg`UPDATE repo SET external_id = NULL, name = 'APP' WHERE id = 'r1'`;
	expect(
		(await call("editor", "PATCH", "/repo/r1", { name: "VAULT" })).status,
	).toBe(409);
	expect(
		(await call("editor", "PATCH", "/repo/r1", { name: "moved" })).body.name,
	).toBe("moved");
}, 30_000);

test("R23 Gitea is asked only at a public address, and its error stays inside", async () => {
	for (const path of ["", "/issues", "/pulls"])
		for (const origin of ["http://127.0.0.1:9", "http://169.254.169.254"])
			remote[`GET ${origin}/api/v1/repos/acme/app${path}`] = () =>
				new Response(INNER, { status: 500 });
	for (const baseUrl of [
		"http://127.0.0.1:9",
		"http://169.254.169.254",
		`${GITEA}/?x=`,
	]) {
		await pg`UPDATE repo SET config = ${config({ baseUrl, accessToken: SECRETS.gitea })} WHERE id = 'rg'`;
		expect((await call("editor", "POST", "/repo/rg/sync")).status).toBe(500);
		expect([baseUrl, asked]).toEqual([baseUrl, []]);
	}
	// A public one that sends the request on, or answers with an error.
	await pg`UPDATE repo SET config = ${config({ baseUrl: GITEA, accessToken: SECRETS.gitea })} WHERE id = 'rg'`;
	for (const answer of [
		new Response(INNER, { status: 403 }),
		Response.redirect("http://169.254.169.254/api/v1/repos/acme/app"),
	]) {
		remote[`GET ${GITEA}/api/v1/repos/acme/app`] = () => answer;
		const got = await call("editor", "POST", "/repo/rg/sync");
		expect(got.status).toBe(500);
		expect(got.text).not.toContain(INNER);
	}
	expect(asked).toHaveLength(2);
	expect(told).toEqual([]);
}, 30_000);

test("R24 a Gitea webhook counts for the organization of its secret only", async () => {
	for (const kind of ["issues", "pulls"])
		remote[`GET ${GITEA}/api/v1/repos/acme/app/${kind}`] = () => [];
	const payload = { repository: { name: "app", owner: { login: "acme" } } };
	const synced = () => told.map((t) => t.data.repoId);
	expect(await hook(payload, SECRETS.hook1)).toEqual(OK);
	expect(synced()).toEqual(["rg"]);
	expect(await hook(payload, SECRETS.hook2)).toEqual(OK);
	expect(synced()).toEqual(["rg", "rg2"]);
	// Both have one secret, and the first cannot be refreshed.
	await pg`UPDATE repo SET config = ${config({ baseUrl: GITEA, webhookSecret: SECRETS.hook1 })} WHERE id = 'rg2'`;
	told.length = 0;
	expect(await hook(payload, SECRETS.hook1)).toEqual(OK);
	expect(synced()).toEqual(["rg"]);
	await pg`UPDATE repo SET is_active = false WHERE id = 'rg'`;
	expect((await hook(payload, SECRETS.hook1))[0]).toBe(500);
	await pg`UPDATE repo SET is_active = true WHERE id = 'rg'`;
	await pg`UPDATE repo SET config = config || ${config({ webhookSecret: SECRETS.hook2 })} WHERE id = 'rg2'`;
	told.length = 0;

	await pg`UPDATE repo SET is_active = false WHERE id = 'rg2'`;
	expect(await hook(payload, SECRETS.hook2)).toEqual(BAD);
	expect(await hook(payload, SECRETS.hook1)).toEqual(OK);
	expect(synced()).toEqual(["rg"]);
	expect(await hook(payload, "wrong")).toEqual(BAD);
}, 30_000);

test("R25 a GitHub webhook changes no task of a Gitea repository or of another organization", async () => {
	await link("lg", "t1", { issue: "ig" }, true);
	await link("lx", "tx", { issue: "i1" }, true);
	await link("l2", "t2", { issue: "i1" }, true);
	const follow = await use(
		"repo/controllers/sync-follower-status-for-issue",
		"syncFollowerStatusForIssue",
	);
	const followers = await use(
		"repo/controllers/sync-task-from-issue",
		"syncFollowersForIssue",
	);
	const untouched = async () => [
		await row("task", "t1"),
		await row("task", "tx"),
		await row("task_repo_item_link", "lg"),
		await row("task_repo_item_link", "lx"),
	];
	const before = await untouched();
	const closed = {
		owner: "acme",
		repo: "app",
		issueNumber: 1,
		organizationIds: ["o1"],
		eventType: "issue_closed",
		fallbackStatus: "done",
	};
	expect(await follow(closed)).toEqual(["t2"]);
	expect(
		await followers({ repoIssueId: "i1", title: "New", body: "n" }),
	).toEqual([{ taskId: "t2" }]);
	expect(
		await followers({ repoIssueId: "ig", title: "New", body: "n" }),
	).toEqual([]);
	expect(await untouched()).toEqual(before);
	expect(await row("task", "t2")).toMatchObject({
		title: "New",
		status: "done",
	});
	// `o2` has them too, but the webhook does not count for it.
	await pg`UPDATE repo SET owner = 'acme', name = 'app' WHERE id = 'r2'`;
	await pg`DELETE FROM task_repo_item_link WHERE id = 'lx'`;
	await link("ls", "tx", { issue: "ix" }, true);
	const theirs = await row("task", "tx");
	expect(await follow(closed)).toEqual([]);
	expect(await row("task", "tx")).toEqual(theirs);
}, 30_000);

test("R26 labels go to an issue of the task's own organization only", async () => {
	await integration("nx", "b2", "gitea", giteaBoard);
	await pg`INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url)
		VALUES ('e1', 't1', 'nx', 'issue', '1', 'u')`;
	await (await label.add())("t1", "bug", "red");
	await (await label.remove())("t1", "bug");
	expect(asked).toEqual([]);
}, 30_000);

test("R27 what changed after it was checked is left alone", async () => {
	await link("l1", "t1", { issue: "i1" }, true);
	const viewer = { userId: "editor", organizationId: "o1" };
	const input = { repoId: "r1", viewer, organizationId: "o1" };
	const move = (board: string) => (sql: Sql) =>
		sql`UPDATE task SET board_id = ${board}, number = 90 WHERE id = 't1'`;
	// The question about the board waits, and the task goes to a hidden one.
	const grants = (sql: Sql) => sql`LOCK TABLE resource_grant`;
	const links = () =>
		pg`SELECT id, sync_enabled FROM task_repo_item_link ORDER BY id`;
	const before = await links();
	const refused = async (
		file: string,
		name: string,
		more: Json,
		change = move("hidden"),
		code = 404,
	) => {
		const run = await use(`repo/controllers/${file}`, name);
		expect(
			[
				name,
				await during(grants, change, () => status(run({ ...input, ...more }))),
			],
			name,
		).toEqual([name, code]);
		expect(await links()).toEqual(before);
		await move("b1")(pg);
	};
	const item = { number: 1, taskId: "t1", itemType: "issue" };
	await refused("repo-task-links", "removeRepoItemTaskLink", item);
	await refused("add-synced-task", "unsyncTaskFromIssue", item);
	await refused("repo-task-links", "addRepoItemTaskLink", {
		...item,
		number: 2,
	});
	await refused(
		"add-synced-task",
		"addSyncedTask",
		{ number: 2, boardId: "b1" },
		(sql) => sql`UPDATE board SET organization_id = 'o2' WHERE id = 'b1'`,
		500,
	);
	await pg`UPDATE board SET organization_id = 'o1' WHERE id = 'b1'`;

	// While GitHub was asked.
	const then = (change: () => Promise<unknown>, answer: Json) => async () => {
		await change();
		return answer;
	};
	const retry = "/repo/r1/issues/1/synced-tasks/t1/retry";
	for (const change of [
		() => move("hidden")(pg),
		() => pg`UPDATE task_repo_item_link SET sync_enabled = false`,
	]) {
		remote["GET /repos/acme/app/issues/1"] = then(change, issue(1));
		expect((await call("editor", "POST", retry)).status).toBe(409);
		expect((await row("task", "t1")).title).toBe("first");
		await move("b1")(pg);
	}
	await pg`DELETE FROM task_repo_item_link`;
	remote["POST /repos/acme/app/issues"] = then(
		() => move("hidden")(pg),
		issue(60),
	);
	const made = await call("editor", "POST", "/repo/r1/synced-issues", {
		taskId: "t1",
	});
	expect([made.status, made.text]).toEqual([
		502,
		"Created and mirrored GitHub issue #60 but linking it to the task failed: the task is no longer on its board",
	]);
	expect(await links()).toHaveLength(0);
	await move("b1")(pg);

	// A follower that moves gets no column of the board that it left.
	await link("l1", "t1", { issue: "i1" }, true);
	const follow = await use(
		"repo/controllers/sync-follower-status-for-issue",
		"syncFollowerStatusForIssue",
	);
	const closed = () =>
		follow({
			owner: "acme",
			repo: "app",
			issueNumber: 1,
			organizationIds: ["o1"],
			eventType: "issue_closed",
			fallbackStatus: "done",
		});
	expect(await during(move("look"), async () => {}, closed)).toEqual([]);
	await move("b1")(pg);
	const edited = await use(
		"repo/controllers/sync-task-from-issue",
		"syncFollowersForIssue",
	);
	expect(
		await during(
			move("b2"),
			async () => {},
			() => edited({ repoIssueId: "i1", title: "New", body: "n" }),
		),
	).toEqual([]);
	expect((await row("task", "t1")).title).toBe("first");
	await move("b1")(pg);
	// The same webhook twice at once: the second one has nothing to tell.
	const first = (sql: Sql) =>
		sql`UPDATE task SET status = 'done' WHERE id = 't1'`;
	expect(await during(first, async () => {}, closed)).toEqual([]);
	expect(told.filter((t) => t.event === "task.status_changed")).toEqual([]);

	// A repository that is no longer this organization's.
	const leave = (sql: Sql) =>
		sql`UPDATE repo SET organization_id = 'o2', name = 'left' WHERE id = 'r1'`;
	for (const [method, body, code] of [
		["PATCH", { description: "mine" }, 404],
		["DELETE", undefined, 500],
	] as const) {
		const got = await during(
			leave,
			async () => {},
			() => call("editor", method, "/repo/r1", body),
		);
		expect([method, got.status]).toEqual([method, code]);
		expect(await row("repo", "r1")).toMatchObject({
			description: null,
			organization_id: "o2",
		});
		await pg`UPDATE repo SET organization_id = 'o1', name = 'app' WHERE id = 'r1'`;
	}
}, 60_000);

test("R28 no answer, event or log holds a token or a secret", async () => {
	// A row that cannot be stored: the error names no value.
	const refused = await refusing("repo", "INSERT", "true", () =>
		call("owner", "POST", "/repo", {
			organizationId: "o1",
			provider: "gitea",
			owner: "acme",
			name: "failing",
			url: "u",
			config: { baseUrl: GITEA, accessToken: SECRETS.gitea },
		}),
	);
	expect(refused.status).toBe(500);
	// PostgreSQL quotes the JSON that it cannot read.
	const unread = await call("owner", "POST", "/repo", {
		organizationId: "o1",
		provider: "gitea",
		owner: "acme",
		name: "unread",
		url: "u",
		config: { accessToken: SECRETS.gitea, note: "a\u0000b" },
	});
	expect(unread.status).toBe(500);
	// And the row that it does not take.
	await pg`ALTER TABLE repo ADD CONSTRAINT refuse6 CHECK (name <> 'untaken')`;
	const untaken = await call("owner", "POST", "/repo", {
		organizationId: "o1",
		provider: "gitea",
		owner: "acme",
		name: "untaken",
		url: "u",
		config: { accessToken: SECRETS.gitea },
	});
	await pg`ALTER TABLE repo DROP CONSTRAINT refuse6`;
	expect(untaken.status).toBe(500);
	expect(answers.filter((text) => text.includes(INNER))).toEqual([]);
	const seen = [...answers, ...logged, ...told.map((t) => JSON.stringify(t))];
	expect(logged.length).toBeGreaterThan(0);
	for (const [name, secret] of Object.entries(SECRETS))
		expect([name, seen.filter((text) => text.includes(secret))], name).toEqual([
			name,
			[],
		]);
}, 30_000);
