import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { integrationDigests } from "./integration-digests.gen";
import type {
	ApiOperation,
	ApiRequestOperation,
	Integration,
	IntegrationOperation,
	MirroredMcpOperation,
	ParameterRule,
} from "./integration-types";
import { cloudflare } from "./integrations/cloudflare";
import { gmail } from "./integrations/gmail";
import { resend } from "./integrations/resend";
import { vantage } from "./integrations/vantage";
import { writeFixture } from "./integrations/write-fixture";
import { canonicalJson } from "./openapi-operation";

export type RegistrySource = {
	readonly modulePath: string;
	readonly definition: Integration;
};

export type RegisteredIntegration = Readonly<{
	modulePath: string;
	definition: Integration;
	definitionRevision: string;
	codeDigest: string;
}>;

const effectClasses = new Set([
	"none",
	"reversible",
	"compensatable",
	"irreversible",
]);
const methods = new Set(["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"]);
const sha256Hex = /^[0-9a-f]{64}$/;

function invalid(reason: string): never {
	throw new Error(`invalid_config:${reason}`);
}

function plain(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		(Object.getPrototypeOf(value) === Object.prototype ||
			Object.getPrototypeOf(value) === null)
	);
}

function onlyKeys(
	value: Record<string, unknown>,
	keys: readonly string[],
): boolean {
	return Object.keys(value).every((key) => keys.includes(key));
}

function boundedText(value: unknown, maxChars: number): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= maxChars
	);
}

function parameterRules(
	value: unknown,
	key: string,
): Readonly<Record<string, ParameterRule>> | undefined {
	if (value === undefined) return undefined;
	if (!plain(value)) invalid(key);
	for (const [name, rule] of Object.entries(value)) {
		if (
			!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ||
			["constructor", "prototype", "__proto__"].includes(name) ||
			!plain(rule) ||
			!onlyKeys(rule, ["required", "maxChars"]) ||
			(Object.hasOwn(rule, "required") && typeof rule.required !== "boolean") ||
			typeof rule.maxChars !== "number" ||
			!Number.isInteger(rule.maxChars) ||
			rule.maxChars < 1 ||
			rule.maxChars > 8192
		)
			invalid(`${key}:${name}`);
	}
	return value as Readonly<Record<string, ParameterRule>>;
}

function validateEndpoint(origin: string) {
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		invalid("endpoint");
	}
	if (
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash ||
		origin !== url.origin
	)
		invalid("endpoint");
	if (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))
		return;
	if (
		url.protocol !== "https:" ||
		isIP(url.hostname) ||
		url.hostname.includes(":") ||
		!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) ||
		/(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(url.hostname)
	)
		invalid("endpoint");
}

function validateApiOperation(operation: ApiOperation) {
	if (
		!methods.has(operation.method) ||
		(["GET", "HEAD"].includes(operation.method) && operation.body !== undefined)
	)
		invalid("method");
	if (
		typeof operation.pathTemplate !== "string" ||
		!/^\/(?:[A-Za-z0-9_.~!$&'()+,;=:@/-]|\{[A-Za-z][A-Za-z0-9_]*\})*$/.test(
			operation.pathTemplate,
		) ||
		operation.pathTemplate.includes("//") ||
		operation.pathTemplate
			.split("/")
			.some((part) => part === "." || part === "..")
	)
		invalid("pathTemplate");
	const path = parameterRules(operation.path, "path");
	parameterRules(operation.query, "query");
	const names = [...operation.pathTemplate.matchAll(/\{([^{}]+)\}/g)].map(
		(match) => match[1],
	);
	// M5: own-property check so `{toString}` cannot bind to an inherited name.
	if (
		names.some((name) => !path || !Object.hasOwn(path, name)) ||
		Object.keys(path ?? {}).some((name) => !names.includes(name))
	)
		invalid("pathTemplate:parameters");
	if (operation.body !== undefined) normalizeSchema(operation.body, "body");
}

function validateApiRequestOperation(operation: ApiRequestOperation) {
	if (
		typeof operation.basePath !== "string" ||
		operation.basePath.length > 256 ||
		!/^\/(?:[A-Za-z0-9_.~!$&'()+,;=@-]+\/)*[A-Za-z0-9_.~!$&'()+,;=@-]+$/.test(
			operation.basePath,
		) ||
		operation.basePath.split("/").some((part) => part === "." || part === "..")
	)
		invalid("apiRequest:basePath");
	if (
		!Array.isArray(operation.methods) ||
		operation.methods.length === 0 ||
		operation.methods.length > methods.size ||
		new Set(operation.methods).size !== operation.methods.length ||
		operation.methods.some((method) => !methods.has(method))
	)
		invalid("apiRequest:methods");
	if (
		!Array.isArray(operation.accountIds) ||
		operation.accountIds.length < 1 ||
		operation.accountIds.length > 16 ||
		new Set(operation.accountIds).size !== operation.accountIds.length ||
		operation.accountIds.some((account) => !/^[a-f0-9]{32}$/.test(account))
	)
		invalid("apiRequest:accountIds");
}

function validateMcpOperation(operation: MirroredMcpOperation) {
	if (
		!boundedText(operation.upstreamTool, 256) ||
		typeof operation.upstreamToolDigest !== "string" ||
		!sha256Hex.test(operation.upstreamToolDigest)
	)
		invalid("mcpTransport");
}

function normalizeSchema(schema: z.ZodType, key: string): unknown {
	try {
		const normalized = z.toJSONSchema(schema);
		canonicalJson(normalized);
		return normalized;
	} catch {
		invalid(key);
	}
}

function validateOperation(operation: IntegrationOperation) {
	if (!plain(operation)) invalid("operation");
	const baseKeys = [
		"kind",
		"name",
		"title",
		"description",
		"effectClass",
		"inputSchema",
		"outputSchema",
		"transformInput",
		"transformResponse",
		"approval",
	];
	const keys = [
		...baseKeys,
		...(operation.kind === "api"
			? ["method", "pathTemplate", "path", "query", "body"]
			: operation.kind === "api-request"
				? ["basePath", "methods", "accountIds"]
				: ["upstreamTool", "upstreamToolDigest"]),
	];
	if (!onlyKeys(operation, keys)) invalid("operation:keys");
	if (
		typeof operation.name !== "string" ||
		!/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(operation.name) ||
		!boundedText(operation.title, 256) ||
		!boundedText(operation.description, 4096) ||
		typeof operation.effectClass !== "string" ||
		!effectClasses.has(operation.effectClass)
	)
		invalid("operation:fields");
	if (
		(operation.transformInput !== undefined &&
			typeof operation.transformInput !== "function") ||
		(operation.transformResponse !== undefined &&
			typeof operation.transformResponse !== "function") ||
		(operation.approval !== undefined &&
			typeof operation.approval !== "function")
	)
		invalid("operation:functions");
	normalizeSchema(operation.inputSchema, "inputSchema");
	normalizeSchema(operation.outputSchema, "outputSchema");
	if (operation.kind === "api") validateApiOperation(operation);
	else if (operation.kind === "api-request")
		validateApiRequestOperation(operation);
	else if (operation.kind === "mcp") validateMcpOperation(operation);
	else invalid("operation:kind");
}

function validateIntegration(definition: Integration) {
	if (
		!plain(definition) ||
		!onlyKeys(definition, ["id", "revision", "transport", "operations"])
	)
		invalid("integration:keys");
	if (
		typeof definition.id !== "string" ||
		!/^[a-z][a-z0-9_-]{0,63}$/.test(definition.id) ||
		typeof definition.revision !== "string" ||
		!/^[A-Za-z0-9_.-]{1,128}$/.test(definition.revision) ||
		!Array.isArray(definition.operations) ||
		definition.operations.length === 0
	)
		invalid("integration:fields");
	const { transport } = definition;
	if (!plain(transport)) invalid("transport");
	if (transport.kind === "api") {
		const endpoint = transport.endpoint as unknown;
		if (!onlyKeys(transport, ["kind", "endpoint"])) invalid("transport:keys");
		if (!plain(endpoint)) invalid("endpoint");
		if (endpoint.mode === "fixed") {
			if (!onlyKeys(endpoint, ["mode", "origin"])) invalid("endpoint:keys");
			if (typeof endpoint.origin !== "string") invalid("endpoint");
			validateEndpoint(endpoint.origin);
		} else if (endpoint.mode === "nonproduction-fixture") {
			if (!onlyKeys(endpoint, ["mode"])) invalid("endpoint:keys");
		} else invalid("endpoint:mode");
	} else if (transport.kind === "mcp") {
		if (
			!onlyKeys(transport, ["kind", "transport"]) ||
			transport.transport !== "streamable-http"
		)
			invalid("transport");
	} else invalid("transport:kind");
	const names = new Set<string>();
	for (const operation of definition.operations) {
		validateOperation(operation);
		// M5: an operation must belong to its integration's transport family.
		const apiTransportOperation =
			transport.kind === "api" &&
			(operation.kind === "api" || operation.kind === "api-request");
		if (operation.kind !== transport.kind && !apiTransportOperation)
			invalid("operation:kind");
		if (names.has(operation.name)) invalid("operation:duplicate");
		names.add(operation.name);
	}
}

function initializeLazyAccessors(value: object) {
	for (
		let prototype = Object.getPrototypeOf(value);
		prototype !== null && prototype !== Object.prototype;
		prototype = Object.getPrototypeOf(prototype)
	) {
		for (const key of Object.getOwnPropertyNames(prototype)) {
			const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
			if (descriptor?.get !== undefined)
				void (value as unknown as Record<string, unknown>)[key];
		}
	}
}

function deepFreezeDefinition<T>(value: T, seen = new WeakSet<object>()): T {
	if (
		(typeof value !== "object" && typeof value !== "function") ||
		value === null ||
		seen.has(value)
	)
		return value;
	seen.add(value);
	if (typeof value === "function") {
		Object.freeze(value);
		return value;
	}
	// M6: freeze the ZodType instance shell only, after its prototype accessors
	// have installed the instance's own bound methods (zod 4.6.7 installs
	// `parse`/`safeParse`/`toJSONSchema`/… as prototype getters that define an
	// own property on first read, so a cold frozen shell throws "Cannot define
	// property safeParse, object is not extensible"). The private `_zod`/`def`
	// graph is deliberately left unfrozen, and that is load-bearing: zod 4.6.7
	// writes lazy caches into it on first read (`defineLazyInternal` memoizes
	// `values`, `pattern`, `optin`, `optout` and `propValues` on the instance's
	// `_zod`, and an object's `_zod.def.shape` is a getter that defines a
	// frozen value on first read), so freezing it would break the first parse.
	// The harness in integration-registry-check.ts proves the frozen schemas
	// still parse and serialize.
	if (value instanceof z.ZodType) {
		initializeLazyAccessors(value);
		Object.freeze(value);
		return value;
	}
	for (const item of Object.values(value)) deepFreezeDefinition(item, seen);
	Object.freeze(value);
	return value;
}

function operationDescriptor(operation: IntegrationOperation) {
	const base = {
		kind: operation.kind,
		name: operation.name,
		title: operation.title,
		description: operation.description,
		effectClass: operation.effectClass,
	};
	if (operation.kind === "api")
		return {
			...base,
			method: operation.method,
			pathTemplate: operation.pathTemplate,
			path: operation.path ?? null,
			query: operation.query ?? null,
			bodySchema: operation.body
				? normalizeSchema(operation.body, "body")
				: null,
		};
	if (operation.kind === "api-request")
		return {
			...base,
			basePath: operation.basePath,
			methods: [...operation.methods],
			accountIds: [...operation.accountIds],
		};
	return {
		...base,
		upstreamTool: operation.upstreamTool,
		upstreamToolDigest: operation.upstreamToolDigest,
	};
}

function definitionDescriptor(definition: Integration) {
	return {
		id: definition.id,
		revision: definition.revision,
		transport: definition.transport,
		operations: definition.operations.map(operationDescriptor),
	};
}

function definitionSchemas(definition: Integration) {
	return definition.operations.map((operation) => ({
		name: operation.name,
		input: normalizeSchema(operation.inputSchema, "inputSchema"),
		output: normalizeSchema(operation.outputSchema, "outputSchema"),
	}));
}

function digestText(text: string) {
	return createHash("sha256").update(text).digest("hex");
}

function manifestDigest(id: string, revision: string): string {
	// M5: own-property lookups so an id like "constructor" cannot reach a prototype.
	if (typeof id !== "string" || !Object.hasOwn(integrationDigests, id))
		invalid("codeDigest:missing");
	const revisions = (
		integrationDigests as Record<
			string,
			Record<string, { codeDigest?: unknown }> | undefined
		>
	)[id];
	if (!revisions || !Object.hasOwn(revisions, revision))
		invalid("codeDigest:missing");
	const digest = revisions[revision]?.codeDigest;
	if (typeof digest !== "string" || !sha256Hex.test(digest))
		invalid("codeDigest:missing");
	return digest;
}

export function createIntegrationRegistry(
	sources: readonly RegistrySource[],
): readonly RegisteredIntegration[] {
	if (!Array.isArray(sources) || sources.length === 0) invalid("registry");
	const modulePaths = new Set<string>();
	const definitionIds = new Set<string>();
	const registrations: RegisteredIntegration[] = [];
	for (const source of sources) {
		if (
			!plain(source as unknown) ||
			!onlyKeys(source as unknown as Record<string, unknown>, [
				"modulePath",
				"definition",
			]) ||
			typeof source.modulePath !== "string" ||
			!/^apps\/toolgw\/src\/integrations\/[A-Za-z0-9_-]+\.ts$/.test(
				source.modulePath,
			) ||
			modulePaths.has(source.modulePath)
		)
			invalid("registry:source");
		modulePaths.add(source.modulePath);
		validateIntegration(source.definition);
		// M5: one definition id per registry, across distinct modules.
		if (definitionIds.has(source.definition.id))
			invalid("registry:duplicate_definition_id");
		definitionIds.add(source.definition.id);
		const codeDigest = manifestDigest(
			source.definition.id,
			source.definition.revision,
		);
		const definitionRevision = digestText(
			canonicalJson({
				descriptor: definitionDescriptor(source.definition),
				schemas: definitionSchemas(source.definition),
				codeDigest,
			}),
		);
		registrations.push(
			Object.freeze({
				modulePath: source.modulePath,
				definition: deepFreezeDefinition(source.definition),
				definitionRevision,
				codeDigest,
			}),
		);
	}
	return Object.freeze(registrations);
}

function findOperation(
	registration: RegisteredIntegration,
	operationName: string,
): IntegrationOperation {
	const operation = registration.definition.operations.find(
		(candidate) => candidate.name === operationName,
	);
	if (!operation) throw new Error("unknown_operation");
	return operation;
}

function rejectThenable(result: unknown): unknown {
	let then: unknown;
	try {
		then = (result as { then?: unknown } | null | undefined)?.then;
	} catch {
		throw new Error("definition_integrity");
	}
	if (typeof then === "function") throw new Error("definition_integrity");
	return result;
}

export function invokeIntegrationFunction(
	registration: RegisteredIntegration,
	operationName: string,
	functionName: "transformInput" | "transformResponse" | "approval",
	input: unknown,
): unknown {
	const operation = findOperation(registration, operationName);
	const fn = operation[functionName];
	// N1: the operation exists; only the optional hook is absent.
	if (!fn) throw new Error("operation_function_absent");
	return rejectThenable(fn(input));
}

export const integrationRegistry = createIntegrationRegistry([
	{
		modulePath: "apps/toolgw/src/integrations/resend.ts",
		definition: resend,
	},
	{
		modulePath: "apps/toolgw/src/integrations/write-fixture.ts",
		definition: writeFixture,
	},
	{
		modulePath: "apps/toolgw/src/integrations/vantage.ts",
		definition: vantage,
	},
	{
		modulePath: "apps/toolgw/src/integrations/cloudflare.ts",
		definition: cloudflare,
	},
	{
		modulePath: "apps/toolgw/src/integrations/gmail.ts",
		definition: gmail,
	},
]);
