import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import postgres from "postgres";
import { disposablePostgres } from "../helpers/postgres";

/**
 * The server is not a sign-in for tools: it registers no programs and mints no
 * sessions for them. `/api/mcp` takes a key or a bearer token in a header, and
 * nothing else.
 *
 * Run against the production server process, so the routing in front of the
 * legacy tree and the native MCP handler is the deployed one.
 */
const ORIGIN = "http://localhost:5273";
const resources: Array<() => Promise<unknown>> = [];
let base = "";
let cookie = "";
let org = "";
let agentKey = "";
let sessionToken = "";
let kaneo: postgres.Sql;

const json = { "content-type": "application/json", origin: ORIGIN };
const mcpHeaders = {
	"content-type": "application/json",
	accept: "application/json, text/event-stream",
};
const rpc = (method: string, params: unknown) =>
	JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const initialize = rpc("initialize", {
	protocolVersion: "2025-06-18",
	capabilities: {},
	clientInfo: { name: "sign-in", version: "0" },
});

beforeAll(async () => {
	const db = await disposablePostgres();
	resources.push(db.close);
	await db.sql`CREATE DATABASE kaneo`;
	const host = db.sql.options.host[0];
	const url = (name: string) =>
		`postgresql://stellarc_owner@localhost/${name}?host=${encodeURIComponent(host)}`;
	kaneo = postgres({ host, username: "stellarc_owner", database: "kaneo" });
	resources.push(() => kaneo.end());
	const portProbe = Bun.serve({ port: 0, fetch: () => new Response() });
	const port = portProbe.port;
	portProbe.stop(true);
	base = `http://localhost:${port}`;
	const child = Bun.spawn([process.execPath, "apps/stellarc-api/src/main.ts"], {
		env: {
			...process.env,
			PORT: String(port),
			DATABASE_URL: url("postgres"),
			KANEO_DATABASE_URL: url("kaneo"),
			AUTH_SECRET: "sign-in-test-secret-0123456789abcdef",
			KANEO_API_URL: base,
			KANEO_CLIENT_URL: ORIGIN,
			CORS_ORIGINS: ORIGIN,
			DISABLE_REGISTRATION: "false",
			DISABLE_PASSWORD_REGISTRATION: "false",
			DISABLE_LOGIN_FORM: "false",
		},
		stdout: "ignore",
		stderr: "ignore",
	});
	resources.push(async () => {
		child.kill("SIGKILL");
		await child.exited;
	});
	// 503 until the Kaneo domain has migrated and started.
	for (let i = 0; ; i++) {
		const status = await fetch(`${base}/api/health`).then(
			(r) => r.status,
			() => 0,
		);
		if (status === 200) break;
		if (i > 400 || child.exitCode !== null)
			throw new Error(`server not ready: ${status}`);
		await Bun.sleep(250);
	}

	const post = async (path: string, body: unknown) => {
		const res = await fetch(`${base}${path}`, {
			method: "POST",
			headers: { ...json, cookie },
			body: JSON.stringify(body),
		});
		expect(res.ok, `${path}: ${res.status}`).toBe(true);
		return res;
	};
	const account = {
		email: "owner@sign-in.test",
		password: "SignInPass-12345!",
	};
	await post("/api/auth/sign-up/email", { ...account, name: "Owner" });
	// Only an instance admin creates organizations. The session cookie caches
	// the role, so sign in after the promotion.
	await kaneo`UPDATE "user" SET role = 'admin' WHERE email = ${account.email}`;
	cookie = (await post("/api/auth/sign-in/email", account)).headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	[{ token: sessionToken }] =
		await kaneo`SELECT token FROM session ORDER BY created_at DESC LIMIT 1`;
	org = (
		(await (
			await post("/api/auth/organization/create", {
				name: "Sign In Org",
				slug: "sign-in-org",
			})
		).json()) as { id: string }
	).id;
	await post("/api/board", {
		name: "Agent Board",
		organizationId: org,
		icon: "Layout",
		slug: "agent",
	});
	agentKey = (
		(await (
			await post("/api/agent", {
				organizationId: org,
				name: "Agent",
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
				permissions: { board: ["read"], organization: ["read"] },
			})
		).json()) as { key: string }
	).key;
}, 180_000);

afterAll(async () => {
	while (resources.length) await resources.pop()?.();
}, 60_000);

const stored = async () => {
	const [row] = await kaneo`
		SELECT (SELECT count(*) FROM session)::int AS sessions,
		       (SELECT count(*) FROM verification)::int AS verifications`;
	return row;
};

test("the old sign-in for tools answers 404 and stores nothing, also to a signed-in person", async () => {
	const before = await stored();
	const redirect = "http://127.0.0.1:9/callback";
	const verifier = "v".repeat(43);
	const statuses: Record<string, number> = {};
	const ask = async (name: string, path: string, init: RequestInit = {}) => {
		const res = await fetch(`${base}${path}`, {
			...init,
			redirect: "manual",
		});
		statuses[name] = res.status;
		return res;
	};
	const send = (body: unknown, extra: Record<string, string> = {}) => ({
		method: "POST",
		headers: { ...json, ...extra },
		body: JSON.stringify(body),
	});

	// The whole flow a program ran, each step fed by the last: where one of
	// these routes still answers, it goes on to mint a session.
	for (const [who, extra] of [
		["stranger", {}],
		["signed in", { cookie }],
	] as const) {
		const registered = await ask(
			`${who}: register`,
			"/api/mcp/register",
			send({ redirect_uris: [redirect] }, extra),
		);
		const { client_id = "none" } = registered.ok
			? ((await registered.json()) as { client_id?: string })
			: {};
		const query = new URLSearchParams({
			response_type: "code",
			client_id,
			redirect_uri: redirect,
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
		});
		const started = await ask(
			`${who}: authorize`,
			`/api/mcp/authorize?${query}`,
			{ headers: extra },
		);
		const request = new URL(
			started.headers.get("location") ?? base,
		).searchParams.get("request_id");
		const pending = `/api/mcp/authorize/request/${request ?? "none"}`;
		await ask(`${who}: show request`, pending, { headers: extra });
		const decided = await ask(
			`${who}: decide`,
			pending,
			send({ approved: true }, extra),
		);
		const { redirect: back = base } = decided.ok
			? ((await decided.json()) as { redirect?: string })
			: {};
		const grant = {
			grant_type: "authorization_code",
			client_id,
			code: new URL(back).searchParams.get("code") ?? "none",
			code_verifier: verifier,
			redirect_uri: redirect,
		};
		await ask(`${who}: token as JSON`, "/api/mcp/token", send(grant, extra));
		await ask(`${who}: token as a form`, "/api/mcp/token", {
			method: "POST",
			headers: { ...extra, origin: ORIGIN },
			body: new URLSearchParams(grant),
		});
		for (const document of [
			"oauth-protected-resource/api/mcp",
			"oauth-authorization-server/api",
		])
			await ask(`${who}: ${document}`, `/api/.well-known/${document}`, {
				headers: extra,
			});
	}

	expect(await stored()).toEqual(before);
	expect(Object.keys(statuses)).toHaveLength(16);
	expect(
		Object.entries(statuses).filter(([, status]) => status !== 404),
	).toEqual([]);
}, 60_000);

/** JSON-RPC replies come as JSON or as one server-sent event. */
const reply = async (res: Response) => {
	const text = await res.text();
	const data = /^data:(.*)$/m.exec(text)?.[1] ?? text;
	return JSON.parse(data) as {
		result?: {
			protocolVersion?: string;
			tools?: Array<{ name: string }>;
			content?: Array<{ text?: string }>;
			isError?: boolean;
		};
	};
};

test.each([
	["an agent's API key", () => ({ authorization: `Bearer ${agentKey}` })],
	["an agent's API key in x-api-key", () => ({ "x-api-key": agentKey })],
	["a session's token", () => ({ authorization: `Bearer ${sessionToken}` })],
] as [string, () => Record<string, string>][])(
	"%s lists and calls the board tools",
	async (_, credential) => {
		const auth = { ...mcpHeaders, ...credential() };
		const opened = await fetch(`${base}/api/mcp`, {
			method: "POST",
			headers: auth,
			body: initialize,
		});
		expect(opened.status).toBe(200);
		const session = {
			...auth,
			"mcp-session-id": opened.headers.get("mcp-session-id") ?? "",
			"mcp-protocol-version":
				(await reply(opened)).result?.protocolVersion ?? "",
		};
		const call = async (method: string, params: unknown) =>
			reply(
				await fetch(`${base}/api/mcp`, {
					method: "POST",
					headers: session,
					body: rpc(method, params),
				}),
			);
		const listed = await call("tools/list", {});
		expect(listed.result?.tools?.map((t) => t.name)).toEqual(
			expect.arrayContaining(["list_boards", "get_board"]),
		);
		const boards = await call("tools/call", {
			name: "list_boards",
			arguments: { organizationId: org },
		});
		expect(boards.result?.isError).toBeFalsy();
		expect(boards.result?.content?.[0]?.text).toContain("Agent Board");
	},
	60_000,
);

test("a cookie alone does not open the tools, and no 401 points to a sign-in", async () => {
	// The cookie is good: the same one reads the boards over plain HTTP.
	const boards = await fetch(`${base}/api/board?organizationId=${org}`, {
		headers: { cookie },
	});
	expect(boards.status).toBe(200);
	const without: Record<string, string>[] = [
		{},
		{ cookie },
		{ cookie, origin: ORIGIN },
	];
	for (const extra of without)
		for (const body of [initialize, rpc("tools/list", {})]) {
			const res = await fetch(`${base}/api/mcp`, {
				method: "POST",
				headers: { ...mcpHeaders, ...extra },
				body,
			});
			expect(res.status).toBe(401);
			expect(res.headers.get("www-authenticate")).toBe("Bearer");
			expect(res.headers.get("mcp-session-id")).toBeNull();
		}
}, 30_000);
