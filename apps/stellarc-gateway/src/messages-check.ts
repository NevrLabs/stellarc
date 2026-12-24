import assert from "node:assert/strict";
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

// LOCAL intercepted upstream only. No request reaches Anthropic or a live IdP.
const origin = "https://gateway.invalid";
const issuer = "https://issuer.invalid";
const chatEndpoint = "https://provider.invalid/v1/chat/completions";
const messagesEndpoint = "https://provider.invalid/v1/messages";
const countTokensEndpoint = "https://provider.invalid/v1/messages/count_tokens";
const chatAlias = "glm";
const messagesAlias = "opus";
const upstreamChatModel = "glm-5.3";
const upstreamMessagesModel = "claude-opus-5-5";
const chatSecret = "chat-upstream-fixture-secret";
const messagesSecret = "messages-upstream-fixture-secret";
const ownerDsn = process.env.SPIKE_OWNER_DSN;
if (typeof ownerDsn !== "string" || !ownerDsn)
	throw new Error("SPIKE_OWNER_DSN required");
const owner = postgres(ownerDsn, {
	max: 3,
	onnotice: () => {},
});
const pool = new Pool({
	connectionString: ownerDsn,
	max: 2,
});
await owner.unsafe(gatewaySchema);
await bindIdentity(owner, issuer, "fixture", true);
const config = {
	origin,
	issuer,
	clientId: "fixture",
	clientSecret: "fixture",
	secret: "fixture-secret-long-enough-for-library-checks",
	database: pool,
	authorizationEndpoint: `${issuer}/authorize`,
	tokenEndpoint: `${issuer}/token`,
	jwksUri: `${issuer}/keys`,
	audit: gatewayStore(owner).securityEvent,
	approved: gatewayStore(owner).human,
};
await (await getMigrations(gatewayAuth(config).auth.options)).runMigrations();
await pool.end();
await gatewayStore(owner).bootstrap("operator", "approved-sub", "alpha");
await gatewayStore(owner).bootstrap("beta-operator", "beta-sub", "beta");
await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO gateway_runtime`;
await owner`GRANT SELECT ON gw_installation,gw_identity_binding TO gateway_runtime`;
await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE,DELETE ON "user",account,session,verification TO gateway_runtime`;
await owner`CREATE TABLE IF NOT EXISTS gw_model_share (
	id uuid PRIMARY KEY, org text NOT NULL,
	principal text NOT NULL REFERENCES gw_principal(id),
	connection text NOT NULL, expires_at timestamptz NOT NULL,
	remaining integer NOT NULL CHECK (remaining >= 0),
	revoked boolean NOT NULL DEFAULT false,
	issued_by text NOT NULL REFERENCES gw_principal(id)
)`;
await owner`CREATE UNIQUE INDEX IF NOT EXISTS gw_model_share_current
	ON gw_model_share(org,principal,connection) WHERE NOT revoked`;
await owner.unsafe(
	"GRANT SELECT,INSERT,UPDATE (remaining,revoked) ON gw_model_share TO gateway_runtime",
);

const sink = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: () => Response.json({}),
});

const encoder = new TextEncoder();
const messagesWire = (model = upstreamMessagesModel) => `event: message_start
data: {"type":"message_start","message":{"id":"msg_fixture","type":"message","role":"assistant","model":"${model}","content":[],"stop_reason":null,"usage":{"input_tokens":3,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"fixture only"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}

event: message_stop
data: {"type":"message_stop"}

`;
const chatWire = 'data: {"choices":[]}\n\ndata: [DONE]\n\n';
const sse = (wire: string) =>
	new Response(wire, { headers: { "content-type": "text/event-stream" } });
let messagesUpstream: (signal?: AbortSignal) => Response | Promise<Response> =
	() => sse(messagesWire());
let countTokensUpstream: () => Response | Promise<Response> = () =>
	Response.json({ input_tokens: 11, upstream_extra: "must-not-cross" });
let chatUpstream: () => Response | Promise<Response> = () => sse(chatWire);
type Send = {
	endpoint: string;
	headers: Headers;
	body: Record<string, unknown>;
	bodyText: string;
};
const sends: Send[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = ((input, init) => {
	const endpoint = String(input);
	if (endpoint.startsWith(`http://127.0.0.1:${sink.port}/`))
		return originalFetch(input, init);
	if (
		endpoint !== chatEndpoint &&
		endpoint !== messagesEndpoint &&
		endpoint !== countTokensEndpoint
	)
		return originalFetch(input, init);
	const headers = new Headers(init?.headers);
	const bodyText = String(init?.body ?? "{}");
	sends.push({
		endpoint,
		headers: new Headers(headers),
		body: JSON.parse(bodyText),
		bodyText,
	});
	if (endpoint === messagesEndpoint)
		return Promise.resolve(messagesUpstream(init?.signal ?? undefined));
	if (endpoint === countTokensEndpoint)
		return Promise.resolve(countTokensUpstream());
	return Promise.resolve(chatUpstream());
}) as typeof fetch;

let app: Awaited<ReturnType<typeof gatewayApp>> | undefined;
try {
	for (const partial of [
		{ GATEWAY_MESSAGES_PROVIDER_URL: messagesEndpoint },
		{ GATEWAY_MESSAGES_PROVIDER_MODEL: upstreamMessagesModel },
		{ GATEWAY_MESSAGES_MODEL_ALIAS: messagesAlias },
		{ GATEWAY_MESSAGES_PROVIDER_SECRET: messagesSecret },
	]) {
		await assert.rejects(
			gatewayApp({
				GATEWAY_ORIGIN: origin,
				GATEWAY_OIDC_ISSUER: issuer,
				GATEWAY_ENABLE_LIVE: "approved",
				...partial,
			}),
			{ message: "Invalid model share configuration" },
		);
	}
	await assert.rejects(
		gatewayApp({
			GATEWAY_ORIGIN: origin,
			GATEWAY_OIDC_ISSUER: issuer,
			GATEWAY_MESSAGES_PROVIDER_URL: messagesEndpoint,
			GATEWAY_MESSAGES_PROVIDER_MODEL: upstreamMessagesModel,
			GATEWAY_MESSAGES_PROVIDER_SECRET: messagesSecret,
			GATEWAY_ENABLE_LIVE: "approved",
		}),
		{ message: "Invalid model share configuration" },
	);
	await assert.rejects(
		gatewayApp({
			GATEWAY_ORIGIN: origin,
			GATEWAY_OIDC_ISSUER: issuer,
			GATEWAY_MESSAGES_PROVIDER_URL: messagesEndpoint,
			GATEWAY_MESSAGES_PROVIDER_MODEL: upstreamMessagesModel,
			GATEWAY_MESSAGES_PROVIDER_SECRET: messagesSecret,
			GATEWAY_MODEL_SHARE_CONNECTION: "alpha-pool",
			GATEWAY_MODEL_SHARE_ORG: "alpha",
		}),
		{ message: "Invalid model share configuration" },
	);
	await assert.rejects(
		gatewayApp({
			GATEWAY_ORIGIN: origin,
			GATEWAY_OIDC_ISSUER: issuer,
			GATEWAY_MESSAGES_PROVIDER_URL: messagesEndpoint,
			GATEWAY_MESSAGES_PROVIDER_MODEL: upstreamMessagesModel,
			GATEWAY_MESSAGES_PROVIDER_SECRET: "fixture\r\ninjected: 1",
			GATEWAY_ENABLE_LIVE: "approved",
			GATEWAY_MODEL_SHARE_CONNECTION: "alpha-pool",
			GATEWAY_MODEL_SHARE_ORG: "alpha",
		}),
		{ message: "Invalid model share configuration" },
	);
	console.log(
		"PASS messages-config-missing-share-or-secret-rejected-before-database",
	);

	const gateway = await gatewayApp({
		GATEWAY_ORIGIN: origin,
		GATEWAY_OIDC_ISSUER: issuer,
		GATEWAY_OIDC_CLIENT: "fixture",
		GATEWAY_OIDC_SECRET: "fixture",
		GATEWAY_AUTH_SECRET: config.secret,
		GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
		GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
		GATEWAY_OIDC_JWKS: config.jwksUri,
		GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
		OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
		GATEWAY_PROVIDER_URL: chatEndpoint,
		GATEWAY_PROVIDER_MODEL: upstreamChatModel,
		GATEWAY_MODEL_ALIAS: chatAlias,
		GATEWAY_PROVIDER_SECRET: chatSecret,
		GATEWAY_MESSAGES_PROVIDER_URL: messagesEndpoint,
		GATEWAY_MESSAGES_PROVIDER_MODEL: upstreamMessagesModel,
		GATEWAY_MESSAGES_MODEL_ALIAS: messagesAlias,
		GATEWAY_MESSAGES_PROVIDER_SECRET: messagesSecret,
		GATEWAY_ENABLE_LIVE: "approved",
		GATEWAY_MODEL_SHARE_CONNECTION: "alpha-pool",
		GATEWAY_MODEL_SHARE_ORG: "alpha",
	});
	app = gateway;
	const store = gatewayStore(owner);
	const agent = async () => {
		const id = await store.createAgent("operator", ["llm:stream"]);
		return { ...(await store.issue("operator", id)), principal: id };
	};
	type Key = { raw: string };
	type AuthMode = "bearer" | "api-key" | "both" | "mismatched" | "none";
	const request = (
		key: Key,
		path: string,
		payload?: unknown,
		more: HeadersInit = {},
		auth: AuthMode = "bearer",
	) => {
		const headers = new Headers(more);
		if (auth === "bearer" || auth === "both" || auth === "mismatched")
			headers.set("authorization", `Bearer ${key.raw}`);
		if (auth === "api-key" || auth === "both")
			headers.set("x-api-key", key.raw);
		if (auth === "mismatched") headers.set("x-api-key", "x".repeat(43));
		headers.set("content-type", "application/json");
		return gateway.handler(
			new Request(origin + path, {
				headers,
				...(payload === undefined
					? {}
					: {
							method: "POST",
							body:
								typeof payload === "string" ? payload : JSON.stringify(payload),
						}),
			}),
		);
	};
	const messagesPayload = (override: Record<string, unknown> = {}) => ({
		model: messagesAlias,
		messages: [
			{ role: "user", content: [{ type: "text", text: "fixture only" }] },
		],
		max_tokens: 8,
		stream: true,
		...override,
	});
	const callerNoise = {
		"anthropic-version": "1999-01-01",
		"anthropic-beta": "caller-must-not-cross",
		"anthropic-session-id": "caller-session-must-not-cross",
		cookie: "caller-cookie-must-not-cross",
	};
	const messages = (key: Key, auth: AuthMode = "bearer", payload?: unknown) =>
		request(
			key,
			"/v1/messages",
			payload ?? messagesPayload(),
			callerNoise,
			auth,
		);
	const countTokensPayload = (override: Record<string, unknown> = {}) => ({
		model: messagesAlias,
		messages: [
			{ role: "user", content: [{ type: "text", text: "count fixture" }] },
		],
		...override,
	});
	const countTokens = (
		key: Key,
		auth: AuthMode = "bearer",
		payload?: unknown,
	) =>
		request(
			key,
			"/v1/messages/count_tokens",
			payload ?? countTokensPayload(),
			callerNoise,
			auth,
		);
	const chat = (key: Key) =>
		request(key, "/v1/chat/completions", {
			stream: true,
			model: chatAlias,
			messages: [],
		});
	const catalog = async (key: Key) => {
		const response = await request(key, "/v1/models");
		assert.equal(response.status, 200);
		return (await response.json()).data.map(
			(model: { id: string }) => model.id,
		);
	};
	const countRuns = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n;
	const remaining = async (share: string) =>
		(await owner`SELECT remaining FROM gw_model_share WHERE id=${share}`)[0]
			.remaining;
	const sendsTo = (endpoint: string) =>
		sends.filter((send) => send.endpoint === endpoint).length;
	const anthropicError = async (
		response: Response,
		status: number,
		type: string,
	) => {
		assert.equal(response.status, status);
		const body = await response.json();
		assert.equal(body.type, "error");
		assert.equal(body.error.type, type);
		assert.equal(typeof body.error.message, "string");
		assert.ok(!JSON.stringify(body).includes(messagesSecret));
		assert.ok(!JSON.stringify(body).includes(upstreamMessagesModel));
		return body;
	};

	const chatOnly = await agent();
	const messagesOnly = await agent();
	const both = await agent();
	const unshared = await agent();
	const chatPolicy = gateway.modelShares;
	const messagesPolicy = gateway.messagesModelShares;
	assert.ok(chatPolicy, "chat share policy configured");
	assert.ok(messagesPolicy, "messages share policy configured");
	assert.notEqual(
		chatPolicy.connection,
		messagesPolicy.connection,
		"chat and messages grant bindings must differ",
	);
	const chatShare = await chatPolicy.issue(
		"operator",
		chatOnly.principal,
		60,
		2,
	);
	const messagesShare = await messagesPolicy.issue(
		"operator",
		messagesOnly.principal,
		60,
		2,
	);
	await chatPolicy.issue("operator", both.principal, 60, 2);
	const bothMessagesShare = await messagesPolicy.issue(
		"operator",
		both.principal,
		60,
		8,
	);
	assert.deepEqual(await catalog(chatOnly), [chatAlias]);
	assert.deepEqual(await catalog(messagesOnly), [messagesAlias]);
	assert.deepEqual(await catalog(both), [chatAlias, messagesAlias]);
	assert.deepEqual(await catalog(unshared), []);
	console.log("PASS messages-catalog-and-connection-are-separately-shared");

	const foreignChatSend = sendsTo(messagesEndpoint);
	const foreignChatRuns = await countRuns();
	const foreignChatDenial = await messages(chatOnly);
	await anthropicError(foreignChatDenial, 403, "permission_error");
	assert.equal(sendsTo(messagesEndpoint), foreignChatSend);
	assert.equal(await countRuns(), foreignChatRuns);
	assert.equal(await remaining(chatShare), 2);
	const foreignMessagesSend = sendsTo(chatEndpoint);
	const foreignMessagesRuns = await countRuns();
	const foreignMessagesDenial = await chat(messagesOnly);
	assert.equal(foreignMessagesDenial.status, 403);
	assert.equal(sendsTo(chatEndpoint), foreignMessagesSend);
	assert.equal(await countRuns(), foreignMessagesRuns);
	assert.equal(await remaining(messagesShare), 2);
	console.log("PASS chat-and-messages-shares-do-not-cross-authorize");

	for (const auth of ["bearer", "api-key", "both"] as const) {
		const before = sendsTo(messagesEndpoint);
		const response = await messages(both, auth);
		assert.equal(response.status, 200, `${auth} credential accepted`);
		const text = await response.text();
		const types = [...text.matchAll(/^data: (.*)$/gm)].map(
			(line) => JSON.parse(line[1]).type as string,
		);
		assert.equal(types.filter((type) => type === "message_stop").length, 1);
		assert.ok(!text.includes("[DONE]"));
		assert.ok(!text.includes(upstreamMessagesModel));
		assert.match(text, new RegExp(`"model":"${messagesAlias}"`));
		assert.equal(sendsTo(messagesEndpoint), before + 1);
		const send = sends[sends.length - 1];
		assert.equal(send.endpoint, messagesEndpoint);
		assert.equal(send.body.model, upstreamMessagesModel);
		assert.equal(send.body.stream, true);
		assert.deepEqual([...send.headers.keys()].sort(), [
			"accept",
			"anthropic-version",
			"content-type",
			"x-api-key",
		]);
		assert.equal(send.headers.get("x-api-key"), messagesSecret);
		assert.equal(send.headers.get("anthropic-version"), "2023-06-01");
		assert.equal(send.headers.get("authorization"), null);
		assert.ok(!send.headers.has("anthropic-beta"));
		assert.ok(!send.headers.has("anthropic-session-id"));
		assert.ok(!send.headers.has("x-stellarc-delegation"));
		assert.ok(!send.headers.has("cookie"));
	}
	assert.equal(await remaining(bothMessagesShare), 5);
	messagesUpstream = () => sse(messagesWire("claude-opus-5-5-20260601"));
	const variant = await (await messages(both)).text();
	messagesUpstream = () => sse(messagesWire());
	assert.ok(!variant.includes("claude-opus-5-5-20260601"));
	assert.match(variant, new RegExp(`"model":"${messagesAlias}"`));
	assert.match(variant, /event: message_stop/);
	console.log(
		"PASS messages-stream-auth-forms-upstream-secret-and-alias-containment",
	);

	const assertFixedMessagesHeaders = (send: Send, accept: string) => {
		assert.deepEqual([...send.headers.keys()].sort(), [
			"accept",
			"anthropic-version",
			"content-type",
			"x-api-key",
		]);
		assert.equal(send.headers.get("accept"), accept);
		assert.equal(send.headers.get("x-api-key"), messagesSecret);
		assert.equal(send.headers.get("anthropic-version"), "2023-06-01");
		assert.equal(send.headers.get("authorization"), null);
		assert.ok(!send.headers.has("anthropic-beta"));
		assert.ok(!send.headers.has("anthropic-session-id"));
		assert.ok(!send.headers.has("x-stellarc-delegation"));
		assert.ok(!send.headers.has("cookie"));
	};
	const completeMessagesJson = (
		model = upstreamMessagesModel,
		includeUsage = true,
	) => ({
		id: "msg_fixture_json",
		type: "message",
		role: "assistant",
		model,
		content: [{ type: "text", text: "fixture json" }],
		stop_reason: "end_turn",
		...(includeUsage ? { usage: { input_tokens: 3, output_tokens: 2 } } : {}),
	});
	const jsonAgent = await agent();
	const jsonShare = await messagesPolicy.issue(
		"operator",
		jsonAgent.principal,
		60,
		8,
	);
	for (const mode of ["absent", "false"] as const) {
		messagesUpstream = () => Response.json(completeMessagesJson());
		const runs = await countRuns();
		const sent = sendsTo(messagesEndpoint);
		const left = await remaining(jsonShare);
		const response = await messages(
			jsonAgent,
			"bearer",
			messagesPayload({ stream: mode === "absent" ? undefined : false }),
		);
		assert.equal(response.status, 200, `${mode} stream accepted`);
		const body = await response.json();
		assert.equal(body.type, "message");
		assert.equal(body.role, "assistant");
		assert.ok(Array.isArray(body.content));
		assert.equal(body.content[0].text, "fixture json");
		assert.deepEqual(body.usage, { input_tokens: 3, output_tokens: 2 });
		assert.equal(body.model, messagesAlias);
		assert.ok(!JSON.stringify(body).includes(upstreamMessagesModel));
		assert.equal((await countRuns()) - runs, 1, mode);
		assert.equal(sendsTo(messagesEndpoint), sent + 1, mode);
		assert.equal(await remaining(jsonShare), left - 1, mode);
		const [settled] =
			await owner`SELECT outcome FROM gw_run WHERE id=${response.headers.get("x-stellarc-run-id")}`;
		assert.equal(settled.outcome, "completed", mode);
		const send = sends[sends.length - 1];
		assert.equal(send.endpoint, messagesEndpoint);
		assert.equal(send.body.model, upstreamMessagesModel);
		assert.equal(send.body.stream, mode === "absent" ? undefined : false, mode);
		assertFixedMessagesHeaders(send, "application/json");
	}
	console.log("PASS messages-nonstream-json-completion-alias-and-settlement");

	const oversizedUpstreamJson = () =>
		new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						encoder.encode(
							'{"type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":1},"model":"fixture","padding":"',
						),
					);
					controller.enqueue(new Uint8Array(16 * 1024 * 1024).fill(120));
					controller.enqueue(encoder.encode('"}'));
					controller.close();
				},
			}),
			{ headers: { "content-type": "application/json" } },
		);
	for (const [name, upstream, reason] of [
		[
			"malformed-json",
			() =>
				new Response('{"type":"message"', {
					headers: { "content-type": "application/json" },
				}),
			"provider_invalid_json",
		],
		[
			"missing-usage",
			() => Response.json(completeMessagesJson(upstreamMessagesModel, false)),
			"provider_invalid_message",
		],
		[
			"missing-id",
			() => Response.json({ ...completeMessagesJson(), id: undefined }),
			"provider_invalid_message",
		],
		[
			"non-2xx",
			() =>
				Response.json(
					{ error: { message: "provider body must not cross" } },
					{ status: 500 },
				),
			"upstream_failure",
		],
		["oversized", oversizedUpstreamJson, "upstream_body_limit"],
	] as const) {
		messagesUpstream = upstream;
		const runs = await countRuns();
		const sent = sendsTo(messagesEndpoint);
		const left = await remaining(jsonShare);
		const response = await messages(
			jsonAgent,
			"bearer",
			messagesPayload({ stream: false }),
		);
		const body = await anthropicError(response, 502, "api_error");
		assert.equal(body.error.message, reason, name);
		assert.equal((await countRuns()) - runs, 1, name);
		assert.equal(sendsTo(messagesEndpoint), sent + 1, name);
		assert.equal(await remaining(jsonShare), left - 1, name);
		const [failed] =
			await owner`SELECT outcome FROM gw_run WHERE actor=${jsonAgent.principal} ORDER BY started_at DESC LIMIT 1`;
		assert.equal(failed.outcome, "failed", name);
	}
	messagesUpstream = () => sse(messagesWire());
	console.log(
		"PASS messages-nonstream-invalid-upstream-native-error-no-success-body",
	);

	const denyCount = async () =>
		(
			await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='call.deny'`
		)[0].n;
	const countAuditRows = (actor: string) =>
		owner`SELECT actor,subject,request,payload FROM gw_audit WHERE kind='call.count' AND actor=${actor}`;
	const countRateDenials = async (actor: string) =>
		(
			await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='call.deny' AND actor=${actor} AND payload->>'reason'='count_rate_limited'`
		)[0].n;
	const mismatchedRuns = await countRuns();
	const mismatchedDenies = await denyCount();
	const mismatchedSends = sendsTo(messagesEndpoint);
	const mismatchedShare = await remaining(bothMessagesShare);
	const mismatched = await messages(both, "mismatched");
	const mismatchedBody = await anthropicError(
		mismatched,
		401,
		"authentication_error",
	);
	assert.equal(mismatchedBody.error.message, "invalid_credential");
	assert.equal(await countRuns(), mismatchedRuns);
	assert.equal(sendsTo(messagesEndpoint), mismatchedSends);
	assert.equal(await remaining(bothMessagesShare), mismatchedShare);
	assert.equal(await denyCount(), mismatchedDenies + 1);
	console.log("PASS messages-mismatched-dual-auth-rejected-before-admission");

	for (const [name, payload] of [
		["missing-max-tokens", messagesPayload({ max_tokens: undefined })],
		["wrong-alias", messagesPayload({ model: upstreamMessagesModel })],
	] as const) {
		const runs = await countRuns();
		const sent = sendsTo(messagesEndpoint);
		const left = await remaining(bothMessagesShare);
		const response = await messages(both, "bearer", payload);
		const body = await anthropicError(response, 400, "invalid_request_error");
		assert.equal(typeof body.error.message, "string");
		assert.equal(await countRuns(), runs, name);
		assert.equal(sendsTo(messagesEndpoint), sent, name);
		assert.equal(await remaining(bothMessagesShare), left, name);
	}
	// Authentication precedes body validation: an invalid credential with a
	// malformed body is a 401, not a 400 that skips the denial audit.
	const anonymousDenies = await denyCount();
	const anonymous = await messages(
		{ raw: "A".repeat(43) },
		"api-key",
		messagesPayload({ max_tokens: undefined }),
	);
	await anthropicError(anonymous, 401, "authentication_error");
	assert.equal(await denyCount(), anonymousDenies + 1);
	console.log(
		"PASS messages-invalid-requests-refused-before-admission-or-send",
	);

	const countAgent = await agent();
	const countShare = await messagesPolicy.issue(
		"operator",
		countAgent.principal,
		300,
		3,
	);
	const countSuccessRuns = await countRuns();
	const countSuccessSends = sendsTo(countTokensEndpoint);
	const countSuccessShare = await remaining(countShare);
	const countSuccess = await countTokens(countAgent);
	assert.equal(countSuccess.status, 200);
	assert.deepEqual(await countSuccess.json(), { input_tokens: 11 });
	assert.equal(await countRuns(), countSuccessRuns);
	assert.equal(sendsTo(countTokensEndpoint), countSuccessSends + 1);
	assert.equal(await remaining(countShare), countSuccessShare);
	const countSuccessSend = sends[sends.length - 1];
	assert.equal(countSuccessSend.endpoint, countTokensEndpoint);
	assert.equal(countSuccessSend.body.model, upstreamMessagesModel);
	assert.ok(Array.isArray(countSuccessSend.body.messages));
	assertFixedMessagesHeaders(countSuccessSend, "application/json");
	const countSuccessAudit = await countAuditRows(countAgent.principal);
	assert.equal(countSuccessAudit.length, 1);
	const [countAudit] = countSuccessAudit;
	assert.equal(countAudit.actor, countAgent.principal);
	assert.equal(countAudit.subject, countAgent.principal);
	assert.equal(countAudit.request, countSuccess.headers.get("x-request-id"));
	assert.equal(countAudit.payload.action, "llm:stream");
	assert.equal(countAudit.payload.delegation, "");
	assert.equal(countAudit.payload.share, countShare);
	assert.equal(countAudit.payload.connection, messagesPolicy.connection);
	assert.equal(countAudit.payload.alias, messagesAlias);
	console.log("PASS messages-count-tokens-success-no-run-debit-fixed-send");
	console.log(
		"PASS messages-count-tokens-success-writes-one-durable-count-audit",
	);

	for (const [name, payload] of [
		["missing-messages", countTokensPayload({ messages: undefined })],
		["wrong-alias", countTokensPayload({ model: upstreamMessagesModel })],
	] as const) {
		const runs = await countRuns();
		const sent = sendsTo(countTokensEndpoint);
		const left = await remaining(countShare);
		const response = await countTokens(countAgent, "bearer", payload);
		const body = await anthropicError(response, 400, "invalid_request_error");
		assert.equal(body.error.message, "invalid_request", name);
		assert.equal(await countRuns(), runs, name);
		assert.equal(sendsTo(countTokensEndpoint), sent, name);
		assert.equal(await remaining(countShare), left, name);
	}
	const countOver32Base = countTokensPayload({
		messages: [{ role: "user", content: [{ type: "text", text: "" }] }],
	});
	const countOver32Length = Buffer.byteLength(JSON.stringify(countOver32Base));
	const countOver32Body = JSON.stringify(
		countTokensPayload({
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "x".repeat(32 * 1024 * 1024 + 1 - countOver32Length),
						},
					],
				},
			],
		}),
	);
	assert.equal(Buffer.byteLength(countOver32Body), 32 * 1024 * 1024 + 1);
	const countOver32Runs = await countRuns();
	const countOver32Sends = sendsTo(countTokensEndpoint);
	const countOver32Share = await remaining(countShare);
	const countOver32 = await countTokens(countAgent, "bearer", countOver32Body);
	const countOver32Json = await anthropicError(
		countOver32,
		413,
		"request_too_large",
	);
	assert.equal(countOver32Json.error.message, "body_limit");
	assert.equal(await countRuns(), countOver32Runs);
	assert.equal(sendsTo(countTokensEndpoint), countOver32Sends);
	assert.equal(await remaining(countShare), countOver32Share);
	console.log("PASS messages-count-tokens-invalid-and-over-32mib-refused");

	const mismatchedCountRuns = await countRuns();
	const mismatchedCountDenies = await denyCount();
	const mismatchedCountSends = sendsTo(countTokensEndpoint);
	const mismatchedCount = await countTokens(countAgent, "mismatched");
	const mismatchedCountBody = await anthropicError(
		mismatchedCount,
		401,
		"authentication_error",
	);
	assert.equal(mismatchedCountBody.error.message, "invalid_credential");
	assert.equal(await countRuns(), mismatchedCountRuns);
	assert.equal(sendsTo(countTokensEndpoint), mismatchedCountSends);
	assert.equal(await denyCount(), mismatchedCountDenies + 1);
	console.log("PASS messages-count-tokens-mismatched-dual-auth-deny-audit");

	const expectCountDenied = async (key: Key, label: string) => {
		const runs = await countRuns();
		const sent = sendsTo(countTokensEndpoint);
		const denies = await denyCount();
		const response = await countTokens(key);
		const body = await anthropicError(response, 403, "permission_error");
		assert.equal(body.error.message, "model_share_denied", label);
		assert.equal(await countRuns(), runs, label);
		assert.equal(sendsTo(countTokensEndpoint), sent, label);
		assert.equal(await denyCount(), denies + 1, label);
	};
	const flood = await agent();
	const floodSends = sendsTo(countTokensEndpoint) + sendsTo(messagesEndpoint);
	for (let i = 0; i < 5; i++) {
		const denied = await countTokens(flood);
		await anthropicError(denied, 403, "permission_error");
		await anthropicError(await messages(flood), 403, "permission_error");
	}
	assert.equal(
		sendsTo(countTokensEndpoint) + sendsTo(messagesEndpoint),
		floodSends,
	);
	const [floodDenies] =
		await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='call.deny' AND actor=${flood.principal}`;
	assert.equal(floodDenies.n, 1);
	console.log("PASS model-share-denials-coalesced-per-actor-reason-window");

	await expectCountDenied(unshared, "ungranted");
	// Fresh actor: chatOnly's earlier model_share_denied in this window is
	// already the one durable denial for (actor, reason).
	const chatOnlyCount = await agent();
	await chatPolicy.issue("operator", chatOnlyCount.principal, 60, 2);
	await expectCountDenied(chatOnlyCount, "foreign-protocol-share");
	const revokedCountAgent = await agent();
	const revokedCountShare = await messagesPolicy.issue(
		"operator",
		revokedCountAgent.principal,
		60,
		1,
	);
	await messagesPolicy.revoke("operator", revokedCountShare);
	await expectCountDenied(revokedCountAgent, "revoked");
	const expiredCountAgent = await agent();
	const expiredCountShare = await messagesPolicy.issue(
		"operator",
		expiredCountAgent.principal,
		60,
		1,
	);
	await owner`UPDATE gw_model_share SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${expiredCountShare}`;
	await expectCountDenied(expiredCountAgent, "expired");
	const betaPrincipal = await store.createAgent("beta-operator", [
		"llm:stream",
	]);
	const betaCredential = await store.issue("beta-operator", betaPrincipal);
	const betaAgent = { ...betaCredential, principal: betaPrincipal };
	await owner`INSERT INTO gw_model_share(id,org,principal,connection,expires_at,remaining,revoked,issued_by) VALUES (${crypto.randomUUID()},'beta',${betaPrincipal},${messagesPolicy.connection},clock_timestamp()+interval '60 seconds',2,false,'beta-operator')`;
	await expectCountDenied(betaAgent, "foreign-org-share");
	console.log("PASS messages-count-tokens-share-denials-zero-sends-audited");

	const exhaustedCountAgent = await agent();
	const exhaustedCountShare = await messagesPolicy.issue(
		"operator",
		exhaustedCountAgent.principal,
		60,
		1,
	);
	messagesUpstream = () => Response.json(completeMessagesJson());
	const exhaustedSpend = await messages(
		exhaustedCountAgent,
		"bearer",
		messagesPayload({ stream: false }),
	);
	assert.equal(exhaustedSpend.status, 200);
	await exhaustedSpend.json();
	assert.equal(await remaining(exhaustedCountShare), 0);
	// Counting spends no call but still hits the shared upstream: an
	// exhausted share must not get unlimited count_tokens traffic.
	await expectCountDenied(exhaustedCountAgent, "exhausted");
	assert.equal(await remaining(exhaustedCountShare), 0);
	messagesUpstream = () => sse(messagesWire());
	console.log("PASS messages-count-tokens-exhausted-share-denied-zero-sends");

	const countRateLimit = 30;
	const meterAgent = await agent();
	await messagesPolicy.issue("operator", meterAgent.principal, 300, 1);
	const meterPeer = await agent();
	await messagesPolicy.issue("operator", meterPeer.principal, 300, 1);
	const meterStartSends = sendsTo(countTokensEndpoint);
	for (let i = 0; i < countRateLimit; i++) {
		const admitted = await countTokens(meterAgent);
		assert.equal(admitted.status, 200, `count ${i + 1}`);
		assert.deepEqual(await admitted.json(), { input_tokens: 11 });
	}
	assert.equal(sendsTo(countTokensEndpoint), meterStartSends + countRateLimit);
	assert.equal(
		(await countAuditRows(meterAgent.principal)).length,
		countRateLimit,
	);
	const meterLimitedRuns = await countRuns();
	const meterLimitedSends = sendsTo(countTokensEndpoint);
	const meterLimitedDenies = await denyCount();
	const meterLimitedRateDenies = await countRateDenials(meterAgent.principal);
	const meterLimited = await countTokens(meterAgent);
	const meterLimitedBody = await anthropicError(
		meterLimited,
		429,
		"rate_limit_error",
	);
	assert.equal(meterLimitedBody.error.message, "count_rate_limited");
	assert.equal(meterLimited.headers.get("retry-after"), "60");
	assert.equal(await countRuns(), meterLimitedRuns);
	assert.equal(sendsTo(countTokensEndpoint), meterLimitedSends);
	assert.equal(await denyCount(), meterLimitedDenies + 1);
	assert.equal(
		await countRateDenials(meterAgent.principal),
		meterLimitedRateDenies + 1,
	);
	const meterPeerSends = sendsTo(countTokensEndpoint);
	const meterPeerResponse = await countTokens(meterPeer);
	assert.equal(meterPeerResponse.status, 200);
	assert.deepEqual(await meterPeerResponse.json(), { input_tokens: 11 });
	assert.equal(sendsTo(countTokensEndpoint), meterPeerSends + 1);
	console.log("PASS messages-count-tokens-per-principal-limit-deny-zero-send");

	const auditSeq = async () =>
		(
			await owner`SELECT coalesce(max(seq),0)::int AS n FROM gw_audit WHERE org='alpha'`
		)[0].n;
	// Delegated by another subject: the meter binds the credentialed actor.
	const meterDelegation = await store.delegate(
		"operator",
		meterAgent.principal,
		{
			actions: ["llm:stream"],
			resource: "gateway",
			ttl: 60,
			calls: 1,
		},
	);
	const coalescedSeq = await auditSeq();
	const coalescedSends = sendsTo(countTokensEndpoint);
	for (let i = 0; i < 5; i++) {
		const repeated = await countTokens(meterAgent);
		await anthropicError(repeated, 429, "rate_limit_error");
		assert.equal(repeated.headers.get("retry-after"), "60");
	}
	const delegatedCount = await request(
		meterAgent,
		"/v1/messages/count_tokens",
		countTokensPayload(),
		{ ...callerNoise, "x-stellarc-delegation": meterDelegation },
	);
	await anthropicError(delegatedCount, 429, "rate_limit_error");
	assert.equal(sendsTo(countTokensEndpoint), coalescedSends);
	assert.equal(await auditSeq(), coalescedSeq);
	assert.equal(
		await countRateDenials(meterAgent.principal),
		meterLimitedRateDenies + 1,
	);
	console.log(
		"PASS messages-count-tokens-repeat-and-delegated-denials-coalesced-zero-audit",
	);

	await owner`UPDATE gw_audit SET at=clock_timestamp()-interval '61 seconds' WHERE kind='call.count' AND actor=${meterAgent.principal}`;
	const readmittedSends = sendsTo(countTokensEndpoint);
	const readmitted = await countTokens(meterAgent);
	assert.equal(readmitted.status, 200);
	assert.deepEqual(await readmitted.json(), { input_tokens: 11 });
	assert.equal(sendsTo(countTokensEndpoint), readmittedSends + 1);
	console.log("PASS messages-count-tokens-window-expiry-readmits");

	const auditFailureSends = sendsTo(countTokensEndpoint);
	const auditFailureRows = (await countAuditRows(countAgent.principal)).length;
	await owner`REVOKE INSERT ON gw_audit FROM gateway_runtime`;
	try {
		const refused = await countTokens(countAgent);
		const refusedBody = await anthropicError(refused, 503, "api_error");
		assert.equal(refusedBody.error.message, "unavailable");
		assert.equal(sendsTo(countTokensEndpoint), auditFailureSends);
		assert.equal(
			(await countAuditRows(countAgent.principal)).length,
			auditFailureRows,
		);
	} finally {
		await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
	}
	const restored = await countTokens(countAgent);
	assert.equal(restored.status, 200);
	assert.deepEqual(await restored.json(), { input_tokens: 11 });
	console.log("PASS messages-count-tokens-audit-insert-failure-zero-send");

	for (const [name, upstream, reason] of [
		[
			"malformed-json",
			() =>
				new Response('{"input_tokens":', {
					headers: { "content-type": "application/json" },
				}),
			"provider_invalid_json",
		],
		[
			"negative-count",
			() => Response.json({ input_tokens: -1 }),
			"provider_invalid_count",
		],
		[
			"non-2xx",
			() =>
				Response.json(
					{ error: { message: "provider body must not cross" } },
					{ status: 500 },
				),
			"upstream_failure",
		],
		["oversized", oversizedUpstreamJson, "upstream_body_limit"],
	] as const) {
		countTokensUpstream = upstream;
		const runs = await countRuns();
		const sent = sendsTo(countTokensEndpoint);
		const left = await remaining(countShare);
		const response = await countTokens(countAgent);
		const body = await anthropicError(response, 502, "api_error");
		assert.equal(body.error.message, reason, name);
		assert.equal(await countRuns(), runs, name);
		assert.equal(sendsTo(countTokensEndpoint), sent + 1, name);
		assert.equal(await remaining(countShare), left, name);
	}
	countTokensUpstream = () =>
		Response.json({ input_tokens: 11, upstream_extra: "must-not-cross" });
	console.log("PASS messages-count-tokens-invalid-upstream-native-error");

	messagesUpstream = () =>
		new Response('{"error":{"message":"provider body must not cross"}}', {
			status: 429,
			headers: { "content-type": "application/json", "retry-after": "7" },
		});
	const rateLimitedRuns = await countRuns();
	const rateLimited = await messages(both);
	const rateLimitedBody = await anthropicError(
		rateLimited,
		429,
		"rate_limit_error",
	);
	assert.equal(rateLimited.headers.get("retry-after"), "7");
	assert.equal(rateLimitedBody.error.message, "upstream_failure");
	assert.ok(!JSON.stringify(rateLimitedBody).includes("provider body"));
	assert.equal((await countRuns()) - rateLimitedRuns, 1);
	const [rateLimitedRun] =
		await owner`SELECT outcome FROM gw_run WHERE actor=${both.principal} ORDER BY started_at DESC LIMIT 1`;
	assert.equal(rateLimitedRun.outcome, "failed");
	console.log("PASS messages-upstream-rate-limit-safe-error-and-retry-after");

	messagesUpstream = () =>
		sse(
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"upstream secret must not cross"}}\n\n',
		);
	const errorRuns = await countRuns();
	const errorSends = sendsTo(messagesEndpoint);
	const errorResponse = await messages(both);
	assert.equal(errorResponse.status, 200);
	const errorOutput = await errorResponse.text();
	assert.equal(
		errorOutput,
		'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"provider_error"}}\n\n',
	);
	assert.ok(!errorOutput.includes("partial"));
	assert.ok(!errorOutput.includes("message_stop"));
	assert.ok(!errorOutput.includes("upstream secret must not cross"));
	const [errorRun] =
		await owner`SELECT outcome FROM gw_run WHERE id=${errorResponse.headers.get("x-stellarc-run-id")}`;
	assert.equal(errorRun.outcome, "failed");
	assert.equal((await countRuns()) - errorRuns, 1);
	assert.equal(sendsTo(messagesEndpoint), errorSends + 1);
	const errorTerminals =
		await owner`SELECT kind FROM gw_audit WHERE payload->>'run'=${errorResponse.headers.get("x-stellarc-run-id")} AND kind IN ('call.completed','call.failed','call.cancelled')`;
	assert.deepEqual(
		errorTerminals.map((row) => row.kind),
		["call.failed"],
	);
	console.log(
		"PASS messages-upstream-error-event-native-frame-no-success-terminal",
	);

	const revokeShare = await messagesPolicy.issue(
		"operator",
		messagesOnly.principal,
		60,
		1,
	);
	const reached = Promise.withResolvers<void>();
	let upstreamControl!: ReadableStreamDefaultController<Uint8Array>;
	let upstreamCancelled = false;
	messagesUpstream = () =>
		new Response(
			new ReadableStream<Uint8Array>(
				{
					start(controller) {
						upstreamControl = controller;
					},
					pull() {
						reached.resolve();
					},
					cancel() {
						upstreamCancelled = true;
					},
				},
				{ highWaterMark: 0 },
			),
			{ headers: { "content-type": "text/event-stream" } },
		);
	const heldSends = sendsTo(messagesEndpoint);
	const held = await messages(messagesOnly);
	assert.equal(held.status, 200);
	assert.ok(held.body);
	const heldReader = held.body.getReader();
	const heldRead = heldReader.read();
	void heldRead.catch(() => {});
	await reached.promise;
	await messagesPolicy.revoke("operator", revokeShare);
	await messagesPolicy.issue("operator", messagesOnly.principal, 60, 1);
	upstreamControl.enqueue(encoder.encode(messagesWire()));
	const heldFrame = await heldRead;
	assert.equal(heldFrame.done, false);
	assert.equal(
		new TextDecoder().decode(heldFrame.value),
		'event: error\ndata: {"type":"error","error":{"type":"permission_error","message":"model_share_denied"}}\n\n',
	);
	assert.equal((await heldReader.read()).done, true);
	assert.equal(sendsTo(messagesEndpoint), heldSends + 1);
	assert.equal(upstreamCancelled, true);
	// The post-read recheck must also settle the run failed, not completed.
	const outcomeOf = async (run: string | null) => {
		for (let i = 0; i < 50; i++) {
			const [row] = await owner`SELECT outcome FROM gw_run WHERE id=${run}`;
			if (row?.outcome) return row.outcome;
			await Bun.sleep(20);
		}
		return undefined;
	};
	assert.equal(
		await outcomeOf(held.headers.get("x-stellarc-run-id")),
		"failed",
	);
	console.log(
		"PASS messages-held-read-revocation-native-permission-frame-one-send",
	);

	// Same for a non-stream reply: the body arrives, then the share is revoked
	// while the final (end-of-body) read is pending, so only the post-read
	// recheck can deny it.
	const jsonRevokeShare = await messagesPolicy.issue(
		"operator",
		messagesOnly.principal,
		60,
		1,
	);
	const jsonReached = Promise.withResolvers<void>();
	let jsonControl!: ReadableStreamDefaultController<Uint8Array>;
	let jsonPulls = 0;
	messagesUpstream = () =>
		new Response(
			new ReadableStream<Uint8Array>(
				{
					start(controller) {
						jsonControl = controller;
					},
					pull(controller) {
						if (jsonPulls++ === 0)
							controller.enqueue(
								encoder.encode(JSON.stringify(completeMessagesJson())),
							);
						else jsonReached.resolve();
					},
				},
				{ highWaterMark: 0 },
			),
			{ headers: { "content-type": "application/json" } },
		);
	const jsonSends = sendsTo(messagesEndpoint);
	const jsonHeld = messages(
		messagesOnly,
		"bearer",
		messagesPayload({ stream: false }),
	);
	try {
		await jsonReached.promise;
		await messagesPolicy.revoke("operator", jsonRevokeShare);
		await messagesPolicy.issue("operator", messagesOnly.principal, 60, 1);
		jsonControl.close();
		const jsonDenied = await jsonHeld;
		const jsonBody = await anthropicError(jsonDenied, 403, "permission_error");
		assert.equal(jsonBody.error.message, "model_share_denied");
		assert.ok(!JSON.stringify(jsonBody).includes("fixture json"));
		assert.equal(sendsTo(messagesEndpoint), jsonSends + 1);
		const [jsonRun] =
			await owner`SELECT id, outcome FROM gw_run WHERE actor=${messagesOnly.principal} ORDER BY started_at DESC LIMIT 1`;
		assert.notEqual(jsonRun.id, held.headers.get("x-stellarc-run-id"));
		assert.equal(jsonRun.outcome, "failed");
	} finally {
		messagesUpstream = () => sse(messagesWire());
	}
	console.log("PASS messages-nonstream-held-read-revocation-denied-no-body");

	chatUpstream = () =>
		sse(
			'data: {"choices":[{"delta":{"content":"partial"}}]}\n\nevent: error\ndata: {"message":"chat upstream secret must not cross"}\n\n',
		);
	const chatErrorRuns = await countRuns();
	const chatErrorSends = sendsTo(chatEndpoint);
	const chatError = await chat(both);
	assert.equal(chatError.status, 200);
	assert.equal(
		await chatError.text(),
		'data: {"error":{"type":"server_error","message":"provider_error"}}\n\n',
	);
	const [chatErrorRun] =
		await owner`SELECT outcome FROM gw_run WHERE id=${chatError.headers.get("x-stellarc-run-id")}`;
	assert.equal(chatErrorRun.outcome, "failed");
	assert.equal((await countRuns()) - chatErrorRuns, 1);
	assert.equal(sendsTo(chatEndpoint), chatErrorSends + 1);
	chatUpstream = () => sse(chatWire);
	console.log(
		"PASS chat-upstream-error-event-native-frame-no-success-terminal",
	);

	const chatRevokeShare = await chatPolicy.issue(
		"operator",
		both.principal,
		60,
		1,
	);
	const chatReached = Promise.withResolvers<void>();
	let chatUpstreamControl!: ReadableStreamDefaultController<Uint8Array>;
	let chatUpstreamCancelled = false;
	chatUpstream = () =>
		new Response(
			new ReadableStream<Uint8Array>(
				{
					start(controller) {
						chatUpstreamControl = controller;
					},
					pull() {
						chatReached.resolve();
					},
					cancel() {
						chatUpstreamCancelled = true;
					},
				},
				{ highWaterMark: 0 },
			),
			{ headers: { "content-type": "text/event-stream" } },
		);
	const chatHeldSends = sendsTo(chatEndpoint);
	const chatHeld = await chat(both);
	assert.equal(chatHeld.status, 200);
	assert.ok(chatHeld.body);
	const chatHeldReader = chatHeld.body.getReader();
	const chatHeldRead = chatHeldReader.read();
	void chatHeldRead.catch(() => {});
	await chatReached.promise;
	await chatPolicy.revoke("operator", chatRevokeShare);
	chatUpstreamControl.enqueue(encoder.encode(chatWire));
	const chatHeldFrame = await chatHeldRead;
	assert.equal(chatHeldFrame.done, false);
	assert.equal(
		new TextDecoder().decode(chatHeldFrame.value),
		'data: {"error":{"type":"permission_error","message":"model_share_denied"}}\n\n',
	);
	assert.equal((await chatHeldReader.read()).done, true);
	assert.equal(sendsTo(chatEndpoint), chatHeldSends + 1);
	assert.equal(chatUpstreamCancelled, true);
	chatUpstream = () => sse(chatWire);
	console.log(
		"PASS chat-held-read-revocation-native-permission-frame-one-send",
	);

	const over32Base = messagesPayload({
		messages: [{ role: "user", content: [{ type: "text", text: "" }] }],
	});
	const over32Length = Buffer.byteLength(JSON.stringify(over32Base));
	const over32Body = JSON.stringify(
		messagesPayload({
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "x".repeat(32 * 1024 * 1024 + 1 - over32Length),
						},
					],
				},
			],
		}),
	);
	assert.equal(Buffer.byteLength(over32Body), 32 * 1024 * 1024 + 1);
	const over32Runs = await countRuns();
	const over32Sends = sendsTo(messagesEndpoint);
	const over32Share = await remaining(bothMessagesShare);
	const over32 = await messages(both, "bearer", over32Body);
	const over32BodyJson = await anthropicError(over32, 413, "request_too_large");
	assert.equal(over32BodyJson.error.message, "body_limit");
	assert.equal(await countRuns(), over32Runs);
	assert.equal(sendsTo(messagesEndpoint), over32Sends);
	assert.equal(await remaining(bothMessagesShare), over32Share);
	console.log("PASS messages-over-32mib-body-413-before-admission");

	const over64Base = {
		stream: true,
		model: chatAlias,
		messages: [{ role: "user", content: "" }],
	};
	const over64Length = Buffer.byteLength(JSON.stringify(over64Base));
	const over64Body = JSON.stringify({
		...over64Base,
		messages: [
			{
				role: "user",
				content: "x".repeat(64 * 1024 + 1 - over64Length),
			},
		],
	});
	assert.equal(Buffer.byteLength(over64Body), 64 * 1024 + 1);
	const over64Runs = await countRuns();
	const over64Sends = sendsTo(chatEndpoint);
	const over64Share = await remaining(chatShare);
	const over64 = await request(chatOnly, "/v1/chat/completions", over64Body);
	assert.equal(over64.status, 413);
	assert.deepEqual(await over64.json(), { error: "body_limit" });
	assert.equal(await countRuns(), over64Runs);
	assert.equal(sendsTo(chatEndpoint), over64Sends);
	assert.equal(await remaining(chatShare), over64Share);
	const chunkedRuns = await countRuns();
	const chunkedSends = sendsTo(chatEndpoint);
	const chunkedBytes = new TextEncoder().encode(over64Body);
	const chunkedRequest = new Request(`${origin}/v1/chat/completions`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${chatOnly.raw}`,
			"content-type": "application/json",
		},
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				for (let at = 0; at < chunkedBytes.length; at += 8192)
					controller.enqueue(chunkedBytes.slice(at, at + 8192));
				controller.close();
			},
		}),
	});
	assert.equal(chunkedRequest.headers.get("content-length"), null);
	const chunked = await gateway.handler(chunkedRequest);
	assert.equal(chunked.status, 413);
	assert.deepEqual(await chunked.json(), { error: "body_limit" });
	assert.equal(await countRuns(), chunkedRuns);
	assert.equal(sendsTo(chatEndpoint), chunkedSends);
	assert.equal(await remaining(chatShare), over64Share);
	console.log("PASS chat-over-64kib-body-still-413-before-admission");
	console.log("PASS chunked-body-without-content-length-counted-413");

	const capacityShare = await messagesPolicy.issue(
		"operator",
		messagesOnly.principal,
		60,
		10,
	);
	messagesUpstream = () =>
		new Response(new ReadableStream<Uint8Array>({}, { highWaterMark: 0 }), {
			headers: { "content-type": "text/event-stream" },
		});
	const capacityRuns = await countRuns();
	const capacitySends = sendsTo(messagesEndpoint);
	const heldCapacity: Response[] = [];
	// One caller has at most four of the eight places, so two fill them.
	const secondCaller = await agent();
	await messagesPolicy.issue("operator", secondCaller.principal, 300, 50);
	try {
		for (const caller of [messagesOnly, secondCaller]) {
			for (let i = 0; i < 4; i++) {
				const response = await messages(caller);
				assert.equal(response.status, 200);
				heldCapacity.push(response);
			}
			if (caller !== messagesOnly) continue;
			// Another credential of the same agent is no other caller.
			const fifth = await messages(
				await store.issue("operator", caller.principal),
			);
			assert.equal(fifth.headers.get("retry-after"), "1");
			const fifthBody = await anthropicError(fifth, 429, "rate_limit_error");
			assert.equal(fifthBody.error.message, "caller_capacity");
		}
		const capacityCountRuns = await countRuns();
		const capacityCountSends = sendsTo(countTokensEndpoint);
		const capacityCount = await countTokens(countAgent);
		const capacityCountBody = await anthropicError(
			capacityCount,
			429,
			"rate_limit_error",
		);
		assert.equal(capacityCountBody.error.message, "capacity");
		assert.equal(await countRuns(), capacityCountRuns);
		assert.equal(sendsTo(countTokensEndpoint), capacityCountSends);
		const capacity = await messages(both);
		const capacityBody = await anthropicError(
			capacity,
			429,
			"rate_limit_error",
		);
		assert.equal(capacityBody.error.message, "capacity");
		assert.equal((await countRuns()) - capacityRuns, 8);
		assert.equal(sendsTo(messagesEndpoint), capacitySends + 8);
		assert.equal(await remaining(capacityShare), 6);
	} finally {
		await Promise.all(
			heldCapacity.map(
				(response) => response.body?.cancel() ?? Promise.resolve(),
			),
		);
		messagesUpstream = () => sse(messagesWire());
	}
	console.log("PASS messages-capacity-anthropic-rate-limit-json");

	// Two callers' bodies held just under 32 MiB each fill the 64 MiB
	// process-wide body budget; a third body is refused before admission. One
	// caller has at most half of it, which the first of them has used up.
	const heldBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
	const heldResponses: Promise<Response>[] = [];
	let budgetRuns = await countRuns();
	let budgetSends = sendsTo(messagesEndpoint);
	const oneMiB = messagesPayload({
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: "x".repeat(1024 * 1024) }],
			},
		],
	});
	const bodyCapacity = async (response: Response) => {
		const refused = await anthropicError(response, 429, "rate_limit_error");
		assert.equal(refused.error.message, "body_capacity");
		assert.equal(response.headers.get("retry-after"), "1");
	};
	for (const caller of [messagesOnly, secondCaller]) {
		const drained = Promise.withResolvers<void>();
		let sent = 0;
		const target = 32 * 1024 * 1024 - 1;
		heldResponses.push(
			gateway.handler(
				new Request(`${origin}/v1/messages`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${caller.raw}`,
						"content-type": "application/json",
					},
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							heldBodies.push(controller);
						},
						pull(controller) {
							if (sent >= target) return drained.resolve();
							const size = Math.min(1024 * 1024, target - sent);
							controller.enqueue(new Uint8Array(size).fill(32));
							sent += size;
						},
					}),
				}),
			),
		);
		await drained.promise;
		if (caller !== messagesOnly) continue;
		await bodyCapacity(await messages(messagesOnly, "bearer", oneMiB));
		const roomForOthers = await messages(secondCaller, "bearer", oneMiB);
		assert.equal(roomForOthers.status, 200);
		await roomForOthers.text();
		budgetRuns++;
		budgetSends++;
	}
	await bodyCapacity(await messages(both, "bearer", oneMiB));
	const budgetCountRuns = await countRuns();
	const budgetCountSends = sendsTo(countTokensEndpoint);
	const countWhileFull = await countTokens(countAgent);
	const countWhileFullBody = await anthropicError(
		countWhileFull,
		429,
		"rate_limit_error",
	);
	assert.equal(countWhileFullBody.error.message, "body_capacity");
	assert.equal(countWhileFull.headers.get("retry-after"), "1");
	assert.equal(await countRuns(), budgetCountRuns);
	assert.equal(sendsTo(countTokensEndpoint), budgetCountSends);
	// 64 KiB-capped routes are not charged: a full budget does not starve chat.
	const smallWhileFull = await request(chatOnly, "/v1/chat/completions", {
		model: "not-the-alias",
		messages: [{ role: "user", content: "x".repeat(1024) }],
	});
	assert.equal(smallWhileFull.status, 400);
	await smallWhileFull.arrayBuffer();
	for (const controller of heldBodies) controller.error(new Error("gone"));
	for (const response of await Promise.all(heldResponses))
		await response.arrayBuffer();
	assert.equal(await countRuns(), budgetRuns);
	assert.equal(sendsTo(messagesEndpoint), budgetSends);
	// The budget is released: a 20 MiB body now fits and is forwarded.
	const released = await messages(
		messagesOnly,
		"bearer",
		messagesPayload({
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "x".repeat(20 * 1024 * 1024) }],
				},
			],
		}),
	);
	assert.equal(released.status, 200);
	assert.match(await released.text(), /event: message_stop/);
	assert.equal(sendsTo(messagesEndpoint), budgetSends + 1);
	sends.length = 0;

	// The charge is held until the upstream answers, not released after parse:
	// with the upstream holding its reply to a 20 MiB request, one of two
	// concurrent 25 MiB bodies is refused; once the reply is released both fit.
	const upstreamHeld = Promise.withResolvers<void>();
	const upstreamReached = Promise.withResolvers<void>();
	messagesUpstream = async () => {
		upstreamReached.resolve();
		await upstreamHeld.promise;
		return sse(messagesWire());
	};
	const bigText = (mib: number) =>
		messagesPayload({
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "x".repeat(mib * 1024 * 1024) }],
				},
			],
		});
	await messagesPolicy.issue("operator", messagesOnly.principal, 60, 10);
	const thirdCaller = await agent();
	await messagesPolicy.issue("operator", thirdCaller.principal, 300, 50);
	const holding = messages(messagesOnly, "bearer", bigText(20));
	// If the 20 MiB request is refused it never reaches the upstream; fail, not hang.
	await Promise.race([
		upstreamReached.promise,
		holding.then((response) => {
			throw new Error(`held request answered first: ${response.status}`);
		}),
	]);
	messagesUpstream = () => sse(messagesWire());
	try {
		const pair = [
			messages(secondCaller, "bearer", bigText(25)),
			messages(thirdCaller, "bearer", bigText(25)),
		];
		const paired = await Promise.all(pair);
		const pairStatuses = paired.map((response) => response.status).sort();
		for (const response of paired) await response.arrayBuffer();
		// 20 held + 25 + 25 > 64 MiB: exactly one of the pair is refused. If the
		// charge were released after parse, 25 + 25 would fit and both would pass.
		assert.deepEqual(pairStatuses, [200, 429]);
	} finally {
		// A failed assertion must not leave the held request pinning dispose().
		upstreamHeld.resolve();
	}
	const heldReply = await holding;
	assert.equal(heldReply.status, 200);
	await heldReply.text();
	const after = await Promise.all([
		messages(secondCaller, "bearer", bigText(25)),
		messages(thirdCaller, "bearer", bigText(25)),
	]);
	assert.deepEqual(
		after.map((response) => response.status),
		[200, 200],
	);
	for (const response of after) await response.text();
	// Held after headers too: Bun's fetch keeps the upload until the response
	// ends, so an open stream keeps its 20 MiB charge until it finishes.
	const streamHeld = Promise.withResolvers<void>();
	const [head, ...tail] = messagesWire().split("\n\n");
	messagesUpstream = () =>
		new Response(
			new ReadableStream<Uint8Array>({
				async start(controller) {
					controller.enqueue(encoder.encode(`${head}\n\n`));
					await streamHeld.promise;
					controller.enqueue(encoder.encode(tail.join("\n\n")));
					controller.close();
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);
	let streamBody: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		const streaming = await messages(messagesOnly, "bearer", bigText(20));
		messagesUpstream = () => sse(messagesWire());
		assert.equal(streaming.status, 200);
		// Pull the first frame so the stream is flowing, not just constructed.
		streamBody = streaming.body?.getReader();
		const first = await streamBody?.read();
		assert.match(
			new TextDecoder().decode(first?.value),
			/event: message_start/,
		);
		const open = await Promise.all([
			messages(secondCaller, "bearer", bigText(25)),
			messages(thirdCaller, "bearer", bigText(25)),
		]);
		const openStatuses = open.map((response) => response.status).sort();
		for (const response of open) await response.arrayBuffer();
		assert.deepEqual(openStatuses, [200, 429]);
	} finally {
		messagesUpstream = () => sse(messagesWire());
		streamHeld.resolve();
	}
	let rest = "";
	for (;;) {
		const chunk = await streamBody?.read();
		if (!chunk || chunk.done) break;
		rest += new TextDecoder().decode(chunk.value);
	}
	assert.match(rest, /event: message_stop/);
	const closed = await Promise.all([
		messages(secondCaller, "bearer", bigText(25)),
		messages(thirdCaller, "bearer", bigText(25)),
	]);
	assert.deepEqual(
		closed.map((response) => response.status),
		[200, 200],
	);
	for (const response of closed) await response.text();
	sends.length = 0;
	// A declared content-length is never charged: two bodies that declare
	// 32 MiB but stall after 1 MiB leave room for a real 30 MiB body.
	const stalled: ReadableStreamDefaultController<Uint8Array>[] = [];
	const stalledDrained: Promise<void>[] = [];
	const stalledResponses: Promise<Response>[] = [];
	for (let h = 0; h < 2; h++) {
		const drained = Promise.withResolvers<void>();
		let sent = 0;
		stalledDrained.push(drained.promise);
		stalledResponses.push(
			gateway.handler(
				new Request(`${origin}/v1/messages`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${messagesOnly.raw}`,
						"content-type": "application/json",
						"content-length": String(32 * 1024 * 1024),
					},
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							stalled.push(controller);
						},
						pull(controller) {
							if (sent >= 1024 * 1024) return drained.resolve();
							controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
							sent += 1024 * 1024;
						},
					}),
				}),
			),
		);
	}
	await Promise.all(stalledDrained);
	try {
		const real = await messages(secondCaller, "bearer", bigText(30));
		assert.equal(real.status, 200);
		await real.text();
	} finally {
		for (const controller of stalled) controller.error(new Error("gone"));
		for (const response of await Promise.all(stalledResponses))
			await response.arrayBuffer();
	}
	sends.length = 0;
	console.log("PASS messages-body-budget-429-before-admission-and-released");
	console.log("PASS messages-body-budget-held-until-upstream-answers");

	const pathShare = await remaining(bothMessagesShare);
	assert.equal(
		(await request(both, "/v1/v1/messages", messagesPayload())).status,
		404,
	);
	assert.equal(
		(await request(both, "/v1/v1/messages/count_tokens", countTokensPayload()))
			.status,
		404,
	);
	assert.equal((await request(both, "/v1/messages")).status, 404);
	assert.equal(await remaining(bothMessagesShare), pathShare);
	console.log("PASS messages-exact-path-and-no-normalisation");

	const withoutMessages = await gatewayApp({
		GATEWAY_ORIGIN: origin,
		GATEWAY_OIDC_ISSUER: issuer,
		GATEWAY_OIDC_CLIENT: "fixture",
		GATEWAY_OIDC_SECRET: "fixture",
		GATEWAY_AUTH_SECRET: config.secret,
		GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
		GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
		GATEWAY_OIDC_JWKS: config.jwksUri,
		GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
		OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
	});
	try {
		const absentRuns = await countRuns();
		const absent = await withoutMessages.handler(
			new Request(`${origin}/v1/messages`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${both.raw}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(messagesPayload()),
			}),
		);
		assert.equal(absent.status, 404);
		await absent.text();
		const absentCount = await withoutMessages.handler(
			new Request(`${origin}/v1/messages/count_tokens`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${both.raw}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(countTokensPayload()),
			}),
		);
		assert.equal(absentCount.status, 404);
		await absentCount.text();
		assert.equal(await countRuns(), absentRuns);
	} finally {
		await withoutMessages.dispose();
	}
	console.log("PASS messages-route-absent-when-env-unset");

	messagesUpstream = () => sse(messagesWire());
	const defaultedMessages = await gatewayApp({
		GATEWAY_ORIGIN: origin,
		GATEWAY_OIDC_ISSUER: issuer,
		GATEWAY_OIDC_CLIENT: "fixture",
		GATEWAY_OIDC_SECRET: "fixture",
		GATEWAY_AUTH_SECRET: config.secret,
		GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
		GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
		GATEWAY_OIDC_JWKS: config.jwksUri,
		GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
		OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
		GATEWAY_MESSAGES_PROVIDER_URL: messagesEndpoint,
		GATEWAY_MESSAGES_PROVIDER_MODEL: upstreamMessagesModel,
		GATEWAY_MESSAGES_PROVIDER_SECRET: messagesSecret,
		GATEWAY_ENABLE_LIVE: "approved",
		GATEWAY_MODEL_SHARE_CONNECTION: "alpha-pool",
		GATEWAY_MODEL_SHARE_ORG: "alpha",
	});
	try {
		const defaultPolicy = defaultedMessages.messagesModelShares;
		assert.ok(defaultPolicy, "defaulted messages share policy configured");
		// Two calls: the Messages call, then count_tokens needs one remaining.
		await defaultPolicy.issue("operator", unshared.principal, 60, 2);
		const defaultSends = sendsTo(messagesEndpoint);
		const defaulted = await defaultedMessages.handler(
			new Request(`${origin}/v1/messages`, {
				method: "POST",
				headers: {
					"x-api-key": unshared.raw,
					"content-type": "application/json",
				},
				body: JSON.stringify(messagesPayload({ model: upstreamMessagesModel })),
			}),
		);
		assert.equal(defaulted.status, 200);
		assert.match(await defaulted.text(), /event: message_stop/);
		assert.equal(sendsTo(messagesEndpoint), defaultSends + 1);
		const defaultCountSends = sendsTo(countTokensEndpoint);
		const defaultedCount = await defaultedMessages.handler(
			new Request(`${origin}/v1/messages/count_tokens`, {
				method: "POST",
				headers: {
					"x-api-key": unshared.raw,
					"content-type": "application/json",
				},
				body: JSON.stringify(
					countTokensPayload({ model: upstreamMessagesModel }),
				),
			}),
		);
		assert.equal(defaultedCount.status, 200);
		assert.deepEqual(await defaultedCount.json(), { input_tokens: 11 });
		assert.equal(sendsTo(countTokensEndpoint), defaultCountSends + 1);

		const largePayload = {
			model: upstreamMessagesModel,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "x".repeat(1024 * 1024) }],
				},
			],
			max_tokens: 8,
			stream: true,
		};
		const largeBody = JSON.stringify(largePayload);
		assert.ok(Buffer.byteLength(largeBody) > 1024 * 1024);
		await defaultPolicy.issue("operator", unshared.principal, 60, 1);
		const largeSends = sendsTo(messagesEndpoint);
		const large = await defaultedMessages.handler(
			new Request(`${origin}/v1/messages`, {
				method: "POST",
				headers: {
					"x-api-key": unshared.raw,
					"content-type": "application/json",
				},
				body: largeBody,
			}),
		);
		assert.equal(large.status, 200);
		assert.match(await large.text(), /event: message_stop/);
		assert.equal(sendsTo(messagesEndpoint), largeSends + 1);
		assert.equal(sends[sends.length - 1].bodyText, largeBody);

		// Exact fit: the cap itself, not just "bigger than 64 KiB", is accepted.
		const fitBase = JSON.stringify({ ...largePayload, messages: [] });
		const fitText = "x".repeat(
			32 * 1024 * 1024 -
				Buffer.byteLength(fitBase) -
				Buffer.byteLength(
					'{"role":"user","content":[{"type":"text","text":""}]}',
				),
		);
		const fitBody = JSON.stringify({
			...largePayload,
			messages: [{ role: "user", content: [{ type: "text", text: fitText }] }],
		});
		assert.equal(Buffer.byteLength(fitBody), 32 * 1024 * 1024);
		await defaultPolicy.issue("operator", unshared.principal, 60, 1);
		const fitSends = sendsTo(messagesEndpoint);
		const fit = await defaultedMessages.handler(
			new Request(`${origin}/v1/messages`, {
				method: "POST",
				headers: {
					"x-api-key": unshared.raw,
					"content-type": "application/json",
				},
				body: fitBody,
			}),
		);
		assert.equal(fit.status, 200);
		assert.match(await fit.text(), /event: message_stop/);
		assert.equal(sendsTo(messagesEndpoint), fitSends + 1);
		assert.equal(sends[sends.length - 1].bodyText, fitBody);
		sends.length = 0;
	} finally {
		await defaultedMessages.dispose();
	}
	console.log("PASS messages-only-config-and-default-alias");
	console.log("PASS messages-one-mib-body-accepted-forwarded-byte-equal-json");
	console.log("PASS messages-exact-32mib-body-accepted");

	const deadlineGateway = await gatewayApp(
		{
			GATEWAY_ORIGIN: origin,
			GATEWAY_OIDC_ISSUER: issuer,
			GATEWAY_OIDC_CLIENT: "fixture",
			GATEWAY_OIDC_SECRET: "fixture",
			GATEWAY_AUTH_SECRET: config.secret,
			GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
			GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
			GATEWAY_OIDC_JWKS: config.jwksUri,
			GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
			OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
			GATEWAY_MESSAGES_PROVIDER_URL: messagesEndpoint,
			GATEWAY_MESSAGES_PROVIDER_MODEL: upstreamMessagesModel,
			GATEWAY_MESSAGES_MODEL_ALIAS: messagesAlias,
			GATEWAY_MESSAGES_PROVIDER_SECRET: messagesSecret,
			GATEWAY_ENABLE_LIVE: "approved",
			GATEWAY_MODEL_SHARE_CONNECTION: "alpha-pool",
			GATEWAY_MODEL_SHARE_ORG: "alpha",
		},
		{ requestDeadlineMs: 500 },
	);
	try {
		const deadlinePolicy = deadlineGateway.messagesModelShares;
		assert.ok(deadlinePolicy, "deadline messages share policy configured");
		const deadlineAgent = await agent();
		await deadlinePolicy.issue("operator", deadlineAgent.principal, 60, 2);
		let beforeHeadersReached = false;
		messagesUpstream = (signal) => {
			beforeHeadersReached = true;
			return new Promise<Response>((_, reject) => {
				if (!signal) throw new Error("init signal missing");
				const abort = () =>
					reject(new DOMException("The operation was aborted.", "AbortError"));
				if (signal.aborted) {
					abort();
					return;
				}
				signal.addEventListener("abort", abort, { once: true });
			});
		};
		const beforeDeadlineRuns = await countRuns();
		const beforeDeadlineSends = sendsTo(messagesEndpoint);
		const beforeStarted = Date.now();
		const beforeDeadline = await deadlineGateway.handler(
			new Request(`${origin}/v1/messages`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${deadlineAgent.raw}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(messagesPayload()),
			}),
		);
		const beforeElapsed = Date.now() - beforeStarted;
		const beforeDeadlineBody = await anthropicError(
			beforeDeadline,
			408,
			"timeout_error",
		);
		assert.equal(beforeDeadlineBody.error.message, "request_deadline");
		assert.equal(beforeHeadersReached, true);
		assert.ok(
			beforeElapsed < 5000,
			`pre-headers deadline took ${beforeElapsed}ms`,
		);
		assert.equal(sendsTo(messagesEndpoint), beforeDeadlineSends + 1);
		assert.equal(await countRuns(), beforeDeadlineRuns + 1);
		const [beforeDeadlineRun] =
			await owner`SELECT id, outcome FROM gw_run WHERE actor=${deadlineAgent.principal} ORDER BY started_at DESC LIMIT 1`;
		assert.equal(beforeDeadlineRun.outcome, "cancelled");
		const beforeDeadlineAudit =
			await owner`SELECT kind FROM gw_audit WHERE payload->>'run'=${beforeDeadlineRun.id} AND kind IN ('call.completed','call.failed','call.cancelled')`;
		assert.deepEqual(
			beforeDeadlineAudit.map((row) => row.kind),
			["call.cancelled"],
		);

		let afterDeadlineCancelled = false;
		messagesUpstream = () =>
			new Response(
				new ReadableStream<Uint8Array>(
					{
						start(controller) {
							controller.enqueue(encoder.encode(`${head}\n\n`));
						},
						cancel() {
							afterDeadlineCancelled = true;
						},
					},
					{ highWaterMark: 0 },
				),
				{ headers: { "content-type": "text/event-stream" } },
			);
		const afterDeadlineRuns = await countRuns();
		const afterDeadlineSends = sendsTo(messagesEndpoint);
		const afterStarted = Date.now();
		const afterDeadline = await deadlineGateway.handler(
			new Request(`${origin}/v1/messages`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${deadlineAgent.raw}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(messagesPayload()),
			}),
		);
		assert.equal(afterDeadline.status, 200);
		const afterOutput = await afterDeadline.text();
		const afterElapsed = Date.now() - afterStarted;
		assert.match(afterOutput, /event: message_start/);
		assert.ok(
			afterOutput.endsWith(
				'event: error\ndata: {"type":"error","error":{"type":"timeout_error","message":"request_deadline"}}\n\n',
			),
			`unexpected post-headers deadline stream: ${afterOutput}`,
		);
		assert.ok(!afterOutput.includes("message_stop"));
		assert.ok(
			afterElapsed < 5000,
			`post-headers deadline took ${afterElapsed}ms`,
		);
		assert.equal(afterDeadlineCancelled, true);
		assert.equal(sendsTo(messagesEndpoint), afterDeadlineSends + 1);
		assert.equal(await countRuns(), afterDeadlineRuns + 1);
		const afterRunId = afterDeadline.headers.get("x-stellarc-run-id");
		assert.equal(await outcomeOf(afterRunId), "cancelled");
		const afterDeadlineAudit =
			await owner`SELECT kind FROM gw_audit WHERE payload->>'run'=${afterRunId} AND kind IN ('call.completed','call.failed','call.cancelled')`;
		assert.deepEqual(
			afterDeadlineAudit.map((row) => row.kind),
			["call.cancelled"],
		);
	} finally {
		messagesUpstream = () => sse(messagesWire());
		await deadlineGateway.dispose();
	}
	console.log(
		"PASS messages-deadline-408-before-headers-and-native-frame-after-headers",
	);
} finally {
	globalThis.fetch = originalFetch;
	await app?.dispose();
	sink.stop(true);
	await owner.end();
}
