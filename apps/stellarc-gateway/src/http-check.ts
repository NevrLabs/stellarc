import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createConnection } from "node:net";
import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import postgres from "postgres";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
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
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO gateway_runtime`;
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
			const responses = Array.from(
				{ length: 8 },
				(_, n) =>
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
							if (text.includes("\r\n\r\n")) resolve(text);
						});
						socket.on("connect", () =>
							socket.write(
								`POST ${n < 4 ? "/api/auth/sign-out" : "/orgs/alpha/v1/chat/completions"} HTTP/1.1\r\nHost: gateway.invalid\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${raw.raw}\r\nContent-Type: application/json\r\nContent-Length: 10000\r\nConnection: close\r\n\r\n{`,
							),
						);
					}),
			);
			const result = await Promise.all(responses);
			assert.ok(
				result.every((text) => /^HTTP\/1\.1 408 /.test(text)),
				"all slow auth and LLM bodies must hit server deadline",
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
		assert.equal(liveManageJson.mcp, "skills, search, describe, call, execute, resume");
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
