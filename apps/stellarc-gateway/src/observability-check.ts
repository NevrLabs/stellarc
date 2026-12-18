import assert from "node:assert/strict";
import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import postgres from "postgres";
import { auditExporter } from "../../../packages/core-auth/src/audit";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { TelemetryTest } from "../../../packages/telemetry/src/index";
import { gatewayApp, maintenanceTick } from "./main";

// Gateway observability: the maintenance tick names why audit export is
// pending, and the root request span lives exactly as long as the request,
// streamed body included. LOCAL intercepted upstream and in-memory spans only.
const origin = "https://gateway.invalid";
const issuer = "https://issuer.invalid";
const providerUrl = "https://provider.invalid/v1/chat/completions";
const ownerDsn = process.env.SPIKE_OWNER_DSN;
const runtimeDsn = process.env.SPIKE_RUNTIME_DSN;
if (!ownerDsn || !runtimeDsn)
	throw new Error("SPIKE_OWNER_DSN and SPIKE_RUNTIME_DSN required");
const owner = postgres(ownerDsn, { max: 3, onnotice: () => {} });
const runtimeSql = postgres(runtimeDsn, { max: 2, onnotice: () => {} });
// Each group reports PASS or FAIL and the run continues, so one run lists
// every red group; the exit code is nonzero if any group failed.
const failed: string[] = [];
const group = async (name: string, body: () => Promise<void>) => {
	try {
		await body();
		console.log(`PASS ${name}`);
	} catch (error) {
		failed.push(name);
		console.log(
			`FAIL ${name}: ${error instanceof Error ? error.message : error}`,
		);
	}
};
const pool = new Pool({ connectionString: ownerDsn, max: 2 });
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
await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO gateway_runtime`;
await owner`GRANT SELECT ON gw_installation,gw_identity_binding TO gateway_runtime`;
await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE,DELETE ON "user",account,session,verification TO gateway_runtime`;

// ---- 1: the tick's warning names the export failure ----------------------
// The live cause: an OTLP endpoint that answers /v1/logs with Go's plain 404.
// Run before the gateway exists, so its own export loop cannot drain the batch.
const goNotFound = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: () =>
		new Response("404 page not found\n", {
			status: 404,
			headers: { "content-type": "text/plain; charset=utf-8" },
		}),
});
await group("maintenance-tick-warning-carries-audit-export-error", async () => {
	const [state] =
		await owner`SELECT seq>delivered AS pending FROM gw_audit_state WHERE org='alpha'`;
	assert.equal(state.pending, true, "fixture has a pending audit batch");
	const warnings: string[] = [];
	await maintenanceTick({
		audit: auditExporter(
			runtimeSql,
			`http://127.0.0.1:${goNotFound.port}`,
			() => {},
		),
		store: { recover: async () => {} },
		warn: (message) => warnings.push(message),
	})();
	assert.equal(warnings.length, 1);
	assert.ok(
		warnings[0].startsWith("audit export pending"),
		`tick warning keeps its prefix: ${warnings[0]}`,
	);
	assert.ok(
		warnings[0].includes("HTTP 404") &&
			warnings[0].includes("404 page not found"),
		`tick warning carries the export error's status and body: ${warnings[0]}`,
	);
});
goNotFound.stop(true);

// ---- 2: the root request span ends with the request -----------------------
const sink = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: () => Response.json({}),
});
const telemetry = TelemetryTest();
const app = await gatewayApp(
	{
		GATEWAY_ORIGIN: origin,
		GATEWAY_OIDC_ISSUER: issuer,
		GATEWAY_OIDC_CLIENT: "fixture",
		GATEWAY_OIDC_SECRET: "fixture",
		GATEWAY_AUTH_SECRET: config.secret,
		GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
		GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
		GATEWAY_OIDC_JWKS: config.jwksUri,
		GATEWAY_DATABASE_URL: runtimeDsn,
		OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
		GATEWAY_PROVIDER_URL: providerUrl,
		GATEWAY_PROVIDER_SECRET: "PRIVATE_LOCAL_UPSTREAM_FIXTURE",
		GATEWAY_PROVIDER_MODEL: "glm-5.3",
		GATEWAY_ENABLE_LIVE: "approved",
	},
	{ unsharedStreamFixture: true, telemetry: telemetry.layer },
);
const originalFetch = globalThis.fetch;
let upstream!: ReadableStreamDefaultController<Uint8Array>;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	if (String(input) !== providerUrl) return originalFetch(input, init);
	if (JSON.parse(String(init?.body)).stream !== true)
		return Response.json({
			object: "chat.completion",
			id: "fixture",
			model: "glm-5.3",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "ok" },
					finish_reason: "stop",
				},
			],
		});
	return new Response(
		new ReadableStream<Uint8Array>(
			{
				start(controller) {
					upstream = controller;
				},
			},
			{ highWaterMark: 0 },
		),
		{ headers: { "content-type": "text/event-stream" } },
	);
}) as typeof fetch;
const hex = (bytes: number) =>
	Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
const roots = (traceId: string) =>
	telemetry.spans
		.getFinishedSpans()
		.filter(
			(span) =>
				span.name === "stellarc.gateway.request" &&
				span.spanContext().traceId === traceId,
		);
const until = async (done: () => Promise<boolean> | boolean, what: string) => {
	const deadline = Date.now() + 5000;
	while (!(await done())) {
		if (Date.now() > deadline) assert.fail(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};
try {
	const agent = await app.store.createAgent("operator", ["llm:stream"]);
	const key = await app.store.issue("operator", agent);
	// A plain response: the span ends before the handler resolves.
	await group("plain-response-root-span-exported-once", async () => {
		const traceId = hex(16);
		const spanId = hex(8);
		const models = await app.handler(
			new Request(`${origin}/v1/models`, {
				headers: {
					authorization: `Bearer ${key.raw}`,
					traceparent: `00-${traceId}-${spanId}-01`,
				},
			}),
		);
		assert.equal(models.status, 200);
		assert.equal(
			roots(traceId).length,
			1,
			"plain response: root span exported once by the time the handler resolves",
		);
		assert.equal(roots(traceId)[0].parentSpanContext?.spanId, spanId);
		assert.equal(
			roots(traceId)[0].attributes["http.response.status_code"],
			200,
			"plain response: root span carries the response status",
		);
	});
	// Admission SQL runs on its own pool and runtime, but its transaction is a
	// child of the request span, not a trace of its own.
	await group(
		"admission-sql-transaction-is-child-of-request-span",
		async () => {
			const traceId = hex(16);
			const models = await app.handler(
				new Request(`${origin}/v1/models`, {
					headers: {
						authorization: `Bearer ${key.raw}`,
						traceparent: `00-${traceId}-${hex(8)}-01`,
					},
				}),
			);
			assert.equal(models.status, 200);
			const [root] = roots(traceId);
			assert.ok(root, "request span exported");
			const transactions = telemetry.spans
				.getFinishedSpans()
				.filter(
					(span) =>
						span.name === "sql.transaction" &&
						span.spanContext().traceId === traceId,
				);
			assert.ok(
				transactions.length > 0,
				"admission sql.transaction carries the request span's traceId",
			);
			for (const span of transactions)
				assert.equal(
					span.parentSpanContext?.spanId,
					root.spanContext().spanId,
					"admission sql.transaction's parent is the request span",
				);
		},
	);
	// A JSON (non-streamed) completion: the provider settles before the
	// handler returns, and the span must still end after the status is set.
	await group(
		"json-completion-root-span-exported-once-with-status",
		async () => {
			const traceId = hex(16);
			const completion = await app.handler(
				new Request(`${origin}/orgs/alpha/v1/chat/completions`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.raw}`,
						"content-type": "application/json",
						traceparent: `00-${traceId}-${hex(8)}-01`,
					},
					body: JSON.stringify({ model: "glm-5.3", messages: [] }),
				}),
			);
			assert.equal(completion.status, 200);
			assert.equal((await completion.json()).object, "chat.completion");
			assert.equal(roots(traceId).length, 1, "json completion: root span once");
			assert.equal(
				roots(traceId)[0].attributes["http.response.status_code"],
				200,
				"json completion: root span carries the response status",
			);
		},
	);
	for (const mode of ["completed", "failed", "aborted", "cancelled"] as const)
		await group(
			`${mode}-stream-root-span-exported-once-after-body-settles`,
			async () => {
				const traceId = hex(16);
				const spanId = hex(8);
				const client = new AbortController();
				const response = await app.handler(
					new Request(`${origin}/orgs/alpha/v1/chat/completions`, {
						method: "POST",
						signal: client.signal,
						headers: {
							authorization: `Bearer ${key.raw}`,
							"content-type": "application/json",
							traceparent: `00-${traceId}-${spanId}-01`,
						},
						body: JSON.stringify({
							stream: true,
							model: "glm-5.3",
							messages: [],
						}),
					}),
				);
				assert.equal(response.status, 200);
				const run = response.headers.get("x-stellarc-run-id");
				assert.ok(run, `${mode}: admitted run`);
				// Headers are out, the body is still open: the request is not over.
				assert.equal(
					roots(traceId).length,
					0,
					`${mode}: root span must stay open while the streamed body is open`,
				);
				if (mode === "completed" || mode === "failed") {
					const reading = response.text();
					upstream.enqueue(
						new TextEncoder().encode(
							mode === "completed"
								? "data: [DONE]\n\n"
								: 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
						),
					);
					upstream.close();
					const text = await reading;
					assert.equal(text.includes("[DONE]"), mode === "completed");
				} else if (mode === "aborted") client.abort();
				else await response.body?.cancel();
				const outcome = { completed: "completed", failed: "failed" }[
					mode as string
				];
				await until(
					async () =>
						(await owner`SELECT outcome FROM gw_run WHERE id=${run}`)[0]
							.outcome === (outcome ?? "cancelled"),
					`${mode}: run settles`,
				);
				await until(
					() => roots(traceId).length > 0,
					`${mode}: root span export`,
				);
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.equal(
					roots(traceId).length,
					1,
					`${mode}: root span exported exactly once`,
				);
				assert.equal(roots(traceId)[0].parentSpanContext?.spanId, spanId);
				assert.equal(
					roots(traceId)[0].attributes["http.response.status_code"],
					200,
					`${mode}: streamed root span carries the response status`,
				);
				// Evidence only: which other finished spans share the request's trace.
				if (mode === "completed")
					console.log(
						`INFO completed-trace-spans ${JSON.stringify(
							telemetry.spans
								.getFinishedSpans()
								.filter((span) => span.spanContext().traceId === traceId)
								.map((span) => span.name),
						)}`,
					);
			},
		);
	console.log(
		JSON.stringify({
			realOidc: false,
			realInference: false,
			spans: "IN-MEMORY TelemetryTest EXPORTER",
		}),
	);
} finally {
	globalThis.fetch = originalFetch;
	await app.dispose();
	sink.stop(true);
	await runtimeSql.end();
	await owner.end();
}
if (failed.length) {
	console.log(`FAILED GROUPS: ${failed.join(", ")}`);
	process.exit(1);
}
