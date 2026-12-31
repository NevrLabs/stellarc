import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { getMigrations } from "better-auth/db/migration";
import { Effect, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Pool } from "pg";
import postgres, { type Row } from "postgres";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	type AdmissionTransaction,
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { modelShares } from "../../llmgw/src/model-shares";
import { validateRoutes } from "../../llmgw/src/provider-routing";
import { configuredIntegration } from "../../toolgw/src/integrations";
import { gatewayApp } from "./main";

const origin = "https://gateway.invalid";
const issuer = "https://issuer.invalid";
const endpoint = "https://provider.invalid/v1/chat/completions";
const alias = "glm";
const upstreamModel = "glm-5.3";
const secret = "only-the-intercepted-provider-may-see-this";
const ownerDsn = process.env.SPIKE_OWNER_DSN;
const runtimeDsn = process.env.SPIKE_RUNTIME_DSN;
assert.ok(ownerDsn && runtimeDsn, "disposable owner/runtime DSNs required");
const runtimeUrl = new URL(runtimeDsn);
const runtimeRole = decodeURIComponent(runtimeUrl.username);
const runtimePassword = decodeURIComponent(runtimeUrl.password);
assert.match(runtimeRole, /^[A-Za-z_][A-Za-z0-9_]*$/);
const quotedRuntimeRole = `"${runtimeRole.replaceAll('"', '""')}"`;
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const owner = postgres(ownerDsn, { max: 3, onnotice: () => {} });
await owner.unsafe(gatewaySchema);
await bindIdentity(owner, issuer, "fixture", true);
const authPool = new Pool({ connectionString: ownerDsn, max: 2 });
const authConfig = {
	origin,
	issuer,
	clientId: "fixture",
	clientSecret: "fixture-secret",
	secret: "fixture-secret-long-enough-for-library-checks",
	database: authPool,
	authorizationEndpoint: `${issuer}/authorize`,
	tokenEndpoint: `${issuer}/token`,
	jwksUri: `${issuer}/keys`,
	audit: gatewayStore(owner).securityEvent,
	approved: gatewayStore(owner).human,
};
await (
	await getMigrations(gatewayAuth(authConfig).auth.options)
).runMigrations();
await authPool.end();
const store = gatewayStore(owner);
await store.bootstrap("operator", "alpha-operator", "alpha");
await store.bootstrap("other-operator", "beta-operator", "beta");
await owner.unsafe(
	`CREATE ROLE ${quotedRuntimeRole} LOGIN PASSWORD ${sqlString(runtimePassword)}`,
);
await owner.unsafe(`GRANT USAGE ON SCHEMA public TO ${quotedRuntimeRole}`);
await owner.unsafe(
	`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO ${quotedRuntimeRole}`,
);
await owner.unsafe(
	`GRANT SELECT ON gw_installation,gw_identity_binding TO ${quotedRuntimeRole}`,
);
await owner.unsafe(`GRANT SELECT,INSERT ON gw_audit TO ${quotedRuntimeRole}`);
await owner.unsafe(
	`GRANT SELECT,INSERT,UPDATE,DELETE ON "user",account,session,verification TO ${quotedRuntimeRole}`,
);
await owner.begin(async (tx) => {
	await tx`CREATE TABLE IF NOT EXISTS gw_model_share (
		id uuid PRIMARY KEY, org text NOT NULL,
		principal text NOT NULL REFERENCES gw_principal(id),
		connection text NOT NULL, expires_at timestamptz NOT NULL,
		remaining integer NOT NULL CHECK (remaining >= 0),
		revoked boolean NOT NULL DEFAULT false,
		issued_by text NOT NULL REFERENCES gw_principal(id)
	)`;
	await tx`CREATE UNIQUE INDEX IF NOT EXISTS gw_model_share_current
		ON gw_model_share(org,principal,connection) WHERE NOT revoked`;
	await tx.unsafe(
		`GRANT SELECT,INSERT,UPDATE (remaining,revoked) ON gw_model_share TO ${quotedRuntimeRole}`,
	);
});
const sink = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: () => Response.json({}),
});
const resendSecret = "only-the-intercepted-resend-may-see-this";
let toolSends = 0;
const resendResponse = (name = "test.invalid") =>
	Response.json({
		object: "list",
		data: [{ id: "domain-fixture", name, ignored: "not public" }],
	});
let resendUpstream: () => Response | Promise<Response> = resendResponse;
const originalFetch = globalThis.fetch;
let app: Awaited<ReturnType<typeof gatewayApp>> | undefined;
let sends = 0;
const sse = 'data: {"choices":[]}\n\ndata: [DONE]\n\n';
let upstream = () =>
	new Response(sse, { headers: { "content-type": "text/event-stream" } });
globalThis.fetch = ((input, init) => {
	if (String(input).startsWith(`http://127.0.0.1:${sink.port}/`))
		return originalFetch(input, init);
	if (String(input) === "https://api.resend.com/domains") {
		toolSends++;
		assert.equal(init?.method, "GET");
		assert.ok(
			new Headers(init?.headers).get("authorization") ===
				`Bearer ${resendSecret}`,
		);
		return Promise.resolve(resendUpstream());
	}
	assert.equal(String(input), endpoint, "non-fixture destination");
	assert.ok(
		new Headers(init?.headers).get("authorization") === `Bearer ${secret}`,
	);
	assert.equal(init?.redirect, "error");
	assert.equal(JSON.parse(String(init?.body)).model, upstreamModel);
	sends++;
	return Promise.resolve(upstream());
}) as typeof fetch;

try {
	await assert.rejects(
		gatewayApp({
			GATEWAY_ORIGIN: origin,
			GATEWAY_OIDC_ISSUER: issuer,
			GATEWAY_PROVIDER_URL: endpoint,
			GATEWAY_ENABLE_LIVE: "approved",
		}),
		{ message: "Invalid model share configuration" },
	);
	await assert.rejects(
		gatewayApp({
			GATEWAY_ORIGIN: origin,
			GATEWAY_OIDC_ISSUER: issuer,
			GATEWAY_PROVIDER_URL: endpoint,
			GATEWAY_PROVIDER_MODEL: "glm-5.3",
			GATEWAY_ENABLE_LIVE: "approved",
			GATEWAY_MODEL_SHARE_CONNECTION: "alpha-pool",
			GATEWAY_MODEL_SHARE_ORG: "alpha",
		}),
		{ message: "Invalid model share configuration" },
	);
	console.log("PASS configured-model-missing-secret-rejected-before-database");
	const env = {
		GATEWAY_ORIGIN: origin,
		GATEWAY_OIDC_ISSUER: issuer,
		GATEWAY_OIDC_CLIENT: "fixture",
		GATEWAY_OIDC_SECRET: "fixture-secret",
		GATEWAY_AUTH_SECRET: authConfig.secret,
		GATEWAY_OIDC_AUTHORIZE: `${issuer}/authorize`,
		GATEWAY_OIDC_TOKEN: `${issuer}/token`,
		GATEWAY_OIDC_JWKS: `${issuer}/keys`,
		GATEWAY_DATABASE_URL: runtimeDsn,
		OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
		GATEWAY_PROVIDER_URL: endpoint,
		GATEWAY_PROVIDER_MODEL: upstreamModel,
		GATEWAY_MODEL_ALIAS: alias,
		GATEWAY_PROVIDER_SECRET: secret,
		GATEWAY_ENABLE_LIVE: "approved",
		GATEWAY_MODEL_SHARE_CONNECTION: "alpha-pool",
		GATEWAY_MODEL_SHARE_ORG: "alpha",
		GATEWAY_RESEND_ORG: "alpha",
		GATEWAY_RESEND_CONNECTION: "fixture-project",
		GATEWAY_RESEND_SECRET: resendSecret,
	};
	const gateway = await gatewayApp(env);
	app = gateway;
	const agent = async (op = "operator", actions = ["llm:stream"]) => {
		const id = await store.createAgent(op, actions);
		return { ...(await store.issue(op, id)), principal: id };
	};
	const a = await agent();
	const b = await agent();
	const unshared = await agent();
	const foreign = await agent("other-operator");
	const expired = await agent();
	const revoked = await agent();
	const exhausted = await agent();
	type Key = { raw: string };
	const request = (
		key: Key,
		path: string,
		payload?: unknown,
		more: HeadersInit = {},
	) => {
		const headers = new Headers(more);
		headers.set("authorization", `Bearer ${key.raw}`);
		headers.set("content-type", "application/json");
		return gateway.handler(
			new Request(origin + path, {
				headers,
				...(payload === undefined
					? {}
					: { method: "POST", body: JSON.stringify(payload) }),
			}),
		);
	};
	const chat = (key: Key, headers?: HeadersInit) =>
		request(
			key,
			"/v1/chat/completions",
			{ stream: true, model: alias, messages: [] },
			headers,
		);
	const catalog = async (key: Key, headers?: HeadersInit) => {
		const r = await request(key, "/v1/models", undefined, headers);
		assert.equal(r.status, 200);
		return (await r.json()).data.map((x: { id: string }) => x.id);
	};
	assert.deepEqual(
		await catalog(unshared),
		[],
		"unshared but llm:stream actor must not see configured alias",
	);
	const policy = gateway.modelShares;
	assert.ok(policy, "share policy configured");
	const serving = postgres(runtimeDsn, { max: 1 });
	try {
		await assert.rejects(
			serving`ALTER TABLE gw_model_share ADD COLUMN forbidden text`.execute(),
			{ code: "42501" },
		);
		await assert.rejects(
			serving`UPDATE gw_model_share SET connection='other' WHERE false`.execute(),
			{ code: "42501" },
		);
	} finally {
		await serving.end();
	}
	const seed = async (
		org: string,
		principal: string,
		remaining: number,
		state = "active",
		connection = policy.connection,
	) => {
		const id = crypto.randomUUID();
		await owner`INSERT INTO gw_model_share (id,org,principal,connection,expires_at,remaining,revoked,issued_by)
			VALUES (${id},${org},${principal},${connection},clock_timestamp() + ${state === "expired" ? -1 : 60} * interval '1 second',${remaining},${state === "revoked"},'operator')`;
		return id;
	};
	const count = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n;
	const remaining = async (id: string) =>
		(await owner`SELECT remaining FROM gw_model_share WHERE id=${id}`)[0]
			.remaining;
	const deny = async (r: Response, reason: string, status = 403) => {
		const text = await r.text();
		assert.equal(r.status, status, reason);
		assert.match(text, new RegExp(reason));
	};
	// Two shares that would do but for one thing: the route, or the org.
	const elsewhere = await seed("alpha", unshared.principal, 1, "active", "x");
	await seed("beta", unshared.principal, 1);
	const issuerHuman = () =>
		gateway.store.admissionTransaction((_tx, run) =>
			policy.check(run, {
				id: "somebody",
				kind: "human",
				org: "alpha",
				permissions: ["llm:stream"],
				origin: "stellarc-auth",
			}),
		);
	assert.equal(await issuerHuman(), false);
	const shareA = await policy.issue("operator", a.principal, 60, 2);
	assert.equal(await issuerHuman(), true);
	const shareB = await policy.issue("operator", b.principal, 60, 1);
	const beta = await seed("beta", foreign.principal, 1);
	const subject = await seed("alpha", "operator", 1);
	await seed("alpha", expired.principal, 1, "expired");
	await seed("alpha", revoked.principal, 1, "revoked");
	await seed("alpha", exhausted.principal, 0);
	for (const share of [elsewhere, beta])
		await assert.rejects(policy.revoke("operator", share), {
			reason: "model_share_not_found",
		});
	const delegation = await store.delegate("operator", unshared.principal, {
		actions: ["llm:stream"],
		resource: "gateway",
		ttl: 60,
		calls: 5,
	});
	const delegated = { "x-stellarc-delegation": delegation };
	assert.equal(
		(
			await owner`SELECT count(*)::int AS n FROM gw_model_share WHERE id IN (${beta},${subject}) AND expires_at>clock_timestamp() AND NOT revoked AND remaining>0`
		)[0].n,
		2,
	);
	await assert.rejects(policy.issue("operator", foreign.principal, 60, 1), {
		reason: "share_scope_denied",
	});
	const before = await count();
	assert.deepEqual(
		await catalog(a),
		[alias],
		"catalog must expose the configured client alias, not the provider model",
	);
	const wrongModel = await request(a, "/v1/chat/completions", {
		stream: true,
		model: upstreamModel,
		messages: [],
	});
	assert.equal(
		wrongModel.status,
		400,
		"upstream model name is not a client alias",
	);
	await wrongModel.text();
	assert.equal(await remaining(shareA), 2);
	for (const key of [unshared, foreign, expired, revoked, exhausted]) {
		assert.deepEqual(await catalog(key), []);
		await deny(await chat(key), "model_share_denied");
	}
	assert.deepEqual(await catalog(unshared, delegated), []);
	await deny(await chat(unshared, delegated), "model_share_denied");
	assert.equal(await count(), before);
	assert.equal(sends, 0);
	const malformed = await request(a, "/v1/chat/completions", {
		stream: true,
		model: alias,
	});
	assert.equal(malformed.status, 400);
	assert.equal(await remaining(shareA), 2);
	assert.equal(await count(), before);
	assert.equal(sends, 0);
	for (const [key, share, calls] of [
		[a, shareA, 2],
		[b, shareB, 1],
	] as const) {
		assert.deepEqual(await catalog(key), [alias]);
		assert.equal(await remaining(share), calls);
		const r = await chat(key);
		assert.equal(r.status, 200);
		// The terminal transition updates gw_run in a later transaction.
		assert.equal(await remaining(share), calls - 1);
		const [row] =
			await owner`SELECT a.payload, s.xmin = a.xmin AND a.xmin = run.xmin AS atomic
				FROM gw_audit a JOIN gw_run run ON a.payload->>'run'=run.id::text
				JOIN gw_model_share s ON s.id=${share}
				WHERE a.kind='call.admit' AND a.actor=${key.principal} AND run.id=${r.headers.get("x-stellarc-run-id")}`;
		assert.equal(row.atomic, true);
		assert.equal(row.payload.share, share);
		assert.equal(row.payload.connection, policy.connection);
		assert.equal(row.payload.alias, alias);
		assert.ok(!JSON.stringify(row).includes(secret));
		assert.match(await r.text(), /\[DONE\]/);
	}
	assert.equal(sends, 2);
	console.log("PASS share-scope-catalog-and-attribution");

	const beforeRace = await count();
	const beforeRaceSends = sends;
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	const blocker = store.transaction(async () => {
		locked.resolve();
		await unlock.promise;
	});
	await locked.promise;
	const contenders = [chat(a), chat(a)];
	try {
		const deadline = performance.now() + 1200;
		for (;;) {
			const [{ n }] =
				await owner`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE l.locktype='advisory' AND l.objid=719324821 AND NOT l.granted AND a.usename=${runtimeRole}`;
			if (n >= 2) break;
			assert.ok(
				performance.now() < deadline,
				"two lock contenders not observed",
			);
			await Bun.sleep(10);
		}
	} finally {
		unlock.resolve();
		await blocker;
	}
	const raced = await Promise.all(contenders);
	assert.deepEqual(raced.map((r) => r.status).sort(), [200, 403]);
	for (const r of raced) {
		if (r.ok) assert.match(await r.text(), /\[DONE\]/);
		else await deny(r, "model_share_denied");
	}
	assert.equal(await count(), beforeRace + 1);
	assert.equal(sends, beforeRaceSends + 1);
	assert.equal(await remaining(shareA), 0);

	const next = await policy.issue("operator", a.principal, 60, 1);
	for (const privilege of [
		"UPDATE (remaining) ON gw_model_share",
		"INSERT ON gw_audit",
		"INSERT ON gw_run",
	]) {
		await owner.unsafe(`REVOKE ${privilege} FROM ${quotedRuntimeRole}`);
		try {
			const runs = await count();
			const sent: number = sends;
			const [auditBefore] =
				await owner`SELECT seq::text FROM gw_audit_state WHERE org='alpha'`;
			await deny(await chat(a), "unavailable", 503);
			assert.equal(await count(), runs, privilege);
			assert.equal(await remaining(next), 1, privilege);
			assert.equal(sends, sent, privilege);
			const [auditAfter] =
				await owner`SELECT seq::text FROM gw_audit_state WHERE org='alpha'`;
			assert.deepEqual(auditAfter, auditBefore, privilege);
		} finally {
			await owner.unsafe(`GRANT ${privilege} TO ${quotedRuntimeRole}`);
		}
	}
	console.log("PASS last-call-winner-and-share-audit-run-rollback");

	const reached = Promise.withResolvers<void>();
	let ctl!: ReadableStreamDefaultController<Uint8Array>;
	let cancelled = false;
	upstream = () =>
		new Response(
			new ReadableStream<Uint8Array>(
				{
					start(c) {
						ctl = c;
					},
					pull() {
						reached.resolve();
					},
					cancel() {
						cancelled = true;
					},
				},
				{ highWaterMark: 0 },
			),
			{ headers: { "content-type": "text/event-stream" } },
		);
	const live = await chat(a);
	assert.equal(live.status, 200);
	assert.ok(live.body);
	const read = live.body.getReader().read();
	void read.catch(() => {});
	await reached.promise;
	await policy.revoke("operator", next);
	await policy.issue("operator", a.principal, 60, 1);
	ctl.enqueue(new TextEncoder().encode(sse));
	const revocationFrame = await read;
	assert.equal(revocationFrame.done, false);
	assert.equal(
		new TextDecoder().decode(revocationFrame.value),
		'data: {"error":{"type":"permission_error","message":"model_share_denied"}}\n\n',
	);
	assert.ok(cancelled);
	const tool = await agent("operator", ["mcp:status"]);
	const init = {
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "share-fixture", version: "1" },
		},
	};
	const rpc = {
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": "2025-11-25",
	};
	await deny(await request(a, "/mcp", init, rpc), "scope_denied");
	const initialized = await request(tool, "/mcp", init, rpc);
	assert.equal(initialized.status, 200);
	const session = initialized.headers.get("mcp-session-id");
	assert.ok(session);
	await initialized.text();
	const called = await request(
		tool,
		"/mcp",
		{
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "call",
				arguments: { calls: { path: "tools.stellarc.status", input: {} } },
			},
		},
		{ ...rpc, "mcp-session-id": session },
	);
	assert.equal(called.status, 200);
	assert.match(await called.text(), /configured-not-canary-verified/);
	console.log("PASS pending-read-revocation-regrant-and-tool-isolation");

	const authorize = gateway.store.authorize;
	const finish = gateway.store.finish;
	const admitted = Promise.withResolvers<void>();
	const dispatch = Promise.withResolvers<void>();
	const beforeDispatch = await policy.issue("operator", a.principal, 60, 1);
	gateway.store.authorize = async (...args) => {
		const decision = await authorize(...args);
		if (decision.modelShare?.share === beforeDispatch) {
			admitted.resolve();
			await dispatch.promise;
		}
		return decision;
	};
	const sentBeforeDispatch = sends;
	const pendingDispatch = chat(a);
	try {
		await admitted.promise;
		await policy.revoke("operator", beforeDispatch);
	} finally {
		dispatch.resolve();
		gateway.store.authorize = authorize;
	}
	await deny(await pendingDispatch, "model_share_denied");
	assert.equal(sends, sentBeforeDispatch);
	assert.equal(await remaining(beforeDispatch), 0);

	const beforeFinish = await policy.issue("operator", a.principal, 60, 1);
	upstream = () =>
		new Response(sse, { headers: { "content-type": "text/event-stream" } });
	const finalizing = Promise.withResolvers<void>();
	const finalize = Promise.withResolvers<void>();
	gateway.store.finish = async (id, outcome) => {
		if (outcome === "completed") {
			finalizing.resolve();
			await finalize.promise;
		}
		await finish(id, outcome);
	};
	const terminalResponse = await chat(a);
	assert.equal(terminalResponse.status, 200);
	const terminal = terminalResponse.text();
	void terminal.catch(() => {});
	try {
		await finalizing.promise;
		await policy.revoke("operator", beforeFinish);
	} finally {
		finalize.resolve();
		gateway.store.finish = finish;
	}
	assert.equal(
		await terminal,
		'data: {"error":{"type":"permission_error","message":"model_share_denied"}}\n\n',
	);
	assert.equal(
		(
			await owner`SELECT outcome FROM gw_run WHERE id=${terminalResponse.headers.get("x-stellarc-run-id")}`
		)[0].outcome,
		"completed",
	);
	console.log("PASS pre-dispatch-and-terminal-release-revocation");

	const uncertain = await policy.issue("operator", a.principal, 60, 1);
	const beforeUncertain = sends;
	upstream = () => {
		throw new Error("fixture: upstream send outcome unknown");
	};
	await deny(await chat(a), "unavailable", 503);
	assert.equal(sends, beforeUncertain + 1);
	assert.equal(await remaining(uncertain), 0);
	await deny(await chat(a), "model_share_denied");
	assert.equal(sends, beforeUncertain + 1);
	console.log("PASS unknown-send-stays-charged-no-replay");

	const jsonShare = await policy.issue("operator", b.principal, 60, 2);
	const complete = {
		id: "chatcmpl-fixture",
		object: "chat.completion",
		model: "glm-5.3",
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: "verified" },
				finish_reason: "stop",
			},
		],
		usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
	};
	const jsonChat = () =>
		request(b, "/v1/chat/completions", {
			model: alias,
			messages: [{ role: "user", content: "fixture only" }],
		});
	upstream = () => Response.json(complete);
	const completed = await jsonChat();
	assert.equal(
		completed.status,
		200,
		"configured route must serve complete JSON Chat responses",
	);
	assert.deepEqual(await completed.json(), complete);
	assert.equal(await remaining(jsonShare), 1);
	const [settled] =
		await owner`SELECT outcome FROM gw_run WHERE id=${completed.headers.get("x-stellarc-run-id")}`;
	assert.equal(settled.outcome, "completed");
	upstream = () => Response.json({ object: "chat.completion", choices: [] });
	const invalid = await jsonChat();
	assert.equal(invalid.status, 502);
	assert.deepEqual(await invalid.json(), {
		error: "provider_invalid_completion",
	});
	assert.equal(await remaining(jsonShare), 0);
	console.log("PASS shared-chat-json-completion-and-refusal");

	// Check discoverability before issuing the new scoped permission, so the
	// older Gateway reaches the missing-tool assertion without a fixture stub.
	const listTools = (key: Key, id: string) =>
		request(
			key,
			"/mcp",
			{ jsonrpc: "2.0", id: 3, method: "tools/list" },
			{ ...rpc, "mcp-session-id": id },
		);
	const openSession = async (key: Key) => {
		const response = await request(key, "/mcp", init, rpc);
		assert.equal(response.status, 200);
		const id = response.headers.get("mcp-session-id");
		assert.ok(id);
		await response.text();
		return id;
	};
	const lookup = async (key: Key, id: string) => {
		const response = await request(
			key,
			"/mcp",
			{
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "call",
					arguments: { calls: { path: "tools.resend.listDomains", input: {} } },
				},
			},
			{ ...rpc, "mcp-session-id": id },
		);
		return response.text();
	};
	// Integration operations are reached through the meta-tools, so what a
	// caller can see is what `search` and `describe` return for it.
	const meta = async (
		key: Key,
		id: string,
		name: string,
		args: unknown,
		more: HeadersInit = {},
	) => {
		const response = await request(
			key,
			"/mcp",
			{
				jsonrpc: "2.0",
				id: 8,
				method: "tools/call",
				params: { name, arguments: args },
			},
			{ ...rpc, ...more, "mcp-session-id": id },
		);
		return response.text();
	};
	assert.doesNotMatch(
		await (await listTools(tool, session)).text(),
		/resend_list_domains|resend\.listDomains/,
	);
	assert.doesNotMatch(
		await meta(tool, session, "search", { query: "resend" }),
		/resend/,
	);
	assert.doesNotMatch(
		await meta(tool, session, "describe", {
			paths: ["tools.resend.listDomains"],
		}),
		/Promise<\{ domains/,
	);
	const hiddenCall = await lookup(tool, session);
	assert.match(hiddenCall, /UnknownTool/);
	assert.doesNotMatch(hiddenCall, /domain-fixture/);
	assert.equal(toolSends, 0);
	const integration = configuredIntegration({
		GATEWAY_RESEND_ORG: "alpha",
		GATEWAY_RESEND_CONNECTION: "fixture-project",
		GATEWAY_RESEND_SECRET: resendSecret,
	});
	assert.ok(integration);
	const listDomains = integration.operations.find(
		(operation) => operation.key === "resend.listDomains",
	);
	assert.ok(listDomains);
	assert.match(
		listDomains.scope,
		/^mcp:[0-9a-f]{64}:[0-9a-f]{64}$/,
		"operation grant is revision and binding bound",
	);
	const otherBinding = configuredIntegration({
		GATEWAY_RESEND_ORG: "alpha",
		GATEWAY_RESEND_CONNECTION: "other-project",
		GATEWAY_RESEND_SECRET: resendSecret,
	});
	assert.notEqual(
		otherBinding?.operations.find(
			(operation) => operation.key === "resend.listDomains",
		)?.scope,
		listDomains.scope,
		"the operation grant changes with the connection binding",
	);
	const readerId = await gateway.store.createAgent("operator", [
		"mcp:status",
		listDomains.scope,
	]);
	const reader = await store.issue("operator", readerId);
	const readerSession = await openSession(reader);
	assert.doesNotMatch(
		await (await listTools(reader, readerSession)).text(),
		/resend_list_domains|resend\.listDomains/,
		"operations are never direct tools",
	);
	assert.match(
		await meta(reader, readerSession, "search", { query: "resend" }),
		/tools\.resend\.listDomains/,
	);
	assert.match(
		await meta(reader, readerSession, "describe", {
			paths: ["tools.resend.listDomains"],
		}),
		/Promise<\{ domains: \{ id: string; name: string \}\[\] \}>/,
	);
	assert.equal(toolSends, 0);
	const result = await lookup(reader, readerSession);
	assert.match(result, /domain-fixture/);
	assert.doesNotMatch(result, /not public/);
	assert.equal(toolSends, 1);
	await assert.rejects(
		gateway.store.createAgent("other-operator", [
			"mcp:status",
			listDomains.scope,
		]),
		{ reason: "scope_denied" },
	);
	const outsider = await agent("other-operator", ["mcp:status"]);
	// Seed an otherwise valid grant to exercise defense in depth at dispatch, in an
	// org whose id differs only in case.
	await owner`UPDATE gw_principal SET org='Alpha', permissions=${owner.json(["mcp:status", listDomains.scope])} WHERE id=${outsider.principal}`;
	const outsiderSession = await openSession(outsider);
	assert.doesNotMatch(
		await meta(outsider, outsiderSession, "search", { query: "resend" }),
		/resend/,
	);
	assert.match(await lookup(outsider, outsiderSession), /UnknownTool/);
	assert.equal(toolSends, 1);
	console.log("PASS toolgw-approved-registry-read-and-scope");

	// Code mode over /mcp: one program chains granted tools; each call keeps
	// its own admission, run and scope checks, and results reach the caller
	// only if every scope they were read under is still granted at return.
	const execute = async (
		key: Key,
		id: string,
		code: string,
		more: HeadersInit = {},
	) => {
		const response = await request(
			key,
			"/mcp",
			{
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: { name: "execute", arguments: { code } },
			},
			{ ...rpc, ...more, "mcp-session-id": id },
		);
		const raw = await response.text();
		const line = raw.startsWith("{")
			? raw
			: (raw.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
		return { raw, rpc: JSON.parse(line) };
	};
	const envelope = (reply: {
		rpc: { result?: { content: { text: string }[] } };
	}) => JSON.parse(reply.rpc.result?.content[0]?.text ?? "null");
	assert.match(
		await (await listTools(tool, session)).text(),
		/"execute"/,
		"execute is listed for a metadata-only caller",
	);
	const unscoped = envelope(
		await execute(
			tool,
			session,
			`const found = await tools.search({ query: "resend" });
			let called = "no";
			try { await tools.resend.listDomains({}); called = "yes"; } catch { called = "refused"; }
			return { found: found.items.length, called, status: (await tools.stellarc.status({})).org };`,
		),
	);
	assert.deepEqual(unscoped.execution.value, {
		found: 0,
		called: "refused",
		status: "alpha",
	});
	assert.equal(toolSends, 1);
	const coderId = await gateway.store.createAgent("operator", [
		"mcp:status",
		listDomains.scope,
	]);
	const coder = await store.issue("operator", coderId);
	const coderSession = await openSession(coder);
	const runsBefore =
		await owner`SELECT count(*)::int AS n FROM gw_run WHERE actor=${coderId}`;
	assert.equal(runsBefore[0].n, 0);
	const composed = envelope(
		await execute(
			coder,
			coderSession,
			`const me = await tools.stellarc.status({});
			const { domains } = await tools.resend.listDomains({});
			return { org: me.org, count: domains.length, names: domains.map((d) => d.name) };`,
		),
	);
	assert.equal(composed.status, "completed");
	assert.equal(composed.execution.ok, true);
	assert.equal(composed.execution.value.org, "alpha");
	assert.deepEqual(composed.execution.value.names, ["test.invalid"]);
	assert.doesNotMatch(JSON.stringify(composed), /not public/);
	assert.deepEqual(composed.execution.toolCalls, [
		{ path: "stellarc.status", ok: true },
		{ path: "resend.listDomains", ok: true },
	]);
	assert.equal(toolSends, 2);
	const coderRuns =
		await owner`SELECT action, outcome FROM gw_run WHERE actor=${coderId} ORDER BY started_at`;
	assert.deepEqual(
		coderRuns.map((r) => [r.action, r.outcome]),
		[
			["mcp:status", "completed"],
			[listDomains.scope, "completed"],
		],
	);
	console.log("PASS toolgw-codemode-composes-scoped-tools");

	// Delegation cannot carry a tool operation: the granted coder, calling
	// under a delegation, neither sees nor reaches the Resend operation,
	// directly or from a code-mode program.
	const mcpDelegation = await store.delegate("operator", coderId, {
		actions: ["mcp:status"],
		resource: "gateway",
		ttl: 60,
		calls: 5,
	});
	const underDelegation = { ...rpc, "x-stellarc-delegation": mcpDelegation };
	const delegatedInit = await request(coder, "/mcp", init, underDelegation);
	assert.equal(delegatedInit.status, 200);
	const delegatedSession = delegatedInit.headers.get("mcp-session-id");
	assert.ok(delegatedSession);
	await delegatedInit.text();
	const delegatedHeaders = {
		...underDelegation,
		"mcp-session-id": delegatedSession,
	};
	const delegatedList = await request(
		coder,
		"/mcp",
		{ jsonrpc: "2.0", id: 6, method: "tools/list" },
		delegatedHeaders,
	);
	assert.equal(delegatedList.status, 200);
	assert.doesNotMatch(
		await delegatedList.text(),
		/resend_list_domains|resend\.listDomains/,
		"a delegated caller must not see the operation",
	);
	assert.doesNotMatch(
		await meta(
			coder,
			delegatedSession,
			"search",
			{ query: "resend" },
			underDelegation,
		),
		/resend/,
		"a delegated caller must not discover the operation",
	);
	const delegatedCall = await request(
		coder,
		"/mcp",
		{
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: {
				name: "call",
				arguments: { calls: { path: "tools.resend.listDomains", input: {} } },
			},
		},
		delegatedHeaders,
	);
	const delegatedCallText = await delegatedCall.text();
	assert.doesNotMatch(delegatedCallText, /domain-fixture|not public/);
	assert.match(delegatedCallText, /UnknownTool/);
	assert.equal(toolSends, 2, "a delegated direct call must not reach Resend");
	const delegatedProgram = envelope(
		await execute(
			coder,
			delegatedSession,
			`const found = await tools.search({ query: "resend" });
			let called = "no";
			try { await tools.resend.listDomains({}); called = "yes"; } catch { called = "refused"; }
			return { found: found.items.length, called };`,
			underDelegation,
		),
	);
	assert.deepEqual(delegatedProgram.execution.value, {
		found: 0,
		called: "refused",
	});
	assert.equal(toolSends, 2, "a delegated program must not reach Resend");
	// One of an org whose id differs only in case is no delegation here.
	await owner`UPDATE gw_delegation SET org='Alpha' WHERE id=${mcpDelegation}`;
	await deny(
		await request(coder, "/mcp", init, underDelegation),
		"delegation_denied",
	);
	console.log("PASS toolgw-delegated-caller-sees-and-calls-no-operation");

	// Revoke after a successful scoped read but before the program returns:
	// the program swallows the later failure, the gateway must still withhold.
	const authorizeOriginal = gateway.store.authorize;
	const holding = Promise.withResolvers<void>();
	const releaseHold = Promise.withResolvers<void>();
	gateway.store.authorize = async (...args) => {
		if (args[0] === coder.raw && args[2] === "mcp:status" && args[6] === true) {
			holding.resolve();
			await releaseHold.promise;
		}
		return authorizeOriginal(...args);
	};
	const withheld = execute(
		coder,
		coderSession,
		`const { domains } = await tools.resend.listDomains({});
		try { await tools.stellarc.status({}); } catch {}
		return domains;`,
	);
	try {
		await holding.promise;
		assert.equal(toolSends, 3);
		await store.revoke("operator", coder.id);
	} finally {
		releaseHold.resolve();
		gateway.store.authorize = authorizeOriginal;
	}
	const withheldReply = await withheld;
	assert.match(withheldReply.raw, /Tool denied or unavailable/);
	assert.doesNotMatch(withheldReply.raw, /domain-fixture/);
	assert.equal(toolSends, 3);
	console.log("PASS toolgw-codemode-withholds-after-revocation");

	const reading = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<Response>();
	resendUpstream = () => {
		reading.resolve();
		return reply.promise;
	};
	const pendingLookup = lookup(reader, readerSession);
	try {
		await Promise.race([
			reading.promise,
			pendingLookup.then(() =>
				assert.fail("tool returned before fixture send"),
			),
		]);
		assert.equal(toolSends, 4);
		await store.revoke("operator", reader.id);
	} finally {
		reply.resolve(resendResponse("withhold-after-revocation.invalid"));
		resendUpstream = resendResponse;
	}
	const suppressed = await pendingLookup;
	assert.match(suppressed, /Tool denied or unavailable/);
	assert.doesNotMatch(suppressed, /withhold-after-revocation|domain-fixture/);
	const outcomes =
		await owner`SELECT outcome FROM gw_run WHERE actor=${readerId} AND action=${listDomains.scope}`;
	assert.deepEqual(outcomes.map((row) => row.outcome).sort(), [
		"completed",
		"completed",
	]);
	await lookup(reader, readerSession);
	assert.equal(toolSends, 4);
	console.log(
		"PASS toolgw-held-fetch-revocation-withholds-result-without-replay",
	);

	// An org with an id that only Stellarc Auth took before, and beside it the one
	// that differs from it in case alone.
	await store.bootstrap("cased-operator", "cased", "Abc_1");
	await store.bootstrap("lower-operator", "lower", "abc_1");
	const cased = await gatewayApp({
		...env,
		GATEWAY_MODEL_SHARE_ORG: "Abc_1",
		GATEWAY_RESEND_ORG: "Abc_1",
	});
	try {
		const shares = cased.modelShares;
		assert.ok(shares);
		const actions = ["llm:stream", "mcp:status"];
		const own = await agent("cased-operator", actions);
		const other = await agent("lower-operator", actions);
		const share = await shares.issue("cased-operator", own.principal, 60, 1);
		await assert.rejects(
			shares.issue("cased-operator", other.principal, 60, 1),
			{ reason: "share_scope_denied" },
		);
		await assert.rejects(shares.revoke("lower-operator", share), {
			reason: "share_scope_denied",
		});
		const ask = (key: Key, org: string) =>
			cased.handler(
				new Request(`${origin}/orgs/${org}/v1/chat/completions`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.raw}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ stream: true, model: alias, messages: [] }),
				}),
			);
		upstream = () =>
			new Response(sse, { headers: { "content-type": "text/event-stream" } });
		const sent: number = sends;
		await deny(await ask(other, "Abc_1"), "scope_denied");
		await deny(await ask(own, "abc_1"), "scope_denied");
		await deny(await ask(other, "abc_1"), "model_share_denied");
		for (const org of [
			"a".repeat(65),
			"Abc.1",
			"Abc%2F1",
			"Abc%201",
			"Abc_1%0A",
		])
			await deny(await ask(own, org), "not_found", 404);
		assert.equal(sends, sent);
		assert.equal(await remaining(share), 1);
		const answer = await ask(own, "Abc_1");
		assert.equal(answer.status, 200);
		assert.match(await answer.text(), /\[DONE\]/);
		assert.equal(sends, sent + 1);
		assert.equal(await remaining(share), 0);

		// Nor is one person the same principal in both, or its tools the other's.
		const pat = (org: string) => ({
			issuer: "stellarc-auth" as const,
			org,
			subject: "pat",
			sid: "pat",
			permissions: ["mcp:status"],
		});
		const enter = (from: string, to: string) =>
			cased.store.authorize(pat(from), to, "mcp:status", "pat", "");
		const [here, there] = [
			await enter("Abc_1", "Abc_1"),
			await enter("abc_1", "abc_1"),
		];
		assert.notEqual(here.principal.id, there.principal.id);
		await assert.rejects(enter("abc_1", "Abc_1"), { reason: "scope_denied" });
		const tools = configuredIntegration({
			...env,
			GATEWAY_RESEND_ORG: "Abc_1",
		});
		assert.ok(tools);
		await cased.store.createAgent("cased-operator", [tools.scope]);
		await assert.rejects(
			cased.store.createAgent("lower-operator", [tools.scope]),
			{ reason: "scope_denied" },
		);
		const logged =
			await owner`SELECT DISTINCT org FROM gw_audit WHERE actor=${own.principal}`;
		assert.deepEqual(
			logged.map((row) => row.org),
			["Abc_1"],
		);
	} finally {
		await cased.dispose();
	}
	console.log("PASS org-ids-that-differ-in-case-are-two-orgs");

	{
		// The single-connection transaction law, as Multica #14252 proved it:
		// the share admission — issue, check, revoke — runs with one connection
		// behind it. Every statement inside the admission transaction takes
		// that transaction's own connection; a check that reached the pool
		// mid-transaction would hold the only one while waiting for a second
		// that never comes. Both pools — the store's and the admission's —
		// are sized one, as the CLI wires them (model-share-cli.ts).
		const one = postgres(runtimeDsn, { max: 1, onnotice: () => {} });
		const admissionRuntime = ManagedRuntime.make(
			PgClient.layer({
				url: Redacted.make(runtimeDsn),
				maxConnections: 1,
				connectTimeout: 3000,
				acquireTimeout: 3000,
				idleTimeout: 10000,
				applicationName: "share-check-one-connection",
				startupParameters: { statement_timeout: "3000", lock_timeout: "2000" },
			}),
		);
		const admission: AdmissionTransaction = (work) =>
			admissionRuntime.runPromise(
				Effect.flatMap(SqlClient, (sql) =>
					sql.withTransaction(
						Effect.contextWith((context) => {
							const run = Effect.runPromiseWith(context);
							return Effect.tryPromise({
								try: () =>
									work(
										<Rows extends Row[]>(
											parts: TemplateStringsArray,
											...params: (string | null)[]
										) => run(sql(parts, ...params)) as Promise<Rows>,
										run,
									),
								catch: (error) => error,
							});
						}),
					),
				),
			);
		const [route] = validateRoutes([
			{
				alias: "one-connection",
				provider: "glm",
				model: "glm-5.3",
				protocol: "chat",
				endpoint: "https://provider.invalid/v1/chat/completions",
				credential: "fixture-credential",
			},
		]);
		const oneStore = gatewayStore(one, admission);
		const policy = modelShares(oneStore, "alpha", "fixture", route);
		const agent = {
			id: a.principal,
			kind: "agent" as const,
			org: "alpha",
			permissions: ["llm:stream"],
			origin: "local" as const,
		};
		try {
			const share = await policy.issue("operator", a.principal, 60, 1);
			assert.ok(share, "share issued on one connection");
			assert.equal(
				await oneStore.admissionTransaction((_tx, run) =>
					policy.check(run, agent),
				),
				true,
				"the issued share admits its agent",
			);
			await policy.revoke("operator", share);
			assert.equal(
				await oneStore.admissionTransaction((_tx, run) =>
					policy.check(run, agent),
				),
				false,
				"the revoked share admits nobody",
			);
			console.log("PASS share-admission-asks-no-second-connection");
		} finally {
			await admissionRuntime.dispose();
			await one.end();
		}
	}
} finally {
	globalThis.fetch = originalFetch;
	await app?.dispose();
	sink.stop(true);
	await owner.end();
}
