import { AsyncLocalStorage } from "node:async_hooks";
import { Context, Effect, Layer } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { HttpRouter } from "effect/http";
import { z } from "zod";
import { Denied } from "../../../packages/core-auth/src/store";
import { type CodeTool, codeLimits, runCode } from "./codemode";
import { invokeIntegrationFunction } from "./integration-registry";
import type {
	ConfiguredIntegration,
	ConfiguredIntegrationOperation,
} from "./integrations";
import { createOperationExecutor } from "./openapi-operation";

type Invocation = {
	authorize: (scope?: string) => Promise<{ runId?: string }>;
	recheck: (scope: string) => Promise<void>;
	canReadOperation: (scope: string) => boolean;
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
	integration?: ConfiguredIntegration,
	provider = "LOCAL FIXTURE ONLY",
) {
	const current = new AsyncLocalStorage<Invocation>();
	const operations = integration?.operations ?? [];
	const operationsByToolName = new Map(
		operations.map((operation) => [operation.toolName, operation]),
	);
	const operationsByKey = new Map(
		operations.map((operation) => [operation.key, operation]),
	);
	const visibility = McpServer.visibility(({ target }) =>
		Effect.sync(() => {
			const operation = operationsByToolName.get(String(target));
			return (
				!operation ||
				current.getStore()?.canReadOperation(operation.scope) === true
			);
		}),
	);
	const executor =
		integration &&
		createOperationExecutor(
			Object.fromEntries(
				operations.map((operation) => [operation.key, operation.plan]),
			),
			{ requestBytes: 8192, responseBytes: 65536, timeoutMillis: 5000 },
			{
				resolveCredential: integration.resolveCredential,
				authorize: async (identity, phase) => {
					const operation = operationsByKey.get(identity.operation);
					const request = current.getStore();
					if (
						!operation ||
						!request?.canReadOperation(operation.scope) ||
						identity.revision !== operation.revision
					)
						return { kind: "deny", binding: identity.binding };
					if (phase === "dispatch") await request.recheck(operation.scope);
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
	const inputJsonSchema = (operation: ConfiguredIntegrationOperation) => {
		const schema = {
			...(z.toJSONSchema(operation.definition.inputSchema) as Record<
				string,
				unknown
			>),
		};
		delete schema.$schema;
		return schema;
	};
	const publicInput = (
		operation: ConfiguredIntegrationOperation,
		input: unknown,
	) => {
		const parsed = operation.definition.inputSchema.safeParse(input);
		if (!parsed.success) throw new Error("invalid_arguments");
		if (!operation.definition.transformInput) return parsed.data;
		return invokeIntegrationFunction(
			operation.registration,
			operation.operation,
			"transformInput",
			parsed.data,
		);
	};
	const publicOutput = (
		operation: ConfiguredIntegrationOperation,
		result: unknown,
	) => {
		const transformed = operation.definition.transformResponse
			? invokeIntegrationFunction(
					operation.registration,
					operation.operation,
					"transformResponse",
					result,
				)
			: result;
		const parsed = operation.definition.outputSchema.safeParse(transformed);
		if (!parsed.success) throw new Error("invalid_response");
		return parsed.data;
	};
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
	async function callOperation(
		request: Invocation,
		operation: ConfiguredIntegrationOperation,
		input: unknown,
		signal: AbortSignal,
	) {
		if (!integration || !executor || !request.canReadOperation(operation.scope))
			throw new Error("Tool denied");
		const transportInput = publicInput(operation, input);
		const { runId } = await request.authorize(operation.scope);
		if (!runId) throw new Error("Missing admitted run");
		try {
			const result = await executor.execute(
				operation.key,
				transportInput,
				signal,
			);
			if (result.kind !== "completed") throw new Error("Tool unavailable");
			const output = publicOutput(operation, result.data);
			await request.finish(runId, "completed");
			await request.recheck(operation.scope);
			signal.throwIfAborted();
			return output;
		} catch (error) {
			await request.finish(runId, signal.aborted ? "cancelled" : "failed");
			throw error;
		}
	}
	const signature = (operation: ConfiguredIntegrationOperation) =>
		operation.key === "resend.listDomains"
			? "(input: {}) => Promise<{ domains: { id: string; name: string }[] }>"
			: "(input: unknown) => Promise<unknown>";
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
		...operations
			.filter((operation) => request.canReadOperation(operation.scope))
			.map(
				(operation): CodeTool => ({
					path: operation.key,
					description: operation.description,
					signature: signature(operation),
					scope: operation.scope,
					call: (input: unknown, signal: AbortSignal) =>
						callOperation(request, operation, input, signal),
				}),
			),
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
				for (const operation of operations) {
					yield* server.addTool({
						tool: new McpSchema.Tool({
							name: operation.toolName,
							description: operation.description,
							inputSchema: inputJsonSchema(operation),
						}),
						annotations: Context.empty(),
						services,
						handle: (payload: unknown) =>
							Effect.tryPromise({
								try: async () => {
									const request = current.getStore();
									if (!request) throw new Error("Tool denied");
									return text(
										await callOperation(
											request,
											operation,
											payload,
											request.signal,
										),
									);
								},
								catch: denied,
							}),
					});
				}
		}),
	).pipe(Layer.provide(visibility.layer));
	const tools = [
		"execute",
		"stellarc_status",
		...(integration && executor
			? operations.map((operation) => operation.toolName)
			: []),
	];
	const sessions = new Map<string, { binding: string; expires: number }>();
	const layer = McpServer.layerHttp({
		name: "stellarc-gateway",
		version: "0.1.0",
		path: "/mcp",
		protocols: [
			McpProtocol.v2026_07_28,
			McpProtocol.v2025_11_25,
			McpProtocol.v2025_06_18,
			McpProtocol.v2025_03_26,
		],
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
