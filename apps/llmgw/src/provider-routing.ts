import { boundedSse } from "./bounded-sse";

export type ProviderProtocol = "chat" | "messages" | "responses";
export type ProviderRoute = Readonly<{
	alias: string;
	provider: string;
	model: string;
	protocol: ProviderProtocol;
	endpoint: string;
	credential: string;
	contextLength?: number;
	maxCompletionTokens?: number;
	inputModalities?: readonly string[];
}>;
export type QuotaEvidence = {
	readonly resetAt?: number;
	readonly scope: "account" | "model";
};
export class ProviderRoutingError extends Error {
	constructor(
		readonly status: number,
		readonly reason: string,
		readonly retryAfter?: string,
		readonly quota?: QuotaEvidence,
	) {
		super(reason);
	}
}
const paths = {
	chat: "/v1/chat/completions",
	messages: "/v1/messages",
	responses: "/v1/responses",
} as const;
const object = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v);
const identifier = (v: unknown): v is string =>
	typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._/:[\]-]{0,199}$/.test(v);
const fail = (status: number, reason: string): never => {
	throw new ProviderRoutingError(status, reason);
};
const safeReason = (value: unknown): value is string =>
	typeof value === "string" && /^[a-z][a-z0-9_]{0,127}$/.test(value);
const structuredFailure = (
	error: unknown,
): error is { status: number; reason: string } =>
	object(error) &&
	typeof error.status === "number" &&
	Number.isSafeInteger(error.status) &&
	error.status >= 400 &&
	error.status <= 599 &&
	safeReason(error.reason);
const safeStreamFailure = (error: unknown) => {
	if (error instanceof ProviderRoutingError)
		return { status: error.status, reason: error.reason };
	if (structuredFailure(error))
		return { status: error.status, reason: error.reason };
	return { status: 502, reason: "provider_stream_failure" };
};
const nativeErrorType = (protocol: ProviderProtocol, status: number) => {
	if (status === 401) return "authentication_error";
	if (status === 403) return "permission_error";
	if (status === 404) return "not_found_error";
	if (status === 408) return "timeout_error";
	if (status === 413) return "request_too_large";
	if (status === 429) return "rate_limit_error";
	if (status >= 500) return protocol === "chat" ? "server_error" : "api_error";
	return "invalid_request_error";
};
const nativeErrorFrame = (
	protocol: ProviderProtocol,
	status: number,
	reason: string,
	structured = false,
) => {
	const type = nativeErrorType(protocol, status);
	if (protocol === "chat")
		return `data: ${JSON.stringify({
			error: {
				type,
				message: reason,
				...(structured ? { code: reason } : {}),
			},
		})}\n\n`;
	return `event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message: reason } })}\n\n`;
};

// Config is server-owned, never taken from a request. Credential values live elsewhere.
export function validateRoutes(value: unknown): readonly ProviderRoute[] {
	if (!Array.isArray(value) || !value.length || value.length > 64)
		return fail(503, "invalid_routes");
	const seen = new Set<string>();
	return Object.freeze(
		value.map((v): ProviderRoute => {
			if (
				!object(v) ||
				Object.keys(v).some(
					(k) =>
						![
							"alias",
							"provider",
							"model",
							"protocol",
							"endpoint",
							"credential",
							"contextLength",
							"maxCompletionTokens",
							"inputModalities",
						].includes(k),
				) ||
				![v.alias, v.provider, v.model, v.credential].every(identifier) ||
				typeof v.protocol !== "string" ||
				!Object.hasOwn(paths, v.protocol) ||
				typeof v.endpoint !== "string" ||
				(v.contextLength !== undefined &&
					(!Number.isSafeInteger(v.contextLength) ||
						Number(v.contextLength) <= 0)) ||
				(v.maxCompletionTokens !== undefined &&
					(!Number.isSafeInteger(v.maxCompletionTokens) ||
						Number(v.maxCompletionTokens) <= 0)) ||
				(v.inputModalities !== undefined &&
					(!Array.isArray(v.inputModalities) ||
						v.inputModalities.some(
							(modality) =>
								typeof modality !== "string" ||
								!/^[a-z][a-z0-9-]{0,31}$/.test(modality),
						)))
			)
				return fail(503, "invalid_routes");
			let endpoint: URL;
			try {
				endpoint = new URL(v.endpoint);
			} catch {
				return fail(503, "invalid_routes");
			}
			const protocol = v.protocol as ProviderProtocol;
			const suffix = paths[protocol].slice(3);
			const key = `${protocol}:${v.alias}`;
			if (
				value.some(
					(other) =>
						object(other) &&
						other !== v &&
						other.alias === v.alias &&
						(other.provider !== v.provider ||
							other.contextLength !== v.contextLength),
				) ||
				seen.has(key) ||
				endpoint.protocol !== "https:" ||
				endpoint.username ||
				endpoint.password ||
				endpoint.search ||
				endpoint.hash ||
				!endpoint.pathname.endsWith(suffix)
			)
				return fail(503, "invalid_routes");
			seen.add(key);
			return Object.freeze({ ...v }) as ProviderRoute;
		}),
	);
}

export function modelCatalog(routes: readonly ProviderRoute[]) {
	// Same alias may expose several native protocols, with consistent catalog metadata.
	const seen = new Set<string>();
	return {
		object: "list",
		data: routes
			.filter((r) => !seen.has(r.alias) && !!seen.add(r.alias))
			.map((r) => ({
				id: r.alias,
				object: "model",
				owned_by: r.provider,
				...(r.contextLength === undefined
					? {}
					: { context_length: r.contextLength }),
				...(r.maxCompletionTokens === undefined
					? {}
					: { max_completion_tokens: r.maxCompletionTokens }),
				...(r.inputModalities === undefined
					? {}
					: {
							input_modalities: r.inputModalities,
							capabilities: {
								...(r.inputModalities.includes("image")
									? { vision: true }
									: {}),
								...(r.inputModalities.includes("pdf") ? { pdf: true } : {}),
								...(r.inputModalities.includes("audio")
									? { audio_input: true }
									: {}),
								...(r.inputModalities.includes("video")
									? { video_input: true }
									: {}),
							},
						}),
			})),
	};
}

export function prepareProviderRequest(
	routes: readonly ProviderRoute[],
	path: string,
	payload: unknown,
	credential: (handle: string) => string | undefined,
) {
	const protocol = (Object.keys(paths) as ProviderProtocol[]).find(
		(p) => paths[p] === path,
	);
	if (!protocol) return fail(404, "unsupported_endpoint");
	if (
		!object(payload) ||
		typeof payload.model !== "string" ||
		(payload.stream !== undefined && typeof payload.stream !== "boolean")
	)
		return fail(400, "invalid_request");
	const route = routes.find(
		(r) => r.protocol === protocol && r.alias === payload.model,
	);
	if (!route) return fail(404, "model_not_found");
	if (
		(protocol === "responses"
			? payload.input === undefined
			: !Array.isArray(payload.messages)) ||
		(protocol === "messages" &&
			(!Number.isSafeInteger(payload.max_tokens) ||
				Number(payload.max_tokens) < 1))
	)
		return fail(400, "invalid_request");
	const secret = credential(route.credential);
	if (!secret || /[\r\n]/.test(secret))
		return fail(503, "credential_unavailable");
	const headers = new Headers({
		"content-type": "application/json",
		accept: payload.stream === true ? "text/event-stream" : "application/json",
	});
	if (protocol === "messages") {
		headers.set("x-api-key", secret);
		headers.set("anthropic-version", "2023-06-01");
	} else headers.set("authorization", `Bearer ${secret}`);
	// No client headers, URL, auth or implicit fallback. Unknown provider body fields survive.
	const body: Record<string, unknown> = { ...payload, model: route.model };
	return {
		endpoint: route.endpoint,
		protocol,
		headers,
		body,
		redirect: "error" as const,
	};
}

export function prepareMessagesCountTokensRequest(
	route: ProviderRoute,
	payload: unknown,
	credential: (handle: string) => string | undefined,
): {
	endpoint: string;
	protocol: "messages";
	headers: Headers;
	body: Record<string, unknown>;
	redirect: "error";
} {
	if (route.protocol !== "messages") return fail(404, "unsupported_endpoint");
	if (
		!object(payload) ||
		payload.model !== route.alias ||
		!Array.isArray(payload.messages)
	)
		return fail(400, "invalid_request");
	const secret = credential(route.credential);
	if (!secret || /[\r\n]/.test(secret))
		return fail(503, "credential_unavailable");
	const headers = new Headers({
		"content-type": "application/json",
		accept: "application/json",
		"x-api-key": secret,
		"anthropic-version": "2023-06-01",
	});
	return {
		endpoint: `${route.endpoint}/count_tokens`,
		protocol: route.protocol,
		headers,
		body: { ...payload, model: route.model },
		redirect: "error" as const,
	};
}

export async function providerCountTokensResponse(
	upstream: Response,
	signal: AbortSignal,
): Promise<Response> {
	if (!upstream.ok) {
		void upstream.body?.cancel().catch(() => {});
		const retry = upstream.headers.get("retry-after") ?? "";
		throw new ProviderRoutingError(
			upstream.status === 429 ? 429 : 502,
			"upstream_failure",
			/^\d{1,6}$/.test(retry) ? retry : undefined,
		);
	}
	const contentType = upstream.headers
		.get("content-type")
		?.split(";")[0]
		.trim()
		.toLowerCase();
	if (!upstream.body || contentType !== "application/json") {
		void upstream.body?.cancel().catch(() => {});
		return fail(502, "upstream_content_type");
	}
	const reader = upstream.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	let cleaning: Promise<void> | undefined;
	let reading: ReturnType<typeof reader.read> | undefined;
	const cleanup = () =>
		(cleaning ??= (async () => {
			const cancellation = reader.cancel().catch(() => {});
			await reader.closed.catch(() => {});
			await reading?.catch(() => {});
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					cancellation,
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 100);
					}),
				]);
			} finally {
				clearTimeout(timer);
				reader.releaseLock();
			}
		})());
	let rejectInterrupted!: (error: Error) => void;
	const interrupted = new Promise<never>((_, reject) => {
		rejectInterrupted = reject;
	});
	const cancel = () => {
		rejectInterrupted(
			signal.reason instanceof Error ? signal.reason : new Error("aborted"),
		);
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (signal.aborted) cancel();
		for (;;) {
			reading = reader.read();
			const next = await Promise.race([reading, interrupted]);
			reading = undefined;
			signal.throwIfAborted();
			bytes += next.value?.byteLength ?? 0;
			if (bytes > 16 * 1024 * 1024) return fail(502, "upstream_body_limit");
			if (next.done) break;
			chunks.push(next.value);
		}
		let value: unknown;
		try {
			value = JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
			);
		} catch {
			return fail(502, "provider_invalid_json");
		}
		if (
			!object(value) ||
			"error" in value ||
			!Number.isSafeInteger(value.input_tokens) ||
			Number(value.input_tokens) < 0
		)
			return fail(502, "provider_invalid_count");
		await cleanup();
		signal.throwIfAborted();
		return Response.json(
			{ input_tokens: value.input_tokens },
			{
				headers: {
					"content-type": "application/json",
					"cache-control": "no-store",
				},
			},
		);
	} catch (error) {
		await cleanup().catch(() => {});
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

export async function providerResponse(
	upstream: Response,
	protocol: ProviderProtocol,
	stream: boolean,
	control: {
		signal: AbortSignal;
		authorize: () => Promise<void>;
		finish?: (outcome: "completed" | "cancelled" | "failed") => Promise<void>;
		/** Must abort `signal`: cleanup assumes a parked read resumes into an abort check. */
		abort?: () => void;
		settled?: () => void;
		rewriteModel?: { from: string; to: string; unconditional?: boolean };
		structuredErrors?: boolean;
		classifyQuota?: (
			status: number,
			safeHeaders: Headers,
			body: Readonly<Record<string, unknown>>,
		) => QuotaEvidence | undefined;
		now?: () => number;
	},
): Promise<Response> {
	// Only Chat and Messages completion JSON are qualified. Responses JSON stays disabled.
	if (!stream && protocol === "responses") {
		void upstream.body?.cancel().catch(() => {});
		return fail(503, "provider_json_disabled");
	}
	const stop = () => {
		void upstream.body?.cancel().catch(() => {});
	};
	if (!upstream.ok) {
		let quota: QuotaEvidence | undefined;
		if (
			control.classifyQuota &&
			(upstream.status === 402 || upstream.status === 429)
		) {
			let body: Readonly<Record<string, unknown>> = {};
			try {
				if (upstream.body) {
					const errorReader = upstream.body.getReader();
					const errorChunks: Uint8Array[] = [];
					let errorBytes = 0;
					let errorReading: ReturnType<typeof errorReader.read> | undefined;
					let rejectInterrupted!: (error: Error) => void;
					const interrupted = new Promise<never>((_, reject) => {
						rejectInterrupted = reject;
					});
					void interrupted.catch(() => {});
					const cancel = () => {
						rejectInterrupted(
							control.signal.reason instanceof Error
								? control.signal.reason
								: new Error("aborted"),
						);
						void errorReader.cancel().catch(() => {});
					};
					control.signal.addEventListener("abort", cancel, { once: true });
					try {
						if (control.signal.aborted) cancel();
						for (;;) {
							errorReading = errorReader.read();
							const part = await Promise.race([errorReading, interrupted]);
							errorReading = undefined;
							control.signal.throwIfAborted();
							if (part.done) break;
							errorBytes += part.value.byteLength;
							if (errorBytes > 64 * 1024) break;
							errorChunks.push(part.value);
						}
						if (errorBytes <= 64 * 1024) {
							const parsed: unknown = JSON.parse(
								new TextDecoder("utf-8", { fatal: true }).decode(
									Buffer.concat(errorChunks),
								),
							);
							if (object(parsed)) body = parsed;
						}
					} finally {
						control.signal.removeEventListener("abort", cancel);
						void errorReader.cancel().catch(() => {});
						await errorReading?.catch(() => {});
						errorReader.releaseLock();
					}
				}
			} catch {
				if (control.signal.aborted) control.signal.throwIfAborted();
				body = {};
			}
			const safeHeaders = new Headers();
			upstream.headers.forEach((value, name) => {
				if (
					name === "date" ||
					name === "retry-after" ||
					name.startsWith("ratelimit-") ||
					name.startsWith("x-ratelimit-") ||
					name.startsWith("x-rate-limit-")
				)
					safeHeaders.set(name, value);
			});
			quota = control.classifyQuota(upstream.status, safeHeaders, body);
		}
		stop();
		const retry =
			upstream.headers.get("retry-after") ??
			upstream.headers.get("ratelimit-reset") ??
			"";
		const headerRetry = /^\d{1,6}$/.test(retry) ? retry : undefined;
		if (quota) {
			const now = control.now?.() ?? Date.now();
			let resetAt = quota.resetAt;
			if (resetAt === undefined && headerRetry)
				resetAt = now + Number(headerRetry) * 1000;
			if (resetAt !== undefined && resetAt > now) {
				const retryAfter = String(
					Math.max(1, Math.ceil((resetAt - now) / 1000)),
				);
				throw new ProviderRoutingError(429, "quota_exhausted", retryAfter, {
					resetAt,
					scope: quota.scope,
				});
			}
		}
		throw new ProviderRoutingError(
			upstream.status === 429 ? 429 : 502,
			"upstream_failure",
			headerRetry,
		);
	}
	const contentType = upstream.headers
		.get("content-type")
		?.split(";")[0]
		.trim()
		.toLowerCase();
	if (
		!upstream.body ||
		contentType !== (stream ? "text/event-stream" : "application/json")
	) {
		stop();
		return fail(502, "upstream_content_type");
	}
	const reader = upstream.body.getReader();
	let bytes = 0;
	let finishing: Promise<void> | undefined;
	let cleaning: Promise<void> | undefined;
	// bun-types' done-result carries `value?: undefined` while the DOM global
	// requires it, so the pending-read promise is typed from the reader itself.
	let reading: ReturnType<typeof reader.read> | undefined;
	let notified = false;
	const finish = (outcome: "completed" | "cancelled" | "failed") =>
		(finishing ??= control.finish?.(outcome) ?? Promise.resolve());
	const cleanup = () =>
		(cleaning ??= (async () => {
			// cancel closes the reader immediately, but a source's cancel hook may
			// never settle. Join pending reads before releasing the lock; bound the
			// hook's grace period and observe rejection even after that bound.
			const cancellation = reader.cancel().catch(() => {});
			await reader.closed.catch(() => {});
			await reading?.catch(() => {});
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					cancellation,
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 100);
					}),
				]);
			} finally {
				clearTimeout(timer);
				reader.releaseLock();
			}
		})());
	const notify = () => {
		if (notified) return;
		notified = true;
		control.signal.removeEventListener("abort", interrupted);
		control.settled?.();
	};
	const settle = async (completion: Promise<void>) => {
		// Observe persistence failure while bounded reader cleanup is in flight.
		void completion.catch(() => {});
		await cleanup();
		try {
			await completion;
		} finally {
			notify();
		}
	};
	const interrupted = () => {
		void settle(finish("cancelled")).catch(() => {});
	};
	control.signal.addEventListener("abort", interrupted, { once: true });
	if (control.signal.aborted) interrupted();
	async function read() {
		control.signal.throwIfAborted();
		await control.authorize();
		control.signal.throwIfAborted();
		reading = reader.read();
		const next = await reading;
		reading = undefined;
		await control.authorize();
		control.signal.throwIfAborted();
		bytes += next.value?.byteLength ?? 0;
		if (bytes > 16 * 1024 * 1024) return fail(502, "upstream_body_limit");
		return next;
	}
	const headers = {
		"content-type": stream
			? "text/event-stream; charset=utf-8"
			: "application/json",
		"cache-control": "no-store",
	};

	if (!stream) {
		try {
			const chunks: Uint8Array[] = [];
			for (;;) {
				const part = await read();
				if (part.done) break;
				chunks.push(part.value);
			}
			let value: unknown;
			try {
				value = JSON.parse(
					new TextDecoder("utf-8", { fatal: true }).decode(
						Buffer.concat(chunks),
					),
				);
			} catch {
				return fail(502, "provider_invalid_json");
			}
			if (!object(value) || "error" in value)
				return fail(
					502,
					protocol === "messages"
						? "provider_invalid_message"
						: "provider_invalid_completion",
				);
			if (
				protocol === "chat" &&
				(value.object !== "chat.completion" ||
					typeof value.id !== "string" ||
					!value.id ||
					typeof value.model !== "string" ||
					!value.model ||
					!Array.isArray(value.choices) ||
					!value.choices.length ||
					!value.choices.every(
						(choice: unknown) =>
							object(choice) &&
							Number.isSafeInteger(choice.index) &&
							Number(choice.index) >= 0 &&
							object(choice.message) &&
							choice.message.role === "assistant" &&
							typeof choice.finish_reason === "string" &&
							!!choice.finish_reason &&
							(typeof choice.message.content === "string" ||
								(choice.message.content === null &&
									Array.isArray(choice.message.tool_calls) &&
									choice.message.tool_calls.length > 0)),
					))
			) {
				return fail(502, "provider_invalid_completion");
			}
			if (
				protocol === "messages" &&
				(value.type !== "message" ||
					typeof value.id !== "string" ||
					!value.id ||
					value.role !== "assistant" ||
					!Array.isArray(value.content) ||
					!object(value.usage) ||
					!Number.isSafeInteger(value.usage.input_tokens) ||
					Number(value.usage.input_tokens) < 0 ||
					!Number.isSafeInteger(value.usage.output_tokens) ||
					Number(value.usage.output_tokens) < 0)
			) {
				return fail(502, "provider_invalid_message");
			}
			if (
				control.rewriteModel &&
				(control.rewriteModel.unconditional === true
					? typeof value.model === "string"
					: protocol === "messages")
			)
				value.model = control.rewriteModel.to;
			await cleanup();
			await finish("completed");
			await control.authorize();
			control.signal.throwIfAborted();
			return Response.json(value, { headers });
		} catch (error) {
			const completion = finish(
				control.signal.aborted ? "cancelled" : "failed",
			);
			await settle(completion);
			throw error;
		} finally {
			notify();
		}
	}

	let terminal = false;
	let rendered = "";
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const encoder = new TextEncoder();
	const parser = boundedSse(
		(event) => {
			if (event._tag !== "Event") return;
			if (terminal) return fail(502, "provider_after_terminal");
			if (event.event === "error") return fail(502, "provider_error");
			if (protocol === "chat" && event.data === "[DONE]") {
				terminal = true;
				rendered += "data: [DONE]\n\n";
				return;
			}
			let value: unknown;
			try {
				value = JSON.parse(event.data);
			} catch {
				return fail(502, "provider_invalid_json");
			}
			if (
				!object(value) ||
				"error" in value ||
				value.type === "error" ||
				["response.failed", "response.incomplete", "response.error"].includes(
					String(value.type),
				)
			)
				return fail(502, "provider_error");
			if (
				protocol !== "chat" &&
				(typeof value.type !== "string" ||
					!/^[a-z][a-z0-9_.]{0,127}$/.test(value.type) ||
					(event.event &&
						event.event !== "message" &&
						event.event !== value.type))
			)
				return fail(502, "provider_event_mismatch");
			if (control.rewriteModel) {
				const rewriteUnconditional =
					control.rewriteModel.unconditional === true;
				// Any upstream spelling (dated, proxied) is replaced, not only exact.
				if (
					typeof value.model === "string" &&
					(rewriteUnconditional || value.model === control.rewriteModel.from)
				)
					value.model = control.rewriteModel.to;
				if (
					value.type === "message_start" &&
					object(value.message) &&
					(rewriteUnconditional
						? typeof value.message.model === "string"
						: true)
				)
					value.message.model = control.rewriteModel.to;
				if (
					object(value.response) &&
					typeof value.response.model === "string" &&
					(rewriteUnconditional ||
						value.response.model === control.rewriteModel.from)
				)
					value.response.model = control.rewriteModel.to;
			}
			if (protocol === "messages" && value.type === "message_stop")
				terminal = true;
			if (protocol === "responses" && value.type === "response.completed") {
				if (!object(value.response) || value.response.status !== "completed")
					return fail(502, "provider_error");
				terminal = true;
			}
			rendered += `${protocol === "chat" ? "" : `event: ${value.type}\n`}data: ${JSON.stringify(value)}\n\n`;
		},
		() => fail(502, "provider_frame_limit"),
	);
	return new Response(
		new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					try {
						rendered = "";
						while (!rendered && !terminal) {
							const next = await read();
							if (next.done) return fail(502, "provider_incomplete");
							parser.feed(decoder.decode(next.value, { stream: true }));
						}
						control.signal.throwIfAborted();
						if (terminal) {
							await cleanup();
							await finish("completed");
						}
						await control.authorize();
						control.signal.throwIfAborted();
						if (rendered) controller.enqueue(encoder.encode(rendered));
						if (terminal) {
							controller.close();
							notify();
						}
					} catch (error) {
						rendered = "";
						// Stop I/O before waiting for durable settlement.
						const abortReason = control.signal.aborted
							? control.signal.reason
							: undefined;
						const signalFailure = structuredFailure(abortReason)
							? abortReason
							: undefined;
						const outcome = control.signal.aborted ? "cancelled" : "failed";
						const completion = finish(outcome);
						control.abort?.();
						await settle(completion).catch(() => {});
						const clientAbort =
							!signalFailure &&
							object(error) &&
							error.name === "AbortError" &&
							!structuredFailure(error);
						if (clientAbort) {
							controller.error(
								error instanceof ProviderRoutingError
									? error
									: new ProviderRoutingError(502, "provider_stream_failure"),
							);
							return;
						}
						const failure = signalFailure ?? safeStreamFailure(error);
						controller.enqueue(
							encoder.encode(
								nativeErrorFrame(
									protocol,
									failure.status,
									failure.reason,
									control.structuredErrors === true,
								),
							),
						);
						controller.close();
					}
				},
				async cancel() {
					const completion = finish("cancelled");
					control.abort?.();
					await settle(completion);
				},
			},
			{ highWaterMark: 0 },
		),
		{ headers },
	);
}
