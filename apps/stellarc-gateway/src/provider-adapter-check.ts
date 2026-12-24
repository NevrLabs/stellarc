import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import postgres from "postgres";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { glmChat } from "../../llmgw/src/adapters/glm-chat";
import {
	prepareAdapterRequest,
	sanitizeAdapterHeaders,
	validateAdapterModelConfig,
} from "../../llmgw/src/provider-adapters";
import { gatewayApp } from "./main";

// LOCAL interception of the adapter's pinned HTTPS URL only. No provider call,
// real credential, prompt, or paid canary is involved.
const origin = "https://gateway.invalid";
const issuer = "https://issuer.invalid";
const endpoint = "https://api.z.ai/api/coding/paas/v4/chat/completions";
const alias = "glm";
const upstreamModel = "glm-5.3";
const secret = "fixture-only-glm-secret";
const ownerDsn = process.env.SPIKE_OWNER_DSN;
if (!ownerDsn) throw new Error("SPIKE_OWNER_DSN required");
const owner = postgres(ownerDsn, { max: 3, onnotice: () => {} });
const pool = new Pool({ connectionString: ownerDsn, max: 2 });
await owner.unsafe(gatewaySchema);
await bindIdentity(owner, issuer, "fixture", true);
const authConfig = {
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
await (
	await getMigrations(gatewayAuth(authConfig).auth.options)
).runMigrations();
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
const modelConfig = {
	connections: [
		{
			org: "alpha",
			connection: "alpha-glm",
			adapterId: "glm-chat",
			credential: { kind: "api-key", secretRef: "GATEWAY_GLM_SECRET" },
		},
	],
	routes: [
		{
			alias,
			connection: "alpha-glm",
			upstreamModel,
			wires: ["chat"],
			contextLength: 200000,
			maxCompletionTokens: 8192,
			inputModalities: ["text", "image"],
		},
	],
	groups: [],
};
const env: Record<string, string | undefined> = {
	GATEWAY_ORIGIN: origin,
	GATEWAY_OIDC_ISSUER: issuer,
	GATEWAY_OIDC_CLIENT: "fixture",
	GATEWAY_OIDC_SECRET: "fixture",
	GATEWAY_AUTH_SECRET: authConfig.secret,
	GATEWAY_OIDC_AUTHORIZE: authConfig.authorizationEndpoint,
	GATEWAY_OIDC_TOKEN: authConfig.tokenEndpoint,
	GATEWAY_OIDC_JWKS: authConfig.jwksUri,
	GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
	OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
	GATEWAY_ENABLE_LIVE: "approved",
	GATEWAY_GLM_SECRET: secret,
};
const adapterModelConfig = validateAdapterModelConfig(modelConfig);
const chatWire = glmChat.wires.chat;
assert.ok(chatWire);
const originalShapeRequest = chatWire.shapeRequest;
let pathReads = 0;
chatWire.shapeRequest = (call) => {
	const shaped = originalShapeRequest(call);
	if (shaped.kind !== "http") return shaped;
	const validPath = shaped.path;
	return {
		...shaped,
		get path() {
			pathReads += 1;
			return pathReads <= 2 ? validPath : "-evasion";
		},
	};
};
try {
	const prepared = prepareAdapterRequest(
		adapterModelConfig,
		"/v1/chat/completions",
		{ model: alias, messages: [] },
		"alpha",
	);
	assert.equal(prepared.endpoint, endpoint);
	assert.equal(pathReads, 1);
} finally {
	chatWire.shapeRequest = originalShapeRequest;
}
console.log("PASS adapter-plan-path-getter-read-once-pinned-endpoint");

type Send = {
	headers: Headers;
	body: Record<string, unknown>;
	text: string;
	redirect?: string;
};
const sends: Send[] = [];
const encoder = new TextEncoder();
const sse = (text: string) =>
	new Response(text, { headers: { "content-type": "text/event-stream" } });
const emptyTerminal = 'data: {"choices":[]}\n\ndata: [DONE]\n\n';
let upstream: () => Response | Promise<Response> = () => sse(emptyTerminal);
const originalFetch = globalThis.fetch;
globalThis.fetch = ((input, init) => {
	const url = String(input);
	if (url.startsWith(`http://127.0.0.1:${sink.port}/`))
		return originalFetch(input, init);
	assert.equal(url, endpoint, "only the pinned glmChat URL may be intercepted");
	const headers = new Headers(init?.headers);
	const text = String(init?.body ?? "{}");
	sends.push({
		headers: new Headers(headers),
		body: JSON.parse(text),
		text,
		redirect: typeof init?.redirect === "string" ? init.redirect : undefined,
	});
	return Promise.resolve(upstream());
}) as typeof fetch;

const configDir = mkdtempSync(path.join(tmpdir(), "modelgw-config-"));
const configPath = path.join(configDir, "model-config.json");
writeFileSync(configPath, JSON.stringify(modelConfig));
env.GATEWAY_MODEL_CONFIG_PATH = configPath;
await assert.rejects(
	gatewayApp({
		...env,
		GATEWAY_PROVIDER_URL: "https://provider.invalid/v1/chat/completions",
		GATEWAY_PROVIDER_MODEL: upstreamModel,
		GATEWAY_PROVIDER_SECRET: secret,
	}),
	{ message: "Invalid adapter model configuration" },
);
await assert.rejects(
	gatewayApp({
		...env,
		GATEWAY_MESSAGES_PROVIDER_URL:
			"https://messages-provider.invalid/v1/messages",
	}),
	{ message: "Invalid adapter model configuration" },
);
assert.equal(sends.length, 0);
console.log("PASS adapter-and-legacy-config-modes-are-exclusive-zero-dispatch");

let app: Awaited<ReturnType<typeof gatewayApp>> | undefined;
try {
	const gateway = await gatewayApp(env, {
		quotaNow: () => 1_700_000_000_000,
	});
	app = gateway;
	const store = gatewayStore(owner);
	const agent = async (op = "operator") => {
		const id = await store.createAgent(op, ["llm:stream"]);
		return { ...(await store.issue(op, id)), principal: id };
	};
	const a = await agent();
	const foreign = await agent("beta-operator");
	const unshared = await agent();
	type Key = { raw: string };
	const request = (key: Key, path: string, payload?: unknown) => {
		const headers = new Headers({
			authorization: `Bearer ${key.raw}`,
			"content-type": "application/json",
		});
		return gateway.handler(
			new Request(origin + path, {
				headers,
				...(payload === undefined
					? {}
					: { method: "POST", body: JSON.stringify(payload) }),
			}),
		);
	};
	const chat = (key: Key, payload: Record<string, unknown> = {}) =>
		request(key, "/v1/chat/completions", {
			stream: true,
			model: alias,
			messages: [],
			...payload,
		});
	const cli = async (args: string[]) => {
		const child = Bun.spawn(
			[process.execPath, "apps/llmgw/src/model-share-cli.ts", ...args],
			{
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					GATEWAY_OWNER_DATABASE_URL: ownerDsn,
					GATEWAY_MODEL_CONFIG_PATH: configPath,
				},
			},
		);
		const stdout = await new Response(child.stdout).text();
		const stderr = await new Response(child.stderr).text();
		const exit = await child.exited;
		assert.equal(exit, 0, stderr);
		assert.doesNotMatch(stdout + stderr, new RegExp(secret));
		return JSON.parse(stdout) as { share: string; connection?: string };
	};
	const cliShare = (
		await cli(["issue", alias, "operator", a.principal, "300", "12"])
	).share;
	const cliRevoked = (
		await cli(["issue", alias, "operator", unshared.principal, "300", "1"])
	).share;
	await cli(["revoke", alias, "operator", cliRevoked]);
	const [revokedRow] =
		await owner`SELECT revoked FROM gw_model_share WHERE id=${cliRevoked}`;
	assert.equal(revokedRow.revoked, true);
	const [issueAudit] =
		await owner`SELECT count(*)::int AS n FROM gw_audit WHERE org='alpha' AND kind='model_share.issue' AND actor='operator' AND subject=${a.principal} AND request=${cliShare} AND payload->>'share'=${cliShare}`;
	assert.equal(issueAudit.n, 1);
	const [revokeAudit] =
		await owner`SELECT count(*)::int AS n FROM gw_audit WHERE org='alpha' AND kind='model_share.revoke' AND actor='operator' AND subject=${unshared.principal} AND request=${cliRevoked} AND payload->>'share'=${cliRevoked}`;
	assert.equal(revokeAudit.n, 1);
	console.log("PASS owner-only-model-share-cli-issue-revoke-audited");

	const catalogResponse = await request(a, "/v1/models");
	assert.equal(catalogResponse.status, 200);
	assert.match(
		catalogResponse.headers.get("x-request-id") ?? "",
		/^[0-9a-f-]{36}$/,
	);
	const catalog = await catalogResponse.json();
	assert.deepEqual(catalog.data, [
		{
			id: alias,
			object: "model",
			owned_by: "glm-chat",
			context_length: 200000,
			max_completion_tokens: 8192,
			input_modalities: ["text", "image"],
			capabilities: { vision: true },
		},
	]);
	const foreignCatalog = await request(foreign, "/v1/models");
	assert.deepEqual((await foreignCatalog.json()).data, []);
	console.log("PASS adapter-catalog-share-filtered-with-request-id");

	const sendsBeforeDenials = sends.length;
	for (const response of [
		await chat(foreign),
		await chat(unshared),
		await request(a, "/v1/chat/completions", { stream: true, model: alias }),
		await chat(a, { unsupported: true }),
		await chat(a, { tools: [{ type: "web_search_preview" }] }),
		await chat(a, {
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image_url",
							image_url: { url: "https://provider.invalid/image.png" },
						},
					],
				},
			],
		}),
	]) {
		const body = await response.json();
		assert.equal(typeof response.headers.get("x-request-id"), "string");
		assert.equal(typeof body.error, "object");
		assert.equal(typeof body.error.message, "string");
		assert.equal(typeof body.error.type, "string");
		assert.equal(typeof body.error.code, "string");
	}
	assert.equal(sends.length, sendsBeforeDenials);
	const [denyCount] =
		await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='call.deny'`;
	assert.ok(denyCount.n >= 1);
	assert.equal(sends.at(-1)?.redirect, undefined, "denials must not dispatch");
	console.log("PASS adapter-preadmission-denials-structured-zero-dispatch");

	assert.throws(() =>
		sanitizeAdapterHeaders({ authorization: "Bearer attacker" }),
	);
	assert.throws(() =>
		sanitizeAdapterHeaders({ "proxy-authorization": "attacker" }),
	);
	console.log("PASS adapter-reserved-hop-by-hop-headers-rejected");

	const splitText =
		'data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","model":"glm-5.3-20250101","choices":[{"index":0,"delta":{"content":"split "},"finish_reason":null}]}\n\n' +
		'data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","model":"glm-5.3-20250101","choices":[{"index":0,"delta":{"content":"stream"},"finish_reason":null}],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n' +
		"data: [DONE]\n\n";
	const splitAt = 19;
	upstream = () =>
		new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(encoder.encode(splitText.slice(0, splitAt)));
					controller.enqueue(encoder.encode(splitText.slice(splitAt)));
					controller.close();
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);
	const beforeStream = sends.length;
	const streamResponse = await chat(a);
	assert.equal(streamResponse.status, 200);
	const streamText = await streamResponse.text();
	assert.match(streamText, /split /);
	assert.match(streamText, /stream/);
	assert.match(streamText, /data: \[DONE\]/);
	assert.match(streamText, /"model":"glm"/);
	assert.doesNotMatch(streamText, /glm-5\.3-20250101/);
	assert.equal(sends.length, beforeStream + 1);
	assert.equal(sends.at(-1)?.headers.get("authorization"), `Bearer ${secret}`);
	assert.equal(sends.at(-1)?.headers.get("content-type"), "application/json");
	assert.equal(sends.at(-1)?.headers.get("accept"), "text/event-stream");
	assert.equal(sends.at(-1)?.body.model, upstreamModel);
	assert.equal(sends.at(-1)?.body.stream, true);
	assert.equal(sends.at(-1)?.redirect, "error");
	const [streamRun] =
		await owner`SELECT outcome FROM gw_run WHERE id=${streamResponse.headers.get("x-stellarc-run-id")}`;
	assert.equal(streamRun.outcome, "completed");
	const [shareAfterStream] =
		await owner`SELECT remaining FROM gw_model_share WHERE id=${cliShare}`;
	assert.equal(shareAfterStream.remaining, 11);
	console.log("PASS adapter-split-chat-sse-usage-terminal-alias-one-debit");

	for (const streamFlag of [false, undefined]) {
		upstream = () =>
			Response.json({
				id: "chatcmpl-json",
				object: "chat.completion",
				model: "glm-5.3-20250202",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "json result" },
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
			});
		const response = await chat(a, { stream: streamFlag });
		assert.equal(response.status, 200);
		const json = await response.json();
		assert.equal(json.model, alias);
		assert.equal(json.choices[0].message.content, "json result");
	}
	console.log("PASS adapter-chat-json-stream-false-and-omitted");

	const imagePayload = `data:image/png;base64,${"a".repeat(90 * 1024)}`;
	const largeMessages = [
		{
			role: "user",
			content: [
				{ type: "text", text: "fixture image only" },
				{ type: "image_url", image_url: { url: imagePayload } },
			],
		},
		{
			role: "tool",
			tool_call_id: "fixture-call",
			content: "x".repeat(20 * 1024),
		},
	];
	upstream = () => sse(emptyTerminal);
	const large = await chat(a, {
		messages: largeMessages,
		tools: [
			{
				type: "function",
				function: { name: "fixture", description: "x".repeat(4096) },
			},
		],
	});
	assert.equal(large.status, 200);
	await large.text();
	assert.ok((sends.at(-1)?.text.length ?? 0) > 64 * 1024);
	assert.ok(sends.at(-1)?.body.tools);
	console.log("PASS adapter-tool-image-body-over-64k-under-body-budget");

	upstream = () =>
		Response.json(
			{
				error: {
					message: "provider raw detail must stay upstream",
					scope: "model",
				},
			},
			{
				status: 429,
				headers: { "retry-after": "30", "content-type": "application/json" },
			},
		);
	const quota = await chat(a);
	assert.equal(quota.status, 429);
	assert.equal(quota.headers.get("retry-after"), "30");
	assert.match(quota.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
	assert.deepEqual(await quota.json(), {
		error: {
			message: "quota_exhausted",
			type: "rate_limit_error",
			code: "quota_exhausted",
			scope: "model",
			reset_at: new Date(1_700_000_000_000 + 30_000).toISOString(),
		},
	});
	console.log("PASS adapter-quota-structured-fixed-clock-reset");

	upstream = () =>
		Response.json(
			{ error: { message: "provider raw detail", scope: "model" } },
			{
				status: 429,
				headers: {
					"ratelimit-reset": "30",
					"content-type": "application/json",
				},
			},
		);
	const deltaQuota = await chat(a);
	assert.equal(deltaQuota.status, 429);
	assert.equal(deltaQuota.headers.get("retry-after"), "30");
	assert.deepEqual(await deltaQuota.json(), {
		error: {
			message: "quota_exhausted",
			type: "rate_limit_error",
			code: "quota_exhausted",
			scope: "model",
			reset_at: new Date(1_700_000_000_000 + 30_000).toISOString(),
		},
	});
	console.log("PASS adapter-quota-ietf-delta-reset-not-epoch");

	upstream = () =>
		Response.json(
			{ error: { message: "provider raw detail", scope: "model" } },
			{
				status: 429,
				headers: {
					"x-ratelimit-reset": "30",
					"content-type": "application/json",
				},
			},
		);
	const unknownReset = await chat(a);
	assert.equal(unknownReset.status, 429);
	assert.equal(unknownReset.headers.get("retry-after"), null);
	assert.deepEqual(await unknownReset.json(), {
		error: {
			message: "upstream_failure",
			type: "rate_limit_error",
			code: "upstream_failure",
		},
	});
	console.log("PASS adapter-quota-unknown-reset-stays-plain-429");

	upstream = () =>
		Response.json(
			{ error: { message: "provider raw detail", scope: "model" } },
			{
				status: 429,
				headers: {
					"x-ratelimit-reset": "9000000000000000",
					"content-type": "application/json",
				},
			},
		);
	const implausibleReset = await chat(a);
	assert.deepEqual(
		[
			implausibleReset.status,
			implausibleReset.headers.get("retry-after"),
			await implausibleReset.json(),
		],
		[
			429,
			null,
			{
				error: {
					message: "upstream_failure",
					type: "rate_limit_error",
					code: "upstream_failure",
				},
			},
		],
	);
	console.log("PASS adapter-quota-implausible-epoch-stays-plain-429");
	upstream = () => sse(emptyTerminal);

	const heldShare = (
		await cli(["issue", alias, "operator", a.principal, "300", "1"])
	).share;
	const finishOriginal = gateway.store.finish;
	const finishing = Promise.withResolvers<void>();
	const releaseFinish = Promise.withResolvers<void>();
	gateway.store.finish = async (id, outcome) => {
		if (outcome === "completed") {
			finishing.resolve();
			await releaseFinish.promise;
		}
		await finishOriginal(id, outcome);
	};
	upstream = () => sse(emptyTerminal);
	const held = await chat(a);
	assert.equal(held.status, 200);
	const heldText = held.text();
	void heldText.catch(() => {});
	try {
		await finishing.promise;
		await cli(["revoke", alias, "operator", heldShare]);
	} finally {
		releaseFinish.resolve();
		gateway.store.finish = finishOriginal;
	}
	const heldOutput = await heldText;
	assert.doesNotMatch(heldOutput, /\[DONE\]/);
	assert.match(heldOutput, /"type":"permission_error"/);
	assert.match(heldOutput, /"code":"model_share_denied"/);
	console.log("PASS adapter-terminal-audit-holds-done-and-postrouting-error");

	const pendingBodies: Response[] = [];
	upstream = () =>
		new Response(new ReadableStream<Uint8Array>({ pull() {} }), {
			headers: { "content-type": "text/event-stream" },
		});
	// One caller has at most four of the eight places, so two fill them.
	const second = await agent();
	for (const caller of [a, second]) {
		await cli(["issue", alias, "operator", caller.principal, "300", "4"]);
		for (let index = 0; index < 4; index++) {
			const response = await chat(caller);
			assert.equal(response.status, 200);
			pendingBodies.push(response);
		}
		const fifth = await chat(caller);
		assert.equal(fifth.status, 429);
		assert.equal(fifth.headers.get("retry-after"), "1");
		assert.deepEqual(await fifth.json(), {
			error: {
				message: "caller_capacity",
				type: "rate_limit_error",
				code: "caller_capacity",
			},
		});
	}
	const capacity = await chat(unshared);
	assert.equal(capacity.status, 429);
	assert.match(capacity.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
	const capacityBody = await capacity.json();
	assert.equal(capacityBody.error.code, "capacity");
	for (const response of pendingBodies) await response.body?.cancel();
	console.log("PASS adapter-preslot-capacity-carries-request-id");
} finally {
	globalThis.fetch = originalFetch;
	await app?.dispose();
	sink.stop(true);
	rmSync(configDir, { recursive: true, force: true });
	await owner.end();
}
