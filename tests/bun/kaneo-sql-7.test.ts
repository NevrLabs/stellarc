import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { disposablePostgres } from "../helpers/postgres";

/**
 * The GitHub part of the old Kaneo tree: `plugins/github` and
 * `github-integration`. The cases ran against its Drizzle queries first; the
 * plain SQL (ADR 0022) has to answer and store the same. Users, sessions and
 * keys are inserted: nobody signs up. GitHub is faked: a request to any other
 * host fails.
 */
const L = "../../packages/kaneo-legacy/src";
const ORIGIN = "http://localhost:5273";
/** None of these may be in an answer, an event or a log. The App lives as long
 * as the test process, so its secret is the one that `kaneo-sql-6` uses too. */
const SECRETS = {
	app: "app-webhook-secret-33dd",
	installation: "ghs-installation-55ee",
};
type Sql = Awaited<ReturnType<typeof disposablePostgres>>["sql"];
type Who = "root" | "owner" | "editor" | "viewer" | "outsider";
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

const call = async (
	who: Caller,
	method: string,
	path: string,
	body?: object,
) => {
	const res = await fetch(`${base}/api/github-integration${path}`, {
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

// ---- GitHub ----

type Asked = { method: string; url: string; auth: string; body: Json };
const asked: Asked[] = [];
let remote: Record<string, (asked: Asked) => unknown> = {};
/** What GitHub was asked, without the tokens of the App. */
const asks = () =>
	asked
		.filter((a) => !a.url.endsWith("/access_tokens"))
		.map((a) => `${a.method} ${a.url}`);
/** The bodies of what was sent to an address. */
const sent = (method: string, url: string) =>
	asked.filter((a) => a.method === method && a.url === url).map((a) => a.body);
const realFetch = globalThis.fetch;
const provider = async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (url.origin === base) return realFetch(input, init);
	if (url.origin !== "https://api.github.com")
		throw new Error(`no request to ${url.origin} in a test`);
	const text = await request.text();
	const one = {
		method: request.method,
		url: `${url.pathname}${url.search}`,
		auth: request.headers.get("authorization") ?? "",
		body: text ? JSON.parse(text) : {},
	};
	asked.push(one);
	const answer = remote[`${one.method} ${url.pathname}`];
	const result = answer
		? await answer(one)
		: Response.json({ message: "Not Found" }, { status: 404 });
	const response = result instanceof Response ? result : Response.json(result);
	// Octokit reads where a list came from.
	return Object.defineProperty(response, "url", { value: request.url });
};

const installation = (id: number, account: number, login: string) => ({
	id,
	account: { id: account, login, type: "Organization" },
	permissions: { issues: "write", metadata: "read" },
});
const listed = (id: number, owner: string, name: string, more: Json = {}) => ({
	id,
	name,
	full_name: `${owner}/${name}`,
	private: true,
	owner: { login: owner, avatar_url: `https://a.test/${owner}`, type: "User" },
	description: null,
	html_url: `https://github.com/${owner}/${name}`,
	permissions: { admin: false, push: true, pull: true, triage: true },
	updated_at: "2026-01-01T00:00:00Z",
	...more,
});
/** The App: installed on `acme` (7), on `globex` (8), and on `mallory` (9),
 * whose organization here is connected to nothing. */
const github = (): typeof remote => ({
	"GET /app/installations": () => [
		installation(7, 700, "acme"),
		installation(8, 800, "globex"),
		installation(9, 900, "mallory"),
	],
	"GET /app/installations/7": () => installation(7, 700, "acme"),
	"GET /app/installations/8": () => installation(8, 800, "globex"),
	"GET /app/installations/9": () => installation(9, 900, "mallory"),
	"GET /app/installations/17": () => installation(17, 700, "acme"),
	"GET /repos/acme/app/installation": () => installation(7, 700, "acme"),
	"GET /repos/acme/two/installation": () => installation(7, 700, "acme"),
	"GET /repos/globex/site/installation": () => installation(8, 800, "globex"),
	...Object.fromEntries(
		[7, 8, 9, 17].map((id) => [
			`POST /app/installations/${id}/access_tokens`,
			() => ({
				token: `${SECRETS.installation}-${id}`,
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
				permissions: {},
				repository_selection: "all",
			}),
		]),
	),
	"GET /installation/repositories": ({ auth }) => {
		const repositories = auth.endsWith("-7")
			? [
					listed(1, "acme", "app"),
					listed(2, "acme", "two", {
						updated_at: "2026-02-01T00:00:00Z",
						permissions: undefined,
					}),
				]
			: auth.endsWith("-8")
				? [listed(3, "globex", "site"), listed(1, "acme", "app")]
				: Response.json({ message: "gone" }, { status: 404 });
		return repositories instanceof Response
			? repositories
			: { total_count: repositories.length, repositories };
	},
	"GET /repos/acme/app": () => listed(1, "acme", "app"),
	"GET /repos/acme/two": () => listed(2, "acme", "two"),
	"GET /repos/globex/site": () => listed(3, "globex", "site"),
	"GET /repos/acme/app/issues": () => [],
	"GET /repos/acme/app/pulls": () => [],
	"POST /repos/acme/app/issues/5/labels": () => [],
	"DELETE /repos/acme/app/issues/5/labels/status:to-do": () => [],
	"POST /repos/acme/app/labels": () => ({}),
	"PATCH /repos/acme/app/issues/5": () => ({}),
	"POST /repos/acme/app/issues/5/comments": () => ({
		id: 1,
		html_url: "https://github.com/acme/app/issues/5#c1",
		created_at: "2026-03-01T00:00:00Z",
	}),
});

const REPOSITORY = {
	id: 1,
	name: "app",
	full_name: "acme/app",
	html_url: "https://github.com/acme/app",
	owner: { login: "acme", id: 700 },
};
const issue = (number: number, more: Json = {}) => ({
	id: 9000 + number,
	number,
	title: `Issue ${number}`,
	body: `Body ${number}`,
	state: "open",
	user: { login: "octo", avatar_url: "https://a.test/octo" },
	labels: [],
	html_url: `https://github.com/acme/app/issues/${number}`,
	...more,
});
const pull = (number: number, ref: string, more: Json = {}) => ({
	...issue(number),
	title: `Pull ${number}`,
	body: null,
	draft: true,
	merged: false,
	merged_at: null,
	head: { ref },
	html_url: `https://github.com/acme/app/pull/${number}`,
	...more,
});

/** One webhook, signed as GitHub signs it, for installation 7 on acme/app. */
const hook = async (
	event: string,
	payload: Json,
	{ secret = SECRETS.app, headers = {} as Record<string, string> } = {},
) => {
	const body = JSON.stringify({
		installation: { id: 7 },
		repository: REPOSITORY,
		...payload,
	});
	const res = await fetch(`${base}/api/repo/webhook/github`, {
		method: "POST",
		headers: {
			"x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
			"x-github-event": event,
			"x-github-delivery": "d",
			...headers,
		},
		body,
	});
	const text = await res.text();
	answers.push(text);
	await settled();
	return res.status;
};

// ---- What is stored ----

const TABLES = [
	"task",
	"external_link",
	"label",
	"activity",
	"task_repo_item_link",
	"integration",
	"board",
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
/** Every column of a row except what only the clock and chance decide. */
const plain = ({ id: _, created_at: __, updated_at: ___, ...rest }: Json) =>
	rest;
const rowsOf = async (table: string, where: string) =>
	(
		await pg.unsafe(
			`SELECT to_jsonb(t) AS row FROM "${table}" t WHERE ${where} ORDER BY created_at, id`,
		)
	).map((r) => r.row as Json);
const linkOf = async (id: string) => {
	const link = await row("external_link", id);
	return { ...link, metadata: link?.metadata && JSON.parse(link.metadata) };
};
/** Seconds between a stored UTC `timestamp` and now. */
const age = async (table: string, id: string, column = "updated_at") =>
	Math.abs(
		Number(
			(
				await pg`SELECT extract(epoch FROM (now() AT TIME ZONE 'UTC') - ${pg(column)}) AS s
					FROM ${pg(table)} WHERE id = ${id}`
			)[0].s,
		),
	);

/** A new row holds the default of the database: its clock in the time zone of
 * the session, seven hours ahead here. */
const isNew = async (table: string, id: string) => {
	expect(Math.abs((await age(table, id, "created_at")) - 25_200)).toBeLessThan(
		60,
	);
	expect(Math.abs((await age(table, id)) - 25_200)).toBeLessThan(60);
};

/** Makes every write to `table` fail, for one `run`. */
const refusing = async <A>(
	table: string,
	on: string,
	run: () => Promise<A>,
) => {
	await pg`CREATE FUNCTION refuse7() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`;
	await pg.unsafe(`CREATE TRIGGER refuse7 BEFORE ${on} ON ${table}
		FOR EACH ROW EXECUTE FUNCTION refuse7()`);
	try {
		return await run();
	} finally {
		await pg.unsafe(`DROP TRIGGER refuse7 ON ${table}`);
		await pg`DROP FUNCTION refuse7()`;
	}
};
/** Runs `request` while an open transaction holds what `hold` touched. Once so
 * many questions wait for it, the transaction is committed. */
const during = async <A>(
	hold: (tx: Sql) => Promise<unknown>,
	request: () => Promise<A>,
	waiters = 1,
	after: (tx: Sql) => Promise<unknown> = async () => {},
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
				).length >= waiters;
		}
		expect(waiting).toBe(true);
		await after(tx as unknown as Sql);
	});
	return pending as Promise<A>;
};
/** Work that a handler left behind has ended. */
const settled = async () => {
	for (let quiet = 0, last = -1; quiet < 4; ) {
		await Bun.sleep(15);
		const now = asked.length + told.length + logged.length;
		quiet = now === last ? quiet + 1 : 0;
		last = now;
	}
};

const env: Record<string, string> = {
	AUTH_SECRET: "kaneo-sql-7-secret-0123456789abcdef",
	KANEO_CLIENT_URL: ORIGIN,
	KANEO_API_URL: "http://localhost",
	GITHUB_APP_ID: "1",
	GITHUB_APP_NAME: "kaneo-app",
	GITHUB_WEBHOOK_SECRET: SECRETS.app,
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
	for (const [name, value] of Object.entries(env)) {
		kept.set(name, process.env[name]);
		process.env[name] = value;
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
	const reset = await use("plugins/registry", "__resetPluginRegistryForTests");
	reset();
	await legacy.runStartupTasks();
	// What a webhook changes is not sent back to GitHub here: a case that sends
	// calls the plugin itself, and waits for it.
	reset();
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
	for (const event of [
		"task.status_changed",
		"comment.created",
		"comment.updated",
	])
		await subscribe(event, async (data: Json) => {
			told.push({ event, data });
		});

	for (const who of ["root", "owner", "editor", "viewer", "outsider"]) {
		await pg`INSERT INTO "user" (id, name, email, email_verified, role)
			VALUES (${who}, ${`The ${who}`}, ${`${who}@github.test`}, true,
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

const DEFAULTS = {
	branchPattern: "{slug}-{number}",
	commentTaskLinkOnGitHubIssue: true,
	statusTransitions: {
		onBranchPush: "in-progress",
		onPROpen: "in-review",
		onPRMerge: "done",
	},
};
const acme = (more: Json = {}) => ({
	repositoryOwner: "acme",
	repositoryName: "app",
	installationId: 7,
	...DEFAULTS,
	...more,
});
const connect = (
	id: string,
	board: string,
	config: Json | string,
	active = true,
) =>
	pg`INSERT INTO integration (id, board_id, type, config, is_active, created_at, updated_at)
		VALUES (${id}, ${board}, 'github',
			${typeof config === "string" ? config : JSON.stringify(config)}, ${active},
			'2026-01-01 10:00:00.123', '2026-01-01')`;
const link = (
	id: string,
	task: string,
	on: string,
	kind: string,
	external: string,
	metadata: Json | null,
) =>
	pg`INSERT INTO external_link (id, task_id, integration_id, resource_type, external_id, url, title, metadata, created_at, updated_at)
		VALUES (${id}, ${task}, ${on}, ${kind}, ${external}, ${`u-${id}`}, ${`T ${id}`},
			${metadata && JSON.stringify(metadata)}, '2026-01-01', '2026-01-01')`;
const follow = (id: string, task: string, item: string, sync = true) =>
	pg`INSERT INTO task_repo_item_link (id, task_id, repo_issue_id, sync_enabled, created_at)
		VALUES (${id}, ${task}, ${item}, ${sync}, '2026-01-02')`;
const repo = async (
	id: string,
	org: string,
	kind: string,
	owner: string,
	name: string,
	issues: number[],
) => {
	await pg`INSERT INTO repo (id, organization_id, provider, owner, name, url, is_active, created_at, updated_at)
		VALUES (${id}, ${org}, ${kind}, ${owner}, ${name}, 'u', false, '2026-01-01', '2026-01-01')`;
	for (const number of issues)
		await pg`INSERT INTO repo_issue (id, repo_id, number, title, state, url, created_at, updated_at)
			VALUES (${`${id}-${number}`}, ${id}, ${number}, 'mirrored', 'open', 'u', '2026-01-01', '2026-01-01')`;
};

/** `o1` is connected to acme, `o2` to globex. The board `b1` follows acme/app:
 * issue 5 is its task `t1`. */
beforeEach(async () => {
	await settled();
	told.length = 0;
	asked.length = 0;
	remote = github();
	await pg`DELETE FROM organization`;
	await pg`INSERT INTO organization (id, name, slug, repos_enabled, created_at)
		VALUES ('o1', 'Acme', 'acme', true, now()), ('o2', 'Globex', 'globex', true, now())`;
	// `editor`: a role that changes settings and has no access to hidden boards.
	await pg`INSERT INTO organization_role (id, organization_id, role, permission, created_at)
		VALUES ('role-editor', 'o1', 'editor', ${JSON.stringify({
			organization: ["read", "manage_settings"],
			board: ["create", "read", "update"],
			task: ["create", "read", "update"],
		})}, now())`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m1', 'o1', 'owner', 'owner', now()), ('m2', 'o1', 'editor', 'editor', now()),
			('m3', 'o1', 'viewer', 'viewer', now()), ('m4', 'o2', 'outsider', 'owner', now())`;
	await pg`INSERT INTO organization_github_installation
			(id, organization_id, installation_id, account_id, account_login, account_type)
		VALUES ('in1', 'o1', 7, 700, 'acme', 'Organization'),
			('in2', 'o2', 8, 800, 'globex', 'Organization')`;
	await pg`INSERT INTO board (id, name, slug, organization_id, org_privilege, last_task_number, created_at)
		VALUES ('b1', 'One', 'ONE', 'o1', NULL, 4, '2026-01-01'), ('free', 'Free', 'FREE', 'o1', NULL, 0, '2026-01-01'),
			('hidden', 'Hidden', 'HID', 'o1', 'none', 1, '2026-01-01'), ('look', 'Look', 'LOOK', 'o1', 'view', 0, '2026-01-01'),
			('b2', 'Two', 'TWO', 'o2', NULL, 1, '2026-01-01')`;
	await pg`INSERT INTO "column" (id, board_id, name, slug, position, is_final)
		VALUES ('c1', 'b1', 'To do', 'to-do', 0, false), ('c2', 'b1', 'Doing', 'in-progress', 1, false),
			('c3', 'b1', 'Review', 'in-review', 2, false), ('c4', 'b1', 'Done', 'done', 3, true),
			('c5', 'b1', 'Later', 'later', 4, false), ('cx', 'b2', 'To do', 'to-do', 0, false),
			('cy', 'b2', 'Done', 'done', 1, true)`;
	await pg`INSERT INTO task (id, board_id, title, description, number, position, status, column_id, priority, assignee_id, created_at, updated_at)
		VALUES ('t1', 'b1', 'first', 'text', 1, 1, 'to-do', 'c1', 'low', 'editor', '2026-01-01', '2026-01-01'),
			('t2', 'b1', 'second', NULL, 2, 2, 'to-do', 'c1', NULL, NULL, '2026-01-01', '2026-01-01'),
			('t3', 'b1', 'third', NULL, 3, 3, 'done', 'c4', NULL, NULL, '2026-01-01', '2026-01-01'),
			('tf', 'free', 'free', NULL, 1, 1, 'to-do', NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('th', 'hidden', 'hidden', NULL, 1, 1, 'to-do', NULL, NULL, NULL, '2026-01-01', '2026-01-01'),
			('tx', 'b2', 'theirs', NULL, 1, 1, 'to-do', 'cx', NULL, NULL, '2026-01-01', '2026-01-01')`;
	await connect("n1", "b1", acme());
	await connect(
		"n2",
		"b2",
		acme({
			repositoryOwner: "globex",
			repositoryName: "site",
			installationId: 8,
		}),
	);
	await link("e1", "t1", "n1", "issue", "5", {
		state: "open",
		createdFrom: "github",
	});
});

const settings = (board: string) => `/board/${board}`;
const APP = { repositoryOwner: "acme", repositoryName: "app" };
const REFUSED = 'GitHub account "globex" is not connected to this organization';

/** The task now belongs to a board of the other organization; its links stay. */
const moveAway = (task = "t1", number = 90) =>
	pg`UPDATE task SET board_id = 'b2', column_id = 'cx', number = ${number} WHERE id = ${task}`;

// ---- Requests ----

test("G1 who may not is refused on every route: nothing is stored or asked", async () => {
	await connect("nh", "hidden", acme({ repositoryName: "two" }));
	await connect("nl", "look", acme({ repositoryName: "three" }));
	const before = await stored();
	const requests = (board: string): Array<[string, string, object?]> => [
		["GET", settings(board)],
		["POST", settings(board), { ...APP, repositoryName: "two" }],
		["PATCH", settings(board), { isActive: false }],
		["DELETE", settings(board)],
		["POST", "/import-issues", { boardId: board }],
	];
	const codes = async (who: Caller, board: string, from = 0, to = 5) => {
		const got: number[] = [];
		for (const [method, path, body] of requests(board).slice(from, to))
			got.push((await call(who, method, path, body)).status);
		return got;
	};
	expect(await codes(null, "b1")).toEqual([401, 401, 401, 401, 401]);
	expect(await codes("outsider", "b1")).toEqual([403, 403, 403, 403, 403]);
	expect(await codes("agent-key", "b1")).toEqual([403, 403, 403, 403, 403]);
	expect(await codes("viewer", "b1")).toEqual([200, 403, 403, 403, 403]);
	expect(await codes("narrow-key", "b1")).toEqual([200, 403, 403, 403, 403]);
	expect(await codes("editor", "hidden", 0, 4)).toEqual([404, 404, 404, 404]);
	expect(await codes("editor", "look", 1, 4)).toEqual([404, 404, 404]);
	expect(await codes("owner", "none")).toEqual([400, 400, 400, 400, 404]);
	expect((await call(null, "GET", "/repositories")).status).toBe(401);
	expect((await call(null, "POST", "/verify", APP)).status).toBe(401);
	for (const [path, body] of [
		[settings("b1"), {}],
		[settings("b1"), { ...APP, repositoryName: "" }],
		["/import-issues", {}],
		["/verify", { repositoryOwner: "acme" }],
	] as const)
		expect((await call("owner", "POST", path, body)).status).toBe(400);
	expect(asks()).toEqual([]);
	expect(await stored()).toEqual(before);
}, 30_000);

test("G2 the settings of a board: read, change, delete", async () => {
	expect((await call("viewer", "GET", settings("free"))).text).toBe("null");
	const read = await call("viewer", "GET", settings("b1"));
	expect(JSON.stringify(read.body)).toBe(
		JSON.stringify({
			id: "n1",
			boardId: "b1",
			repositoryOwner: "acme",
			repositoryName: "app",
			installationId: 7,
			branchPattern: "{slug}-{number}",
			commentTaskLinkOnGitHubIssue: true,
			isActive: true,
			createdAt: "2026-01-01T10:00:00.123Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}),
	);
	const patched = await call("editor", "PATCH", settings("b1"), {
		commentTaskLinkOnGitHubIssue: false,
	});
	expect([patched.status, patched.body.commentTaskLinkOnGitHubIssue]).toEqual([
		200,
		false,
	]);
	expect((await row("integration", "n1")).config).toBe(
		JSON.stringify(acme({ commentTaskLinkOnGitHubIssue: false })),
	);
	expect(await age("integration", "n1")).toBeLessThan(60);
	const off = await call("owner", "PATCH", settings("b1"), { isActive: false });
	expect(off.body).toMatchObject({
		isActive: false,
		commentTaskLinkOnGitHubIssue: false,
	});
	// What the request leaves out stays, also "never said".
	await pg`UPDATE integration SET is_active = NULL WHERE id = 'n1'`;
	expect((await call("owner", "PATCH", settings("b1"), {})).body.isActive).toBe(
		true,
	);
	expect((await row("integration", "n2")).updated_at).toStartWith("2026-01-01");

	expect((await call("owner", "PATCH", settings("free"), {})).status).toBe(404);
	await pg`UPDATE integration SET config = '{"repositoryOwner":1}' WHERE id = 'n1'`;
	expect((await call("owner", "PATCH", settings("b1"), {})).status).toBe(400);
	await pg`UPDATE integration SET config = 'no json' WHERE id = 'n1'`;
	const broken = await call("owner", "PATCH", settings("b1"), {});
	expect([broken.status, broken.text]).toEqual([
		500,
		"Invalid integration config",
	]);
	expect((await call("owner", "GET", settings("b1"))).status).toBe(500);

	await pg`INSERT INTO integration (id, board_id, type, config) VALUES ('slack', 'b1', 'slack', '{}')`;
	expect((await call("owner", "DELETE", settings("b1"))).text).toBe(
		'{"success":true,"message":"GitHub integration deleted"}',
	);
	expect(
		(await pg`SELECT id FROM integration ORDER BY id`).map((r) => r.id),
	).toEqual(["n2", "slack"]);
	expect((await call("owner", "DELETE", settings("b1"))).status).toBe(404);
	expect(asks()).toEqual([]);
}, 30_000);

test("G3 a board is connected to a repository", async () => {
	const two = { ...APP, repositoryName: "two" };
	const made = await call("editor", "POST", settings("free"), two);
	const [row1] = await rowsOf("integration", "board_id = 'free'");
	expect(JSON.stringify(made.body)).toBe(
		JSON.stringify({
			id: row1.id,
			boardId: "free",
			repositoryOwner: "acme",
			repositoryName: "two",
			installationId: 7,
			isActive: true,
			createdAt: made.body.createdAt,
			updatedAt: made.body.updatedAt,
		}),
	);
	expect(plain(row1)).toEqual({
		board_id: "free",
		type: "github",
		config: JSON.stringify(acme({ repositoryName: "two" })),
		is_active: true,
	});
	expect(asks()[0]).toBe("GET /repos/acme/two/installation");

	// Again: the same row, and turned on.
	await pg`UPDATE integration SET is_active = false, updated_at = '2026-01-01' WHERE board_id = 'free'`;
	remote["GET /repos/acme/three/installation"] = () =>
		installation(7, 700, "acme");
	remote["GET /repos/acme/three"] = () => listed(4, "acme", "three");
	const again = await call("owner", "POST", settings("free"), {
		...APP,
		repositoryName: "three",
	});
	expect(again.body).toMatchObject({
		id: row1.id,
		repositoryName: "three",
		isActive: true,
		createdAt: made.body.createdAt,
	});
	expect(await age("integration", row1.id as string)).toBeLessThan(60);

	const taken = await call("owner", "POST", settings("free"), APP);
	expect([taken.status, taken.text]).toEqual([
		409,
		"Repository acme/app is already linked to another board",
	]);
	// Its own repository again, and a configuration nobody can read.
	await pg`INSERT INTO board (id, name, slug, organization_id) VALUES ('odd', 'Odd', 'ODD', 'o1')`;
	await connect("odd", "odd", "no json");
	expect((await call("owner", "POST", settings("b1"), APP)).status).toBe(200);
	// The App does not reach it yet: stored without an installation.
	const later = await call("owner", "POST", settings("free"), {
		...APP,
		repositoryName: "later",
	});
	expect([later.status, later.body.installationId]).toEqual([200, null]);
	expect(
		JSON.parse((await row("integration", row1.id as string)).config),
	).toEqual(acme({ repositoryName: "later", installationId: null }));
	expect((await row("integration", "n2")).updated_at).toStartWith("2026-01-01");
}, 30_000);

test("G4 the repositories of the connected accounts, newest first", async () => {
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m5', 'o2', 'owner', 'member', now())`;
	remote["GET /app/installations"] = () => [
		installation(7, 700, "acme"),
		installation(8, 800, "globex"),
	];
	const got = await call("owner", "GET", "/repositories");
	expect(got.body.repositories.map((r: Json) => r.full_name)).toEqual([
		"acme/two",
		"acme/app",
		"globex/site",
	]);
	expect(got.body.repositories[1]).toEqual({
		id: 1,
		name: "app",
		full_name: "acme/app",
		private: true,
		owner: {
			login: "acme",
			avatar_url: "https://a.test/acme",
			type: "User",
		},
		description: null,
		html_url: "https://github.com/acme/app",
		permissions: { admin: false, push: true, pull: true },
		updated_at: "2026-01-01T00:00:00Z",
		installation_id: 7,
	});
	expect(got.body.installations).toEqual([
		{
			id: 7,
			account: { login: "acme", type: "Organization" },
			repositories: ["acme/app", "acme/two"],
		},
		{
			id: 8,
			account: { login: "globex", type: "Organization" },
			repositories: ["globex/site", "acme/app"],
		},
	]);
	expect(got.body.total).toBe(3);
	// The instance's administrator sees each, one that fails without its list.
	remote = github();
	await pg`INSERT INTO organization_github_installation
			(id, organization_id, installation_id, account_id, account_login, account_type)
		VALUES ('in3', 'o2', 9, 900, 'mallory', 'User')`;
	const all = await call("root", "GET", "/repositories");
	expect(all.body.installations.map((i: Json) => i.id)).toEqual([7, 8, 9]);
	expect(all.body.installations[2].repositories).toEqual([]);
	remote["GET /app/installations"] = () =>
		Response.json({ message: "no" }, { status: 401 });
	const failed = await call("owner", "GET", "/repositories");
	expect([failed.status, failed.text]).toEqual([
		500,
		"Failed to fetch repositories from GitHub",
	]);
}, 30_000);

test("G5 whether the App reaches a repository", async () => {
	const page = "https://github.com/apps/kaneo-app/installations/new";
	const good = await call("owner", "POST", "/verify", APP);
	expect(good.body).toEqual({
		isInstalled: true,
		installationId: 7,
		repositoryExists: true,
		repositoryPrivate: true,
		permissions: { issues: "write", metadata: "read" },
		hasRequiredPermissions: true,
		missingPermissions: [],
		installationUrl: `${page}/permissions?target_id=1`,
		message:
			"GitHub App is properly installed and has all required permissions",
		settingsUrl: "https://github.com/settings/installations/7",
	});
	remote["GET /repos/acme/app/installation"] = () => ({
		...installation(7, 700, "acme"),
		permissions: { issues: "read" },
	});
	expect((await call("viewer", "POST", "/verify", APP)).body).toMatchObject({
		isInstalled: true,
		hasRequiredPermissions: false,
		missingPermissions: ["issues"],
	});
	expect((await call("root", "POST", "/verify", APP)).status).toBe(200);
	expect((await call("viewer", "GET", "/app-info")).text).toBe(
		'{"appName":"kaneo-app"}',
	);
}, 30_000);

test("G6 issues are imported: new ones, known ones, labels, comments, pull requests", async () => {
	await pg`INSERT INTO label (id, name, color, organization_id) VALUES ('lo', 'bug', 'red', 'o1'), ('lx', 'ui', 'blue', 'o2')`;
	await pg`INSERT INTO label (id, name, color, task_id, organization_id) VALUES ('lt', 'kept', 'red', 't1', 'o1')`;
	await pg`INSERT INTO activity (id, task_id, type, content, external_source, external_url)
		VALUES ('a1', 't1', 'comment', 'old', 'github', 'https://c.test/1')`;
	await link("e9", "t2", "n1", "pull_request", "31", null);
	const first = Array.from({ length: 100 }, (_, i) =>
		issue(1000 + i, { pull_request: {} }),
	);
	const user = { login: "ann", avatar_url: "https://a.test/ann" };
	remote["GET /repos/acme/app/issues"] = ({ url }) =>
		url.includes("&page=1")
			? [
					...first.slice(0, 98),
					issue(5, {
						title: "Five",
						body: null,
						labels: [
							{ name: "priority:urgent" },
							{ name: "status:in-review" },
							{ name: "bug", color: "00ff00" },
							{ name: "ui", color: "0000ff" },
							{ name: "kept", color: "00ff00" },
							"text",
							{ color: "123456" },
						],
					}),
					issue(6, { labels: [{ name: "priority:odd" }], user: null }),
				]
			: [issue(7, { title: "x\u0000y" })];
	const comment = (n: number, more: Json = {}) => ({
		id: n,
		body: `c${n}`,
		html_url: `https://c.test/${n}`,
		user,
		created_at: "2026-01-01T00:00:00Z",
		...more,
	});
	remote["GET /repos/acme/app/issues/5/comments"] = () => [
		comment(1),
		comment(2),
		comment(2),
		comment(3, { user: { login: "ci[bot]" } }),
		comment(4, { user: null }),
	];
	remote["GET /repos/acme/app/issues/6/comments"] = () => [];
	remote["GET /repos/acme/app/pulls"] = () => [
		pull(30, "one-2-topic"),
		pull(31, "one-2"),
		pull(32, "topic", { title: "nothing" }),
		pull(33, "one-77"),
		pull(34, "x", { title: "[3] it" }),
	];
	const got = await call("editor", "POST", "/import-issues", { boardId: "b1" });
	expect(got.status).toBe(200);
	expect(got.body).toMatchObject({ imported: 1, updated: 1, skipped: 0 });
	// PostgreSQL has no text with a zero byte: that issue alone is missing.
	expect(got.body.errors).toHaveLength(1);
	expect(got.body.errors[0]).toStartWith("Issue #7: ");

	expect(await row("task", "t1")).toMatchObject({
		title: "Five",
		description: "",
		priority: "urgent",
		status: "in-review",
		column_id: "c1",
		number: 1,
		assignee_id: "editor",
	});
	expect(await age("task", "t1")).toBeLessThan(60);
	const labels = await pg`SELECT name, color, source, organization_id FROM label
		WHERE task_id = 't1' ORDER BY name`;
	expect(labels.map((l) => Object.values(l))).toEqual([
		["bug", "red", "repo", "o1"],
		["kept", "red", "kaneo", "o1"],
		["text", "#6B7280", "repo", "o1"],
		["ui", "#0000ff", "repo", "o1"],
	]);
	expect(
		(await rowsOf("activity", "task_id = 't1'"))
			.map((a) => [a.content, a.external_user_name, a.external_user_avatar])
			.sort(),
	).toEqual([
		["c2", "ann", "https://a.test/ann"],
		["c4", "Unknown", null],
		["old", null, null],
	]);

	const [made] = await rowsOf("task", "title = 'Issue 6'");
	expect(plain(made)).toEqual({
		board_id: "b1",
		position: 0,
		number: 5,
		assignee_id: null,
		team_assignee_id: null,
		title: "Issue 6",
		description: "Body 6",
		description_history: [],
		status: "to-do",
		column_id: null,
		priority: null,
		milestone_id: null,
		archived_at: null,
		archived_by: null,
		deleted_at: null,
		deleted_by: null,
		start_date: null,
		due_date: null,
	});
	await isNew("task", made.id as string);
	const [its] = await rowsOf("external_link", `task_id = '${made.id}'`);
	const metadata = JSON.parse(its.metadata as string);
	expect({ ...plain(its), metadata } as Json).toEqual({
		task_id: made.id,
		integration_id: "n1",
		resource_type: "issue",
		external_id: "6",
		url: "https://github.com/acme/app/issues/6",
		title: "Issue 6",
		metadata: { state: "open", createdFrom: "github-import" },
	});
	const pulls = await rowsOf(
		"external_link",
		"resource_type = 'pull_request' AND id <> 'e9'",
	);
	expect(pulls.map((p) => [p.task_id, p.external_id, p.metadata])).toEqual([
		["t2", "30", '{"state":"open","branch":"one-2-topic","author":"octo"}'],
		["t3", "34", '{"state":"open","branch":"x","author":"octo"}'],
	]);

	// A second time nothing is doubled.
	const counts = () => pg`SELECT (SELECT count(*)::int FROM task) AS tasks,
		(SELECT count(*)::int FROM external_link) AS links,
		(SELECT count(*)::int FROM label) AS labels,
		(SELECT count(*)::int FROM activity) AS comments`;
	const before = await counts();
	const twice = await call("owner", "POST", "/import-issues", {
		boardId: "b1",
	});
	expect(twice.body).toMatchObject({ imported: 0, updated: 2 });
	expect(await counts()).toEqual(before);

	const refused = async (change: () => Promise<unknown>, board = "b1") => {
		await change();
		const got = await call("owner", "POST", "/import-issues", {
			boardId: board,
		});
		return [got.status, got.text];
	};
	expect(await refused(async () => {}, "free")).toEqual([
		404,
		"GitHub integration not found",
	]);
	// Connected before the App reached it: GitHub says by now that it does.
	await pg`UPDATE integration SET config = ${JSON.stringify(acme({ installationId: null }))} WHERE id = 'n1'`;
	const later = await call("owner", "POST", "/import-issues", {
		boardId: "b1",
	});
	expect(later.body).toMatchObject({ imported: 0, updated: 2 });
	expect(
		await refused(
			() => pg`UPDATE integration SET is_active = false WHERE id = 'n1'`,
		),
	).toEqual([400, "GitHub integration is not active"]);
}, 60_000);

// ---- Webhooks ----

test("G7 a webhook that nobody signed, or that names nothing, changes nothing", async () => {
	const before = await stored();
	const closed = { action: "closed", issue: issue(5) };
	expect(await hook("issues", closed, { secret: "wrong" })).toBe(400);
	expect(
		await hook("issues", closed, { headers: { "x-hub-signature-256": "" } }),
	).toBe(400);
	expect(
		await hook("issues", closed, { headers: { "x-github-event": "" } }),
	).toBe(400);
	expect(await stored()).toEqual(before);
	expect(await hook("star", { action: "created" })).toBe(200);
	expect(
		await hook("issues", {
			action: "opened",
			issue: issue(50, { user: { login: "kaneo-app[bot]" } }),
		}),
	).toBe(200);
	for (const elsewhere of [
		{ ...REPOSITORY, name: "other" },
		{ ...REPOSITORY, owner: { login: "acme-2", id: 700 } },
	])
		for (const [event, payload] of everyEvent())
			expect(await hook(event, { ...payload, repository: elsewhere })).toBe(
				200,
			);
	await pg`UPDATE integration SET is_active = false WHERE id = 'n1'`;
	const off = await stored();
	for (const [event, payload] of everyEvent())
		expect(await hook(event, payload)).toBe(200);
	expect(await stored()).toEqual(off);
	expect(told).toEqual([]);
	expect(asks()).toEqual([]);
}, 60_000);

/** One webhook of every kind that is handled, about what `b1` has. */
const everyEvent = (): Array<[string, Json]> => [
	["issues", { action: "opened", issue: issue(60) }],
	["issues", { action: "closed", issue: issue(5) }],
	["issues", { action: "reopened", issue: issue(5) }],
	[
		"issues",
		{
			action: "edited",
			issue: issue(5, { title: "Edited" }),
			changes: { title: { from: "x" }, body: { from: "y" } },
		},
	],
	[
		"issues",
		{
			action: "labeled",
			issue: issue(5, {
				labels: [
					{ name: "priority:high" },
					{ name: "status:in-review" },
					{ name: "bug" },
				],
			}),
			label: { name: "bug", color: "ff0000" },
		},
	],
	[
		"issues",
		{
			action: "unlabeled",
			issue: issue(5),
			label: { name: "bug", color: "ff0000" },
		},
	],
	["issues", { action: "deleted", issue: issue(5) }],
	[
		"issues",
		{
			action: "transferred",
			issue: issue(5),
			changes: {
				new_issue: { number: 1 },
				new_repository: { name: "two", owner: { login: "acme" } },
			},
		},
	],
	[
		"issue_comment",
		{
			action: "created",
			issue: issue(5),
			comment: {
				id: 1,
				body: "hello",
				html_url: "https://c.test/9",
				user: { login: "ann", avatar_url: "https://a.test/ann" },
			},
		},
	],
	["label", { action: "created", label: { name: "fresh", color: "00ff00" } }],
	["pull_request", { action: "opened", pull_request: pull(40, "one-2") }],
	[
		"pull_request",
		{ action: "closed", pull_request: pull(41, "one-2", { merged: true }) },
	],
	["push", { ref: "refs/heads/one-2" }],
];

test("G8 an issue that is opened becomes a task", async () => {
	remote["POST /repos/acme/app/issues/60/comments"] = () => ({});
	const opened = (number: number, more: Json = {}) =>
		hook("issues", { action: "opened", issue: issue(number, more) });
	expect(
		await opened(60, {
			labels: [{ name: "priority:high" }, "status:in-review"],
			body: null,
		}),
	).toBe(200);
	const [made] = await rowsOf("task", "title = 'Issue 60'");
	expect(plain(made)).toMatchObject({
		board_id: "b1",
		number: 5,
		position: 0,
		assignee_id: null,
		description: "",
		status: "in-review",
		column_id: "c3",
		priority: "high",
	});
	await isNew("task", made.id as string);
	const [its] = await rowsOf("external_link", `task_id = '${made.id}'`);
	expect(plain(its)).toEqual({
		task_id: made.id,
		integration_id: "n1",
		resource_type: "issue",
		external_id: "60",
		url: "https://github.com/acme/app/issues/60",
		title: "Issue 60",
		metadata: '{"state":"open","createdFrom":"github","author":"octo"}',
	});
	expect(asks()).toEqual(["POST /repos/acme/app/issues/60/comments"]);
	expect(sent("POST", "/repos/acme/app/issues/60/comments")).toEqual([
		{
			body: `[ONE-5](${ORIGIN}/dashboard/organization/o1/board/b1/task/${made.id})`,
		},
	]);
	expect(asked.at(-1)?.auth).toEndWith("-7");
	// Known already.
	await opened(60);
	expect(await rowsOf("task", "title = 'Issue 60'")).toHaveLength(1);

	// A status the board does not have, a rule of the board, and no comment.
	await pg`UPDATE integration SET config = ${JSON.stringify(acme({ commentTaskLinkOnGitHubIssue: false }))} WHERE id = 'n1'`;
	await opened(61, { labels: ["status:nowhere"] });
	expect((await rowsOf("task", "title = 'Issue 61'"))[0]).toMatchObject({
		status: "to-do",
		column_id: "c1",
		priority: null,
		number: 6,
	});
	await pg`INSERT INTO workflow_rule (id, board_id, integration_type, event_type, column_id)
		VALUES ('w0', 'b1', 'gitea', 'issue_opened', 'c4'), ('w1', 'b1', 'github', 'issue_closed', 'c2'),
			('w2', 'b1', 'github', 'issue_opened', 'c5'), ('w3', 'b2', 'github', 'issue_opened', 'cy')`;
	await opened(62, { labels: ["status:done"] });
	expect((await rowsOf("task", "title = 'Issue 62'"))[0]).toMatchObject({
		status: "later",
		column_id: "c5",
	});
	// A board without columns takes what the label says.
	await pg`DELETE FROM "column" WHERE board_id = 'b1'`;
	await opened(63, { labels: ["status:odd"] });
	expect((await rowsOf("task", "title = 'Issue 63'"))[0]).toMatchObject({
		status: "odd",
		column_id: null,
	});
	expect(asks()).toHaveLength(1);
}, 60_000);

const changed = (task: string, from: string, to: string, more: Json = {}) => ({
	event: "task.status_changed",
	data: {
		taskId: task,
		boardId: "b1",
		userId: null,
		oldStatus: from,
		newStatus: to,
		title: "first",
		assigneeId: "editor",
		type: "status_changed",
		initiatorId: undefined,
		...more,
	},
});

test("G9 closing and opening an issue moves its task, and those that follow", async () => {
	await repo("r1", "o1", "github", "acme", "app", [5, 6]);
	await follow("l1", "tf", "r1-5");
	await follow("l2", "t2", "r1-5", false);
	const closed = { action: "closed", issue: issue(5) };
	expect(await hook("issues", closed)).toBe(200);
	expect(await row("task", "t1")).toMatchObject({
		status: "done",
		column_id: "c4",
		title: "first",
	});
	expect(await age("task", "t1")).toBeLessThan(60);
	expect((await linkOf("e1")).metadata).toEqual({
		state: "closed",
		createdFrom: "github",
	});
	expect(await age("external_link", "e1")).toBeLessThan(60);
	expect((await row("task", "tf")).status).toBe("done");
	expect((await row("task", "t2")).status).toBe("to-do");
	expect(told).toEqual([
		changed("t1", "to-do", "done"),
		changed("tf", "to-do", "done", {
			boardId: "free",
			title: "free",
			assigneeId: null,
		}),
	]);
	// Once more: nothing new to tell.
	await hook("issues", closed);
	expect(told).toHaveLength(2);

	expect(await hook("issues", { action: "reopened", issue: issue(5) })).toBe(
		200,
	);
	expect(await row("task", "t1")).toMatchObject({
		status: "to-do",
		column_id: "c1",
	});
	expect((await linkOf("e1")).metadata.state).toBe("open");
	expect(told.slice(2)).toEqual([
		changed("t1", "done", "to-do"),
		changed("tf", "done", "to-do", {
			boardId: "free",
			title: "free",
			assigneeId: null,
		}),
	]);

	// A task that made the issue is not closed by it, but opened again.
	await pg`UPDATE external_link SET metadata = '{"createdFrom":"kaneo"}' WHERE id = 'e1'`;
	await hook("issues", closed);
	expect((await row("task", "t1")).status).toBe("to-do");
	await pg`UPDATE task SET status = 'done' WHERE id = 't1'`;
	await pg`UPDATE external_link SET metadata = NULL WHERE id = 'e1'`;
	await hook("issues", { action: "reopened", issue: issue(5) });
	expect((await row("task", "t1")).status).toBe("to-do");
	expect((await linkOf("e1")).metadata).toEqual({ state: "open" });
}, 60_000);

test("G10 a new title or text reaches the task, but not its own echo", async () => {
	const edited = (more: Json, changes: Json = { title: { from: "x" } }) =>
		hook("issues", { action: "edited", issue: issue(5, more), changes });
	await edited({ title: "One" }, {});
	expect((await row("task", "t1")).title).toBe("first");
	await edited({ title: "One", body: "not said" });
	expect(await row("task", "t1")).toMatchObject({
		title: "One",
		description: "text",
	});
	expect(await age("task", "t1")).toBeLessThan(60);
	const one = await linkOf("e1");
	expect(one).toMatchObject({
		title: "One",
		metadata: {
			state: "open",
			createdFrom: "github",
			lastSync: { title: { source: "github", value: "One" } },
		},
	});
	// Within two seconds of the last one.
	await edited({ title: "Two" });
	expect((await row("task", "t1")).title).toBe("One");
	const synced = (what: string, value: string, source: string) =>
		pg`UPDATE external_link SET metadata = ${JSON.stringify({
			lastSync: {
				[what]: { value, source, timestamp: "2026-01-01T00:00:00Z" },
			},
		})} WHERE id = 'e1'`;
	await synced("title", "Three", "kaneo");
	await edited({ title: "Three" });
	expect((await row("task", "t1")).title).toBe("One");
	await synced("description", "echo", "kaneo");
	await edited({ body: "echo" }, { body: { from: "x" } });
	expect((await row("task", "t1")).description).toBe("text");
	await edited({ body: null, title: "of the issue" }, { body: { from: "x" } });
	expect(await row("task", "t1")).toMatchObject({
		title: "One",
		description: "",
	});
	expect(await linkOf("e1")).toMatchObject({
		title: "of the issue",
		metadata: {
			lastSync: { description: { source: "github", value: "" } },
		},
	});
	// Those that follow the issue elsewhere.
	await repo("r1", "o1", "github", "acme", "app", [5]);
	await follow("l1", "tf", "r1-5");
	await follow("l2", "t2", "r1-5", false);
	await edited({ title: "All", body: "of it" });
	expect(await row("task", "tf")).toMatchObject({
		title: "All",
		description: "of it",
	});
	expect((await row("task", "t2")).title).toBe("second");
	expect(told).toEqual([]);
}, 60_000);

test("G11 labels of an issue set priority, status and labels of its task", async () => {
	const labeled = (names: string[], added?: Json, action = "labeled") =>
		hook("issues", {
			action,
			issue: issue(5, { labels: names.map((name) => ({ name })) }),
			...(added ? { label: added } : {}),
		});
	await labeled(["priority:high", "status:in-review"], {
		name: "priority:high",
		color: "x",
	});
	expect(await row("task", "t1")).toMatchObject({
		priority: "high",
		status: "in-review",
		column_id: "c3",
	});
	expect(await age("task", "t1")).toBeLessThan(60);
	expect(told).toEqual([changed("t1", "to-do", "in-review")]);
	// A status that the board does not have, and one that needs no column.
	await labeled(["status:nowhere", "priority:odd"]);
	expect(await row("task", "t1")).toMatchObject({
		priority: "high",
		status: "in-review",
	});
	await labeled(["status:canceled"]);
	expect(await row("task", "t1")).toMatchObject({
		status: "canceled",
		column_id: null,
	});
	expect(await rowsOf("label", "true")).toEqual([]);

	await labeled([], { name: "bug", color: "ff0000" });
	await labeled([], { name: "plain" });
	await pg`INSERT INTO label (id, name, color, task_id, organization_id, updated_at)
		VALUES ('mine', 'own', 'red', 't1', 'o1', '2026-01-01'), ('other', 'bug', 'red', 't2', 'o1', '2026-01-01')`;
	await labeled([], { name: "own", color: "ff0000" });
	await labeled([], { name: "own", color: "ff0000" });
	const labels = await pg`SELECT name, color, source, organization_id FROM label
		WHERE task_id = 't1' ORDER BY name`;
	expect(labels.map((l) => Object.values(l))).toEqual([
		["bug", "#ff0000", "repo", "o1"],
		["own", "red", "repo", "o1"],
		["plain", "#6B7280", "repo", "o1"],
	]);
	expect(await age("label", "mine")).toBeLessThan(60);
	await labeled([], { name: "bug", color: "ff0000" }, "unlabeled");
	expect(
		(await pg`SELECT task_id, name FROM label ORDER BY task_id, name`).map(
			(l) => Object.values(l),
		),
	).toEqual([
		["t1", "own"],
		["t1", "plain"],
		["t2", "bug"],
	]);

	// A label of the repository becomes one of the organization, once.
	const made = (name: string, color?: string) =>
		hook("label", { action: "created", label: { name, color } });
	await made("fresh", "00ff00");
	await made("fresh", "0000ff");
	await made("bug", "0000ff");
	await made("bare");
	expect(
		(await rowsOf("label", "task_id IS NULL")).map((l) => plain(l)),
	).toEqual([
		{
			name: "fresh",
			color: "#00ff00",
			source: "repo",
			task_id: null,
			organization_id: "o1",
		},
		{
			name: "bare",
			color: "#6B7280",
			source: "repo",
			task_id: null,
			organization_id: "o1",
		},
	]);
}, 60_000);

const ACTIVITY_KEYS = [
	"id",
	"taskId",
	"type",
	"createdAt",
	"updatedAt",
	"userId",
	"content",
	"editHistory",
	"eventData",
	"externalUserName",
	"externalUserAvatar",
	"externalSource",
	"externalUrl",
];

test("G12 a comment on an issue is one of its task, and changes with it", async () => {
	await repo("r1", "o1", "github", "acme", "app", [5]);
	await follow("l1", "tf", "r1-5");
	await follow("l2", "t2", "r1-5", false);
	const comment = (action: string, more: Json = {}) =>
		hook("issue_comment", {
			action,
			issue: issue(5),
			comment: {
				id: 1,
				body: "hello",
				html_url: "https://c.test/1",
				user: { login: "ann", avatar_url: "https://a.test/ann" },
				created_at: "2026-01-01T00:00:00Z",
				...more,
			},
		});
	expect(await comment("created")).toBe(200);
	const comments = () => rowsOf("activity", "type = 'comment'");
	const [mine, theirs] = (await comments()).sort((a, b) =>
		String(a.task_id).localeCompare(String(b.task_id)),
	);
	expect(plain(mine)).toEqual({
		task_id: "t1",
		type: "comment",
		user_id: null,
		content: "hello",
		edit_history: [],
		event_data: null,
		external_user_name: "ann",
		external_user_avatar: "https://a.test/ann",
		external_source: "github",
		external_url: "https://c.test/1",
	});
	expect(theirs.task_id).toBe("tf");
	await isNew("activity", mine.id as string);
	expect(told.map((t) => t.event)).toEqual([
		"comment.created",
		"comment.created",
	]);
	const event = told.find((t) => t.data.taskId === "t1")?.data as Json;
	expect(Object.keys(event)).toEqual([
		...ACTIVITY_KEYS,
		"boardId",
		"comment",
		"authorName",
		"initiatorId",
	]);
	expect(event).toMatchObject({
		id: mine.id,
		boardId: "b1",
		userId: null,
		comment: "hello",
		authorName: "ann",
		externalSource: "github",
	});
	expect(event.createdAt).toBeInstanceOf(Date);

	await pg`UPDATE activity SET updated_at = '2026-01-01', created_at = '2026-01-01'`;
	told.length = 0;
	expect(await comment("edited", { body: "changed", user: null })).toBe(200);
	expect(await row("activity", mine.id as string)).toMatchObject({
		content: "changed",
		external_user_name: "Unknown",
		external_user_avatar: null,
		created_at: "2026-01-01T00:00:00",
	});
	expect(await age("activity", mine.id as string)).toBeLessThan(60);
	expect(told.map((t) => [t.event, t.data.userId])).toEqual([
		["comment.updated", null],
		["comment.updated", null],
	]);
	expect(await comments()).toHaveLength(2);
	await comment("created", { user: { login: "ci[bot]" }, html_url: "b" });
	await comment("deleted", { html_url: "c" });
	expect(await comments()).toHaveLength(2);
}, 60_000);

test("G13 an issue that is deleted or moved away takes its followers along", async () => {
	await repo("r1", "o1", "github", "acme", "app", [5, 6]);
	await repo("r3", "o1", "github", "acme", "two", [1]);
	await follow("l1", "t2", "r1-5");
	await follow("l2", "t3", "r1-5", false);
	await follow("l3", "tf", "r1-6");
	const moved = (
		number: number,
		changes: Json | undefined = {
			new_issue: { number: 1 },
			new_repository: { name: "two", owner: { login: "acme" } },
		},
	) => hook("issues", { action: "transferred", issue: issue(number), changes });
	const before = await stored();
	await hook("issues", { action: "deleted", issue: issue(99) });
	await moved(99);
	await moved(5, { new_issue: { number: 1 } });
	expect(await stored()).toEqual(before);

	await hook("issues", { action: "deleted", issue: issue(5) });
	expect(await row("task_repo_item_link", "l1")).toMatchObject({
		repo_issue_id: "r1-5",
		sync_enabled: true,
		sync_broken_reason: "issue deleted on GitHub",
	});
	expect(await age("task_repo_item_link", "l1", "sync_broken_at")).toBeLessThan(
		60,
	);
	expect((await row("task_repo_item_link", "l2")).sync_broken_at).toBeNull();
	await moved(5);
	expect(await row("task_repo_item_link", "l1")).toMatchObject({
		repo_issue_id: "r3-1",
		sync_broken_at: null,
		sync_broken_reason: null,
	});
	expect((await row("task_repo_item_link", "l2")).repo_issue_id).toBe("r1-5");
	for (const [name, number] of [
		["nowhere", 1],
		["two", 2],
	]) {
		await pg`UPDATE task_repo_item_link SET sync_broken_at = NULL, sync_broken_reason = NULL`;
		await moved(6, {
			new_issue: { number },
			new_repository: { name, owner: { login: "acme" } },
		});
		expect(await row("task_repo_item_link", "l3")).toMatchObject({
			repo_issue_id: "r1-6",
			sync_broken_reason: "issue moved to an unmirrored repository",
		});
		expect(
			await age("task_repo_item_link", "l3", "sync_broken_at"),
		).toBeLessThan(60);
	}
}, 60_000);

test("G14 a pull request moves the task that it names", async () => {
	const pr = (action: string, pull_request: Json) =>
		hook("pull_request", { action, pull_request });
	// Another board has the number that this one has not.
	await pg`INSERT INTO task (id, board_id, title, number, status) VALUES ('t99', 'free', 'other', 99, 'to-do')`;
	expect(await pr("opened", pull(40, "one-2-topic"))).toBe(200);
	const [its] = await rowsOf("external_link", "task_id = 't2'");
	expect(plain(its)).toEqual({
		task_id: "t2",
		integration_id: "n1",
		resource_type: "pull_request",
		external_id: "40",
		url: "https://github.com/acme/app/pull/40",
		title: "Pull 40",
		metadata:
			'{"state":"open","draft":true,"merged":false,"branch":"one-2-topic","author":"octo"}',
	});
	expect(await row("task", "t2")).toMatchObject({
		status: "in-review",
		column_id: "c3",
	});
	expect(told).toEqual([
		changed("t2", "to-do", "in-review", { title: "second", assigneeId: null }),
	]);
	// Known, for a finished task, for no task, by title, by text.
	await pg`UPDATE task SET status = 'to-do' WHERE id = 't2'`;
	await pr("reopened", pull(40, "one-2"));
	expect((await row("task", "t2")).status).toBe("to-do");
	await pg`UPDATE task SET status = 'in-review' WHERE id = 't2'`;
	await pr("opened", pull(41, "one-3"));
	await pr("opened", pull(42, "topic", { title: "none" }));
	await pr("opened", pull(43, "one-99"));
	await pr("opened", pull(44, "topic", { title: "#1 it" }));
	await pr("opened", pull(45, "topic", { title: "none", body: "fixes #2" }));
	const links = await rowsOf("external_link", "resource_type = 'pull_request'");
	expect(links.map((l) => [l.external_id, l.task_id])).toEqual([
		["40", "t2"],
		["41", "t3"],
		["44", "t1"],
		["45", "t2"],
	]);
	expect((await row("task", "t3")).status).toBe("done");
	expect((await row("task", "t1")).status).toBe("in-review");

	// Not merged; merged with another one open; the last one.
	const merged = { state: "closed", merged: true, merged_at: "2026-03-01" };
	await pr("closed", pull(44, "topic", { state: "closed" }));
	expect((await row("task", "t1")).status).toBe("in-review");
	await pr("closed", pull(40, "one-2", merged));
	expect((await row("task", "t2")).status).toBe("in-review");
	expect((await linkOf(its.id as string)).metadata).toEqual({
		state: "closed",
		draft: true,
		merged: true,
		branch: "one-2-topic",
		author: "octo",
		mergedAt: "2026-03-01",
	});
	told.length = 0;
	await pr("closed", pull(45, "topic", merged));
	expect(await row("task", "t2")).toMatchObject({
		status: "done",
		column_id: "c4",
	});
	expect(told).toEqual([
		changed("t2", "in-review", "done", { title: "second", assigneeId: null }),
	]);
	await pr("closed", pull(99, "one-2", merged));
	expect(told).toHaveLength(1);
	// The issue 5 is linked, the pull request 5 was not.
	await pr("opened", pull(5, "one-2"));
	expect(
		await rowsOf(
			"external_link",
			"external_id = '5' AND resource_type = 'pull_request'",
		),
	).toHaveLength(1);
}, 60_000);

test("G15 a push moves the task that its branch names", async () => {
	const push = (branch: string, more: Json = {}) =>
		hook("push", { ref: `refs/heads/${branch}`, ...more });
	const commit = {
		id: "abc",
		message: "m",
		author: { name: "Ann" },
		timestamp: "2026-01-01",
	};
	for (const branch of ["main", "develop", "topic", "one-99"])
		expect(await push(branch)).toBe(200);
	expect(await rowsOf("external_link", "id <> 'e1'")).toEqual([]);
	await push("one-2-topic", { head_commit: commit });
	const [its] = await rowsOf("external_link", "id <> 'e1'");
	expect(plain(its)).toEqual({
		task_id: "t2",
		integration_id: "n1",
		resource_type: "branch",
		external_id: "one-2-topic",
		url: "https://github.com/acme/app/tree/one-2-topic",
		title: "one-2-topic",
		metadata:
			'{"lastCommit":{"sha":"abc","message":"m","author":"Ann","timestamp":"2026-01-01"}}',
	});
	expect(await row("task", "t2")).toMatchObject({
		status: "in-progress",
		column_id: "c2",
	});
	expect(told).toEqual([
		changed("t2", "to-do", "in-progress", {
			title: "second",
			assigneeId: null,
		}),
	]);
	await push("one-2-topic");
	expect((await linkOf(its.id as string)).metadata).toEqual({
		lastCommit: null,
	});
	expect(told).toHaveLength(1);
	// Finished and archived tasks stay where they are. The column decides, not
	// the status, unless the column is another board's.
	await push("one-3");
	await pg`UPDATE task SET archived_at = now() WHERE id = 't1'`;
	await push("one-1");
	expect((await row("task", "t3")).status).toBe("done");
	expect((await row("task", "t1")).status).toBe("to-do");
	await pg`UPDATE task SET column_id = 'c1' WHERE id = 't3'`;
	await push("one-3");
	expect((await row("task", "t3")).status).toBe("in-progress");
	await pg`UPDATE task SET column_id = 'cx', status = 'done' WHERE id = 't3'`;
	await push("one-3");
	expect((await row("task", "t3")).status).toBe("done");
	await pg`UPDATE task SET column_id = NULL, status = 'canceled' WHERE id = 't3'`;
	await push("one-3");
	expect((await row("task", "t3")).status).toBe("canceled");
	await pg`UPDATE task SET column_id = 'c4', status = 'to-do' WHERE id = 't3'`;
	await push("one-3");
	expect((await row("task", "t3")).status).toBe("to-do");
	// PostgreSQL has no such number, and says so.
	expect(await push("one-99999999999")).toBe(400);
}, 60_000);

// ---- What is sent to GitHub ----

/** The plugin, as the registry calls it for one integration. */
const send = async (name: string, event: Json, on = "n1") => {
	const { githubPlugin } = await import(`${L}/plugins/github/index.ts`);
	const integration = await row("integration", on);
	await githubPlugin[name](event, {
		integrationId: on,
		boardId: integration.board_id,
		config: JSON.parse(integration.config),
	});
};
const created = (task: string, more: Json = {}) => ({
	taskId: task,
	boardId: "b1",
	userId: "editor",
	title: "New one",
	description: "with text",
	priority: "high",
	status: "to-do",
	number: 2,
	...more,
});

test("G16 a new task becomes an issue", async () => {
	remote["POST /repos/acme/app/issues"] = () => issue(80, { title: "New one" });
	remote["POST /repos/acme/app/issues/80/labels"] = () => [];
	await repo("r1", "o1", "github", "acme", "app", [79, 80]);
	await send("onTaskCreated", created("t2"));
	expect(sent("POST", "/repos/acme/app/issues")).toEqual([
		{
			title: "New one",
			body: "with text\n\n---\n<sub>Task: t2</sub>",
		},
	]);
	expect(sent("POST", "/repos/acme/app/issues/80/labels")).toEqual([
		{ labels: ["priority:high", "status:to-do"] },
	]);
	const [its] = await rowsOf("external_link", "task_id = 't2'");
	expect(plain(its)).toEqual({
		task_id: "t2",
		integration_id: "n1",
		resource_type: "issue",
		external_id: "80",
		url: "https://github.com/acme/app/issues/80",
		title: "New one",
		metadata: '{"state":"open","createdFrom":"kaneo"}',
	});
	const [item] = await rowsOf("task_repo_item_link", "true");
	const { id: _, created_at: __, ...rest } = item;
	expect(rest).toEqual({
		task_id: "t2",
		repo_issue_id: "r1-80",
		repo_pull_request_id: null,
		sync_enabled: false,
		sync_broken_at: null,
		sync_broken_reason: null,
	});
	const count = asked.length;
	await send("onTaskCreated", created("t2"));
	expect(asked).toHaveLength(count);
	// Without an installation of its own, the repository is asked for one.
	await pg`UPDATE integration SET config = ${JSON.stringify(acme({ installationId: null }))} WHERE id = 'n1'`;
	await send("onTaskCreated", created("t3", { priority: null }));
	expect(asks()).toContain("GET /repos/acme/app/installation");
	expect(await rowsOf("external_link", "task_id = 't3'")).toHaveLength(1);
	// The same issue again is linked once, an unknown one not at all.
	const linkIssue = await use(
		"plugins/github/services/link-manager",
		"linkTaskToRepoIssue",
	);
	const to = { taskId: "t2", owner: "acme", repo: "app", issueNumber: 80 };
	expect(await linkIssue(to)).toBeNull();
	expect(await linkIssue({ ...to, issueNumber: 81 })).toBeNull();
	expect(
		Object.keys((await linkIssue({ ...to, taskId: "tf" })) as Json),
	).toEqual([
		"id",
		"taskId",
		"repoIssueId",
		"repoPullRequestId",
		"syncEnabled",
		"syncBrokenAt",
		"syncBrokenReason",
		"createdAt",
	]);
}, 60_000);

const ISSUE = "/repos/acme/app/issues/5";
const title = (value: string, task = "t1") => ({
	taskId: task,
	boardId: "b1",
	userId: "editor",
	oldTitle: "x",
	newTitle: value,
});
const text = (value: string | null, task = "t1") => ({
	taskId: task,
	boardId: "b1",
	userId: "editor",
	oldDescription: "x",
	newDescription: value,
});

test("G17 a new title or text goes to the issue, but not back", async () => {
	await send("onTaskTitleChanged", title("No issue", "t2"));
	expect(asks()).toEqual([]);
	await send("onTaskTitleChanged", title("Sent"));
	await send("onTaskDescriptionChanged", text("body"));
	expect(sent("PATCH", ISSUE)).toEqual([
		{ title: "Sent" },
		{ body: "body\n\n---\n<sub>Task: t1</sub>" },
	]);
	expect(await linkOf("e1")).toMatchObject({
		title: "Sent",
		metadata: {
			state: "open",
			createdFrom: "github",
			lastSync: {
				title: { source: "kaneo", value: "Sent" },
				description: { source: "kaneo", value: "body" },
			},
		},
	});
	expect(await age("external_link", "e1")).toBeLessThan(60);
	const echo = { source: "github", timestamp: "2026-01-01T00:00:00Z" };
	await pg`UPDATE external_link SET metadata = ${JSON.stringify({
		lastSync: {
			title: { ...echo, value: "Echo" },
			description: { ...echo, value: "" },
		},
	})}`;
	await send("onTaskTitleChanged", title("Echo"));
	await send("onTaskDescriptionChanged", text(null));
	expect(sent("PATCH", ISSUE)).toHaveLength(2);
}, 60_000);

test("G18 status, priority and comments of a task go to its issue", async () => {
	const status = (from: string, to: string) => ({
		taskId: "t1",
		boardId: "b1",
		userId: null,
		oldStatus: from,
		newStatus: to,
		title: "first",
	});
	await send("onTaskStatusChanged", status("to-do", "done"));
	expect(sent("POST", `${ISSUE}/labels`)).toEqual([
		{ labels: ["status:done"] },
	]);
	expect(sent("PATCH", ISSUE)).toEqual([{ state: "closed" }]);
	expect((await linkOf("e1")).metadata).toEqual({
		state: "closed",
		createdFrom: "github",
	});
	await send("onTaskStatusChanged", status("done", "canceled"));
	expect(sent("PATCH", ISSUE)).toHaveLength(1);
	await send("onTaskStatusChanged", status("done", "to-do"));
	expect(sent("PATCH", ISSUE)[1]).toEqual({ state: "open" });
	expect((await linkOf("e1")).metadata.state).toBe("open");

	asked.length = 0;
	const change = { ...title("x"), oldPriority: "low", newPriority: "high" };
	await send("onTaskPriorityChanged", change);
	expect(asks()).toEqual([
		"GET /repos/acme/app/installation",
		`DELETE ${ISSUE}/labels/priority%3Alow`,
		"GET /repos/acme/app/labels/priority%3Ahigh",
		"POST /repos/acme/app/labels",
		`POST ${ISSUE}/labels`,
	]);
	await send("onTaskCommentCreated", {
		taskId: "t1",
		boardId: "b1",
		userId: "editor",
		comment: "said",
		authorName: "The editor",
	});
	expect(sent("POST", `${ISSUE}/comments`)).toHaveLength(1);
	expect(sent("POST", `${ISSUE}/comments`)[0].body).toStartWith("said");
	// Whose the repository is, the App asks for itself.
	const others = asked.filter((a) => !a.url.endsWith("/installation"));
	expect(new Set(others.map((a) => a.auth.slice(-2)))).toEqual(new Set(["-7"]));
}, 60_000);

const labels = () =>
	Promise.all([
		use("plugins/github/utils/sync-label-to-github", "syncLabelToGitHub"),
		use("plugins/github/utils/sync-label-to-github", "removeLabelFromGitHub"),
	]);

test("G19 a label of a task goes to its issue", async () => {
	const [add, remove] = await labels();
	remote["DELETE /repos/acme/app/issues/5/labels/bug"] = () => [];
	await add("t1", "bug", "red");
	await add("t1", "odd", "#abc");
	await remove("t1", "bug");
	expect(sent("POST", "/repos/acme/app/labels")).toEqual([
		{ name: "bug", color: "EF4444" },
		{ name: "odd", color: "aabbcc" },
	]);
	expect(sent("POST", `${ISSUE}/labels`)).toEqual([
		{ labels: ["bug"] },
		{ labels: ["odd"] },
	]);
	expect(asks().at(-1)).toBe(`DELETE ${ISSUE}/labels/bug`);
	await pg`UPDATE integration SET config = ${JSON.stringify(acme({ installationId: null }))} WHERE id = 'n1'`;
	await add("t1", "later", "red");
	expect(sent("POST", `${ISSUE}/labels`).at(-1)).toEqual({
		labels: ["later"],
	});
	const count = asked.length;
	await add("t2", "bug", "red");
	await pg`UPDATE integration SET config = 'no json' WHERE id = 'n1'`;
	await add("t1", "bug", "red");
	expect(asked).toHaveLength(count);
}, 60_000);

// ---- What a request or a webhook got and may not (these fail on the old code) ----

/** What a webhook would change if it reached `b1`: a mirror with a follower,
 * a pull request that is linked, a label. */
const targets = async () => {
	await repo("r1", "o1", "github", "acme", "app", [5]);
	await repo("r3", "o1", "github", "acme", "two", [1]);
	await follow("l1", "tf", "r1-5");
	await follow("l2", "t1", "r1-5");
	await link("e41", "t2", "n1", "pull_request", "41", { state: "open" });
	await pg`INSERT INTO label (id, name, color, task_id, organization_id) VALUES ('l9', 'bug', 'red', 't1', 'o1')`;
};

test("G20 a webhook counts for the organizations connected to its installation only", async () => {
	await targets();
	const before = await stored();
	const each = async (more: Json) => {
		for (const [event, payload] of everyEvent()) {
			expect(await hook(event, { ...payload, ...more })).toBe(200);
			expect([payload.action ?? event, await stored()]).toEqual([
				payload.action ?? event,
				before,
			]);
		}
	};
	// Another account's, one that nobody is connected to, and none.
	await each({ installation: { id: 8 } });
	await each({ installation: { id: 9 } });
	await each({ installation: undefined });
	await each({ installation: { id: "7" } });
	await pg`DELETE FROM organization_github_installation WHERE id = 'in1'`;
	await each({});
	expect(told).toEqual([]);
	// GitHub is asked once whose installation the unknown one is.
	expect(asks()).toEqual(["GET /app/installations/9"]);
	// And each of them does change something for who is connected.
	await pg`INSERT INTO organization_github_installation
			(id, organization_id, installation_id, account_id, account_login, account_type)
		VALUES ('in1', 'o1', 7, 700, 'acme', 'Organization')`;
	for (const [event, payload] of everyEvent()) {
		const was = await stored();
		await hook(event, payload);
		expect([
			payload.action ?? event,
			Bun.deepEquals(await stored(), was),
		]).toEqual([payload.action ?? event, false]);
	}
}, 120_000);

test("G21 a task that went to another organization hears of no issue of the old one", async () => {
	await targets();
	await moveAway("t1", 90);
	await moveAway("t2", 91);
	await moveAway("tf", 92);
	const theirs = async () => ({
		tasks: await rowsOf("task", "board_id = 'b2'"),
		links: await rowsOf("external_link", "task_id IN ('t1', 't2', 'tf')"),
		followed: await rowsOf("task_repo_item_link", "true"),
		labels: await rowsOf("label", "task_id IS NOT NULL"),
		activity: await rowsOf("activity", "true"),
	});
	const before = await theirs();
	for (const [event, payload] of everyEvent()) {
		expect(await hook(event, payload)).toBe(200);
		expect([payload.action ?? event, await theirs()]).toEqual([
			payload.action ?? event,
			before,
		]);
	}
	expect(told).toEqual([]);

	// Nor does an import write to it, or a change of it to the old issue.
	remote["GET /repos/acme/app/issues"] = () => [
		issue(5, { labels: [{ name: "new" }] }),
	];
	remote[`GET ${ISSUE}/comments`] = () => [
		{ id: 1, body: "c", html_url: "https://c.test/1", user: null },
	];
	const got = await call("owner", "POST", "/import-issues", { boardId: "b1" });
	expect(got.body).toEqual({ imported: 0, updated: 0, skipped: 1 });
	expect(await theirs()).toEqual(before);
	asked.length = 0;
	const [add, remove] = await labels();
	await add("t1", "bug", "red");
	await remove("t1", "bug");
	await everyChange("t1");
	expect(asks()).toEqual([]);
	expect(await theirs()).toEqual(before);
}, 120_000);

/** Every change of a task that the plugin sends to its issue. */
const everyChange = async (task: string, on = "n1") => {
	const more = { ...title("Sent", task), ...text("Sent", task) };
	await send("onTaskTitleChanged", more, on);
	await send("onTaskDescriptionChanged", more, on);
	await send(
		"onTaskStatusChanged",
		{ ...more, oldStatus: "to-do", newStatus: "done", title: "x" },
		on,
	);
	await send(
		"onTaskPriorityChanged",
		{ ...more, oldPriority: "low", newPriority: "high" },
		on,
	);
	await send(
		"onTaskCommentCreated",
		{ ...more, comment: "said", authorName: "x" },
		on,
	);
};

test("G22 every organization with the repository hears of the issue, no other forge does", async () => {
	await pg`INSERT INTO organization_github_installation
			(id, organization_id, installation_id, account_id, account_login, account_type)
		VALUES ('in4', 'o2', 7, 700, 'acme', 'Organization')`;
	// First, so that they are what a search by name alone finds.
	await repo("g2", "o2", "gitea", "acme", "app", [5, 80]);
	await repo("g1", "o1", "gitea", "acme", "app", [5, 80]);
	await repo("r2", "o2", "github", "acme", "app", [5]);
	await repo("r1", "o1", "github", "acme", "app", [5, 80]);
	await repo("d2", "o2", "github", "acme", "two", [1]);
	await repo("d1", "o1", "github", "acme", "two", [1]);
	await pg`INSERT INTO task (id, board_id, title, number, status) VALUES ('g', 'free', 'gitea', 7, 'to-do')`;
	await follow("lg", "g", "g1-5");
	await follow("l1", "tf", "r1-5");
	await follow("l2", "tx", "r2-5");
	const [, closed, , edited, , , deleted, transferred, comment] = everyEvent();
	const seen = async () =>
		Object.fromEntries(
			(
				await pg`SELECT id, title, status FROM task WHERE id IN ('g', 'tf', 'tx')`
			).map((t) => [t.id, `${t.title} ${t.status}`]),
		);
	// A board that follows a repository of that name on the other forge.
	await pg`INSERT INTO integration (id, board_id, type, config, is_active)
		VALUES ('forge', 'free', 'gitea', ${JSON.stringify(APP)}, true)`;
	await hook("issues", { action: "opened", issue: issue(61) });
	expect(
		(await rowsOf("task", "title = 'Issue 61'")).map((t) => t.board_id),
	).toEqual(["b1"]);
	await hook(...edited);
	expect(await seen()).toEqual({
		g: "gitea to-do",
		tf: "Edited to-do",
		tx: "Edited to-do",
	});
	await hook(...comment);
	expect(
		(await rowsOf("activity", "true")).map((a) => a.task_id).sort(),
	).toEqual(["t1", "tf", "tx"]);
	await hook(...closed);
	expect(await seen()).toEqual({
		g: "gitea to-do",
		tf: "Edited done",
		tx: "Edited done",
	});
	const followed = async () =>
		(
			await pg`SELECT id, repo_issue_id, sync_broken_at IS NULL AS whole
				FROM task_repo_item_link ORDER BY id`
		).map((l) => Object.values(l).join(" "));
	await hook(...deleted);
	expect(await followed()).toEqual([
		"l1 r1-5 false",
		"l2 r2-5 false",
		"lg g1-5 true",
	]);
	await hook(...transferred);
	expect(await followed()).toEqual([
		"l1 d1-1 true",
		"l2 d2-1 true",
		"lg g1-5 true",
	]);
	// A task is linked to the issue as its own organization mirrors it.
	const linkIssue = await use(
		"plugins/github/services/link-manager",
		"linkTaskToRepoIssue",
	);
	const to = { owner: "acme", repo: "app" };
	expect(
		await linkIssue({ ...to, taskId: "t2", issueNumber: 80 }),
	).toMatchObject({ taskId: "t2", repoIssueId: "r1-80" });
	await pg`DELETE FROM task_repo_item_link`;
	expect(await linkIssue({ ...to, taskId: "tx", issueNumber: 80 })).toBeNull();
	expect(
		await linkIssue({ ...to, taskId: "tx", issueNumber: 5 }),
	).toMatchObject({ taskId: "tx", repoIssueId: "r2-5" });
}, 60_000);

test("G22b a webhook refreshes the mirrors of the connected organizations, no other", async () => {
	remote["GET /users/acme/installation"] = () => installation(7, 700, "acme");
	await pg`INSERT INTO organization (id, name, slug, repos_enabled, created_at)
		VALUES ('o3', 'Third', 'third', true, now())`;
	await pg`INSERT INTO organization_github_installation
			(id, organization_id, installation_id, account_id, account_login, account_type)
		VALUES ('in3', 'o3', 7, 700, 'acme', 'Organization')`;
	// `o2` has an old entry, and no connection to the account.
	await repo("r2", "o2", "github", "acme", "app", []);
	await repo("g1", "o1", "gitea", "acme", "app", []);
	await repo("r1", "o1", "github", "acme", "app", []);
	await repo("r3", "o3", "github", "acme", "app", []);
	await repo("r4", "o1", "github", "acme", "two", []);
	await pg`UPDATE repo SET is_active = true`;
	const synced = async () =>
		(
			await pg`SELECT id FROM repo WHERE last_synced_at IS NOT NULL ORDER BY id`
		).map((r) => r.id);
	await hook("star", { action: "created", installation: { id: 9 } });
	expect(await synced()).toEqual([]);
	const lines = logged.length;
	await hook("star", { action: "created" });
	expect(await synced()).toEqual(["r1", "r3"]);
	expect(
		logged.slice(lines).filter((l) => l.includes("mirror sync failed")),
	).toEqual([]);
	await pg`UPDATE repo SET last_synced_at = NULL`;
	// A mirror that fails is no failure of the webhook, nor of the next one.
	remote["GET /repos/acme/app/issues"] = (() => {
		let first = true;
		return () => {
			const answer = first
				? Response.json({ message: "no" }, { status: 403 })
				: [];
			first = false;
			return answer;
		};
	})();
	expect(await hook("star", { action: "created" })).toBe(200);
	expect(await synced()).toEqual(["r3"]);
	await pg`UPDATE repo SET last_synced_at = NULL, is_active = false`;
	await hook("star", { action: "created" });
	expect(await synced()).toEqual([]);
	expect(await hook("ping", { repository: undefined })).toBe(200);
}, 60_000);

test("G23 nothing goes to an installation that the organization is not connected to", async () => {
	const site = { repositoryOwner: "globex", repositoryName: "site" };
	remote["POST /repos/globex/site/issues"] = () => issue(80);
	const [add, remove] = await labels();
	const before = await stored(["external_link", "task", "activity", "label"]);
	const everything = async () => {
		await everyChange("t1");
		await send("onTaskCreated", created("t2"));
		await add("t1", "bug", "red");
		await remove("t1", "bug");
		expect(asks().filter((a) => !a.endsWith("/installation"))).toEqual([]);
	};
	for (const installationId of [8, null]) {
		await pg`UPDATE integration SET config = ${JSON.stringify(acme({ ...site, installationId }))} WHERE id = 'n1'`;
		await everything();
	}
	// Its own repository went to another account, or out of the App's reach: the
	// name that the board holds leads there.
	await pg`UPDATE integration SET config = ${JSON.stringify(acme())} WHERE id = 'n1'`;
	for (const now of [
		() => installation(8, 800, "globex"),
		() => Response.json({ message: "Not Found" }, { status: 404 }),
	]) {
		remote["GET /repos/acme/app/installation"] = now;
		await everything();
		const got = await call("owner", "POST", "/import-issues", {
			boardId: "b1",
		});
		expect([got.status, got.text]).toEqual([
			422,
			REFUSED.replace("globex", "acme"),
		]);
	}
	remote["GET /repos/acme/app/installation"] = () =>
		installation(7, 700, "acme");
	asked.length = 0;
	await pg`UPDATE integration SET config = ${JSON.stringify(acme({ ...site, installationId: 8 }))} WHERE id = 'n1'`;
	const got = await call("owner", "POST", "/import-issues", { boardId: "b1" });
	expect([got.status, got.text]).toEqual([422, REFUSED]);
	expect(await stored(["external_link", "task", "activity", "label"])).toEqual(
		before,
	);

	// Nor is a board connected to it, taken or not, there or not.
	const was = await stored(["integration"]);
	for (const name of ["site", "free", "unknown"]) {
		remote["GET /repos/globex/free/installation"] = () =>
			installation(8, 800, "globex");
		const refused = await call("owner", "POST", settings("free"), {
			repositoryOwner: "globex",
			repositoryName: name,
		});
		expect([name, refused.status, refused.text]).toEqual([name, 422, REFUSED]);
	}
	expect(await stored(["integration"])).toEqual(was);
	expect(asked.filter((a) => a.url.endsWith("/access_tokens"))).toEqual([]);

	// Whoever holds a name without a connection does not keep it from others.
	await pg`INSERT INTO board (id, name, slug, organization_id) VALUES ('b3', 'Three', 'THREE', 'o2')`;
	await connect("squat", "b3", acme({ repositoryName: "two" }));
	expect(
		(
			await call("owner", "POST", settings("free"), {
				...APP,
				repositoryName: "two",
			})
		).status,
	).toBe(200);
}, 60_000);

test("G24 the App's repositories are shown to the organizations connected to them", async () => {
	const seen = async (who: Caller) => {
		const got = await call(who, "GET", "/repositories");
		return [
			got.body.installations.map((i: Json) => i.id),
			got.body.repositories.map((r: Json) => r.full_name).sort(),
			got.body.total,
		];
	};
	expect(await seen("owner")).toEqual([[7], ["acme/app", "acme/two"], 2]);
	expect(await seen("viewer")).toEqual([[7], ["acme/app", "acme/two"], 2]);
	expect(await seen("key")).toEqual([[7], ["acme/app", "acme/two"], 2]);
	expect(await seen("outsider")).toEqual([[8], ["acme/app", "globex/site"], 2]);
	// The agent's key is its organization's, where its owner is no member.
	expect(await seen("agent-key")).toEqual([[], [], 0]);
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m5', 'o2', 'owner', 'member', now())`;
	expect((await seen("agent-key"))[0]).toEqual([8]);
	expect((await seen("owner"))[0]).toEqual([7, 8]);
	expect((await seen("root"))[0]).toEqual([7, 8]);
	await pg`DELETE FROM organization_member WHERE id = 'm5'`;

	// Somebody else's repository answers as one that the App does not reach.
	const site = { repositoryOwner: "globex", repositoryName: "site" };
	const none = await call("owner", "POST", "/verify", {
		...site,
		repositoryName: "unknown",
	});
	for (const who of ["owner", "agent-key"] as const) {
		asked.length = 0;
		const got = await call(who, "POST", "/verify", site);
		expect([got.status, got.text]).toEqual([none.status, none.text]);
		expect(asked.filter((a) => a.url.endsWith("/access_tokens"))).toEqual([]);
	}
	expect((await call("outsider", "POST", "/verify", site)).body).toMatchObject({
		isInstalled: true,
		installationId: 8,
	});
}, 60_000);

test("G25 issues are imported to a board that the caller may change", async () => {
	await connect("nh", "hidden", acme({ repositoryName: "two" }));
	await connect("nl", "look", acme({ repositoryName: "three" }));
	for (const board of ["hidden", "look"]) {
		const got = await call("editor", "POST", "/import-issues", {
			boardId: board,
		});
		expect([board, got.status, got.text]).toEqual([
			board,
			404,
			"Board not found",
		]);
	}
	expect(asks()).toEqual([]);
	await pg`INSERT INTO resource_grant (id, organization_id, resource_type, resource_id, user_id, privilege)
		VALUES ('rg', 'o1', 'board', 'hidden', 'editor', 'edit')`;
	remote["GET /repos/acme/two/issues"] = () => [];
	remote["GET /repos/acme/two/pulls"] = () => [];
	expect(
		(await call("editor", "POST", "/import-issues", { boardId: "hidden" }))
			.status,
	).toBe(200);
}, 30_000);

test("G26 an App that was installed again is known by its account", async () => {
	// It is 17 now; the organization connected 7, on the same account.
	await hook("issues", {
		action: "closed",
		issue: issue(5),
		installation: { id: 17 },
	});
	expect((await row("task", "t1")).status).toBe("done");
	// The board still holds 7, which opens nothing any more.
	remote["GET /repos/acme/app/installation"] = () =>
		installation(17, 700, "acme");
	await send("onTaskTitleChanged", title("Sent"));
	expect(sent("PATCH", ISSUE)).toEqual([{ title: "Sent" }]);
	remote["GET /app/installations"] = () => [installation(17, 700, "acme")];
	expect(
		(await call("owner", "GET", "/repositories")).body.installations,
	).toHaveLength(1);
	expect((await call("owner", "POST", "/verify", APP)).status).toBe(200);
	expect((await call("owner", "POST", settings("b1"), APP)).body).toMatchObject(
		{
			installationId: 17,
		},
	);

	// One organization connected the old installation, another the new one.
	await pg`UPDATE task SET status = 'to-do' WHERE id = 't1'`;
	await pg`INSERT INTO organization_github_installation
			(id, organization_id, installation_id, account_id, account_login, account_type)
		VALUES ('in5', 'o2', 17, 700, 'acme', 'Organization')`;
	await hook("issues", {
		action: "closed",
		issue: issue(5),
		installation: { id: 17 },
	});
	expect((await row("task", "t1")).status).toBe("done");
	await pg`DELETE FROM organization_github_installation WHERE id = 'in5'`;

	// The owner that a payload names proves nothing: GitHub is asked.
	await pg`UPDATE task SET status = 'to-do' WHERE id = 't1'`;
	await hook("issues", {
		action: "closed",
		issue: issue(5),
		installation: { id: 9 },
	});
	expect((await row("task", "t1")).status).toBe("to-do");

	// Connections older than the account's number hold 0: they are not one account.
	await pg`UPDATE organization_github_installation SET account_id = 0`;
	await hook("issues", {
		action: "closed",
		issue: issue(5),
		installation: { id: 8 },
	});
	expect((await row("task", "t1")).status).toBe("to-do");
	expect((await call("outsider", "POST", settings("b2"), APP)).status).toBe(
		422,
	);
	await hook("issues", { action: "closed", issue: issue(5) });
	expect((await row("task", "t1")).status).toBe("done");
}, 60_000);

test("G27 what changed after it was checked is left alone", async () => {
	// The task leaves while its row is held.
	const away = (sql: Sql) =>
		sql`UPDATE task SET board_id = 'b2', number = 90 WHERE id = 't1'`;
	const untouched = async () => {
		const { title, status, priority, board_id } = await row("task", "t1");
		return [title, status, priority, board_id];
	};
	const back = () =>
		pg`UPDATE task SET board_id = 'b1', number = 1 WHERE id = 't1'`;
	const [, closed, , edited, labeled, , , , comment] = everyEvent();
	const only = {
		...labeled[1],
		issue: issue(5, { labels: ["priority:high"] }),
	};
	for (const [event, payload] of [closed, edited, ["issues", only]] as Array<
		[string, Json]
	>) {
		expect(await during(away, () => hook(event, payload))).toBe(200);
		expect([payload.action, ...(await untouched())]).toEqual([
			payload.action,
			"first",
			"to-do",
			"low",
			"b2",
		]);
		await back();
	}
	const bug = { ...labeled[1], issue: issue(5) };
	for (const event of [comment, ["issues", bug]] as Array<[string, Json]>) {
		expect(await during(away, () => hook(...event))).toBe(200);
		expect(await rowsOf("activity", "true")).toEqual([]);
		expect(await rowsOf("label", "true")).toEqual([]);
		await back();
	}
	expect(told).toEqual([]);
	remote["GET /repos/acme/app/issues"] = () => [issue(5)];
	remote[`GET ${ISSUE}/comments`] = () => [];
	const got = await during(away, () =>
		call("owner", "POST", "/import-issues", { boardId: "b1" }),
	);
	expect(got.body).toEqual({ imported: 0, updated: 0, skipped: 1 });
	expect((await untouched())[0]).toBe("first");
	await back();

	// The board leaves while GitHub is asked.
	for (const board of ["free", "b1"]) {
		const was = await stored(["integration"]);
		remote["GET /repos/acme/two/installation"] = async () => {
			await pg`UPDATE board SET organization_id = 'o2' WHERE id = ${board}`;
			return installation(7, 700, "acme");
		};
		const refused = await call("owner", "POST", settings(board), {
			...APP,
			repositoryName: "two",
		});
		expect([refused.status, refused.text]).toEqual([404, "Board not found"]);
		expect(await stored(["integration"])).toEqual(was);
		await pg`UPDATE board SET organization_id = 'o1' WHERE id = ${board}`;
	}
}, 60_000);

test("G28 a board holds the name that the repository has on GitHub now", async () => {
	for (const name of ["old-two", "TWO"]) {
		remote[`GET /repos/Acme/${name}/installation`] = () =>
			installation(7, 700, "acme");
		remote[`GET /repos/Acme/${name}`] = () => listed(2, "acme", "two");
		const got = await call("owner", "POST", settings("free"), {
			repositoryOwner: "Acme",
			repositoryName: name,
		});
		expect(got.body).toMatchObject({
			repositoryOwner: "acme",
			repositoryName: "two",
		});
	}
	const [free] = await rowsOf("integration", "board_id = 'free'");
	expect(JSON.parse(free.config as string)).toEqual(
		acme({ repositoryName: "two" }),
	);
	// Also when another board has it.
	remote["GET /repos/acme/was/installation"] = () =>
		installation(7, 700, "acme");
	remote["GET /repos/acme/was"] = () => listed(1, "acme", "app");
	const taken = await call("owner", "POST", settings("free"), {
		...APP,
		repositoryName: "was",
	});
	expect([taken.status, taken.text]).toEqual([
		409,
		"Repository acme/app is already linked to another board",
	]);
}, 30_000);

test("G29 an event that comes twice at the same moment counts once", async () => {
	const [opened, closed, , , , , , , comment, , pr] = everyEvent();
	const twice = (hold: string, event: [string, Json]) =>
		during(
			(sql) => sql.unsafe(hold),
			() => Promise.all([hook(...event), hook(...event)]),
			2,
		);
	// Both have read what there is, and wait to write.
	const noLink = "LOCK TABLE external_link IN SHARE MODE";
	expect(await twice(noLink, opened)).toEqual([200, 200]);
	expect(await rowsOf("task", "title = 'Issue 60'")).toHaveLength(1);
	expect(await rowsOf("external_link", "external_id = '60'")).toHaveLength(1);
	expect((await row("board", "b1")).last_task_number).toBe(5);
	expect(sent("POST", "/repos/acme/app/issues/60/comments")).toHaveLength(1);

	expect(await twice(noLink, pr)).toEqual([200, 200]);
	expect(await rowsOf("external_link", "external_id = '40'")).toHaveLength(1);
	expect(told).toHaveLength(1);
	expect(await twice(noLink, ["push", { ref: "refs/heads/one-3-x" }])).toEqual([
		200, 200,
	]);
	expect(await rowsOf("external_link", "task_id = 't3'")).toHaveLength(1);

	told.length = 0;
	const task = "SELECT 1 FROM task WHERE id = 't1' FOR UPDATE";
	expect(await twice(task, closed)).toEqual([200, 200]);
	expect(told).toEqual([changed("t1", "to-do", "done")]);

	told.length = 0;
	const noComment = "LOCK TABLE activity IN SHARE MODE";
	expect(await twice(noComment, comment)).toEqual([200, 200]);
	expect(told.map((t) => t.event).sort()).toEqual([
		"comment.created",
		"comment.updated",
	]);

	// The handlers are there once, however often the server's start runs.
	const start = await use("plugins/github/index", "initializeGitHubPlugin");
	start();
	start();
	const lines = logged.length;
	await hook("issues", { action: "opened", issue: issue(61) });
	expect(
		logged.slice(lines).filter((l) => l.includes("Handling issues.opened")),
	).toHaveLength(1);
	expect(await rowsOf("task", "title = 'Issue 61'")).toHaveLength(1);

	// Another secret makes another App: it handles its first webhook too.
	process.env.GITHUB_WEBHOOK_SECRET = "second";
	try {
		const next = { action: "opened", issue: issue(62) };
		expect(await hook("issues", next, { secret: "second" })).toBe(200);
		expect(await rowsOf("task", "title = 'Issue 62'")).toHaveLength(1);
	} finally {
		process.env.GITHUB_WEBHOOK_SECRET = SECRETS.app;
	}

	// A board that is deleted while an issue comes in: neither fails.
	expect(
		await during(
			(sql) => sql`SELECT 1 FROM board WHERE id = 'b1' FOR UPDATE`,
			() => hook("issues", { action: "opened", issue: issue(63) }),
			1,
			(sql) => sql`DELETE FROM board WHERE id = 'b1'`,
		),
	).toBe(200);
	expect(await rowsOf("task", "title = 'Issue 63'")).toEqual([]);
}, 60_000);

test("G30 a task is there with its link or not at all", async () => {
	const before = await stored(["task", "board", "external_link"]);
	const [opened] = everyEvent();
	expect(await refusing("external_link", "INSERT", () => hook(...opened))).toBe(
		400,
	);
	expect(await stored(["task", "board", "external_link"])).toEqual(before);
	remote["GET /repos/acme/app/issues"] = () => [issue(6)];
	const got = await refusing("external_link", "INSERT", () =>
		call("owner", "POST", "/import-issues", { boardId: "b1" }),
	);
	expect(got.body.errors).toHaveLength(1);
	expect(await stored(["task", "board", "external_link"])).toEqual(before);
}, 60_000);

test("G31 a database that fails is a failure, not an answer, and shows nothing", async () => {
	await pg`ALTER TABLE organization_github_installation RENAME TO gone`;
	try {
		expect((await call("owner", "GET", "/repositories")).status).toBe(500);
		expect((await call("owner", "POST", "/verify", APP)).status).toBe(500);
		expect((await call("owner", "POST", settings("free"), APP)).status).toBe(
			500,
		);
		expect(
			(await call("owner", "POST", "/import-issues", { boardId: "b1" })).status,
		).toBe(500);
		expect(await hook("issues", { action: "closed", issue: issue(5) })).toBe(
			400,
		);
	} finally {
		await pg`ALTER TABLE gone RENAME TO organization_github_installation`;
	}
	expect(sent("POST", "/app/installations/7/access_tokens")).toEqual([]);
	// A row that cannot be stored: neither the SQL nor a value is shown.
	remote["GET /repos/acme/app/issues"] = () => [
		issue(6, { title: "very private" }),
	];
	const lines = logged.length;
	const texts = answers.length;
	const got = await refusing("task", "INSERT", async () => {
		await hook("issues", {
			action: "opened",
			issue: issue(7, { title: "very private" }),
		});
		return call("owner", "POST", "/import-issues", { boardId: "b1" });
	});
	expect(got.body.errors).toHaveLength(1);
	expect(got.body.errors[0]).toStartWith("Issue #6: ");
	expect(logged.length).toBeGreaterThan(lines);
	for (const text of [...logged.slice(lines), ...answers.slice(texts)])
		expect(text).not.toMatch(/insert into|very private/i);
}, 60_000);

test("G32 no answer, event or log holds a token or a secret", () => {
	const seen = [...answers, ...logged, ...told.map((t) => JSON.stringify(t))];
	expect(answers.length).toBeGreaterThan(150);
	expect(logged.length).toBeGreaterThan(0);
	for (const [name, secret] of Object.entries(SECRETS))
		expect([name, seen.filter((text) => text.includes(secret))]).toEqual([
			name,
			[],
		]);
});
