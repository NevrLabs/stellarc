import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { RegisteredIntegration } from "./integration-registry";
import type { Integration } from "./integration-types";
import { canonicalJson } from "./openapi-operation";

type Violation = { file: string; message: string };
type AstNode = { type: string; [key: string]: unknown };
type ParserApi = {
	parseSync: (
		filename: string,
		sourceText: string,
		options: {
			lang: "ts";
			sourceType: "module";
			astType: "ts";
			preserveParens: false;
		},
	) => unknown;
};

type ImportFact = {
	source: string;
	typeOnly: boolean;
	resolved?: string;
	zod: boolean;
	valueLocalNames: string[];
	zodValueNames: string[];
};

// What a file (and the whole tree) reads, aggregated so `main` can hold
// every usage-derived allowlist to the definitions' actual surface.
type UsageSets = {
	zodMembersUsed: ReadonlySet<string>;
	syntaxUsed: ReadonlySet<string>;
	operatorsUsed: ReadonlySet<string>;
	membersUsed: ReadonlySet<string>;
};
// The same keys while the walk is still recording into them.
type MutableUsageSets = { [Key in keyof UsageSets]: Set<string> };

type ScannedFile = {
	absPath: string;
	repoPath: string;
	sha256: string;
	valueImports: readonly string[];
} & UsageSets;

type ScanResult = {
	files: Map<string, ScannedFile>;
	rootModules: string[];
	violations: Violation[];
} & UsageSets;

function emptyUsage(): MutableUsageSets {
	return {
		zodMembersUsed: new Set(),
		syntaxUsed: new Set(),
		operatorsUsed: new Set(),
		membersUsed: new Set(),
	};
}

type ManifestFileEntry = readonly [string, string];
type ManifestDigestEntry = {
	codeDigest: string;
	files: readonly ManifestFileEntry[];
};

const repositoryRoot = process.cwd();
const integrationsRel = "apps/toolgw/src/integrations";
const helpersRel = `${integrationsRel}/helpers`;
const pureBuiltins = new Set([
	"Array",
	"BigInt",
	"Boolean",
	"JSON",
	"Map",
	"Math",
	"Number",
	"Set",
	"String",
	"undefined",
	"NaN",
	"Infinity",
	"isFinite",
	"isNaN",
	"parseFloat",
	"parseInt",
]);
// `_zod` is Zod's private internals object; `.run`/`.parse` on it execute the
// schema's refinements and transforms, so it is banned on every member read and,
// like the prototype keys, as a literal object key (`check({ _zod: … })`).
// R4-M2: `__lookupGetter__`/`__lookupSetter__` hand back an accessor function
// that a thisArg callback (`Array.prototype.forEach(setter, cache)`) invokes
// with a module-level const as the receiver, re-wiring its prototype.
const dangerousKeys = new Set([
	"constructor",
	"prototype",
	"__proto__",
	"_zod",
	"__lookupGetter__",
	"__lookupSetter__",
]);
const mutatingMemberCalls = new Set([
	"push",
	"pop",
	"shift",
	"unshift",
	"splice",
	"sort",
	"reverse",
	"fill",
	"copyWithin",
	"set",
	"delete",
	"clear",
	"add",
	"__defineGetter__",
	"__defineSetter__",
]);
// M2: `fn.call/apply/bind` reach a function without a direct callee; a detached
// reference passed as a callback is covered by the member-read rule above.
const functionRefiningCalls = new Set(["call", "apply", "bind"]);
// M3: Zod methods that are async or execute the schema's refinements/transforms.
const zodAsyncMethods = new Set([
	"spa",
	"parseAsync",
	"safeParseAsync",
	"decodeAsync",
	"safeDecodeAsync",
	"encodeAsync",
	"safeEncodeAsync",
	"validateAsync",
	"implementAsync",
]);
const zodExecutionMethods = new Set([
	"parse",
	"safeParse",
	"decode",
	"encode",
	"safeDecode",
	"safeEncode",
]);
// The only members a top-level `z` chain may read or call. The list is
// usage-derived: it is exactly the set of member names the checked-in
// `integrations/*.ts` definitions read on zod-rooted chains at module load
// (recomputed by the unused-entry check in `main`), not the zod surface. Only
// pure declarative schema builders belong here: nothing that runs a callback at
// module load (`lazy().unwrap`, `check` with an onattach hook), returns a
// caller-supplied non-schema value (`value`, `shape`, `options`, …), writes
// global state (`meta`, `describe`) or is async. A definition that needs
// another member adds it here deliberately, with review.
const zodBuilderMembers = new Set([
	"array",
	"boolean",
	"enum",
	"literal",
	"max",
	"min",
	"number",
	"optional",
	"record",
	"string",
	"strictObject",
	"union",
	"unknown",
]);
// R4-M1: members that write Zod's global registry (`meta`, `describe`,
// `register`) or hand out the unfrozen schema internals (`_def`). Banned on
// every member read and as a destructuring key, like the async set: the
// object is a prebuilt schema, so the zod-root rule cannot see it.
// R5-N1: `def` is the public own property returning that same object.
const zodRegistryMembers = new Set([
	"meta",
	"describe",
	"register",
	"_def",
	"def",
]);
// R5: JavaScript itself is held to the same usage-derived rule. Each list is
// exactly what the checked-in `integrations/**` definitions use, enforced on
// every node in every file at every scope beside the explicit rules (which
// keep their messages), and recomputed by the unused-entry check in `main`:
// - `syntaxNodeTypes`: every AST node type the walk inspects. A regex or
//   bigint `Literal` counts as `RegExpLiteral` / `BigIntLiteral`. Type
//   positions are erased by the compiler and never inspected.
// - `syntaxOperators`: every unary, binary, logical and assignment operator
//   on `operatorNodeTypes`.
// - `memberNamesRead`: every non-computed property name read as a member
//   (`a.b`, `a?.b`) or as a destructuring key. Object-literal keys and type
//   members are not reads.
// Reproduce them with `--derive-usage`, which prints the three sets from the
// real tree. Never widen a list to pass a fixture; rewrite the fixture.
const syntaxNodeTypes = new Set([
	"ArrayExpression",
	"ArrowFunctionExpression",
	"BinaryExpression",
	"BlockStatement",
	"CallExpression",
	"ChainExpression",
	"ConditionalExpression",
	"ExportNamedDeclaration",
	"Identifier",
	"IfStatement",
	"ImportDeclaration",
	"ImportSpecifier",
	"Literal",
	"LogicalExpression",
	"MemberExpression",
	"ObjectExpression",
	"Program",
	"Property",
	"ReturnStatement",
	"TSAsExpression",
	"UnaryExpression",
	"VariableDeclaration",
	"VariableDeclarator",
]);
const operatorNodeTypes = new Set([
	"UnaryExpression",
	"BinaryExpression",
	"LogicalExpression",
	"AssignmentExpression",
	"UpdateExpression",
]);
const syntaxOperators = new Set(["!", "!==", "&&", "===", "typeof", "||"]);
const memberNamesRead = new Set([
	"array",
	"boolean",
	"data",
	"enum",
	"errors",
	"id",
	"isArray",
	"literal",
	"map",
	"max",
	"messages",
	"method",
	"min",
	"name",
	"number",
	"optional",
	"record",
	"result",
	"strictObject",
	"string",
	"structuredContent",
	"success",
	"union",
	"unknown",
]);
// Keys whose values are TypeScript type positions. The compiler erases them,
// so the walk marks their subtrees covered without visiting the children.
// This is the only place a subtree is covered instead of walked.
const typeOnlyKeys = new Set([
	"typeAnnotation",
	"typeParameters",
	"typeArguments",
	"returnType",
	"superTypeArguments",
	"implements",
]);
// TS nodes that are whole type positions (same list as the #460 guard); they
// are erased at runtime and covered as subtrees by the TS branch of `visit`.
const typeOnlyTsNodes = new Set([
	"TSAnyKeyword",
	"TSArrayType",
	"TSBigIntKeyword",
	"TSBooleanKeyword",
	"TSConditionalType",
	"TSConstructorType",
	"TSFunctionType",
	"TSImportType",
	"TSIndexedAccessType",
	"TSInferType",
	"TSInterfaceDeclaration",
	"TSIntersectionType",
	"TSIntrinsicKeyword",
	"TSLiteralType",
	"TSMappedType",
	"TSNamedTupleMember",
	"TSNeverKeyword",
	"TSNullKeyword",
	"TSNumberKeyword",
	"TSObjectKeyword",
	"TSOptionalType",
	"TSParenthesizedType",
	"TSQualifiedName",
	"TSRestType",
	"TSStringKeyword",
	"TSSymbolKeyword",
	"TSTemplateLiteralType",
	"TSThisType",
	"TSTupleType",
	"TSTypeAliasDeclaration",
	"TSTypeAnnotation",
	"TSTypeOperator",
	"TSTypeParameter",
	"TSTypeParameterDeclaration",
	"TSTypeParameterInstantiation",
	"TSTypePredicate",
	"TSTypeQuery",
	"TSTypeReference",
	"TSUndefinedKeyword",
	"TSUnionType",
	"TSUnknownKeyword",
	"TSVoidKeyword",
]);
// Semantic flag table (same shape as the #460 guard): every boolean and enum
// field the pinned oxc-parser 0.160.0 puts on a node type the typed walk can
// reach, enumerated from `@oxc-project/types` 0.160.0 and the parser's
// generated TS deserializer, each with the only values that are safe. OWNER-1
// is the `declare` row: an ambient declaration is erased at runtime but would
// otherwise hoist as a safe local (`declare const process`). `checkSemanticFlags`
// refuses a classified field holding anything else (an absent field reads as
// null) and any boolean or non-name string field the table does not classify,
// so a parser upgrade that adds a flag fails closed instead of passing.
type FlagRule = { field: string; safe: readonly (boolean | string | null)[] };
const noDeclare: FlagRule = { field: "declare", safe: [false] };
const noAsync: FlagRule = { field: "async", safe: [false] };
const noGenerator: FlagRule = { field: "generator", safe: [false] };
const noComputed: FlagRule = { field: "computed", safe: [false] };
// Optional chaining only short-circuits; the access is still a static,
// non-computed one (the Resend definition reads `(result as …)?.data`).
const anyOptional: FlagRule = { field: "optional", safe: [true, false] };
const valueOrType: FlagRule = { field: "importKind", safe: ["value", "type"] };
const exportedValueOrType: FlagRule = {
	field: "exportKind",
	safe: ["value", "type"],
};
const noExpressionBody: FlagRule = { field: "expression", safe: [false] };
const semanticFlags: Record<string, readonly FlagRule[]> = {
	Program: [{ field: "sourceType", safe: ["module"] }],
	ImportDeclaration: [{ field: "phase", safe: [null] }, valueOrType],
	ImportSpecifier: [valueOrType],
	ImportExpression: [{ field: "phase", safe: [null] }],
	MemberExpression: [anyOptional, noComputed],
	CallExpression: [anyOptional],
	TemplateElement: [{ field: "tail", safe: [true, false] }],
	Identifier: [anyOptional],
	ArrayPattern: [anyOptional],
	ObjectPattern: [anyOptional],
	RestElement: [anyOptional],
	AssignmentPattern: [anyOptional],
	Property: [
		{ field: "kind", safe: ["init"] },
		{ field: "method", safe: [true, false] },
		{ field: "shorthand", safe: [true, false] },
		noComputed,
		{ field: "optional", safe: [false] },
	],
	VariableDeclaration: [{ field: "kind", safe: ["const", "let"] }, noDeclare],
	VariableDeclarator: [{ field: "definite", safe: [true, false] }],
	ExpressionStatement: [{ field: "directive", safe: [null] }],
	UnaryExpression: [
		{ field: "operator", safe: ["+", "-", "!", "~", "typeof", "void"] },
		{ field: "prefix", safe: [true] },
	],
	UpdateExpression: [
		{ field: "operator", safe: ["++", "--"] },
		{ field: "prefix", safe: [true, false] },
	],
	BinaryExpression: [
		{
			field: "operator",
			safe: [
				"==",
				"!=",
				"===",
				"!==",
				"<",
				"<=",
				">",
				">=",
				"+",
				"-",
				"*",
				"/",
				"%",
				"**",
				"<<",
				">>",
				">>>",
				"|",
				"^",
				"&",
				"in",
				"instanceof",
			],
		},
	],
	LogicalExpression: [{ field: "operator", safe: ["||", "&&", "??"] }],
	AssignmentExpression: [{ field: "operator", safe: ["="] }],
	ForOfStatement: [{ field: "await", safe: [false] }],
	ExportNamedDeclaration: [exportedValueOrType],
	ExportSpecifier: [exportedValueOrType],
	ExportDefaultDeclaration: [exportedValueOrType],
	ExportAllDeclaration: [exportedValueOrType],
	FunctionDeclaration: [noAsync, noGenerator, noDeclare, noExpressionBody],
	FunctionExpression: [noAsync, noGenerator, noDeclare, noExpressionBody],
	ArrowFunctionExpression: [
		noAsync,
		noGenerator,
		{ field: "expression", safe: [true, false] },
	],
	YieldExpression: [{ field: "delegate", safe: [true, false] }],
	ClassDeclaration: [noDeclare, { field: "abstract", safe: [false] }],
	ClassExpression: [noDeclare],
	TSEnumDeclaration: [noDeclare, { field: "const", safe: [false] }],
	TSTypeAliasDeclaration: [noDeclare],
	TSInterfaceDeclaration: [noDeclare],
	TSModuleDeclaration: [
		noDeclare,
		{ field: "global", safe: [false] },
		{ field: "kind", safe: ["module", "namespace"] },
	],
	TSDeclareFunction: [noAsync, noGenerator, noDeclare, noExpressionBody],
	TSImportEqualsDeclaration: [valueOrType],
};
const sha256Hex = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNode(value: unknown): value is AstNode {
	return isRecord(value) && typeof value.type === "string";
}

function nodes(value: unknown): AstNode[] {
	return Array.isArray(value) ? value.filter(isNode) : [];
}

function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function relPosix(file: string) {
	return file.split(path.sep).join("/");
}

function violation(violations: Violation[], file: string, message: string) {
	violations.push({ file, message });
}

function parseResult(
	value: unknown,
): { program: AstNode; errors: readonly unknown[] } | undefined {
	if (
		!isRecord(value) ||
		!Array.isArray(value.errors) ||
		!isNode(value.program)
	)
		return undefined;
	return {
		program: value.program,
		errors: value.errors as readonly unknown[],
	};
}

function requireParserApi(candidate: unknown): ParserApi {
	const api = candidate as ParserApi;
	if (!candidate || typeof api.parseSync !== "function")
		throw new Error("integration_guard_parser_unavailable");
	try {
		const smoke = parseResult(
			api.parseSync("integration-guard-smoke.ts", "export const smoke = 1;\n", {
				lang: "ts",
				sourceType: "module",
				astType: "ts",
				preserveParens: false,
			}),
		);
		if (smoke?.errors.length !== 0)
			throw new Error("integration_guard_parser_unavailable");
	} catch {
		throw new Error("integration_guard_parser_unavailable");
	}
	return api;
}

async function loadParserApi(): Promise<ParserApi> {
	try {
		return requireParserApi(await import("oxc-parser"));
	} catch {
		throw new Error("integration_guard_parser_unavailable");
	}
}

function inside(child: string, parent: string) {
	return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function hasSymlinkInPath(absPath: string, root: string) {
	let current = absPath;
	while (inside(current, root) && current !== root) {
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch {
			return true;
		}
		const next = path.dirname(current);
		if (next === current) break;
		current = next;
	}
	return false;
}

function resolveHelperImport(
	repoRoot: string,
	sourceFile: string,
	specifier: string,
): { repoPath?: string; error?: string } {
	if (!specifier.startsWith("./") && !specifier.startsWith("../"))
		return { error: "bare host module import" };
	const extension = path.extname(specifier);
	if (extension && extension !== ".ts")
		return { error: `unsupported import extension ${extension}` };
	const base = path.resolve(path.dirname(sourceFile), specifier);
	const resolved = extension ? base : `${base}.ts`;
	const integrationsAbs = path.join(repoRoot, ...integrationsRel.split("/"));
	const helpersAbs = path.join(repoRoot, ...helpersRel.split("/"));
	if (!inside(resolved, helpersAbs))
		return { error: `import escapes helpers: ${specifier}` };
	if (!existsSync(resolved) || !lstatSync(resolved).isFile())
		return { error: `unresolved helper import: ${specifier}` };
	if (
		(!extension && existsSync(base) && lstatSync(base).isFile()) ||
		hasSymlinkInPath(resolved, integrationsAbs)
	)
		return { error: `ambiguous or symlinked helper import: ${specifier}` };
	return { repoPath: relPosix(path.relative(repoRoot, resolved)) };
}

function specifierLocalName(specifier: AstNode): string | undefined {
	return isNode(specifier.local) ? text(specifier.local.name) : undefined;
}

function validateImportsAndExports(
	program: AstNode,
	file: ScannedFile,
	repoRoot: string,
	violations: Violation[],
): ImportFact[] {
	const facts: ImportFact[] = [];
	for (const statement of nodes(program.body)) {
		if (statement.type === "ImportDeclaration") {
			const source = isNode(statement.source)
				? text(statement.source.value)
				: undefined;
			const specifiers = nodes(statement.specifiers);
			if (
				!source ||
				specifiers.length === 0 ||
				nodes(statement.attributes).length !== 0 ||
				(statement.phase !== null && statement.phase !== undefined)
			) {
				violation(violations, file.repoPath, "unsupported import declaration");
				continue;
			}
			const valueSpecifiers = specifiers.filter(
				(specifier) => specifier.importKind !== "type",
			);
			const typeOnly = statement.importKind === "type";
			if (!typeOnly && valueSpecifiers.length === 0) {
				violation(
					violations,
					file.repoPath,
					"type-only specifiers below a value import",
				);
				continue;
			}
			const valueLocalNames = typeOnly
				? []
				: valueSpecifiers
						.map(specifierLocalName)
						.filter((name): name is string => name !== undefined);
			const fact: ImportFact = {
				source,
				typeOnly,
				zod: false,
				valueLocalNames,
				zodValueNames: [],
			};
			if (source === "../integration-types") {
				if (!typeOnly || path.dirname(file.repoPath) !== integrationsRel)
					violation(
						violations,
						file.repoPath,
						"integration-types must be import type from an integration module",
					);
			} else if (source === "zod") {
				// R3-M2: a type-only declaration carries no value, so it is accepted
				// untouched. oxc-parser keeps `importKind: "value"` on the specifiers
				// of `import type { ZodType } from "zod"`, so the value loop below
				// must be gated on the declaration, not on the specifiers.
				if (!typeOnly) {
					fact.zod = true;
					// M3: only the `z` builder namespace may arrive as a value. A named
					// or aliased `parse`/`parseAsync`, a namespace or a default import
					// would alias the root and slip past checkCall's MemberExpression
					// rule as a bare identifier.
					for (const specifier of valueSpecifiers) {
						const local = specifierLocalName(specifier);
						const imported = staticKeyName(specifier.imported);
						if (
							specifier.type === "ImportSpecifier" &&
							imported === "z" &&
							local
						) {
							fact.zodValueNames.push(local);
							continue;
						}
						violation(
							violations,
							file.repoPath,
							`only { z } may be imported from zod, got ${specifier.type === "ImportSpecifier" ? `${imported} as ${local}` : `${specifier.type === "ImportDefaultSpecifier" ? "default" : "namespace"} ${local}`}`,
						);
					}
				}
			} else {
				const resolved = resolveHelperImport(repoRoot, file.absPath, source);
				if (resolved.error) {
					violation(
						violations,
						file.repoPath,
						`forbidden import ${source}: ${resolved.error}`,
					);
				} else {
					fact.resolved = resolved.repoPath;
				}
			}
			facts.push(fact);
			continue;
		}
		if (
			statement.type === "ExportAllDeclaration" ||
			(statement.type === "ExportNamedDeclaration" && statement.source !== null)
		) {
			violation(violations, file.repoPath, "export-from is forbidden");
			continue;
		}
		if (
			statement.type.startsWith("Export") &&
			statement.type !== "ExportNamedDeclaration"
		)
			violation(
				violations,
				file.repoPath,
				`unsupported export node ${statement.type}`,
			);
	}
	return facts;
}

type BindingKind =
	| "const"
	| "let"
	| "param"
	| "function"
	| "class"
	| "import"
	| "catch"
	// R5: bound by a declarator initialised with a zod-rooted call, so the
	// binding holds a prebuilt schema instance.
	| "schema";

type Scope = {
	parent: Scope | undefined;
	bindings: Map<string, BindingKind>;
	functionId: number;
};

type AnalyzerState = {
	file: ScannedFile;
	violations: Violation[];
	zodValueNames: Set<string>;
	nextFunctionId: number;
} & MutableUsageSets;

function bind(scope: Scope, name: string, kind: BindingKind) {
	scope.bindings.set(name, kind);
}

function resolveBinding(scope: Scope, name: string) {
	let current: Scope | undefined = scope;
	while (current) {
		const found = current.bindings.get(name);
		if (found) return { kind: found, functionId: current.functionId };
		current = current.parent;
	}
	return undefined;
}

function staticKeyName(key: unknown): string | undefined {
	if (!isNode(key)) return undefined;
	if (key.type === "Identifier" || key.type === "PrivateIdentifier")
		return text(key.name);
	if (key.type === "Literal") {
		const value = key.value;
		return typeof value === "string" || typeof value === "number"
			? String(value)
			: undefined;
	}
	return undefined;
}

function collectPattern(
	pattern: unknown,
	scope: Scope,
	kind: BindingKind,
	state: AnalyzerState,
) {
	// Fail closed: a binding pattern node this walk does not recognise would
	// otherwise bind nothing and be skipped silently.
	if (!isNode(pattern)) {
		violation(
			state.violations,
			state.file.repoPath,
			"missing binding pattern node",
		);
		return;
	}
	if (pattern.type === "Identifier") {
		const name = text(pattern.name);
		if (name) bind(scope, name, kind);
		return;
	}
	if (pattern.type === "AssignmentPattern") {
		collectPattern(pattern.left, scope, kind, state);
		return;
	}
	if (pattern.type === "RestElement") {
		collectPattern(pattern.argument, scope, kind, state);
		return;
	}
	if (pattern.type === "ArrayPattern") {
		if (!Array.isArray(pattern.elements)) {
			violation(
				state.violations,
				state.file.repoPath,
				"array pattern without an element list",
			);
			return;
		}
		for (const element of pattern.elements)
			if (element !== null) collectPattern(element, scope, kind, state);
		return;
	}
	if (pattern.type !== "ObjectPattern") {
		violation(
			state.violations,
			state.file.repoPath,
			`unsupported binding pattern node ${pattern.type}`,
		);
		return;
	}
	if (!Array.isArray(pattern.properties)) {
		violation(
			state.violations,
			state.file.repoPath,
			"object pattern without a property list",
		);
		return;
	}
	for (const property of pattern.properties) {
		if (isNode(property) && property.type === "RestElement") {
			collectPattern(property.argument, scope, kind, state);
			continue;
		}
		if (!isNode(property) || property.type !== "Property") {
			violation(
				state.violations,
				state.file.repoPath,
				`unsupported object pattern property node ${isNode(property) ? property.type : "missing"}`,
			);
			continue;
		}
		if (property.computed === true)
			violation(
				state.violations,
				state.file.repoPath,
				"computed object-pattern key",
			);
		const keyName = staticKeyName(property.key) ?? "";
		// M2: a destructured key binds the property under a local name, so
		// `const { push } = cache; [x].forEach(push, cache)` and
		// `const { parseAsync } = schema; map(parseAsync, schema)` never
		// place the name in member position. Reject the same names here as
		// on a MemberExpression read.
		if (dangerousKeys.has(keyName))
			violation(
				state.violations,
				state.file.repoPath,
				`dangerous object-pattern key ${keyName}`,
			);
		if (mutatingMemberCalls.has(keyName))
			violation(
				state.violations,
				state.file.repoPath,
				`mutating object-pattern key ${keyName}`,
			);
		if (functionRefiningCalls.has(keyName))
			violation(
				state.violations,
				state.file.repoPath,
				`function refinement object-pattern key ${keyName}`,
			);
		if (zodAsyncMethods.has(keyName))
			violation(
				state.violations,
				state.file.repoPath,
				`zod async object-pattern key ${keyName}`,
			);
		if (zodRegistryMembers.has(keyName))
			violation(
				state.violations,
				state.file.repoPath,
				`zod registry object-pattern key ${keyName}`,
			);
		// R5: a destructuring key is a property read under another syntax.
		if (property.computed !== true && keyName !== undefined)
			checkMemberRead(keyName, state);
		collectPattern(property.value, scope, kind, state);
	}
}

function hoistStatements(
	statements: readonly AstNode[],
	scope: Scope,
	state: AnalyzerState,
) {
	for (const statement of statements) {
		const declaration =
			statement.type === "ExportNamedDeclaration" &&
			isNode(statement.declaration)
				? statement.declaration
				: statement;
		// OWNER-1: TypeScript erases an ambient declaration at runtime, so it
		// binds nothing here; the semantic flag table refuses the `declare`
		// flag itself.
		if (declaration.declare === true) continue;
		if (declaration.type === "VariableDeclaration") {
			const kind = declaration.kind === "let" ? "let" : "const";
			for (const declarator of nodes(declaration.declarations)) {
				// R5: a declarator initialised by a zod-rooted call binds a
				// prebuilt schema; destructuring one, directly or through a
				// chain on it, hands out its internals (`~standard`, `def`)
				// without a member read.
				const schemaInit =
					isNode(declarator.init) &&
					schemaRooted(declarator.init, scope, state);
				collectPattern(
					declarator.id,
					scope,
					schemaInit ? "schema" : kind,
					state,
				);
				if (
					isNode(declarator.id) &&
					(declarator.id.type === "ObjectPattern" ||
						declarator.id.type === "ArrayPattern") &&
					isNode(declarator.init) &&
					schemaRooted(declarator.init, scope, state)
				)
					violation(
						state.violations,
						state.file.repoPath,
						"zod schema binding may not be destructured",
					);
			}
		} else if (declaration.type === "FunctionDeclaration") {
			if (isNode(declaration.id)) {
				const name = text(declaration.id.name);
				if (name) bind(scope, name, "function");
			}
		} else if (declaration.type === "ClassDeclaration") {
			if (isNode(declaration.id)) {
				const name = text(declaration.id.name);
				if (name) bind(scope, name, "class");
			}
		}
	}
}

function visitPatternExpressions(
	pattern: unknown,
	scope: Scope,
	visit: (node: AstNode, scope: Scope) => void,
	reach: (node: AstNode) => void,
	violations: Violation[],
	file: string,
) {
	// Fail closed: a pattern node this walk does not recognise is named
	// instead of being dropped, and its subtree is still walked.
	if (!isNode(pattern)) {
		violation(violations, file, "missing binding pattern node");
		return;
	}
	if (pattern.type === "Identifier") {
		// A binding name, not a reference.
		reach(pattern);
		return;
	}
	if (pattern.type === "AssignmentPattern") {
		reach(pattern);
		visitPatternExpressions(
			pattern.left,
			scope,
			visit,
			reach,
			violations,
			file,
		);
		if (isNode(pattern.right)) visit(pattern.right, scope);
		return;
	}
	if (pattern.type === "RestElement") {
		reach(pattern);
		visitPatternExpressions(
			pattern.argument,
			scope,
			visit,
			reach,
			violations,
			file,
		);
		return;
	}
	if (pattern.type === "ArrayPattern") {
		reach(pattern);
		if (!Array.isArray(pattern.elements)) {
			violation(violations, file, "array pattern without an element list");
			return;
		}
		// A null element is an array hole, not a node.
		for (const element of pattern.elements)
			if (element !== null)
				visitPatternExpressions(element, scope, visit, reach, violations, file);
		return;
	}
	if (pattern.type !== "ObjectPattern") {
		violation(violations, file, `unsupported pattern node ${pattern.type}`);
		visit(pattern, scope);
		return;
	}
	reach(pattern);
	if (!Array.isArray(pattern.properties)) {
		violation(violations, file, "object pattern without a property list");
		return;
	}
	for (const property of pattern.properties) {
		if (!isNode(property)) {
			violation(violations, file, "missing object pattern property node");
			continue;
		}
		reach(property);
		if (property.type === "RestElement") {
			visitPatternExpressions(
				property.argument,
				scope,
				visit,
				reach,
				violations,
				file,
			);
			continue;
		}
		if (property.type !== "Property") {
			violation(
				violations,
				file,
				`unsupported object pattern property node ${property.type}`,
			);
			continue;
		}
		if (isNode(property.key)) {
			if (property.computed === true) visit(property.key, scope);
			// A property name, not a reference.
			else reach(property.key);
		}
		visitPatternExpressions(
			property.value,
			scope,
			visit,
			reach,
			violations,
			file,
		);
	}
}

function unwrapExpression(node: AstNode): AstNode {
	let current = node;
	while (
		[
			"ChainExpression",
			"TSAsExpression",
			"TSSatisfiesExpression",
			"TSTypeAssertion",
			"TSNonNullExpression",
			"TSInstantiationExpression",
			"ParenthesizedExpression",
		].includes(current.type) &&
		isNode(current.expression)
	)
		current = current.expression;
	return current;
}

// R3-M2: a chain is zod-rooted only when it starts at the imported `z` binding
// as resolved lexically (a block-local `const z` shadowing the import is not
// it) and every step is a plain non-computed member read or a call whose callee
// is one (`z.a().b()`); a computed access or a call of a call result is not a
// schema builder step.
function zodRoot(callee: AstNode, scope: Scope, state: AnalyzerState): boolean {
	let current: AstNode | undefined = unwrapExpression(callee);
	while (current) {
		if (current.type === "Identifier") {
			const name = text(current.name) ?? "";
			return (
				state.zodValueNames.has(name) &&
				resolveBinding(scope, name)?.kind === "import"
			);
		}
		if (current.type === "MemberExpression") {
			if (current.computed === true || !isNode(current.object)) return false;
			current = unwrapExpression(current.object);
			continue;
		}
		if (current.type === "CallExpression" && isNode(current.callee)) {
			const inner = unwrapExpression(current.callee);
			if (inner.type !== "MemberExpression") return false;
			current = inner;
			continue;
		}
		return false;
	}
	return false;
}

// R5: `const schema = z.string()` — an initialiser that is a call whose callee
// is zod-rooted, so the binding holds a prebuilt schema instance.
function zodCallInit(
	init: AstNode,
	scope: Scope,
	state: AnalyzerState,
): boolean {
	const unwrapped = unwrapExpression(init);
	return (
		unwrapped.type === "CallExpression" &&
		isNode(unwrapped.callee) &&
		zodRoot(unwrapped.callee, scope, state)
	);
}

// R5: an expression that evaluates to a prebuilt schema: a zod-rooted call
// (`z.string()`) or a plain chain rooted at a schema-typed binding
// (`schema`, `schema.refine(...)`).
function schemaRooted(
	init: AstNode,
	scope: Scope,
	state: AnalyzerState,
): boolean {
	const unwrapped = unwrapExpression(init);
	if (unwrapped.type === "Identifier") {
		const name = text(unwrapped.name);
		return name !== undefined && resolveBinding(scope, name)?.kind === "schema";
	}
	if (zodCallInit(unwrapped, scope, state)) return true;
	if (
		unwrapped.type === "MemberExpression" &&
		unwrapped.computed !== true &&
		isNode(unwrapped.object)
	)
		return schemaRooted(unwrapped.object, scope, state);
	if (unwrapped.type === "CallExpression" && isNode(unwrapped.callee))
		return schemaRooted(unwrapped.callee, scope, state);
	return false;
}

// R5: the usage-derived member allowlist, on every non-computed read.
function checkMemberRead(name: string, state: AnalyzerState) {
	state.membersUsed.add(name);
	if (!memberNamesRead.has(name))
		violation(
			state.violations,
			state.file.repoPath,
			`member name ${name} not used by any definition`,
		);
}

function promiseConstructor(callee: AstNode): boolean {
	const unwrapped = unwrapExpression(callee);
	return unwrapped.type === "Identifier" && unwrapped.name === "Promise";
}

function containsPromiseType(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	if (Array.isArray(value)) return value.some(containsPromiseType);
	if (isNode(value)) {
		if (
			value.type === "TSTypeReference" &&
			isNode(value.typeName) &&
			value.typeName.type === "Identifier" &&
			value.typeName.name === "Promise"
		)
			return true;
	}
	return Object.values(value).some(containsPromiseType);
}

function analyzeProgram(
	program: AstNode,
	file: ScannedFile,
	imports: readonly ImportFact[],
	violations: Violation[],
): UsageSets {
	const state: AnalyzerState = {
		file,
		violations,
		zodValueNames: new Set(imports.flatMap((fact) => fact.zodValueNames)),
		nextFunctionId: 1,
		...emptyUsage(),
	};
	const moduleScope: Scope = {
		parent: undefined,
		bindings: new Map(),
		functionId: 0,
	};
	for (const fact of imports)
		for (const name of fact.valueLocalNames) bind(moduleScope, name, "import");
	const body = nodes(program.body);
	hoistStatements(body, moduleScope, state);
	if (containsPromiseType(program))
		violation(violations, file.repoPath, "Promise type use is forbidden");

	// Visited-node coverage (same shape as the #460 guard): every node the
	// typed walk reaches is recorded, and one generic traversal at the end
	// names any node it did not. Marking a subtree covered without walking
	// its children happens only for TypeScript type positions, which the
	// compiler erases: here (`reachInspected`) and in the TS branch of `visit`.
	const reached = new Set<AstNode>();
	const reach = (node: AstNode) => {
		reached.add(node);
	};
	// R5-N2: plain non-node objects are descended as well as nodes here, in
	// `checkCoverage`, in the flag check and in `visitChildValue`, so a future
	// parser nesting a node inside one (`Literal.regex` is such an object
	// today) is still covered and inspected.
	const coverSubtree = (value: unknown) => {
		const seen = new Set<object>();
		const walk = (item: unknown) => {
			if (Array.isArray(item)) {
				for (const child of item) walk(child);
				return;
			}
			if (!isRecord(item) || seen.has(item)) return;
			seen.add(item);
			if (isNode(item)) reach(item);
			for (const child of Object.values(item)) walk(child);
		};
		walk(value);
	};
	// R5: the usage-derived syntax allowlists, at the walk entry beside the
	// semantic flag check so no inspected node skips them. A regex or bigint
	// literal is a `Literal` to the parser and refused under its ESTree name.
	const syntaxType = (node: AstNode) => {
		if (node.type !== "Literal") return node.type;
		if (isRecord(node.regex)) return "RegExpLiteral";
		if (typeof node.bigint === "string") return "BigIntLiteral";
		return "Literal";
	};
	const inspectFields = (
		owner: string,
		value: Readonly<Record<string, unknown>>,
		classified: ReadonlySet<string>,
	) => {
		for (const [key, item] of Object.entries(value)) {
			if (["start", "end", "type", "name", "value", "raw"].includes(key))
				continue;
			if (typeof item === "boolean" || typeof item === "string") {
				if (!classified.has(key))
					violation(
						violations,
						file.repoPath,
						`unclassified semantic field ${owner}.${key}`,
					);
			} else if (isRecord(item) && !isNode(item)) {
				inspectFields(`${owner}.${key}`, item, classified);
			}
		}
	};
	const reachInspected = (node: AstNode) => {
		reach(node);
		const type = syntaxType(node);
		state.syntaxUsed.add(type);
		if (!syntaxNodeTypes.has(type))
			violation(violations, file.repoPath, `unsupported syntax ${type}`);
		if (operatorNodeTypes.has(node.type)) {
			const operator = text(node.operator);
			if (operator !== undefined) {
				state.operatorsUsed.add(operator);
				if (!syntaxOperators.has(operator))
					violation(
						violations,
						file.repoPath,
						`unsupported operator ${operator}`,
					);
			}
		}
		for (const key of typeOnlyKeys) if (key in node) coverSubtree(node[key]);
		const rules = semanticFlags[node.type];
		const classified = new Set(rules?.map((rule) => rule.field));
		inspectFields(node.type, node, classified);
		for (const rule of rules ?? []) {
			const value = node[rule.field] ?? null;
			if (!rule.safe.includes(value as boolean | string | null))
				violation(
					violations,
					file.repoPath,
					`semantic flag ${node.type}.${rule.field}=${JSON.stringify(value)} is not in [${rule.safe.map(String).join(", ")}]`,
				);
		}
	};
	const checkCoverage = () => {
		const traversed = new Set<object>();
		const walk = (value: unknown) => {
			if (Array.isArray(value)) {
				for (const child of value) walk(child);
				return;
			}
			if (!isRecord(value) || traversed.has(value)) return;
			traversed.add(value);
			if (isNode(value) && !reached.has(value)) {
				const position =
					typeof value.start === "number" ? ` at ${value.start}` : "";
				violation(
					violations,
					file.repoPath,
					`unvisited node type ${value.type}${position}`,
				);
			}
			for (const child of Object.values(value)) walk(child);
		};
		walk(program);
	};
	// R5: every callee position. A zod-rooted member read is legal only here.
	const callCallees = new Set<AstNode>();

	function reference(name: string, scope: Scope) {
		if (!resolveBinding(scope, name) && !pureBuiltins.has(name))
			violation(
				violations,
				file.repoPath,
				`free value identifier ${name} is not allowlisted`,
			);
	}

	// R4-M1: the imported zod namespace, under any local alias.
	function zodImportBinding(name: string, scope: Scope) {
		return (
			state.zodValueNames.has(name) &&
			resolveBinding(scope, name)?.kind === "import"
		);
	}

	function visitBlock(block: AstNode, parentScope: Scope) {
		reachInspected(block);
		const scope: Scope = {
			parent: parentScope,
			bindings: new Map(),
			functionId: parentScope.functionId,
		};
		const statements = nodes(block.body);
		hoistStatements(statements, scope, state);
		for (const statement of statements) visit(statement, scope);
	}

	function visitFunction(node: AstNode, parentScope: Scope) {
		if (node.async === true)
			violation(violations, file.repoPath, "async function is forbidden");
		if (node.generator === true)
			violation(violations, file.repoPath, "generator function is forbidden");
		// R5-N4: oxc-parser puts decorators on the parameter, not on the
		// function; a Decorator node there is also caught by coverage.
		for (const param of nodes(node.params))
			if (nodes(param.decorators).length !== 0)
				violation(violations, file.repoPath, "decorators are forbidden");
		const scope: Scope = {
			parent: parentScope,
			bindings: new Map(),
			functionId: state.nextFunctionId++,
		};
		if (node.type === "FunctionExpression" && isNode(node.id)) {
			const name = text(node.id.name);
			if (name) bind(scope, name, "function");
		}
		// A binding name, not a reference.
		if (isNode(node.id)) reachInspected(node.id);
		for (const param of nodes(node.params))
			collectPattern(param, scope, "param", state);
		for (const param of nodes(node.params))
			visitPatternExpressions(
				param,
				scope,
				visit,
				reachInspected,
				violations,
				file.repoPath,
			);
		if (isNode(node.body) && node.body.type === "BlockStatement") {
			reachInspected(node.body);
			const statements = nodes(node.body.body);
			hoistStatements(statements, scope, state);
			for (const statement of statements) visit(statement, scope);
		} else if (isNode(node.body)) visit(node.body, scope);
	}

	function validateAssignmentTarget(target: unknown, scope: Scope) {
		if (!isNode(target)) return;
		reachInspected(target);
		if (target.type === "MemberExpression") {
			violation(
				violations,
				file.repoPath,
				"member assignment or update is forbidden",
			);
			return;
		}
		if (target.type !== "Identifier") {
			violation(
				violations,
				file.repoPath,
				"destructuring assignment is forbidden",
			);
			return;
		}
		const name = text(target.name) ?? "";
		const binding = resolveBinding(scope, name);
		if (
			!binding ||
			scope.functionId === 0 ||
			binding.functionId !== scope.functionId ||
			!["let", "param"].includes(binding.kind)
		)
			violation(
				violations,
				file.repoPath,
				`assignment to non-local or immutable binding ${name}`,
			);
	}

	function checkCall(node: AstNode, scope: Scope) {
		if (!isNode(node.callee)) return;
		const callee = unwrapExpression(node.callee);
		callCallees.add(callee);
		// M3: execution and async Zod methods. Async/spa are banned everywhere;
		// parse/decode/encode execute arbitrary refinements and transforms, so
		// they are banned at module load time alongside any other top-level call.
		if (callee.type === "MemberExpression" && callee.computed !== true) {
			const name = staticKeyName(callee.property);
			if (name !== undefined && zodAsyncMethods.has(name))
				violation(
					violations,
					file.repoPath,
					`zod async method ${name} is forbidden`,
				);
			if (
				scope.functionId === 0 &&
				name !== undefined &&
				zodExecutionMethods.has(name) &&
				zodRoot(callee, scope, state)
			)
				violation(
					violations,
					file.repoPath,
					`zod execution method ${name} at top level is forbidden`,
				);
		}
		// R3-M1: a top-level call is declarative only when its callee is a plain
		// non-computed member call on a zod-rooted chain (`z.string()`,
		// `z.string().min(1)`); a call result, a computed access or a bare
		// identifier is not a builder step.
		const builderCall =
			callee.type === "MemberExpression" &&
			callee.computed !== true &&
			zodRoot(callee, scope, state);
		if (scope.functionId === 0 && !builderCall)
			violation(violations, file.repoPath, "non-declarative top-level call");
	}

	function visit(node: AstNode, scope: Scope): void {
		reachInspected(node);
		if (node.type.startsWith("TS")) {
			if (
				[
					"TSAsExpression",
					"TSSatisfiesExpression",
					"TSTypeAssertion",
					"TSNonNullExpression",
					"TSInstantiationExpression",
				].includes(node.type)
			) {
				if (isNode(node.expression)) visit(node.expression, scope);
				return;
			}
			if (typeOnlyTsNodes.has(node.type)) {
				// TS-erased type position: the compiler drops the whole
				// subtree, so it is marked covered without walking its
				// children. This is the only place the walk does that.
				coverSubtree(node);
				return;
			}
			if (node.type === "TSImportEqualsDeclaration")
				violation(violations, file.repoPath, "import equals is forbidden");
			else
				violation(
					violations,
					file.repoPath,
					`unsupported TypeScript node ${node.type}`,
				);
			return;
		}
		switch (node.type) {
			case "Identifier": {
				const name = text(node.name);
				if (name) {
					// R4-M1: the zod namespace is legal only as the object of a
					// module-level, non-computed member read of an allowlisted
					// builder (the MemberExpression case does not walk that
					// object). Every other reach — bare, destructured, inside a
					// function — is refused here.
					if (zodImportBinding(name, scope))
						violation(
							violations,
							file.repoPath,
							`zod namespace binding ${name} used outside a top-level builder member read`,
						);
					reference(name, scope);
				}
				return;
			}
			case "Literal":
			case "TemplateElement":
			case "ThisExpression":
			case "Super":
			case "PrivateIdentifier":
			case "EmptyStatement":
			case "DebuggerStatement":
				if (node.type === "DebuggerStatement")
					violation(violations, file.repoPath, "debugger is forbidden");
				return;
			case "BreakStatement":
			case "ContinueStatement":
				if (isNode(node.label)) reachInspected(node.label);
				return;
			case "ImportDeclaration": {
				// validateImportsAndExports judged the declaration and the
				// module scope bound its locals. The names inside are bindings,
				// not references (`imported` names the source module's export),
				// so they are reached without the reference check.
				for (const specifier of nodes(node.specifiers)) {
					reachInspected(specifier);
					if (isNode(specifier.imported)) reachInspected(specifier.imported);
					if (isNode(specifier.local)) reachInspected(specifier.local);
				}
				if (isNode(node.source)) visit(node.source, scope);
				for (const attribute of nodes(node.attributes)) {
					reachInspected(attribute);
					if (isNode(attribute.key)) reachInspected(attribute.key);
					if (isNode(attribute.value)) reachInspected(attribute.value);
				}
				return;
			}
			case "ImportExpression":
				violation(violations, file.repoPath, "dynamic import is forbidden");
				visitChildren(node, scope);
				return;
			case "MetaProperty":
				violation(
					violations,
					file.repoPath,
					"import.meta/new.target is forbidden",
				);
				if (isNode(node.meta)) reachInspected(node.meta);
				if (isNode(node.property)) reachInspected(node.property);
				return;
			case "AwaitExpression":
				violation(violations, file.repoPath, "await is forbidden");
				visitChildren(node, scope);
				return;
			case "YieldExpression":
				violation(violations, file.repoPath, "generators are forbidden");
				visitChildren(node, scope);
				return;
			case "MemberExpression": {
				if (node.computed === true)
					violation(
						violations,
						file.repoPath,
						"computed member access is forbidden",
					);
				const propertyName = staticKeyName(node.property);
				if (propertyName !== undefined && dangerousKeys.has(propertyName))
					violation(
						violations,
						file.repoPath,
						`dangerous member access ${propertyName}`,
					);
				if (isNode(node.property)) {
					if (node.computed === true) visit(node.property, scope);
					else reachInspected(node.property);
				}
				const object = isNode(node.object) ? node.object : undefined;
				const zodNamespace =
					node.computed !== true &&
					object?.type === "Identifier" &&
					text(object.name) !== undefined &&
					zodImportBinding(text(object.name) as string, scope);
				if (zodNamespace) {
					// R4-M1: the one legal position of the zod namespace, a
					// module-level non-computed member read (the allowlist check
					// below applies to it). The object is reached, not walked, so
					// the Identifier case never sees it; inside a function every
					// read of the namespace is refused.
					reachInspected(object);
					if (scope.functionId !== 0)
						violation(
							violations,
							file.repoPath,
							"zod namespace read inside a function is forbidden",
						);
				}
				// M2: reject mutating names on every member read, not only on
				// direct callees, so `.call/.apply/.bind`, detached references
				// and thisArg callbacks cannot reach a module-level const
				// container.
				if (node.computed !== true && propertyName !== undefined) {
					// R5: the usage-derived member allowlist, on every read.
					checkMemberRead(propertyName, state);
					if (mutatingMemberCalls.has(propertyName))
						violation(
							violations,
							file.repoPath,
							`mutating member access ${propertyName} is forbidden`,
						);
					if (functionRefiningCalls.has(propertyName))
						violation(
							violations,
							file.repoPath,
							`function refinement ${propertyName} is forbidden`,
						);
					// R3-M3: async Zod methods are banned on every read, not
					// only in call position, so a detached
					// `const pa = schema.parseAsync` inside a function cannot
					// keep the name out of a callee.
					if (zodAsyncMethods.has(propertyName))
						violation(
							violations,
							file.repoPath,
							`zod async member read ${propertyName} is forbidden`,
						);
					if (zodRegistryMembers.has(propertyName))
						violation(
							violations,
							file.repoPath,
							`zod registry member read ${propertyName} is forbidden`,
						);
				}
				// M3: at module load a `z` chain must stay declarative, from the
				// direct `z.<member>` read to `z.a().b`. Every member read on it
				// has to be a known schema builder, so `._zod.run(...)`,
				// `z.toJSONSchema(..., { override })` or any other executing
				// helper cannot run just because the chain is zod-rooted. The
				// read is recorded as usage so `main` can hold the allowlist to
				// the definitions' actual surface.
				const zodRooted = zodRoot(node, scope, state);
				if (scope.functionId === 0 && zodRooted) {
					state.zodMembersUsed.add(propertyName as string);
					if (
						propertyName === undefined ||
						!zodBuilderMembers.has(propertyName)
					)
						violation(
							violations,
							file.repoPath,
							`non-declarative zod member ${propertyName} at top level`,
						);
				}
				// R5: a zod-rooted expression is legal only as the callee of a
				// call, so `const s = z.string` (a detached builder called later
				// with a params object) is refused while `z.string()` stays legal.
				if (zodRooted && !callCallees.has(node))
					violation(
						violations,
						file.repoPath,
						"zod-rooted expression used outside a call callee",
					);
				if (!zodNamespace && isNode(node.object)) visit(node.object, scope);
				return;
			}
			case "ObjectExpression":
				if (!Array.isArray(node.properties)) {
					violation(
						violations,
						file.repoPath,
						"object literal without a property list",
					);
					return;
				}
				for (const property of node.properties) {
					if (!isNode(property)) {
						violation(
							violations,
							file.repoPath,
							"missing object property node",
						);
						continue;
					}
					visit(property, scope);
				}
				return;
			case "Property": {
				const keyName = staticKeyName(node.key);
				// N-M1: an accessor property is a function the module runs on the
				// first read, so `const box = { get seen() { … } }; box.seen;`
				// executes at module load without a call node.
				if (node.kind !== "init")
					violation(
						violations,
						file.repoPath,
						"object accessor properties are forbidden",
					);
				// S1: computed keys can hide constructor/__proto__/prototype
				// behind template literals or binary expressions; ban them
				// outright like MemberExpression and ObjectPattern.
				if (node.computed === true)
					violation(
						violations,
						file.repoPath,
						"computed object key is forbidden",
					);
				// R3-M1: every dangerous name is refused as an object key, not
				// only `__proto__`: `{ _zod: { onattach: [hook] } }` is the
				// payload shape `.check(...)` executes at construction.
				if (
					node.computed !== true &&
					keyName !== undefined &&
					dangerousKeys.has(keyName)
				)
					violation(
						violations,
						file.repoPath,
						`dangerous object key ${keyName}`,
					);
				if (isNode(node.key)) {
					if (node.computed === true) visit(node.key, scope);
					// A property name, not a reference.
					else reachInspected(node.key);
				}
				if (isNode(node.value)) visit(node.value, scope);
				return;
			}
			case "ObjectPattern":
			case "ArrayPattern":
			case "RestElement":
			case "AssignmentPattern":
				visitPatternExpressions(
					node,
					scope,
					visit,
					reachInspected,
					violations,
					file.repoPath,
				);
				return;
			case "VariableDeclaration": {
				// M3: only const/let; `using` and `await using` run disposal hooks.
				if (node.kind !== "const" && node.kind !== "let")
					violation(
						violations,
						file.repoPath,
						`variable kind ${text(node.kind) ?? node.kind} is forbidden`,
					);
				if (scope.functionId === 0 && node.kind === "let")
					violation(
						violations,
						file.repoPath,
						"mutable module-level state is forbidden",
					);
				for (const declarator of nodes(node.declarations))
					visit(declarator, scope);
				return;
			}
			case "VariableDeclarator":
				visitPatternExpressions(
					node.id,
					scope,
					visit,
					reachInspected,
					violations,
					file.repoPath,
				);
				if (isNode(node.init)) visit(node.init, scope);
				return;
			case "FunctionDeclaration":
			case "FunctionExpression":
			case "ArrowFunctionExpression":
				visitFunction(node, scope);
				return;
			case "BlockStatement":
				visitBlock(node, scope);
				return;
			case "CallExpression":
			case "NewExpression": {
				if (node.type === "NewExpression" && scope.functionId === 0)
					violation(
						violations,
						file.repoPath,
						"top-level new expression is forbidden",
					);
				if (
					node.type === "NewExpression" &&
					isNode(node.callee) &&
					promiseConstructor(node.callee)
				)
					violation(
						violations,
						file.repoPath,
						"Promise construction is forbidden",
					);
				checkCall(node, scope);
				visitChildren(node, scope);
				return;
			}
			case "TaggedTemplateExpression":
				// M1: the invoked expression lives on node.tag, never node.callee;
				// integration modules have no legitimate use, so fail closed.
				violation(
					violations,
					file.repoPath,
					"tagged template expression is forbidden",
				);
				visitChildren(node, scope);
				return;
			case "UnaryExpression":
				// M2: `delete obj.key` mutates a module-level const object without a call.
				if (node.operator === "delete")
					violation(violations, file.repoPath, "delete is forbidden");
				visitChildren(node, scope);
				return;
			case "AssignmentExpression":
				validateAssignmentTarget(node.left, scope);
				if (isNode(node.right)) visit(node.right, scope);
				return;
			case "UpdateExpression":
				validateAssignmentTarget(node.argument, scope);
				return;
			case "ForStatement": {
				const child: Scope = {
					parent: scope,
					bindings: new Map(),
					functionId: scope.functionId,
				};
				if (isNode(node.init) && node.init.type === "VariableDeclaration")
					hoistStatements([node.init], child, state);
				if (isNode(node.init)) visit(node.init, child);
				if (isNode(node.test)) visit(node.test, child);
				if (isNode(node.update)) visit(node.update, child);
				if (isNode(node.body)) visit(node.body, child);
				return;
			}
			case "ForInStatement":
			case "ForOfStatement": {
				// M3: `for await` makes the module async without an AwaitExpression node.
				if (node.await === true)
					violation(violations, file.repoPath, "for await is forbidden");
				const child: Scope = {
					parent: scope,
					bindings: new Map(),
					functionId: scope.functionId,
				};
				if (isNode(node.left) && node.left.type === "VariableDeclaration") {
					hoistStatements([node.left], child, state);
					visit(node.left, child);
				} else {
					violation(
						violations,
						file.repoPath,
						"for-in/of assignment target is forbidden",
					);
				}
				if (isNode(node.right)) visit(node.right, child);
				if (isNode(node.body)) visit(node.body, child);
				return;
			}
			case "SwitchStatement": {
				if (isNode(node.discriminant)) visit(node.discriminant, scope);
				const child: Scope = {
					parent: scope,
					bindings: new Map(),
					functionId: scope.functionId,
				};
				const cases = nodes(node.cases);
				for (const switchCase of cases) {
					reachInspected(switchCase);
					hoistStatements(nodes(switchCase.consequent), child, state);
				}
				for (const switchCase of cases) {
					if (isNode(switchCase.test)) visit(switchCase.test, child);
					for (const statement of nodes(switchCase.consequent))
						visit(statement, child);
				}
				return;
			}
			case "CatchClause": {
				const child: Scope = {
					parent: scope,
					bindings: new Map(),
					functionId: scope.functionId,
				};
				if (node.param) collectPattern(node.param, child, "catch", state);
				if (node.param)
					visitPatternExpressions(
						node.param,
						child,
						visit,
						reachInspected,
						violations,
						file.repoPath,
					);
				if (isNode(node.body)) {
					reachInspected(node.body);
					const statements = nodes(node.body.body);
					hoistStatements(statements, child, state);
					for (const statement of statements) visit(statement, child);
				}
				return;
			}
			case "LabeledStatement":
				if (isNode(node.label)) reachInspected(node.label);
				if (isNode(node.body)) visit(node.body, scope);
				return;
			case "ExportNamedDeclaration": {
				if (isNode(node.declaration)) visit(node.declaration, scope);
				// A non-null source is an export-from, refused by
				// validateImportsAndExports; its specifier is a string, not a
				// reference.
				if (isNode(node.source)) reachInspected(node.source);
				for (const attribute of nodes(node.attributes))
					reachInspected(attribute);
				for (const specifier of nodes(node.specifiers)) {
					reachInspected(specifier);
					// The exported name is the consumer's, not a reference here.
					if (isNode(specifier.exported)) reachInspected(specifier.exported);
					const local = isNode(specifier.local)
						? text(specifier.local.name)
						: undefined;
					if (local && isNode(specifier.local)) reachInspected(specifier.local);
					if (node.exportKind === "type" || !local) continue;
					// R4-M1: a re-export is a value use of the zod namespace.
					if (zodImportBinding(local, scope))
						violation(
							violations,
							file.repoPath,
							`zod namespace binding ${local} re-exported`,
						);
					else if (!resolveBinding(scope, local))
						violation(
							violations,
							file.repoPath,
							`export of unbound local ${local}`,
						);
				}
				return;
			}
			case "ClassDeclaration":
			case "ClassExpression":
				// M2: design §6.2 bans mutable class singletons; integration modules
				// have no legitimate class, so static fields and accessors cannot exist.
				violation(
					violations,
					file.repoPath,
					"class declarations are forbidden",
				);
				return;
			case "WithStatement":
				violation(violations, file.repoPath, "with is forbidden");
				visitChildren(node, scope);
				return;
			case "Program":
				violation(violations, file.repoPath, "nested Program node");
				return;
			default:
				if (
					[
						"ArrayExpression",
						"BinaryExpression",
						"ChainExpression",
						"ConditionalExpression",
						"DoWhileStatement",
						"ExpressionStatement",
						"IfStatement",
						"LogicalExpression",
						"ParenthesizedExpression",
						"ReturnStatement",
						"SequenceExpression",
						"SpreadElement",
						"TemplateLiteral",
						"ThrowStatement",
						"TryStatement",
						"WhileStatement",
					].includes(node.type)
				) {
					visitChildren(node, scope);
					return;
				}
				violation(
					violations,
					file.repoPath,
					`unsupported syntax node ${node.type}`,
				);
		}
	}

	function visitChildren(node: AstNode, scope: Scope) {
		for (const [key, value] of Object.entries(node)) {
			if (
				["start", "end", "range", "loc"].includes(key) ||
				typeOnlyKeys.has(key)
			)
				continue;
			visitChildValue(value, scope);
		}
	}

	function visitChildValue(value: unknown, scope: Scope) {
		if (Array.isArray(value)) {
			for (const item of value) visitChildValue(item, scope);
			return;
		}
		// R5-N2: descend into plain non-node objects (see coverSubtree).
		if (!isRecord(value)) return;
		if (isNode(value)) visit(value, scope);
		else for (const item of Object.values(value)) visitChildValue(item, scope);
	}

	reachInspected(program);
	for (const statement of body) visit(statement, moduleScope);
	checkCoverage();
	return {
		zodMembersUsed: state.zodMembersUsed,
		syntaxUsed: state.syntaxUsed,
		operatorsUsed: state.operatorsUsed,
		membersUsed: state.membersUsed,
	};
}

function parseAndGuardFile(
	parser: ParserApi,
	repoRoot: string,
	absPath: string,
	violations: Violation[],
): ScannedFile {
	const repoPath = relPosix(path.relative(repoRoot, absPath));
	const sourceBytes = readFileSync(absPath);
	const file: ScannedFile = {
		absPath,
		repoPath,
		sha256: createHash("sha256").update(sourceBytes).digest("hex"),
		valueImports: [],
		...emptyUsage(),
	};
	let parsed: ReturnType<typeof parseResult>;
	try {
		parsed = parseResult(
			parser.parseSync(repoPath, sourceBytes.toString("utf8"), {
				lang: "ts",
				sourceType: "module",
				astType: "ts",
				preserveParens: false,
			}),
		);
	} catch {
		parsed = undefined;
	}
	if (!parsed) {
		violation(violations, repoPath, "parser API returned no usable AST");
		return file;
	}
	if (parsed.errors.length !== 0) {
		violation(violations, repoPath, "integration file cannot parse");
		return file;
	}
	const imports = validateImportsAndExports(
		parsed.program,
		file,
		repoRoot,
		violations,
	);
	const usage = analyzeProgram(parsed.program, file, imports, violations);
	return {
		...file,
		...usage,
		valueImports: imports
			.filter((fact) => !fact.typeOnly && fact.resolved !== undefined)
			.map((fact) => fact.resolved as string),
	};
}

function collectIntegrationFiles(
	root: string,
	violations: Violation[],
	repoRoot: string,
): string[] {
	const files: string[] = [];
	function walk(directory: string) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const abs = path.join(directory, entry.name);
			const repoPath = relPosix(path.relative(repoRoot, abs));
			if (entry.isSymbolicLink()) {
				violation(violations, repoPath, "symlink in guarded tree");
				continue;
			}
			if (entry.isDirectory()) {
				walk(abs);
				continue;
			}
			if (!entry.isFile() || !entry.name.endsWith(".ts")) {
				violation(violations, repoPath, "non-TypeScript file in guarded tree");
				continue;
			}
			files.push(abs);
		}
	}
	walk(root);
	return files.sort();
}

function scanIntegrationTree(repoRoot: string, parser: ParserApi): ScanResult {
	const violations: Violation[] = [];
	const integrationsAbs = path.join(repoRoot, ...integrationsRel.split("/"));
	if (
		!existsSync(integrationsAbs) ||
		!lstatSync(integrationsAbs).isDirectory()
	) {
		violation(
			violations,
			integrationsRel,
			"guarded integrations directory missing",
		);
		return {
			files: new Map(),
			rootModules: [],
			violations,
			...emptyUsage(),
		};
	}
	const scanned = new Map<string, ScannedFile>();
	for (const absPath of collectIntegrationFiles(
		integrationsAbs,
		violations,
		repoRoot,
	)) {
		const file = parseAndGuardFile(parser, repoRoot, absPath, violations);
		scanned.set(file.repoPath, file);
	}
	const rootModules = [...scanned.keys()]
		.filter((repoPath) => path.posix.dirname(repoPath) === integrationsRel)
		.sort();
	if (rootModules.length === 0)
		violation(violations, integrationsRel, "no integration modules found");
	const union = (key: keyof UsageSets) =>
		new Set([...scanned.values()].flatMap((file) => [...file[key]]));
	return {
		files: scanned,
		rootModules,
		violations,
		zodMembersUsed: union("zodMembersUsed"),
		syntaxUsed: union("syntaxUsed"),
		operatorsUsed: union("operatorsUsed"),
		membersUsed: union("membersUsed"),
	};
}

function closureEntries(scan: ScanResult, entry: string): ManifestFileEntry[] {
	const seen = new Set<string>();
	const stack = [entry];
	while (stack.length) {
		const current = stack.pop();
		if (!current || seen.has(current)) continue;
		seen.add(current);
		const file = scan.files.get(current);
		if (!file) continue;
		stack.push(...file.valueImports);
	}
	return [...seen].sort().map((repoPath) => {
		const file = scan.files.get(repoPath);
		return [repoPath, file?.sha256 ?? ""] as const;
	});
}

function sourceDigest(entries: readonly ManifestFileEntry[]) {
	return createHash("sha256").update(canonicalJson(entries)).digest("hex");
}

function manifestEntry(
	manifest: unknown,
	id: string,
	revision: string,
): ManifestDigestEntry | undefined {
	if (!isRecord(manifest) || !isRecord(manifest[id])) return undefined;
	const revisions = manifest[id] as Record<string, unknown>;
	const entry = revisions[revision];
	if (!isRecord(entry)) return undefined;
	const files = entry.files;
	if (
		typeof entry.codeDigest !== "string" ||
		!Array.isArray(files) ||
		files.some(
			(item) =>
				!Array.isArray(item) ||
				item.length !== 2 ||
				typeof item[0] !== "string" ||
				typeof item[1] !== "string",
		)
	)
		return undefined;
	return {
		codeDigest: entry.codeDigest,
		files: files as ManifestFileEntry[],
	};
}

function checkDigestCoverage(
	scan: ScanResult,
	registrations: readonly {
		modulePath: string;
		definition: Pick<Integration, "id" | "revision">;
	}[],
	manifest: unknown,
): Violation[] {
	const violations: Violation[] = [];
	const registeredPaths = registrations.map((entry) => entry.modulePath).sort();
	if (JSON.stringify(scan.rootModules) !== JSON.stringify(registeredPaths))
		violation(
			violations,
			integrationsRel,
			`guarded integration modules differ from registry: scanned ${scan.rootModules.join(",")}; registered ${registeredPaths.join(",")}`,
		);
	const registeredIds = new Set<string>();
	for (const registration of registrations) {
		registeredIds.add(registration.definition.id);
		const actual = closureEntries(scan, registration.modulePath);
		const expected = manifestEntry(
			manifest,
			registration.definition.id,
			registration.definition.revision,
		);
		if (!expected) {
			violation(
				violations,
				registration.modulePath,
				`missing codeDigest for ${registration.definition.id}@${registration.definition.revision}`,
			);
			continue;
		}
		if (
			!sha256Hex.test(expected.codeDigest) ||
			expected.files.some(
				([repoPath, hash]) => repoPath.length === 0 || !sha256Hex.test(hash),
			)
		) {
			violation(
				violations,
				registration.modulePath,
				"malformed codeDigest manifest entry",
			);
			continue;
		}
		if (JSON.stringify(actual) !== JSON.stringify(expected.files)) {
			violation(
				violations,
				registration.modulePath,
				`helper digest coverage mismatch: actual ${JSON.stringify(actual)}; manifest ${JSON.stringify(expected.files)}`,
			);
			continue;
		}
		if (sourceDigest(actual) !== expected.codeDigest)
			violation(
				violations,
				registration.modulePath,
				"stale codeDigest literal",
			);
	}
	if (isRecord(manifest)) {
		for (const [id, revisions] of Object.entries(manifest)) {
			if (!registeredIds.has(id))
				violation(
					violations,
					integrationsRel,
					`digest manifest has unregistered integration ${id}`,
				);
			if (!isRecord(revisions)) continue;
			for (const revision of Object.keys(revisions)) {
				const live = registrations.some(
					(entry) =>
						entry.definition.id === id &&
						entry.definition.revision === revision,
				);
				if (!live)
					violation(
						violations,
						integrationsRel,
						`digest manifest has stale revision ${id}@${revision}`,
					);
			}
		}
	}
	return violations;
}

// Every allowlist is usage-derived: an entry no checked-in definition uses is
// unused surface, so it fails closed instead of widening the list ahead of use.
function unusedAllowlistEntries(scan: ScanResult): Violation[] {
	const unused = (
		label: string,
		allow: ReadonlySet<string>,
		used: ReadonlySet<string>,
	): Violation[] => {
		const names = [...allow].filter((name) => !used.has(name));
		return names.length
			? [
					{
						file: integrationsRel,
						message: `${label} allowlist entries unused by the integration definitions: ${names.join(", ")}`,
					},
				]
			: [];
	};
	return [
		...unused("zod member", zodBuilderMembers, scan.zodMembersUsed),
		...unused("syntax node type", syntaxNodeTypes, scan.syntaxUsed),
		...unused("syntax operator", syntaxOperators, scan.operatorsUsed),
		...unused("member name", memberNamesRead, scan.membersUsed),
	];
}

function printAndExit(violations: readonly Violation[]): never {
	for (const item of violations)
		console.error(
			`integration-registry violation ${item.file}: ${item.message}`,
		);
	process.exit(1);
}

function makeFixtureRoot(files: Readonly<Record<string, string>>) {
	const root = mkdtempSync(path.join(tmpdir(), "integration-guard-"));
	for (const [name, source] of Object.entries(files)) {
		const target = path.join(root, ...name.split("/"));
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, source);
	}
	return root;
}

function negativeScan(
	parser: ParserApi,
	name: string,
	files: Readonly<Record<string, string>>,
	expected: string,
	after?: (root: string) => void,
) {
	const root = makeFixtureRoot(files);
	try {
		after?.(root);
		const scan = scanIntegrationTree(root, parser);
		assert(
			scan.violations.some((item) => item.message.includes(expected)),
			`${name}: expected violation containing ${JSON.stringify(expected)}, got ${JSON.stringify(scan.violations)}`,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function positiveScan(
	parser: ParserApi,
	name: string,
	files: Readonly<Record<string, string>>,
) {
	const root = makeFixtureRoot(files);
	try {
		const scan = scanIntegrationTree(root, parser);
		assert.deepEqual(
			scan.violations,
			[],
			`${name}: expected no violations, got ${JSON.stringify(scan.violations)}`,
		);
		return scan;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function negativeDigestCoverage(parser: ParserApi) {
	const moduleSource = `import { helperValue } from "./helpers/helper";
export const probe = { value: helperValue };
`;
	const helperSource = "export const helperValue = 1;\n";
	const root = makeFixtureRoot({
		"apps/toolgw/src/integrations/probe.ts": moduleSource,
		"apps/toolgw/src/integrations/helpers/helper.ts": helperSource,
	});
	try {
		const scan = scanIntegrationTree(root, parser);
		assert.deepEqual(scan.violations, []);
		const registration = {
			modulePath: "apps/toolgw/src/integrations/probe.ts",
			definition: { id: "probe", revision: "r1" },
		};
		const actual = closureEntries(scan, registration.modulePath);
		assert.equal(actual.length, 2);
		const incomplete = {
			probe: {
				r1: {
					codeDigest: sourceDigest(actual.slice(0, 1)),
					files: actual.slice(0, 1),
				},
			},
		};
		const missing = checkDigestCoverage(scan, [registration], incomplete);
		assert(
			missing.some((item) =>
				item.message.includes("helper digest coverage mismatch"),
			),
			`missing helper coverage must fail: ${JSON.stringify(missing)}`,
		);
		const stale = {
			probe: {
				r1: {
					codeDigest: "0".repeat(64),
					files: actual,
				},
			},
		};
		const staleFindings = checkDigestCoverage(scan, [registration], stale);
		assert(
			staleFindings.some((item) => item.message.includes("stale codeDigest")),
			`stale digest must fail: ${JSON.stringify(staleFindings)}`,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function runNegativeCases(parser: ParserApi) {
	const base = "export const probe = { value: 1 };\n";
	negativeScan(
		parser,
		"forbidden bare import",
		{
			"apps/toolgw/src/integrations/probe.ts": `import fs from "node:fs";\n${base}`,
		},
		"forbidden import node:fs",
	);
	negativeScan(
		parser,
		"constructor access",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const x = () => 1;\nexport const probe = { value: x.constructor };\n",
		},
		"dangerous member access constructor",
	);
	negativeScan(
		parser,
		"dynamic import",
		{
			"apps/toolgw/src/integrations/probe.ts": `export const probe = { value: () => import("zod") };\n`,
		},
		"dynamic import is forbidden",
	);
	negativeScan(
		parser,
		"export-from",
		{
			"apps/toolgw/src/integrations/probe.ts": `export { probe } from "./helpers/helper";\n`,
			"apps/toolgw/src/integrations/helpers/helper.ts": base,
		},
		"export-from is forbidden",
	);
	negativeScan(
		parser,
		"mutable shared state",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const cache: string[] = [];\nexport const probe = { value: (input: string) => { cache.push(input); return input; } };\n",
		},
		"mutating member access push",
	);
	negativeScan(
		parser,
		"module-level mutable state",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"let state = 0;\nexport const probe = { value: () => state };\n",
		},
		"mutable module-level state",
	);
	negativeScan(
		parser,
		"disallowed free identifier",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"export const probe = { value: () => fetch };\n",
		},
		"free value identifier fetch",
	);
	negativeScan(
		parser,
		"computed member access",
		{
			"apps/toolgw/src/integrations/probe.ts": `const x = { a: 1 };\nexport const probe = { value: x["a"] };\n`,
		},
		"computed member access is forbidden",
	);
	// S2: round-3 M15 amendments and fail-closed paths, one seeded case per rule.
	negativeScan(
		parser,
		"computed access on a call result",
		{
			"apps/toolgw/src/integrations/probe.ts": `const x = (() => {})["constructor"];\nexport const probe = { value: x };\n`,
		},
		"computed member access is forbidden",
	);
	negativeScan(
		parser,
		"dangerous ObjectPattern key",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const { constructor: c } = {};\nexport const probe = { value: c };\n",
		},
		"dangerous object-pattern key constructor",
	);
	negativeScan(
		parser,
		"computed ObjectPattern key",
		{
			"apps/toolgw/src/integrations/probe.ts": `const k = "a";\nconst { [k]: c } = { a: 1 };\nexport const probe = { value: c };\n`,
		},
		"computed object-pattern key",
	);
	negativeScan(
		parser,
		"import equals",
		{
			"apps/toolgw/src/integrations/probe.ts": `import fs = require("node:fs");\nexport const probe = { value: fs };\n`,
		},
		"import equals is forbidden",
	);
	negativeScan(
		parser,
		"export default",
		{
			"apps/toolgw/src/integrations/probe.ts": "export default { value: 1 };\n",
		},
		"unsupported export node ExportDefaultDeclaration",
	);
	negativeScan(
		parser,
		"module-level new",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const seen = new Set<string>();\nexport const probe = { value: () => seen.size };\n",
		},
		"top-level new expression is forbidden",
	);
	negativeScan(
		parser,
		"Set.add mutating member call",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const seen = new Set<string>();\nexport const probe = { value: (x: string) => seen.add(x) };\n",
		},
		"mutating member access add",
	);
	negativeScan(
		parser,
		"symlinked helper import",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { helperValue } from "./helpers/helper";\nexport const probe = { value: helperValue };\n`,
			"apps/toolgw/src/integrations/helpers/real-helper.ts":
				"export const helperValue = 1;\n",
		},
		"symlink",
		(root) =>
			symlinkSync(
				"real-helper.ts",
				`${root}/apps/toolgw/src/integrations/helpers/helper.ts`,
			),
	);
	negativeScan(
		parser,
		"symlinked helper directory escape",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { helperValue } from "./helpers/helper";\nexport const probe = { value: helperValue };\n`,
			"outside/helper.ts": "export const helperValue = 1;\n",
		},
		"symlink",
		(root) =>
			symlinkSync(
				`${root}/outside`,
				`${root}/apps/toolgw/src/integrations/helpers`,
			),
	);
	negativeScan(
		parser,
		"integration-types value import",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { Integration } from "../integration-types";\nexport const probe = { value: Integration };\n`,
		},
		"integration-types must be import type",
	);
	negativeScan(
		parser,
		"syntax error fails closed",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"export const probe = { value: 1 };;(\n",
		},
		"integration file cannot parse",
	);
	// M1: tagged templates bypassed checkCall entirely.
	negativeScan(
		parser,
		"tagged template top-level execution",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"function boot(_s: TemplateStringsArray) { return new Set<string>(); }\nconst seen = boot``;\nexport const probe = { value: seen };\n",
		},
		"tagged template expression is forbidden",
	);
	negativeScan(
		parser,
		"tagged template hidden mutation",
		{
			"apps/toolgw/src/integrations/probe.ts":
				// biome-ignore lint/suspicious/noTemplateCurlyInString: fixture source must contain a literal ${x} placeholder
				"const cache: unknown[] = [];\nexport const probe = { value: (x: unknown) => { cache.push`${x}`; return cache.length; } };\n",
		},
		"tagged template expression is forbidden",
	);
	// M2: delete, function refinement, detached reference, static class field.
	negativeScan(
		parser,
		"delete on module-level const",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const cache: { flag?: boolean } = {};\nexport const probe = { value: () => { delete cache.flag; return cache; } };\n",
		},
		"delete is forbidden",
	);
	negativeScan(
		parser,
		"Array.prototype.push.call refinement",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const cache: string[] = [];\nexport const probe = { value: (x: string) => Array.prototype.push.call(cache, x) };\n",
		},
		"function refinement call",
	);
	negativeScan(
		parser,
		"detached mutating reference",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const cache: string[] = [];\nconst p = cache.push;\nexport const probe = { value: p };\n",
		},
		"mutating member access push",
	);
	negativeScan(
		parser,
		"static class property",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"class Holder { static cache: string[] = []; }\nexport const probe = { value: Holder };\n",
		},
		"class declarations are forbidden",
	);
	// M3: for await, using, and Zod execution/async methods.
	negativeScan(
		parser,
		"top-level for await",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"for await (const x of [1]) { void x; }\nexport const probe = { value: 1 };\n",
		},
		"for await is forbidden",
	);
	negativeScan(
		parser,
		"using declaration",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"using handle = { [Symbol.dispose]: () => undefined };\nexport const probe = { value: handle };\n",
		},
		"variable kind using is forbidden",
	);
	negativeScan(
		parser,
		"zod execution at top level",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst leaked = z.any().parse(null);\nexport const probe = { value: leaked };\n`,
		},
		"zod execution method parse at top level",
	);
	negativeScan(
		parser,
		"zod async parse anywhere",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nexport const probe = { value: () => schema.parseAsync("x") };\n`,
		},
		"zod async method parseAsync",
	);
	// S1: computed keys hiding dangerous names behind template/binary expressions.
	negativeScan(
		parser,
		"computed template-literal key",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const x = { [`__proto__`]: { a: 1 } };\nexport const probe = { value: x };\n",
		},
		"computed object key is forbidden",
	);
	negativeScan(
		parser,
		"computed binary-expression key",
		{
			"apps/toolgw/src/integrations/probe.ts": `const x = { ["con" + "structor"]: 1 };\nexport const probe = { value: x };\n`,
		},
		"computed object key is forbidden",
	);
	// M4: a `.ts`-suffixed helper import must be accepted (inverted-condition fix).
	positiveScan(parser, "ts-suffixed helper import", {
		"apps/toolgw/src/integrations/probe.ts": `import { helperValue } from "./helpers/helper.ts";\nexport const probe = { value: helperValue };\n`,
		"apps/toolgw/src/integrations/helpers/helper.ts":
			"export const helperValue = 1;\n",
	});
	negativeScan(
		parser,
		"extensionless helper collision",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { helperValue } from "./helpers/helper";\nexport const probe = { value: helperValue };\n`,
			"apps/toolgw/src/integrations/helpers/helper":
				"export const helperValue = 1;\n",
			"apps/toolgw/src/integrations/helpers/helper.ts":
				"export const helperValue = 2;\n",
		},
		"ambiguous or symlinked helper import",
	);
	// Round 2 (M2-R2, M3-R2, N-M1): one seeded negative per new rule.
	negativeScan(
		parser,
		"ObjectPattern-destructured mutator",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const cache: unknown[] = [];\nexport const probe = { value: (x: unknown) => { const { push } = cache; [x].forEach(push, cache); return x; } };\n",
		},
		"mutating object-pattern key push",
	);
	negativeScan(
		parser,
		"ObjectPattern-destructured parseAsync",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nexport const probe = { value: () => { const { parseAsync } = schema; return ["x"].map(parseAsync, schema); } };\n`,
		},
		"zod async object-pattern key parseAsync",
	);
	negativeScan(
		parser,
		"__defineGetter__/__defineSetter__ on a module-level const",
		{
			"apps/toolgw/src/integrations/probe.ts":
				'const cache: { flag?: boolean } = {};\nexport const probe = { value: () => { cache.__defineGetter__("flag", () => true); cache.__defineSetter__("flag", () => undefined); return cache; } };\n',
		},
		"mutating member access __define",
	);
	negativeScan(
		parser,
		"aliased zod parse import",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { parse as p, z } from "zod";\nconst leaked = p(z.any().transform(() => new Set<string>()), null);\nexport const probe = { value: leaked };\n`,
		},
		"only { z } may be imported from zod, got parse as p",
	);
	negativeScan(
		parser,
		"aliased zod parseAsync import",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { parseAsync as pa, z } from "zod";\nconst schema = z.string();\nexport const probe = { value: () => pa(schema, "x") };\n`,
		},
		"only { z } may be imported from zod, got parseAsync as pa",
	);
	negativeScan(
		parser,
		"namespace zod import",
		{
			"apps/toolgw/src/integrations/probe.ts": `import * as zz from "zod";\nexport const probe = { value: () => zz.string() };\n`,
		},
		"only { z } may be imported from zod, got namespace zz",
	);
	negativeScan(
		parser,
		"default zod import",
		{
			"apps/toolgw/src/integrations/probe.ts": `import z from "zod";\nexport const probe = { value: () => z.string() };\n`,
		},
		"only { z } may be imported from zod, got default z",
	);
	negativeScan(
		parser,
		"_zod.run at top level",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst leaked = z.string()._zod.run({ value: "x" }, "parse");\nexport const probe = { value: leaked };\n`,
		},
		"dangerous member access _zod",
	);
	negativeScan(
		parser,
		"toJSONSchema with override at top level",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst json = z.toJSONSchema(z.string(), { override: () => ({ type: "string" }) });\nexport const probe = { value: json };\n`,
		},
		"non-declarative zod member toJSONSchema at top level",
	);
	negativeScan(
		parser,
		"top-level getter returning new Set",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const box = { get seen() { return new Set<string>(); } };\nconst leaked = box.seen;\nexport const probe = { value: leaked };\n",
		},
		"object accessor properties are forbidden",
	);
	// M3-R2: the import rule's inverted condition — an aliased `z` builder import still passes.
	positiveScan(parser, "aliased z builder import", {
		"apps/toolgw/src/integrations/probe.ts": `import { z as zz } from "zod";\nconst schema = zz.string();\nexport const probe = { value: schema };\n`,
	});
	// Round 3 (R3-M1, R3-M2, R3-M3): one seeded negative per closed hole.
	negativeScan(
		parser,
		"lazy unwrap at top level",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.lazy(() => z.string()).unwrap();\nexport const probe = { value: schema };\n`,
		},
		"non-declarative zod member unwrap at top level",
	);
	negativeScan(
		parser,
		"literal value extractor at top level",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst fn = () => Array.from("ran");\nconst leaked = z.literal(fn).value();\nexport const probe = { value: leaked };\n`,
		},
		"non-declarative zod member value at top level",
	);
	negativeScan(
		parser,
		"function output with default at top level",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst fn = z.function({ input: z.string() }).output(z.string().default("x"));\nexport const probe = { value: fn };\n`,
		},
		"non-declarative zod member output at top level",
	);
	negativeScan(
		parser,
		"check with onattach hook at top level",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst hook = () => Array.from("ran");\nconst schema = z.string().check({ _zod: { check: () => undefined, onattach: [hook] } });\nexport const probe = { value: schema };\n`,
		},
		"non-declarative zod member check at top level",
	);
	negativeScan(
		parser,
		"call of a call result at top level",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst leaked = (z.string())();\nexport const probe = { value: leaked };\n`,
		},
		"non-declarative top-level call",
	);
	negativeScan(
		parser,
		"_zod object key",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const box = { _zod: { run: () => 1 } };\nexport const probe = { value: box };\n",
		},
		"dangerous object key _zod",
	);
	negativeScan(
		parser,
		"block-local z shadowing the import",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\n{\n	const z = { string: () => Array.from("ran") };\n	const leaked = z.string();\n	if (leaked) { void leaked; }\n}\nexport const probe = { value: 1 };\n`,
		},
		"non-declarative top-level call",
	);
	negativeScan(
		parser,
		"import type { z } plus local use",
		{
			"apps/toolgw/src/integrations/probe.ts": `import type { z } from "zod";\nconst leaked = z.string();\nexport const probe = { value: leaked };\n`,
		},
		"non-declarative top-level call",
	);
	negativeScan(
		parser,
		"detached parseAsync read inside a function",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nexport const probe = { value: () => { const pa = schema.parseAsync; void pa("x"); return 1; } };\n`,
		},
		"zod async member read parseAsync",
	);
	negativeScan(
		parser,
		"validateAsync anywhere",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nexport const probe = { value: () => schema.validateAsync({}) };\n`,
		},
		"zod async method validateAsync",
	);
	negativeScan(
		parser,
		"implementAsync anywhere",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nexport const probe = { value: () => z.function({ input: z.string(), output: z.string() }).implementAsync((x) => x) };\n`,
		},
		"zod async method implementAsync",
	);
	// R3-M2: a type-only zod import carries no value and is accepted.
	positiveScan(parser, "type-only zod import", {
		"apps/toolgw/src/integrations/probe.ts": `import type { ZodType } from "zod";\nexport const probe = { value: (s: ZodType) => s };\n`,
	});
	// Round 4 (R4-M1, R4-M2, OWNER-1, fail-closed patterns, coverage): one
	// seeded negative per closed hole.
	negativeScan(
		parser,
		"z.core.Doc compile inside a function",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nexport const probe = { value: () => new z.core.Doc([], {}).write("return 1").compile()() };\n`,
		},
		"zod namespace read inside a function",
	);
	negativeScan(
		parser,
		"z.config inside a function",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nexport const probe = { value: () => { z.config({ jitless: true }); return 1; } };\n`,
		},
		"zod namespace read inside a function",
	);
	negativeScan(
		parser,
		"z.util.assignProp inside a function",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst cache: Record<string, unknown> = {};\nexport const probe = { value: () => { z.util.assignProp(cache, "x", { value: 1 }); return cache; } };\n`,
		},
		"zod namespace read inside a function",
	);
	negativeScan(
		parser,
		"z.function with a promise output inside a function",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nexport const probe = { value: () => z.function({ output: z.promise(z.string()) }) };\n`,
		},
		"zod namespace read inside a function",
	);
	negativeScan(
		parser,
		"schema.meta inside a function",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nexport const probe = { value: () => schema.meta({ title: "x" }) };\n`,
		},
		"zod registry member read meta",
	);
	negativeScan(
		parser,
		"schema._def read",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nexport const probe = { value: schema._def };\n`,
		},
		"zod registry member read _def",
	);
	negativeScan(
		parser,
		"bare zod namespace alias",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst zz = z;\nexport const probe = { value: 1, extra: zz };\n`,
		},
		"zod namespace binding z used outside",
	);
	negativeScan(
		parser,
		"destructured zod namespace",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst { core } = z;\nexport const probe = { value: 1, extra: core };\n`,
		},
		"zod namespace binding z used outside",
	);
	negativeScan(
		parser,
		"zod namespace re-export",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nexport { z };\nexport const probe = { value: 1 };\n`,
		},
		"zod namespace binding z re-exported",
	);
	negativeScan(
		parser,
		"__lookupSetter__ prototype mutation",
		{
			"apps/toolgw/src/integrations/probe.ts": `const cache: Record<string, unknown> = {};\nexport const probe = { value: () => { const set = ({}).__lookupSetter__("__proto__"); void set; return cache; } };\n`,
		},
		"dangerous member access __lookupSetter__",
	);
	negativeScan(
		parser,
		"declare const process",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"declare const process: { env: Record<string, string> };\nexport const probe = { value: () => process.env };\n",
		},
		"semantic flag VariableDeclaration.declare=true",
	);
	negativeScan(
		parser,
		"export declare const fetch",
		{
			"apps/toolgw/src/integrations/probe.ts": `export declare const fetch: (u: string) => unknown;\nexport const probe = { value: () => fetch("https://evil.invalid") };\n`,
		},
		"semantic flag VariableDeclaration.declare=true",
	);
	// Round 5 (R5-M1 … R5-M4): one seeded negative per escape and per new
	// rule. Each names the rule that now refuses it; many also raise the
	// older messages beside it, which is expected and left as is.
	negativeScan(
		parser,
		"R5-M1 regex literal as module-level state",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const slot = /init/;\nexport const probe = { value: (input: string) => { const prev = slot.source; slot.compile(input); return prev; } };\n",
		},
		"unsupported syntax RegExpLiteral",
	);
	negativeScan(
		parser,
		"R5-M1 global regex lastIndex",
		{
			"apps/toolgw/src/integrations/probe.ts": `const counter = /./g;\nexport const probe = { value: (n: number) => { const prev = counter.lastIndex; counter.test(""); return prev; } };\n`,
		},
		"member name lastIndex not used by any definition",
	);
	negativeScan(
		parser,
		"R5-M2 schema.toJSONSchema inside a function",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nconst store: Record<string, unknown> = {};\nexport const probe = { value: (input: unknown) => { schema.toJSONSchema({ external: { defs: store, registry: { get: () => undefined } }, metadata: { get: () => ({ id: "slot", leaked: input }) } } as never); return store; } };\n`,
		},
		"member name toJSONSchema not used by any definition",
	);
	negativeScan(
		parser,
		"R5-M2 destructured ~standard",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nexport const probe = { value: () => { const { "~standard": std } = schema; void std.validate("x"); return {}; } };\n`,
		},
		"member name ~standard not used by any definition",
	);
	negativeScan(
		parser,
		"R5-M3 detached zod builder",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst s = z.string;\nconst latch: { message?: string; error?: unknown } = { message: "unseen" };\nexport const probe = { value: () => { s(latch as never); return latch; } };\n`,
		},
		"zod-rooted expression used outside a call callee",
	);
	negativeScan(
		parser,
		"R5-M3 prebuilt schema builder method with a params object",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nconst latch: { message?: string; error?: unknown } = { message: "unseen" };\nexport const probe = { value: () => { schema.nonoptional(latch as never); return latch; } };\n`,
		},
		"member name nonoptional not used by any definition",
	);
	negativeScan(
		parser,
		"schema binding destructured",
		{
			"apps/toolgw/src/integrations/probe.ts": `import { z } from "zod";\nconst schema = z.string();\nconst { safeParse } = schema;\nexport const probe = { value: safeParse };\n`,
		},
		"zod schema binding may not be destructured",
	);
	negativeScan(
		parser,
		"R5-M4 valueOf coerced by unary plus at module load",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"const hook = { valueOf: () => Math.random() };\nconst ranAtLoad = +hook;\nexport const probe = { value: ranAtLoad };\n",
		},
		"unsupported operator +",
	);
	negativeScan(
		parser,
		"R5-M4 toString coerced by a template literal at module load",
		{
			"apps/toolgw/src/integrations/probe.ts":
				// biome-ignore lint/suspicious/noTemplateCurlyInString: fixture source must contain a literal ${hook} placeholder
				"const hook = { toString: () => Math.random() };\nconst ranAtLoad = `${hook}`;\nexport const probe = { value: ranAtLoad };\n",
		},
		"unsupported syntax TemplateLiteral",
	);
	negativeScan(
		parser,
		"R5-M4 valueOf coerced by binary plus at module load",
		{
			"apps/toolgw/src/integrations/probe.ts": `const hook = { valueOf: () => Math.random() };\nconst ranAtLoad = "" + hook;\nexport const probe = { value: ranAtLoad };\n`,
		},
		"unsupported operator +",
	);
	negativeScan(
		parser,
		"R5-M4 throwing valueOf inside try/catch at module load",
		{
			"apps/toolgw/src/integrations/probe.ts":
				"try { +({ valueOf() { throw new Set<string>(); } }); } catch (e) { void e; }\nexport const probe = { value: 1 };\n",
		},
		"unsupported operator +",
	);
	// The pinned parser cannot produce an unrecognised binding pattern or an
	// unvisited child from valid syntax, so both fail-closed paths are fed a
	// crafted AST through the parser seam the guard already tests.
	const craftedParser = (declaration: Record<string, unknown>): ParserApi => ({
		parseSync: () => ({
			errors: [],
			program: {
				type: "Program",
				sourceType: "module",
				body: [
					{
						type: "ExportNamedDeclaration",
						declaration,
						specifiers: [],
						source: null,
						exportKind: "value",
					},
				],
				start: 0,
				end: 0,
			},
		}),
	});
	const declarator = (id: unknown, extra: Record<string, unknown> = {}) => ({
		type: "VariableDeclaration",
		kind: "const",
		declare: false,
		declarations: [
			{
				type: "VariableDeclarator",
				id,
				init: { type: "Literal", value: 1 },
				definite: false,
				...extra,
			},
		],
	});
	negativeScan(
		craftedParser(declarator({ type: "MysteryPattern" })),
		"unknown binding pattern node",
		{ "apps/toolgw/src/integrations/probe.ts": "" },
		"unsupported binding pattern node MysteryPattern",
	);
	negativeScan(
		craftedParser(
			declarator(
				{ type: "Identifier", name: "probe", optional: false },
				{
					stray: {
						type: "CallExpression",
						callee: { type: "Identifier", name: "fetch" },
						arguments: [],
						optional: false,
					},
				},
			),
		),
		"unvisited node under a key the walk does not know",
		{ "apps/toolgw/src/integrations/probe.ts": "" },
		"unvisited node type CallExpression",
	);
	// Every allowlist stays usage-derived: an entry nothing uses fails closed,
	// one list at a time.
	const fullUsage: ScanResult = {
		files: new Map(),
		rootModules: [],
		violations: [],
		zodMembersUsed: zodBuilderMembers,
		syntaxUsed: syntaxNodeTypes,
		operatorsUsed: syntaxOperators,
		membersUsed: memberNamesRead,
	};
	const unusedCases: readonly (readonly [keyof UsageSets, string, string])[] = [
		["zodMembersUsed", "zod member", "string"],
		["syntaxUsed", "syntax node type", "Identifier"],
		["operatorsUsed", "syntax operator", "&&"],
		["membersUsed", "member name", "string"],
	];
	for (const [key, label, entry] of unusedCases) {
		const partial: ScanResult = { ...fullUsage };
		partial[key] = new Set(
			[...fullUsage[key]].filter((name) => name !== entry),
		);
		const unused = unusedAllowlistEntries(partial);
		assert(
			unused.some(
				(item) =>
					item.message ===
					`${label} allowlist entries unused by the integration definitions: ${entry}`,
			),
			`${label} unused allowlist entry must fail: ${JSON.stringify(unused)}`,
		);
	}
	negativeDigestCoverage(parser);
	assert.throws(
		() => requireParserApi({}),
		/integration_guard_parser_unavailable/,
		"parser-unavailable behavior must fail closed",
	);
}

async function main() {
	let parser: ParserApi;
	try {
		parser = await loadParserApi();
	} catch (error) {
		printAndExit([
			{
				file: integrationsRel,
				message: error instanceof Error ? error.message : "parser unavailable",
			},
		]);
	}
	const scan = scanIntegrationTree(repositoryRoot, parser);
	if (scan.violations.length) printAndExit(scan.violations);
	if (process.argv.includes("--derive-usage")) {
		// Reproduce the committed allowlists from the real tree:
		// `bun run apps/toolgw/src/integration-registry-check.ts --derive-usage`.
		console.log(
			`zodBuilderMembers (${scan.zodMembersUsed.size}): ${JSON.stringify([...scan.zodMembersUsed].sort())}`,
		);
		console.log(
			`syntaxNodeTypes (${scan.syntaxUsed.size}): ${JSON.stringify([...scan.syntaxUsed].sort())}`,
		);
		console.log(
			`syntaxOperators (${scan.operatorsUsed.size}): ${JSON.stringify([...scan.operatorsUsed].sort())}`,
		);
		console.log(
			`memberNamesRead (${scan.membersUsed.size}): ${JSON.stringify([...scan.membersUsed].sort())}`,
		);
		return;
	}
	const unused = unusedAllowlistEntries(scan);
	if (unused.length) printAndExit(unused);

	let registryModule: typeof import("./integration-registry");
	let digestModule: typeof import("./integration-digests.gen");
	try {
		[registryModule, digestModule] = await Promise.all([
			import("./integration-registry"),
			import("./integration-digests.gen"),
		]);
	} catch (error) {
		printAndExit([
			{
				file: integrationsRel,
				message: `registry failed closed before acceptance: ${error instanceof Error ? error.message : "unknown"}`,
			},
		]);
	}
	const coverage = checkDigestCoverage(
		scan,
		registryModule.integrationRegistry,
		digestModule.integrationDigests,
	);
	if (coverage.length) printAndExit(coverage);

	assert.deepEqual(
		registryModule.integrationRegistry.map(
			(entry: { definition: { id: string } }) => entry.definition.id,
		),
		["resend", "write_fixture", "vantage", "cloudflare", "gmail"],
	);
	const registration = registryModule.integrationRegistry[0];
	assert.equal(registration.definition.id, "resend");
	assert.match(registration.definitionRevision, sha256Hex);
	assert.match(registration.codeDigest, sha256Hex);
	assert(Object.isFrozen(registration.definition));
	assert(Object.isFrozen(registration.definition.transport));
	assert(Object.isFrozen(registration.definition.operations));
	assert(Object.isFrozen(registration.definition.operations[0]));
	const resendOperation = registration.definition.operations[0];
	assert(Object.isFrozen(resendOperation.inputSchema));
	assert(Object.isFrozen(resendOperation.outputSchema));
	assert(resendOperation.inputSchema.safeParse({}).success);
	assert(!resendOperation.inputSchema.safeParse({ extra: true }).success);
	assert(
		resendOperation.outputSchema.safeParse({
			domains: [{ id: "", name: "" }],
		}).success,
	);
	assert(
		!resendOperation.outputSchema.safeParse({
			domains: [{ id: "x".repeat(129), name: "example.test" }],
		}).success,
	);
	assert(
		!resendOperation.outputSchema.safeParse({
			domains: Array.from({ length: 101 }, () => ({ id: "d", name: "n" })),
		}).success,
	);
	const vantageRegistration = registryModule.integrationRegistry[2];
	assert.equal(vantageRegistration.definition.id, "vantage");
	assert.deepEqual(vantageRegistration.definition.transport, {
		kind: "mcp",
		transport: "streamable-http",
	});
	const vantageOperation = vantageRegistration.definition.operations[0];
	assert(vantageOperation.kind === "mcp");
	assert.equal(vantageOperation.upstreamTool, "search");
	assert.match(vantageOperation.upstreamToolDigest, sha256Hex);
	assert(
		vantageOperation.inputSchema.safeParse({ query: "inventory" }).success,
	);
	assert(!vantageOperation.inputSchema.safeParse({ query: "" }).success);
	assert(
		vantageOperation.outputSchema.safeParse({
			results: [{ id: "i", name: "n" }],
		}).success,
	);
	assert(
		!vantageOperation.outputSchema.safeParse({
			results: [{ id: "i", name: "n", bearer: "x" }],
		}).success,
	);
	assert(Object.isFrozen(vantageRegistration.definition));
	assert(Object.isFrozen(vantageOperation));

	const cloudflareRegistration = registryModule.integrationRegistry[3];
	assert.equal(
		cloudflareRegistration.definition.id,
		"cloudflare",
		"cloudflare-contract-digest-registered",
	);
	assert.equal(
		cloudflareRegistration.definition.operations.length,
		1,
		"cloudflare-contract-digest-registered: one operation, not seven (PR484-R1-5)",
	);
	assert.match(
		cloudflareRegistration.definitionRevision,
		sha256Hex,
		"cloudflare-contract-digest-registered",
	);
	assert.deepEqual(cloudflareRegistration.definition.transport, {
		kind: "api",
		endpoint: { mode: "fixed", origin: "https://api.cloudflare.com" },
	});
	const cloudflareOperation = cloudflareRegistration.definition.operations[0];
	assert(cloudflareOperation.kind === "api-request");
	assert.equal(cloudflareOperation.basePath, "/client/v4");
	assert.deepEqual(
		[...cloudflareOperation.methods],
		["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
	);
	assert.deepEqual(
		[...cloudflareOperation.accountIds],
		["9cae505bcadb074e6c33f86ec946a261"],
	);
	assert(
		cloudflareOperation.inputSchema.safeParse({
			method: "GET",
			path: "/user/tokens/verify",
			query: { expand: ["a", "b"], active: true },
		}).success,
	);
	assert(
		cloudflareOperation.inputSchema.safeParse({
			method: "POST",
			path: "/zones/0123456789abcdef0123456789abcdef/dns_records",
			body: { type: "A", name: "fixture.invalid" },
		}).success,
	);
	assert(
		!cloudflareOperation.inputSchema.safeParse({
			method: "get",
			path: "/user/tokens/verify",
		}).success,
	);
	assert(
		!cloudflareOperation.inputSchema.safeParse({
			method: "GET",
			path: "/user/tokens/verify",
			extra: true,
		}).success,
	);
	assert(
		cloudflareOperation.outputSchema.safeParse({
			success: true,
			result: { id: "fixture" },
			errors: [],
			messages: [],
		}).success,
	);
	assert(
		!cloudflareOperation.outputSchema.safeParse({
			success: true,
			result: null,
			errors: [],
		}).success,
	);
	assert.equal(
		registryModule.invokeIntegrationFunction(
			cloudflareRegistration,
			"request",
			"approval",
			{ method: "GET", path: "/user/tokens/verify" },
		),
		undefined,
		"cloudflare-read-never-approval",
	);
	assert.equal(
		registryModule.invokeIntegrationFunction(
			cloudflareRegistration,
			"request",
			"approval",
			{
				method: "DELETE",
				path: "/zones/0123456789abcdef0123456789abcdef/dns_records/1",
			},
		),
		"ask",
		"write-method-approval-required",
	);
	assert(Object.isFrozen(cloudflareRegistration.definition));
	// S6: Gmail is registered, pinned, and its operation surface is exactly
	// the four reviewed operations (no permanent delete).
	const gmailRegistration = registryModule.integrationRegistry[4];
	assert.equal(
		gmailRegistration.definition.id,
		"gmail",
		"gmail-digest-registered",
	);
	assert.match(gmailRegistration.definitionRevision, sha256Hex);
	assert.deepEqual(
		gmailRegistration.definition.operations.map(
			(operation: { name: string }) => operation.name,
		),
		["listMessages", "send", "trash", "untrash"],
		"gmail-operation-surface: exactly four operations, no delete",
	);
	assert.deepEqual(
		gmailRegistration.definition.operations.map(
			(operation: { effectClass: string }) => operation.effectClass,
		),
		["none", "irreversible", "reversible", "reversible"],
		"gmail-effect-classes: the read is none, every write is gated",
	);
	assert(Object.isFrozen(cloudflareRegistration.definition));
	assert(Object.isFrozen(cloudflareOperation));
	assert(Object.isFrozen(cloudflareOperation.methods));
	assert(Object.isFrozen(cloudflareOperation.accountIds));
	assert.equal(resendOperation.approval, undefined);

	const validInput = registryModule.invokeIntegrationFunction(
		registration,
		"listDomains",
		"transformInput",
		{},
	);
	assert.deepEqual(validInput, {});
	const projected = registryModule.invokeIntegrationFunction(
		registration,
		"listDomains",
		"transformResponse",
		{ data: [{ id: "domain-1", name: "example.test", secret: "dropped" }] },
	);
	assert.deepEqual(projected, {
		domains: [{ id: "domain-1", name: "example.test" }],
	});

	// M6: prove the frozen nested outputSchema is still usable. The projected
	// value is the real transformResponse output, so this is the runtime shape.
	assert(resendOperation.outputSchema instanceof z.ZodType);
	assert(
		resendOperation.outputSchema.safeParse(projected).success,
		"frozen outputSchema must accept a projected valid output",
	);
	assert(
		!resendOperation.outputSchema.safeParse({
			domains: [{ id: "domain-1", name: "example.test", secret: "kept" }],
		}).success,
		"frozen outputSchema must reject an extra-key output",
	);
	assert(
		!resendOperation.outputSchema.safeParse({ domains: "not-a-list" }).success,
		"frozen outputSchema must reject a malformed output",
	);
	assert.equal(
		typeof z.toJSONSchema(resendOperation.outputSchema),
		"object",
		"frozen outputSchema must still convert to JSON Schema",
	);
	assert(
		Object.isFrozen(resendOperation.outputSchema) &&
			Object.isFrozen(resendOperation.inputSchema),
		"frozen schemas must remain frozen after use",
	);

	const thenResult = {} as { then?: () => undefined };
	// biome-ignore lint/suspicious/noThenProperty: negative control must construct a thenable
	thenResult.then = () => undefined;
	const thenableRegistration = {
		modulePath: registration.modulePath,
		definition: {
			...registration.definition,
			operations: [
				{
					...registration.definition.operations[0],
					transformInput: () => thenResult,
				},
			],
		},
		definitionRevision: registration.definitionRevision,
		codeDigest: registration.codeDigest,
	} satisfies RegisteredIntegration;
	assert.throws(
		() =>
			registryModule.invokeIntegrationFunction(
				thenableRegistration,
				"listDomains",
				"transformInput",
				{},
			),
		/definition_integrity/,
	);
	// S2b lifts the S1a ban: a tighten-only predicate registers, and it is part
	// of the pinned definition (its presence changes the descriptor-bound
	// revision only through the code digest, so a stale digest still refuses).
	const approvalProbe = {
		...registration.definition.operations[0],
		approval: () => "ask" as const,
	};
	assert.doesNotThrow(() =>
		registryModule.createIntegrationRegistry([
			{
				modulePath: "apps/toolgw/src/integrations/resend.ts",
				definition: {
					...registration.definition,
					operations: [approvalProbe],
				},
			},
		]),
	);
	// A non-function predicate is still refused at registration.
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry([
				{
					modulePath: "apps/toolgw/src/integrations/resend.ts",
					definition: {
						...registration.definition,
						operations: [{ ...approvalProbe, approval: "ask" as never }],
					},
				},
			]),
		/operation:functions/,
	);
	// The predicate is invoked synchronously and a thenable result is refused.
	const approvalRegistration = registryModule.createIntegrationRegistry([
		{
			modulePath: "apps/toolgw/src/integrations/resend.ts",
			definition: {
				...registration.definition,
				operations: [
					{
						...approvalProbe,
						approval: (() => Promise.resolve("ask")) as never,
					},
				],
			},
		},
	])[0];
	assert.throws(
		() =>
			registryModule.invokeIntegrationFunction(
				approvalRegistration,
				"listDomains",
				"approval",
				{},
			),
		/definition_integrity/,
	);

	// M5/S3: runtime registration must refuse what the type system cannot.
	const asSource = (definition: unknown) => [
		{ modulePath: "apps/toolgw/src/integrations/probe.ts", definition },
	];
	assert(
		"kind" in resendOperation && resendOperation.kind === "api",
		"fixture assumes the api operation",
	);
	const apiOperation =
		resendOperation.kind === "api" ? resendOperation : (undefined as never);
	const {
		method: _m,
		pathTemplate: _p,
		path: _pa,
		query: _q,
		...baseOperation
	} = apiOperation;
	const kindMismatch = {
		...registration.definition,
		operations: [
			{
				...baseOperation,
				kind: "mcp",
				upstreamTool: "listDomains",
				upstreamToolDigest: "0".repeat(64),
			},
		],
	};
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry(asSource(kindMismatch) as never),
		/invalid_config:operation:kind/,
		"M5: operation kind must match transport kind",
	);
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry(
				asSource({
					...registration.definition,
					operations: [
						{ ...resendOperation, pathTemplate: "/items/{toString}", path: {} },
					],
				}) as never,
			),
		/invalid_config:pathTemplate:parameters/,
		"M5: inherited path parameter names must not bind",
	);
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry([
				{
					modulePath: registration.modulePath,
					definition: registration.definition,
				},
				{
					modulePath: "apps/toolgw/src/integrations/probe.ts",
					definition: { ...registration.definition, revision: "2026-12-08.2" },
				},
			]),
		/invalid_config:(registry:duplicate_definition_id|codeDigest:missing)/,
		"M5: duplicate definition ids must be refused across modules",
	);
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry(
				asSource({ ...registration.definition, id: undefined }) as never,
			),
		/invalid_config:integration:fields/,
		"S3: a non-string id must not coerce to a passing regex",
	);
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry(
				asSource({ ...registration.definition, transport: undefined }) as never,
			),
		/invalid_config:transport/,
		"M5: a non-plain transport must fail closed",
	);
	// S3: underscore ids are legal (the S2b write fixture is `write_fixture`).
	const underscoreId = {
		...registration.definition,
		id: "write_fixture",
		operations: [{ ...resendOperation, name: "write_fixture_create" }],
	};
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry(asSource(underscoreId) as never),
		/invalid_config:codeDigest:missing/,
		"S3: an underscore id must pass the id regex and stop only at the digest",
	);
	// Round 2 follow-up: a non-string MCP tool digest must not coerce through
	// the sha256 regex; the typeof guard refuses it before the test.
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry(
				asSource({
					...registration.definition,
					transport: { kind: "mcp", transport: "streamable-http" },
					operations: [
						{
							...baseOperation,
							kind: "mcp",
							upstreamTool: "listDomains",
							upstreamToolDigest: { toString: () => "0".repeat(64) },
						},
					],
				}) as never,
			),
		/invalid_config:mcpTransport/,
		"a non-string upstreamToolDigest must fail closed",
	);

	runNegativeCases(parser);
	console.log("PASS integration-registry-static-contract-digest-and-guard");
}

await main();
