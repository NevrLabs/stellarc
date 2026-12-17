import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";

export type EffectClass =
	| "none"
	| "reversible"
	| "compensatable"
	| "irreversible";
type Parameter = { required?: boolean; maxChars: number };
export type OperationMethod =
	| "GET"
	| "HEAD"
	| "POST"
	| "PUT"
	| "PATCH"
	| "DELETE";
type OperationPlanBase = {
	revision: string;
	endpoint: string;
	fixtureLoopback?: boolean;
	credential: { handle: string; header: "authorization" | "x-api-key" };
	effectClass?: EffectClass;
	/** The operation defines an `approval` predicate, so it may need a
	 * decision even though its method/effect class alone would not. */
	mayRequireApproval?: boolean;
	/** An upstream 401 is a definite auth refusal (nothing ran): resolve a
	 * freshly refreshed credential once and send the same request once more. */
	retryOnUnauthorized?: boolean;
};
export type StaticOperationPlan = OperationPlanBase & {
	requestMode?: undefined;
	method: OperationMethod;
	pathTemplate: string;
	path?: Record<string, Parameter>;
	query?: Record<string, Parameter>;
	body?: z.ZodType;
};
export type CloudflareRequestPlan = OperationPlanBase & {
	requestMode: "cloudflare";
	basePath: string;
	methods: readonly OperationMethod[];
	accountIds: readonly string[];
};
export type OperationPlan = StaticOperationPlan | CloudflareRequestPlan;
export type OperationIdentity = Readonly<{
	operation: string;
	revision: string;
	method: OperationMethod;
	effectClass: EffectClass;
	requestDigest: string;
	binding: string;
}>;
export type OperationDecision = {
	kind: "allow" | "approved" | "deny" | "requiresApproval";
	binding: string;
};
export type OperationBounds = {
	requestBytes: number;
	responseBytes: number;
	timeoutMillis: number;
};
/** The authenticated caller a credential is resolved for (S6): read from the
 * per-invocation store, never from tool input. A delegated caller is flagged
 * so a per-user resolver can refuse it. */
export type CredentialContext = Readonly<{
	org: string;
	subject: string;
	delegated: boolean;
}>;
type Hooks = {
	/** Server authority only. Bind verified actor/org/delegation in this closure.
	 * Re-evaluate current rights AND durable approval at dispatch; never echo a
	 * caller boolean. The binding covers frozen operation/argument bytes, not
	 * actor authority. This seam does not implement queue claims or atomicity. */
	authorize: (
		identity: OperationIdentity,
		phase: "gate" | "dispatch",
		signal: AbortSignal,
	) => Promise<OperationDecision>;
	/** Private server credential lookup/refresh boundary, NOT implemented auth. */
	resolveCredential: (
		handle: string,
		signal: AbortSignal,
		ctx?: CredentialContext,
		options?: { refresh: true },
	) => Promise<string>;
	/** Host-owned wire shaping, after the credential resolves and before the
	 * size bound (S6: the gateway builds the Gmail MIME from the approved typed
	 * fields and the caller's own mailbox). The approval digest covers the typed
	 * body, never this output. */
	wireBody?: (
		operation: string,
		body: string | undefined,
		ctx?: CredentialContext,
	) => Promise<string | undefined>;
};
export type OperationErrorCode =
	| "unknown_operation"
	| "invalid_arguments"
	| "request_too_large"
	| "denied"
	| "cancelled"
	| "timeout"
	| "response_too_large"
	| "upstream_failure"
	| "invalid_response"
	| "unavailable";
type ErrorCode = OperationErrorCode;
export type OperationOutcome =
	| { kind: "completed"; status: number; data: unknown }
	| { kind: "requiresApproval"; identity: OperationIdentity }
	| { kind: "error"; code: ErrorCode; outcomeUnknown: boolean };
class OperationError extends Error {
	constructor(readonly code: ErrorCode) {
		super(code);
	}
}
function fail(code: ErrorCode): never {
	throw new OperationError(code);
}
const digest = (text: string) =>
	createHash("sha256").update(text).digest("hex");
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const plain = (v: unknown): v is Record<string, unknown> =>
	v !== null &&
	typeof v === "object" &&
	(Object.getPrototypeOf(v) === Object.prototype ||
		Object.getPrototypeOf(v) === null);
const own = (v: object, key: string) => Object.hasOwn(v, key);
const hasControls = (text: string) =>
	[...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

export function canonicalJson(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	if (plain(value))
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
			.join(",")}}`;
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value))
	) {
		const text = JSON.stringify(value);
		if (text !== undefined) return text;
	}
	throw new Error("invalid_config");
}

// Accept decoded JSON data only; bound before stringify/schema work and refuse
// getters/toJSON/cycles/prototypes. Network ingress still needs its own byte cap.
function jsonBytes(value: unknown, limit: number): string {
	let nodes = 0;
	let size = 0;
	function visit(v: unknown, depth: number): void {
		if (++nodes > 4096 || depth > 16) fail("invalid_arguments");
		if (typeof v === "string") size += bytes(v);
		else if (
			v === null ||
			typeof v === "boolean" ||
			(typeof v === "number" && Number.isFinite(v))
		)
			size += 8;
		else if (Array.isArray(v) || plain(v)) {
			const descriptors = Object.getOwnPropertyDescriptors(v);
			for (const [key, d] of Object.entries(descriptors)) {
				if (Array.isArray(v) && key === "length") continue;
				if (
					!own(d, "value") ||
					key === "__proto__" ||
					key === "constructor" ||
					key === "prototype" ||
					key === "toJSON"
				)
					fail("invalid_arguments");
				size += bytes(key);
				visit(d.value, depth + 1);
			}
		} else fail("invalid_arguments");
		if (size > limit) fail("request_too_large");
	}
	visit(value, 0);
	const text = JSON.stringify(value);
	if (bytes(text) > limit) fail("request_too_large");
	return text;
}

function parameters(input: Record<string, Parameter> | undefined) {
	const result: Record<string, Readonly<Parameter>> = Object.create(null);
	for (const [name, rule] of Object.entries(input ?? {})) {
		if (
			!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ||
			["constructor", "prototype"].includes(name) ||
			!Number.isInteger(rule.maxChars) ||
			rule.maxChars < 1 ||
			rule.maxChars > 8192
		)
			throw new Error("invalid_config");
		result[name] = Object.freeze({
			required: rule.required === true,
			maxChars: rule.maxChars,
		});
	}
	return Object.freeze(result);
}

function validateBounds(bounds: OperationBounds) {
	const limits = Object.freeze({ ...bounds });
	if (
		!Number.isInteger(limits.requestBytes) ||
		limits.requestBytes < 1 ||
		limits.requestBytes > 1048576 ||
		!Number.isInteger(limits.responseBytes) ||
		limits.responseBytes < 1 ||
		limits.responseBytes > 4194304 ||
		!Number.isInteger(limits.timeoutMillis) ||
		limits.timeoutMillis < 1 ||
		limits.timeoutMillis > 60000
	)
		throw new Error("invalid_config");
	return limits;
}

/** The read-method set every effect-class decision must agree on (PR484-R1-6:
 * one definition, three former copies). */
export const apiReadMethods = ["GET", "HEAD"];
const operationMethods = new Set([
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
]);
const readMethods = new Set(apiReadMethods);
const cloudflareId = /^[a-f0-9]{32}$/;

function compileOperation(
	id: string,
	p: OperationPlan,
	limits: Readonly<OperationBounds>,
) {
	try {
		if (
			!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(id) ||
			!/^[A-Za-z0-9_.-]{1,128}$/.test(p.revision)
		)
			throw new Error();
		const url = new URL(p.endpoint);
		if (
			url.username ||
			url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash ||
			p.endpoint !== url.origin
		)
			throw new Error();
		if (p.fixtureLoopback === true) {
			if (
				url.protocol !== "http:" ||
				!["127.0.0.1", "[::1]"].includes(url.hostname)
			)
				throw new Error();
		} else {
			// Production registry pins public DNS names, not arbitrary IPs. DNS
			// rebinding/private resolution needs deployment egress enforcement.
			if (
				url.protocol !== "https:" ||
				isIP(url.hostname) ||
				url.hostname.includes(":") ||
				!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(
					url.hostname,
				) ||
				/(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(url.hostname)
			)
				throw new Error();
		}
		if (
			!p.credential ||
			!["authorization", "x-api-key"].includes(p.credential.header) ||
			!/^[A-Za-z0-9_.:-]{1,256}$/.test(p.credential.handle)
		)
			throw new Error();
		const effectClass: EffectClass = [
			"none",
			"reversible",
			"compensatable",
			"irreversible",
		].includes(p.effectClass ?? "")
			? (p.effectClass as EffectClass)
			: "irreversible";
		const common = {
			operation: id,
			revision: p.revision,
			endpoint: url.origin,
			credential: Object.freeze({ ...p.credential }),
			effectClass,
			fixtureLoopback: p.fixtureLoopback === true,
			limits,
			// Only present when set, so existing plans keep their config digest.
			...(p.retryOnUnauthorized === true
				? { retryOnUnauthorized: true as const }
				: {}),
		};
		if (p.requestMode === "cloudflare") {
			if (
				!Array.isArray(p.methods) ||
				p.methods.length === 0 ||
				p.methods.length > operationMethods.size ||
				new Set(p.methods).size !== p.methods.length ||
				p.methods.some((method) => !operationMethods.has(method)) ||
				typeof p.basePath !== "string" ||
				p.basePath.length > 256 ||
				!/^\/(?:[A-Za-z0-9_.~!$&'()+,;=@-]+\/)*[A-Za-z0-9_.~!$&'()+,;=@-]+$/.test(
					p.basePath,
				) ||
				p.basePath.split("/").some((part) => part === "." || part === "..") ||
				!Array.isArray(p.accountIds) ||
				p.accountIds.length < 1 ||
				p.accountIds.length > 16 ||
				new Set(p.accountIds).size !== p.accountIds.length ||
				p.accountIds.some((account) => !cloudflareId.test(account))
			)
				throw new Error();
			const config = Object.freeze({
				...common,
				requestMode: "cloudflare" as const,
				basePath: p.basePath,
				methods: Object.freeze([...p.methods]),
				accountIds: Object.freeze([...p.accountIds]),
			});
			return Object.freeze({
				...config,
				body: undefined,
				configDigest: digest(JSON.stringify(config)),
				requiresApproval: false,
				mayRequireApproval: p.mayRequireApproval === true,
			});
		}
		if (
			!operationMethods.has(p.method) ||
			(readMethods.has(p.method) && p.body)
		)
			throw new Error();
		if (
			!/^\/(?:[A-Za-z0-9_.~!$&'()+,;=:@/-]|\{[A-Za-z][A-Za-z0-9_]*\})*$/.test(
				p.pathTemplate,
			) ||
			p.pathTemplate.includes("//") ||
			p.pathTemplate.split("/").some((s) => s === "." || s === "..")
		)
			throw new Error();
		const path = parameters(p.path);
		const query = parameters(p.query);
		const names = [...p.pathTemplate.matchAll(/\{([^{}]+)\}/g)].map(
			(m) => m[1],
		);
		if (
			names.some((n) => !own(path, n)) ||
			Object.keys(path).some((n) => !names.includes(n))
		)
			throw new Error();
		const bodySchema = p.body ? canonicalJson(z.toJSONSchema(p.body)) : null;
		const config = Object.freeze({
			...common,
			requestMode: null,
			method: p.method,
			pathTemplate: p.pathTemplate,
			path,
			query,
			bodySchema,
		});
		return Object.freeze({
			...config,
			body: p.body,
			configDigest: digest(JSON.stringify(config)),
			requiresApproval: !readMethods.has(p.method) || effectClass !== "none",
			mayRequireApproval: p.mayRequireApproval === true,
		});
	} catch {
		throw new Error("invalid_config");
	}
}

type CompiledOperation = ReturnType<typeof compileOperation>;

function compileRegistry(
	registry: Record<string, OperationPlan>,
	limits: Readonly<OperationBounds>,
) {
	const plans = new Map<string, CompiledOperation>();
	for (const [id, plan] of Object.entries(registry))
		plans.set(id, compileOperation(id, plan, limits));
	return plans;
}

function deepFreeze(value: unknown): unknown {
	if (Array.isArray(value)) {
		for (const item of value) deepFreeze(item);
		Object.freeze(value);
	} else if (plain(value)) {
		for (const item of Object.values(value)) deepFreeze(item);
		Object.freeze(value);
	}
	return value;
}

export type OperationPreparation =
	| {
			kind: "prepared";
			args: unknown;
			url: URL;
			body: string | undefined;
			identity: OperationIdentity;
	  }
	| { kind: "error"; code: OperationErrorCode };

type PreparedOperation = Extract<OperationPreparation, { kind: "prepared" }>;

function prepareStaticCompiled(
	p: Extract<CompiledOperation, { requestMode: null }>,
	input: unknown,
): OperationPreparation {
	try {
		const decoded: unknown = JSON.parse(
			jsonBytes(input, p.limits.requestBytes),
		);
		if (
			!plain(decoded) ||
			Object.keys(decoded).some((k) => !["path", "query", "body"].includes(k))
		)
			fail("invalid_arguments");
		const args = decoded;
		function values(key: "path" | "query", rules: typeof p.path) {
			const v = own(args, key) ? args[key] : {};
			if (!plain(v) || Object.keys(v).some((k) => !own(rules, k)))
				fail("invalid_arguments");
			const entries: [string, string][] = [];
			const normalized: Record<string, string> = {};
			for (const [name, rule] of Object.entries(rules)) {
				if (!own(v, name)) {
					if (key === "path" || rule.required) fail("invalid_arguments");
					continue;
				}
				const value = v[name];
				if (!["string", "number", "boolean"].includes(typeof value))
					fail("invalid_arguments");
				const text = String(value);
				if (text.length > rule.maxChars || hasControls(text))
					fail("invalid_arguments");
				if (
					key === "path" &&
					(!text || text === "." || text === ".." || /[%/\\?#:]/.test(text))
				)
					fail("invalid_arguments");
				entries.push([name, text]);
				normalized[name] = text;
			}
			return { entries, normalized };
		}
		const pathValues = values("path", p.path);
		let path = p.pathTemplate;
		for (const [name, value] of pathValues.entries)
			path = path.replaceAll(
				`{${name}}`,
				encodeURIComponent(value).replace(
					/[!'()*]/g,
					(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
				),
			);
		const url = new URL(p.endpoint + path);
		if (url.origin !== p.endpoint || url.pathname !== path)
			fail("invalid_arguments");
		const queryValues = values("query", p.query);
		for (const [name, value] of queryValues.entries)
			url.searchParams.set(name, value);
		const normalizedArgs: Record<string, unknown> = {};
		if (Object.keys(p.path).length) normalizedArgs.path = pathValues.normalized;
		if (Object.keys(p.query).length)
			normalizedArgs.query = queryValues.normalized;
		let body: string | undefined;
		if (p.body) {
			const parsed = p.body.safeParse(args.body);
			if (!parsed.success) fail("invalid_arguments");
			normalizedArgs.body = parsed.data;
			body = jsonBytes(parsed.data, p.limits.requestBytes);
		} else if (own(args, "body")) fail("invalid_arguments");
		if (bytes(url.href) + bytes(body ?? "") > p.limits.requestBytes)
			fail("request_too_large");
		// Canonical, so key and query order never change what was approved.
		const sortedQuery = [...url.searchParams.entries()].sort(
			([an, av], [bn, bv]) =>
				an < bn ? -1 : an > bn ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
		);
		const requestDigest = digest(
			canonicalJson([
				p.method,
				url.origin,
				url.pathname,
				sortedQuery,
				body === undefined ? null : JSON.parse(body),
			]),
		);
		const identity: OperationIdentity = Object.freeze({
			operation: p.operation,
			revision: p.revision,
			method: p.method,
			effectClass: p.effectClass,
			requestDigest,
			binding: digest(JSON.stringify([p.configDigest, requestDigest])),
		});
		return {
			kind: "prepared",
			args: deepFreeze(normalizedArgs),
			url,
			body,
			identity,
		};
	} catch (error) {
		return {
			kind: "error",
			code: error instanceof OperationError ? error.code : "unavailable",
		};
	}
}

function cloudflarePathAllowed(path: string, accountIds: readonly string[]) {
	if (
		path.length < 2 ||
		path.length > 2048 ||
		!path.startsWith("/") ||
		path.startsWith("//") ||
		/[%?#\\: ]/.test(path) ||
		hasControls(path)
	)
		return false;
	const segments = path.slice(1).split("/");
	if (
		segments.some(
			(segment) =>
				segment.length === 0 ||
				segment === "." ||
				segment === ".." ||
				!/^[A-Za-z0-9_.~!$'()+,;=@-]+$/.test(segment),
		)
	)
		return false;
	if (path === "/user/tokens/verify") return true;
	if (
		segments.length >= 3 &&
		segments[0] === "accounts" &&
		accountIds.includes(segments[1] as string)
	)
		return true;
	return (
		segments.length >= 3 &&
		segments[0] === "zones" &&
		cloudflareId.test(segments[1] as string)
	);
}

function prepareCloudflareCompiled(
	p: Extract<CompiledOperation, { requestMode: "cloudflare" }>,
	input: unknown,
): OperationPreparation {
	try {
		const decoded: unknown = JSON.parse(
			jsonBytes(input, p.limits.requestBytes),
		);
		if (
			!plain(decoded) ||
			Object.keys(decoded).some(
				(key) => !["method", "path", "query", "body"].includes(key),
			) ||
			!own(decoded, "method") ||
			!own(decoded, "path")
		)
			fail("invalid_arguments");
		// Path validation is deliberately first: method decides the effect
		// class only after the destination path has been admitted, and the
		// body is never consulted for either decision.
		const path = decoded.path;
		if (typeof path !== "string" || !cloudflarePathAllowed(path, p.accountIds))
			fail("invalid_arguments");
		const methodText = decoded.method;
		if (
			typeof methodText !== "string" ||
			!(p.methods as readonly string[]).includes(methodText)
		)
			fail("invalid_arguments");
		const method = methodText as OperationMethod;
		const args = decoded;
		const normalizedArgs: Record<string, unknown> = { method, path };
		const fullPath = `${p.basePath}${path}`;
		const url = new URL(p.endpoint + fullPath);
		if (url.origin !== p.endpoint || url.pathname !== fullPath)
			fail("invalid_arguments");
		const query = own(args, "query") ? args.query : {};
		if (!plain(query) || Object.keys(query).length > 64)
			fail("invalid_arguments");
		const normalizedQuery: Record<string, string | string[]> = {};
		const queryEntries: [string, string][] = [];
		const scalar = (value: unknown): string => {
			if (
				!["string", "number", "boolean"].includes(typeof value) ||
				(typeof value === "number" && !Number.isFinite(value))
			)
				fail("invalid_arguments");
			const text = String(value);
			if (text.length > 2048 || hasControls(text)) fail("invalid_arguments");
			return text;
		};
		for (const [name, value] of Object.entries(query)) {
			if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(name))
				fail("invalid_arguments");
			if (Array.isArray(value)) {
				if (value.length > 32) fail("invalid_arguments");
				const values = value.map((item) => scalar(item));
				normalizedQuery[name] = values;
				for (const text of values) queryEntries.push([name, text]);
			} else {
				const text = scalar(value);
				normalizedQuery[name] = text;
				queryEntries.push([name, text]);
			}
		}
		if (Object.keys(normalizedQuery).length)
			normalizedArgs.query = normalizedQuery;
		for (const [name, value] of queryEntries)
			url.searchParams.append(name, value);
		let body: string | undefined;
		if (own(args, "body")) {
			if (readMethods.has(method)) fail("invalid_arguments");
			normalizedArgs.body = args.body;
			body = jsonBytes(args.body, p.limits.requestBytes);
		}
		if (bytes(url.href) + bytes(body ?? "") > p.limits.requestBytes)
			fail("request_too_large");
		// Canonical, so key and query order never change what was approved.
		const sortedQuery = [...url.searchParams.entries()].sort(
			([an, av], [bn, bv]) =>
				an < bn ? -1 : an > bn ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
		);
		const effectClass: EffectClass = readMethods.has(method)
			? "none"
			: p.effectClass;
		const requestDigest = digest(
			// PR484-R1-2: method and pathname MUST stay in the tuple — the
			// cloudflare-request check proves coverage with notEqual digests.
			canonicalJson([
				method,
				url.origin,
				url.pathname,
				sortedQuery,
				body === undefined ? null : JSON.parse(body),
			]),
		);
		const identity: OperationIdentity = Object.freeze({
			operation: p.operation,
			revision: p.revision,
			method,
			effectClass,
			requestDigest,
			binding: digest(JSON.stringify([p.configDigest, requestDigest])),
		});
		return {
			kind: "prepared",
			args: deepFreeze(normalizedArgs),
			url,
			body,
			identity,
		};
	} catch (error) {
		return {
			kind: "error",
			code: error instanceof OperationError ? error.code : "unavailable",
		};
	}
}

function prepareCompiled(
	p: CompiledOperation,
	input: unknown,
): OperationPreparation {
	return p.requestMode === "cloudflare"
		? prepareCloudflareCompiled(p, input)
		: prepareStaticCompiled(p, input);
}

// Compile once: callers prepare inside the approval claim's global lock.
export function operationPreparer(
	registry: Record<string, OperationPlan>,
	bounds: OperationBounds,
) {
	const plans = compileRegistry(registry, validateBounds(bounds));
	return (operation: string, input: unknown): OperationPreparation => {
		const found = plans.get(operation);
		if (!found) return { kind: "error", code: "unknown_operation" };
		return prepareCompiled(found, input);
	};
}

export function createOperationExecutor(
	registry: Record<string, OperationPlan>,
	bounds: OperationBounds,
	hooks: Hooks,
) {
	const limits = validateBounds(bounds);
	// Capture server callbacks too: later mutation of the supplied object cannot
	// substitute caller authority or credential providers during an await.
	const { authorize, resolveCredential, wireBody } = hooks;
	const plans = compileRegistry(registry, limits);

	type InputSource =
		| { kind: "fixed"; input: unknown }
		| {
				kind: "deferred";
				input: (signal: AbortSignal) => Promise<unknown>;
		  };

	async function run(
		operation: string,
		source: InputSource,
		callerSignal?: AbortSignal,
		ctx?: CredentialContext,
	): Promise<OperationOutcome> {
		const controller = new AbortController();
		let timedOut = false;
		let dispatchedMutation = false;
		const cancel = () => controller.abort();
		callerSignal?.addEventListener("abort", cancel, { once: true });
		if (callerSignal?.aborted) cancel();
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, limits.timeoutMillis);
		const signal = controller.signal;
		const checkAbort = () => {
			if (signal.aborted) fail(timedOut ? "timeout" : "cancelled");
		};
		// Callbacks must cooperate with signal for their own resource cleanup.
		// A losing callback can settle later, but cannot reach this dispatch path.
		async function bounded<T>(work: () => Promise<T>): Promise<T> {
			checkAbort();
			let listener = () => {};
			try {
				return await Promise.race([
					work(),
					new Promise<never>((_, reject) => {
						listener = () =>
							reject(new OperationError(timedOut ? "timeout" : "cancelled"));
						signal.addEventListener("abort", listener, { once: true });
						if (signal.aborted) listener();
					}),
				]);
			} finally {
				signal.removeEventListener("abort", listener);
			}
		}
		try {
			checkAbort();
			const found = plans.get(operation);
			if (!found) fail("unknown_operation");
			const p = found;
			const requiresDecision = (identity: OperationIdentity) =>
				p.requestMode === "cloudflare"
					? !readMethods.has(identity.method) || identity.effectClass !== "none"
					: p.requiresApproval;
			const prepare = (input: unknown): PreparedOperation => {
				const prepared = prepareCompiled(p, input);
				if (prepared.kind === "error") fail(prepared.code);
				return prepared;
			};
			async function gate(
				phase: "gate" | "dispatch",
				identity: OperationIdentity,
			): Promise<OperationOutcome | undefined> {
				const d = await bounded(() => authorize(identity, phase, signal));
				checkAbort();
				if (
					!d ||
					d.binding !== identity.binding ||
					!["allow", "approved", "deny", "requiresApproval"].includes(d.kind) ||
					d.kind === "deny"
				)
					fail("denied");
				if (
					d.kind === "requiresApproval" ||
					(requiresDecision(identity) && d.kind !== "approved")
				)
					return { kind: "requiresApproval", identity };
			}
			let preparation: PreparedOperation | undefined;
			if (source.kind === "fixed") {
				preparation = prepare(source.input);
				const stopped = await gate("gate", preparation.identity);
				if (stopped) return stopped;
			} else {
				if (!p.requiresApproval && !p.mayRequireApproval) fail("denied");
				preparation = prepare(await bounded(() => source.input(signal)));
			}
			const resolveBearer = async (refresh: boolean) => {
				const value = await bounded(() =>
					resolveCredential(
						p.credential.handle,
						signal,
						ctx,
						refresh ? { refresh: true } : undefined,
					),
				);
				checkAbort();
				if (
					typeof value !== "string" ||
					!value.trim() ||
					bytes(value) > 8192 ||
					/[^\x20-\x7e]/.test(value)
				)
					fail("unavailable");
				return value;
			};
			let credential = await resolveBearer(false);
			if (!preparation) fail("unavailable");
			const { url, identity } = preparation;
			const preparedBody = preparation.body;
			const body = wireBody
				? await bounded(() => wireBody(operation, preparedBody, ctx))
				: preparedBody;
			checkAbort();
			const requestHeaders = (bearer: string) => {
				const built = new Headers({
					accept: "application/json",
					[p.credential.header]: bearer,
				});
				if (body !== undefined) built.set("content-type", "application/json");
				if (
					bytes(url.href) +
						bytes(body ?? "") +
						[...built].reduce((n, [k, v]) => n + bytes(k) + bytes(v) + 4, 0) >
					limits.requestBytes
				)
					fail("request_too_large");
				return built;
			};
			const firstHeaders = requestHeaders(credential);
			const denied = await gate("dispatch", identity);
			if (denied) return denied;
			checkAbort();
			dispatchedMutation = requiresDecision(identity);
			const send = (sent: Headers) =>
				fetch(url, {
					method: identity.method,
					headers: sent,
					body,
					signal,
					redirect: "error",
					credentials: "omit",
					referrerPolicy: "no-referrer",
				});
			let response = await send(firstHeaders);
			// A 401 is the upstream's definite "not authenticated": nothing ran,
			// so one refreshed retry cannot duplicate an effect. Any other
			// status, a timeout or a transport error is never retried.
			if (response.status === 401 && p.retryOnUnauthorized === true) {
				await response.body?.cancel().catch(() => {});
				// The 401 is a definite refusal: nothing ran, so the window until
				// the retry fetch leaves no effect unknown even if the refreshed
				// credential cannot be resolved.
				dispatchedMutation = false;
				credential = await resolveBearer(true);
				dispatchedMutation = requiresDecision(identity);
				response = await send(requestHeaders(credential));
			}
			try {
				const readJson = async () => {
					const declared = response.headers.get("content-length");
					if (
						declared !== null &&
						(!/^\d+$/.test(declared) || Number(declared) > limits.responseBytes)
					)
						fail("response_too_large");
					const reader = response.body?.getReader();
					const chunks: Uint8Array[] = [];
					let total = 0;
					if (reader) {
						try {
							while (true) {
								const part = await bounded(() => reader.read());
								checkAbort();
								if (part.done) break;
								total += part.value.byteLength;
								if (total > limits.responseBytes) fail("response_too_large");
								chunks.push(part.value);
							}
						} finally {
							await reader.cancel().catch(() => {});
							reader.releaseLock();
						}
					}
					const text = new TextDecoder("utf-8", { fatal: true }).decode(
						Buffer.concat(chunks),
					);
					try {
						return text ? JSON.parse(text) : null;
					} catch {
						fail("invalid_response");
					}
				};
				// Refuse reflected custody secrets, including JSON-escaped echoes.
				const refuseReflectedCredential = (data: unknown) => {
					const rendered = JSON.stringify(data);
					const token = credential.replace(/^Bearer\s+/i, "");
					if (
						[credential, token].some(
							(s) =>
								rendered.includes(s) ||
								rendered.includes(JSON.stringify(s).slice(1, -1)),
						)
					)
						fail("invalid_response");
				};
				if (!response.ok) {
					// Cloudflare error bodies can reflect submitted values back to the
					// caller. They are read under the same byte bound and scanned before
					// the failure is classified; the body itself is never returned.
					if (p.requestMode === "cloudflare") {
						const errorData = await readJson();
						refuseReflectedCredential(errorData);
					}
					fail("upstream_failure");
				}
				const received = await readJson();
				refuseReflectedCredential(received);
				// HEAD has no response body by HTTP semantics. Supply the empty
				// Cloudflare envelope only for that method; an empty or JSON-null
				// body on any other method still fails public output validation.
				const data =
					p.requestMode === "cloudflare" &&
					identity.method === "HEAD" &&
					received === null
						? { success: true, result: null, errors: [], messages: [] }
						: received;
				checkAbort();
				return { kind: "completed", status: response.status, data };
			} finally {
				await response.body?.cancel().catch(() => {});
			}
		} catch (error) {
			// Never surface causes, URLs, upstream bodies/headers, schema errors,
			// callback errors or request data. No automatic retry after dispatch.
			return {
				kind: "error",
				code: signal.aborted
					? timedOut
						? "timeout"
						: "cancelled"
					: error instanceof OperationError
						? error.code
						: "unavailable",
				outcomeUnknown: dispatchedMutation,
			};
		} finally {
			clearTimeout(timer);
			callerSignal?.removeEventListener("abort", cancel);
		}
	}

	async function execute(
		operation: string,
		input: unknown,
		callerSignal?: AbortSignal,
		ctx?: CredentialContext,
	): Promise<OperationOutcome> {
		return run(operation, { kind: "fixed", input }, callerSignal, ctx);
	}

	async function executeWithDeferredArgs(
		operation: string,
		input: (signal: AbortSignal) => Promise<unknown>,
		callerSignal?: AbortSignal,
		ctx?: CredentialContext,
	): Promise<OperationOutcome> {
		return run(operation, { kind: "deferred", input }, callerSignal, ctx);
	}
	return Object.freeze({ execute, executeWithDeferredArgs });
}
