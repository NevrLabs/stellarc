import { AsyncLocalStorage } from "node:async_hooks";
import { Context, Effect, Layer } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { HttpRouter } from "effect/http";
import {
	Denied,
	type VerifiedIdentity,
} from "../../../packages/core-auth/src/store";
import type { approvedWrite } from "./approved-write";
import { type ProgramGate, ProgramPaused, runCode } from "./codemode";
import { invokeIntegrationFunction } from "./integration-registry";
import {
	type ConfiguredIntegration,
	type ConfiguredIntegrationOperation,
	type ConfiguredMirroredMcpIntegration,
	publicOutput,
} from "./integrations";
import {
	type CredentialContext,
	createOperationExecutor,
} from "./openapi-operation";
import { isPendingApproval, type PendingApproval } from "./pending-approval";
import type { createToolApprovals } from "./tool-approval";
import {
	ApprovalNotEnabled,
	ApprovalPending,
	approvalFloor,
	callTool,
	describeTool,
	InvalidToolInput,
	metaTools,
	needsApproval,
	type SurfaceEntry,
	searchTool,
	signatureOf,
	skillsTool,
	typeText,
	validateCallInput,
	validateDescribeInput,
	validateSearchInput,
} from "./tool-surface";

/** Approval-gated operations: one durable write per operation key, the
 * approvals queue they share, and where a human decides. Absent = approvals
 * are not enabled and gated operations are refused. */
export type ApprovalHost = {
	writes: ReadonlyMap<string, ReturnType<typeof approvedWrite>>;
	approvals: ReturnType<typeof createToolApprovals>;
	approvalUrl: (requestId: string) => string;
};
type Invocation = {
	/** The caller's credential as it stands now (an issuer identity is asked
	 * its live decision again). */
	credential: () => Promise<string | VerifiedIdentity>;
	trace: string;
	authorize: (scope?: string) => Promise<{ runId?: string }>;
	recheck: (scope: string) => Promise<void>;
	canReadOperation: (scope: string) => boolean;
	finish: (
		id: string,
		outcome: "completed" | "failed" | "cancelled",
	) => Promise<void>;
	signal: AbortSignal;
	requestId: string;
	/** Whom the sessions count for: one person over all their orgs. */
	caller: string;
	actor: string;
	subject: string;
	org: string;
	/** Delegation id when this caller is acting through one. Write enqueue
	 * keeps the same shape so compensation never depends on user-facing
	 * decision authority. */
	delegation?: string;
};
export function mcpGateway(
	origin: string,
	telemetry: Layer.Layer<never>,
	memoMap: Layer.MemoMap,
	integrations?: ConfiguredIntegration | readonly ConfiguredIntegration[],
	provider = "LOCAL FIXTURE ONLY",
	approvalHost?: ApprovalHost,
) {
	const current = new AsyncLocalStorage<Invocation>();
	const configured: readonly ConfiguredIntegration[] = Array.isArray(
		integrations,
	)
		? integrations
		: integrations
			? [integrations as ConfiguredIntegration]
			: [];
	const operations = configured.flatMap((entry) => [...entry.operations]);
	// Each integration resolves only its own credential handles. A per-user
	// integration (S6) is handed the authenticated caller's `{org, subject}`
	// from the per-invocation store: never from tool input, and a delegated
	// caller is flagged so its resolver can refuse it. Static ones ignore it.
	const resolveCredential = async (
		handle: string,
		signal: AbortSignal,
		ctx?: CredentialContext,
		options?: { refresh: true },
	) => {
		for (const entry of configured) {
			const value = await entry.resolveCredential(handle, signal, ctx, options);
			if (value) return value;
		}
		return "";
	};
	const operationsByKey = new Map(
		operations.map((operation) => [operation.key, operation]),
	);
	// Host-owned wire shaping (typed Gmail send -> server-built MIME): the one
	// integration that owns the operation shapes it.
	const wireBodyOf = new Map(
		configured.flatMap((entry) =>
			"wireBody" in entry
				? entry.operations.map(
						(operation) => [operation.key, entry.wireBody] as const,
					)
				: [],
		),
	);
	const credentialContext = (request: Invocation): CredentialContext => ({
		org: request.org,
		subject: request.subject,
		delegated: request.delegation !== undefined,
	});
	const mirroredIntegrations = configured.filter(
		(entry): entry is ConfiguredMirroredMcpIntegration => "refresh" in entry,
	);
	const refreshMirrored = async (request: Invocation) => {
		const visible = mirroredIntegrations.filter((entry) =>
			entry.operations.some((operation) =>
				request.canReadOperation(operation.scope),
			),
		);
		const callerKey = JSON.stringify([
			request.actor,
			request.subject,
			request.delegation ?? "",
		]);
		await Promise.all(
			visible.map((entry) => entry.refresh(request.signal, { callerKey })),
		);
	};
	const executor =
		configured.length > 0 &&
		createOperationExecutor(
			Object.fromEntries(
				operations.flatMap((operation) =>
					operation.plan ? [[operation.key, operation.plan] as const] : [],
				),
			),
			// PR484-R1-6: kept byte-equal to cloudflareOperationBounds in
			// integrations.ts — change both together.
			{ requestBytes: 8192, responseBytes: 65536, timeoutMillis: 5000 },
			{
				resolveCredential,
				wireBody: async (operation, body, ctx) => {
					const shape = wireBodyOf.get(operation);
					return shape ? shape(operation, body, ctx) : body;
				},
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
	// The text and `structuredContent` are one JSON value: round-tripping drops
	// `undefined` fields, which the structured encoder would otherwise refuse.
	const reply = (value: unknown, isError = false) => {
		const json = JSON.stringify(value);
		return {
			content: [{ type: "text" as const, text: json }],
			structuredContent: JSON.parse(json) as unknown,
			...(isError ? { isError: true } : {}),
		};
	};
	const denied = () =>
		new McpSchema.InternalError({ message: "Tool denied or unavailable" });
	// Malformed input is the caller's to fix and says why; anything else is
	// the one opaque denial.
	const failed = (error: unknown) =>
		error instanceof InvalidToolInput
			? new McpSchema.InvalidParams({ message: error.message })
			: denied();
	const noArguments = (payload: unknown) =>
		!!payload &&
		typeof payload === "object" &&
		!Array.isArray(payload) &&
		!Object.keys(payload).length;
	const parsePublic = (
		operation: ConfiguredIntegrationOperation,
		input: unknown,
	) => {
		const parsed = operation.definition.inputSchema.safeParse(input);
		if (!parsed.success) throw new InvalidToolInput("invalid_arguments");
		return parsed.data;
	};
	const transformPublic = (
		operation: ConfiguredIntegrationOperation,
		parsed: unknown,
	) =>
		operation.definition.transformInput
			? invokeIntegrationFunction(
					operation.registration,
					operation.operation,
					"transformInput",
					parsed,
				)
			: parsed;
	// Tighten-only: the floor always asks; a predicate can only add an ask.
	// Anything but "ask" or nothing from it is a definition integrity failure.
	const asksApproval = (
		operation: ConfiguredIntegrationOperation,
		parsed: unknown,
	) => {
		if (approvalFloor(operation.definition)) return true;
		if (!operation.definition.approval) return false;
		const answer = invokeIntegrationFunction(
			operation.registration,
			operation.operation,
			"approval",
			parsed,
		);
		if (answer === undefined) return false;
		if (answer === "ask") return true;
		throw new Error("definition_integrity");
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
	// Registry invocation pipeline, in this order: public input check, pure
	// input transform, transport-argument check and server-owned execution
	// (the executor refuses reflected credentials before returning data),
	// pure response transform, then the public output check. Nothing that needs
	// approval gets past the first line.
	async function callOperation(
		request: Invocation,
		operation: ConfiguredIntegrationOperation,
		input: unknown,
		signal: AbortSignal,
		mode: "call" | "code",
		program?: ProgramGate,
	) {
		if (
			!request.canReadOperation(operation.scope) ||
			(!operation.mirrored && !executor)
		)
			throw new Error("Tool denied");
		// Public input is checked before any authority or audit work, so a
		// malformed input is the caller's to fix and costs no run.
		const parsed = parsePublic(operation, input);
		const transportInput = transformPublic(operation, parsed);
		// Dynamic destinations (the Cloudflare path allowlist) are validated
		// before approval or authority work. Refusal is the same invalid-input
		// answer for every disallowed shape and costs no audit row or run.
		if (
			!operation.mirrored &&
			operation.validateTransportInput?.(transportInput) === false
		)
			throw new InvalidToolInput("invalid_arguments");
		if (
			needsApproval(operation.definition) &&
			asksApproval(operation, parsed)
		) {
			// Never runs here. Both `call` and code mode freeze the request for
			// a human decision; the dispatch happens later, through `resume`.
			const write = approvalHost?.writes.get(operation.key);
			if (!approvalHost || !write) throw new ApprovalNotEnabled();
			// Code mode: one write per program, claimed before anything is
			// awaited, so two concurrent writes cannot both enqueue.
			if (mode === "code") {
				if (!program) throw new ApprovalNotEnabled();
				program.claimWrite();
			}
			const created = await write.request(
				await request.credential(),
				request.requestId,
				request.trace,
				transportInput,
				request.delegation,
			);
			const pending: PendingApproval = {
				status: "approval-required",
				requestId: created.id,
				invocation: created.projection,
				expiresAt: created.expiresAt.toISOString(),
				approvalUrl: approvalHost.approvalUrl(created.id),
			};
			// PR481-R1-2: validate the envelope before releasing it. A pending
			// that fails the check must not strand its committed row: withdraw
			// it and fail the tool like any other host error.
			if (!isPendingApproval(pending)) {
				await approvalHost.approvals
					.systemCancel(created.id, request.org)
					.catch(() => {});
				throw new Error("invalid_pending_approval");
			}
			// Code mode ends the program here; the rest of it never runs.
			throw mode === "code"
				? new ProgramPaused(pending)
				: new ApprovalPending(pending);
		}
		const { runId } = await request.authorize(operation.scope);
		if (!runId) throw new Error("Missing admitted run");
		try {
			const data = operation.mirrored
				? await operation.mirrored.call(transportInput, signal, async () => {
						await request.recheck(operation.scope);
					})
				: await (async () => {
						const result = executor
							? await executor.execute(
									operation.key,
									transportInput,
									signal,
									credentialContext(request),
								)
							: undefined;
						if (result?.kind === "requiresApproval")
							throw new ApprovalNotEnabled();
						if (result?.kind !== "completed")
							throw new Error("Tool unavailable");
						return result.data;
					})();
			const output = publicOutput(operation, data);
			await request.finish(runId, "completed");
			await request.recheck(operation.scope);
			signal.throwIfAborted();
			return output;
		} catch (error) {
			await request.finish(runId, signal.aborted ? "cancelled" : "failed");
			throw error;
		}
	}
	const operationTypes = new Map(
		operations.map((operation) => [
			operation.key,
			{
				input: typeText(operation.definition.inputSchema),
				signature: signatureOf(
					operation.definition.inputSchema,
					operation.definition.outputSchema,
				),
			},
		]),
	);
	// The one caller-filtered projection: `search`, `describe`, `call` and the
	// code-mode catalog all read this list, so a grant hidden here is hidden
	// everywhere. `stellarc.status` is the host diagnostic, authorized by
	// `mcp:status`; every other entry needs its exact operation grant.
	const surface = (
		request: Invocation,
		mode: "call" | "code" = "call",
	): SurfaceEntry[] => [
		{
			path: "stellarc.status",
			description: "Read this gateway's metadata and authenticated identity.",
			input: "{}",
			signature:
				"(input: {}) => Promise<{ service: string; provider: string; actor: string; subject: string; org: string; requestId: string; runId: string }>",
			call: (input, signal) => {
				if (!noArguments(input))
					throw new InvalidToolInput("invalid_arguments");
				return status(request, signal);
			},
		},
		...operations
			.filter(
				(operation) =>
					request.canReadOperation(operation.scope) &&
					(operation.mirrored === undefined || operation.mirrored.available()),
			)
			.map(
				(operation): SurfaceEntry => ({
					path: operation.key,
					description: operation.description,
					...(operationTypes.get(operation.key) as {
						input: string;
						signature: string;
					}),
					scope: operation.scope,
					call: (input: unknown, signal: AbortSignal, program?: ProgramGate) =>
						callOperation(request, operation, input, signal, mode, program),
				}),
			),
	];
	// A handler for one meta-tool: the host identity is required, then the
	// pure tool function validates its own input before anything else runs.
	const run =
		(name: string, work: (request: Invocation, payload: unknown) => unknown) =>
		(payload: unknown) =>
			Effect.tryPromise({
				try: async () => {
					const request = current.getStore();
					if (!request) throw new Denied(401, "missing_identity");
					return reply(await work(request, payload));
				},
				catch: failed,
			}).pipe(Effect.withSpan(`stellarc.mcp.${name}`));
	const handlers: Record<
		(typeof metaTools)[number]["name"],
		(
			payload: unknown,
		) => Effect.Effect<
			ReturnType<typeof reply>,
			McpSchema.InternalError | McpSchema.InvalidParams
		>
	> = {
		skills: run("skills", (_request, payload) => skillsTool(payload)),
		search: run("search", async (request, payload) => {
			// PR475-R1-2: own input first — a malformed payload costs no
			// upstream request.
			validateSearchInput(payload);
			await refreshMirrored(request);
			return searchTool(surface(request), payload);
		}),
		describe: run("describe", async (request, payload) => {
			validateDescribeInput(payload);
			await refreshMirrored(request);
			return describeTool(surface(request), payload);
		}),
		call: run("call", async (request, payload) => {
			validateCallInput(payload);
			await refreshMirrored(request);
			return callTool(surface(request), payload, request.signal);
		}),
		resume: run("resume", async (request, payload) => {
			// One answer for everything that is not this caller's own, known
			// approval of an operation this caller holds: no state, no hint.
			const unavailable = {
				status: "unavailable" as const,
				reason: "not_found",
			};
			// Shape is the schema's: exactly {requestId: string}. Anything about
			// the id's value, including a malformed one, is the one answer.
			if (
				!payload ||
				typeof payload !== "object" ||
				Array.isArray(payload) ||
				Object.keys(payload).join() !== "requestId" ||
				typeof (payload as { requestId?: unknown }).requestId !== "string"
			)
				throw new InvalidToolInput(
					"resume: pass {requestId} exactly, as returned by approval-required",
				);
			const id = (payload as { requestId: string }).requestId;
			if (!/^[0-9a-f-]{36}$/.test(id)) return unavailable;
			if (!approvalHost) return unavailable;
			const row = await approvalHost.approvals
				.detail(request.org, id)
				.catch(() => undefined);
			const write = row && approvalHost.writes.get(row.operation);
			if (!write || !request.canReadOperation(write.scope)) return unavailable;
			return write.outcomeOf(await request.credential(), id, {
				signal: request.signal,
				trace: request.trace,
				recheck: () => request.credential(),
			});
		}),
		execute: (payload) =>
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
					await refreshMirrored(request);
					const tools = surface(request, "code");
					const result = await runCode(payload.code, tools, request.signal);
					// A value returned to the program is released to the caller
					// only if every scope it was read under is still granted. A
					// frozen write counts under its own scope.
					const used = new Set(
						result.toolCalls
							.filter((c) => c.ok || c.awaitingApproval)
							.flatMap(
								(c) => tools.find((t) => t.path === c.path)?.scope ?? [],
							),
					);
					try {
						for (const scope of used) await request.recheck(scope);
						request.signal.throwIfAborted();
						// A write froze: the result is the pending object, the same
						// top-level shape `call` returns, and nothing else.
						if (result.pending !== undefined) return reply(result.pending);
						// Executor-compatible envelope.
						const { ok, value, error, logs, toolCalls } = result;
						return reply(
							{
								status: "completed",
								execution: { ok, value, error, logs, toolCalls },
							},
							!ok,
						);
					} catch (error) {
						// The approval row is committed but its requestId cannot
						// reach the caller: withdraw it (best effort; one that cannot
						// be withdrawn expires and is audited by the maintenance loop).
						const frozen = result.pending;
						if (frozen && approvalHost)
							await approvalHost.approvals
								.systemCancel(frozen.requestId, request.org)
								.catch(() => {});
						throw error;
					}
				},
				catch: denied,
			}).pipe(Effect.withSpan("stellarc.mcp.execute")),
	};
	const registrations = Layer.effectDiscard(
		Effect.gen(function* () {
			const server = yield* McpServer.McpServer;
			const services = yield* Effect.context<never>();
			for (const tool of metaTools)
				yield* server.addTool({
					tool: new McpSchema.Tool({
						name: tool.name,
						description: tool.description,
						inputSchema: tool.inputSchema,
						annotations: tool.annotations,
						...(tool.meta ? { _meta: tool.meta } : {}),
					}),
					annotations: Context.empty(),
					services,
					handle: handlers[tool.name],
				});
		}),
	);
	const tools = metaTools.map((tool) => tool.name);
	const sessions = new Map<
		string,
		{ binding: string; caller: string; expires: number }
	>();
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
		// Effect keeps a table of its own, and when that is full it ends the
		// longest unused session of anybody. Ours has 1000 at most, so what it
		// ends is one that ran out here, as long as `end` tells it of the others.
		maxSessions: 1100,
		allowSubscriptions: false,
		registrations,
	}).pipe(Layer.provideMerge(HttpRouter.layer), Layer.provideMerge(telemetry));
	const handler = HttpRouter.toWebHandler(layer, { memoMap });
	/** Ends a session here and in Effect's table. */
	const end = (id: string) => {
		sessions.delete(id);
		return handler.handler(
			new Request(`${origin}/mcp`, {
				method: "DELETE",
				headers: { "mcp-session-id": id },
			}),
		);
	};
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
			const open = session ? sessions.get(session) : undefined;
			if (session && open?.binding !== binding)
				return new Response("session not found", { status: 404 });
			// Used now, so last in line to go: an hour from here, and behind the
			// caller's other sessions.
			if (session && open) {
				sessions.delete(session);
				sessions.set(session, { ...open, expires: Date.now() + 3600000 });
			}
			if (!session && sessions.size >= 1000)
				return new Response("session capacity", { status: 429 });
			if (request.method === "POST") {
				const payload = (await request
					.clone()
					.json()
					.catch(() => undefined)) as { method?: unknown } | undefined;
				if (
					payload &&
					typeof payload === "object" &&
					!Array.isArray(payload) &&
					payload.method === "tools/list"
				)
					await refreshMirrored(invocation);
			}
			const response = await current.run(invocation, () =>
				handler.handler(request),
			);
			const created = response.headers.get("mcp-session-id");
			if (created) {
				// ponytail: 100 of the 1000 per caller, so that one caller cannot
				// use them up. Its own longest unused goes, and that client starts
				// a new one, as it does when a session runs out.
				const { caller } = invocation;
				const own = [...sessions].filter(([, s]) => s.caller === caller);
				if (own.length >= 100) await end(own[0][0]);
				sessions.set(created, {
					binding,
					caller,
					expires: Date.now() + 3600000,
				});
			}
			if (session && request.method === "DELETE" && response.ok)
				sessions.delete(session);
			return response;
		},
		dispose: async () => {
			await Promise.allSettled(
				mirroredIntegrations.map((entry) => entry.dispose()),
			);
			await handler.dispose();
		},
	};
}
