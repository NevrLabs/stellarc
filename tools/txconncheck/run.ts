/**
 * NEVR-1417 — txconncheck: the single-connection transaction law, as a static
 * gate. Precedent: Multica #14252 (MUL-12539) — 30 and 50 concurrent
 * chat-task completions failed a three-second limit because a transaction
 * that then queries the pool holds one connection while waiting for another;
 * the same flaw had been fixed endpoint-at-a-time five times before, so their
 * PR also shipped `server/cmd/txconncheck`, a CI check that follows calls
 * from every open transaction and reports any that reach the pool. This is
 * that class of guard for stellarc.
 *
 * The law: code that holds a transaction never asks a pool for a second
 * connection. Checks and lookups inside a transaction take the transaction's
 * queries; reads meant for after an abandoned write happen after rollback.
 *
 * Production trees walked (scenario fixtures — `*-check.ts`,
 * `*-fixture.ts`, `check-harness.ts`, `.d.ts` — are not the law's subject):
 *   packages/core-auth/src, apps/stellarc-auth/src, apps/llmgw/src,
 *   apps/toolgw/src, apps/stellarc-gateway/src
 *
 * Transaction openers recognised:
 *   - postgres.js:      `<sql>.begin(cb)`, `<store>.transaction(cb)`,
 *                       `tx.savepoint(cb)` (same connection: walked, not
 *                       flagged), `store.admissionTransaction((tx, run) => …)`
 *                       and the local `admission` consts that build it
 *   - Effect:           `sql.withTransaction(effect)` and the auth helpers
 *                       `transaction/managed/whole(sql, work)` from
 *                       apps/stellarc-auth/src/db.ts
 *
 * From each opener the walk follows handles into callbacks and pre-commit
 * helpers (calls, parameter callbacks resolved at their call sites,
 * `Effect.contextWith` bridges, savepoints). A pool reach is an awaited pool
 * query, a nested opener, an Effect runner without the transaction's
 * context, or a call to a pool-classified function without the transaction
 * threaded — see walk.ts for the exact shapes.
 *
 * Suppression: `// txconncheck:allow <reason>` on the offending line or the
 * line above. A suppression without a reason, or one that no longer
 * suppresses anything, is itself an error — a silencing comment that no
 * longer does anything must not survive (the Multica rule).
 *
 *   bun run txconncheck            # walks the repo at cwd (or pass a root)
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import {
	type Dialect,
	isFunctionNode,
	isNode,
	lineOf,
	nodes,
	patternNames,
	resolve as resolveBinding,
	text,
	visitNode,
	type WalkContext,
	walkFunctionBody,
} from "./walk.ts";

export type AstNode = { type: string; [key: string]: unknown };

export interface Binding {
	kind:
		| "param"
		| "local"
		| "import"
		| "pool"
		| "safeContext"
		| "safeRunner"
		| "txAlias";
	position?: number;
	init?: AstNode;
	importFile?: string | null;
	imported?: string;
}

export interface Scope {
	parent: Scope | undefined;
	vars: Map<string, Binding>;
}

export interface FnInfo {
	id: number;
	name: string;
	file: string;
	node: AstNode;
	params: AstNode[];
	poolFixed: boolean;
	poolViaParams: Set<number>;
}

export interface Violation {
	file: string;
	line: number;
	message: string;
}

export interface Index {
	fnsByName: Map<string, FnInfo[]>;
	methodsByName: Map<string, FnInfo[]>;
	callSitesByName: Map<string, AstNode[]>;
}

interface OpenerSite {
	file: string;
	line: number;
	kind: string;
	region: AstNode;
	scope: Scope;
}

const WALKED_TREES = [
	"packages/core-auth/src",
	"apps/stellarc-auth/src",
	"apps/llmgw/src",
	"apps/toolgw/src",
	"apps/stellarc-gateway/src",
];
const EXCLUDED =
	/(?:^|\/)(?:[^/]*-check\.ts|[^/]*-fixture\.ts|check-harness\.ts|[^/]*\.d\.ts|[^/]*\.test\.ts)$/;
const DB_FILE = "apps/stellarc-auth/src/db.ts";
const DB_OPENERS = new Set(["transaction", "managed", "whole"]);
const TX_PARAM_NAMES = new Set(["tx", "closing", "inner", "savepoint"]);
const _RUNNER_PARAM_NAMES = new Set(["run", "runSql"]);
const SUPPRESSION = /txconncheck:allow(?::|\s)?\s*(.*)$/;
const SUPPRESSION_REASON_REQUIRED = /txconncheck:allow(?::|\s)\s*(\S.*)/;

const files: FileData[] = [];
const fileByRel = new Map<string, FileData>();
const fnFile = new Map<AstNode, FileData>();
const fnSnapshots = new Map<AstNode, Scope>();
const openerSites: OpenerSite[] = [];
const index: Index = {
	fnsByName: new Map(),
	methodsByName: new Map(),
	callSitesByName: new Map(),
};
const violations: Violation[] = [];
let nextFnId = 1;

const relPath = (absolute: string): string =>
	absolute.split("\\").join("/").replace(`${process.cwd()}/`, "");

export class FileData {
	readonly path: string;
	readonly rel: string;
	readonly program: AstNode;
	readonly parentMap = new Map<AstNode, AstNode>();
	readonly imports = new Map<
		string,
		{ file: string | null; imported: string }
	>();
	readonly moduleScope: Scope = { parent: undefined, vars: new Map() };
	readonly functions: FnInfo[] = [];
	readonly source: string;
	private readonly lineStarts: number[] = [];

	constructor(path: string, rel: string, source: string) {
		this.path = path;
		this.rel = rel;
		this.source = source;
		this.lineStarts.push(0);
		for (let i = 0; i < source.length; i++)
			if (source.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
		this.program = parseSync(path, source, {
			lang: "ts",
			sourceType: "module",
			astType: "ts",
			preserveParens: false,
		}).program as unknown as AstNode;
		this.buildParentMap(this.program);
		this.collectImports();
		this.collectModuleBindings();
	}

	lineOffset(offset: number): number {
		let low = 0;
		let high = this.lineStarts.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (this.lineStarts[mid] <= offset) low = mid;
			else high = mid - 1;
		}
		return low;
	}

	private buildParentMap(root: AstNode) {
		const stack: AstNode[] = [root];
		while (stack.length) {
			const node = stack.pop() as AstNode;
			for (const value of Object.values(node)) {
				if (Array.isArray(value)) {
					for (const item of value)
						if (isNode(item)) {
							this.parentMap.set(item, node);
							stack.push(item);
						}
				} else if (isNode(value)) {
					this.parentMap.set(value, node);
					stack.push(value);
				}
			}
		}
	}

	private resolveSpecifier(specifier: string): string | null {
		if (!specifier.startsWith(".") && !specifier.startsWith("/")) return null;
		const base = resolve(dirname(this.path), specifier);
		for (const candidate of [`${base}.ts`, base, `${base}/index.ts`]) {
			if (candidate === this.path) return candidate;
			if (fileExists(candidate)) return candidate;
		}
		return null;
	}

	private collectImports() {
		for (const statement of nodes(this.program.body)) {
			if (statement.type !== "ImportDeclaration") continue;
			const specifier = isNode(statement.source)
				? text(statement.source.value)
				: undefined;
			if (!specifier) continue;
			const file = this.resolveSpecifier(specifier);
			for (const specifierNode of nodes(statement.specifiers)) {
				const local = isNode(specifierNode.local)
					? text(specifierNode.local.name)
					: undefined;
				if (!local) continue;
				const imported =
					specifierNode.type === "ImportDefaultSpecifier"
						? "default"
						: isNode(specifierNode.imported)
							? (text(specifierNode.imported.name) ?? "default")
							: local;
				this.imports.set(local, { file, imported });
				this.moduleScope.vars.set(local, {
					kind: "import",
					importFile: file,
					imported,
				});
			}
		}
	}

	private collectModuleBindings() {
		for (const statement of nodes(this.program.body)) {
			const declaration =
				(statement.type === "ExportNamedDeclaration" ||
					statement.type === "ExportDefaultDeclaration") &&
				isNode(statement.declaration)
					? statement.declaration
					: statement;
			if (declaration.type !== "VariableDeclaration") continue;
			for (const declarator of nodes(declaration.declarations)) {
				const init = isNode(declarator.init) ? declarator.init : undefined;
				const binding = moduleBindingOf(init, this);
				for (const name of patternNames(
					isNode(declarator.id) ? declarator.id : declarator,
				))
					this.moduleScope.vars.set(name, binding);
			}
		}
	}
}

function fileExists(path: string): boolean {
	try {
		readFileSync(path);
		return true;
	} catch {
		return false;
	}
}

/** A module-level binding is the pool when built from postgres.js,
 * `new Pool`, `openDatabase`, or another store's `sql`. */
function moduleBindingOf(init: AstNode | undefined, file: FileData): Binding {
	if (!init) return { kind: "local", init };
	if (init.type === "CallExpression") {
		const callee = isNode(init.callee) ? init.callee : undefined;
		if (callee?.type === "Identifier" && text(callee.name) === "postgres")
			return { kind: "pool", init };
		if (callee?.type === "Identifier" && text(callee.name) === "openDatabase")
			return { kind: "pool", init };
		const imported =
			callee?.type === "Identifier"
				? file.imports.get(text(callee.name) ?? "")
				: undefined;
		if (
			imported?.file &&
			relPath(imported.file) === DB_FILE &&
			imported.imported === "openDatabase"
		)
			return { kind: "pool", init };
		return { kind: "local", init };
	}
	if (init.type === "NewExpression") {
		const callee = isNode(init.callee) ? init.callee : undefined;
		if (callee?.type === "Identifier" && text(callee.name) === "Pool")
			return { kind: "pool", init };
		return { kind: "local", init };
	}
	if (
		init.type === "MemberExpression" &&
		isNode(init.property) &&
		text(init.property.name) === "sql"
	)
		return { kind: "pool", init };
	return { kind: "local", init };
}

function recordFunction(
	file: FileData,
	node: AstNode,
	name: string,
	isMethod: boolean,
) {
	const info: FnInfo = {
		id: nextFnId++,
		name,
		file: file.rel,
		node,
		params: nodes(node.params),
		poolFixed: false,
		poolViaParams: new Set(),
	};
	file.functions.push(info);
	const registry = isMethod ? index.methodsByName : index.fnsByName;
	const list = registry.get(name) ?? [];
	list.push(info);
	registry.set(name, list);
}

function registerCallSite(call: AstNode, _file: FileData) {
	const callee = isNode(call.callee) ? call.callee : undefined;
	if (!callee) return;
	const name =
		callee.type === "Identifier"
			? text(callee.name)
			: callee.type === "MemberExpression" && isNode(callee.property)
				? text(callee.property.name)
				: undefined;
	if (!name) return;
	const list = index.callSitesByName.get(name) ?? [];
	list.push(call);
	index.callSitesByName.set(name, list);
}

/** Document-order walk: snapshot scopes, index named functions, call sites,
 * and transaction openers. */
function collectAstFacts(file: FileData) {
	const scopeStack: Scope[] = [file.moduleScope];
	const currentScope = () => scopeStack[scopeStack.length - 1] as Scope;

	const enterFunction = (
		node: AstNode,
		name: string | undefined,
		isMethod: boolean,
	) => {
		fnFile.set(node, file);
		fnSnapshots.set(node, currentScope());
		if (name) recordFunction(file, node, name, isMethod);
		const scope: Scope = { parent: currentScope(), vars: new Map() };
		nodes(node.params).forEach((param, position) => {
			for (const pname of patternNames(param))
				scope.vars.set(pname, { kind: "param", position });
		});
		scopeStack.push(scope);
	};

	const visit = (node: AstNode) => {
		switch (node.type) {
			case "FunctionDeclaration": {
				const id = isNode(node.id) ? text(node.id.name) : undefined;
				currentScope().vars.set(id ?? `fn${nextFnId}`, {
					kind: "local",
					init: node,
				});
				enterFunction(node, id, false);
				const body = isNode(node.body) ? node.body : undefined;
				if (body) for (const statement of nodes(body.body)) visit(statement);
				scopeStack.pop();
				return;
			}
			case "ArrowFunctionExpression":
			case "FunctionExpression": {
				const parent = file.parentMap.get(node);
				const name = functionValueName(node, parent);
				enterFunction(node, name, parent?.type === "Property");
				const body = isNode(node.body) ? node.body : undefined;
				if (body?.type === "BlockStatement")
					for (const statement of nodes(body.body)) visit(statement);
				else if (body) visit(body);
				scopeStack.pop();
				return;
			}
			case "VariableDeclaration": {
				for (const declarator of nodes(node.declarations)) {
					const init = isNode(declarator.init) ? declarator.init : undefined;
					if (init) visit(init);
					const binding = localBindingOf(init, file, currentScope());
					for (const name of patternNames(
						isNode(declarator.id) ? declarator.id : declarator,
					))
						currentScope().vars.set(name, binding);
				}
				return;
			}
			case "CallExpression": {
				registerCallSite(node, file);
				maybeOpenerSite(node, file);
				for (const child of childNodes(node)) visit(child);
				return;
			}
			case "ExportNamedDeclaration":
			case "ExportDefaultDeclaration": {
				if (isNode(node.declaration)) visit(node.declaration);
				return;
			}
			default: {
				for (const child of childNodes(node)) visit(child);
			}
		}
	};

	visit(file.program);
}

function childNodes(node: AstNode): AstNode[] {
	const out: AstNode[] = [];
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const item of value) if (isNode(item)) out.push(item);
		} else if (isNode(value)) out.push(value);
	}
	return out;
}

function functionValueName(
	node: AstNode,
	parent: AstNode | undefined,
): string | undefined {
	if (!parent) return undefined;
	if (
		parent.type === "VariableDeclarator" &&
		isNode(parent.id) &&
		parent.id.type === "Identifier"
	)
		return text(parent.id.name);
	if (parent.type === "Property") {
		const key = isNode(parent.key) ? text(parent.key.name) : undefined;
		return key ?? undefined;
	}
	if (parent.type === "ReturnStatement") {
		let current: AstNode = parent;
		let ancestor: AstNode | undefined = node;
		while (ancestor) {
			const up = fileForNode(node)?.parentMap.get(current);
			if (!up) break;
			if (
				(up.type === "VariableDeclarator" &&
					isNode(up.id) &&
					up.id.type === "Identifier") ||
				(up.type === "FunctionDeclaration" && isNode(up.id))
			) {
				const id = up.type === "VariableDeclarator" ? up.id : up.id;
				return id?.type === "Identifier"
					? (text(id.name) ?? undefined)
					: undefined;
			}
			current = up;
			ancestor = up;
		}
	}
	return undefined;
}

function fileForNode(node: AstNode): FileData | undefined {
	return fnFile.get(node);
}

function localBindingOf(
	init: AstNode | undefined,
	file: FileData,
	scope: Scope,
): Binding {
	if (!init) return { kind: "local" };
	if (
		init.type === "MemberExpression" &&
		isNode(init.property) &&
		text(init.property.name) === "sql"
	)
		return { kind: "pool", init };
	if (init.type === "CallExpression" || init.type === "NewExpression")
		return moduleBindingOf(init, file);
	if (init.type === "Identifier") {
		const resolved = resolveBinding(scope, text(init.name) ?? "");
		if (
			resolved?.binding.kind === "param" ||
			resolved?.binding.kind === "txAlias"
		)
			return { kind: "txAlias", position: resolved.binding.position };
	}
	if (
		init.type === "YieldExpression" &&
		isNode(init.argument) &&
		init.argument.type === "Identifier" &&
		text(init.argument.name) === "SqlClient"
	)
		return { kind: "local", init };
	return { kind: "local", init };
}

function maybeOpenerSite(call: AstNode, file: FileData) {
	const callee = isNode(call.callee) ? call.callee : undefined;
	if (!callee) return;
	const argumentsList = nodes(call.arguments);
	const scope = fnSnapshots.get(call) ?? file.moduleScope;
	if (callee.type === "MemberExpression") {
		const property = isNode(callee.property)
			? text(callee.property.name)
			: undefined;
		if (
			property === "begin" ||
			property === "transaction" ||
			property === "admissionTransaction"
		) {
			const region = argumentsList[0];
			if (region && isFunctionNode(region))
				openerSites.push({
					file: file.rel,
					line: lineOf(file, call),
					kind: property,
					region,
					scope,
				});
			return;
		}
		if (property === "withTransaction") {
			const region = argumentsList[0];
			if (region)
				openerSites.push({
					file: file.rel,
					line: lineOf(file, call),
					kind: "withTransaction",
					region,
					scope,
				});
		}
		return;
	}
	if (callee.type === "Identifier") {
		const name = text(callee.name) ?? "";
		const imported = file.imports.get(name);
		if (
			imported?.file &&
			relPath(imported.file) === DB_FILE &&
			DB_OPENERS.has(imported.imported ?? "")
		) {
			const region = argumentsList[1];
			if (region)
				openerSites.push({
					file: file.rel,
					line: lineOf(file, call),
					kind: `db.${imported.imported}`,
					region,
					scope,
				});
			return;
		}
		if (name === "admission") {
			const region = argumentsList[0];
			if (region && isFunctionNode(region))
				openerSites.push({
					file: file.rel,
					line: lineOf(file, call),
					kind: "admission",
					region,
					scope,
				});
		}
	}
}

function collectFiles(root: string) {
	for (const tree of WALKED_TREES) {
		const abs = join(root, tree);
		const walk = (directory: string) => {
			for (const entry of readdirSync(directory, { withFileTypes: true })) {
				const absPath = join(directory, entry.name);
				if (entry.isDirectory()) {
					walk(absPath);
					continue;
				}
				if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
				const rel = relPath(absPath);
				if (EXCLUDED.test(rel)) continue;
				const source = readFileSync(absPath, "utf8");
				const file = new FileData(absPath, rel, source);
				files.push(file);
				fileByRel.set(rel, file);
			}
		};
		walk(abs);
	}
}

// --- classification fixpoint ------------------------------------------------------------------

function classifyAll() {
	const allFns = files.flatMap((file) => file.functions);
	let changed = true;
	let pass = 0;
	while (changed && pass <= allFns.length + 1) {
		changed = false;
		pass++;
		for (const info of allFns) {
			const fixedBefore = info.poolFixed;
			const viaBefore = info.poolViaParams.size;
			const file = fnFile.get(info.node);
			if (!file) continue;
			const ctx: WalkContext = {
				file,
				classify: true,
				target: info,
				dialect: dialectForFile(file),
				handles: new Set(),
				runners: new Set(),
				safeContexts: new Set(),
				composingSql: new Set(),
				visited: new Set(),
				violations,
				index,
				fnFile,
				fnSnapshots,
			};
			walkFunctionBody(ctx, info.node);
			if (
				info.poolFixed !== fixedBefore ||
				info.poolViaParams.size !== viaBefore
			)
				changed = true;
		}
	}
}

// --- region walks -----------------------------------------------------------------------------

function dialectForFile(file: FileData): Dialect {
	// The auth app's `sql` is @effect/sql's client: statements are lazy
	// Effects routed by fiber context. Every file that names ./db — openers,
	// the pool runner, or just the Sql type — composes that way.
	const namesDbFile = [...file.imports.values()].some(
		(binding) => binding.file && relPath(binding.file) === DB_FILE,
	);
	if (namesDbFile) return "effect";
	if (file.source.includes("withTransaction")) return "effect";
	if (file.source.includes("admissionTransaction")) return "admission";
	return "postgres";
}

function walkRegionRoot(
	file: FileData,
	region: AstNode,
	scope: Scope,
	dialect: Dialect,
	admission: boolean,
) {
	const ctx: WalkContext = {
		file,
		classify: false,
		dialect,
		handles: new Set(),
		runners: new Set(),
		safeContexts: new Set(),
		composingSql: new Set(),
		visited: new Set(),
		violations,
		index,
		fnFile,
		fnSnapshots,
	};
	if (isFunctionNode(region)) {
		const childScope: Scope = {
			parent: fnSnapshots.get(region) ?? scope,
			vars: new Map(),
		};
		nodes(region.params).forEach((param, position) => {
			for (const name of patternNames(param)) {
				childScope.vars.set(name, { kind: "param", position });
				if (admission && position === 0) ctx.handles.add(name);
				if (admission && position === 1) ctx.runners.add(name);
				if (!admission && position === 0) ctx.handles.add(name);
			}
		});
		const inner: WalkContext = { ...ctx, rootScope: childScope };
		const body = isNode(region.body) ? region.body : undefined;
		if (body?.type === "BlockStatement")
			for (const statement of nodes(body.body))
				visitNode(inner, statement, childScope);
		else if (body) visitNode(inner, body, childScope);
		return;
	}
	visitNode(ctx, region, scope);
}

/** Regions whose handle arrives by convention: a function whose first
 * parameter is a transaction handle (`tx`, `closing`, `inner`) is
 * transaction-context code and gets walked as a region. Runner-named
 * parameters do not seed regions — a thunk is not a transaction context, and
 * the call-graph classification already checks those call sites. */
function walkConventionRegions(walked: Set<AstNode>) {
	for (const [node, file] of fnFile) {
		if (walked.has(node)) continue;
		const first = nodes(node.params)[0];
		if (!first) continue;
		const names = patternNames(first);
		if (!names.some((name) => TX_PARAM_NAMES.has(name))) continue;
		walked.add(node);
		walkRegionRoot(
			file,
			node,
			fnSnapshots.get(node) ?? file.moduleScope,
			dialectForFile(file),
			false,
		);
	}
}

// --- suppressions -----------------------------------------------------------------------------

interface Suppression {
	file: string;
	line: number;
	reason: string;
	used: boolean;
}

function collectSuppressions(): Suppression[] {
	const out: Suppression[] = [];
	for (const file of files) {
		const lines = file.source.split("\n");
		lines.forEach((lineText, i) => {
			const match = SUPPRESSION.exec(lineText);
			if (!match) return;
			out.push({
				file: file.rel,
				line: i + 1,
				reason: (match[1] ?? "")
					.trim()
					.replace(/\*\/\s*$/, "")
					.trim(),
				used: false,
			});
		});
	}
	return out;
}

function applySuppressions(suppressions: Suppression[]): Violation[] {
	const kept: Violation[] = [];
	for (const violation of violations) {
		const match = suppressions.find(
			(suppression) =>
				!suppression.used &&
				suppression.file === violation.file &&
				(suppression.line === violation.line ||
					suppression.line + 1 === violation.line),
		);
		if (match) {
			match.used = true;
			continue;
		}
		kept.push(violation);
	}
	const errors: Violation[] = [];
	for (const suppression of suppressions) {
		const reasonOk = SUPPRESSION_REASON_REQUIRED.exec(
			files.find((file) => file.rel === suppression.file)?.source.split("\n")[
				suppression.line - 1
			] ?? "",
		);
		if (!suppression.reason || !reasonOk)
			errors.push({
				file: suppression.file,
				line: suppression.line,
				message:
					"txconncheck:allow suppression carries no reason — give one or delete the comment",
			});
		else if (!suppression.used)
			errors.push({
				file: suppression.file,
				line: suppression.line,
				message: `dead suppression (reason: ${suppression.reason}) — it no longer suppresses anything; delete it`,
			});
	}
	return [...kept, ...errors];
}

// --- CLI --------------------------------------------------------------------------------------

export function run(rootArg?: string): {
	violations: Violation[];
	sites: number;
	regions: number;
	files: number;
	poolClassified: number;
	threaded: number;
	siteLines: string[];
} {
	const root = resolve(
		rootArg ??
			process.argv.slice(2).find((argument) => !argument.startsWith("--")) ??
			process.cwd(),
	);
	const previousCwd = process.cwd();
	process.chdir(root);
	try {
		collectFiles(root);
		for (const file of files) collectAstFacts(file);
		classifyAll();
		const walked = new Set<AstNode>();
		for (const site of openerSites) {
			const file = fileByRel.get(site.file);
			if (!file || walked.has(site.region)) continue;
			walked.add(site.region);
			const dialect: Dialect =
				site.kind === "withTransaction" || site.kind.startsWith("db.")
					? "effect"
					: site.kind === "admissionTransaction" || site.kind === "admission"
						? "admission"
						: "postgres";
			walkRegionRoot(
				file,
				site.region,
				site.scope,
				dialect,
				site.kind === "admissionTransaction" || site.kind === "admission",
			);
		}
		walkConventionRegions(walked);
		const suppressions = collectSuppressions();
		const final = applySuppressions(suppressions);
		return {
			violations: final,
			sites: openerSites.length,
			regions: walked.size,
			files: files.length,
			poolClassified: files
				.flatMap((file) => file.functions)
				.filter((info) => info.poolFixed).length,
			threaded: files
				.flatMap((file) => file.functions)
				.filter((info) => info.poolViaParams.size > 0).length,
			siteLines: openerSites
				.map((site) => `${site.file}:${site.line} ${site.kind}`)
				.sort(),
		};
	} finally {
		process.chdir(previousCwd);
	}
}

export function main(): number {
	const dumpSites = process.argv.includes("--dump-sites");
	const result = run(dumpSites ? process.argv[3] : undefined);
	if (dumpSites) {
		for (const line of result.siteLines) console.log(line);
		return 0;
	}
	const siteKinds = new Map<string, number>();
	for (const site of openerSites)
		siteKinds.set(site.kind, (siteKinds.get(site.kind) ?? 0) + 1);
	const census = [...siteKinds.entries()]
		.map(([kind, count]) => `${count} ${kind}`)
		.join(", ");
	console.error(
		`txconncheck: ${result.sites} transaction sites (${census}) across ${result.files} production files; ` +
			`${result.regions} regions walked; ${result.poolClassified} pool-reaching functions, ${result.threaded} transaction-threaded.`,
	);
	if (result.violations.length > 0) {
		console.error(
			`\nFAIL — ${result.violations.length} violation(s) of the single-connection transaction law:\n`,
		);
		for (const violation of result.violations)
			console.error(
				`  ${violation.file}:${violation.line}: ${violation.message}`,
			);
		return 1;
	}
	console.error(
		"PASS — every transaction statement is routed through its own transaction.",
	);
	return 0;
}

if (import.meta.main) {
	process.exit(main());
}
