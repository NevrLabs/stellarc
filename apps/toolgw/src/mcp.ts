import { AsyncLocalStorage } from "node:async_hooks";
import { Context, Effect, Layer } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { HttpRouter } from "effect/http";
import { Denied } from "../../../packages/core-auth/src/store";
import { type CodeTool, codeLimits, runCode } from "./codemode";
import type { configuredIntegration } from "./integrations";
import { createOperationExecutor } from "./openapi-operation";

type Invocation = {
	authorize: (scope?: string) => Promise<{ runId?: string }>;
	recheck: (scope: string) => Promise<void>;
	canReadIntegration: boolean;
	finish: (
		id: string,
		outcome: "completed" | "failed" | "cancelled",
	) => Promise<void>;
	signal: AbortSignal;
	requestId: string;
	actor: string;
	subject: string;
	org: string;
};
export function mcpGateway(
	origin: string,
	telemetry: Layer.Layer<never>,
	memoMap: Layer.MemoMap,
	integration?: ReturnType<typeof configuredIntegration>,
	provider = "LOCAL FIXTURE ONLY",
) {
	const current = new AsyncLocalStorage<Invocation>();
	const visibility = McpServer.visibility(({ target }) =>
		Effect.sync(
			() =>
				target !== integration?.name ||
				current.getStore()?.canReadIntegration === true,
		),
	);
	const executor =
		integration &&
		createOperationExecutor(
			{ [integration.name]: integration.plan },
			{ requestBytes: 8192, responseBytes: 65536, timeoutMillis: 5000 },
			{
				resolveCredential: integration.resolveCredential,
				authorize: async (identity, phase) => {
					const request = current.getStore();
					if (
						!request?.canReadIntegration ||
						identity.operation !== integration.name ||
						identity.revision !== integration.plan.revision
					)
						return { kind: "deny", binding: identity.binding };
					if (phase === "dispatch") await request.recheck(integration.scope);
					return { kind: "allow", binding: identity.binding };
				},
			},
		);
	const text = (value: unknown) => ({
		content: [{ type: "text" as const, text: JSON.stringify(value) }],
	});
	const denied = () =>
		new McpSchema.InternalError({ message: "Tool denied or unavailable" });
	const noArguments = (payload: unknown) =>
		!!payload &&
		typeof payload === "object" &&
		!Array.isArray(payload) &&
		!Object.keys(payload).length;
	// Each tool runs under its own admitted run whether it is called directly
	// or from a code-mode program; signal is the caller's (program's) signal.
	async function status(request: Invocation, signal: AbortSignal) {
		const admitted = await request.authorize();
		if (!admitted.runId) throw new Error("Missing admitted run");
		if (signal.aborted) {
			await request.finish(admitted.runId, "cancelled");
			throw new Denied(499, "cancelled");
		}
		await request.finish(admitted.runId, "completed");
		signal.throwIfAborted();
		return {
			service: "stellarc-gateway",
			provider,
			actor: request.actor,
			subject: request.subject,
			org: request.org,
			requestId: request.requestId,
			runId: admitted.runId,
		};
	}
	async function listDomains(request: Invocation, signal: AbortSignal) {
		if (!integration || !executor || !request.canReadIntegration)
			throw new Error("Tool denied");
		const { runId } = await request.authorize(integration.scope);
		if (!runId) throw new Error("Missing admitted run");
		try {
			const result = await executor.execute(integration.name, {}, signal);
			if (result.kind !== "completed") throw new Error("Tool unavailable");
			const rows: unknown =
				result.data && typeof result.data === "object" && "data" in result.data
					? result.data.data
					: null;
			if (!Array.isArray(rows) || rows.length > 100)
				throw new Error("Invalid tool response");
			const domains = rows.map((row: unknown) => {
				if (
					!row ||
					typeof row !== "object" ||
					!("id" in row) ||
					typeof row.id !== "string" ||
					row.id.length > 128 ||
					!("name" in row) ||
					typeof row.name !== "string" ||
					row.name.length > 253
				)
					throw new Error("Invalid domain");
				return { id: row.id, name: row.name };
			});
			await request.finish(runId, "completed");
			await request.recheck(integration.scope);
			signal.throwIfAborted();
			return { domains };
		} catch (error) {
			await request.finish(runId, signal.aborted ? "cancelled" : "failed");
			throw error;
		}
	}
	const codeTools = (request: Invocation): CodeTool[] => [
		{
			path: "stellarc.status",
			description: "Read this gateway's metadata and authenticated identity.",
			signature:
				"(input: {}) => Promise<{ service: string; actor: string; subject: string; org: string; requestId: string; runId: string }>",
			call: (input, signal) => {
				if (!noArguments(input)) throw new Error("invalid_arguments");
				return status(request, signal);
			},
		},
		...(integration && request.canReadIntegration
			? [
					{
						path: "resend.listDomains",
						description: "List domains for the approved Resend connection.",
						signature:
							"(input: {}) => Promise<{ domains: { id: string; name: string }[] }>",
						scope: integration.scope,
						call: (input: unknown, signal: AbortSignal) => {
							if (!noArguments(input)) throw new Error("invalid_arguments");
							return listDomains(request, signal);
						},
					},
				]
			: []),
	];
	const registrations = Layer.effectDiscard(
		Effect.gen(function* () {
			const server = yield* McpServer.McpServer;
			const services = yield* Effect.context<never>();
			yield* server.addTool({
				tool: new McpSchema.Tool({
					name: "execute",
					description: [
						"Run one JavaScript program over the gateway tools you are granted (code mode).",
						"Tools are async functions under `tools`; `tools.search({ query })` and `tools.search.describe({ paths })` list them.",
						"Return a small JSON value; `console.log` output comes back in `logs`.",
						`No fetch, process, timers or imports. Limits: ${codeLimits.calls} tool calls (${codeLimits.concurrentCalls} in flight), ${codeLimits.millis / 1000}s, ${codeLimits.sourceChars} source chars, ${codeLimits.valueBytes} bytes per value.`,
						"Tool errors are opaque; earlier calls stay in effect, so never blindly re-run a failed program.",
					].join(" "),
					inputSchema: {
						type: "object",
						properties: { code: { type: "string" } },
						required: ["code"],
						additionalProperties: false,
					},
				}),
				annotations: Context.empty(),
				services,
				handle: (payload: unknown) =>
					Effect.tryPromise({
						try: async () => {
							const request = current.getStore();
							if (
								!request ||
								!payload ||
								typeof payload !== "object" ||
								Object.keys(payload).join() !== "code" ||
								!("code" in payload) ||
								typeof payload.code !== "string"
							)
								throw new Denied(400, "invalid_arguments");
							const tools = codeTools(request);
							const result = await runCode(payload.code, tools, request.signal);
							// A value returned to the program is released to the caller
							// only if every scope it was read under is still granted.
							const used = new Set(
								result.toolCalls
									.filter((c) => c.ok)
									.flatMap(
										(c) => tools.find((t) => t.path === c.path)?.scope ?? [],
									),
							);
							for (const scope of used) await request.recheck(scope);
							request.signal.throwIfAborted();
							// Executor-compatible envelope.
							const { ok, value, error, logs, toolCalls } = result;
							return {
								...text({
									status: "completed",
									execution: { ok, value, error, logs, toolCalls },
								}),
								isError: !ok,
							};
						},
						catch: denied,
					}).pipe(Effect.withSpan("stellarc.mcp.execute")),
			});
			yield* server.addTool({
				tool: new McpSchema.Tool({
					name: "stellarc_status",
					description:
						"Read this gateway's metadata and authenticated identity. No prompts, secrets or host commands.",
					inputSchema: {
						type: "object",
						properties: {},
						additionalProperties: false,
					},
				}),
				annotations: Context.empty(),
				services,
				handle: (payload: unknown) =>
					Effect.tryPromise({
						try: async () => {
							const request = current.getStore();
							if (!request) throw new Denied(401, "missing_identity");
							if (!noArguments(payload))
								throw new Denied(400, "invalid_arguments");
							return text(await status(request, request.signal));
						},
						catch: denied,
					}).pipe(Effect.withSpan("stellarc.mcp.stellarc_status")),
			});
			if (integration && executor)
				yield* server.addTool({
					tool: new McpSchema.Tool({
						name: integration.name,
						description: "List domains for the approved Resend connection.",
						inputSchema: {
							type: "object",
							properties: {},
							additionalProperties: false,
						},
					}),
					annotations: Context.empty(),
					services,
					handle: (payload: unknown) =>
						Effect.tryPromise({
							try: async () => {
								const request = current.getStore();
								if (!request || !noArguments(payload))
									throw new Error("Tool denied");
								return text(await listDomains(request, request.signal));
							},
							catch: denied,
						}),
				});
		}),
	).pipe(Layer.provide(visibility.layer));
	const tools = [
		"execute",
		"stellarc_status",
		...(integration && executor ? [integration.name] : []),
	];
	const sessions = new Map<string, { binding: string; expires: number }>();
	const layer = McpServer.layerHttp({
		name: "stellarc-gateway",
		version: "0.1.0",
		path: "/mcp",
		protocols: [McpProtocol.v2025_11_25, McpProtocol.v2026_07_28],
		allowedOrigins: [origin],
		allowSessionTermination: true,
		allowSubscriptions: false,
		registrations,
	}).pipe(Layer.provideMerge(HttpRouter.layer), Layer.provideMerge(telemetry));
	const handler = HttpRouter.toWebHandler(layer, { memoMap });
	return {
		tools,
		async handler(request: Request, invocation: Invocation) {
			const binding = JSON.stringify([
				invocation.actor,
				invocation.subject,
				invocation.org,
				request.headers.get("x-stellarc-delegation") ?? "",
			]);
			const session = request.headers.get("mcp-session-id");
			for (const [id, s] of sessions)
				if (s.expires <= Date.now()) sessions.delete(id);
			if (session && sessions.get(session)?.binding !== binding)
				return new Response("session not found", { status: 404 });
			if (!session && sessions.size >= 1000)
				return new Response("session capacity", { status: 429 });
			const response = await current.run(invocation, () =>
				handler.handler(request),
			);
			const created = response.headers.get("mcp-session-id");
			if (created)
				sessions.set(created, { binding, expires: Date.now() + 3600000 });
			if (session && request.method === "DELETE" && response.ok)
				sessions.delete(session);
			return response;
		},
		dispose: handler.dispose,
	};
}
