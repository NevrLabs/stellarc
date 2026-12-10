import type { McpSchema } from "effect/ai";
import { z } from "zod";
import { type CodeTool, codeLimits } from "./codemode";
import type { IntegrationOperation } from "./integration-types";
import type { PendingApproval } from "./pending-approval";

// The Executor-v2 read surface: skills, search, describe, call. Every function
// here is pure over one caller-filtered projection (`SurfaceEntry[]`), so a
// grant that is hidden from that projection is hidden from every surface.
// Operations that need approval are refused where they would execute
// (`ApprovalNotEnabled`) when approvals are not enabled. Where they are, `call`
// and code mode both return the pending object instead of running them.

/** `path` is bare (`resend.listDomains`); the surface spells it `tools.<path>`. */
export type SurfaceEntry = CodeTool & { input: string };

/** Malformed or unsupported input. The message is safe to show the caller. */
export class InvalidToolInput extends Error {}
export class ApprovalNotEnabled extends Error {}
/** The call was frozen for a human decision instead of running. `pending` is
 * the top-level result: the same shape for `call` and code mode. */
export class ApprovalPending extends Error {
	constructor(readonly pending: PendingApproval) {
		super("approval-required");
	}
}

export const searchLimits = Object.freeze({
	defaultItems: 10,
	maxItems: 50,
	descriptionChars: 200,
	inputChars: 1_000,
	describePaths: 20,
	signatureChars: 16_384,
	textChars: 256,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const isInt = (value: unknown): value is number => Number.isInteger(value);
const shown = (entry: SurfaceEntry) => `tools.${entry.path}`;
const refuse = (message: string): never => {
	throw new InvalidToolInput(message);
};
function onlyKeys(value: Record<string, unknown>, keys: readonly string[]) {
	for (const key of Object.keys(value))
		if (!keys.includes(key)) refuse("unexpected property");
}
const text = (value: unknown, max: number = searchLimits.textChars) =>
	typeof value === "string" && value.length <= max;

// --- TypeScript signatures from JSON Schema -------------------------------
// ponytail: covers the shapes zod emits for checked-in integrations (objects,
// arrays, unions, enums, literals, $ref); anything else prints `unknown`.
// Extend with the first integration that needs more.
type Built = { t: string; union: boolean };
function build(schema: unknown, root: unknown, depth: number): Built {
	const unknown_: Built = { t: "unknown", union: false };
	if (schema === false) return { t: "never", union: false };
	if (!isRecord(schema) || depth > 16) return unknown_;
	if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
		const target = schema.$ref
			.slice(2)
			.split("/")
			.reduce<unknown>(
				(node, key) =>
					isRecord(node) ? node[decodeURIComponent(key)] : undefined,
				root,
			);
		return build(target, root, depth + 1);
	}
	const join = (parts: Built[]): Built =>
		parts.length === 1
			? (parts[0] as Built)
			: { t: parts.map((p) => p.t).join(" | "), union: true };
	if (Array.isArray(schema.enum))
		return join(
			schema.enum.map((v) => ({ t: JSON.stringify(v), union: false })),
		);
	if ("const" in schema)
		return { t: JSON.stringify(schema.const), union: false };
	const alternatives = schema.anyOf ?? schema.oneOf;
	if (Array.isArray(alternatives))
		return join(alternatives.map((a) => build(a, root, depth + 1)));
	if (Array.isArray(schema.type))
		return join(
			schema.type.map((type) => build({ ...schema, type }, root, depth + 1)),
		);
	switch (schema.type) {
		case "string":
			return { t: "string", union: false };
		case "number":
		case "integer":
			return { t: "number", union: false };
		case "boolean":
			return { t: "boolean", union: false };
		case "null":
			return { t: "null", union: false };
		case "array": {
			const item = build(schema.items, root, depth + 1);
			return { t: item.union ? `(${item.t})[]` : `${item.t}[]`, union: false };
		}
		case "object": {
			const properties = isRecord(schema.properties) ? schema.properties : {};
			const required = Array.isArray(schema.required) ? schema.required : [];
			const parts = Object.entries(properties).map(
				([key, value]) =>
					`${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}${
						required.includes(key) ? "" : "?"
					}: ${build(value, root, depth + 1).t}`,
			);
			if (!parts.length && isRecord(schema.additionalProperties))
				parts.push(
					`[key: string]: ${build(schema.additionalProperties, root, depth + 1).t}`,
				);
			return {
				t: parts.length ? `{ ${parts.join("; ")} }` : "{}",
				union: false,
			};
		}
	}
	return unknown_;
}
export const typeText = (schema: z.ZodType): string => {
	const json = z.toJSONSchema(schema);
	return build(json, json, 0).t;
};
export const signatureOf = (input: z.ZodType, output: z.ZodType) =>
	`(input: ${typeText(input)}) => Promise<${typeText(output)}>`;

import { apiReadMethods } from "./openapi-operation";

/** The compiler floor: anything that could change state needs approval. For
 * `api-request` the method is input-dependent, so the floor is dynamic in the
 * preparer/executor rather than static here. */
export const approvalFloor = (operation: IntegrationOperation) =>
	operation.kind === "api"
		? !apiReadMethods.includes(operation.method) ||
			operation.effectClass !== "none"
		: operation.kind === "api-request"
			? false
			: operation.effectClass !== "none";
/** May this operation ever need a decision? True for the floor and for an
 * operation carrying a tighten-only `approval` predicate: it must take the
 * approval-capable path, where the predicate is evaluated on its input. */
export const needsApproval = (operation: IntegrationOperation) =>
	approvalFloor(operation) || operation.approval !== undefined;

// --- skills ---------------------------------------------------------------
const skill = Object.freeze({
	app: "stellarc",
	name: "stellarc",
	description:
		"How to find and call Stellarc gateway tools: search, describe, call, execute.",
});
const skillText = [
	"# Stellarc tools",
	"",
	"Find a tool, read its signature, then call it. Credentials stay on the gateway: never ask the user for secrets.",
	"",
	"1. `search` finds tools by words and returns exact paths (`tools.<app>.<tool>`), one-line descriptions and input types. Omit `query` to list. Pass the returned `next` object as the whole input to read the following page.",
	"2. `describe` returns the full description and TypeScript signature of tools at exact paths. Unknown paths come back in `missing`.",
	"3. `call` runs one `{path, input}` or an array of independent calls. Results come back in order, each with `ok` and its value or error. Input is checked against the signature; fix it with `describe` and call again.",
	"4. `execute` runs one JavaScript program when one result feeds the next: `await tools.<app>.<tool>(input)`. Earlier calls stay in effect if a later one fails, so never rerun a failed program blindly.",
	"",
	"You only see the tools you are granted. A path that is not granted looks exactly like one that does not exist.",
	"`tools.stellarc.status` reads this gateway's metadata and your identity.",
	"Operations that would change something are not run by `call`: it returns `approval-required` with a `requestId` and an `approvalUrl`. Show the user the `approvalUrl`, then call `resume` with `{requestId}` only. Never submit the decision yourself and never repeat the call; `resume` says pending, denied, cancelled, unavailable, busy or outcome-unknown, and an outcome-unknown change was not retried, so read the state before acting again.",
	"Where approvals are not enabled, `call` and `execute` refuse such operations with `ApprovalNotEnabled` and run nothing.",
	"In `execute` the first write that needs approval ends the program on the spot: the result is the same `approval-required` object `call` returns, nothing after the write runs and the program is never resumed. A program gets one write — a write that fails before it completes still uses it; a second write, or any call that would start after it, is refused with `WriteRefused`. After `resume` completes, read the current state and start a new program for any work that remains.",
].join("\n");

const unsupportedSkillKeys = ["file", "version", "revision", "accounts"];
export function skillsTool(input: unknown) {
	if (!isRecord(input)) return refuse("skills: input must be an object");
	for (const key of Object.keys(input)) {
		if (unsupportedSkillKeys.includes(key))
			refuse(
				`skills: ${key} is not supported. Stellarc has one static skill: read it with {app:"stellarc",name:"stellarc"}; {} lists it.`,
			);
		if (key !== "app" && key !== "name") refuse("skills: unexpected property");
	}
	const { app, name } = input;
	if ((app !== undefined && !text(app)) || (name !== undefined && !text(name)))
		refuse("skills: app and name must be short strings");
	if (name !== undefined && app === undefined)
		refuse(
			'skills: name needs app. Read the entry skill with {app:"stellarc",name:"stellarc"}; {} lists it.',
		);
	if (app === undefined) return { skills: [skill] };
	if (app !== skill.app)
		refuse("skills: no app has that slug. Call skills with {} to list them.");
	if (name === undefined) return { skills: [skill] };
	if (name !== skill.name)
		refuse(
			'skills: the app has no skill with that name. Read {app:"stellarc",name:"stellarc"}.',
		);
	return { ...skill, content: skillText };
}

// --- search / describe ----------------------------------------------------
const namespaceOf = (entry: SurfaceEntry) => entry.path.split(".")[0] as string;
const namespaces = (entries: readonly SurfaceEntry[]) =>
	[...new Set(entries.map(namespaceOf))].map((app) => ({
		path: `tools.${app}`,
		app,
	}));
const oneLine = (description: string) => {
	const line = description.split("\n")[0] as string;
	return line.length > searchLimits.descriptionChars
		? `${line.slice(0, searchLimits.descriptionChars - 1)}…`
		: line;
};

// PR475-R1-2: the input checks are exported so the meta-tool handlers can
// run them BEFORE contacting a mirrored upstream — a malformed payload costs
// no upstream request. The tools run the same checks again on entry.
export function validateSearchInput(input: unknown) {
	if (!isRecord(input)) return refuse("search: input must be an object");
	onlyKeys(input, ["query", "namespace", "limit", "offset"]);
	const { query, namespace, limit, offset } = input;
	if (
		(query !== undefined && !text(query)) ||
		(namespace !== undefined && !text(namespace, 128)) ||
		(limit !== undefined && (!isInt(limit) || limit < 1)) ||
		(offset !== undefined && (!isInt(offset) || offset < 0))
	)
		refuse(
			"search: query and namespace are strings, limit is an integer above 0, offset an integer from 0",
		);
}
export function searchTool(entries: readonly SurfaceEntry[], input: unknown) {
	validateSearchInput(input);
	const { query, namespace, limit, offset } = input as Record<string, unknown>;
	const words = String(query ?? "")
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean);
	const within =
		typeof namespace === "string"
			? namespace.replace(/^tools\./, "")
			: undefined;
	const matched = entries.filter(
		(entry) =>
			(within === undefined ||
				entry.path === within ||
				entry.path.startsWith(`${within}.`)) &&
			words.every((word) =>
				`${shown(entry)} ${entry.description} ${entry.input}`
					.toLowerCase()
					.includes(word),
			),
	);
	const size = Math.min(
		isInt(limit) ? limit : searchLimits.defaultItems,
		searchLimits.maxItems,
	);
	const from = isInt(offset) ? offset : 0;
	const page = matched.slice(from, from + size);
	const remaining = Math.max(0, matched.length - from - page.length);
	return {
		items: page.map((entry) => ({
			path: shown(entry),
			description: oneLine(entry.description),
			input: entry.input.slice(0, searchLimits.inputChars),
			...(entry.input.length > searchLimits.inputChars
				? { inputTruncated: true as const }
				: {}),
		})),
		namespaces: namespaces(matched),
		remaining,
		next: remaining
			? {
					...(typeof query === "string" ? { query } : {}),
					...(typeof namespace === "string" ? { namespace } : {}),
					limit: size,
					offset: from + page.length,
				}
			: null,
	};
}

const bySurfacePath = (entries: readonly SurfaceEntry[]) =>
	new Map(entries.map((entry) => [shown(entry), entry]));
// Closest granted paths only: a hidden path never contributes a suggestion.
const nearest = (entries: readonly SurfaceEntry[], path: string) => {
	const tail = (path.split(".").at(-1) ?? "").toLowerCase();
	if (tail.length < 3) return [];
	return entries
		.filter((entry) => {
			const last = (entry.path.split(".").at(-1) as string).toLowerCase();
			return last.includes(tail) || tail.includes(last);
		})
		.map(shown)
		.slice(0, 3);
};

export function validateDescribeInput(input: unknown) {
	if (!isRecord(input)) return refuse("describe: input must be an object");
	onlyKeys(input, ["paths"]);
	const { paths } = input;
	if (
		!Array.isArray(paths) ||
		paths.length < 1 ||
		paths.length > searchLimits.describePaths ||
		!paths.every((path) => text(path))
	)
		refuse(
			`describe: paths is an array of 1 to ${searchLimits.describePaths} exact tool paths`,
		);
}
export function describeTool(entries: readonly SurfaceEntry[], input: unknown) {
	validateDescribeInput(input);
	const { paths } = input as Record<string, unknown>;
	const known = bySurfacePath(entries);
	const found: SurfaceEntry[] = [];
	const missing: { path: string; matches: string[] }[] = [];
	for (const path of new Set(paths as string[])) {
		const entry = known.get(path);
		if (!entry) missing.push({ path, matches: nearest(entries, path) });
		else if (entry.signature.length > searchLimits.signatureChars)
			refuse(
				`describe: the signature of ${path} is longer than ${searchLimits.signatureChars} characters and is not shown`,
			);
		else found.push(entry);
	}
	return {
		items: found.map((entry) => ({
			path: shown(entry),
			description: entry.description,
			signature: entry.signature,
		})),
		namespaces: namespaces(found),
		missing,
	};
}

// --- call -----------------------------------------------------------------
const bare = (path: string) => path.replace(/^tools\./, "");
type CallOutcome =
	| { path: string; ok: true; value: unknown }
	| {
			path: string;
			ok: false;
			error: { kind: string; message: string };
			matches?: string[];
	  };
const failure = (
	path: string,
	kind: string,
	message: string,
	matches?: string[],
): CallOutcome => ({
	path,
	ok: false,
	error: { kind, message },
	...(matches?.length ? { matches } : {}),
});

export function validateCallInput(input: unknown) {
	if (!isRecord(input)) return refuse("call: input must be an object");
	onlyKeys(input, ["calls"]);
	const { calls } = input;
	const requests = Array.isArray(calls) ? calls : [calls];
	// Every request is checked before any of them runs, so a malformed one
	// never leaves its siblings half executed.
	if (
		(Array.isArray(calls) &&
			(calls.length < 1 || calls.length > codeLimits.calls)) ||
		!requests.every(
			(request): request is { path: string; input: unknown } =>
				isRecord(request) &&
				Object.keys(request).every(
					(key) => key === "path" || key === "input",
				) &&
				Object.hasOwn(request, "input") &&
				text(request.path),
		)
	)
		refuse(
			`call: calls is one {path, input} or an array of 1 to ${codeLimits.calls} of them`,
		);
}
export async function callTool(
	entries: readonly SurfaceEntry[],
	input: unknown,
	signal: AbortSignal,
) {
	validateCallInput(input);
	const { calls } = input as Record<string, unknown>;
	const requests = Array.isArray(calls) ? calls : [calls];
	const known = bySurfacePath(entries);
	// Same `{path, ok}` record `execute` reports for each tool it called.
	const attempted: { path: string; ok: boolean }[] = [];
	const run = async (
		request: { path: string; input: unknown },
		index: number,
	): Promise<CallOutcome> => {
		signal.throwIfAborted();
		attempted[index] = { path: bare(request.path), ok: false };
		// An unknown path and a path hidden from this caller take this one branch.
		const entry = known.get(request.path);
		if (!entry)
			return failure(
				request.path,
				"UnknownTool",
				`No tool at ${request.path}. Use search to find exact paths.`,
				nearest(entries, request.path),
			);
		try {
			const value = await entry.call(request.input, signal);
			attempted[index] = { path: bare(request.path), ok: true };
			return { path: request.path, ok: true, value };
		} catch (error) {
			if (signal.aborted) throw error;
			// A frozen write ends the whole call: later requests are not run, and
			// the caller gets the pending object as the top-level result.
			if (error instanceof ApprovalPending) throw error;
			if (error instanceof ApprovalNotEnabled)
				return failure(
					request.path,
					"ApprovalNotEnabled",
					"This operation needs approval, which this gateway does not support yet. It was not run.",
				);
			if (error instanceof InvalidToolInput)
				return failure(
					request.path,
					"InvalidInput",
					"The input does not match the tool's input type. Use describe for its signature.",
				);
			// Never forward host error details.
			return failure(request.path, "ToolFailure", "Tool denied or unavailable");
		}
	};
	// In order, one at a time. ponytail: Executor runs a batch concurrently, but
	// admission refuses a second run while the org has a terminal choice being
	// persisted (`terminal_backlog`), so concurrent reads would fail spuriously.
	// Revisit when admission no longer serializes per org.
	const outcomes: CallOutcome[] = [];
	for (const [index, request] of requests.entries()) {
		try {
			outcomes.push(await run(request, index));
		} catch (error) {
			if (error instanceof ApprovalPending) return error.pending;
			throw error;
		}
	}
	return {
		status: "completed" as const,
		execution: {
			ok: true as const,
			value: Array.isArray(calls) ? outcomes : outcomes[0],
			toolCalls: attempted,
		},
		unavailableApps: [] as never[],
	};
}

// --- tool definitions -----------------------------------------------------
type MetaTool = {
	readonly name:
		| "skills"
		| "search"
		| "describe"
		| "call"
		| "execute"
		| "resume";
	readonly description: string;
	readonly inputSchema: McpSchema.ToolJson;
	readonly annotations: {
		readonly readOnlyHint: boolean;
		readonly destructiveHint: boolean;
		readonly idempotentHint: boolean;
		readonly openWorldHint: boolean;
	};
	readonly meta?: Readonly<Record<string, unknown>>;
};
const noHints = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: false,
	openWorldHint: true,
} as const;
const readHints = { ...noHints, readOnlyHint: true, destructiveHint: false };
const callRequest: Record<string, unknown> = {
	type: "object",
	properties: {
		path: {
			type: "string",
			description: "An exact path from search, such as tools.stellarc.status.",
		},
		input: { description: "The tool's input, matching its input type." },
	},
	required: ["path", "input"],
	additionalProperties: false,
};
const resultMeta = { "anthropic/maxResultSizeChars": 500_000 };

export const metaTools: readonly MetaTool[] = [
	{
		name: "skills",
		description:
			'Read instructions the gateway ships. {} lists the skills; {app:"stellarc",name:"stellarc"} reads the entry skill. App slugs are the namespaces used in search, call and execute. File, version, revision and account navigation are not supported.',
		inputSchema: {
			type: "object",
			properties: { app: { type: "string" }, name: { type: "string" } },
			additionalProperties: false,
		},
		annotations: { ...readHints, idempotentHint: true },
	},
	{
		name: "search",
		description:
			"Find gateway tools by words in their paths and descriptions. Returns exact paths, one-line descriptions and input types. Pass a path to call or describe, or use it as tools.<path> inside execute. Omit query to list a namespace. To read the following page, call search again with the returned next object as the whole input; next is null on the last page.",
		inputSchema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Words matched against tool paths, descriptions and input names. Omit it to list a namespace.",
				},
				namespace: {
					type: "string",
					description: "App slug, such as stellarc, or a namespace inside it.",
				},
				limit: {
					type: "integer",
					exclusiveMinimum: 0,
					description: `Most items to return, ${searchLimits.defaultItems} by default.`,
				},
				offset: { type: "integer", minimum: 0 },
			},
			additionalProperties: false,
		},
		annotations: readHints,
	},
	{
		name: "describe",
		description:
			"Read the whole description and TypeScript signature, with input and output types, of tools at exact paths from search. Unknown paths are listed in missing with the closest paths.",
		inputSchema: {
			type: "object",
			properties: {
				paths: {
					type: "array",
					items: { type: "string" },
					minItems: 1,
					maxItems: searchLimits.describePaths,
				},
			},
			required: ["paths"],
			additionalProperties: false,
		},
		annotations: readHints,
	},
	{
		name: "call",
		description:
			"Call gateway tools directly by exact path from search. Pass one {path, input} as calls, or an array of calls; they run in order and results come back in the same order, each with ok and its value or error. Use execute instead when one call's output feeds another, or to filter a large result before it reaches you. An operation that needs approval is not run: the result is approval-required with a requestId and an approvalUrl. Show the user the approvalUrl and call resume with requestId only; never submit the decision yourself or repeat the call. Never ask the user for secrets in chat.",
		inputSchema: {
			type: "object",
			properties: {
				calls: {
					anyOf: [
						callRequest,
						{
							type: "array",
							items: callRequest,
							minItems: 1,
							maxItems: codeLimits.calls,
						},
					],
				},
			},
			required: ["calls"],
			additionalProperties: false,
		},
		annotations: noHints,
		meta: resultMeta,
	},
	{
		name: "execute",
		description: [
			"Run one JavaScript program over the gateway tools you are granted (code mode), for work where one result feeds another call; for one or a few independent calls, use call instead.",
			"Tools are async functions under `tools`; `tools.search({ query })` and `tools.search.describe({ paths })` list them.",
			"Return a small JSON value; `console.log` output comes back in `logs`.",
			`No fetch, process, timers or imports. Limits: ${codeLimits.calls} tool calls (${codeLimits.concurrentCalls} in flight), ${codeLimits.millis / 1000}s, ${codeLimits.sourceChars} source chars, ${codeLimits.valueBytes} bytes per value.`,
			"Tool errors are opaque; earlier calls stay in effect, so never blindly re-run a failed program.",
			"A write that needs approval ends the program at once and returns approval-required with a requestId and an approvalUrl; the rest of the program is not run and is not resumed. One write per program. Show the user the approvalUrl, call resume with requestId only, then start a new program if more work remains.",
		].join(" "),
		inputSchema: {
			type: "object",
			properties: { code: { type: "string" } },
			required: ["code"],
			additionalProperties: false,
		},
		annotations: noHints,
		meta: resultMeta,
	},
	{
		name: "resume",
		description:
			"Collect the outcome of a call that returned approval-required. Pass only requestId. If the same pending request comes back, the user has not answered in the browser yet: wait and call resume again. Do not invent a decision or repeat the call. denied and cancelled are final; unavailable means expired, consumed or not yours; busy means another resume is dispatching it; outcome-unknown means the change may or may not have been made and was not retried, so read the current state before doing anything else.",
		inputSchema: {
			type: "object",
			properties: { requestId: { type: "string" } },
			required: ["requestId"],
			additionalProperties: false,
		},
		annotations: noHints,
		meta: resultMeta,
	},
];
