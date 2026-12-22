import type {
	Adapter,
	Counts,
	HealthClass,
	Json,
	Quota,
	UsageObserver,
} from "../provider-adapters";

const maxDateEpochMs = 8_640_000_000_000_000;

const object = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);

function pickChatFields(body: Json): Json {
	return {
		...(body.messages === undefined ? {} : { messages: body.messages }),
		...(body.tools === undefined ? {} : { tools: body.tools }),
		...(body.tool_choice === undefined
			? {}
			: { tool_choice: body.tool_choice }),
		...(body.parallel_tool_calls === undefined
			? {}
			: { parallel_tool_calls: body.parallel_tool_calls }),
		...(body.temperature === undefined
			? {}
			: { temperature: body.temperature }),
		...(body.top_p === undefined ? {} : { top_p: body.top_p }),
		...(body.max_tokens === undefined ? {} : { max_tokens: body.max_tokens }),
		...(body.max_completion_tokens === undefined
			? {}
			: { max_completion_tokens: body.max_completion_tokens }),
		...(body.presence_penalty === undefined
			? {}
			: { presence_penalty: body.presence_penalty }),
		...(body.frequency_penalty === undefined
			? {}
			: { frequency_penalty: body.frequency_penalty }),
		...(body.logit_bias === undefined ? {} : { logit_bias: body.logit_bias }),
		...(body.stop === undefined ? {} : { stop: body.stop }),
		...(body.response_format === undefined
			? {}
			: { response_format: body.response_format }),
		...(body.seed === undefined ? {} : { seed: body.seed }),
		...(body.stream_options === undefined
			? {}
			: { stream_options: body.stream_options }),
		...(body.metadata === undefined ? {} : { metadata: body.metadata }),
	};
}

function nonnegativeInteger(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

function createChatUsageObserver(): UsageObserver {
	let captured: Counts | undefined;
	return {
		feed: (piece) => {
			if (!object(piece.usage)) return;
			const usage = piece.usage;
			const input = nonnegativeInteger(usage.prompt_tokens);
			const output = nonnegativeInteger(usage.completion_tokens);
			if (input === undefined && output === undefined) return;
			const details = object(usage.prompt_tokens_details)
				? usage.prompt_tokens_details
				: {};
			captured = {
				...(input === undefined ? {} : { input: input }),
				...(output === undefined ? {} : { output: output }),
				...(nonnegativeInteger(details.cached_tokens) === undefined
					? {}
					: { cacheRead: nonnegativeInteger(details.cached_tokens) as number }),
			};
		},
		finalize: () => captured,
	};
}

function classifyQuota(
	status: number,
	safeHeaders: Headers,
	body: Json,
): Quota | undefined {
	if (status !== 402 && status !== 429) return undefined;
	const resetCandidates = [
		safeHeaders.get("x-ratelimit-reset"),
		safeHeaders.get("x-rate-limit-reset"),
	];
	let resetAt: number | undefined;
	for (const candidate of resetCandidates) {
		if (!candidate || !/^\d{1,16}$/.test(candidate)) continue;
		const value = Number(candidate);
		const epoch =
			value >= 1_000_000_000_000
				? value
				: value >= 1_000_000_000
					? value * 1000
					: undefined;
		if (epoch !== undefined && epoch <= maxDateEpochMs) {
			resetAt = epoch;
			break;
		}
	}
	const error = object(body.error) ? body.error : {};
	const scopeText = typeof error.scope === "string" ? error.scope : "";
	return {
		...(resetAt === undefined ? {} : { resetAt: resetAt }),
		scope: scopeText === "model" ? "model" : "account",
	};
}

function classifyHealth(status: number): HealthClass {
	if (status === 401 || status === 403) return "credential";
	if (status === 402 || status === 429) return "rejected_no_effect";
	if (
		status === 400 ||
		status === 404 ||
		status === 408 ||
		status === 413 ||
		status === 422
	)
		return "request";
	return "ambiguous_transient";
}

const identity = <T>(value: T): T => value;

export const glmChat: Adapter = {
	id: "glm-chat",
	transport: {
		transport: "http",
		origin: "https://api.z.ai",
		paths: ["/api/coding/paas/v4/chat/completions"],
		auth: { kind: "api-key", header: "authorization", scheme: "bearer" },
	},
	wires: {
		chat: {
			shapeRequest: (call) => ({
				kind: "http",
				path: "/api/coding/paas/v4/chat/completions",
				upstreamWire: "chat",
				upstreamStream: call.stream,
				headers: {
					"content-type": "application/json",
					accept: call.stream ? "text/event-stream" : "application/json",
				},
				body: {
					...pickChatFields(call.body),
					model: call.model,
					stream: call.stream,
				},
			}),
			transformResponse: (_call, body) => body,
			transformStream: (_call) => (frame) => [frame],
		},
	},
	cache: { mode: "pass", applyCache: identity },
	usage: { createUsageObserver: createChatUsageObserver, contextReserve: 0 },
	quota: { classifyQuota: classifyQuota },
	health: { classifyHealth: classifyHealth },
};
