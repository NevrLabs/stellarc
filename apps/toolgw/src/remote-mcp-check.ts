import assert from "node:assert/strict";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { configuredVantage } from "./integrations";
import { mcpGateway } from "./mcp";
import { connectRemoteMcp } from "./remote-mcp";
import { needsApproval } from "./tool-surface";

// Metadata-only local fixture MCP server. No external endpoints, no secrets.
// Exercises: discovery, header custody, content/response/time bounds,
// cancellation, redirect refusal, URL custody, config validation,
// upstream-error redaction, pagination bounds.
// Every failure asserts an exact reason, never "any exception".
const MARKER = "SECRET-MARKER-7f31c9";
const passLine = (name: string) => console.log(`PASS ${name}`);
const bounds = {
	messageBytes: 64 * 1024,
	contentItems: 4,
	contentChars: 4096,
	timeoutMillis: 1500,
};

const searchInputSchema = {
	type: "object",
	properties: {
		query: { type: "string", minLength: 1, maxLength: 256 },
	},
	required: ["query"],
	additionalProperties: false,
};
const searchOutputSchema = {
	type: "object",
	properties: {
		results: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "string", maxLength: 128 },
					name: { type: "string", maxLength: 256 },
				},
				required: ["id", "name"],
				additionalProperties: false,
			},
			maxItems: 100,
		},
	},
	required: ["results"],
	additionalProperties: false,
};
const searchAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};
let listCount = 0;
let reflectedAuth: string | null = null;
const mirroredSearchTool = (mode: string) => {
	const input =
		mode === "drift-input"
			? {
					...searchInputSchema,
					properties: {
						query: { type: "string", minLength: 1, maxLength: 255 },
					},
				}
			: searchInputSchema;
	const output =
		mode === "drift-output"
			? {
					...searchOutputSchema,
					properties: {
						results: {
							...searchOutputSchema.properties.results,
							maxItems: 99,
						},
					},
				}
			: searchOutputSchema;
	const annotations =
		mode === "drift-annotations"
			? { ...searchAnnotations, readOnlyHint: false }
			: searchAnnotations;
	return {
		name: mode === "drift-name" ? "search-other" : "search",
		description: "Search inventory",
		inputSchema: input,
		outputSchema: output,
		annotations,
	};
};

let mode = "ok";
let initializeFailureUsed = false;
let holdInitUsed = false;
const seen: Array<{
	method: string;
	auth: string | null;
	delegation: boolean;
}> = [];
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const url = new URL(request.url);
		if (mode === "redirect-init" && seen.length === 0)
			return new Response(null, {
				status: 302,
				headers: { location: `${url.origin}/evil` },
			});
		const message = (await request.json().catch(() => ({}))) as {
			id?: number;
			method?: string;
			params?: {
				cursor?: string;
				name?: string;
				arguments?: { query?: unknown };
			};
		};
		seen.push({
			method: message.method ?? "?",
			auth: request.headers.get("authorization"),
			delegation: request.headers.has("x-stellarc-delegation"),
		});
		switch (message.method) {
			case "initialize":
				if (mode === "hold-init-once" && !holdInitUsed) {
					// PR481-R1-1: hold the first initialize past the fixture's
					// client timeout (1500 ms) so the build fails with
					// remote_timeout and effect memoizes the failed build. Never
					// respond: a late response would race the client abort.
					holdInitUsed = true;
					await new Promise(() => {});
				}
				if (mode === "fail-init-once" && !initializeFailureUsed) {
					initializeFailureUsed = true;
					return Response.json(
						{
							jsonrpc: "2.0",
							id: message.id,
							error: { code: -32000, message: "fixture initialize failure" },
						},
						{ status: 503 },
					);
				}
				return Response.json({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "fixture-remote", version: "0" },
					},
				});
			case "notifications/initialized":
				return new Response(null, { status: 202 });
			case "tools/list": {
				if (mode === "hostile")
					return Response.json(
						{
							jsonrpc: "2.0",
							error: {
								code: -32000,
								message: `upstream failure ${MARKER} host=10.0.0.9 key=AKIAEXAMPLE`,
							},
						},
						{ status: 500 },
					);
				if (mode === "paginate") {
					const cursor = Number(message.params?.cursor ?? 0);
					return Response.json({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							tools: [
								{
									name: `page_${cursor}`,
									description: "p",
									inputSchema: { type: "object" },
								},
							],
							nextCursor: String(cursor + 1),
						},
					});
				}
				if (mode === "oversize")
					return Response.json({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							tools: [
								{
									name: "big",
									description: "x".repeat(256 * 1024),
									inputSchema: { type: "object" },
								},
							],
						},
					});
				listCount++;
				const effectiveMode =
					mode.startsWith("drift-after-") && listCount % 2 === 0
						? mode.replace("drift-after-", "drift-")
						: mode.replace(/^drift-after-/, "ok");
				return Response.json({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						tools: [
							{
								name: "fixture_meta",
								description: "metadata only",
								inputSchema: { type: "object", additionalProperties: false },
							},
							mirroredSearchTool(effectiveMode),
						],
					},
				});
			}
			case "tools/call": {
				if (mode === "hang") await new Promise(() => {});
				if (message.params?.name === "search") {
					if (mode === "call-hostile")
						return Response.json(
							{
								jsonrpc: "2.0",
								id: message.id,
								error: {
									code: -32000,
									message: `upstream failure ${request.headers.get("authorization") ?? ""}`,
								},
							},
							{ status: 500 },
						);
					const query = message.params.arguments?.query;
					const value =
						mode === "bad-structured"
							? { results: [{ id: "bad" }] }
							: mode === "reflect-secret"
								? {
										results: [
											{
												id: "reflected",
												name: request.headers.get("authorization") ?? "missing",
											},
										],
									}
								: {
										results: [
											{
												id: "inventory-1",
												name: `inventory ${String(query ?? "")}`,
											},
										],
									};
					if (mode === "reflect-secret" || mode === "reflect-envelope-secret")
						reflectedAuth = request.headers.get("authorization");
					const text =
						mode === "reflect-envelope-secret"
							? (request.headers.get("authorization") ?? "missing")
							: JSON.stringify(value);
					return Response.json({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							content: [
								{ type: "text", text: mode === "iserror" ? "partial" : text },
							],
							structuredContent: value,
							...(mode === "iserror" ? { isError: true } : {}),
						},
					});
				}
				if (mode === "toomany")
					return Response.json({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							content: Array.from({ length: bounds.contentItems + 1 }, () => ({
								type: "text",
								text: "x",
							})),
						},
					});
				return Response.json({
					jsonrpc: "2.0",
					id: message.id,
					result: { content: [{ type: "text", text: "fixture-ok" }] },
				});
			}
			default:
				return Response.json({
					jsonrpc: "2.0",
					id: message.id,
					error: { code: -32601, message: "method not found" },
				});
		}
	},
});
console.log("STAGE fixture server", server.port);
const fixtureUrl = `http://127.0.0.1:${server.port}/mcp`;

console.log("STAGE connect");
const remote = await connectRemoteMcp(
	{
		url: fixtureUrl,
		headers: { authorization: "Bearer fixture-remote-credential" },
	},
	bounds,
);
const tools = await remote.listTools();
assert(
	tools.some((tool) => tool.name === "fixture_meta"),
	"fixture tool discovered",
);

console.log("STAGE custody");
assert(
	seen.every((r) => r.auth === "Bearer fixture-remote-credential"),
	"only the server-configured credential header reaches the remote server",
);
assert(
	seen.every((r) => !r.delegation),
	"no gateway caller headers are forwarded",
);

console.log("STAGE call");
const result = await remote.callTool(tools[0], {});
const first = result.content?.[0];
assert(first && "text" in first && first.text === "fixture-ok");

console.log("STAGE describe");
const info = await remote.describe();
assert(info.serverInfo?.name === "fixture-remote");
assert(info.protocolVersion === "2025-11-25");

console.log("STAGE content bound");
mode = "toomany";
await assert.rejects(
	() => remote.callTool(tools[0], {}),
	(error: Error) => error.message === "remote_content_items",
);

console.log("STAGE response bound");
mode = "oversize";
await assert.rejects(
	() => remote.listTools(),
	(error: Error) => error.message === "remote_limit",
);

console.log("STAGE deadline");
mode = "hang";
await assert.rejects(
	() => remote.callTool(tools[0], {}),
	(error: Error) => error.message === "remote_timeout",
);
mode = "ok";

console.log("STAGE cancellation");
mode = "hang";
const controller = new AbortController();
setTimeout(() => controller.abort(), 120);
const started = Date.now();
await assert.rejects(
	() => remote.callTool(tools[0], {}, controller.signal),
	(error: Error) => error.message === "cancelled",
);
assert(Date.now() - started < 1000, "abort interrupts the in-flight call");
mode = "ok";

console.log("STAGE pre-aborted signal");
{
	const before = seen.length;
	const dead = new AbortController();
	dead.abort();
	await assert.rejects(
		() => remote.callTool(tools[0], {}, dead.signal),
		(error: Error) => error.message === "cancelled",
	);
	assert(seen.length === before, "no request leaves for an aborted call");
}

console.log("STAGE url custody");
await assert.rejects(
	() =>
		connectRemoteMcp({ url: "http://192.0.2.10/mcp" }, bounds).then((r) =>
			r.dispose(),
		),
	/error: remote_url_denied|remote_url_denied/,
);

console.log("STAGE url credentials/query/fragment");
for (const url of [
	`http://user:secret@127.0.0.1:${server.port}/mcp`,
	`${fixtureUrl}?token=secret`,
	`${fixtureUrl}#fragment`,
])
	await assert.rejects(
		() => connectRemoteMcp({ url }, bounds).then((r) => r.dispose()),
		(error: Error) => error.message === "remote_url_denied",
	);

console.log("STAGE header validation");
const badHeaders: Array<Record<string, string>> = [
	{ "mcp-custom": "x" },
	{ "bad name": "x" },
	{ "x-inject": "a\r\nb" },
	{ "": "x" },
	{ "mcp-session-id ": "1" },
];
for (const headers of badHeaders)
	await assert.rejects(
		() =>
			connectRemoteMcp({ url: fixtureUrl, headers }, bounds).then((r) =>
				r.dispose(),
			),
		(error: Error) => error.message === "remote_header_denied",
	);

console.log("STAGE bounds validation");
for (const bad of [
	{ ...bounds, messageBytes: 0 },
	{ ...bounds, messageBytes: Number.NaN },
	{ ...bounds, messageBytes: 1.5 },
	{ ...bounds, messageBytes: 2 ** 53 },
	{ ...bounds, contentItems: -1 },
	{ ...bounds, contentItems: Number.POSITIVE_INFINITY },
	{ ...bounds, contentChars: 0 },
	{ ...bounds, timeoutMillis: 0 },
	{ ...bounds, timeoutMillis: Number.NaN },
])
	await assert.rejects(
		() => connectRemoteMcp({ url: fixtureUrl }, bad).then((r) => r.dispose()),
		(error: Error) => error.message === "remote_bounds_invalid",
	);
{
	const ceiling = await connectRemoteMcp(
		{ url: fixtureUrl },
		{ ...bounds, messageBytes: 16 * 1024 * 1024 },
	);
	await ceiling.dispose();
}

console.log("STAGE redirect refusal");
mode = "redirect-init";
seen.length = 0;
const redirected = await connectRemoteMcp(
	{
		url: fixtureUrl,
		headers: { authorization: "Bearer fixture-remote-credential" },
	},
	bounds,
);
await assert.rejects(
	() => redirected.listTools(),
	(error: Error) => error.message === "remote_failure",
);
await redirected.dispose();
mode = "ok";

console.log("STAGE hostile error redaction");
mode = "hostile";
{
	const hostile = await remote.listTools().then(
		() => null,
		(error: unknown) => error,
	);
	assert(hostile instanceof Error, "hostile response must fail");
	assert(
		hostile.message === "remote_http_status",
		`exact sanitized failure, got: ${hostile.message}`,
	);
	assert(
		!`${hostile.message}\n${hostile.stack ?? ""}`.includes(MARKER),
		"upstream body content must not leak through the failure",
	);
}
mode = "ok";

console.log("STAGE pagination bound");
mode = "paginate";
await assert.rejects(
	() => remote.listTools(),
	(error: Error) => error.message === "remote_limit",
);
mode = "ok";

console.log("STAGE mirrored fixture startup and caller-filtered surface");
mode = "ok";
const gatewayOrigin = "https://gateway.invalid";
const vantageSecret = "vantage-fixture-secret-9c17";
const vantageEnv = {
	GATEWAY_VANTAGE_ORG: "alpha",
	GATEWAY_VANTAGE_CONNECTION: "fixture",
	GATEWAY_VANTAGE_URL: fixtureUrl,
	GATEWAY_VANTAGE_SECRET: vantageSecret,
	GATEWAY_VANTAGE_LOOPBACK: "1",
};
const mirrored = await configuredVantage(vantageEnv);
assert(mirrored, "vantage fixture binding configured");
const mirroredOperation = mirrored.operations[0];
assert(mirroredOperation, "mirrored operation exists");
assert.equal(mirroredOperation.definition.kind, "mcp");
assert.equal(mirroredOperation.definition.effectClass, "none");
assert.equal(mirroredOperation.definition.approval, undefined);
assert.equal(
	needsApproval(mirroredOperation.definition),
	false,
	"the read-only fixture mirror can never create an approval projection",
);
assert(
	mirroredOperation.mirrored.available(),
	"startup tools/list accepts the exact pinned tool",
);
const pinnedRevision = mirroredOperation.revision;
const ownerDsn = process.env.SPIKE_OWNER_DSN;
const runtimeDsn = process.env.SPIKE_RUNTIME_DSN;
assert.ok(ownerDsn && runtimeDsn, "disposable owner/runtime DSNs required");
const owner = postgres(ownerDsn, { max: 2, onnotice: () => {} });
await owner.unsafe(gatewaySchema);
await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO gateway_runtime`;
await owner`GRANT SELECT ON gw_installation TO gateway_runtime`;
await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
const runtimeSql = postgres(runtimeDsn, { max: 3, onnotice: () => {} });
const authorityStore = gatewayStore(
	runtimeSql,
	undefined,
	new Map([["alpha", new Set([mirroredOperation.scope])]]),
);
await authorityStore.bootstrap("operator", "approved-sub", "alpha");
const auditAgent = await authorityStore.createAgent("operator", [
	"mcp:status",
	mirroredOperation.scope,
]);
const auditCredential = await authorityStore.issue("operator", auditAgent);

const memoMap = Effect.runSync(Layer.makeMemoMap);
const mirroredGateway = mcpGateway(
	gatewayOrigin,
	Layer.empty,
	memoMap,
	mirrored,
);
const stateless = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientCapabilities": {},
};
const wireHeaders = (
	method: string,
	name?: string,
): Record<string, string> => ({
	"content-type": "application/json",
	accept: "application/json, text/event-stream",
	"mcp-protocol-version": "2026-07-28",
	"mcp-method": method,
	...(name ? { "mcp-name": name } : {}),
});
const parseReply = (text: string) =>
	JSON.parse(
		text.startsWith("{")
			? text
			: (
					text.split("\n").find((line) => line.startsWith("data: ")) ?? ""
				).slice(6),
	) as {
		result?: {
			content: { type: string; text: string }[];
			structuredContent?: unknown;
			isError?: boolean;
			tools?: { name: string }[];
		};
		error?: { code: number; message: string };
	};
type MirroredInvocation = Parameters<typeof mirroredGateway.handler>[1];
type Probe = {
	authorizations: (string | undefined)[];
	finished: [string, string][];
	rechecks: string[];
};
const probe = (readable: string[]): [Probe, MirroredInvocation] => {
	const seenProbe: Probe = {
		authorizations: [],
		finished: [],
		rechecks: [],
	};
	let runs = 0;
	return [
		seenProbe,
		{
			authorize: async (scope) => {
				seenProbe.authorizations.push(scope);
				return { runId: `mirrored-run-${++runs}` };
			},
			recheck: async (scope) => {
				seenProbe.rechecks.push(scope);
			},
			canReadOperation: (scope) => readable.includes(scope),
			finish: async (id, outcome) => {
				seenProbe.finished.push([id, outcome]);
			},
			credential: async () => "caller-credential-that-must-not-leave",
			trace: "",
			signal: new AbortController().signal,
			requestId: "mirrored-request",
			caller: "principal:actor",
			actor: "actor",
			subject: "subject",
			org: "alpha",
		},
	];
};
const auditRequestId = "mirrored-audit-request";
const auditTrace = "mirrored-audit-trace";
const dbInvocation: MirroredInvocation = {
	authorize: async (scope = "mcp:status") =>
		authorityStore.authorize(
			auditCredential.raw,
			"alpha",
			scope,
			auditRequestId,
			auditTrace,
			undefined,
			true,
		),
	recheck: async (scope) => {
		await authorityStore.authorize(
			auditCredential.raw,
			"alpha",
			scope,
			auditRequestId,
			auditTrace,
			undefined,
			false,
		);
	},
	canReadOperation: (scope) => scope === mirroredOperation.scope,
	finish: (id, outcome) => authorityStore.finish(id, outcome),
	credential: async () => auditCredential.raw,
	trace: auditTrace,
	signal: new AbortController().signal,
	requestId: auditRequestId,
	caller: `principal:${auditAgent}`,
	actor: auditAgent,
	subject: auditAgent,
	org: "alpha",
};

const directList = async (invocation: MirroredInvocation) => {
	const response = await mirroredGateway.handler(
		new Request(`${gatewayOrigin}/mcp`, {
			method: "POST",
			headers: wireHeaders("tools/list"),
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 42,
				method: "tools/list",
				params: { _meta: stateless },
			}),
		}),
		invocation,
	);
	assert.equal(response.status, 200);
	return parseReply(await response.text());
};
const direct = async (
	invocation: MirroredInvocation,
	name: string,
	args: unknown,
) => {
	const response = await mirroredGateway.handler(
		new Request(`${gatewayOrigin}/mcp`, {
			method: "POST",
			headers: wireHeaders("tools/call", name),
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 41,
				method: "tools/call",
				params: { name, arguments: args, _meta: stateless },
			}),
		}),
		invocation,
	);
	assert.equal(response.status, 200);
	const text = await response.text();
	return { text, reply: parseReply(text) };
};
const structured = <T>(reply: ReturnType<typeof parseReply>): T =>
	reply.result?.structuredContent as T;
const executionValue = <T>(reply: ReturnType<typeof parseReply>): T =>
	structured<{ execution: { value: T } }>(reply).execution.value;
const asInput = (path: string, input: unknown) => ({
	calls: { path, input },
});
const assertNoVantageSecret = (value: unknown) => {
	const rendered = JSON.stringify(value);
	assert(!rendered.includes(vantageSecret), "fixture bearer must not appear");
	assert(
		!rendered.includes(`Bearer ${vantageSecret}`),
		"resolved authorization header must not appear",
	);
};
const upstreamCallCount = () =>
	seen.filter((entry) => entry.method === "tools/call").length;
const upstreamListCount = () =>
	seen.filter((entry) => entry.method === "tools/list").length;

// Warm the lazy MCP layer once, as the existing surface probe does.
const [hiddenProbe, hiddenInvocation] = probe([]);
await mirroredGateway.handler(
	new Request(`${gatewayOrigin}/mcp`, {
		method: "POST",
		headers: wireHeaders("tools/list"),
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 40,
			method: "tools/list",
			params: { _meta: stateless },
		}),
	}),
	hiddenInvocation,
);

const beforeHiddenLists = upstreamListCount();
const hiddenList = await directList(hiddenInvocation);
assert.equal(
	upstreamListCount(),
	beforeHiddenLists,
	"direct tools/list does not touch upstream for an ungranted caller",
);
const hiddenSearch = await direct(hiddenInvocation, "search", {
	query: "vantage",
});
assert.deepEqual(
	structured<{ items: unknown[] }>(hiddenSearch.reply).items,
	[],
);
const hiddenDescribe = await direct(hiddenInvocation, "describe", {
	paths: ["tools.vantage.search"],
});
const missingDescribe = await direct(hiddenInvocation, "describe", {
	paths: ["tools.vantage.searchz"],
});
const normalizePath = (value: unknown, path: string) =>
	JSON.parse(
		JSON.stringify(value).replaceAll(path, "tools.vantage.X"),
	) as unknown;
assert.deepEqual(
	normalizePath(
		hiddenDescribe.reply.result?.structuredContent,
		"tools.vantage.search",
	),
	normalizePath(
		missingDescribe.reply.result?.structuredContent,
		"tools.vantage.searchz",
	),
	"hidden and unknown mirrored paths answer identically",
);
const beforeHiddenCalls = upstreamCallCount();
const hiddenCall = await direct(
	hiddenInvocation,
	"call",
	asInput("tools.vantage.search", { query: "inventory" }),
);
assert.equal(
	executionValue<{ error?: { kind: string } }>(hiddenCall.reply).error?.kind,
	"UnknownTool",
);
assert.equal(upstreamCallCount(), beforeHiddenCalls);
assert.equal(
	upstreamListCount(),
	beforeHiddenLists,
	"a caller with no mirrored grant never causes upstream discovery",
);
assert.equal(hiddenProbe.authorizations.length, 0, "hidden call admits no run");
assert.deepEqual(
	hiddenList.result?.tools?.map((tool) => tool.name),
	["skills", "search", "describe", "call", "execute", "resume"],
	"direct tools/list still exposes only meta-tools",
);
passLine(
	"mirrored-hidden-and-unknown-answer-identically-without-auth-or-upstream",
);

const [grantedProbe, grantedInvocation] = probe([mirroredOperation.scope]);
const beforeGrantedList = upstreamListCount();
const grantedList = await directList(grantedInvocation);
assert.equal(
	upstreamListCount(),
	beforeGrantedList + 1,
	"direct tools/list performs the upstream comparison for a granted caller",
);
assert.deepEqual(
	grantedList.result?.tools?.map((tool) => tool.name),
	["skills", "search", "describe", "call", "execute", "resume"],
	"direct tools/list never exposes the mirrored operation as a direct tool",
);
const grantedSearch = await direct(grantedInvocation, "search", {
	query: "vantage",
});
const searchItems = structured<{
	items: { path: string; description: string; input: string }[];
}>(grantedSearch.reply).items;
assert.deepEqual(
	searchItems.map((item) => item.path),
	["tools.vantage.search"],
);
assertNoVantageSecret(grantedSearch.reply);
const inventorySearch = await direct(grantedInvocation, "search", {
	query: "fixture_meta",
});
assert.deepEqual(
	structured<{ items: unknown[] }>(inventorySearch.reply).items,
	[],
	"the upstream server's unmirrored inventory is never exposed",
);
const inventoryDescribe = await direct(grantedInvocation, "describe", {
	paths: ["tools.vantage.fixture_meta"],
});
assert.deepEqual(
	structured<{ items: unknown[]; missing: unknown[] }>(inventoryDescribe.reply)
		.items,
	[],
);
passLine("mirrored-surface-exposes-only-the-explicit-operation");

const grantedDescribe = await direct(grantedInvocation, "describe", {
	paths: ["tools.vantage.search"],
});
assert.deepEqual(grantedDescribe.reply.result?.structuredContent, {
	items: [
		{
			path: "tools.vantage.search",
			description:
				"Search the Vantage inventory as id/name pairs using a bounded query.",
			signature:
				"(input: { query: string }) => Promise<{ results: { id: string; name: string }[] }>",
		},
	],
	namespaces: [{ path: "tools.vantage", app: "vantage" }],
	missing: [],
});
assertNoVantageSecret(grantedDescribe.reply);
const callsBeforeGood = upstreamCallCount();
const authBeforeGood = grantedProbe.authorizations.length;
const good = await direct(
	grantedInvocation,
	"call",
	asInput("tools.vantage.search", { query: "actuator" }),
);
assert.deepEqual(executionValue(good.reply), {
	path: "tools.vantage.search",
	ok: true,
	value: {
		results: [{ id: "inventory-1", name: "inventory actuator" }],
	},
});
assert.equal(upstreamCallCount(), callsBeforeGood + 1);
assert.equal(grantedProbe.authorizations.length, authBeforeGood + 1);
assert.equal(grantedProbe.authorizations.at(-1), mirroredOperation.scope);
assert.deepEqual(
	grantedProbe.rechecks.filter((scope) => scope === mirroredOperation.scope)
		.length,
	2,
	"dispatch and release both revalidate authority",
);
assert.equal(grantedProbe.finished.at(-1)?.[1], "completed");
assertNoVantageSecret(good.reply);
passLine("mirrored-list-and-call-use-the-server-owned-binding");

const invalidInputs = [
	{ query: "" },
	{ query: "actuator", endpoint: "http://192.0.2.10/mcp" },
	{ query: "actuator", authorization: vantageSecret },
];
for (const input of invalidInputs) {
	const beforeCalls = upstreamCallCount();
	const beforeAuth = grantedProbe.authorizations.length;
	const invalid = await direct(
		grantedInvocation,
		"call",
		asInput("tools.vantage.search", input),
	);
	assert.equal(
		executionValue<{ error?: { kind: string } }>(invalid.reply).error?.kind,
		"InvalidInput",
	);
	assert.equal(upstreamCallCount(), beforeCalls);
	assert.equal(grantedProbe.authorizations.length, beforeAuth);
}
passLine("mirrored-public-input-validation-precedes-authority-and-dispatch");

const program = await direct(grantedInvocation, "execute", {
	code: `const found = await tools.search({ query: "vantage" }); const value = await tools.vantage.search({ query: "code" }); return { paths: found.items.map((item) => item.path), value };`,
});
assert.deepEqual(
	executionValue<{ paths: string[]; value: unknown }>(program.reply),
	{
		paths: ["tools.vantage.search"],
		value: {
			results: [{ id: "inventory-1", name: "inventory code" }],
		},
	},
);
const hiddenProgram = await direct(hiddenInvocation, "execute", {
	code: `const found = await tools.search({ query: "vantage" }); let called = "no"; try { await tools.vantage.search({ query: "code" }); called = "yes"; } catch { called = "refused"; } return { count: found.items.length, called };`,
});
assert.deepEqual(
	executionValue<{ count: number; called: string }>(hiddenProgram.reply),
	{ count: 0, called: "refused" },
);
passLine("mirrored-in-program-discovery-and-dispatch-use-the-same-projection");

console.log("STAGE mirrored startup and drift refusal");
mode = "drift-annotations";
const startupDrifted = await configuredVantage({
	...vantageEnv,
	GATEWAY_VANTAGE_CONNECTION: "startup-drift",
});
assert(startupDrifted, "startup drift binding configured");
assert.equal(
	startupDrifted.operations[0]?.mirrored.available(),
	false,
	"startup tools/list marks annotations drift unavailable",
);
await startupDrifted.dispose();
mode = "ok";
await mirrored.refresh(undefined, { force: true });
assert(mirroredOperation.mirrored.available());

for (const kind of ["name", "input", "output", "annotations"] as const) {
	mode = `drift-${kind}`;
	const driftInvocation = {
		...grantedInvocation,
		actor: `drift-surface-${kind}`,
	};
	const driftedSearch = await direct(driftInvocation, "search", {
		query: "vantage",
	});
	assert.deepEqual(
		structured<{ items: unknown[] }>(driftedSearch.reply).items,
		[],
		`${kind} drift hides the operation`,
	);
	const driftedCall = await direct(
		grantedInvocation,
		"call",
		asInput("tools.vantage.search", { query: "drift" }),
	);
	assert.equal(
		executionValue<{ error?: { kind: string } }>(driftedCall.reply).error?.kind,
		"UnknownTool",
		`${kind} drift is hidden before dispatch`,
	);
	assert.equal(mirroredOperation.mirrored.available(), false);
	assert.equal(
		mirroredOperation.revision,
		pinnedRevision,
		"drift never mutates the definition revision",
	);
	mode = "ok";
	await mirrored.refresh(undefined, { force: true });
	assert(mirroredOperation.mirrored.available());

	mode = `drift-after-${kind}`;
	listCount = 0;
	const beforeCalls = upstreamCallCount();
	// A fresh caller: the per-caller refresh bound would otherwise skip the
	// surfacing list, shifting the fixture's list parity so the drift would
	// land on the surfacing list instead of the dispatch re-list.
	const dispatchDrift = await direct(
		{ ...grantedInvocation, actor: `drift-dispatch-${kind}` },
		"call",
		asInput("tools.vantage.search", { query: "drift" }),
	);
	assert.equal(
		executionValue<{ error?: { kind: string } }>(dispatchDrift.reply).error
			?.kind,
		"ToolFailure",
		`${kind} drift immediately before dispatch is refused`,
	);
	assert.equal(
		upstreamCallCount(),
		beforeCalls,
		`${kind} drift never reaches tools/call`,
	);
	assert.equal(mirroredOperation.mirrored.available(), false);
	mode = "ok";
	await mirrored.refresh(undefined, { force: true });
	assert(mirroredOperation.mirrored.available());
}
passLine("mirrored-four-field-drift-refuses-list-and-dispatch");

console.log("STAGE mirrored reflection and failure opacity");
const failureModes = [
	"reflect-secret",
	"reflect-envelope-secret",
	"call-hostile",
	"bad-structured",
	"drift-after-output",
] as const;
const failureOutcomes: string[] = [];
for (const failureMode of failureModes) {
	mode = failureMode;
	if (failureMode.startsWith("drift-after-")) listCount = 0;
	reflectedAuth = null;
	const failed = await direct(
		{ ...grantedInvocation, actor: `opacity-${failureMode}` },
		"call",
		asInput("tools.vantage.search", { query: "opacity" }),
	);
	const outcome = executionValue<{
		ok: boolean;
		error?: { kind: string; message: string };
	}>(failed.reply);
	assert.equal(outcome.ok, false, failureMode);
	assert.equal(outcome.error?.kind, "ToolFailure", failureMode);
	assertNoVantageSecret(failed.reply);
	assertNoVantageSecret(failed.text);
	failureOutcomes.push(JSON.stringify(outcome.error));
	if (failureMode === "reflect-secret")
		assert.equal(
			reflectedAuth,
			`Bearer ${vantageSecret}`,
			"the fixture really reflected the configured bearer",
		);
	mode = "ok";
	await mirrored.refresh(undefined, { force: true });
}
assert.equal(new Set(failureOutcomes).size, 1, "failure details are opaque");
assertNoVantageSecret(grantedProbe);
assert(
	seen.every((entry) => entry.auth !== "caller-credential-that-must-not-leave"),
	"the caller credential never reaches the upstream fixture",
);
assert(
	seen.some((entry) => entry.auth === `Bearer ${vantageSecret}`),
	"the server-owned fixture bearer is the one upstream sees",
);
passLine(
	"mirrored-reflected-secret-is-refused-before-transform-and-failures-are-opaque",
);

console.log("STAGE upstream client rebuild recovers a one-shot failure");
mode = "fail-init-once";
initializeFailureUsed = false;
const initializeBeforeRecover = seen.filter(
	(entry) => entry.method === "initialize",
).length;
const recovering = await configuredVantage({
	...vantageEnv,
	GATEWAY_VANTAGE_CONNECTION: "recovering-fixture",
});
assert(recovering, "recovering fixture binding configured");
assert.equal(
	recovering.operations[0]?.mirrored.available(),
	true,
	"a one-shot upstream initialize failure is rebuilt and retried",
);
assert(
	seen.filter((entry) => entry.method === "initialize").length >=
		initializeBeforeRecover + 2,
	"the retried refresh uses a rebuilt upstream client",
);
await recovering.dispose();
mode = "ok";
await mirrored.refresh(undefined, { force: true });
passLine("mirrored-one-shot-upstream-failure-rebuilds-and-recovers");

console.log("STAGE a timed-out build is rebuilt, never cached (PR481-R1-1)");
mode = "hold-init-once";
holdInitUsed = false;
const holding = await configuredVantage({
	...vantageEnv,
	GATEWAY_VANTAGE_CONNECTION: "holding-fixture",
});
assert(holding, "holding fixture binding configured");
assert.equal(
	holding.operations[0]?.mirrored.available(),
	true,
	"a timed-out upstream build is rebuilt and retried, never cached",
);
await holding.dispose();
mode = "ok";
await mirrored.refresh(undefined, { force: true });
passLine("mirrored-timed-out-build-rebuilds-and-recovers");

console.log("STAGE caller-driven refresh is bounded");
await mirrored.refresh(undefined, { force: true });
// Warm this caller's refresh window first: the assertion proves searches
// INSIDE the window cause no re-list, and the window is wall-clock, so the
// stage must not depend on how long earlier stages took.
await direct(grantedInvocation, "search", { query: "vantage" });
const beforeBoundedLists = upstreamListCount();
for (let i = 0; i < 3; i++)
	await direct(grantedInvocation, "search", { query: "vantage" });
assert.equal(
	upstreamListCount(),
	beforeBoundedLists,
	"caller-driven searches inside the one-second refresh window cause no re-list",
);
const beforeOtherCaller = upstreamListCount();
await direct(
	{ ...grantedInvocation, actor: "other-bounded-caller" },
	"search",
	{ query: "vantage" },
);
assert.equal(
	upstreamListCount(),
	beforeOtherCaller + 1,
	"the bound is per caller: a different caller's own refresh is not throttled",
);
passLine("mirrored-caller-driven-refresh-is-bounded");

console.log("STAGE caller abort does not hide a healthy operation");
await mirrored.refresh(undefined, { force: true });
assert(mirroredOperation.mirrored.available());
const abortedRefresh = new AbortController();
abortedRefresh.abort();
const beforeAbortLists = upstreamListCount();
await mirrored.refresh(abortedRefresh.signal, { force: true });
assert.equal(
	upstreamListCount(),
	beforeAbortLists,
	"a pre-aborted refresh sends no upstream request",
);
assert.equal(
	mirroredOperation.mirrored.available(),
	true,
	"one aborted caller cannot hide a healthy mirrored operation",
);
// The dispatch-time listing is also a caller path: an aborted dispatch must
// not hide the operation for anyone else either.
const abortedDispatch = await mirroredOperation.mirrored
	.call({ query: "x" }, abortedRefresh.signal, async () => {})
	.then(
		() => "completed",
		(error: unknown) => (error as Error).message,
	);
assert.equal(
	abortedDispatch,
	"remote_unavailable",
	"an aborted dispatch fails with the typed unavailable failure",
);
assert.equal(
	mirroredOperation.mirrored.available(),
	true,
	"an aborted dispatch cannot hide a healthy mirrored operation",
);
const afterAbortSearch = await direct(grantedInvocation, "search", {
	query: "vantage",
});
assert.deepEqual(
	structured<{ items: { path: string }[] }>(afterAbortSearch.reply).items.map(
		(item) => item.path,
	),
	["tools.vantage.search"],
	"the healthy operation remains visible after another caller aborts",
);
passLine("mirrored-caller-abort-does-not-hide-healthy-operation");

console.log("STAGE a persistent upstream failure rebuilds once per call");
await mirrored.refresh(undefined, { force: true });
mode = "hostile";
const initializesBefore = () =>
	seen.filter((entry) => entry.method === "initialize").length;
const initializeBeforePersistent = initializesBefore();
const listsBeforePersistent = upstreamListCount();
const persistentFailure = await mirroredOperation.mirrored
	.call({ query: "x" }, new AbortController().signal, async () => {})
	.then(
		() => undefined,
		(error: unknown) => error,
	);
assert(
	persistentFailure instanceof Error &&
		persistentFailure.message === "remote_unavailable",
	"a persistent upstream failure ends in the typed remote_unavailable failure",
);
assert.equal(
	initializesBefore() - initializeBeforePersistent,
	1,
	"a failing call rebuilds the upstream client exactly once",
);
assert.equal(
	upstreamListCount() - listsBeforePersistent,
	2,
	"a failing call is one attempt plus one retry, never a rebuild loop",
);
mode = "ok";
await mirrored.refresh(undefined, { force: true });
passLine("mirrored-persistent-upstream-failure-rebuilds-once-per-call");

console.log("STAGE transient hide is per connection and has a ceiling");
const second = await configuredVantage({
	...vantageEnv,
	GATEWAY_VANTAGE_CONNECTION: "second-fixture",
});
assert(second, "second connection configured");
assert.equal(second.operations[0]?.mirrored.available(), true);
mode = "hostile";
await mirrored.refresh(undefined, { force: true });
assert.equal(
	mirroredOperation.mirrored.available(),
	false,
	"a failed listing hides the operation inside the transient window",
);
assert.equal(
	second.operations[0]?.mirrored.available(),
	true,
	"a transient failure on one connection does not hide another connection",
);
mode = "ok";
await Bun.sleep(1100);
assert.equal(
	mirroredOperation.mirrored.available(),
	true,
	"the transient hide ends at its one-second ceiling without a restart",
);
await second.dispose();
await mirrored.refresh(undefined, { force: true });
passLine("mirrored-availability-is-per-connection-with-a-bounded-ceiling");

console.log("STAGE malformed input costs no upstream request");
const seenBeforeBad = seen.length;
const badSearch = await direct(grantedInvocation, "search", { limit: 0 });
assert(
	badSearch.text.includes("search: query and namespace are strings"),
	"the refusal is the tool's own input message",
);
assert.equal(
	seen.length,
	seenBeforeBad,
	"a malformed search payload contacts no upstream",
);
const badCall = await direct(grantedInvocation, "call", { calls: "nope" });
assert(
	badCall.text.includes("call: calls is one"),
	"the call refusal is the tool's own input message",
);
assert.equal(
	seen.length,
	seenBeforeBad,
	"a malformed call payload contacts no upstream",
);
// A fresh caller: the same caller's refresh is bounded (checked below).
const okSearch = await direct(
	{ ...grantedInvocation, actor: "counter-liveness-caller" },
	"search",
	{ query: "opacity" },
);
assert.ok(okSearch.reply.result, "a valid search still answers");
assert.ok(
	seen.length > seenBeforeBad,
	"the counter really sees valid upstream traffic (tools/list refresh)",
);
passLine("mirrored-meta-tool-validates-own-input-before-the-upstream");

console.log("STAGE upstream isError is a failure even with structured data");
mode = "iserror";
const errored = await direct(
	grantedInvocation,
	"call",
	asInput("tools.vantage.search", { query: "opacity" }),
);
const erroredOutcome = executionValue<{
	ok: boolean;
	error?: { kind: string; message: string };
}>(errored.reply);
assert.equal(
	erroredOutcome.ok,
	false,
	`isError:true never surfaces as a success: ${JSON.stringify(erroredOutcome)}`,
);
assertNoVantageSecret(errored.reply);
assertNoVantageSecret(errored.text);
mode = "ok";
await mirrored.refresh(undefined, { force: true });
passLine("mirrored-upstream-iserror-is-a-failure-not-a-success");

console.log("STAGE mirrored real audit projections");
const auditGood = await direct(
	dbInvocation,
	"call",
	asInput("tools.vantage.search", { query: "audit" }),
);
assert.equal(
	executionValue<{ ok: boolean }>(auditGood.reply).ok,
	true,
	"real-authority mirrored call completes",
);
mode = "reflect-secret";
reflectedAuth = null;
const auditFailure = await direct(
	dbInvocation,
	"call",
	asInput("tools.vantage.search", { query: "audit-reflection" }),
);
assert.equal(
	executionValue<{ error?: { kind: string } }>(auditFailure.reply).error?.kind,
	"ToolFailure",
);
assert.equal(reflectedAuth, `Bearer ${vantageSecret}`);
mode = "ok";
await mirrored.refresh(undefined, { force: true });
const auditRows = await owner`
	SELECT kind,actor,subject,request,trace,payload::text AS payload
	FROM gw_audit
	WHERE actor=${auditAgent}
	ORDER BY seq
`;
assert(
	auditRows.filter((row) => row.kind === "call.admit").length >= 2,
	"good and refused mirrored calls are admitted runs",
);
assert(
	auditRows.some((row) => row.kind === "call.completed"),
	"the good mirrored call has a completion audit",
);
assert(
	auditRows.some((row) => row.kind === "call.failed"),
	"the reflected-secret refusal has a failure audit",
);
assert(
	auditRows.some((row) =>
		(row.payload as string).includes(mirroredOperation.scope),
	),
	"the audit projection carries the operation scope",
);
const auditText = JSON.stringify(auditRows);
for (const material of [
	vantageSecret,
	`Bearer ${vantageSecret}`,
	auditCredential.raw,
	"caller-credential-that-must-not-leave",
])
	assert(
		!auditText.includes(material),
		"audit projection must not contain credential or header material",
	);
assertNoVantageSecret(auditRows);
passLine(
	"mirrored-real-audit-projections-contain-no-secret-or-header-material",
);

console.log("STAGE mirrored endpoint custody");
for (const env of [
	{ ...vantageEnv, GATEWAY_VANTAGE_LOOPBACK: undefined },
	{
		...vantageEnv,
		GATEWAY_VANTAGE_URL: "http://192.0.2.10/mcp",
	},
	{
		...vantageEnv,
		GATEWAY_VANTAGE_URL: `${fixtureUrl}?token=caller-selected`,
	},
])
	await assert.rejects(
		() => configuredVantage(env),
		/Invalid Vantage integration configuration/,
	);
passLine("mirrored-endpoint-is-server-owned-explicit-loopback-only");

await mirroredGateway.dispose();

await remote.dispose();
await runtimeSql.end();
await owner.end();
server.stop(true);
console.log("REMOTE-MCP CHECK PASSED");
