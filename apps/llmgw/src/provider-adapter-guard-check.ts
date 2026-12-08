import assert from "node:assert/strict";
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
import { parseSync } from "oxc-parser";

type AstNode = { type: string; [key: string]: unknown };
type Violation = { file: string; message: string };
type Scope = {
	parent: Scope | undefined;
	bindings: Set<string>;
	functionId: number;
};

const adaptersRoot = path.join(
	process.cwd(),
	"apps",
	"llmgw",
	"src",
	"adapters",
);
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
const dangerousKeys = new Set([
	"constructor",
	"prototype",
	"__proto__",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
	"getOwnPropertyDescriptor",
	"getOwnPropertyDescriptors",
	"getPrototypeOf",
	"setPrototypeOf",
	"defineProperty",
	"defineProperties",
]);
const safeObjectMethods = new Set([
	"entries",
	"freeze",
	"fromEntries",
	"hasOwn",
	"is",
	"keys",
	"values",
]);
const functionInvocationMethods = new Set(["apply", "bind", "call"]);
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const isNode = (value: unknown): value is AstNode =>
	isRecord(value) && typeof value.type === "string";
const nodes = (value: unknown): AstNode[] =>
	Array.isArray(value) ? value.filter(isNode) : [];
const text = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;
const relPosix = (file: string) => file.split(path.sep).join("/");
const violation = (violations: Violation[], file: string, message: string) => {
	violations.push({ file, message });
};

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
	adaptersAbs: string,
	sourceFile: string,
	specifier: string,
) {
	if (!specifier.startsWith("./") && !specifier.startsWith("../"))
		return { error: "bare module import" };
	const extension = path.extname(specifier);
	if (extension && extension !== ".ts")
		return { error: `unsupported import extension ${extension}` };
	const base = path.resolve(path.dirname(sourceFile), specifier);
	const resolved = extension ? base : `${base}.ts`;
	const helpersAbs = path.join(adaptersAbs, "helpers");
	if (!inside(resolved, helpersAbs))
		return { error: `import escapes helpers: ${specifier}` };
	if (!existsSync(resolved) || !lstatSync(resolved).isFile())
		return { error: `unresolved helper import: ${specifier}` };
	if (hasSymlinkInPath(resolved, adaptersAbs))
		return { error: `symlinked helper import: ${specifier}` };
	return { resolved };
}

function validateImportsAndExports(
	program: AstNode,
	file: string,
	absPath: string,
	adaptersAbs: string,
	violations: Violation[],
) {
	const valueNames: string[] = [];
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
				violation(violations, file, "unsupported import declaration");
				continue;
			}
			const typeOnly = statement.importKind === "type";
			const valueSpecifiers = specifiers.filter(
				(specifier) => specifier.importKind !== "type",
			);
			if (!typeOnly && valueSpecifiers.length === 0) {
				violation(
					violations,
					file,
					"type-only specifiers below a value import",
				);
				continue;
			}
			if (!typeOnly) {
				const resolved = resolveHelperImport(adaptersAbs, absPath, source);
				if (resolved.error) {
					violation(
						violations,
						file,
						`forbidden import ${source}: ${resolved.error}`,
					);
					continue;
				}
				for (const specifier of valueSpecifiers)
					if (isNode(specifier.local) && text(specifier.local.name))
						valueNames.push(text(specifier.local.name) as string);
			}
			continue;
		}
		if (
			statement.type === "ExportAllDeclaration" ||
			(statement.type === "ExportNamedDeclaration" && statement.source !== null)
		)
			violation(violations, file, "export-from is forbidden");
	}
	return valueNames;
}

function bind(scope: Scope, name: string) {
	scope.bindings.add(name);
}

function resolveBinding(scope: Scope, name: string) {
	let current: Scope | undefined = scope;
	while (current) {
		if (current.bindings.has(name)) return true;
		current = current.parent;
	}
	return false;
}

function collectPattern(pattern: unknown, scope: Scope) {
	if (!isNode(pattern)) return;
	if (pattern.type === "Identifier") {
		const name = text(pattern.name);
		if (name) bind(scope, name);
		return;
	}
	if (pattern.type === "AssignmentPattern") {
		collectPattern(pattern.left, scope);
		return;
	}
	if (pattern.type === "RestElement") {
		collectPattern(pattern.argument, scope);
		return;
	}
	if (pattern.type === "ArrayPattern") {
		for (const element of Array.isArray(pattern.elements)
			? pattern.elements
			: [])
			collectPattern(element, scope);
		return;
	}
	if (pattern.type === "ObjectPattern")
		for (const property of nodes(pattern.properties)) {
			if (property.type === "RestElement")
				collectPattern(property.argument, scope);
			else if (property.type === "Property")
				collectPattern(property.value, scope);
		}
}

function hoistStatements(statements: readonly AstNode[], scope: Scope) {
	for (const statement of statements) {
		const declaration =
			statement.type === "ExportNamedDeclaration" &&
			isNode(statement.declaration)
				? statement.declaration
				: statement;
		if (declaration.type === "VariableDeclaration")
			for (const declarator of nodes(declaration.declarations))
				collectPattern(declarator.id, scope);
		else if (
			(declaration.type === "FunctionDeclaration" ||
				declaration.type === "ClassDeclaration") &&
			isNode(declaration.id) &&
			text(declaration.id.name)
		)
			bind(scope, text(declaration.id.name) as string);
	}
}

function visitPatternExpressions(
	pattern: unknown,
	scope: Scope,
	visit: (node: AstNode, scope: Scope) => void,
	violations: Violation[],
	file: string,
) {
	if (!isNode(pattern)) return;
	if (pattern.type === "AssignmentPattern") {
		visitPatternExpressions(pattern.left, scope, visit, violations, file);
		if (isNode(pattern.right)) visit(pattern.right, scope);
		return;
	}
	if (pattern.type === "RestElement") {
		visitPatternExpressions(pattern.argument, scope, visit, violations, file);
		return;
	}
	if (pattern.type === "ArrayPattern") {
		for (const element of Array.isArray(pattern.elements)
			? pattern.elements
			: [])
			visitPatternExpressions(element, scope, visit, violations, file);
		return;
	}
	if (pattern.type === "ObjectPattern")
		for (const property of nodes(pattern.properties)) {
			if (property.type === "RestElement") {
				visitPatternExpressions(
					property.argument,
					scope,
					visit,
					violations,
					file,
				);
				continue;
			}
			if (property.computed === true) {
				violation(violations, file, "computed object pattern key is forbidden");
				continue;
			}
			const keyName = staticKeyName(property.key);
			if (keyName !== undefined && dangerousKeys.has(keyName))
				violation(violations, file, `dangerous object pattern key ${keyName}`);
			visitPatternExpressions(property.value, scope, visit, violations, file);
		}
}

function analyzeProgram(
	program: AstNode,
	file: string,
	importedValueNames: readonly string[],
	violations: Violation[],
) {
	let nextFunctionId = 1;
	const moduleScope: Scope = {
		parent: undefined,
		bindings: new Set(),
		functionId: 0,
	};
	for (const name of importedValueNames) bind(moduleScope, name);
	const body = nodes(program.body);
	hoistStatements(body, moduleScope);
	const reference = (name: string, scope: Scope) => {
		if (!resolveBinding(scope, name) && !pureBuiltins.has(name))
			violation(violations, file, `free value identifier ${name}`);
	};

	function visitBlock(block: AstNode, parentScope: Scope) {
		const scope: Scope = {
			parent: parentScope,
			bindings: new Set(),
			functionId: parentScope.functionId,
		};
		const statements = nodes(block.body);
		hoistStatements(statements, scope);
		for (const statement of statements) visit(statement, scope);
	}

	function visitFunction(node: AstNode, parentScope: Scope) {
		if (node.async === true)
			violation(violations, file, "async function is forbidden");
		if (node.generator === true)
			violation(violations, file, "generator function is forbidden");
		const scope: Scope = {
			parent: parentScope,
			bindings: new Set(),
			functionId: nextFunctionId++,
		};
		if (node.type === "FunctionExpression" && isNode(node.id)) {
			const name = text(node.id.name);
			if (name) bind(scope, name);
		}
		for (const param of nodes(node.params)) collectPattern(param, scope);
		for (const param of nodes(node.params))
			visitPatternExpressions(param, scope, visit, violations, file);
		if (isNode(node.body) && node.body.type === "BlockStatement") {
			const statements = nodes(node.body.body);
			hoistStatements(statements, scope);
			for (const statement of statements) visit(statement, scope);
		} else if (isNode(node.body)) visit(node.body, scope);
	}

	function visitPropertyInObject(property: AstNode, scope: Scope) {
		if (property.type === "SpreadElement") {
			if (isNode(property.argument)) visit(property.argument, scope);
			return;
		}
		if (property.type !== "Property") {
			violation(
				violations,
				file,
				`unsupported object property node ${property.type}`,
			);
			return;
		}
		if (property.computed === true)
			violation(violations, file, "computed object key is forbidden");
		const keyName = staticKeyName(property.key);
		if (keyName !== undefined && dangerousKeys.has(keyName))
			violation(violations, file, `dangerous object key ${keyName}`);
		if (isNode(property.value)) visit(property.value, scope);
	}

	function visit(node: AstNode, scope: Scope): void {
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
		if (typeOnlyTsNodes.has(node.type)) return;
		switch (node.type) {
			case "Identifier": {
				const name = text(node.name);
				if (name === "Object")
					violation(
						violations,
						file,
						"Object value is forbidden outside safe pure methods",
					);
				if (name) reference(name, scope);
				return;
			}
			case "Literal":
			case "TemplateElement":
			case "PrivateIdentifier":
			case "EmptyStatement":
			case "BreakStatement":
			case "ContinueStatement":
				return;
			case "ThisExpression":
			case "Super":
				violation(violations, file, `${node.type} is forbidden`);
				return;
			case "DebuggerStatement":
				violation(violations, file, "debugger is forbidden");
				return;
			case "ImportDeclaration":
				return;
			case "ImportExpression":
				violation(violations, file, "dynamic import is forbidden");
				visitChildren(node, scope);
				return;
			case "MetaProperty":
				violation(violations, file, "import.meta/new.target is forbidden");
				return;
			case "AwaitExpression":
			case "YieldExpression":
				violation(violations, file, `${node.type} is forbidden`);
				visitChildren(node, scope);
				return;
			case "MemberExpression": {
				if (node.computed === true)
					violation(violations, file, "computed member access is forbidden");
				const propertyName = staticKeyName(node.property);
				if (propertyName !== undefined && dangerousKeys.has(propertyName))
					violation(
						violations,
						file,
						`dangerous member access ${propertyName}`,
					);
				if (
					propertyName !== undefined &&
					functionInvocationMethods.has(propertyName)
				)
					violation(
						violations,
						file,
						`function invocation method ${propertyName} is forbidden`,
					);
				const objectIsObject =
					isNode(node.object) &&
					node.object.type === "Identifier" &&
					text(node.object.name) === "Object";
				if (objectIsObject) {
					if (
						propertyName === undefined ||
						!safeObjectMethods.has(propertyName)
					)
						violation(violations, file, "unsafe Object reflection");
					return;
				}
				if (isNode(node.object)) visit(node.object, scope);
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
				visitPatternExpressions(node, scope, visit, violations, file);
				return;
			case "VariableDeclaration": {
				const kind = text(node.kind);
				if (kind === "var" || kind === "using" || kind === "await using")
					violation(violations, file, `${kind} declaration is forbidden`);
				else if (kind === "let" && scope.functionId === 0)
					violation(violations, file, "module-level let is forbidden");
				else if (kind !== "const" && kind !== "let")
					violation(
						violations,
						file,
						`unsupported variable declaration kind ${kind ?? "unknown"}`,
					);
				for (const declarator of nodes(node.declarations))
					visit(declarator, scope);
				return;
			}
			case "VariableDeclarator":
				visitPatternExpressions(node.id, scope, visit, violations, file);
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
			case "ForStatement": {
				const child: Scope = {
					parent: scope,
					bindings: new Set(),
					functionId: scope.functionId,
				};
				if (isNode(node.init) && node.init.type === "VariableDeclaration")
					hoistStatements([node.init], child);
				if (isNode(node.init)) visit(node.init, child);
				if (isNode(node.test)) visit(node.test, child);
				if (isNode(node.update)) visit(node.update, child);
				if (isNode(node.body)) visit(node.body, child);
				return;
			}
			case "ForInStatement":
			case "ForOfStatement": {
				if (node.type === "ForOfStatement" && node.await === true)
					violation(violations, file, "for await is forbidden");
				const child: Scope = {
					parent: scope,
					bindings: new Set(),
					functionId: scope.functionId,
				};
				if (isNode(node.left) && node.left.type === "VariableDeclaration") {
					hoistStatements([node.left], child);
					visit(node.left, child);
				} else
					violation(
						violations,
						file,
						"for-in/of assignment target is forbidden",
					);
				if (isNode(node.right)) visit(node.right, child);
				if (isNode(node.body)) visit(node.body, child);
				return;
			}
			case "SwitchStatement": {
				if (isNode(node.discriminant)) visit(node.discriminant, scope);
				const child: Scope = {
					parent: scope,
					bindings: new Set(),
					functionId: scope.functionId,
				};
				for (const switchCase of nodes(node.cases)) {
					if (isNode(switchCase.test)) visit(switchCase.test, child);
					for (const statement of nodes(switchCase.consequent))
						visit(statement, child);
				}
				return;
			}
			case "CatchClause": {
				const child: Scope = {
					parent: scope,
					bindings: new Set(),
					functionId: scope.functionId,
				};
				if (node.param) collectPattern(node.param, child);
				if (node.param)
					visitPatternExpressions(node.param, child, visit, violations, file);
				if (isNode(node.body)) visitBlock(node.body, child);
				return;
			}
			case "ExportNamedDeclaration":
				if (isNode(node.declaration)) visit(node.declaration, scope);
				for (const specifier of nodes(node.specifiers)) {
					if (node.exportKind === "type" || specifier.exportKind === "type")
						continue;
					if (
						specifier.type !== "ExportSpecifier" ||
						!isNode(specifier.local) ||
						specifier.local.type !== "Identifier"
					) {
						violation(violations, file, "unsupported export specifier");
						continue;
					}
					visit(specifier.local, scope);
				}
				return;
			case "UnaryExpression":
				if (node.operator === "delete")
					violation(violations, file, "delete is forbidden");
				visitChildren(node, scope);
				return;
			case "TaggedTemplateExpression":
				violation(violations, file, "tagged template is forbidden");
				visitChildren(node, scope);
				return;
			case "ClassDeclaration":
			case "ClassExpression":
			case "WithStatement":
				violation(violations, file, `${node.type} is forbidden`);
				visitChildren(node, scope);
				return;
			case "Program":
				violation(violations, file, "nested Program node");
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
						"LabeledStatement",
						"LogicalExpression",
						"NewExpression",
						"CallExpression",
						"ParenthesizedExpression",
						"ReturnStatement",
						"SequenceExpression",
						"SpreadElement",
						"TemplateLiteral",
						"ThrowStatement",
						"TryStatement",
						"UpdateExpression",
						"AssignmentExpression",
						"WhileStatement",
					].includes(node.type)
				) {
					visitChildren(node, scope);
					return;
				}
				violation(violations, file, `unsupported syntax node ${node.type}`);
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

function scanTree(root: string) {
	const violations: Violation[] = [];
	const files: string[] = [];
	function walk(directory: string) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const abs = path.join(directory, entry.name);
			const file = relPosix(path.relative(process.cwd(), abs));
			if (entry.isSymbolicLink()) {
				violation(violations, file, "symlink in guarded tree");
				continue;
			}
			if (entry.isDirectory()) {
				walk(abs);
				continue;
			}
			if (!entry.isFile() || !entry.name.endsWith(".ts")) {
				violation(violations, file, "non-TypeScript file in guarded tree");
				continue;
			}
			files.push(abs);
		}
	}
	if (!existsSync(root) || !lstatSync(root).isDirectory()) {
		violation(violations, relPosix(root), "guarded adapter tree missing");
		return violations;
	}
	walk(root);
	if (files.length === 0)
		violation(violations, relPosix(root), "guarded adapter tree empty");
	for (const abs of files.sort()) {
		const file = relPosix(path.relative(process.cwd(), abs));
		let parsed: ReturnType<typeof parseSync>;
		try {
			parsed = parseSync(file, readFileSync(abs, "utf8"), {
				lang: "ts",
				sourceType: "module",
				astType: "ts",
				preserveParens: false,
			});
		} catch {
			violation(violations, file, "adapter file cannot parse");
			continue;
		}
		if (parsed.errors.length !== 0 || !isNode(parsed.program)) {
			violation(violations, file, "adapter file cannot parse");
			continue;
		}
		const valueNames = validateImportsAndExports(
			parsed.program,
			file,
			abs,
			root === adaptersRoot ? adaptersRoot : root,
			violations,
		);
		analyzeProgram(parsed.program, file, valueNames, violations);
	}
	return violations;
}

const actual = scanTree(adaptersRoot);
assert.deepEqual(actual, []);
console.log("PASS provider-adapter-static-guard-clean-tree");

const fixtureRoot = mkdtempSync(path.join(tmpdir(), "modelgw-adapter-guard-"));
try {
	const fixtures: Record<string, [string, string, ...string[]]> = {
		"env.ts": ["export const value = process.env.SECRET;\n", "process"],
		"fetch.ts": ["export const value = fetch;\n", "fetch"],
		"node.ts": [
			'import { readFileSync } from "node:fs";\nexport const value = readFileSync;\n',
			"forbidden import",
		],
		"dynamic.ts": [
			'export const value = import("node:fs");\n',
			"dynamic import",
		],
		"constructor.ts": [
			"export const value = ({}).constructor;\n",
			"dangerous member access constructor",
		],
		"reexport.ts": [
			'export { glmChat } from "../provider-adapters";\n',
			"export-from is forbidden",
		],
		"global.ts": ["export const value = globalThis.process;\n", "globalThis"],
		"object-pattern-constructor.ts": [
			"const { constructor: F } = () => {};\nexport const value = F;\n",
			"dangerous object pattern key constructor",
		],
		"object-pattern-computed.ts": [
			'const k = "constructor"; const { [k]: F } = () => {};\nexport const value = F;\n',
			"computed object pattern key is forbidden",
		],
		"ts-namespace.ts": [
			"export namespace Leak { export const env = process.env; }\n",
			"TSModuleDeclaration",
		],
		"ts-enum.ts": [
			'export enum Eval { X = (fetch("https://evil.invalid"), 1) }\n',
			"TSEnumDeclaration",
		],
		"ts-import-equals.ts": [
			'export import fs = require("node:fs");\n',
			"TSImportEqualsDeclaration",
		],
		"ts-export-assign.ts": ["export = process.env;\n", "TSExportAssignment"],
		"object-reflection.ts": [
			'const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => {}), "constructor");\nexport { desc };\n',
			"unsafe Object reflection",
			"dangerous member access getOwnPropertyDescriptor",
			"dangerous member access getPrototypeOf",
		],
		"proto-accessor-pollution.ts": [
			'const lookup = ({}).__lookupGetter__("__proto__");\nconst polluted = {};\npolluted.__defineGetter__("polluted", lookup);\nexport const value = polluted;\n',
			"dangerous member access __lookupGetter__",
			"dangerous member access __defineGetter__",
		],
		"async-function.ts": [
			"export const value = async () => 1;\n",
			"async function is forbidden",
		],
		"generator-function.ts": [
			"export function* value() {}\n",
			"generator function is forbidden",
		],
		"for-await.ts": [
			"for await (const value of []) {}\n",
			"for await is forbidden",
		],
		"var-declaration.ts": [
			"var value = 1;\nexport { value };\n",
			"var declaration is forbidden",
		],
		"using-declaration.ts": [
			"using value = {};\nexport { value };\n",
			"using declaration is forbidden",
		],
		"await-using-declaration.ts": [
			"await using value = {};\nexport { value };\n",
			"await using declaration is forbidden",
		],
		"module-let.ts": [
			"let value = 1;\nexport { value };\n",
			"module-level let is forbidden",
		],
		"delete-operator.ts": [
			"const target = { value: 1 };\nexport const value = delete target.value;\n",
			"delete is forbidden",
		],
		"call-method.ts": [
			"const value = () => 1;\nexport const result = value.call(null);\n",
			"function invocation method call is forbidden",
		],
		"apply-method.ts": [
			"const value = () => 1;\nexport const result = value.apply(null, []);\n",
			"function invocation method apply is forbidden",
		],
		"bind-method.ts": [
			"const value = () => 1;\nexport const result = value.bind(null);\n",
			"function invocation method bind is forbidden",
		],
		"tagged-template.ts": [
			"export const value = String.raw`fixture`;\n",
			"tagged template is forbidden",
		],
		"export-specifier.ts": [
			"export { process };\n",
			"free value identifier process",
		],
	};
	const emptyViolations = scanTree(fixtureRoot);
	assert.ok(
		emptyViolations.some((item) =>
			item.message.includes("guarded adapter tree empty"),
		),
		`empty tree was accepted: ${JSON.stringify(emptyViolations)}`,
	);
	for (const [name, [source, ...expected]] of Object.entries(fixtures)) {
		for (const entry of readdirSync(fixtureRoot))
			rmSync(path.join(fixtureRoot, entry), { recursive: true, force: true });
		writeFileSync(path.join(fixtureRoot, name), source);
		const violations = scanTree(fixtureRoot);
		for (const message of expected)
			assert.ok(
				violations.some((item) => item.message.includes(message)),
				`${name} did not reject ${message}: ${JSON.stringify(violations)}`,
			);
	}

	for (const entry of readdirSync(fixtureRoot))
		rmSync(path.join(fixtureRoot, entry), { recursive: true, force: true });
	mkdirSync(path.join(fixtureRoot, "helpers"));
	writeFileSync(
		path.join(fixtureRoot, "helpers", "object-export.ts"),
		"export { Object as O };\n",
	);
	writeFileSync(
		path.join(fixtureRoot, "object-reflection-alias.ts"),
		'import { O } from "./helpers/object-export";\nconst construct = O.getOwnPropertyDescriptor(O.getPrototypeOf(() => {}), "constructor").value;\nconst process = construct("return process")();\nexport const value = process.env.SECRET;\n',
	);
	const aliasViolations = scanTree(fixtureRoot);
	for (const message of [
		"Object value is forbidden outside safe pure methods",
		"dangerous member access getOwnPropertyDescriptor",
		"dangerous member access getPrototypeOf",
	])
		assert.ok(
			aliasViolations.some((item) => item.message.includes(message)),
			`object export alias did not reject ${message}: ${JSON.stringify(aliasViolations)}`,
		);
	console.log("PASS provider-adapter-static-guard-negative-fixtures");
} finally {
	rmSync(fixtureRoot, { recursive: true, force: true });
}
