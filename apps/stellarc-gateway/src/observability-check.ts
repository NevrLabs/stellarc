import assert from "node:assert/strict";
import { getMigrations } from "better-auth/db/migration";
import { Tracer } from "effect";
import { Pool } from "pg";
import postgres from "postgres";
import { auditExporter } from "../../../packages/core-auth/src/audit";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { toolApprovalSchema } from "../../../packages/core-auth/src/tool-approval-schema";
import { TelemetryTest } from "../../../packages/telemetry/src/index";
import {
	configuredIntegration,
	configuredWriteFixture,
} from "../../toolgw/src/integrations";
import { gatewayApp, maintenanceTick, requestSpan } from "./main";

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
await owner.unsafe(toolApprovalSchema);
await owner`GRANT SELECT,INSERT,UPDATE ON gw_tool_approval TO gateway_runtime`;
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
	if (String(input) === "https://api.resend.com/domains")
		return Response.json({
			object: "list",
			data: [{ id: "domain-fixture", name: "test.invalid" }],
		});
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
				const before = telemetry.spans.getFinishedSpans().length;
				const transactions = () =>
					telemetry.spans
						.getFinishedSpans()
						.slice(before)
						.filter((span) => span.name === "sql.transaction");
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
				const atHeaders = transactions().length;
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
				// The body re-authorizes after the headers are out, from the
				// stream's own reads: those transactions are the request's too.
				if (mode === "completed" || mode === "failed")
					assert.ok(
						transactions().length > atHeaders,
						`${mode}: the streamed body re-authorized`,
					);
				for (const span of transactions()) {
					assert.equal(
						span.spanContext().traceId,
						traceId,
						`${mode}: streamed sql.transaction carries the request span's traceId`,
					);
					assert.equal(
						span.parentSpanContext?.spanId,
						roots(traceId)[0].spanContext().spanId,
						`${mode}: streamed sql.transaction's parent is the request span`,
					);
				}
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
	// Two requests in flight at once: each one's transactions sit under its
	// own span. A stream is held open while another completes, then resumed;
	// the same fixture gives both the same number of transactions, so one
	// request's transaction parented under the other shows as a count skew.
	await group("overlapping-requests-keep-their-own-parent-spans", async () => {
		const before = telemetry.spans.getFinishedSpans().length;
		const open = async (traceId: string) => {
			const response = await app.handler(
				new Request(`${origin}/orgs/alpha/v1/chat/completions`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.raw}`,
						"content-type": "application/json",
						traceparent: `00-${traceId}-${hex(8)}-01`,
					},
					body: JSON.stringify({
						stream: true,
						model: "glm-5.3",
						messages: [],
					}),
				}),
			);
			assert.equal(response.status, 200);
			return { response, controller: upstream };
		};
		const complete = async (stream: Awaited<ReturnType<typeof open>>) => {
			const reading = stream.response.text();
			stream.controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
			stream.controller.close();
			assert.match(await reading, /\[DONE\]/);
		};
		const first = hex(16);
		const second = hex(16);
		const held = await open(first);
		await complete(await open(second));
		await complete(held);
		for (const traceId of [first, second])
			await until(() => roots(traceId).length > 0, "root span export");
		await new Promise((resolve) => setTimeout(resolve, 100));
		const transactions = telemetry.spans
			.getFinishedSpans()
			.slice(before)
			.filter((span) => span.name === "sql.transaction");
		const counts = [first, second].map((traceId) => {
			const own = transactions.filter(
				(span) => span.spanContext().traceId === traceId,
			);
			for (const span of own)
				assert.equal(
					span.parentSpanContext?.spanId,
					roots(traceId)[0].spanContext().spanId,
					"overlapping: sql.transaction's parent is its own request span",
				);
			return own.length;
		});
		assert.equal(
			counts[0] + counts[1],
			transactions.length,
			"overlapping: every sql.transaction belongs to one of the two requests",
		);
		assert.ok(counts[0] > 1, "overlapping: the held stream re-authorized");
		assert.equal(
			counts[0],
			counts[1],
			"overlapping: no transaction crossed to the other request",
		);
	});
	// ---- 3: admission SQL outside the request's own authorize calls ----------
	// A write fixture and a model share need their own app; the stream groups
	// above rely on the unshared fixture.
	const writes: string[] = [];
	const writeSink = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			writes.push(await request.text());
			return Response.json({ accepted: true });
		},
	});
	const writeEnv = {
		GATEWAY_WRITE_FIXTURE_ORG: "alpha",
		GATEWAY_WRITE_FIXTURE_CONNECTION: "observability-write-1",
		GATEWAY_WRITE_FIXTURE_SINK: `http://127.0.0.1:${writeSink.port}`,
		GATEWAY_WRITE_FIXTURE_SECRET: "fixture-write-secret",
		GATEWAY_WRITE_FIXTURE_LOOPBACK: "1",
	};
	// An operation that runs inline (no approval): a read.
	const readEnv = {
		GATEWAY_RESEND_ORG: "alpha",
		GATEWAY_RESEND_CONNECTION: "observability-read-1",
		GATEWAY_RESEND_SECRET: "fixture-read-secret",
	};
	const shareTelemetry = TelemetryTest();
	const shareApp = await gatewayApp(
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
			GATEWAY_MODEL_SHARE_ORG: "alpha",
			GATEWAY_MODEL_SHARE_CONNECTION: "observability-share-1",
			GATEWAY_APPROVAL_KEY: Buffer.alloc(32, 7).toString("base64"),
			...writeEnv,
			...readEnv,
		},
		{ telemetry: shareTelemetry.layer },
	);
	try {
		const finished = () => shareTelemetry.spans.getFinishedSpans();
		// Every sql.transaction that finished during `work` must sit directly
		// under `root`: one that started a trace of its own fails here. The
		// count is exact, so a lost transaction cannot hide behind a sibling.
		const transactionsUnder = async (
			work: () => Promise<unknown>,
			root: () => { traceId: string; spanId: string },
			what: string,
			count: number,
		) => {
			const before = finished().length;
			await work();
			const { traceId, spanId } = root();
			const transactions = finished()
				.slice(before)
				.filter((span) => span.name === "sql.transaction");
			assert.equal(
				transactions.length,
				count,
				`${what}: ran ${count} admission transactions`,
			);
			for (const span of transactions) {
				assert.equal(
					span.spanContext().traceId,
					traceId,
					`${what} sql.transaction carries the request span's traceId`,
				);
				assert.equal(
					span.parentSpanContext?.spanId,
					spanId,
					`${what} sql.transaction's parent is the request span`,
				);
			}
		};
		const scope = configuredWriteFixture(writeEnv)?.operations[0].scope;
		if (!scope) throw new Error("write fixture configured");
		// The request span of one finished gateway request, by its trace id.
		const requestRoot = (traceId: string) => () => {
			const [root] = finished().filter(
				(span) =>
					span.name === "stellarc.gateway.request" &&
					span.spanContext().traceId === traceId,
			);
			assert.ok(root, "request span exported");
			return root.spanContext();
		};
		// An MCP session for `actions`; each tool call is one gateway request
		// under the given trace id.
		const mcpCaller = async (actions: string[]) => {
			const agent = await shareApp.store.createAgent("operator", actions);
			const key = (await shareApp.store.issue("operator", agent)).raw;
			const headers = {
				authorization: `Bearer ${key}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-11-25",
			};
			const opened = await shareApp.handler(
				new Request(`${origin}/mcp`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-11-25",
							capabilities: {},
							clientInfo: { name: "fixture", version: "1" },
						},
					}),
				}),
			);
			assert.equal(opened.status, 200, "mcp session opened");
			await opened.text();
			const session = opened.headers.get("mcp-session-id") ?? "";
			let id = 1;
			const call = async (traceId: string, name: string, args: unknown) =>
				(
					await shareApp.handler(
						new Request(`${origin}/mcp`, {
							method: "POST",
							headers: {
								...headers,
								"mcp-session-id": session,
								traceparent: `00-${traceId}-${hex(8)}-01`,
							},
							body: JSON.stringify({
								jsonrpc: "2.0",
								id: ++id,
								method: "tools/call",
								params: { name, arguments: args },
							}),
						}),
					)
				).text();
			return { key, call };
		};
		const write = {
			calls: { path: "tools.write_fixture.create", input: { note: "trace" } },
		};
		await group(
			"approved-write-enqueue-sql-transaction-is-child-of-request-span",
			async () => {
				const writer = await mcpCaller(["mcp:status", scope]);
				const traceId = hex(16);
				let text = "";
				// The `mcp:status` admission and the enqueue run: two, so the
				// enqueue cannot be missing behind the status admission.
				await transactionsUnder(
					async () => {
						text = await writer.call(traceId, "call", write);
					},
					requestRoot(traceId),
					"approved-write enqueue",
					2,
				);
				assert.match(text, /approval-required/, "the write froze");
				const [enqueued] =
					await owner`SELECT count(*)::int AS n FROM gw_run WHERE trace=${traceId} AND action=${scope}`;
				assert.equal(enqueued.n, 1, "the enqueue run was admitted");
			},
		);
		// One write end to end: frozen, accepted by its own agent on the
		// machine route, then dispatched through `resume`. Every admission
		// transaction of each request sits under that request's span, the
		// resume's dispatch identity check included.
		await group(
			"approved-write-accept-and-dispatch-sql-transactions-are-children-of-their-request-spans",
			async () => {
				const writer = await mcpCaller([
					"mcp:status",
					scope,
					"approvals:accept",
				]);
				const calledTrace = hex(16);
				let text = "";
				await transactionsUnder(
					async () => {
						text = await writer.call(calledTrace, "call", write);
					},
					requestRoot(calledTrace),
					"tools/call enqueue",
					2,
				);
				const id = /requestId\\?":\\?"([0-9a-f-]{36})/.exec(text)?.[1];
				assert.ok(id, "approval-required carries a requestId");
				const decidedTrace = hex(16);
				await transactionsUnder(
					async () => {
						const decided = await shareApp.handler(
							new Request(`${origin}/v1/approvals/${id}/decide`, {
								method: "POST",
								headers: {
									authorization: `Bearer ${writer.key}`,
									"content-type": "application/json",
									traceparent: `00-${decidedTrace}-${hex(8)}-01`,
								},
								body: JSON.stringify({ action: "accept" }),
							}),
						);
						assert.equal(
							decided.status,
							200,
							"the agent accepted its own write",
						);
						await decided.text();
					},
					requestRoot(decidedTrace),
					"machine accept",
					1,
				);
				const resumedTrace = hex(16);
				// The `mcp:status` admission and the dispatch's identity check.
				await transactionsUnder(
					async () => {
						text = await writer.call(resumedTrace, "resume", { requestId: id });
					},
					requestRoot(resumedTrace),
					"resume dispatch",
					2,
				);
				assert.match(text, /completed/, "the accepted write executed");
				assert.equal(writes.length, 1, "exactly one send");
				const [dispatched] =
					await owner`SELECT count(*)::int AS n FROM gw_run WHERE trace=${resumedTrace} AND action=${scope}`;
				assert.equal(
					dispatched.n,
					1,
					"the dispatch run keeps the resume's trace id",
				);
			},
		);
		// The meta `call` of an operation that runs inline: the request's
		// admission, the run's admission, the dispatch recheck and the
		// recheck before release. The run's finish is on the untraced pool.
		await group(
			"inline-call-sql-transactions-are-children-of-request-span",
			async () => {
				const readScope = configuredIntegration(readEnv)?.operations[0].scope;
				assert.ok(readScope, "read integration configured");
				const reader = await mcpCaller(["mcp:status", readScope]);
				const traceId = hex(16);
				let text = "";
				await transactionsUnder(
					async () => {
						text = await reader.call(traceId, "call", {
							calls: { path: "tools.resend.listDomains", input: {} },
						});
					},
					requestRoot(traceId),
					"inline call",
					4,
				);
				assert.match(text, /domain-fixture/, "the read ran inline");
				const [run] =
					await owner`SELECT outcome FROM gw_run WHERE trace=${traceId} AND action=${readScope}`;
				assert.equal(run?.outcome, "completed", "the inline run completed");
			},
		);
		const policy = shareApp.modelShares;
		if (!policy) throw new Error("share policy configured");
		const shared = await shareApp.store.createAgent("operator", ["llm:stream"]);
		// No gateway route issues or revokes a share today (the operator CLI
		// does, without a tracer): called while a request is in flight, here
		// one adopted from an inbound traceparent, the admission SQL runs
		// under that request's span with no span passed in.
		const callerSpan = () =>
			Tracer.externalSpan({ traceId: hex(16), spanId: hex(8), sampled: true });
		let share = "";
		await group(
			"model-share-issue-sql-transaction-is-child-of-request-span",
			async () => {
				const span = callerSpan();
				await transactionsUnder(
					async () => {
						share = await requestSpan.run(span, () =>
							policy.issue("operator", shared, 60, 1),
						);
					},
					() => span,
					"model-share issue",
					1,
				);
				assert.ok(share, "share issued");
			},
		);
		await group(
			"model-share-revoke-sql-transaction-is-child-of-request-span",
			async () => {
				const span = callerSpan();
				await transactionsUnder(
					() => requestSpan.run(span, () => policy.revoke("operator", share)),
					() => span,
					"model-share revoke",
					1,
				);
				const [row] =
					await owner`SELECT revoked FROM gw_model_share WHERE id=${share}`;
				assert.equal(row.revoked, true, "share revoked");
			},
		);
	} finally {
		await shareApp.dispose();
		writeSink.stop(true);
	}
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
