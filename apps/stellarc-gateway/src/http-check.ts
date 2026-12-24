import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createConnection } from "node:net";
import { getMigrations } from "better-auth/db/migration";
import { Effect, Layer } from "effect";
import { Pool } from "pg";
import postgres from "postgres";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { toolApprovalSchema } from "../../../packages/core-auth/src/tool-approval-schema";
import { approvedWrite } from "../../toolgw/src/approved-write";
import {
	configuredWriteFixture,
	publicOutput,
} from "../../toolgw/src/integrations";
import { mcpGateway } from "../../toolgw/src/mcp";
import { createToolApprovals } from "../../toolgw/src/tool-approval";
import { gatewayApp } from "./main";

// Real socket + disposable PG + local OTLP sink. NO live OIDC or inference.
const origin = "https://gateway.invalid";
const issuer = "https://issuer.invalid";
const ownerDsn = process.env.SPIKE_OWNER_DSN;
if (typeof ownerDsn !== "string" || !ownerDsn)
	throw new Error("SPIKE_OWNER_DSN required");
const owner = postgres(ownerDsn, {
	max: 3,
	onnotice: () => {},
});
const pool = new Pool({
	connectionString: process.env.SPIKE_OWNER_DSN,
	max: 2,
});
await owner.unsafe(gatewaySchema);
await owner.unsafe(toolApprovalSchema);
await bindIdentity(owner, issuer, "fixture", true);
const config = {
	origin,
	issuer,
	clientId: "fixture",
	clientSecret: "fixture-secret",
	secret: "fixture-secret-long-enough-for-library-checks",
	database: pool,
	authorizationEndpoint: `${issuer}/authorize`,
	tokenEndpoint: `${issuer}/token`,
	jwksUri: `${issuer}/keys`,
	audit: gatewayStore(owner).securityEvent,
	approved: gatewayStore(owner).human,
};
console.log("STAGE schema");
await (await getMigrations(gatewayAuth(config).auth.options)).runMigrations();
console.log("STAGE auth migrated");
await pool.end();
// Library migration may retain the supplied pool; subsequent app has its own pool.
await gatewayStore(owner).bootstrap("operator", "approved-sub", "alpha");
await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state,gw_tool_approval TO gateway_runtime`;
await owner`GRANT SELECT ON gw_installation,gw_identity_binding TO gateway_runtime`;
await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE,DELETE ON "user",account,session,verification TO gateway_runtime`;
const sinkMode = "ok";
const batches: unknown[] = [];
const sink = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const data = await request.json();
		batches.push(data);
		return sinkMode === "ok"
			? Response.json({})
			: Response.json({ partialSuccess: null });
	},
});
const app = await gatewayApp({
	GATEWAY_ORIGIN: origin,
	GATEWAY_OIDC_ISSUER: issuer,
	GATEWAY_OIDC_CLIENT: "fixture",
	GATEWAY_OIDC_SECRET: "fixture-secret",
	GATEWAY_AUTH_SECRET: config.secret,
	GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
	GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
	GATEWAY_OIDC_JWKS: config.jwksUri,
	GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
	OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
});
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 40,
	fetch: (request) => {
		const url = new URL(request.url);
		return app.handler(
			new Request(origin + url.pathname + url.search, request),
		);
	},
});
const base = `http://127.0.0.1:${server.port}`;
const checks: string[] = [];
const pass = (s: string) => {
	checks.push(s);
	console.log(`PASS ${s}`);
};
const raw = await app.store
	.createAgent("operator", ["llm:stream", "mcp:status"])
	.then((id) => app.store.issue("operator", id));
const headers = {
	authorization: `Bearer ${raw.raw}`,
	"content-type": "application/json",
};
try {
	for (const path of [
		"/auth/login",
		"/api/auth/get-session",
		"/api/auth/callback/zitadel?code=bad&state=bad",
	]) {
		const response = await fetch(base + path, {
			redirect: "manual",
			...(path === "/auth/login"
				? {
						method: "POST",
						headers: { origin, "content-type": "application/json" },
						body: "{}",
					}
				: {}),
		});
		assert.equal(response.headers.get("cache-control"), "no-store", path);
		assert.equal(response.headers.get("referrer-policy"), "no-referrer", path);
		assert.equal(
			response.headers.get("x-content-type-options"),
			"nosniff",
			path,
		);
		if (path === "/auth/login")
			assert.ok(response.headers.getSetCookie().length > 0);
		await response.text();
	}
	pass("auth-responses-preserve-cookies-and-common-security-headers");
	if (process.env.SLOW_BODY_CHECK === "1") {
		const sockets: ReturnType<typeof createConnection>[] = [];
		try {
			const stalled = (path: string) =>
				new Promise<string>((resolve, reject) => {
					const socket = createConnection({
						host: "127.0.0.1",
						port: server.port ?? 0,
					});
					sockets.push(socket);
					let text = "";
					socket.setTimeout(35000, () =>
						reject(new Error("slow-body deadline did not release request")),
					);
					socket.on("error", reject);
					socket.on("data", (chunk) => {
						text += chunk.toString();
						if (text.includes("\r\n\r\n")) resolve(text.slice(9, 12));
					});
					socket.on("connect", () =>
						socket.write(
							`POST ${path} HTTP/1.1\r\nHost: gateway.invalid\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${raw.raw}\r\nContent-Type: application/json\r\nContent-Length: 10000\r\nConnection: close\r\n\r\n{`,
						),
					);
				});
			const chats = Promise.all(
				Array.from({ length: 4 }, () =>
					stalled("/orgs/alpha/v1/chat/completions"),
				),
			);
			// Nobody is known yet on these, so a body that never comes must not
			// hold a place: more of them than there are places, one by one.
			const began = Date.now();
			for (let i = 0; i < 4; i++)
				assert.equal(await stalled("/api/auth/sign-out"), "200");
			assert.ok(Date.now() - began < 10000, "without waiting for the body");
			assert.deepEqual(
				await chats,
				["408", "408", "408", "408"],
				"every slow body that got a place must hit the server deadline",
			);
			assert.equal((await fetch(`${base}/manage/status`)).status, 401);
			pass("slow-body-socket-deadlines-release-all-auth-and-llm-slots");
		} finally {
			for (const socket of sockets) socket.destroy();
		}
	}
	assert.equal((await fetch(`${base}/manage/status`)).status, 401);
	assert.equal(
		(await fetch(`${base}/api/auth/sign-up/email`, { method: "POST" })).status,
		404,
	);
	assert.equal(
		(
			await fetch(`${base}/auth/login`, {
				method: "POST",
				headers: { origin: "https://evil.invalid" },
			})
		).status,
		403,
	);
	const managementDenial =
		await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='management.deny' AND org='system' AND actor='anonymous'`;
	assert.ok(
		managementDenial[0].n >= 1,
		"management denial must be durably audited",
	);
	pass("socket-public-management-denial-no-registration");
	const stream = await fetch(`${base}/orgs/alpha/v1/chat/completions`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			model: "local-fixture",
			stream: true,
			messages: [],
		}),
	});
	assert.equal(stream.status, 200);
	assert.match(await stream.text(), /fixture-3/);
	const run = stream.headers.get("x-stellarc-run-id");
	if (typeof run !== "string") throw new Error("run id missing");
	assert.match(run, /^[a-f0-9-]{36}$/);
	const ended = await owner`SELECT outcome FROM gw_run WHERE id=${run}`;
	assert.equal(ended[0].outcome, "completed");
	const terminal =
		await owner`SELECT payload FROM gw_audit WHERE kind='call.completed' AND payload->>'run'=${run}`;
	assert.equal(terminal.length, 1);
	assert.equal(terminal[0].payload.usage, "unavailable");
	const traceId = stream.headers.get("x-trace-id");
	if (typeof traceId !== "string") throw new Error("x-trace-id missing");
	assert.match(traceId, /^[a-f0-9]{32}$/);
	pass("socket-fixture-stream-correlated-headers");
	const beforeNonstream = (
		await owner`SELECT count(*)::int AS n FROM gw_run`
	)[0].n;
	const nonstream = await fetch(`${base}/orgs/alpha/v1/chat/completions`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			model: "local-fixture",
			stream: false,
			messages: [],
		}),
	});
	assert.equal(nonstream.status, 400);
	assert.equal(
		(await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n,
		beforeNonstream,
	);
	pass("socket-nonstream-disabled-before-admission");
	const originalFixtureFinish = app.store.finish;
	let releaseFixture!: () => void;
	let enteredFixture!: () => void;
	const fixtureHeld = new Promise<void>((r) => {
		releaseFixture = r;
	});
	const fixtureEntered = new Promise<void>((r) => {
		enteredFixture = r;
	});
	app.store.finish = async (id, outcome) => {
		if (outcome === "completed") {
			enteredFixture();
			await fixtureHeld;
		}
		await originalFixtureFinish(id, outcome);
	};
	let fixtureOutput = "";
	const fixtureResponse = await fetch(
		`${base}/orgs/alpha/v1/chat/completions`,
		{
			method: "POST",
			headers,
			body: JSON.stringify({
				model: "local-fixture",
				stream: true,
				messages: [],
			}),
		},
	);
	const fixtureRead = (async () => {
		const reader = fixtureResponse.body?.getReader();
		if (!reader) throw new Error("fixture body missing");
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			fixtureOutput += new TextDecoder().decode(next.value);
		}
	})();
	void fixtureRead.catch(() => {});
	await fixtureEntered;
	assert.equal(fixtureOutput.includes("[DONE]"), false);
	const [{ principal: fixtureAgent }] =
		await owner`SELECT principal FROM gw_credential WHERE id=${raw.id}`;
	try {
		await owner`UPDATE gw_principal SET permissions='[]'::jsonb WHERE id=${fixtureAgent}`;
		releaseFixture();
		await fixtureRead;
		assert.equal(
			fixtureOutput.endsWith(
				'data: {"error":{"type":"permission_error","message":"scope_denied"}}\n\n',
			),
			true,
		);
		assert.equal(fixtureOutput.includes("[DONE]"), false);
	} finally {
		releaseFixture();
		app.store.finish = originalFixtureFinish;
		await owner`UPDATE gw_principal SET permissions='["llm:stream","mcp:status"]'::jsonb WHERE id=${fixtureAgent}`;
	}
	pass("socket-default-fixture-finalizer-revocation-withholds-done");
	assert.equal(
		(
			await fetch(`${base}/orgs/beta/v1/chat/completions`, {
				method: "POST",
				headers,
				body: JSON.stringify({ model: "local-fixture", stream: true }),
			})
		).status,
		403,
	);
	assert.equal(
		(
			await fetch(`${base}/orgs/alpha/v1/chat/completions`, {
				method: "POST",
				headers: { ...headers, traceparent: "bad" },
				body: "{}",
			})
		).status,
		400,
	);
	pass("socket-tenant-context-denial");
	// Base-URL clients use <origin>/v1; the org comes from the credential.
	const runsBeforeCatalog = (
		await owner`SELECT count(*)::int AS n FROM gw_run`
	)[0].n;
	const catalog = await fetch(`${base}/v1/models`, { headers });
	assert.equal(catalog.status, 200);
	assert.deepEqual(await catalog.json(), {
		object: "list",
		data: [{ id: "local-fixture", object: "model", owned_by: "local-fixture" }],
	});
	assert.equal((await fetch(`${base}/v1/models`)).status, 401);
	const toolOnly = await app.store
		.createAgent("operator", ["mcp:status"])
		.then((id) => app.store.issue("operator", id));
	assert.equal(
		(
			await fetch(`${base}/v1/models`, {
				headers: { authorization: `Bearer ${toolOnly.raw}` },
			})
		).status,
		403,
	);
	assert.equal(
		(await fetch(`${base}/v1/models`, { method: "POST", headers, body: "{}" }))
			.status,
		404,
	);
	assert.equal(
		(await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n,
		runsBeforeCatalog,
	);
	pass("socket-models-catalog-authorized-and-admits-nothing");
	const unscoped = await fetch(`${base}/v1/chat/completions`, {
		method: "POST",
		headers: { ...headers, "x-stellarc-org": "beta" },
		body: JSON.stringify({
			model: "local-fixture",
			stream: true,
			messages: [],
		}),
	});
	assert.equal(unscoped.status, 200);
	assert.match(await unscoped.text(), /fixture-3/);
	const unscopedRun = unscoped.headers.get("x-stellarc-run-id");
	if (typeof unscopedRun !== "string") throw new Error("run id missing");
	const [unscopedRow] =
		await owner`SELECT org,outcome FROM gw_run WHERE id=${unscopedRun}`;
	assert.equal(unscopedRow.org, "alpha");
	assert.equal(unscopedRow.outcome, "completed");
	pass("socket-unscoped-chat-path-takes-org-from-credential");
	let mcpSession = "";
	const rpc = async (value: unknown, bearer = raw.raw) => {
		const response = await fetch(`${base}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${bearer}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-11-25",
				...(mcpSession ? { "mcp-session-id": mcpSession } : {}),
			},
			body: JSON.stringify(value),
		});
		const created = response.headers.get("mcp-session-id");
		if (created) mcpSession = created;
		const text = await response.text();
		return { status: response.status, text };
	};
	const invalidBearer = await rpc(
		{ jsonrpc: "2.0", id: 1, method: "tools/list" },
		"invalid",
	);
	assert.equal(invalidBearer.status, 401);
	assert.deepEqual(JSON.parse(invalidBearer.text), {
		error: "invalid_credential",
	});
	const staticChallenge = await fetch(`${base}/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	assert.equal(staticChallenge.status, 401);
	assert.equal(
		staticChallenge.headers.get("www-authenticate"),
		'Bearer realm="stellarc-gateway"',
	);
	// The body is the one opaque reason and nothing else.
	assert.deepEqual(await staticChallenge.json(), {
		error: "invalid_credential",
	});
	assert.equal(
		(await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).status,
		404,
	);
	pass("static-mcp-plain-challenge-and-no-resource-metadata");
	const initPayload = {
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "fixture", version: "1" },
		},
	};
	const init = await rpc(initPayload);
	console.log("MCP_INIT", init.status, init.text);
	assert.equal(init.status, 200);
	assert.match(init.text, /stellarc-gateway/);
	const initializeProtocol = async (version: string, query = "") => {
		const response = await fetch(`${base}/mcp${query}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${raw.raw}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": version,
			},
			body: JSON.stringify({
				...initPayload,
				params: { ...initPayload.params, protocolVersion: version },
			}),
		});
		const text = await response.text();
		return {
			status: response.status,
			text,
			negotiated: response.headers.get("mcp-protocol-version"),
		};
	};
	// One MCP reply is a JSON body or one SSE data line.
	const rpcResult = (text: string): { result?: { protocolVersion?: string } } =>
		JSON.parse(
			text.startsWith("{")
				? text
				: (
						text.split("\n").find((line) => line.startsWith("data: ")) ?? ""
					).slice(6),
		);
	// Integration and host operations are reached through the `call` meta-tool.
	const metaCall = (path: string, input: unknown = {}) => ({
		name: "call",
		arguments: { calls: { path, input } },
	});
	const statusCall = metaCall("tools.stellarc.status");
	// Result of an MCP tools/call reply: its text JSON and structuredContent.
	const toolReply = (text: string) => {
		const body = JSON.parse(
			text.startsWith("{")
				? text
				: (
						text.split("\n").find((line) => line.startsWith("data: ")) ?? ""
					).slice(6),
		);
		return body.result as {
			content: { text: string }[];
			structuredContent: unknown;
			isError?: boolean;
		};
	};
	// A requested stateful version is negotiated exactly: a silent fallback
	// to the server's newest would hide a missing protocol entry.
	for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
		const initialized = await initializeProtocol(version);
		assert.equal(initialized.status, 200, version);
		assert.match(initialized.text, /stellarc-gateway/, version);
		assert.equal(
			rpcResult(initialized.text).result?.protocolVersion,
			version,
			`${version} must be negotiated as requested`,
		);
		assert.equal(initialized.negotiated, version);
	}
	pass("mcp-stateful-protocol-versions-initialize");
	// One caller keeps its newest 100 sessions, so nobody can use up the 1000
	// that everyone shares. Their own oldest goes; another caller's stays.
	{
		const open = async (bearer: string) => {
			mcpSession = "";
			assert.equal((await rpc(initPayload, bearer)).status, 200);
			return mcpSession;
		};
		const alive = async (bearer: string, session: string) => {
			mcpSession = session;
			const { status } = await rpc(
				{ jsonrpc: "2.0", id: 2, method: "tools/list" },
				bearer,
			);
			return status;
		};
		const greedy = await app.store
			.createAgent("operator", ["mcp:status"])
			.then((id) => app.store.issue("operator", id));
		const kept = mcpSession;
		const own: string[] = [];
		for (let i = 0; i < 101; i++) own.push(await open(greedy.raw));
		assert.equal(await alive(greedy.raw, own[0]), 404, "their oldest is gone");
		assert.equal(await alive(greedy.raw, own[1]), 200, "the next is not");
		assert.equal(await alive(greedy.raw, own[100]), 200, "nor the newest");
		assert.equal(await alive(raw.raw, kept), 200, "nor another caller's");
		mcpSession = kept;
	}
	pass("mcp-sessions-one-caller-keeps-100");
	// 2026-07-28 is the stateless protocol: it has no initialize, so a
	// stateful handshake that offers it is negotiated down to the newest
	// stateful version. Its own entry is proven by a stateless call being
	// accepted where an unconfigured version is refused.
	const offeredStateless = await initializeProtocol("2026-07-28");
	assert.equal(offeredStateless.status, 200);
	assert.equal(
		rpcResult(offeredStateless.text).result?.protocolVersion,
		"2025-11-25",
		"initialize cannot negotiate the stateless protocol",
	);
	const stateless = async (version: string) =>
		fetch(`${base}/mcp`, {
			method: "POST",
			headers: {
				...headers,
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": version,
				"mcp-method": "tools/call",
				"mcp-name": "call",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 14,
				method: "tools/call",
				params: {
					...statusCall,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": version,
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		});
	const modernAccepted = await stateless("2026-07-28");
	assert.equal(modernAccepted.status, 200);
	assert.match(await modernAccepted.text(), /LOCAL FIXTURE ONLY/);
	const unconfigured = await stateless("2024-11-05");
	assert.equal(unconfigured.status, 400);
	assert.match(await unconfigured.text(), /Unsupported protocol version/);
	pass("mcp-stateless-protocol-version-served-only-when-configured");
	for (const mode of ["default", "browser"])
		assert.equal(
			(await initializeProtocol("2025-11-25", `?elicitation_mode=${mode}`))
				.status,
			200,
			mode,
		);
	for (const query of [
		"?elicitation_mode=default&elicitation_mode=browser",
		"?elicitation_mode=model",
		"?elicitation_mode=native",
		"?elicitation_mode=automatic",
		"?elicitation_mode=unknown",
		"?elicitation_mode=",
		"?elicitation_mode=Browser",
		"?elicitation_mode=DEFAULT",
		"?elicitation_mode=default&elicitation_mode=default",
		"?elicitation_mode=browser&elicitation_mode=browser",
	]) {
		const refused = await initializeProtocol("2025-11-25", query);
		assert.equal(refused.status, 400, query);
		assert.match(refused.text, /unsupported_elicitation_mode/, query);
		assert.deepEqual(JSON.parse(refused.text), {
			error: "unsupported_elicitation_mode",
		});
	}
	pass("mcp-elicitation-mode-validation");
	// An invalid mode is refused before the body is read. Each body would
	// answer with its own error (`invalid_json`, `body_limit`) if it were
	// read first; the controls prove that it is, under a valid mode.
	const modeBody = async (query: string, init: RequestInit) => {
		const response = await fetch(`${base}/mcp${query}`, {
			method: "POST",
			headers: { ...headers, accept: "application/json, text/event-stream" },
			...init,
		});
		return { status: response.status, body: await response.json() };
	};
	const bodies = [
		["malformed", { body: "{" }, 400, "invalid_json"],
		["oversized", { body: "x".repeat(64 * 1024 + 1) }, 413, "body_limit"],
	] as const;
	for (const [name, init, status, reason] of bodies) {
		assert.deepEqual(
			await modeBody("?elicitation_mode=default", init),
			{ status, body: { error: reason } },
			`control ${name}`,
		);
		assert.deepEqual(
			await modeBody("?elicitation_mode=model", init),
			{ status: 400, body: { error: "unsupported_elicitation_mode" } },
			name,
		);
	}
	// Directly through the handler: a body the gateway never pulls from.
	for (const [name, extra] of [
		["malformed", {}],
		["oversized", { "content-length": String(64 * 1024 + 1) }],
	] as const) {
		const probe = { pulled: false };
		const stream = new ReadableStream<Uint8Array>(
			{
				pull: (controller) => {
					probe.pulled = true;
					controller.enqueue(new TextEncoder().encode("{"));
				},
			},
			{ highWaterMark: 0 },
		);
		const refused = await app.handler(
			new Request(`${origin}/mcp?elicitation_mode=model`, {
				method: "POST",
				headers: {
					...headers,
					...extra,
					accept: "application/json, text/event-stream",
				},
				body: stream,
			}),
		);
		assert.equal(refused.status, 400, name);
		assert.deepEqual(
			await refused.json(),
			{ error: "unsupported_elicitation_mode" },
			name,
		);
		assert.equal(
			probe.pulled,
			false,
			`${name} body was read before the mode was refused`,
		);
	}
	// The same stream under a valid mode is pulled: the probe can see a read.
	const controlProbe = { pulled: false };
	const control = await app.handler(
		new Request(`${origin}/mcp?elicitation_mode=default`, {
			method: "POST",
			headers: { ...headers, accept: "application/json, text/event-stream" },
			body: new ReadableStream<Uint8Array>(
				{
					pull: (controller) => {
						controlProbe.pulled = true;
						controller.enqueue(new TextEncoder().encode("{"));
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			),
		}),
	);
	assert.equal(control.status, 400);
	assert.deepEqual(await control.json(), { error: "invalid_json" });
	assert.equal(controlProbe.pulled, true);
	pass("mcp-elicitation-mode-refused-before-body-read");
	const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
	assert.equal(list.status, 200);
	assert.doesNotMatch(list.text, /stellarc_status/);
	for (const name of [
		"skills",
		"search",
		"describe",
		"call",
		"execute",
		"resume",
	])
		assert.match(list.text, new RegExp(`"name":"${name}"`), name);
	const tool = await rpc({
		jsonrpc: "2.0",
		id: 3,
		method: "tools/call",
		params: statusCall,
	});
	assert.equal(tool.status, 200);
	assert.match(tool.text, /LOCAL FIXTURE ONLY/);
	// The host diagnostic is an operation behind `call`, not a direct tool, and
	// the same JSON is carried as text and as structuredContent.
	const statusReply = toolReply(tool.text);
	assert.equal(statusReply.isError, undefined);
	assert.deepEqual(
		statusReply.structuredContent,
		JSON.parse(statusReply.content[0].text),
	);
	assert.equal(
		(
			statusReply.structuredContent as {
				execution: { value: { ok: boolean; value: { provider: string } } };
			}
		).execution.value.value.provider,
		"LOCAL FIXTURE ONLY",
	);
	const invalid = await rpc({
		jsonrpc: "2.0",
		id: 4,
		method: "tools/call",
		params: { name: "shell", arguments: { command: "PRIVATE_TOOL_SENTINEL" } },
	});
	assert.match(invalid.text, /error/);
	pass("effect-mcp-wire-initialize-list-tool-and-unknown-deny");
	const other = await app.store
		.createAgent("operator", ["mcp:status"])
		.then((id) => app.store.issue("operator", id));
	assert.equal(
		(await rpc({ jsonrpc: "2.0", id: 6, method: "tools/list" }, other.raw))
			.status,
		404,
	);
	assert.equal(
		(await rpc({ jsonrpc: "2.0", id: 7, method: "tools/list" })).status,
		200,
	);
	pass("mcp-session-bound-to-current-principal");
	const wrongOrigin = await fetch(`${base}/mcp`, {
		method: "POST",
		headers: {
			...headers,
			origin: "https://gateway.invalid:444",
			accept: "application/json, text/event-stream",
			"mcp-session-id": mcpSession,
			"mcp-protocol-version": "2025-11-25",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list" }),
	});
	assert.equal(wrongOrigin.status, 403);
	pass("mcp-exact-origin-not-host-only");
	assert.equal(
		(
			await fetch(`${base}/mcp`, {
				method: "GET",
				headers: {
					authorization: `Bearer ${raw.raw}`,
					"mcp-protocol-version": "2025-11-25",
					"mcp-session-id": mcpSession,
				},
			})
		).status,
		405,
	);
	const deniesBeforeDelete = (
		await owner`SELECT count(*)::int AS n FROM gw_audit WHERE org='system' AND kind='call.deny' AND actor='anonymous'`
	)[0].n;
	const unauthenticatedDelete = await fetch(`${base}/mcp`, {
		method: "DELETE",
		headers: {
			"mcp-protocol-version": "2025-11-25",
			"mcp-session-id": mcpSession,
		},
	});
	assert.equal(unauthenticatedDelete.status, 401);
	assert.deepEqual(await unauthenticatedDelete.json(), {
		error: "invalid_credential",
	});
	assert.equal(
		(
			await owner`SELECT count(*)::int AS n FROM gw_audit WHERE org='system' AND kind='call.deny' AND actor='anonymous'`
		)[0].n,
		deniesBeforeDelete + 1,
		"unauthenticated DELETE /mcp must be durably audited",
	);
	const foreignDelete = await fetch(`${base}/mcp`, {
		method: "DELETE",
		headers: {
			authorization: `Bearer ${other.raw}`,
			"mcp-protocol-version": "2025-11-25",
			"mcp-session-id": mcpSession,
		},
	});
	assert.equal(foreignDelete.status, 404);
	await foreignDelete.text();
	const unknownDelete = await fetch(`${base}/mcp`, {
		method: "DELETE",
		headers: {
			authorization: `Bearer ${raw.raw}`,
			"mcp-protocol-version": "2025-11-25",
			"mcp-session-id": "unknown-session-id",
		},
	});
	assert.equal(unknownDelete.status, 404);
	await unknownDelete.text();
	assert.equal(
		(await rpc({ jsonrpc: "2.0", id: 11, method: "tools/list" })).status,
		200,
	);
	const terminated = await fetch(`${base}/mcp`, {
		method: "DELETE",
		headers: {
			authorization: `Bearer ${raw.raw}`,
			"mcp-protocol-version": "2025-11-25",
			"mcp-session-id": mcpSession,
		},
	});
	assert.ok(
		terminated.ok,
		`expected a 2xx on bound DELETE /mcp, got ${terminated.status}`,
	);
	await terminated.text();
	assert.equal(
		(await rpc({ jsonrpc: "2.0", id: 12, method: "tools/list" })).status,
		404,
	);
	mcpSession = "";
	pass("mcp-delete-session-termination-binding-and-audit");
	const modern = await fetch(`${base}/mcp`, {
		method: "POST",
		headers: {
			...headers,
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2026-07-28",
			"mcp-method": "tools/call",
			"mcp-name": "call",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 9,
			method: "tools/call",
			params: {
				...statusCall,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
	assert.equal(modern.status, 200);
	assert.match(await modern.text(), /LOCAL FIXTURE ONLY/);
	pass("mcp-stateless-modern-protocol-metadata");
	const originalAuthorize = app.store.authorize;
	const cancelledCall = new AbortController();
	const originalFinish = app.store.finish;
	let finishAttempts = 0;
	app.store.finish = async (id, outcome) => {
		if (++finishAttempts === 1)
			throw new Error("transient MCP terminal fixture");
		await originalFinish(id, outcome);
	};
	let cancelledRun: string | undefined;
	app.store.authorize = async (...args) => {
		const admitted = await originalAuthorize(...args);
		if (admitted.runId) {
			cancelledRun = admitted.runId;
			cancelledCall.abort();
		}
		return admitted;
	};
	try {
		const cancelledResponse = await app.handler(
			new Request(`${origin}/mcp`, {
				method: "POST",
				signal: cancelledCall.signal,
				headers: {
					...headers,
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": "2026-07-28",
					"mcp-method": "tools/call",
					"mcp-name": "call",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 10,
					method: "tools/call",
					params: {
						...statusCall,
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			}),
		);
		await cancelledResponse.text().catch(() => "");
		assert.ok(
			cancelledRun,
			"cancellation barrier must follow durable admission",
		);
		const run =
			await owner`SELECT outcome FROM gw_run WHERE id=${cancelledRun}`;
		assert.equal(
			run[0].outcome,
			"cancelled",
			"cancelled MCP admission must not complete",
		);
		const events =
			await owner`SELECT kind FROM gw_audit WHERE payload->>'run'=${cancelledRun} AND kind IN ('call.completed','call.failed','call.cancelled')`;
		assert.deepEqual(
			events.map((row) => row.kind),
			["call.cancelled"],
		);
		assert.equal(finishAttempts, 2);
	} finally {
		app.store.authorize = originalAuthorize;
		app.store.finish = originalFinish;
	}
	pass("mcp-cancel-after-admission-persists-cancelled");
	const anonymous =
		await owner`SELECT count(*)::int AS n FROM gw_audit WHERE org='system' AND kind='call.deny' AND actor='anonymous'`;
	assert.ok(
		anonymous[0].n >= 1,
		"invalid MCP bearer must leave durable anonymous denial",
	);
	pass("mcp-invalid-bearer-durable-denial");
	await app.store.revoke("operator", raw.id);
	const revoked = await rpc({
		jsonrpc: "2.0",
		id: 5,
		method: "tools/call",
		params: statusCall,
	});
	assert.equal(revoked.status, 401);
	assert.deepEqual(JSON.parse(revoked.text), { error: "invalid_credential" });
	pass("mcp-current-credential-revocation");
	const consoleHtml = await (await fetch(`${base}/`)).text();
	assert.match(consoleHtml, /id="mcp"/);
	assert.doesNotMatch(consoleHtml, /Metadata only/);
	const consoleJs = await (await fetch(`${base}/console.js`)).text();
	assert.match(consoleJs, /\$\("mcp"\)\.textContent\s*=\s*state\.mcp/);
	const fixtureHealth = await (await fetch(`${base}/health`)).json();
	assert.equal(fixtureHealth.provider, "LOCAL FIXTURE ONLY");
	await owner`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('operator','Stellarc operator','operator@identity.invalid',true,now(),now()) ON CONFLICT (id) DO NOTHING`;
	await owner`INSERT INTO account(id,"userId","accountId","providerId","createdAt","updatedAt") VALUES ('linked-operator','operator','approved-sub','zitadel',now(),now()) ON CONFLICT (id) DO NOTHING`;
	const { privateKey, publicKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
	});
	const jwk = {
		...publicKey.export({ format: "jwk" }),
		kid: "fixture",
		alg: "RS256",
		use: "sig",
	};
	// The fixture OIDC provider signs whichever subject the login asks for.
	// Each login is one user: the gateway maps the Better Auth user onto the
	// gateway principal of the same id.
	const signIn = async (subject: string) => {
		let loginNonce = "";
		const originalFetch = globalThis.fetch;
		let cookie = "";
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			options?: RequestInit,
		) => {
			const url = String(input);
			if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
			if (url !== `${issuer}/token`) return originalFetch(input, options);
			const body = new URLSearchParams(String(options?.body ?? ""));
			const verifier = body.get("code_verifier");
			assert.ok(verifier);
			assert.equal(
				createHash("sha256").update(verifier).digest("base64url"),
				loginNonce,
			);
			const seconds = Math.floor(Date.now() / 1000);
			const encode = (v: unknown) =>
				Buffer.from(JSON.stringify(v)).toString("base64url");
			const unsigned = `${encode({ alg: "RS256", kid: "fixture" })}.${encode({
				iss: issuer,
				sub: subject,
				aud: "fixture",
				nonce: loginNonce,
				iat: seconds,
				exp: seconds + 60,
			})}`;
			const sig = sign(
				"RSA-SHA256",
				Buffer.from(unsigned),
				privateKey,
			).toString("base64url");
			return Response.json({
				access_token: "PRIVATE_UPSTREAM_TOKEN",
				id_token: `${unsigned}.${sig}`,
				token_type: "Bearer",
				expires_in: 60,
			});
		}) as typeof fetch;
		try {
			const loginStart = await app.handler(
				new Request(`${origin}/auth/login`, {
					method: "POST",
					headers: { origin, "content-type": "application/json" },
					body: "{}",
				}),
			);
			assert.equal(loginStart.status, 200);
			const loginUrl = new URL((await loginStart.json()).url);
			loginNonce = loginUrl.searchParams.get("nonce") ?? "";
			assert.ok(loginNonce);
			const stateCookie = loginStart.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; ");
			const loginCallback = await app.handler(
				new Request(
					`${origin}/api/auth/callback/zitadel?code=fixture&state=${loginUrl.searchParams.get("state")}&iss=${issuer}`,
					{ headers: { cookie: stateCookie } },
				),
			);
			assert.equal(loginCallback.status, 302);
			cookie =
				loginCallback.headers
					.getSetCookie()
					.find((c) => c.includes("session_token="))
					?.split(";")[0] ?? "";
			return cookie;
		} finally {
			globalThis.fetch = originalFetch;
		}
	};
	const operatorCookie = await signIn("approved-sub");
	assert.ok(operatorCookie, "operator session cookie missing");
	// Three more humans for the status gate: a managing operator of another
	// org, a same-org human without `manage`, and an issuer-synced human that
	// carries `manage` but is not a local principal.
	for (const [id, org, subject, origin, permissions] of [
		[
			"beta-operator",
			"beta",
			"beta-sub",
			"local",
			["manage", "llm:stream", "mcp:status"],
		],
		["viewer", "alpha", "viewer-sub", "local", ["llm:stream", "mcp:status"]],
		[
			"issuer-human",
			"alpha",
			"issuer-sub",
			"stellarc-auth",
			["manage", "llm:stream", "mcp:status"],
		],
	] as const) {
		await owner`INSERT INTO gw_principal(id,kind,org,subject,permissions,origin) VALUES (${id},'human',${org},${subject},${JSON.stringify(permissions)}::text::jsonb,${origin})`;
		await owner`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES (${id},${id},${`${id}@identity.invalid`},true,now(),now()) ON CONFLICT (id) DO NOTHING`;
		await owner`INSERT INTO account(id,"userId","accountId","providerId","createdAt","updatedAt") VALUES (${`linked-${id}`},${id},${subject},'zitadel',now(),now()) ON CONFLICT (id) DO NOTHING`;
	}
	const betaCookie = await signIn("beta-sub");
	const viewerCookie = await signIn("viewer-sub");
	const issuerCookie = await signIn("issuer-sub");
	assert.ok(
		betaCookie && viewerCookie && issuerCookie,
		"session cookies missing for the gate fixtures",
	);
	const fixtureManage = await app.handler(
		new Request(`${origin}/manage/status`, {
			headers: { cookie: operatorCookie },
		}),
	);
	assert.equal(fixtureManage.status, 200);
	const fixtureManageJson = await fixtureManage.json();
	assert.equal(
		fixtureManageJson.mcp,
		"skills, search, describe, call, execute, resume",
	);
	assert.deepEqual(fixtureManageJson.mcpOperations, []);
	assert.doesNotMatch(
		fixtureManageJson.mcp,
		/stellarc_status|resend_list_domains|Metadata/,
	);
	const liveApp = await gatewayApp({
		GATEWAY_ORIGIN: origin,
		GATEWAY_OIDC_ISSUER: issuer,
		GATEWAY_OIDC_CLIENT: "fixture",
		GATEWAY_OIDC_SECRET: "fixture-secret",
		GATEWAY_AUTH_SECRET: config.secret,
		GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
		GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
		GATEWAY_OIDC_JWKS: config.jwksUri,
		GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
		OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
		GATEWAY_ENABLE_LIVE: "approved",
		GATEWAY_PROVIDER_URL: "https://provider.invalid/v1/chat/completions",
		GATEWAY_PROVIDER_MODEL: "glm-5.3",
		GATEWAY_PROVIDER_SECRET: "fixture-provider-secret",
		GATEWAY_MODEL_SHARE_ORG: "alpha",
		GATEWAY_MODEL_SHARE_CONNECTION: "alpha-pool",
		GATEWAY_RESEND_ORG: "alpha",
		GATEWAY_RESEND_CONNECTION: "fixture-project",
		GATEWAY_RESEND_SECRET: "fixture-resend-secret",
	});
	try {
		const liveHealth = await (
			await liveApp.handler(new Request(`${origin}/health`))
		).json();
		assert.equal(liveHealth.provider, "configured-not-canary-verified");
		const liveStatus = await liveApp.handler(
			new Request(`${origin}/mcp`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${other.raw}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": "2026-07-28",
					"mcp-method": "tools/call",
					"mcp-name": "call",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 13,
					method: "tools/call",
					params: {
						...statusCall,
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			}),
		);
		assert.equal(liveStatus.status, 200);
		const liveStatusText = await liveStatus.text();
		assert.match(liveStatusText, /configured-not-canary-verified/);
		assert.doesNotMatch(liveStatusText, /LOCAL FIXTURE ONLY/);
		const liveManage = await liveApp.handler(
			new Request(`${origin}/manage/status`, {
				headers: { cookie: operatorCookie },
			}),
		);
		assert.equal(liveManage.status, 200);
		const liveManageJson = await liveManage.json();
		// The mounted integration is reached through `call`, never listed.
		assert.equal(
			liveManageJson.mcp,
			"skills, search, describe, call, execute, resume",
		);
		assert.doesNotMatch(liveManageJson.mcp, /resend_list_domains/);
		assert.equal(liveManageJson.mcpOperations.length, 1);
		assert.match(
			liveManageJson.mcpOperations[0].action,
			/^mcp:[0-9a-f]{64}:[0-9a-f]{64}$/,
		);
		assert.deepEqual(
			[
				liveManageJson.mcpOperations[0].integration,
				liveManageJson.mcpOperations[0].operation,
				liveManageJson.mcpOperations[0].title,
			],
			["resend", "listDomains", "List domains"],
		);
		// Operation grants are listed only to a local operator of the owning
		// org who holds `manage`: not to another org's operator, not to a
		// same-org human without `manage`, not to an issuer-synced human.
		const action = liveManageJson.mcpOperations[0].action;
		for (const [cookie, id, org] of [
			[betaCookie, "beta-operator", "beta"],
			[viewerCookie, "viewer", "alpha"],
			[issuerCookie, "issuer-human", "alpha"],
		] as const) {
			const gated = await liveApp.handler(
				new Request(`${origin}/manage/status`, { headers: { cookie } }),
			);
			assert.equal(gated.status, 200, id);
			const gatedJson = await gated.json();
			assert.equal(gatedJson.principal.id, id);
			assert.equal(gatedJson.principal.org, org);
			assert.deepEqual(
				gatedJson.mcpOperations,
				[],
				`${id} must not be shown operation grants`,
			);
		}
		// The route mints exactly the listed grant, and refuses anyone who
		// cannot manage before it looks the action up.
		const mint = (cookie: string, actions: string[]) =>
			liveApp.handler(
				new Request(`${origin}/manage/agents`, {
					method: "POST",
					headers: {
						cookie,
						origin,
						"content-type": "application/json",
					},
					body: JSON.stringify({ actions }),
				}),
			);
		const minted = await mint(operatorCookie, ["mcp:status", action]);
		assert.equal(minted.status, 200);
		const mintedId = (await minted.json()).id;
		assert.deepEqual(
			(
				await owner`SELECT permissions FROM gw_principal WHERE id=${mintedId}`
			)[0].permissions,
			["mcp:status", action],
		);
		// The minted grant must not leak through the principal table either: a
		// same-org human without `manage` sees the agent but not its grant,
		// while the operator still sees the whole permission set.
		const statusPrincipals = async (cookie: string) =>
			(
				await (
					await liveApp.handler(
						new Request(`${origin}/manage/status`, { headers: { cookie } }),
					)
				).json()
			).principals as { id: string; permissions: string[] }[];
		const viewerSeen = (await statusPrincipals(viewerCookie)).find(
			(row) => row.id === mintedId,
		);
		assert.ok(viewerSeen, "viewer still sees the agent row");
		assert.deepEqual(
			viewerSeen.permissions,
			["mcp:status"],
			"viewer must not read operation grants from principals",
		);
		assert.deepEqual(
			(await statusPrincipals(operatorCookie)).find(
				(row) => row.id === mintedId,
			)?.permissions,
			["mcp:status", action],
		);
		for (const actions of [
			["mcp:status", action],
			["mcp:status", "mcp:unknown:grant"],
			["llm:stream"],
		]) {
			const refused = await mint(viewerCookie, actions);
			assert.equal(refused.status, 403, actions.join());
			assert.deepEqual(
				await refused.json(),
				{ error: "manage_required" },
				actions.join(),
			);
		}
		const mintedKey = await liveApp.store.issue("operator", mintedId);
		const mintedHeaders = {
			authorization: `Bearer ${mintedKey.raw}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2025-11-25",
		};
		// The only upstream this read may reach is the in-process Resend fixture.
		const fetchBefore = globalThis.fetch;
		let resendReads = 0;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) !== "https://api.resend.com/domains")
				return fetchBefore(input, init);
			resendReads++;
			assert.equal(
				new Headers(init?.headers).get("authorization"),
				"Bearer fixture-resend-secret",
			);
			return Promise.resolve(
				Response.json({
					object: "list",
					data: [
						{
							id: "domain-fixture",
							name: "minted.invalid",
							ignored: "not public",
						},
					],
				}),
			);
		}) as typeof fetch;
		try {
			const session = await liveApp.handler(
				new Request(`${origin}/mcp`, {
					method: "POST",
					headers: mintedHeaders,
					body: JSON.stringify(initPayload),
				}),
			);
			assert.equal(session.status, 200);
			const mintedSession = session.headers.get("mcp-session-id");
			assert.ok(mintedSession);
			await session.text();
			const listed = await liveApp.handler(
				new Request(`${origin}/mcp`, {
					method: "POST",
					headers: { ...mintedHeaders, "mcp-session-id": mintedSession },
					body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
				}),
			);
			assert.equal(listed.status, 200);
			const listedText = await listed.text();
			assert.doesNotMatch(listedText, /resend_list_domains/);
			// A granted caller finds the operation through `search`.
			const found = await liveApp.handler(
				new Request(`${origin}/mcp`, {
					method: "POST",
					headers: { ...mintedHeaders, "mcp-session-id": mintedSession },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 4,
						method: "tools/call",
						params: { name: "search", arguments: { query: "resend" } },
					}),
				}),
			);
			assert.equal(found.status, 200);
			assert.match(await found.text(), /tools\.resend\.listDomains/);
			const read = await liveApp.handler(
				new Request(`${origin}/mcp`, {
					method: "POST",
					headers: { ...mintedHeaders, "mcp-session-id": mintedSession },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 3,
						method: "tools/call",
						params: metaCall("tools.resend.listDomains"),
					}),
				}),
			);
			assert.equal(read.status, 200);
			const readText = await read.text();
			assert.match(readText, /minted\.invalid/);
			assert.doesNotMatch(readText, /not public/);
			assert.equal(resendReads, 1);
		} finally {
			globalThis.fetch = fetchBefore;
		}
	} finally {
		await liveApp.dispose();
	}
	// ---- S2b: approval routes through a real HTTP surface -----------------
	// Non-production write fixture: the destination is this loopback sink, the
	// secret is a fixture value, nothing leaves the process.
	const writes: string[] = [];
	const writeSink = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			writes.push(await request.text());
			return Response.json({ accepted: true });
		},
	});
	const writeApp = await gatewayApp({
		GATEWAY_ORIGIN: origin,
		GATEWAY_OIDC_ISSUER: issuer,
		GATEWAY_OIDC_CLIENT: "fixture",
		GATEWAY_OIDC_SECRET: "fixture-secret",
		GATEWAY_AUTH_SECRET: config.secret,
		GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
		GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
		GATEWAY_OIDC_JWKS: config.jwksUri,
		GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
		OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
		GATEWAY_APPROVAL_KEY: Buffer.alloc(32, 7).toString("base64"),
		GATEWAY_WRITE_FIXTURE_ORG: "alpha",
		GATEWAY_WRITE_FIXTURE_CONNECTION: "write-fixture-1",
		GATEWAY_WRITE_FIXTURE_SINK: `http://127.0.0.1:${writeSink.port}`,
		GATEWAY_WRITE_FIXTURE_SECRET: "fixture-write-secret",
		GATEWAY_WRITE_FIXTURE_LOOPBACK: "1",
	});
	try {
		const send = (
			path: string,
			init: RequestInit & { cookie?: string } = {},
		) => {
			const { cookie, ...rest } = init;
			return writeApp.handler(
				new Request(`${origin}${path}`, {
					...rest,
					headers: {
						...(cookie ? { cookie } : {}),
						...(path.startsWith("/manage/") ? { origin } : {}),
						"content-type": "application/json",
						...(rest.headers as Record<string, string> | undefined),
					},
				}),
			);
		};
		const status = await (
			await send("/manage/status", { cookie: operatorCookie })
		).json();
		const create = status.mcpOperations.find(
			(entry: { integration: string }) => entry.integration === "write_fixture",
		);
		assert.ok(
			create,
			"the write fixture operation is listed to its org operator",
		);
		const mintAgent = async (actions: string[]) => {
			const minted = await send("/manage/agents", {
				method: "POST",
				cookie: operatorCookie,
				body: JSON.stringify({ actions }),
			});
			assert.equal(minted.status, 200, actions.join());
			const id = (await minted.json()).id;
			return { id, key: (await writeApp.store.issue("operator", id)).raw };
		};
		// A console session counts for its person too. Where nobody is known yet,
		// a body that never comes holds no place.
		{
			const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
			const held: Promise<Response>[] = [];
			const hold = async (path: string, init: Parameters<typeof send>[1]) => {
				const taken = Promise.withResolvers<void>();
				const response = send(path, {
					...init,
					method: "POST",
					body: new ReadableStream<Uint8Array>(
						{
							start: (c) => void bodies.push(c),
							pull: () => taken.resolve(),
						},
						{ highWaterMark: 0 },
					),
				});
				held.push(response);
				await Promise.race([
					taken.promise,
					response.then(({ status }) => {
						throw new Error(`${path} did not wait for its body: ${status}`);
					}),
				]);
			};
			const bearer = { authorization: `Bearer ${"a".repeat(43)}` };
			const refused = async (response: Response, error: string) => {
				assert.equal(response.status, 429);
				assert.equal(response.headers.get("retry-after"), "1");
				assert.deepEqual(await response.json(), { error });
			};
			try {
				for (let i = 0; i < 4; i++)
					await hold("/manage/agents", {
						// Another cookie beside the session makes it no other person.
						cookie: `${operatorCookie}; n=${i}`,
					});
				const denials = async () =>
					(
						await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='management.deny'`
					)[0].n;
				const denied = await denials();
				await refused(
					await send("/manage/status", { cookie: operatorCookie }),
					"caller_capacity",
				);
				assert.equal(await denials(), denied, "being full is no denial");
				const stalled = (path: string, headers: Record<string, string>) =>
					send(path, {
						method: "POST",
						headers,
						body: new ReadableStream<Uint8Array>({ pull() {} }),
					}).then(async (response) => {
						await response.text();
						return response.status;
					});
				for (let i = 0; i < 5; i++) {
					assert.equal(await stalled("/v1/approvals/x/decide", bearer), 401);
					assert.equal(await stalled("/api/auth/sign-out", { origin }), 200);
				}
				assert.equal(await stalled("/auth/login", { origin }), 200);
				// Two sign-ins at a time, so that a crowd leaves room for callers.
				assert.deepEqual(
					await Promise.all(
						[1, 2, 3].map(() => stalled("/api/auth/sign-out", { origin })),
					),
					[200, 200, 429],
				);
				const other = await send("/manage/status", { cookie: viewerCookie });
				assert.equal(other.status, 200, "another person's console");
				await other.text();
			} finally {
				for (const body of bodies) body.error(new Error("gone"));
				for (const response of await Promise.all(held)) await response.text();
			}
			// An agent is one caller, whichever of its credentials it sends.
			const agent = await mintAgent(["mcp:status"]);
			const second = (await writeApp.store.issue("operator", agent.id)).raw;
			try {
				// The decision route knows its caller before it reads the body.
				for (const [key, path] of [
					[agent.key, "/mcp"],
					[agent.key, "/v1/approvals/x/decide"],
					[second, "/mcp"],
					[second, "/mcp"],
				])
					await hold(path, { headers: { authorization: `Bearer ${key}` } });
				const third = (await writeApp.store.issue("operator", agent.id)).raw;
				for (const [path, body] of [
					["/mcp", "{}"],
					[
						"/v1/approvals/00000000-0000-4000-8000-000000000000/decide",
						JSON.stringify({ action: "cancel" }),
					],
				])
					await refused(
						await send(path, {
							method: "POST",
							headers: { authorization: `Bearer ${third}` },
							body,
						}),
						"caller_capacity",
					);
			} finally {
				for (const body of bodies.slice(4)) body.error(new Error("gone"));
				for (const response of await Promise.all(held.slice(4)))
					await response.text();
			}
			const back = await send("/manage/status", { cookie: operatorCookie });
			assert.equal(back.status, 200, "their places are free again");
			await back.text();
			pass("one-person-in-the-console-and-strangers-leave-room-for-others");
		}
		const plain = await mintAgent(["mcp:status", create.action]);
		const accepting = await mintAgent([
			"mcp:status",
			create.action,
			"approvals:accept",
		]);
		// Only a local operator holding `manage` mints approvals:accept.
		const refusedMint = await send("/manage/agents", {
			method: "POST",
			cookie: viewerCookie,
			body: JSON.stringify({ actions: ["mcp:status", "approvals:accept"] }),
		});
		assert.equal(refusedMint.status, 403);
		const session = async (key: string) => {
			const headers = {
				authorization: `Bearer ${key}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-11-25",
			};
			const opened = await send("/mcp", {
				method: "POST",
				headers,
				body: JSON.stringify(initPayload),
			});
			assert.equal(opened.status, 200);
			const id = opened.headers.get("mcp-session-id") ?? "";
			await opened.text();
			let n = 10;
			return async (params: unknown) =>
				(
					await send("/mcp", {
						method: "POST",
						headers: { ...headers, "mcp-session-id": id },
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: ++n,
							method: "tools/call",
							params,
						}),
					})
				).text();
		};
		const asPlain = await session(plain.key);
		const asAccepting = await session(accepting.key);
		const frozen = async (
			caller: typeof asPlain,
			note: string,
		): Promise<string> => {
			const text = await caller(
				metaCall("tools.write_fixture.create", { note }),
			);
			assert.match(text, /approval-required/);
			assert.doesNotMatch(text, /ApprovalNotEnabled/);
			const id = /requestId\\?":\\?"([0-9a-f-]{36})/.exec(text)?.[1];
			assert.ok(id, "approval-required carries a requestId");
			assert.match(text, /approvalUrl/);
			return id;
		};
		const resume = (caller: typeof asPlain, id: string) =>
			caller({ name: "resume", arguments: { requestId: id } });
		const decide = (path: string, init: RequestInit & { cookie?: string }) =>
			send(path, { method: "POST", ...init });
		const rows = async (id: string) =>
			(await owner`SELECT state FROM gw_tool_approval WHERE id=${id}`)[0]
				?.state;
		const unknownId = "00000000-0000-4000-8000-000000000000";

		// A gated call freezes: nothing reaches the sink before a decision.
		const first = await frozen(asPlain, "first-note");
		assert.equal(writes.length, 0, "the write is frozen, not sent");
		assert.equal(await rows(first), "pending");
		assert.match(await resume(asPlain, first), /pending/);
		assert.equal(writes.length, 0, "resume decides nothing");
		// Another caller's resume, an unknown id and a malformed one: one answer.
		const answers = [
			await resume(asAccepting, first),
			await resume(asAccepting, unknownId),
			await resume(asAccepting, "not-a-request-id"),
		].map((text) => (/unavailable[\s\S]*?not_found/.exec(text) ?? [text])[0]);
		assert.equal(new Set(answers).size, 1, answers.join(" | "));
		assert.match(answers[0], /not_found/);

		// Browser decision authority: signed-in, local, human, own org.
		const queue = await (
			await send("/manage/approvals", { cookie: operatorCookie })
		).json();
		const listed = queue.approvals.find((a: { id: string }) => a.id === first);
		assert.ok(listed, "the pending approval is in the operator's queue");
		assert.doesNotMatch(
			JSON.stringify(listed),
			/first-note/,
			"values are redacted",
		);
		for (const [who, cookie, expected] of [
			["anonymous", undefined, 401],
			["issuer-synced human", issuerCookie, 403],
			["other org's operator", betaCookie, 404],
		] as const) {
			const refused = await decide(`/manage/approvals/${first}/decide`, {
				cookie,
				body: JSON.stringify({ action: "accept" }),
			});
			assert.equal(refused.status, expected, who);
			await refused.text();
		}
		// The exact-Origin boundary is judged before the session is read.
		const noOrigin = await writeApp.handler(
			new Request(`${origin}/manage/approvals/${first}/decide`, {
				method: "POST",
				headers: { cookie: operatorCookie, "content-type": "application/json" },
				body: JSON.stringify({ action: "accept" }),
			}),
		);
		assert.equal(noOrigin.status, 403, "no Origin, no decision");
		await noOrigin.text();
		assert.equal(
			await rows(first),
			"pending",
			"refused decisions change nothing",
		);
		const bad = await decide(`/manage/approvals/${first}/decide`, {
			cookie: operatorCookie,
			body: JSON.stringify({ action: "accept", extra: true }),
		});
		assert.equal(bad.status, 400, "the body is exactly {action}");
		await bad.text();
		// A bearer on the browser route is not a credential there.
		const bearerOnManage = await decide(`/manage/approvals/${first}/decide`, {
			headers: { authorization: `Bearer ${accepting.key}` },
			body: JSON.stringify({ action: "accept" }),
		});
		assert.equal(bearerOnManage.status, 401);
		await bearerOnManage.text();
		const accepted = await decide(`/manage/approvals/${first}/decide`, {
			cookie: operatorCookie,
			body: JSON.stringify({ action: "accept" }),
		});
		assert.equal(accepted.status, 200);
		await accepted.text();
		assert.equal(await rows(first), "approved");
		assert.equal(writes.length, 0, "approval alone does not send");
		const completed = await resume(asPlain, first);
		assert.match(completed, /completed/);
		assert.match(completed, /accepted/);
		assert.deepEqual(writes, ['{"note":"first-note"}'], "exactly one send");
		assert.match(await resume(asPlain, first), /settled/);
		assert.equal(writes.length, 1, "resume again never sends again");
		pass("approvals-browser-decision-freezes-sends-once-and-settles");

		// Machine channel: an agent decides only its own request, only with the grant.
		const mine = await frozen(asAccepting, "machine-note");
		const notMine = await frozen(asPlain, "not-mine-note");
		const machine = (key: string, id: string, action: string) =>
			decide(`/v1/approvals/${id}/decide`, {
				headers: { authorization: `Bearer ${key}` },
				body: JSON.stringify({ action }),
			});
		for (const [label, response, expected] of [
			["no grant", await machine(plain.key, notMine, "accept"), 403],
			["not its own", await machine(accepting.key, notMine, "accept"), 404],
			["unknown id", await machine(accepting.key, unknownId, "accept"), 404],
			[
				"decline is never a machine action",
				await machine(accepting.key, mine, "decline"),
				400,
			],
		] as const) {
			assert.equal(response.status, expected, label);
			await response.text();
		}
		const cookieOnMachine = await decide(`/v1/approvals/${mine}/decide`, {
			cookie: operatorCookie,
			headers: { authorization: `Bearer ${accepting.key}` },
			body: JSON.stringify({ action: "accept" }),
		});
		assert.equal(cookieOnMachine.status, 400, "no cookie on the machine route");
		await cookieOnMachine.text();
		assert.equal(await rows(mine), "pending");
		assert.equal(await rows(notMine), "pending");
		const own = await machine(accepting.key, mine, "accept");
		assert.equal(own.status, 200);
		await own.text();
		assert.match(await resume(asAccepting, mine), /completed/);
		assert.equal(writes.length, 2);
		// Cancel: the requester may withdraw its own pending request.
		const cancelled = await machine(plain.key, notMine, "cancel");
		assert.equal(cancelled.status, 200);
		await cancelled.text();
		assert.match(await resume(asPlain, notMine), /cancelled/);
		assert.equal(writes.length, 2, "a cancelled request never sends");
		pass("approvals-machine-decision-own-pending-and-grant-only");

		// Hidden and unknown are indistinguishable: another org's real approval
		// answers a beta operator exactly as an id that never existed does, and
		// an unauthenticated caller gets one answer for both.
		const hidden = await send(`/manage/approvals/${first}`, {
			cookie: betaCookie,
		});
		const missing = await send(`/manage/approvals/${unknownId}`, {
			cookie: betaCookie,
		});
		assert.equal(hidden.status, 404);
		assert.equal(missing.status, 404);
		assert.equal(await hidden.text(), await missing.text());
		const anonHidden = await send(`/manage/approvals/${first}`);
		const anonMissing = await send(`/manage/approvals/${unknownId}`);
		assert.equal(anonHidden.status, 401);
		assert.equal(anonMissing.status, 401);
		assert.equal(await anonHidden.text(), await anonMissing.text());
		// R1-1: a malformed id answers exactly as a well-formed unknown one, in
		// status and in body, for a signed-in operator and for an anonymous
		// caller, on the detail route, the browser decision and the machine one.
		const sameAnswer = async (
			label: string,
			malformed: Response,
			unknown: Response,
		) => {
			const [m, u] = [await malformed.text(), await unknown.text()];
			assert.equal(malformed.status, unknown.status, `${label}: status`);
			assert.equal(m, u, `${label}: body`);
			return malformed.status;
		};
		assert.equal(
			await sameAnswer(
				"detail, signed in",
				await send("/manage/approvals/not-an-id", { cookie: operatorCookie }),
				await send(`/manage/approvals/${unknownId}`, {
					cookie: operatorCookie,
				}),
			),
			404,
		);
		assert.equal(
			await sameAnswer(
				"detail, anonymous",
				await send("/manage/approvals/not-an-id"),
				await send(`/manage/approvals/${unknownId}`),
			),
			401,
		);
		const browserDecide = (id: string, cookie?: string) =>
			decide(`/manage/approvals/${id}/decide`, {
				...(cookie ? { cookie } : {}),
				body: JSON.stringify({ action: "accept" }),
			});
		assert.equal(
			await sameAnswer(
				"browser decision, signed in",
				await browserDecide("not-an-id", operatorCookie),
				await browserDecide(unknownId, operatorCookie),
			),
			404,
		);
		await sameAnswer(
			"browser decision, anonymous",
			await browserDecide("not-an-id"),
			await browserDecide(unknownId),
		);
		assert.equal(
			await sameAnswer(
				"machine decision",
				await machine(accepting.key, "not-an-id", "accept"),
				await machine(accepting.key, unknownId, "accept"),
			),
			404,
		);
		assert.equal(
			await sameAnswer(
				"machine decision, no bearer",
				await decide("/v1/approvals/not-an-id/decide", {
					body: JSON.stringify({ action: "accept" }),
				}),
				await decide(`/v1/approvals/${unknownId}/decide`, {
					body: JSON.stringify({ action: "accept" }),
				}),
			),
			401,
		);
		pass("approvals-hidden-and-unknown-ids-answer-alike");

		// ---- S4: the same approval flow inside code mode (`execute`) -------
		const program = async (caller: typeof asPlain, code: string) =>
			toolReply(await caller({ name: "execute", arguments: { code } }));
		type Pending = {
			status: string;
			requestId: string;
			invocation: unknown;
			expiresAt: string;
			approvalUrl: string;
		};
		const approvalsFor = (actor: string) =>
			owner`SELECT id,state,run_id,dispatch_run_id FROM gw_tool_approval WHERE actor=${actor} ORDER BY created_at,id`;
		const statusRuns = async (actor: string) =>
			(
				await owner`SELECT count(*)::int AS n FROM gw_run WHERE actor=${actor} AND action='mcp:status'`
			)[0].n;
		// A run's terminal outcome is persisted in a later transaction.
		const outcomeOfRun = async (runId: string) => {
			for (let i = 0; i < 100; i++) {
				const [run] =
					await owner`SELECT action,outcome FROM gw_run WHERE id=${runId}`;
				if (run && run.outcome !== "running") return run;
				await Bun.sleep(20);
			}
			return (
				await owner`SELECT action,outcome FROM gw_run WHERE id=${runId}`
			)[0];
		};

		// read -> write: the write ends the program with the same pending
		// object `call` returns; nothing after it runs.
		const directPending = toolReply(
			await asPlain(metaCall("tools.write_fixture.create", { note: "direct" })),
		).structuredContent as Pending;
		const approvalsBefore = (await approvalsFor(plain.id)).length;
		const statusBefore = await statusRuns(plain.id);
		const sendsBefore = writes.length;
		const paused = await program(
			asPlain,
			`const me = await tools.stellarc.status({});
			console.log("before-write");
			await tools.write_fixture.create({ note: "code-note" });
			console.log("after-write");
			await tools.stellarc.status({});
			return { unreachable: me.org };`,
		);
		const pending = paused.structuredContent as Pending;
		assert.equal(paused.isError, undefined, "a pending write is not an error");
		assert.equal(pending.status, "approval-required");
		assert.match(pending.requestId, /^[0-9a-f-]{36}$/);
		assert.match(pending.approvalUrl, new RegExp(pending.requestId));
		assert.ok(pending.expiresAt, "the pending object carries its expiry");
		assert.deepEqual(
			Object.keys(pending).sort(),
			Object.keys(directPending).sort(),
			"code mode returns the same top-level shape as call",
		);
		assert.doesNotMatch(
			JSON.stringify(paused),
			/code-note|before-write|after-write|unreachable|execution/,
			"the program's own values and logs are not the result",
		);
		const afterPaused = await approvalsFor(plain.id);
		assert.equal(afterPaused.length, approvalsBefore + 1);
		const frozenRow = afterPaused.at(-1);
		assert.equal(
			frozenRow?.id,
			pending.requestId,
			"the requestId is preserved",
		);
		assert.equal(frozenRow?.state, "pending");
		assert.equal(frozenRow?.dispatch_run_id, null);
		assert.equal(writes.length, sendsBefore, "the write is frozen, not sent");
		assert.equal(
			await statusRuns(plain.id),
			statusBefore + 1,
			"only the read before the write ran: the program's tail did not",
		);
		const enqueueRun = await outcomeOfRun(frozenRow?.run_id);
		assert.deepEqual(
			[enqueueRun.action, enqueueRun.outcome],
			[create.action, "completed"],
			"the enqueue run carries the write's scope and holds no slot",
		);
		pass("codemode-write-returns-pending-and-skips-the-program-tail");

		// Two concurrent writes: one approval row, never a stranded second.
		const beforeRace = (await approvalsFor(plain.id)).length;
		const racedPending = (
			await program(
				asPlain,
				`await Promise.all([
					tools.write_fixture.create({ note: "race-a" }),
					tools.write_fixture.create({ note: "race-b" }),
				]);`,
			)
		).structuredContent as Pending;
		const afterRace = await approvalsFor(plain.id);
		assert.equal(afterRace.length, beforeRace + 1, "one write per program");
		assert.equal(afterRace.at(-1)?.id, racedPending.requestId);
		assert.equal(writes.length, sendsBefore);
		pass("codemode-concurrent-writes-enqueue-once");

		// A bare function never reaches the write, and fails closed.
		const beforeBare = (await approvalsFor(plain.id)).length;
		const bare = await program(
			asPlain,
			`async () => { await tools.write_fixture.create({ note: "bare" }); }`,
		);
		assert.equal(bare.isError, true);
		assert.match(
			JSON.stringify(bare.structuredContent),
			/program_is_a_function/,
		);
		assert.equal((await approvalsFor(plain.id)).length, beforeBare);
		pass("codemode-bare-function-with-a-write-fails-closed");

		// A caller without the write's grant cannot reach it from code mode.
		const bystander = await mintAgent(["mcp:status"]);
		const asBystander = await session(bystander.key);
		const ungranted = await program(
			asBystander,
			`let r = "ran"; try { await tools.write_fixture.create({ note: "x" }); } catch { r = "refused"; } return r;`,
		);
		assert.match(JSON.stringify(ungranted.structuredContent), /refused/);
		assert.equal((await approvalsFor(bystander.id)).length, 0);
		pass("codemode-write-needs-its-grant");

		// Decide, then race three resumes: one external effect, one dispatch
		// run, and the program that asked is never run again.
		const statusRunsBeforeResume = await statusRuns(plain.id);
		const acceptedForResume = await decide(
			`/manage/approvals/${pending.requestId}/decide`,
			{
				cookie: operatorCookie,
				body: JSON.stringify({ action: "accept" }),
			},
		);
		assert.equal(acceptedForResume.status, 200);
		await acceptedForResume.text();
		assert.equal(writes.length, sendsBefore, "approval alone does not send");
		const racedResumes = await Promise.all([
			resume(asPlain, pending.requestId),
			resume(asPlain, pending.requestId),
			resume(asPlain, pending.requestId),
		]);
		assert.equal(
			racedResumes.filter((text) => /completed/.test(text)).length,
			1,
			racedResumes.join(" | "),
		);
		for (const text of racedResumes.filter((text) => !/completed/.test(text)))
			assert.match(text, /busy|settled/);
		assert.deepEqual(
			writes.slice(sendsBefore),
			['{"note":"code-note"}'],
			"exactly one external effect",
		);
		const [settledRow] =
			await owner`SELECT state,run_id,dispatch_run_id FROM gw_tool_approval WHERE id=${pending.requestId}`;
		assert.equal(settledRow.state, "succeeded");
		assert.ok(settledRow.dispatch_run_id);
		assert.notEqual(settledRow.dispatch_run_id, settledRow.run_id);
		const dispatchRun = await outcomeOfRun(settledRow.dispatch_run_id);
		assert.deepEqual(
			[dispatchRun.action, dispatchRun.outcome],
			[create.action, "completed"],
		);
		assert.equal(
			await statusRuns(plain.id),
			statusRunsBeforeResume,
			"resume dispatches only the frozen write; the program is not resumed",
		);
		assert.equal(writes.length, sendsBefore + 1);
		pass("codemode-read-write-resume-one-effect-one-dispatch-run");

		// The approval row is committed but its requestId cannot be released
		// (live authority is gone before return): it is withdrawn, not stranded.
		const authorizeOriginal = writeApp.store.authorize;
		writeApp.store.authorize = async (...args) => {
			if (args[2] === create.action && args[6] === false)
				throw new Error("revoked");
			return authorizeOriginal(...args);
		};
		const beforeRevoked = (await approvalsFor(plain.id)).length;
		let revoked: Awaited<ReturnType<typeof program>>;
		try {
			revoked = await program(
				asPlain,
				`await tools.write_fixture.create({ note: "revoked-note" });`,
			);
		} finally {
			writeApp.store.authorize = authorizeOriginal;
		}
		assert.equal(
			revoked.isError,
			true,
			"a write after grant revocation is refused",
		);
		assert.match(JSON.stringify(revoked), /Tool denied or unavailable/);
		const afterRevoked = await approvalsFor(plain.id);
		assert.equal(afterRevoked.length, beforeRevoked + 1);
		const withdrawn = afterRevoked.at(-1);
		assert.doesNotMatch(
			JSON.stringify(revoked),
			new RegExp(String(withdrawn?.id)),
			"the unreleased requestId is not in the reply",
		);
		assert.equal(
			withdrawn?.state,
			"cancelled",
			"the stranded row is withdrawn",
		);
		assert.match(await resume(asPlain, withdrawn?.id), /cancelled/);
		assert.equal(
			writes.length,
			sendsBefore + 1,
			"a withdrawn write never sends",
		);
		pass("codemode-unreleasable-pending-is-withdrawn-not-stranded");

		// PR479-R1-2 proper fix: the compensating withdrawal is internal, so a
		// delegated row (actor != subject, delegation present) does not wait for
		// the TTL. The production surface still hides operation grants from
		// delegated callers; this fixture invokes the same MCP/code-mode write
		// pipeline directly to pin compensation for the delegation shape.
		const delegatedFixture = configuredWriteFixture({
			GATEWAY_WRITE_FIXTURE_ORG: "alpha",
			GATEWAY_WRITE_FIXTURE_CONNECTION: "write-fixture-1",
			GATEWAY_WRITE_FIXTURE_SINK: `http://127.0.0.1:${writeSink.port}`,
			GATEWAY_WRITE_FIXTURE_SECRET: "fixture-write-secret",
			GATEWAY_WRITE_FIXTURE_LOOPBACK: "1",
		});
		assert.ok(delegatedFixture, "delegated write fixture configured");
		const delegatedOperation = delegatedFixture.operations[0];
		assert.ok(delegatedOperation, "delegated write operation exists");
		assert.equal(delegatedOperation.scope, create.action);
		const internalApprovals = createToolApprovals(
			writeApp.store,
			new Uint8Array(Buffer.alloc(32, 7)),
			{
				maxPayloadBytes: 8192,
				maxProjectionBytes: 4096,
				maxPendingPerOrg: 64,
				claimLeaseSeconds: 30,
			},
		);
		const internalWrite = approvedWrite(writeApp.store, internalApprovals, {
			org: delegatedFixture.org,
			scope: delegatedOperation.scope,
			connection: "write-fixture-1",
			name: delegatedOperation.key,
			plan: delegatedOperation.plan,
			resolveCredential: delegatedFixture.resolveCredential,
			finalize: (data) => publicOutput(delegatedOperation, data),
		});
		const internalGateway = mcpGateway(
			origin,
			Layer.empty,
			Effect.runSync(Layer.makeMemoMap),
			delegatedFixture,
			"LOCAL FIXTURE ONLY",
			{
				writes: new Map([[delegatedOperation.key, internalWrite]]),
				approvals: internalApprovals,
				approvalUrl: (requestId) => `${origin}/#approvals/${requestId}`,
			},
		);
		let operatorPermissionsRestore: string[] | undefined;
		try {
			const [operatorRow] =
				await owner`SELECT permissions FROM gw_principal WHERE id='operator'`;
			operatorPermissionsRestore = operatorRow.permissions as string[];
			const operatorPermissions = [
				...new Set([...operatorPermissionsRestore, delegatedOperation.scope]),
			];
			await owner`UPDATE gw_principal SET permissions=${owner.json(operatorPermissions)} WHERE id='operator'`;
			const delegatedAgent = await writeApp.store.createAgent("operator", [
				"mcp:status",
				delegatedOperation.scope,
			]);
			const delegatedCredential = await writeApp.store.issue(
				"operator",
				delegatedAgent,
			);
			// store.delegate() only mints mcp:status/llm:stream delegations (and the
			// production surface hides operations from delegated callers), so the
			// delegation-shaped row this compensation must survive is seeded
			// directly. The internal withdrawal may not depend on that shape.
			const delegation = crypto.randomUUID();
			await owner`INSERT INTO gw_delegation(id,org,actor,subject,audience,resource,actions,expires_at,remaining,depth) VALUES (${delegation},'alpha',${delegatedAgent},'operator','stellarc-gateway','gateway',${owner.json(["mcp:status", delegatedOperation.scope])},clock_timestamp()+interval '60 seconds',4,1)`;
			const delegatedIdentity = await writeApp.store.authorize(
				delegatedCredential.raw,
				"alpha",
				"mcp:status",
				crypto.randomUUID(),
				"",
				delegation,
				false,
			);
			assert.equal(delegatedIdentity.principal.id, delegatedAgent);
			assert.equal(delegatedIdentity.subject, "operator");
			let postCommitRechecks = 0;
			const delegatedRequestId = crypto.randomUUID();
			const delegatedSignal = new AbortController().signal;
			const delegatedInvocation = {
				credential: async () => delegatedCredential.raw,
				trace: "delegated-compensation-trace",
				authorize: async (scope = "mcp:status") =>
					writeApp.store.authorize(
						delegatedCredential.raw,
						"alpha",
						scope,
						delegatedRequestId,
						"delegated-compensation-trace",
						delegation,
						true,
					),
				recheck: async (_scope: string) => {
					postCommitRechecks++;
					throw new Error("forced post-commit scope recheck failure");
				},
				canReadOperation: (scope: string) => scope === delegatedOperation.scope,
				finish: (id: string, outcome: "completed" | "failed" | "cancelled") =>
					writeApp.store.finish(id, outcome),
				signal: delegatedSignal,
				requestId: delegatedRequestId,
				caller: `principal:${delegatedIdentity.principal.id}`,
				actor: delegatedIdentity.principal.id,
				subject: delegatedIdentity.subject,
				org: "alpha",
				delegation,
			};
			const statelessMeta = {
				"io.modelcontextprotocol/protocolVersion": "2026-07-28",
				"io.modelcontextprotocol/clientCapabilities": {},
			};
			const sendsBeforeDelegated = writes.length;
			const response = await internalGateway.handler(
				new Request(`${origin}/mcp`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
						"mcp-protocol-version": "2026-07-28",
						"mcp-method": "tools/call",
						"mcp-name": "execute",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 77,
						method: "tools/call",
						params: {
							name: "execute",
							arguments: {
								code: `await tools.write_fixture.create({ note: "delegated-compensation" });`,
							},
							_meta: statelessMeta,
						},
					}),
				}),
				delegatedInvocation,
			);
			assert.equal(response.status, 200);
			const compensated = toolReply(await response.text());
			assert.equal(
				compensated.isError,
				true,
				"the forced post-commit failure does not release the requestId",
			);
			assert.equal(
				postCommitRechecks,
				1,
				"the fixture really forced the post-commit scope recheck",
			);
			const [delegatedRow] =
				await owner`SELECT id,state,actor,subject,delegation FROM gw_tool_approval WHERE actor=${delegatedAgent} ORDER BY created_at DESC LIMIT 1`;
			assert.ok(delegatedRow, "the delegated write committed an approval row");
			assert.equal(
				delegatedRow.delegation,
				delegation,
				"the write really is delegated",
			);
			assert.notEqual(
				delegatedRow.actor,
				delegatedRow.subject,
				"the delegated row has actor != subject",
			);
			assert.equal(
				delegatedRow.state,
				"cancelled",
				"a delegated unreleased row is withdrawn immediately",
			);
			assert.doesNotMatch(
				JSON.stringify(compensated),
				new RegExp(String(delegatedRow.id)),
				"the unreleased delegated requestId is not in the reply",
			);
			const machineCancelAudit =
				await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.cancel' AND payload->>'approval'=${delegatedRow.id}`;
			assert.equal(
				machineCancelAudit.length,
				1,
				"the machine-cancel audit row is visible immediately",
			);
			assert.equal(
				machineCancelAudit[0].payload.channel,
				"machine",
				"the withdrawal audit is a machine-channel cancel",
			);
			assert.equal(
				machineCancelAudit[0].payload.deciderKind,
				"system",
				"the withdrawal audit names the gateway as the decider",
			);
			assert.equal(
				machineCancelAudit[0].payload.internal,
				"true",
				"the withdrawal audit is marked internal",
			);
			assert.equal(
				writes.length,
				sendsBeforeDelegated,
				"a withdrawn delegated write never sends",
			);
			// PR481-R1-2: a pending envelope that fails validation must never
			// strand its committed row. A malformed approval origin (host
			// misconfiguration) is the reachable trigger: the envelope check
			// refuses BEFORE release and the internal systemCancel withdraws
			// the row immediately.
			const badOrigin = "http://[::1";
			const badApprovals = createToolApprovals(
				writeApp.store,
				new Uint8Array(Buffer.alloc(32, 7)),
				{
					maxPayloadBytes: 8192,
					maxProjectionBytes: 4096,
					maxPendingPerOrg: 64,
					claimLeaseSeconds: 30,
				},
			);
			const badWrite = approvedWrite(writeApp.store, badApprovals, {
				org: delegatedFixture.org,
				scope: delegatedOperation.scope,
				connection: "write-fixture-1",
				name: delegatedOperation.key,
				plan: delegatedOperation.plan,
				resolveCredential: delegatedFixture.resolveCredential,
				finalize: (data) => publicOutput(delegatedOperation, data),
			});
			const badGateway = mcpGateway(
				badOrigin,
				Layer.empty,
				Effect.runSync(Layer.makeMemoMap),
				delegatedFixture,
				"LOCAL FIXTURE ONLY",
				{
					writes: new Map([[delegatedOperation.key, badWrite]]),
					approvals: badApprovals,
					approvalUrl: (requestId: string) =>
						`${badOrigin}/#approvals/${requestId}`,
				},
			);
			const badRequestId = crypto.randomUUID();
			const [beforeBad] =
				await owner`SELECT count(*)::int AS n FROM gw_tool_approval WHERE actor=${delegatedAgent}`;
			try {
				const badResponse = await badGateway.handler(
					new Request(`${origin}/mcp`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							accept: "application/json, text/event-stream",
							"mcp-protocol-version": "2026-07-28",
							"mcp-method": "tools/call",
							"mcp-name": "execute",
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 78,
							method: "tools/call",
							params: {
								name: "execute",
								arguments: {
									code: `await tools.write_fixture.create({ note: "invalid-pending-origin" });`,
								},
								_meta: statelessMeta,
							},
						}),
					}),
					{
						...delegatedInvocation,
						trace: "invalid-pending-trace",
						recheck: async () => {},
						requestId: badRequestId,
					},
				);
				assert.equal(badResponse.status, 200);
				const badReply = toolReply(await badResponse.text());
				assert.equal(
					badReply.isError,
					true,
					"an unvalidatable pending becomes a tool failure",
				);
				assert.doesNotMatch(
					JSON.stringify(badReply),
					/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
					"no requestId is released when the envelope fails",
				);
				const [badRow] =
					await owner`SELECT id,state FROM gw_tool_approval WHERE actor=${delegatedAgent} ORDER BY created_at DESC LIMIT 1`;
				const [afterBad] =
					await owner`SELECT count(*)::int AS n FROM gw_tool_approval WHERE actor=${delegatedAgent}`;
				assert.equal(
					afterBad.n,
					beforeBad.n + 1,
					"the invalid-pending write committed its own approval row",
				);
				assert.ok(badRow, "the invalid-pending write committed a row");
				assert.equal(
					badRow.state,
					"cancelled",
					"a row whose envelope cannot be released is withdrawn immediately, not left for the TTL",
				);
				const badAudit =
					await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.cancel' AND payload->>'approval'=${badRow.id}`;
				assert.equal(
					badAudit.length,
					1,
					"the invalid-pending withdrawal is audited",
				);
				pass("codemode-invalid-pending-envelope-withdraws-its-row");
			} finally {
				await badGateway.dispose();
			}
			pass("codemode-delegated-unreleasable-pending-is-withdrawn-immediately");
		} finally {
			if (operatorPermissionsRestore)
				await owner`UPDATE gw_principal SET permissions=${owner.json(operatorPermissionsRestore)} WHERE id='operator'`;
			await internalGateway.dispose();
		}
	} finally {
		await writeApp.dispose();
		writeSink.stop(true);
	}
	pass("manage-operation-grants-gated-and-route-mint-reads-domains");
	pass("status-and-console-truthful-across-provider-and-mounted-tools");
	console.log(
		JSON.stringify({ checks, realOidc: false, provider: "LOCAL FIXTURE ONLY" }),
	);
} finally {
	server.stop(true);
	await app.dispose();
	sink.stop(true);
	await owner.end();
}
