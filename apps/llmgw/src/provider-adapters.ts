import { readFileSync } from "node:fs";
import { ORG_ID } from "../../../packages/core-auth/src/identity";
import { glmChat } from "./adapters/glm-chat";
import {
	type ProviderProtocol,
	type ProviderRoute,
	ProviderRoutingError,
} from "./provider-routing";

export type Wire = ProviderProtocol;
export type Json = Readonly<Record<string, unknown>>;
export type Ref = string;

export type HttpAuthProfile =
	| {
			readonly kind: "api-key";
			readonly header: "authorization" | "x-api-key";
			readonly scheme: "bearer" | "raw";
	  }
	| {
			readonly kind: "oauth";
			readonly header: "authorization";
			readonly scheme: "bearer";
			readonly refresh: {
				readonly origin: string;
				readonly path: string;
				readonly profile: Ref;
				readonly leadMs: number;
			};
	  };

export type AdapterTransport =
	| {
			readonly transport: "http";
			readonly origin: string;
			readonly paths: readonly string[];
			readonly fixedQuery?: string;
			readonly auth: HttpAuthProfile;
	  }
	| {
			readonly transport: "acp";
			readonly bin: Ref;
			readonly version: Ref;
			readonly agent: Ref;
	  };

type HttpTransport = Extract<AdapterTransport, { transport: "http" }>;
const asHttpTransport = (adapter: Adapter): HttpTransport => {
	const transport = adapter.transport;
	if (transport.transport !== "http")
		fail(503, "unsupported_adapter_transport");
	return transport as HttpTransport;
};

export type ConnectionBinding = {
	readonly org: string;
	readonly connection: string;
	readonly adapterId: string;
	readonly credential:
		| { readonly kind: "api-key"; readonly secretRef: Ref }
		| { readonly kind: "oauth"; readonly accountRef: Ref }
		| {
				readonly kind: "acp";
				readonly accountRef: Ref;
				readonly credentialDir: string;
		  };
};

export type Call = {
	alias: string;
	model: string;
	stream: boolean;
	body: Json;
	hints: { beta: readonly string[]; sessionKey?: string };
};
export type HttpPlan = {
	kind: "http";
	path: string;
	upstreamWire: Wire;
	upstreamStream: boolean;
	headers: Readonly<Record<string, string>>;
	body: Json;
};
export type Plan = HttpPlan | { kind: "prompt"; prompt: string };
export type Frame = { event?: string; data: Json | "[DONE]" };
export type Counts = Partial<
	Record<
		| "input"
		| "output"
		| "cacheRead"
		| "cacheWrite"
		| "cacheWrite1h"
		| "reasoning",
		number
	>
>;
export type HealthClass =
	"request" | "rejected_no_effect" | "ambiguous_transient" | "credential";
export type UsageObserver = {
	feed(piece: Json): void;
	finalize(): Counts | undefined;
};
export type Quota = {
	window?: string;
	limit?: number;
	remaining?: number;
	resetAt?: number;
	scope: "account" | "model";
};

export interface Adapter {
	readonly id: string;
	readonly transport: AdapterTransport;
	shapeRefresh?(profile: Ref): {
		headers: Readonly<Record<string, string>>;
		body: Json;
	};
	readonly wires: Partial<
		Record<
			Wire,
			{
				shapeRequest(c: Call): Plan;
				transformResponse(c: Call, body: Json): Json;
				transformStream(c: Call): (frame: Frame) => readonly Frame[];
				foldStream?(c: Call): (frames: readonly Frame[]) => Json;
			}
		>
	>;
	readonly countTokens?: {
		readonly path: string;
		readonly fixedQuery?: string;
		shapeRequest(c: Call): {
			headers: Readonly<Record<string, string>>;
			body: Json;
		};
	};
	readonly cache: {
		readonly mode: "pass" | "breakpoints" | "none";
		applyCache(p: Plan): Plan;
		estimateCache?(c: Call): Pick<Counts, "cacheRead" | "cacheWrite">;
	};
	readonly usage: {
		createUsageObserver(): UsageObserver;
		estimateUsage?(c: Call, renderedChars: number): Counts;
		readonly contextReserve: number;
	};
	readonly quota: {
		classifyQuota(
			status: number,
			safeHeaders: Headers,
			body: Json,
		): Quota | undefined;
	};
	readonly health: { classifyHealth(status: number): HealthClass };
}

export type ModelConfigRoute = {
	readonly alias: string;
	readonly connection: string;
	readonly upstreamModel: string;
	readonly wires: readonly Wire[];
	readonly contextLength?: number;
	readonly maxCompletionTokens?: number;
	readonly inputModalities?: readonly string[];
};
export type ModelConfigGroup = {
	readonly alias: string;
	readonly seats: readonly {
		connection: string;
		upstreamModel: string;
	}[];
	readonly contextCap?: number;
};
export type AdapterModelConfig = {
	readonly connections: readonly ConnectionBinding[];
	readonly routes: readonly ModelConfigRoute[];
	readonly groups: readonly ModelConfigGroup[];
};

// Static import map: adding an adapter is a reviewed code change, never runtime discovery.
const adapters = Object.freeze({
	"glm-chat": glmChat,
} as const satisfies Readonly<Record<string, Adapter>>);

const object = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v);
const identifier = (v: unknown): v is string =>
	typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._/:[\]-]{0,199}$/.test(v);
const secretRef = (v: unknown): v is string =>
	typeof v === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(v);
const configInvalid = (): never => {
	throw new Error("Invalid adapter model configuration");
};
const fail = (status: number, reason: string): never => {
	throw new ProviderRoutingError(status, reason);
};
const wires: readonly Wire[] = ["chat", "messages", "responses"];

function validateHttpAdapter(adapter: Adapter) {
	if (adapter.transport.transport !== "http") configInvalid();
	const transport = adapter.transport as HttpTransport;
	let origin: URL | undefined;
	try {
		origin = new URL(transport.origin);
	} catch {
		configInvalid();
	}
	if (
		origin?.protocol !== "https:" ||
		origin.username ||
		origin.password ||
		origin.pathname !== "/" ||
		origin.search ||
		origin.hash ||
		transport.origin !== origin.origin ||
		!Array.isArray(transport.paths) ||
		transport.paths.length !== 1 ||
		transport.paths.some(
			(path) =>
				typeof path !== "string" ||
				!/^\/[A-Za-z0-9._~/-]{1,255}$/.test(path) ||
				path.includes("?") ||
				path.includes("#"),
		) ||
		(transport.fixedQuery !== undefined &&
			(!/^\?[A-Za-z0-9._~!$&'()*+,;=/?@-]{1,255}$/.test(transport.fixedQuery) ||
				!transport.fixedQuery.startsWith("?")))
	)
		configInvalid();
	if (transport.auth.kind === "api-key") {
		if (
			!["authorization", "x-api-key"].includes(transport.auth.header) ||
			!["bearer", "raw"].includes(transport.auth.scheme) ||
			(transport.auth.header === "x-api-key" && transport.auth.scheme !== "raw")
		)
			configInvalid();
	} else if (
		transport.auth.kind !== "oauth" ||
		transport.auth.header !== "authorization" ||
		transport.auth.scheme !== "bearer"
	)
		configInvalid();
	// `transport` is read again at dispatch, so freeze what was just validated:
	// adapter code cannot widen `paths` or swap `auth` between the two.
	Object.freeze(transport.paths);
	Object.freeze(transport.auth);
	Object.freeze(transport);
}

function validateAdapter(adapter: Adapter, id: string) {
	if (
		!adapter ||
		adapter.id !== id ||
		(adapters as Readonly<Record<string, Adapter | undefined>>)[id] !== adapter
	)
		configInvalid();
	if (adapter.transport.transport === "http") validateHttpAdapter(adapter);
	else configInvalid();
	for (const wire of Object.keys(adapter.wires)) {
		if (!wires.includes(wire as Wire)) configInvalid();
		const impl = adapter.wires[wire as Wire];
		if (
			!impl ||
			typeof impl.shapeRequest !== "function" ||
			typeof impl.transformResponse !== "function" ||
			typeof impl.transformStream !== "function"
		)
			configInvalid();
	}
	if (
		!adapter.cache ||
		!["pass", "breakpoints", "none"].includes(adapter.cache.mode) ||
		typeof adapter.cache.applyCache !== "function" ||
		!adapter.usage ||
		typeof adapter.usage.createUsageObserver !== "function" ||
		!Number.isSafeInteger(adapter.usage.contextReserve) ||
		adapter.usage.contextReserve < 0 ||
		!adapter.quota ||
		typeof adapter.quota.classifyQuota !== "function" ||
		!adapter.health ||
		typeof adapter.health.classifyHealth !== "function"
	)
		configInvalid();
}

function connection(value: unknown): ConnectionBinding {
	if (
		!object(value) ||
		Object.keys(value).some(
			(key) => !["org", "connection", "adapterId", "credential"].includes(key),
		) ||
		!ORG_ID.test(String(value.org)) ||
		!/^[a-z0-9-]{1,64}$/.test(String(value.connection)) ||
		!identifier(value.adapterId) ||
		!object(value.credential)
	)
		configInvalid();
	const input = value as Record<string, unknown>;
	const adapterId = input.adapterId as string;
	const adapter = (adapters as Readonly<Record<string, Adapter | undefined>>)[
		adapterId
	];
	if (!adapter) configInvalid();
	const knownAdapter = adapter as Adapter;
	validateAdapter(knownAdapter, adapterId);
	const credential = input.credential as Record<string, unknown>;
	if (credential.kind === "api-key") {
		const transport = asHttpTransport(knownAdapter);
		if (
			Object.keys(credential).some(
				(key) => !["kind", "secretRef"].includes(key),
			) ||
			!secretRef(credential.secretRef) ||
			transport.auth.kind !== "api-key"
		)
			configInvalid();
	} else configInvalid(); // OAuth and ACP bindings are owned by later slices; fail closed.
	return value as ConnectionBinding;
}

function route(value: unknown): ModelConfigRoute {
	if (
		!object(value) ||
		Object.keys(value).some(
			(key) =>
				![
					"alias",
					"connection",
					"upstreamModel",
					"wires",
					"contextLength",
					"maxCompletionTokens",
					"inputModalities",
				].includes(key),
		) ||
		!identifier(value.alias) ||
		!/^[a-z0-9-]{1,64}$/.test(String(value.connection)) ||
		!identifier(value.upstreamModel) ||
		!Array.isArray(value.wires) ||
		value.wires.length === 0 ||
		value.wires.length > 3 ||
		new Set(value.wires).size !== value.wires.length ||
		value.wires.some((wire) => !wires.includes(wire as Wire)) ||
		(value.contextLength !== undefined &&
			(!Number.isSafeInteger(value.contextLength) ||
				Number(value.contextLength) <= 0)) ||
		(value.maxCompletionTokens !== undefined &&
			(!Number.isSafeInteger(value.maxCompletionTokens) ||
				Number(value.maxCompletionTokens) <= 0)) ||
		(value.inputModalities !== undefined &&
			(!Array.isArray(value.inputModalities) ||
				value.inputModalities.length > 8 ||
				value.inputModalities.some(
					(modality) =>
						typeof modality !== "string" ||
						!/^[a-z][a-z0-9-]{0,31}$/.test(modality),
				)))
	)
		configInvalid();
	return value as ModelConfigRoute;
}

function group(value: unknown): ModelConfigGroup {
	if (
		!object(value) ||
		Object.keys(value).some(
			(key) => !["alias", "seats", "contextCap"].includes(key),
		) ||
		!identifier(value.alias) ||
		!Array.isArray(value.seats) ||
		value.seats.length > 16 ||
		value.seats.some(
			(seat) =>
				!object(seat) ||
				Object.keys(seat).some(
					(key) => !["connection", "upstreamModel"].includes(key),
				) ||
				!/^[a-z0-9-]{1,64}$/.test(String(seat.connection)) ||
				!identifier(seat.upstreamModel),
		) ||
		(value.contextCap !== undefined &&
			(!Number.isSafeInteger(value.contextCap) ||
				Number(value.contextCap) <= 0))
	)
		configInvalid();
	return value as ModelConfigGroup;
}

export function validateAdapterModelConfig(value: unknown): AdapterModelConfig {
	if (
		!object(value) ||
		Object.keys(value).some(
			(key) => !["connections", "routes", "groups"].includes(key),
		) ||
		!Array.isArray(value.connections) ||
		value.connections.length === 0 ||
		value.connections.length > 64 ||
		!Array.isArray(value.routes) ||
		value.routes.length === 0 ||
		value.routes.length > 64 ||
		(value.groups !== undefined && !Array.isArray(value.groups))
	)
		configInvalid();
	const input = value as {
		connections: unknown[];
		routes: unknown[];
		groups?: unknown[];
	};
	const connections = Object.freeze(input.connections.map(connection));
	const routes = Object.freeze(input.routes.map(route));
	const groups = Object.freeze((input.groups ?? []).map(group));
	const connectionNames = new Set<string>();
	for (const binding of connections) {
		if (connectionNames.has(binding.connection)) configInvalid();
		connectionNames.add(binding.connection);
	}
	const aliases = new Set<string>();
	for (const item of routes) {
		const binding = connections.find(
			(candidate) => candidate.connection === item.connection,
		);
		const adapter = binding
			? (adapters as Readonly<Record<string, Adapter>>)[binding.adapterId]
			: undefined;
		if (
			!binding ||
			!adapter ||
			aliases.has(item.alias) ||
			item.wires.some((wire) => !adapter.wires[wire])
		)
			configInvalid();
		aliases.add(item.alias);
	}
	return Object.freeze({ connections, routes, groups });
}

export function loadModelConfigFile(path: string): unknown {
	if (!path || path.includes("\0") || path.length > 4096) configInvalid();
	let text: string | undefined;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		configInvalid();
	}
	if (!text || text.length > 1024 * 1024) configInvalid();
	try {
		return JSON.parse(text as string);
	} catch {
		configInvalid();
	}
}

export function adapterConnection(
	config: AdapterModelConfig,
	name: string,
): ConnectionBinding {
	const binding = config.connections.find(
		(candidate) => candidate.connection === name,
	);
	if (!binding) fail(503, "invalid_model_config");
	return binding as ConnectionBinding;
}

export function adapterById(id: string): Adapter {
	const adapter = (adapters as Readonly<Record<string, Adapter | undefined>>)[
		id
	];
	if (!adapter) fail(503, "invalid_model_config");
	return adapter as Adapter;
}

export function adapterEndpoint(adapter: Adapter): string {
	const transport = asHttpTransport(adapter);
	if (transport.paths.length !== 1) fail(503, "unsupported_adapter_transport");
	return `${transport.origin}${transport.paths[0]}${transport.fixedQuery ?? ""}`;
}

export function adapterProviderRoute(
	config: AdapterModelConfig,
	item: ModelConfigRoute,
	wire: Wire,
): ProviderRoute {
	const binding = adapterConnection(config, item.connection);
	const adapter = adapterById(binding.adapterId);
	if (
		binding.credential.kind !== "api-key" ||
		adapter.transport.transport !== "http"
	)
		fail(503, "unsupported_adapter_transport");
	return Object.freeze({
		alias: item.alias,
		provider: adapter.id,
		model: item.upstreamModel,
		protocol: wire,
		endpoint: adapterEndpoint(adapter),
		credential: (binding.credential as { secretRef: string }).secretRef,
		...(item.contextLength === undefined
			? {}
			: { contextLength: item.contextLength }),
		...(item.maxCompletionTokens === undefined
			? {}
			: { maxCompletionTokens: item.maxCompletionTokens }),
		...(item.inputModalities === undefined
			? {}
			: { inputModalities: item.inputModalities }),
	});
}

export function adapterProviderRoutes(
	config: AdapterModelConfig,
): readonly ProviderRoute[] {
	return Object.freeze(
		config.routes.flatMap((item) =>
			item.wires.map((wire) => adapterProviderRoute(config, item, wire)),
		),
	);
}

const reservedHeader = (name: string) =>
	[
		"authorization",
		"x-api-key",
		"cookie",
		"host",
		"content-length",
		"transfer-encoding",
		"connection",
	].includes(name) || name.startsWith("proxy-");

export function sanitizeAdapterHeaders(
	value: Readonly<Record<string, string>>,
): Headers {
	if (!object(value)) fail(502, "adapter_invalid_headers");
	const headers = new Headers();
	for (const [name, raw] of Object.entries(value)) {
		const lower = name.toLowerCase();
		if (
			lower !== name ||
			!/^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name) ||
			typeof raw !== "string" ||
			raw.length > 4096 ||
			/[\r\n]/.test(raw) ||
			reservedHeader(lower)
		)
			fail(502, "adapter_reserved_header");
		headers.set(name, raw);
	}
	return headers;
}

const chatTopLevelFields = new Set([
	"frequency_penalty",
	"logit_bias",
	"max_completion_tokens",
	"max_tokens",
	"messages",
	"metadata",
	"model",
	"parallel_tool_calls",
	"presence_penalty",
	"response_format",
	"seed",
	"stop",
	"stream",
	"stream_options",
	"temperature",
	"tool_choice",
	"tools",
	"top_p",
]);
const inlineImageUrl =
	/^data:image\/[A-Za-z0-9.+-]{1,64};base64,[A-Za-z0-9+/]+={0,2}$/;

function validateChatPayload(payload: Record<string, unknown>) {
	if (Object.keys(payload).some((key) => !chatTopLevelFields.has(key)))
		fail(400, "invalid_request");
	if (
		payload.tools !== undefined &&
		(!Array.isArray(payload.tools) ||
			payload.tools.some((tool) => !object(tool) || tool.type !== "function"))
	)
		fail(400, "invalid_request");
	if (!Array.isArray(payload.messages)) return;
	for (const message of payload.messages) {
		if (!object(message) || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (!object(part) || part.type !== "image_url") continue;
			const image = part.image_url;
			const url =
				typeof image === "string"
					? image
					: object(image)
						? image.url
						: undefined;
			if (typeof url !== "string" || !inlineImageUrl.test(url))
				fail(400, "invalid_request");
		}
	}
}

export function prepareAdapterRequest(
	config: AdapterModelConfig,
	path: string,
	payload: unknown,
	org: string,
) {
	const paths: Record<Wire, string> = {
		chat: "/v1/chat/completions",
		messages: "/v1/messages",
		responses: "/v1/responses",
	};
	const foundProtocol = wires.find((wire) => paths[wire] === path);
	if (!foundProtocol) fail(404, "unsupported_endpoint");
	const protocol = foundProtocol as Wire;
	if (
		!object(payload) ||
		typeof payload.model !== "string" ||
		!Array.isArray(payload.messages) ||
		(payload.stream !== undefined && typeof payload.stream !== "boolean")
	)
		fail(400, "invalid_request");
	const item = config.routes.find(
		(candidate) =>
			candidate.alias === (payload as Record<string, unknown>).model &&
			candidate.wires.includes(protocol) &&
			adapterConnection(config, candidate.connection).org === org,
	);
	if (!item) fail(404, "model_not_found");
	const selected = item as ModelConfigRoute;
	const binding = adapterConnection(config, selected.connection);
	const adapter = adapterById(binding.adapterId);
	const transport = asHttpTransport(adapter);
	const wire = adapter.wires[protocol];
	if (!wire) fail(503, "unsupported_adapter_transport");
	const input = payload as Record<string, unknown>;
	if (protocol === "chat") validateChatPayload(input);
	const call: Call = {
		alias: selected.alias,
		model: selected.upstreamModel,
		stream: input.stream === true,
		body: input,
		hints: { beta: [] },
	};
	const shaped = adapter.cache.applyCache(
		(wire as NonNullable<typeof wire>).shapeRequest(call),
	);
	if (!object(shaped) || shaped.kind !== "http")
		fail(502, "adapter_invalid_plan");
	const plan = shaped as HttpPlan;
	const planPath = plan.path;
	const planUpstreamWire = plan.upstreamWire;
	const planUpstreamStream = plan.upstreamStream;
	const planHeaders = plan.headers;
	const planBody = plan.body;
	const transportOrigin = transport.origin;
	const transportPaths = transport.paths;
	const transportFixedQuery = transport.fixedQuery;
	const transportAuth = transport.auth;
	const authKind = transportAuth.kind;
	const authHeader = transportAuth.header;
	const authScheme = transportAuth.scheme;
	if (
		planUpstreamWire !== protocol ||
		typeof planUpstreamStream !== "boolean" ||
		typeof planPath !== "string" ||
		typeof transportOrigin !== "string" ||
		!Array.isArray(transportPaths) ||
		!transportPaths.includes(planPath) ||
		(transportFixedQuery !== undefined &&
			typeof transportFixedQuery !== "string") ||
		!object(planBody)
	)
		fail(502, "adapter_invalid_plan");
	const endpoint = `${transportOrigin}${planPath}${transportFixedQuery ?? ""}`;
	let endpointOrigin: string | undefined;
	try {
		endpointOrigin = new URL(endpoint).origin;
	} catch {
		fail(502, "adapter_invalid_plan");
	}
	if (endpointOrigin !== transportOrigin) fail(502, "adapter_invalid_plan");
	return {
		endpoint,
		protocol,
		upstreamWire: planUpstreamWire,
		upstreamStream: planUpstreamStream,
		headers: planHeaders,
		body: planBody,
		auth: { kind: authKind, header: authHeader, scheme: authScheme },
		redirect: "error" as const,
		adapter,
		binding,
		route: selected,
	};
}

export function bindAdapterRequestCredentials(
	prepared: ReturnType<typeof prepareAdapterRequest>,
	credential: (secretRef: string) => string | undefined,
) {
	const auth = prepared.auth;
	if (prepared.binding.credential.kind !== "api-key" || auth.kind !== "api-key")
		fail(503, "credential_unavailable");
	const authHeader = auth.header;
	const authScheme = auth.scheme;
	if (
		(authHeader !== "authorization" && authHeader !== "x-api-key") ||
		(authScheme !== "bearer" && authScheme !== "raw")
	)
		fail(503, "credential_unavailable");
	const secret = credential(
		(prepared.binding.credential as { secretRef: string }).secretRef,
	);
	if (!secret || /[\r\n]/.test(secret)) fail(503, "credential_unavailable");
	const headers = sanitizeAdapterHeaders(prepared.headers);
	const value =
		authScheme === "bearer" ? `Bearer ${secret as string}` : (secret as string);
	headers.set(authHeader, value);
	return { ...prepared, headers };
}
