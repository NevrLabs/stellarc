import assert from "node:assert/strict";
import { getMigrations } from "better-auth/db/migration";
import { Effect, Layer } from "effect";
import { Pool } from "pg";
import postgres from "postgres";
import { z } from "zod";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { gatewayApp } from "../../stellarc-gateway/src/main";
import type { RegisteredIntegration } from "./integration-registry";
import type { Integration } from "./integration-types";
import {
	type ConfiguredIntegration,
	type ConfiguredIntegrationOperation,
	configuredIntegration,
} from "./integrations";
import { mcpGateway } from "./mcp";
import {
	ApprovalNotEnabled,
	callTool,
	describeTool,
	InvalidToolInput,
	needsApproval,
	type SurfaceEntry,
	searchLimits,
	searchTool,
	signatureOf,
	skillsTool,
} from "./tool-surface";

// Proof of the Executor-v2 read surface: skills, search, describe, call and
// structured results. Loopback and fixtures only; no real provider is reached.
const origin = "https://gateway.invalid";
const issuer = "https://issuer.invalid";
const ownerDsn = process.env.SPIKE_OWNER_DSN;
const runtimeDsn = process.env.SPIKE_RUNTIME_DSN;
assert.ok(ownerDsn && runtimeDsn, "disposable owner/runtime DSNs required");
const pass = (name: string) => console.log(`PASS ${name}`);
const signal = new AbortController().signal;

// --- 1. Pure surface functions over a synthetic projection -----------------
const entry = (
	path: string,
	description: string,
	input = "{}",
	signature = "(input: {}) => Promise<{}>",
	call: SurfaceEntry["call"] = async () => ({ ok: path }),
): SurfaceEntry => ({ path, description, input, signature, call });
const many = Array.from({ length: 12 }, (_, i) =>
	entry(`bulk.item${String(i).padStart(2, "0")}`, `Bulk item number ${i}`),
);
const catalog = [
	entry("alpha.read", "Reads the alpha record\nsecond line stays out"),
	entry("alpha.nested.deep", "Deep alpha tool"),
	entry(
		"beta.list",
		"Lists the beta records",
		`{ ${"x: string; ".repeat(200)}}`,
	),
	...many,
];
assert.throws(() => skillsTool(null), InvalidToolInput);
assert.deepEqual(skillsTool({}), {
	skills: [
		{
			app: "stellarc",
			name: "stellarc",
			description:
				"How to find and call Stellarc gateway tools: search, describe, call, execute.",
		},
	],
});
assert.deepEqual(skillsTool({ app: "stellarc" }), skillsTool({}));
const skillDoc = skillsTool({ app: "stellarc", name: "stellarc" }) as {
	content: string;
};
assert.match(skillDoc.content, /ApprovalNotEnabled/);
assert.match(skillDoc.content, /WriteRefused/);
assert.match(skillDoc.content, /never resumed/);
assert.doesNotMatch(skillDoc.content, /resend|Bearer/i);
for (const bad of [
	{ app: "stellarc", name: "stellarc", file: "x.md" },
	{ app: "stellarc", version: "v1" },
	{ app: "stellarc", revision: "r" },
	{ app: "stellarc", accounts: {} },
	{ file: "x.md" },
	{ name: "stellarc" },
	{ app: "other" },
	{ app: "stellarc", name: "other" },
	{ extra: true },
	"stellarc",
	[],
])
	assert.throws(() => skillsTool(bad), InvalidToolInput, JSON.stringify(bad));
pass("skills-lists-and-reads-the-one-entry-skill-and-rejects-navigation");

const all = searchTool(catalog, {}) as ReturnType<typeof searchTool>;
assert.equal(all.items.length, searchLimits.defaultItems);
assert.equal(all.remaining, catalog.length - searchLimits.defaultItems);
assert.deepEqual(all.next, { limit: searchLimits.defaultItems, offset: 10 });
assert.deepEqual(
	all.namespaces.map((n) => n.app),
	["alpha", "beta", "bulk"],
);
const walked: string[] = [];
let cursor: unknown = { limit: 5 };
for (let page = 0; cursor && page < 10; page++) {
	const result = searchTool(catalog, cursor);
	walked.push(...result.items.map((item) => item.path));
	cursor = result.next;
}
assert.deepEqual(
	walked,
	catalog.map((item) => `tools.${item.path}`),
	"paging by the returned next object visits every item once, in order",
);
assert.equal(searchTool(catalog, { limit: 1000 }).items.length, catalog.length);
assert.equal(searchTool(catalog, { namespace: "alpha" }).items.length, 2);
assert.equal(
	searchTool(catalog, { namespace: "tools.alpha.nested" }).items.length,
	1,
);
assert.equal(searchTool(catalog, { namespace: "alph" }).items.length, 0);
assert.equal(searchTool(catalog, { query: "BETA records" }).items.length, 1);
const [alphaRead] = searchTool(catalog, { query: "alpha record" }).items;
assert.equal(alphaRead?.description, "Reads the alpha record");
const [betaList] = searchTool(catalog, { query: "beta" }).items;
assert.equal(betaList?.inputTruncated, true);
assert.equal(betaList?.input.length, searchLimits.inputChars);
assert.equal(alphaRead && "inputTruncated" in alphaRead, false);
for (const bad of [
	{ limit: 0 },
	{ limit: 1.5 },
	{ offset: -1 },
	{ query: 5 },
	{ namespace: {} },
	{ unknown: 1 },
	{ query: "x".repeat(searchLimits.textChars + 1) },
	null,
	[],
])
	assert.throws(
		() => searchTool(catalog, bad),
		InvalidToolInput,
		JSON.stringify(bad),
	);
pass("search-shapes-paging-namespace-and-explicit-truncation");

const bigSignature = `(input: {}) => Promise<${"{ a: string; }".repeat(2000)}>`;
const withBig = [...catalog, entry("big.tool", "Huge", "{}", bigSignature)];
const described = describeTool(withBig, {
	paths: [
		"tools.alpha.read",
		"tools.alpha.red",
		"tools.nope.here",
		"tools.alpha.read",
	],
}) as ReturnType<typeof describeTool>;
assert.deepEqual(
	described.items.map((item) => item.path),
	["tools.alpha.read"],
	"duplicate paths are described once",
);
assert.equal(described.items[0]?.signature, "(input: {}) => Promise<{}>");
assert.deepEqual(described.missing, [
	{ path: "tools.alpha.red", matches: [] },
	{ path: "tools.nope.here", matches: [] },
]);
assert.deepEqual(
	(
		describeTool(catalog, { paths: ["tools.alpha.rea"] }) as {
			missing: unknown;
		}
	).missing,
	[{ path: "tools.alpha.rea", matches: ["tools.alpha.read"] }],
	"a near miss suggests a visible path",
);
assert.throws(
	() => describeTool(withBig, { paths: ["tools.big.tool"] }),
	/longer than/,
	"a signature is never silently truncated",
);
assert.equal(
	(
		describeTool(catalog, { paths: ["tools.beta.list"] }) as {
			items: { signature: string }[];
		}
	).items[0]?.signature,
	"(input: {}) => Promise<{}>",
);
for (const bad of [
	{},
	{ paths: [] },
	{ paths: "tools.alpha.read" },
	{ paths: [5] },
	{ paths: Array.from({ length: searchLimits.describePaths + 1 }, () => "x") },
	{ paths: ["tools.alpha.read"], extra: 1 },
])
	assert.throws(
		() => describeTool(catalog, bad),
		InvalidToolInput,
		JSON.stringify(bad),
	);
pass("describe-never-truncates-lists-missing-and-bounds-paths");

assert.equal(
	signatureOf(
		z.strictObject({
			a: z.string(),
			b: z.number().optional(),
			c: z.array(z.enum(["x", "y"])),
		}),
		z.strictObject({
			ok: z.boolean(),
			rows: z.array(z.union([z.string(), z.null()])),
		}),
	),
	'(input: { a: string; b?: number; c: ("x" | "y")[] }) => Promise<{ ok: boolean; rows: (string | null)[] }>',
);
assert.equal(
	signatureOf(z.strictObject({}), z.strictObject({})),
	"(input: {}) => Promise<{}>",
);
pass("signatures-are-derived-from-the-registry-schemas");

// call: shapes, order, validation before anything runs, hidden == unknown.
const ran: string[] = [];
const runner = [
	entry("run.ok", "ok", "{}", "s", async (input) => {
		ran.push("run.ok");
		return { echoed: input };
	}),
	entry("run.slow", "slow", "{}", "s", async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
		ran.push("run.slow");
		return "slow";
	}),
	entry("run.bad", "bad input", "{}", "s", async () => {
		throw new InvalidToolInput("detail that must not leak: PRIVATE_DETAIL");
	}),
	entry("run.approval", "needs approval", "{}", "s", async () => {
		throw new ApprovalNotEnabled();
	}),
	entry("run.boom", "fails", "{}", "s", async () => {
		throw new Error("internal PRIVATE_DETAIL");
	}),
];
const single = await callTool(
	runner,
	{ calls: { path: "tools.run.ok", input: { a: 1 } } },
	signal,
);
assert.deepEqual(single, {
	status: "completed",
	execution: {
		ok: true,
		value: { path: "tools.run.ok", ok: true, value: { echoed: { a: 1 } } },
		toolCalls: [{ path: "run.ok", ok: true }],
	},
	unavailableApps: [],
});
const batch = (await callTool(
	runner,
	{
		calls: [
			{ path: "tools.run.slow", input: {} },
			{ path: "tools.run.bad", input: {} },
			{ path: "tools.run.approval", input: {} },
			{ path: "tools.run.boom", input: {} },
			{ path: "tools.run.missing", input: {} },
			{ path: "tools.run.ok", input: 7 },
		],
	},
	signal,
)) as {
	execution: {
		value: {
			path: string;
			ok: boolean;
			error?: { kind: string; message: string };
		}[];
	};
};
assert.deepEqual(
	batch.execution.value.map((outcome) => [
		outcome.path,
		outcome.ok,
		outcome.error?.kind,
	]),
	[
		["tools.run.slow", true, undefined],
		["tools.run.bad", false, "InvalidInput"],
		["tools.run.approval", false, "ApprovalNotEnabled"],
		["tools.run.boom", false, "ToolFailure"],
		["tools.run.missing", false, "UnknownTool"],
		["tools.run.ok", true, undefined],
	],
	"results come back in request order, a slow first call included",
);
assert.doesNotMatch(
	JSON.stringify(batch),
	/PRIVATE_DETAIL/,
	"no host detail crosses the boundary",
);
ran.length = 0;
for (const bad of [
	{},
	{ calls: [] },
	{ calls: "tools.run.ok" },
	{ calls: { path: "tools.run.ok" } },
	{ calls: { path: 5, input: {} } },
	{ calls: { path: "tools.run.ok", input: {}, extra: 1 } },
	{ calls: [{ path: "tools.run.ok", input: {} }, { input: {} }] },
	{ calls: [{ path: "tools.run.ok", input: {} }, null] },
	{
		calls: Array.from({ length: 21 }, () => ({
			path: "tools.run.ok",
			input: {},
		})),
	},
	{ calls: { path: "tools.run.ok", input: {} }, extra: 1 },
])
	await assert.rejects(
		callTool(runner, bad, signal),
		InvalidToolInput,
		JSON.stringify(bad).slice(0, 80),
	);
assert.deepEqual(ran, [], "a malformed batch runs none of its calls");
const hidden = (await callTool(
	[runner[0] as SurfaceEntry],
	{ calls: { path: "tools.run.slow", input: {} } },
	signal,
)) as { execution: { value: unknown } };
const unknown = (await callTool(
	[runner[0] as SurfaceEntry],
	{ calls: { path: "tools.run.nothing", input: {} } },
	signal,
)) as { execution: { value: unknown } };
assert.deepEqual(
	JSON.parse(JSON.stringify(hidden).replaceAll("run.slow", "P")),
	JSON.parse(JSON.stringify(unknown).replaceAll("run.nothing", "P")),
	"a tool missing from the caller's projection looks exactly like an unknown one",
);
const aborted = new AbortController();
aborted.abort();
await assert.rejects(
	callTool(
		runner,
		{ calls: { path: "tools.run.ok", input: {} } },
		aborted.signal,
	),
);
pass("call-shapes-order-validation-before-run-and-hidden-equals-unknown");

assert.equal(
	needsApproval({
		kind: "api",
		name: "r",
		title: "r",
		description: "r",
		effectClass: "none",
		inputSchema: z.strictObject({}),
		outputSchema: z.strictObject({}),
		method: "GET",
		pathTemplate: "/r",
	}),
	false,
);
for (const [method, effectClass] of [
	["GET", "reversible"],
	["POST", "none"],
	["DELETE", "irreversible"],
] as const)
	assert.equal(
		needsApproval({
			kind: "api",
			name: "w",
			title: "w",
			description: "w",
			effectClass,
			inputSchema: z.strictObject({}),
			outputSchema: z.strictObject({}),
			method,
			pathTemplate: "/w",
		}),
		true,
		`${method} ${effectClass}`,
	);
assert.equal(
	needsApproval({
		kind: "mcp",
		name: "m",
		title: "m",
		description: "m",
		effectClass: "compensatable",
		inputSchema: z.strictObject({}),
		outputSchema: z.strictObject({}),
		upstreamTool: "m",
		upstreamToolDigest: "0".repeat(64),
	}),
	true,
);
// PR468-LOW-1: a read-classed operation carrying an `approval` predicate is
// approval-capable. Without this the predicate would be dead code at the
// call/execute boundary and the gated read would run unasked.
const readClassed = {
	kind: "api" as const,
	name: "r",
	title: "r",
	description: "r",
	effectClass: "none" as const,
	inputSchema: z.strictObject({}),
	outputSchema: z.strictObject({}),
	method: "GET" as const,
	pathTemplate: "/r",
};
assert.equal(needsApproval(readClassed), false);
assert.equal(
	needsApproval({ ...readClassed, approval: () => "ask" as const }),
	true,
	"a read-classed operation with an approval predicate must count as approval-capable",
);
pass("approval-floor-matches-the-executor-compiler-rule");

// --- 2. The fixed pipeline through the real MCP handler -----------------------
const secretValue = "fixture-secret-value-for-reflection";
let sinkMode: "normal" | "reflect" | "shape" = "normal";
let sinkHits = 0;
const sink = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: () => {
		sinkHits++;
		if (sinkMode === "reflect")
			return Response.json({ items: [{ id: `Bearer ${secretValue}` }] });
		if (sinkMode === "shape") return Response.json({ items: [{ id: 1 }] });
		return Response.json({ items: [{ id: "a", extra: "not public" }] });
	},
});
const spy = { transformInput: 0, transformResponse: 0 };
const fixtureDefinition: Integration = {
	id: "fixture",
	revision: "fixture-rev",
	transport: { kind: "api", endpoint: { mode: "nonproduction-fixture" } },
	operations: [
		{
			kind: "api",
			name: "read",
			title: "Read",
			description: "Read fixture rows.",
			effectClass: "none",
			method: "GET",
			pathTemplate: "/read",
			path: {},
			query: {},
			inputSchema: z.strictObject({
				limit: z.number().int().max(5).optional(),
			}),
			outputSchema: z.strictObject({
				items: z.array(z.strictObject({ id: z.string() })),
			}),
			transformInput: (input) => {
				spy.transformInput++;
				return (input as { limit?: number }).limit === 4 ? { junk: true } : {};
			},
			transformResponse: (result) => {
				spy.transformResponse++;
				const data = (result as { items: { id: unknown }[] }).items;
				return { items: data.map((row) => ({ id: row.id })) };
			},
		},
		{
			// Read-classed (GET, effect none) but tighten-only: input.limit === 3
			// asks for a decision. PR468-LOW-1: this must not run unasked.
			kind: "api",
			name: "gatedread",
			title: "Gated read",
			description: "Read fixture rows; some inputs need approval.",
			effectClass: "none",
			method: "GET",
			pathTemplate: "/read",
			path: {},
			query: {},
			inputSchema: z.strictObject({
				limit: z.number().int().max(5).optional(),
			}),
			outputSchema: z.strictObject({
				items: z.array(z.strictObject({ id: z.string() })),
			}),
			transformInput: () => ({}),
			transformResponse: (result) => ({
				items: (result as { items: { id: unknown }[] }).items.map((row) => ({
					id: row.id,
				})),
			}),
			approval: (input) =>
				(input as { limit?: number }).limit === 3 ? "ask" : undefined,
		},
		{
			kind: "api",
			name: "write",
			title: "Write",
			description: "Write a fixture row.",
			effectClass: "irreversible",
			method: "POST",
			pathTemplate: "/write",
			path: {},
			query: {},
			body: z.strictObject({ note: z.string() }),
			inputSchema: z.strictObject({ note: z.string() }),
			outputSchema: z.strictObject({}),
			transformInput: (input) => ({ body: input }),
		},
	],
};
const registration: RegisteredIntegration = Object.freeze({
	modulePath: "apps/toolgw/src/integrations/fixture.ts",
	definition: fixtureDefinition,
	definitionRevision: "fixture-rev",
	codeDigest: "0".repeat(64),
});
const fixtureOperation = (
	name: string,
	method: "GET" | "POST",
	effectClass: "none" | "irreversible",
): ConfiguredIntegrationOperation => {
	const definition = fixtureDefinition.operations.find(
		(op) => op.name === name,
	);
	assert.ok(definition && definition.kind === "api");
	return Object.freeze({
		key: `fixture.${name}`,
		integrationId: "fixture",
		operation: name,
		title: definition.title,
		description: definition.description,
		scope: `mcp:fixture-rev:${name}`,
		revision: "fixture-rev",
		plan: Object.freeze({
			revision: "fixture-rev",
			endpoint: sink.url.origin,
			fixtureLoopback: true,
			method,
			pathTemplate: definition.pathTemplate,
			path: {},
			query: {},
			...(definition.body ? { body: definition.body } : {}),
			credential: { handle: "fixture", header: "authorization" as const },
			effectClass,
			mayRequireApproval: definition.approval !== undefined,
		}),
		registration,
		definition,
	});
};
const read = fixtureOperation("read", "GET", "none");
const write = fixtureOperation("write", "POST", "irreversible");
const gatedRead = fixtureOperation("gatedread", "GET", "none");
// ponytail: `configuredIntegration` infers a narrower operation type (grant
// scope template, API-only definition) than the exported one; the fixture
// provides the same fields, so cast once instead of widening production types.
const fixtureIntegration = Object.freeze({
	org: "alpha",
	operations: Object.freeze([read, write, gatedRead]),
	scope: read.scope,
	plan: read.plan,
	resolveCredential: async () => `Bearer ${secretValue}`,
}) as unknown as ConfiguredIntegration;
const memoMap = Effect.runSync(Layer.makeMemoMap);
const pipeline = mcpGateway(origin, Layer.empty, memoMap, fixtureIntegration);
const stateless = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientCapabilities": {},
};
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
			tools?: {
				name: string;
				annotations: Record<string, unknown>;
				_meta?: unknown;
				inputSchema: Record<string, unknown>;
			}[];
		};
		error?: { code: number; message: string };
	};
// Cast once here: a cast on an optional chain trips the unsafe-chaining lint.
const sc = <T>(reply: ReturnType<typeof parseReply>) =>
	reply.result?.structuredContent as T;
const textJson = (reply: ReturnType<typeof parseReply>) =>
	JSON.parse(reply.result?.content[0]?.text ?? "null") as {
		execution: { value: unknown };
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
type Probe = {
	authorizations: (string | undefined)[];
	finished: [string, string][];
	rechecks: string[];
};
const probe = (
	readable: string[],
): [Probe, Parameters<typeof pipeline.handler>[1]] => {
	const seen: Probe = { authorizations: [], finished: [], rechecks: [] };
	let runs = 0;
	return [
		seen,
		{
			authorize: async (scope) => {
				seen.authorizations.push(scope);
				return { runId: `run-${++runs}` };
			},
			recheck: async (scope) => {
				seen.rechecks.push(scope);
			},
			canReadOperation: (scope) => readable.includes(scope),
			finish: async (id, outcome) => {
				seen.finished.push([id, outcome]);
			},
			credential: async () => "fixture-credential",
			trace: "",
			signal: new AbortController().signal,
			requestId: "pipeline-request",
			caller: "principal:actor",
			actor: "actor",
			subject: "subject",
			org: "alpha",
		},
	];
};
const direct = async (
	invocation: Parameters<typeof pipeline.handler>[1],
	name: string,
	args: unknown,
) => {
	const response = await pipeline.handler(
		new Request(`${origin}/mcp`, {
			method: "POST",
			headers: wireHeaders("tools/call", name),
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args, _meta: stateless },
			}),
		}),
		invocation,
	);
	assert.equal(response.status, 200);
	return parseReply(await response.text());
};
/** A client that keeps a session, as every version before 2026-07-28 does. */
const inSession = async (
	caller: string,
	actor: string,
	method: string,
	session?: string,
) => {
	const response = await pipeline.handler(
		new Request(`${origin}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-11-25",
				...(session ? { "mcp-session-id": session } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: session
					? {}
					: {
							protocolVersion: "2025-11-25",
							capabilities: {},
							clientInfo: { name: "fixture", version: "1" },
						},
			}),
		}),
		{ ...probe([])[1], caller, actor },
	);
	await response.text();
	return response;
};
const outcomeOf = (reply: ReturnType<typeof parseReply>) => {
	const body = reply.result?.structuredContent as {
		execution: {
			value: { ok: boolean; error?: { kind: string }; value?: unknown };
		};
	};
	return body.execution.value;
};
const asInput = (path: string, input: unknown) => ({ calls: { path, input } });
try {
	// A freshly built handler answers its very first request without the
	// caller's identity (the baseline does the same: lazy layer build outside
	// the request's async context). Warm it with one list so the cases below
	// each see an ordinary request.
	await pipeline
		.handler(
			new Request(`${origin}/mcp`, {
				method: "POST",
				headers: wireHeaders("tools/list"),
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 0,
					method: "tools/list",
					params: { _meta: stateless },
				}),
			}),
			probe([])[1],
		)
		.then((response) => response.text());
	{
		const open = async (caller: string, actor: string) => {
			const response = await inSession(caller, actor, "initialize");
			assert.equal(response.status, 200);
			return response.headers.get("mcp-session-id") ?? "";
		};
		const use = async (caller: string, actor: string, session: string) =>
			(await inSession(caller, actor, "tools/list", session)).status;
		const other = await open("person:dora", "dora");
		// One person in two orgs, so two principals: 100 sessions together.
		const first = await open("person:alice", "alice-in-one");
		const second = await open("person:alice", "alice-in-two");
		for (let i = 2; i < 100; i++) await open("person:alice", "alice-in-two");
		assert.equal(await use("person:alice", "alice-in-one", first), 200);
		await open("person:alice", "alice-in-two");
		assert.equal(
			await use("person:alice", "alice-in-two", second),
			404,
			"the longest unused goes",
		);
		assert.equal(
			await use("person:alice", "alice-in-one", first),
			200,
			"one in use stays",
		);
		// More than Effect's own table holds. It would end the oldest idle one
		// of anybody, were hers not ended there too.
		for (let i = 0; i < 1200; i++) await open("person:alice", "alice-in-two");
		assert.equal(await use("person:dora", "dora", other), 200);
		// An hour after its last use a session is over.
		const now = Date.now;
		try {
			for (const [minutes, status] of [
				[40, 200],
				[80, 200],
				[141, 404],
			]) {
				Date.now = () => now() + minutes * 60000;
				assert.equal(
					await use("person:dora", "dora", other),
					status,
					`after ${minutes} minutes`,
				);
			}
		} finally {
			Date.now = now;
		}
		console.log("PASS mcp-sessions-one-person-ends-only-their-own");
	}
	{
		// Granted read: every stage runs, in order, and the answer is projected.
		const [seen, invocation] = probe([read.scope]);
		const reply = await direct(
			invocation,
			"call",
			asInput("tools.fixture.read", {}),
		);
		assert.equal(reply.result?.isError, undefined);
		assert.deepEqual(outcomeOf(reply), {
			path: "tools.fixture.read",
			ok: true,
			value: { items: [{ id: "a" }] },
		});
		assert.deepEqual(
			reply.result?.structuredContent,
			textJson(reply),
			"structuredContent equals the text JSON",
		);
		assert.doesNotMatch(JSON.stringify(reply), /not public|extra/);
		assert.deepEqual(seen.authorizations, [read.scope]);
		assert.deepEqual(seen.finished, [["run-1", "completed"]]);
		assert.deepEqual(spy, { transformInput: 1, transformResponse: 1 });
	}
	{
		// Public input is refused before the transform, the run or the upstream.
		const [seen, invocation] = probe([read.scope]);
		const hitsBefore = sinkHits;
		spy.transformInput = 0;
		spy.transformResponse = 0;
		const reply = await direct(
			invocation,
			"call",
			asInput("tools.fixture.read", { limit: 99 }),
		);
		assert.equal(outcomeOf(reply).error?.kind, "InvalidInput");
		assert.deepEqual(seen.authorizations, [], "no run for refused input");
		assert.equal(spy.transformInput, 0);
		assert.equal(sinkHits, hitsBefore);
	}
	{
		// A transform that yields transport arguments the executor refuses: the
		// run is admitted and failed, nothing reaches the upstream.
		const [seen, invocation] = probe([read.scope]);
		const hitsBefore = sinkHits;
		spy.transformInput = 0;
		const reply = await direct(
			invocation,
			"call",
			asInput("tools.fixture.read", { limit: 4 }),
		);
		assert.equal(outcomeOf(reply).ok, false);
		assert.equal(spy.transformInput, 1);
		assert.deepEqual(seen.finished, [["run-1", "failed"]]);
		assert.equal(
			sinkHits,
			hitsBefore,
			"transport arguments are validated before dispatch",
		);
	}
	{
		// A reflected credential is refused before the response transform.
		const [seen, invocation] = probe([read.scope]);
		sinkMode = "reflect";
		spy.transformResponse = 0;
		const reply = await direct(
			invocation,
			"call",
			asInput("tools.fixture.read", {}),
		);
		sinkMode = "normal";
		assert.equal(outcomeOf(reply).ok, false);
		assert.equal(
			spy.transformResponse,
			0,
			"reflected secret refused before the transform",
		);
		assert.doesNotMatch(JSON.stringify(reply), new RegExp(secretValue));
		assert.deepEqual(seen.finished, [["run-1", "failed"]]);
	}
	{
		// Output that does not match the public schema is not released.
		const [seen, invocation] = probe([read.scope]);
		sinkMode = "shape";
		spy.transformResponse = 0;
		const reply = await direct(
			invocation,
			"call",
			asInput("tools.fixture.read", {}),
		);
		sinkMode = "normal";
		assert.equal(outcomeOf(reply).ok, false);
		assert.equal(spy.transformResponse, 1);
		assert.deepEqual(seen.finished, [["run-1", "failed"]]);
		assert.doesNotMatch(
			JSON.stringify(reply.result?.structuredContent),
			/"id":1/,
		);
	}
	{
		// An operation that needs approval never executes and admits no run.
		const [seen, invocation] = probe([read.scope, write.scope]);
		const hitsBefore = sinkHits;
		const reply = await direct(
			invocation,
			"call",
			asInput("tools.fixture.write", { note: "n" }),
		);
		assert.deepEqual(outcomeOf(reply).error?.kind, "ApprovalNotEnabled");
		assert.deepEqual(
			seen.authorizations,
			[],
			"no run admitted for an approval-gated call",
		);
		assert.equal(
			sinkHits,
			hitsBefore,
			"an approval-gated call never dispatches",
		);
		const [, codeInvocation] = probe([write.scope]);
		const program = await direct(codeInvocation, "execute", {
			code: `let r = "ran"; try { await tools.fixture.write({ note: "n" }); } catch { r = "refused"; } return r;`,
		});
		const envelope = textJson(program);
		assert.equal(envelope.execution.value, "refused");
		assert.equal(
			sinkHits,
			hitsBefore,
			"code mode cannot dispatch an approval-gated call either",
		);
	}
	{
		// PR468-LOW-1: the tighten-only predicate is honoured at `call`. The
		// asking input is refused before any run or upstream hit; an input the
		// predicate does not ask about still runs, so it only ever tightens.
		const [seen, invocation] = probe([gatedRead.scope]);
		const hitsBefore = sinkHits;
		const asked = await direct(
			invocation,
			"call",
			asInput("tools.fixture.gatedread", { limit: 3 }),
		);
		assert.deepEqual(outcomeOf(asked).error?.kind, "ApprovalNotEnabled");
		assert.deepEqual(seen.authorizations, [], "no run for an asking input");
		assert.equal(sinkHits, hitsBefore, "an asking read is not dispatched");
		const [, codeInvocation] = probe([gatedRead.scope]);
		const program = await direct(codeInvocation, "execute", {
			code: `let r = "ran"; try { await tools.fixture.gatedread({ limit: 3 }); } catch { r = "refused"; } return r;`,
		});
		assert.equal(textJson(program).execution.value, "refused");
		assert.equal(sinkHits, hitsBefore, "code mode does not dispatch it either");
		const quiet = await direct(
			invocation,
			"call",
			asInput("tools.fixture.gatedread", { limit: 1 }),
		);
		assert.equal(
			outcomeOf(quiet).ok,
			true,
			"an input it does not ask about runs",
		);
		assert.equal(sinkHits, hitsBefore + 1);
		pass("approval-predicate-on-a-read-is-honoured-at-call-and-execute");
	}
	{
		// A grant that is not held hides the operation in every surface at once.
		const [seen, invocation] = probe([]);
		const found = await direct(invocation, "search", { query: "fixture" });
		assert.deepEqual(found.result?.structuredContent, {
			items: [],
			namespaces: [],
			remaining: 0,
			next: null,
		});
		const listed = await direct(invocation, "search", {});
		assert.deepEqual(
			sc<{ items: { path: string }[] }>(listed).items.map((i) => i.path),
			["tools.stellarc.status"],
		);
		const described = await direct(invocation, "describe", {
			paths: ["tools.fixture.read", "tools.fixture.rear"],
		});
		assert.deepEqual(described.result?.structuredContent, {
			items: [],
			namespaces: [],
			missing: [
				{ path: "tools.fixture.read", matches: [] },
				{ path: "tools.fixture.rear", matches: [] },
			],
		});
		const hitsBefore = sinkHits;
		const refused = await direct(
			invocation,
			"call",
			asInput("tools.fixture.read", {}),
		);
		assert.equal(outcomeOf(refused).error?.kind, "UnknownTool");
		assert.deepEqual(seen.authorizations, []);
		assert.equal(sinkHits, hitsBefore);
		const program = await direct(invocation, "execute", {
			code: `const found = await tools.search({ query: "fixture" }); const d = await tools.search.describe({ paths: ["tools.fixture.read"] }); return { found: found.items.length, described: d.items.length };`,
		});
		assert.deepEqual(textJson(program).execution.value, {
			found: 0,
			described: 0,
		});
	}
	{
		// Direct discovery and in-program discovery read one projection.
		const [, invocation] = probe([read.scope]);
		const direct1 = await direct(invocation, "search", { limit: 50 });
		const paths = sc<{ items: { path: string }[] }>(direct1).items.map(
			(item) => item.path,
		);
		assert.deepEqual(paths, ["tools.stellarc.status", "tools.fixture.read"]);
		const program = await direct(invocation, "execute", {
			code: "const f = await tools.search({ limit: 50 }); return f.items.map((i) => i.path);",
		});
		assert.deepEqual(textJson(program).execution.value, paths);
		const full = await direct(invocation, "describe", {
			paths: ["tools.fixture.read"],
		});
		assert.deepEqual(
			sc<{ items: { signature: string }[] }>(full).items[0]?.signature,
			signatureOf(
				fixtureDefinition.operations[0]?.inputSchema as z.ZodType,
				fixtureDefinition.operations[0]?.outputSchema as z.ZodType,
			),
		);
		assert.equal(
			sc<{ items: { signature: string }[] }>(full).items[0]?.signature,
			"(input: { limit?: number }) => Promise<{ items: { id: string }[] }>",
		);
	}
	{
		// Malformed meta-tool input is a caller error, refused before any run.
		const [seen, invocation] = probe([read.scope]);
		for (const [name, args] of [
			["skills", { file: "a" }],
			["search", { limit: 0 }],
			["describe", { paths: [] }],
			["call", { calls: [] }],
			[
				"call",
				{ calls: [asInput("tools.fixture.read", {}).calls, { path: 1 }] },
			],
		] as const) {
			const reply = await direct(invocation, name, args);
			// Effect reports a handler's invalid-params refusal as a tool result
			// that says why (MCP's tool-execution error), not a protocol error.
			assert.equal(reply.error, undefined, name);
			assert.equal(
				reply.result?.isError,
				true,
				`${name} ${JSON.stringify(args)}`,
			);
			assert.match(
				reply.result?.content[0]?.text ?? "",
				new RegExp(`^${name}: `),
				name,
			);
		}
		assert.deepEqual(seen.authorizations, [], "malformed input admits no run");
		assert.deepEqual(seen.finished, []);
	}
	pass("registry-pipeline-order-approval-refusal-and-one-projection");

	// tools/list snapshot, read through the real wire.
	const [, listInvocation] = probe([]);
	const listResponse = await pipeline.handler(
		new Request(`${origin}/mcp`, {
			method: "POST",
			headers: wireHeaders("tools/list"),
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/list",
				params: { _meta: stateless },
			}),
		}),
		listInvocation,
	);
	const listed = parseReply(await listResponse.text()).result?.tools ?? [];
	assert.deepEqual(
		listed.map((tool) => tool.name),
		["skills", "search", "describe", "call", "execute", "resume"],
		"final tools/list: the six browser-mode meta-tools, no direct tools",
	);
	const hints = (readOnly: boolean, idempotent = false) => ({
		readOnlyHint: readOnly,
		destructiveHint: !readOnly,
		idempotentHint: idempotent,
		openWorldHint: true,
	});
	assert.deepEqual(
		listed.map((tool) => tool.annotations),
		[
			hints(true, true),
			hints(true),
			hints(true),
			hints(false),
			hints(false),
			hints(false),
		],
	);
	assert.deepEqual(
		listed.map((tool) => tool._meta),
		[
			undefined,
			undefined,
			undefined,
			{ "anthropic/maxResultSizeChars": 500_000 },
			{ "anthropic/maxResultSizeChars": 500_000 },
			{ "anthropic/maxResultSizeChars": 500_000 },
		],
	);
	const shape = (name: string) => {
		const schema = listed.find((tool) => tool.name === name)?.inputSchema as {
			properties: Record<string, unknown>;
			required?: string[];
			additionalProperties: boolean;
		};
		return {
			properties: Object.keys(schema.properties),
			required: schema.required ?? [],
			closed: schema.additionalProperties === false,
		};
	};
	assert.deepEqual(shape("skills"), {
		properties: ["app", "name"],
		required: [],
		closed: true,
	});
	assert.deepEqual(shape("search"), {
		properties: ["query", "namespace", "limit", "offset"],
		required: [],
		closed: true,
	});
	assert.deepEqual(shape("describe"), {
		properties: ["paths"],
		required: ["paths"],
		closed: true,
	});
	assert.deepEqual(shape("call"), {
		properties: ["calls"],
		required: ["calls"],
		closed: true,
	});
	assert.deepEqual(shape("execute"), {
		properties: ["code"],
		required: ["code"],
		closed: true,
	});
	pass("tools-list-intermediate-snapshot-names-annotations-meta-and-schemas");
} finally {
	await pipeline.dispose();
	sink.stop(true);
}

// --- 3. Grants, visibility and the host diagnostic through the gateway --------
const owner = postgres(ownerDsn, { max: 3, onnotice: () => {} });
const authPool = new Pool({ connectionString: ownerDsn, max: 2 });
await owner.unsafe(gatewaySchema);
await bindIdentity(owner, issuer, "fixture", true);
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
await gatewayStore(owner).bootstrap("operator", "approved-sub", "alpha");
await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO gateway_runtime`;
await owner`GRANT SELECT ON gw_installation,gw_identity_binding TO gateway_runtime`;
await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE,DELETE ON "user",account,session,verification TO gateway_runtime`;
const otlp = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: () => Response.json({}),
});
const resendSecret = "only-the-intercepted-resend-may-see-this";
let resendSends = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = ((input, init) => {
	if (String(input) !== "https://api.resend.com/domains")
		return originalFetch(input, init);
	resendSends++;
	assert.equal(init?.method, "GET");
	assert.equal(
		new Headers(init?.headers).get("authorization"),
		`Bearer ${resendSecret}`,
	);
	return Promise.resolve(
		Response.json({
			object: "list",
			data: [
				{
					id: "domain-fixture",
					name: "surface.invalid",
					ignored: "not public",
				},
			],
		}),
	);
}) as typeof fetch;
const app = await gatewayApp({
	GATEWAY_ORIGIN: origin,
	GATEWAY_OIDC_ISSUER: issuer,
	GATEWAY_OIDC_CLIENT: "fixture",
	GATEWAY_OIDC_SECRET: "fixture-secret",
	GATEWAY_AUTH_SECRET: authConfig.secret,
	GATEWAY_OIDC_AUTHORIZE: authConfig.authorizationEndpoint,
	GATEWAY_OIDC_TOKEN: authConfig.tokenEndpoint,
	GATEWAY_OIDC_JWKS: authConfig.jwksUri,
	GATEWAY_DATABASE_URL: runtimeDsn,
	OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${otlp.port}`,
	GATEWAY_RESEND_ORG: "alpha",
	GATEWAY_RESEND_CONNECTION: "surface-fixture",
	GATEWAY_RESEND_SECRET: resendSecret,
});
try {
	const integration = configuredIntegration({
		GATEWAY_RESEND_ORG: "alpha",
		GATEWAY_RESEND_CONNECTION: "surface-fixture",
		GATEWAY_RESEND_SECRET: resendSecret,
	});
	const listDomains = integration?.operations.find(
		(op) => op.key === "resend.listDomains",
	);
	assert.ok(listDomains);
	const agent = async (actions: string[]) => {
		const id = await app.store.createAgent("operator", actions);
		return { principal: id, ...(await app.store.issue("operator", id)) };
	};
	const plain = await agent(["mcp:status"]);
	const granted = await agent(["mcp:status", listDomains.scope]);
	const delegation = await app.store.delegate("operator", granted.principal, {
		actions: ["mcp:status"],
		resource: "gateway",
		ttl: 60,
		calls: 20,
	});
	type Who = { raw: string };
	const wire = async (
		who: Who,
		name: string,
		args: unknown,
		more: Record<string, string> = {},
		method = "tools/call",
	) => {
		const response = await app.handler(
			new Request(`${origin}/mcp`, {
				method: "POST",
				headers: {
					...wireHeaders(method, method === "tools/call" ? name : undefined),
					authorization: `Bearer ${who.raw}`,
					...more,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 3,
					method,
					params:
						method === "tools/call"
							? { name, arguments: args, _meta: stateless }
							: { _meta: stateless },
				}),
			}),
		);
		return {
			status: response.status,
			reply: parseReply(await response.text()),
		};
	};
	const structured = (r: Awaited<ReturnType<typeof wire>>) =>
		r.reply.result?.structuredContent;
	const runCount = async (id: string) =>
		(await owner`SELECT count(*)::int AS n FROM gw_run WHERE actor=${id}`)[0]
			.n as number;
	const underDelegation = { "x-stellarc-delegation": delegation };

	// The host diagnostic is visible to `mcp:status` alone, and is an operation.
	const searchPlain = await wire(plain, "search", {});
	assert.deepEqual(structured(searchPlain), {
		items: [
			{
				path: "tools.stellarc.status",
				description: "Read this gateway's metadata and authenticated identity.",
				input: "{}",
			},
		],
		namespaces: [{ path: "tools.stellarc", app: "stellarc" }],
		remaining: 0,
		next: null,
	});
	const statusCall = await wire(
		plain,
		"call",
		asInput("tools.stellarc.status", {}),
	);
	assert.equal(statusCall.reply.result?.isError, undefined);
	const status = outcomeOf(statusCall.reply) as {
		ok: boolean;
		value: { org: string; actor: string };
	};
	assert.equal(status.ok, true);
	assert.equal(status.value.org, "alpha");
	assert.equal(status.value.actor, plain.principal);
	assert.deepEqual(
		statusCall.reply.result?.structuredContent,
		textJson(statusCall.reply),
	);
	assert.equal(
		await runCount(plain.principal),
		1,
		"the diagnostic is one admitted, audited run",
	);
	const statusToolList = (
		await wire(plain, "", undefined, {}, "tools/list")
	).reply.result?.tools?.map((t) => t.name);
	assert.deepEqual(statusToolList, [
		"skills",
		"search",
		"describe",
		"call",
		"execute",
		"resume",
	]);
	const grantedToolList = (
		await wire(granted, "", undefined, {}, "tools/list")
	).reply.result?.tools?.map((t) => t.name);
	assert.deepEqual(
		grantedToolList,
		statusToolList,
		"grants never add direct tools",
	);
	pass("host-diagnostic-visible-by-mcp-status-and-never-a-direct-tool");

	// Ungranted and delegated callers cannot see or call the integration.
	const hiddenDescribe = await wire(plain, "describe", {
		paths: ["tools.resend.listDomains"],
	});
	const missingDescribe = await wire(plain, "describe", {
		paths: ["tools.resend.listDomainz"],
	});
	assert.deepEqual(
		JSON.parse(
			JSON.stringify(structured(hiddenDescribe)).replaceAll("listDomains", "X"),
		),
		JSON.parse(
			JSON.stringify(structured(missingDescribe)).replaceAll(
				"listDomainz",
				"X",
			),
		),
		"describe reports a hidden operation exactly like a missing one",
	);
	assert.deepEqual(
		(structured(hiddenDescribe) as { items: unknown[] }).items,
		[],
	);
	const runsBefore = await runCount(plain.principal);
	const hiddenCall = await wire(
		plain,
		"call",
		asInput("tools.resend.listDomains", {}),
	);
	const missingCall = await wire(
		plain,
		"call",
		asInput("tools.resend.listDomainz", {}),
	);
	assert.equal(outcomeOf(hiddenCall.reply).error?.kind, "UnknownTool");
	assert.deepEqual(
		JSON.parse(
			JSON.stringify(structured(hiddenCall)).replaceAll("listDomains", "X"),
		),
		JSON.parse(
			JSON.stringify(structured(missingCall)).replaceAll("listDomainz", "X"),
		),
		"calling a hidden operation behaves like calling an unknown one",
	);
	assert.equal(
		await runCount(plain.principal),
		runsBefore,
		"a hidden call admits no run",
	);
	assert.equal(
		resendSends,
		0,
		"an ungranted caller never reaches the upstream",
	);
	for (const [label, extra] of [
		["ungranted", {}],
		["delegated", underDelegation],
	] as const) {
		const who = label === "ungranted" ? plain : granted;
		const found = await wire(who, "search", { query: "resend" }, extra);
		assert.deepEqual(
			(structured(found) as { items: unknown[] }).items,
			[],
			label,
		);
		const refused = await wire(
			who,
			"call",
			asInput("tools.resend.listDomains", {}),
			extra,
		);
		assert.equal(outcomeOf(refused.reply).error?.kind, "UnknownTool", label);
		const program = await wire(
			who,
			"execute",
			{
				code: `const f = await tools.search({ query: "resend" }); let c = "no"; try { await tools.resend.listDomains({}); c = "yes"; } catch { c = "refused"; } return { found: f.items.length, c };`,
			},
			extra,
		);
		assert.deepEqual(
			textJson(program.reply).execution.value,
			{ found: 0, c: "refused" },
			label,
		);
	}
	assert.equal(
		resendSends,
		0,
		"neither an ungranted nor a delegated caller reaches the upstream",
	);
	// A delegated caller keeps the host diagnostic that `mcp:status` delegates.
	const delegatedStatus = await wire(
		granted,
		"call",
		asInput("tools.stellarc.status", {}),
		underDelegation,
	);
	assert.equal(outcomeOf(delegatedStatus.reply).ok, true);
	pass(
		"ungranted-and-delegated-callers-cannot-see-or-call-integration-operations",
	);

	// The exact grant sees, describes and calls it; one projection everywhere.
	const grantedSearch = await wire(granted, "search", { query: "domains" });
	assert.deepEqual(
		(structured(grantedSearch) as { items: { path: string }[] }).items.map(
			(i) => i.path,
		),
		["tools.resend.listDomains"],
	);
	const grantedDescribe = await wire(granted, "describe", {
		paths: ["tools.resend.listDomains"],
	});
	assert.deepEqual(structured(grantedDescribe), {
		items: [
			{
				path: "tools.resend.listDomains",
				description: "List the Resend account's domains as id/name pairs.",
				signature:
					"(input: {}) => Promise<{ domains: { id: string; name: string }[] }>",
			},
		],
		namespaces: [{ path: "tools.resend", app: "resend" }],
		missing: [],
	});
	const grantedCall = await wire(
		granted,
		"call",
		asInput("tools.resend.listDomains", {}),
	);
	assert.deepEqual(outcomeOf(grantedCall.reply), {
		path: "tools.resend.listDomains",
		ok: true,
		value: { domains: [{ id: "domain-fixture", name: "surface.invalid" }] },
	});
	assert.doesNotMatch(JSON.stringify(grantedCall.reply), /not public|ignored/);
	assert.equal(resendSends, 1);
	assert.deepEqual(
		grantedCall.reply.result?.structuredContent,
		textJson(grantedCall.reply),
	);
	const batched = await wire(granted, "call", {
		calls: [
			{ path: "tools.stellarc.status", input: {} },
			{ path: "tools.resend.listDomains", input: {} },
			{ path: "tools.resend.listDomains", input: { extra: 1 } },
		],
	});
	const batchValue = (
		structured(batched) as {
			execution: {
				value: { path: string; ok: boolean; error?: { kind: string } }[];
				toolCalls: unknown[];
			};
		}
	).execution;
	assert.deepEqual(
		batchValue.value.map((o) => [o.path, o.ok, o.error?.kind]),
		[
			["tools.stellarc.status", true, undefined],
			["tools.resend.listDomains", true, undefined],
			["tools.resend.listDomains", false, "InvalidInput"],
		],
	);
	assert.equal(
		resendSends,
		2,
		"the invalid third call never reaches the upstream",
	);
	pass("granted-caller-searches-describes-and-calls-with-structured-results");

	// Validation order: an unauthorized caller gets one denial for every input.
	const denial = async (body: string) => {
		const response = await app.handler(
			new Request(`${origin}/mcp`, {
				method: "POST",
				headers: {
					...wireHeaders("tools/call", "call"),
					authorization: "Bearer not-a-credential",
				},
				body,
			}),
		);
		return { status: response.status, text: await response.text() };
	};
	const goodBody = JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: {
			name: "call",
			arguments: asInput("tools.stellarc.status", {}),
			_meta: stateless,
		},
	});
	const badBody = JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "call", arguments: { calls: [] }, _meta: stateless },
	});
	const [goodDenied, badDenied, garbageDenied] = [
		await denial(goodBody),
		await denial(badBody),
		await denial("{"),
	];
	assert.equal(goodDenied.status, 401);
	assert.deepEqual(badDenied, goodDenied);
	assert.deepEqual(garbageDenied, goodDenied);
	// An authorized caller with malformed input admits no run and reaches nothing.
	const before = await runCount(granted.principal);
	const sendsBefore = resendSends;
	const malformed = await wire(granted, "call", {
		calls: [
			{ path: "tools.resend.listDomains", input: {} },
			{ path: 7, input: {} },
		],
	});
	assert.equal(malformed.reply.result?.isError, true);
	assert.match(malformed.reply.result?.content[0]?.text ?? "", /^call: /);
	assert.equal(await runCount(granted.principal), before);
	assert.equal(resendSends, sendsBefore);
	pass(
		"malformed-input-never-distinguishes-unauthorized-callers-and-admits-no-run",
	);

	// skills over the wire.
	const skillsWire = await wire(plain, "skills", {
		app: "stellarc",
		name: "stellarc",
	});
	assert.match(
		(structured(skillsWire) as { content: string }).content,
		/# Stellarc tools/,
	);
	const navigation = await wire(plain, "skills", {
		app: "stellarc",
		file: "x.md",
	});
	assert.equal(navigation.reply.result?.isError, true);
	assert.match(
		navigation.reply.result?.content[0]?.text ?? "",
		/file is not supported/,
	);
	pass("skills-over-the-wire-reads-and-rejects-navigation");
} finally {
	globalThis.fetch = originalFetch;
	await app.dispose();
	otlp.stop(true);
	await owner.end();
}
