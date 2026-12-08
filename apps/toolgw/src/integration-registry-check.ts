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
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

type ScannedFile = {
	absPath: string;
	repoPath: string;
	sha256: string;
	valueImports: readonly string[];
};

type ScanResult = {
	files: Map<string, ScannedFile>;
	rootModules: string[];
	violations: Violation[];
};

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
const dangerousKeys = new Set(["constructor", "prototype", "__proto__"]);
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
]);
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
		(extension && existsSync(base) && lstatSync(base).isFile()) ||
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
				fact.zod = !typeOnly;
				fact.zodValueNames = valueLocalNames;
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
	| "catch";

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
};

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
	if (!isNode(pattern)) return;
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
		for (const element of Array.isArray(pattern.elements)
			? pattern.elements
			: [])
			collectPattern(element, scope, kind, state);
		return;
	}
	if (pattern.type === "ObjectPattern") {
		for (const property of nodes(pattern.properties)) {
			if (property.type === "RestElement") {
				collectPattern(property.argument, scope, kind, state);
				continue;
			}
			if (property.type !== "Property") {
				violation(
					state.violations,
					state.file.repoPath,
					`unsupported object pattern node ${property.type}`,
				);
				continue;
			}
			if (property.computed === true)
				violation(
					state.violations,
					state.file.repoPath,
					"computed object-pattern key",
				);
			const keyName = staticKeyName(property.key);
			if (keyName !== undefined && dangerousKeys.has(keyName))
				violation(
					state.violations,
					state.file.repoPath,
					`dangerous object-pattern key ${keyName}`,
				);
			collectPattern(property.value, scope, kind, state);
		}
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
		if (declaration.type === "VariableDeclaration") {
			const kind = declaration.kind === "let" ? "let" : "const";
			for (const declarator of nodes(declaration.declarations))
				collectPattern(declarator.id, scope, kind, state);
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
	state: AnalyzerState,
	visit: (node: AstNode, scope: Scope) => void,
) {
	if (!isNode(pattern)) return;
	if (pattern.type === "AssignmentPattern") {
		visitPatternExpressions(pattern.left, scope, state, visit);
		if (isNode(pattern.right)) visit(pattern.right, scope);
		return;
	}
	if (pattern.type === "RestElement") {
		visitPatternExpressions(pattern.argument, scope, state, visit);
		return;
	}
	if (pattern.type === "ArrayPattern") {
		for (const element of Array.isArray(pattern.elements)
			? pattern.elements
			: [])
			visitPatternExpressions(element, scope, state, visit);
		return;
	}
	if (pattern.type === "ObjectPattern") {
		for (const property of nodes(pattern.properties)) {
			if (property.type === "RestElement") {
				visitPatternExpressions(property.argument, scope, state, visit);
				continue;
			}
			if (property.computed === true && isNode(property.key))
				visit(property.key, scope);
			visitPatternExpressions(property.value, scope, state, visit);
		}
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
		].includes(current.type) &&
		isNode(current.expression)
	)
		current = current.expression;
	return current;
}

function zodRoot(callee: AstNode, state: AnalyzerState): boolean {
	let current: AstNode | undefined = unwrapExpression(callee);
	while (current) {
		if (current.type === "Identifier")
			return state.zodValueNames.has(text(current.name) ?? "");
		if (current.type === "MemberExpression" && isNode(current.object)) {
			current = unwrapExpression(current.object);
			continue;
		}
		if (current.type === "CallExpression" && isNode(current.callee)) {
			current = unwrapExpression(current.callee);
			continue;
		}
		return false;
	}
	return false;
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
) {
	const state: AnalyzerState = {
		file,
		violations,
		zodValueNames: new Set(imports.flatMap((fact) => fact.zodValueNames)),
		nextFunctionId: 1,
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

	function reference(name: string, scope: Scope) {
		if (!resolveBinding(scope, name) && !pureBuiltins.has(name))
			violation(
				violations,
				file.repoPath,
				`free value identifier ${name} is not allowlisted`,
			);
	}

	function visitBlock(block: AstNode, parentScope: Scope) {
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
		if (nodes(node.decorators).length !== 0)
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
		for (const param of nodes(node.params))
			collectPattern(param, scope, "param", state);
		for (const param of nodes(node.params))
			visitPatternExpressions(param, scope, state, visit);
		if (isNode(node.body) && node.body.type === "BlockStatement") {
			const statements = nodes(node.body.body);
			hoistStatements(statements, scope, state);
			for (const statement of statements) visit(statement, scope);
		} else if (isNode(node.body)) visit(node.body, scope);
	}

	function validateAssignmentTarget(target: unknown, scope: Scope) {
		if (!isNode(target)) return;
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

	function visitPropertyInObject(property: AstNode, scope: Scope) {
		if (property.type === "SpreadElement") {
			if (isNode(property.argument)) visit(property.argument, scope);
			return;
		}
		if (property.type !== "Property") {
			violation(
				violations,
				file.repoPath,
				`unsupported object property node ${property.type}`,
			);
			return;
		}
		const keyName = staticKeyName(property.key);
		if (
			(property.computed === true &&
				keyName !== undefined &&
				dangerousKeys.has(keyName)) ||
			(property.computed !== true && keyName === "__proto__")
		)
			violation(
				violations,
				file.repoPath,
				`dangerous object key ${keyName ?? "unknown"}`,
			);
		if (property.computed === true && isNode(property.key))
			visit(property.key, scope);
		if (isNode(property.value)) visit(property.value, scope);
	}

	function checkCall(node: AstNode, scope: Scope) {
		if (!isNode(node.callee)) return;
		const callee = unwrapExpression(node.callee);
		if (
			callee.type === "MemberExpression" &&
			callee.computed !== true &&
			isNode(callee.property)
		) {
			const name = staticKeyName(callee.property);
			if (name !== undefined && mutatingMemberCalls.has(name))
				violation(
					violations,
					file.repoPath,
					`mutating member call ${name} is forbidden`,
				);
		}
		if (scope.functionId === 0 && !zodRoot(callee, state))
			violation(violations, file.repoPath, "non-declarative top-level call");
	}

	function visit(node: AstNode, scope: Scope): void {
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
			if (
				["TSTypeAliasDeclaration", "TSInterfaceDeclaration"].includes(node.type)
			)
				return;
			if (node.type === "TSImportEqualsDeclaration")
				violation(violations, file.repoPath, "import equals is forbidden");
			else if (
				!node.type.startsWith("TSType") &&
				!node.type.endsWith("Keyword")
			)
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
				if (name) reference(name, scope);
				return;
			}
			case "Literal":
			case "TemplateElement":
			case "ThisExpression":
			case "Super":
			case "PrivateIdentifier":
			case "EmptyStatement":
			case "BreakStatement":
			case "ContinueStatement":
			case "DebuggerStatement":
				if (node.type === "DebuggerStatement")
					violation(violations, file.repoPath, "debugger is forbidden");
				return;
			case "ImportDeclaration":
				return;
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
				if (isNode(node.object)) visit(node.object, scope);
				if (node.computed === true && isNode(node.property))
					visit(node.property, scope);
				return;
			}
			case "ObjectExpression":
				for (const property of nodes(node.properties))
					visitPropertyInObject(property, scope);
				return;
			case "ObjectPattern":
			case "ArrayPattern":
			case "RestElement":
			case "AssignmentPattern":
				visitPatternExpressions(node, scope, state, visit);
				return;
			case "VariableDeclaration": {
				if (node.kind === "var")
					violation(violations, file.repoPath, "var is forbidden");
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
				visitPatternExpressions(node.id, scope, state, visit);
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
			case "NewExpression":
			case "TaggedTemplateExpression": {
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
				for (const switchCase of cases)
					hoistStatements(nodes(switchCase.consequent), child, state);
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
					visitPatternExpressions(node.param, child, state, visit);
				if (isNode(node.body)) {
					const statements = nodes(node.body.body);
					hoistStatements(statements, child, state);
					for (const statement of statements) visit(statement, child);
				}
				return;
			}
			case "LabeledStatement":
				if (isNode(node.body)) visit(node.body, scope);
				return;
			case "ExportNamedDeclaration": {
				if (isNode(node.declaration)) visit(node.declaration, scope);
				if (node.exportKind !== "type")
					for (const specifier of nodes(node.specifiers)) {
						const local = isNode(specifier.local)
							? text(specifier.local.name)
							: undefined;
						if (local && !resolveBinding(scope, local))
							violation(
								violations,
								file.repoPath,
								`export of unbound local ${local}`,
							);
					}
				return;
			}
			case "ClassDeclaration":
			case "ClassExpression": {
				if (nodes(node.decorators).length !== 0)
					violation(violations, file.repoPath, "decorators are forbidden");
				if (isNode(node.superClass)) visit(node.superClass, scope);
				for (const element of nodes(isNode(node.body) ? node.body.body : [])) {
					if (element.type === "StaticBlock") {
						violation(
							violations,
							file.repoPath,
							"class static blocks are forbidden",
						);
						continue;
					}
					if (
						![
							"MethodDefinition",
							"PropertyDefinition",
							"AccessorProperty",
						].includes(element.type)
					) {
						violation(
							violations,
							file.repoPath,
							`unsupported class element ${element.type}`,
						);
						continue;
					}
					const keyName = staticKeyName(element.key);
					if (
						element.computed === true &&
						keyName !== undefined &&
						dangerousKeys.has(keyName)
					)
						violation(
							violations,
							file.repoPath,
							`dangerous class key ${keyName}`,
						);
					if (element.computed === true && isNode(element.key))
						visit(element.key, scope);
					if (isNode(element.value)) visit(element.value, scope);
				}
				return;
			}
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
						"UnaryExpression",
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
		const typeOnlyKeys = new Set([
			"typeAnnotation",
			"typeParameters",
			"typeArguments",
			"returnType",
			"superTypeArguments",
			"implements",
		]);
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
		if (isNode(value)) visit(value, scope);
	}

	for (const statement of body) visit(statement, moduleScope);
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
	analyzeProgram(parsed.program, file, imports, violations);
	return {
		...file,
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
		return { files: new Map(), rootModules: [], violations };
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
	return { files: scanned, rootModules, violations };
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
) {
	const root = makeFixtureRoot(files);
	try {
		const scan = scanIntegrationTree(root, parser);
		assert(
			scan.violations.some((item) => item.message.includes(expected)),
			`${name}: expected violation containing ${JSON.stringify(expected)}, got ${JSON.stringify(scan.violations)}`,
		);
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
		"mutating member call push",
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

	assert.equal(registryModule.integrationRegistry.length, 1);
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
	assert.throws(
		() =>
			registryModule.createIntegrationRegistry([
				{
					modulePath: "apps/toolgw/src/integrations/probe.ts",
					definition: {
						...registration.definition,
						id: "probe",
						operations: [
							{
								...registration.definition.operations[0],
								approval: () => "ask" as const,
							},
						],
					},
				},
			]),
		/approval_unsupported/,
		"S1a registration must refuse approval predicates",
	);

	runNegativeCases(parser);
	console.log("PASS integration-registry-static-contract-digest-and-guard");
}

await main();
