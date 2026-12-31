/**
 * txconncheck — the walk engine (see tools/txconncheck/run.ts for the law and
 * the CLI). One visitor, two modes:
 *
 *  - classify mode: computes each function's pool classification (own
 *    transaction / pool query, or which parameters it queries through) — the
 *    fixpoint in run.ts iterates it until stable.
 *  - report mode: walks a transaction region (the opener callback and
 *    everything it follows into) and records a violation at every pool reach.
 *
 * Postgres.js templates are lazy: `sql\`\`` builds a thenable and only touches
 * the pool when awaited/then'd at that site, so "executing" (see
 * isExecuting) is what counts — a template that is merely composed into a
 * larger query, or returned for a caller outside the transaction to await,
 * is not a reach. Effect `sql\`\`` statements are always lazy and routed by
 * fiber context, so in effect-dialect regions only runner-context mistakes
 * can reach the pool; templates are skipped there.
 */

import type {
	AstNode,
	Binding,
	FileData,
	FnInfo,
	Index,
	Scope,
	Violation,
} from "./run.ts";

export type Dialect = "postgres" | "admission" | "effect";

const OPENER_PROPERTIES = new Set([
	"begin",
	"transaction",
	"admissionTransaction",
	"withTransaction",
]);
const RUNNER_PROPERTIES = new Set(["runPromise", "runSync", "runFork"]);
const POOL_ACQUIRE_PROPERTIES = new Set(["query", "connect"]);
const THEN_CHAIN_PROPERTIES = new Set(["then", "catch", "finally"]);
const TX_PARAM_NAMES = new Set(["tx", "closing", "inner", "savepoint"]);
const RUNNER_PARAM_NAMES = new Set(["run", "runSql"]);
const DB_FILE = "apps/stellarc-auth/src/db.ts";
const DB_OPENERS = new Set(["transaction", "managed", "whole"]);
const DB_RUNNER = "run";

export interface WalkContext {
	file: FileData;
	classify: boolean;
	/** classify mode: the function being classified */
	target?: FnInfo;
	/** report mode: region dialect */
	dialect: Dialect;
	/** report mode: the region root's parameter scope (distance-0 params) */
	rootScope?: Scope;
	/** parameter/local names bound to the transaction handle */
	handles: Set<string>;
	/** parameter/local names bound to a runner that routes to the transaction */
	runners: Set<string>;
	/** names bound to a context captured inside the transaction */
	safeContexts: Set<string>;
	/** names of params bound from SqlClient (composing statements) */
	composingSql: Set<string>;
	/** every function node already followed in this region (loop guard) */
	visited: Set<AstNode>;
	violations: Violation[];
	index: Index;
	fnFile: Map<AstNode, FileData>;
	fnSnapshots: Map<AstNode, Scope>;
}

export const isNode = (value: unknown): value is AstNode =>
	!!value &&
	typeof value === "object" &&
	!Array.isArray(value) &&
	typeof (value as AstNode).type === "string";
export const nodes = (value: unknown): AstNode[] =>
	Array.isArray(value) ? value.filter(isNode) : [];
export const text = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

export function isFunctionNode(node: AstNode): boolean {
	return (
		node.type === "ArrowFunctionExpression" ||
		node.type === "FunctionExpression" ||
		node.type === "FunctionDeclaration"
	);
}

export function patternNames(pattern: AstNode): string[] {
	const out: string[] = [];
	const walk = (node: AstNode) => {
		if (node.type === "Identifier") {
			const name = text(node.name);
			if (name) out.push(name);
			return;
		}
		if (node.type === "ObjectPattern")
			for (const property of nodes(node.properties)) {
				if (property.type === "RestElement" && isNode(property.argument))
					walk(property.argument);
				else if (property.type === "Property" && isNode(property.value))
					walk(property.value);
			}
		if (node.type === "ArrayPattern")
			for (const element of nodes(node.elements)) if (element) walk(element);
		if (node.type === "AssignmentPattern" && isNode(node.left)) walk(node.left);
		if (node.type === "RestElement" && isNode(node.argument))
			walk(node.argument);
	};
	walk(pattern);
	return out;
}

export function resolve(
	scope: Scope,
	name: string,
): { binding: Binding; scope: Scope } | undefined {
	let current: Scope | undefined = scope;
	while (current) {
		const binding = current.vars.get(name);
		if (binding) return { binding, scope: current };
		current = current.parent;
	}
	return undefined;
}

export function lineOf(file: FileData, node: AstNode): number {
	const start = typeof node.start === "number" ? node.start : 0;
	return file.lineOffset(start) + 1;
}

function paramNameAt(fn: AstNode, position: number): string | undefined {
	const param = nodes(fn.params)[position];
	if (param?.type === "Identifier") return text(param.name);
	if (
		param?.type === "AssignmentPattern" &&
		isNode(param.left) &&
		param.left.type === "Identifier"
	)
		return text(param.left.name);
	return undefined;
}

/** `Effect.flatMap(SqlClient, (sql) => …)` — the callback's params compose
 * statements; they are not the pool. */
function isSqlClientCallback(fn: AstNode, file: FileData): boolean {
	const parent = file.parentMap.get(fn);
	if (parent?.type !== "CallExpression") return false;
	if (!nodes(parent.arguments).some((argument) => argument === fn))
		return false;
	const callee = isNode(parent.callee) ? parent.callee : undefined;
	if (callee?.type !== "MemberExpression") return false;
	const property = isNode(callee.property)
		? text(callee.property.name)
		: undefined;
	if (property !== "flatMap" && property !== "map" && property !== "andThen")
		return false;
	const firstArgument = nodes(parent.arguments)[0];
	return (
		!!firstArgument &&
		firstArgument.type === "Identifier" &&
		text(firstArgument.name) === "SqlClient"
	);
}

function isEffectCombinatorCall(call: AstNode): boolean {
	const callee = isNode(call.callee) ? call.callee : undefined;
	if (callee?.type !== "MemberExpression") return false;
	const object = isNode(callee.object) ? callee.object : undefined;
	const property = isNode(callee.property)
		? text(callee.property.name)
		: undefined;
	return (
		!!object &&
		object.type === "Identifier" &&
		object.name === "Effect" &&
		property === "gen"
	);
}

/** A template touches the pool only where it is executed: awaited here, or
 * then'd directly, or handed through a plain container to an await. A
 * template composed into another query, or returned for a caller outside the
 * transaction to await, is lazy and not a reach at this site. */
function isExecuting(
	ctx: WalkContext,
	file: FileData,
	template: AstNode,
): boolean {
	let current: AstNode = template;
	let parent: AstNode | undefined = file.parentMap.get(current);
	while (parent) {
		if (parent.type === "AwaitExpression") return true;
		if (parent.type === "MemberExpression") {
			const grand = file.parentMap.get(parent);
			const grandProperty =
				grand?.type === "CallExpression" &&
				isNode(grand.callee) &&
				grand.callee.type === "MemberExpression" &&
				isNode(grand.callee.property)
					? text(grand.callee.property.name)
					: undefined;
			if (
				grand?.type === "CallExpression" &&
				grandProperty &&
				THEN_CHAIN_PROPERTIES.has(grandProperty)
			)
				return true;
			return false;
		}
		if (parent.type === "ReturnStatement") return false;
		if (parent.type === "VariableDeclarator") return false;
		if (parent.type === "CallExpression") {
			const callee = isNode(parent.callee) ? parent.callee : undefined;
			if (callee?.type === "Identifier") {
				const name = text(callee.name) ?? "";
				if (ctx.runners.has(name) || ctx.handles.has(name)) return false;
				if (name === "Effect") return false;
			}
			if (callee?.type === "MemberExpression" && isEffectCombinatorCall(parent))
				return false;
			current = parent;
			parent = file.parentMap.get(current);
			continue;
		}
		if (
			parent.type === "ArrayExpression" ||
			parent.type === "ObjectExpression" ||
			parent.type === "NewExpression"
		) {
			current = parent;
			parent = file.parentMap.get(current);
			continue;
		}
		return false;
	}
	return false;
}

function op(ctx: WalkContext, node: AstNode, message: string) {
	if (ctx.classify) {
		if (ctx.target) ctx.target.poolFixed = true;
		return;
	}
	const line = lineOf(ctx.file, node);
	const duplicate = ctx.violations.some(
		(violation) =>
			violation.file === ctx.file.rel &&
			violation.line === line &&
			violation.message === message,
	);
	if (!duplicate) ctx.violations.push({ file: ctx.file.rel, line, message });
}

function relPath(absolute: string): string {
	return absolute.split("\\").join("/").replace(`${process.cwd()}/`, "");
}

// --- the visitor ------------------------------------------------------------------------------

export function visitNode(ctx: WalkContext, node: AstNode, scope: Scope) {
	switch (node.type) {
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ArrowFunctionExpression": {
			enterFunction(ctx, node, scope);
			return;
		}
		case "VariableDeclaration": {
			for (const declarator of nodes(node.declarations)) {
				const init = isNode(declarator.init) ? declarator.init : undefined;
				if (init) visitNode(ctx, init, scope);
				bindDeclaration(ctx, declarator, init, scope);
			}
			return;
		}
		case "TaggedTemplateExpression": {
			checkTemplate(ctx, node, scope);
			for (const child of childNodes(node)) visitNode(ctx, child, scope);
			return;
		}
		case "CallExpression": {
			checkCall(ctx, node, scope);
			for (const child of childNodes(node)) visitNode(ctx, child, scope);
			return;
		}
		case "ImportDeclaration":
			return;
		default: {
			for (const child of childNodes(node)) visitNode(ctx, child, scope);
		}
	}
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

function enterFunction(ctx: WalkContext, node: AstNode, scope: Scope) {
	const file = ctx.file;
	const childScope: Scope = { parent: scope, vars: new Map() };
	const params = nodes(node.params);
	const namesByPosition: string[][] = params.map((param) =>
		patternNames(param),
	);
	params.forEach((_param, position) => {
		for (const name of namesByPosition[position])
			childScope.vars.set(name, { kind: "param", position });
	});
	// name seeds are scoped: restore the region's own seeds when the
	// function's parameters leave scope (a nested `tx` must not delete the
	// region root's handle for the code that follows it).
	const savedHandles = new Set(ctx.handles);
	const savedRunners = new Set(ctx.runners);
	const savedContexts = new Set(ctx.safeContexts);
	const savedComposing = new Set(ctx.composingSql);
	const parent = file.parentMap.get(node);
	const callbackKind =
		parent?.type === "CallExpression" && isNode(parent.callee)
			? parent.callee.type === "MemberExpression"
				? text(
						isNode(parent.callee.property)
							? (parent.callee.property as AstNode).name
							: undefined,
					)
				: text(
						parent.callee.type === "Identifier"
							? (parent.callee as AstNode).name
							: undefined,
					)
			: undefined;
	const isCallbackArg =
		parent?.type === "CallExpression" && nodes(parent.arguments)[0] === node;
	// savepoint callbacks stay on the transaction's connection: handle, not reach.
	if (isCallbackArg && callbackKind === "savepoint")
		for (const name of namesByPosition[0] ?? []) ctx.handles.add(name);
	if (isCallbackArg && callbackKind === "contextWith")
		for (const name of namesByPosition[0] ?? []) ctx.safeContexts.add(name);
	// the naming convention inside a region: `tx`/`closing`/`inner` are
	// transaction handles, `run`/`runSql` are runners routed to it.
	for (const names of namesByPosition) {
		for (const name of names) {
			if (TX_PARAM_NAMES.has(name)) ctx.handles.add(name);
			if (RUNNER_PARAM_NAMES.has(name)) ctx.runners.add(name);
		}
	}
	if (isSqlClientCallback(node, file))
		for (const names of namesByPosition)
			for (const name of names) ctx.composingSql.add(name);

	const body = isNode(node.body) ? node.body : undefined;
	if (body?.type === "BlockStatement") {
		for (const statement of nodes(body.body))
			visitNode(ctx, statement, childScope);
	} else if (body) {
		visitNode(ctx, body, childScope);
	}
	ctx.handles = savedHandles;
	ctx.runners = savedRunners;
	ctx.safeContexts = savedContexts;
	ctx.composingSql = savedComposing;
}

function bindDeclaration(
	ctx: WalkContext,
	declarator: AstNode,
	init: AstNode | undefined,
	scope: Scope,
) {
	const names = patternNames(
		isNode(declarator.id) ? declarator.id : declarator,
	);
	if (!init) {
		for (const name of names) scope.vars.set(name, { kind: "local" });
		return;
	}
	if (
		init.type === "MemberExpression" &&
		isNode(init.property) &&
		text(init.property.name) === "sql"
	) {
		for (const name of names) scope.vars.set(name, { kind: "pool", init });
		return;
	}
	if (init.type === "CallExpression") {
		const callee = isNode(init.callee) ? init.callee : undefined;
		const property =
			callee?.type === "MemberExpression"
				? text(
						isNode(callee.property)
							? (callee.property as AstNode).name
							: undefined,
					)
				: undefined;
		if (property === "runPromiseWith") {
			const args = nodes(init.arguments);
			const contextArg = args[args.length - 1];
			const contextName =
				contextArg?.type === "Identifier" ? text(contextArg.name) : undefined;
			const contextSafe =
				contextName !== undefined &&
				(ctx.safeContexts.has(contextName) ||
					resolve(scope, contextName)?.binding.kind === "safeContext" ||
					contextName === "context");
			if (contextSafe) {
				for (const name of names) {
					scope.vars.set(name, { kind: "safeRunner" });
					ctx.runners.add(name);
				}
				return;
			}
		}
		if (callee?.type === "Identifier" && text(callee.name) === "postgres") {
			for (const name of names) scope.vars.set(name, { kind: "pool", init });
			return;
		}
		if (callee?.type === "Identifier" && text(callee.name) === "openDatabase") {
			for (const name of names) scope.vars.set(name, { kind: "pool", init });
			return;
		}
	}
	if (init.type === "NewExpression") {
		const callee = isNode(init.callee) ? init.callee : undefined;
		if (callee?.type === "Identifier" && text(callee.name) === "Pool") {
			for (const name of names) scope.vars.set(name, { kind: "pool", init });
			return;
		}
	}
	if (
		init.type === "YieldExpression" &&
		isNode(init.argument) &&
		init.argument.type === "Identifier" &&
		text(init.argument.name) === "SqlClient"
	) {
		for (const name of names) {
			scope.vars.set(name, { kind: "local", init });
			ctx.composingSql.add(name);
		}
		return;
	}
	if (init.type === "Identifier") {
		const name = text(init.name) ?? "";
		const resolved = resolve(scope, name);
		if (resolved?.binding.kind === "param") {
			for (const target of names)
				scope.vars.set(target, {
					kind: "txAlias",
					position: resolved.binding.position,
				});
			return;
		}
		if (
			resolved?.binding.kind === "txAlias" ||
			resolved?.binding.kind === "safeRunner"
		) {
			for (const target of names)
				scope.vars.set(target, {
					kind: resolved.binding.kind,
					position: resolved.binding.position,
				});
			if (resolved.binding.kind === "safeRunner")
				for (const target of names) ctx.runners.add(target);
			return;
		}
	}
	for (const name of names) scope.vars.set(name, { kind: "local", init });
}

function checkTemplate(ctx: WalkContext, node: AstNode, scope: Scope) {
	// Effect statements are lazy and routed by fiber context; in effect
	// dialects only runner-context mistakes can reach the pool.
	if (ctx.dialect === "effect") return;
	const outcome = templateOutcome(ctx, node);
	if (outcome === "compose") return;
	const tag = isNode(node.tag) ? node.tag : undefined;
	if (!tag) return;
	if (
		tag.type === "MemberExpression" &&
		isNode(tag.property) &&
		text(tag.property.name) === "sql"
	) {
		op(
			ctx,
			node,
			`pool query via ${memberText(tag)} — take the transaction's queries instead`,
		);
		return;
	}
	if (tag.type !== "Identifier") return;
	const name = text(tag.name) ?? "";
	const resolved = resolve(scope, name);
	if (!resolved) return;
	const binding = resolved.binding;
	if (binding.kind === "pool") {
		op(ctx, node, `pool query on ${name} inside a transaction`);
		return;
	}
	if (
		binding.kind === "safeRunner" ||
		binding.kind === "safeContext" ||
		binding.kind === "txAlias"
	)
		return;
	if (
		ctx.handles.has(name) ||
		ctx.runners.has(name) ||
		ctx.composingSql.has(name)
	)
		return;
	if (binding.kind === "param") {
		if (resolved.scope === ctx.rootScope) {
			// the region's own parameter: awaited here (a handle would have
			// returned above), or returned for the caller to await — either
			// way the value the caller passes decides, so thread it.
			if (ctx.classify && ctx.target)
				ctx.target.poolViaParams.add(binding.position ?? 0);
			return;
		}
		if (name === "sql")
			op(
				ctx,
				node,
				`query on closed-over sql parameter (${name}) — take the transaction's queries instead`,
			);
		return;
	}
}

/** Executed here (awaited/then'd), returned for the caller to await (a
 * pre-commit helper: the caller's await site is where it runs, so the value
 * passed in decides), or merely composed into a larger query. */
function templateOutcome(
	ctx: WalkContext,
	node: AstNode,
): "execute" | "return" | "compose" {
	if (isExecuting(ctx, ctx.file, node)) return "execute";
	const parent = ctx.file.parentMap.get(node);
	if (!parent) return "compose";
	if (parent.type === "ReturnStatement") return "return";
	if (isFunctionNode(parent) && parent.body === node) return "return";
	return "compose";
}

function memberText(member: AstNode): string {
	const object = isNode(member.object) ? member.object : undefined;
	const property = isNode(member.property)
		? text(member.property.name)
		: undefined;
	const objectText = object?.type === "Identifier" ? text(object.name) : "…";
	return property ? `${objectText}.${property}` : (objectText ?? "…");
}

function checkCall(ctx: WalkContext, node: AstNode, scope: Scope) {
	const callee = isNode(node.callee) ? node.callee : undefined;
	const args = nodes(node.arguments);
	if (!callee) return;
	if (callee.type === "Identifier") {
		const name = text(callee.name) ?? "";
		const resolved = resolve(scope, name);
		if (!resolved) return;
		const binding = resolved.binding;
		if (
			binding.kind === "import" &&
			binding.importFile &&
			relPath(binding.importFile) === DB_FILE
		) {
			if (binding.imported === DB_RUNNER) {
				op(ctx, node, "db.ts run — the pool's runner — inside a transaction");
				return;
			}
			if (DB_OPENERS.has(binding.imported ?? "")) {
				op(ctx, node, `nested transaction: db.ts ${binding.imported}`);
				return;
			}
			return;
		}
		if (
			name === "admission" &&
			(binding.kind === "local" || binding.kind === "param")
		) {
			op(
				ctx,
				node,
				"nested transaction: admission() — a second connection by construction",
			);
			return;
		}
		if (binding.kind === "param") {
			if (ctx.runners.has(name) || ctx.handles.has(name)) return;
			if (ctx.classify) {
				if (
					RUNNER_PARAM_NAMES.has(name) &&
					ctx.target &&
					resolved.scope === ctx.rootScope
				)
					ctx.target.poolViaParams.add(binding.position ?? 0);
				return;
			}
			reverseFollow(ctx, node, scope, name, binding.position ?? 0);
			return;
		}
		const candidates = fnCandidates(ctx, name, binding);
		if (candidates.length)
			checkFnCall(ctx, node, callee, candidates, args, scope);
		return;
	}
	if (callee.type === "MemberExpression") {
		const property = isNode(callee.property)
			? text(callee.property.name)
			: undefined;
		if (!property) return;
		if (OPENER_PROPERTIES.has(property)) {
			op(
				ctx,
				node,
				`nested transaction: ${memberText(callee)} — a second connection by construction`,
			);
			return;
		}
		if (property === "savepoint") {
			const callback = args[0];
			if (callback && isFunctionNode(callback)) followRegion(ctx, callback);
			return;
		}
		if (RUNNER_PROPERTIES.has(property)) {
			op(
				ctx,
				node,
				`Effect runner ${memberText(callee)} outside the transaction context — only a runner captured inside it routes to the transaction`,
			);
			return;
		}
		if (property === "runPromiseWith") {
			const contextArg = args[args.length - 1];
			const contextName =
				contextArg?.type === "Identifier" ? text(contextArg.name) : undefined;
			const contextSafe =
				contextName !== undefined &&
				(ctx.safeContexts.has(contextName) ||
					resolve(scope, contextName)?.binding.kind === "safeContext");
			if (!contextSafe)
				op(
					ctx,
					node,
					"Effect.runPromiseWith without the context captured inside the transaction",
				);
			return;
		}
		if (property === "contextWith") {
			const callback = args[0];
			if (callback && isFunctionNode(callback)) followRegion(ctx, callback);
			return;
		}
		if (
			POOL_ACQUIRE_PROPERTIES.has(property) &&
			receiverIsPool(ctx, callee, scope)
		) {
			op(ctx, node, `pool ${memberText(callee)} inside a transaction`);
			return;
		}
		if (
			methodCandidates(ctx, property).length &&
			receiverCarriesStore(ctx, callee, scope)
		)
			checkFnCall(
				ctx,
				node,
				callee,
				methodCandidates(ctx, property),
				args,
				scope,
			);
		return;
	}
}

const fnLookup = (
	ctx: WalkContext,
	name: string,
	binding: Binding,
): FnInfo[] => {
	if (binding.kind === "import" && binding.importFile) {
		const rel = relPath(binding.importFile);
		return (
			ctx.index.fnsByName
				.get(binding.imported ?? name)
				?.filter((info) => info.file === rel) ?? []
		);
	}
	return (
		ctx.index.fnsByName
			.get(name)
			?.filter((info) => info.file === ctx.file.rel) ?? []
	);
};

const fnCandidates = fnLookup;

const BUILTIN_MEMBER_NAMES = new Set([
	"join",
	"map",
	"filter",
	"find",
	"findIndex",
	"forEach",
	"reduce",
	"reduceRight",
	"some",
	"every",
	"flatMap",
	"sort",
	"reverse",
	"push",
	"pop",
	"shift",
	"unshift",
	"slice",
	"splice",
	"concat",
	"includes",
	"indexOf",
	"lastIndexOf",
	"at",
	"entries",
	"keys",
	"values",
	"get",
	"set",
	"has",
	"delete",
	"clear",
	"then",
	"catch",
	"finally",
	"split",
	"replace",
	"replaceAll",
	"trim",
	"trimStart",
	"trimEnd",
	"toLowerCase",
	"toUpperCase",
	"startsWith",
	"endsWith",
	"padStart",
	"padEnd",
	"repeat",
	"match",
	"matchAll",
	"search",
	"test",
	"toString",
	"valueOf",
	"toJSON",
	"parse",
	"stringify",
	"append",
	"prepend",
	"add",
]);

const methodCandidates = (ctx: WalkContext, property: string): FnInfo[] => {
	if (BUILTIN_MEMBER_NAMES.has(property)) return [];
	return ctx.index.methodsByName.get(property) ?? [];
};

/** Store methods are reached through a parameter, an import of a walked
 * module, or a local built from a call — values like arrays, Maps, and
 * strings carry built-in member names that must not be read as store
 * methods (`permissions.join`, `before.get`). */
function receiverCarriesStore(
	_ctx: WalkContext,
	callee: AstNode,
	scope: Scope,
): boolean {
	const object = isNode(callee.object) ? callee.object : undefined;
	if (object?.type !== "Identifier") return false;
	const resolved = resolve(scope, text(object.name) ?? "");
	if (!resolved) return false;
	const binding = resolved.binding;
	if (
		binding.kind === "param" ||
		binding.kind === "import" ||
		binding.kind === "txAlias"
	)
		return true;
	if (binding.kind === "local" && binding.init?.type === "CallExpression")
		return true;
	if (binding.kind === "pool") return true;
	return false;
}

function receiverIsPool(
	_ctx: WalkContext,
	callee: AstNode,
	scope: Scope,
): boolean {
	const object = isNode(callee.object) ? callee.object : undefined;
	if (object?.type !== "Identifier") return false;
	const name = text(object.name) ?? "";
	if (/^(pg)?pool$/i.test(name)) return true;
	return resolve(scope, name)?.binding.kind === "pool";
}

function checkFnCall(
	ctx: WalkContext,
	node: AstNode,
	callee: AstNode,
	candidates: FnInfo[],
	args: AstNode[],
	scope: Scope,
) {
	const calleeName =
		callee.type === "Identifier" ? text(callee.name) : memberText(callee);
	if (candidates.some((info) => info.poolFixed)) {
		op(
			ctx,
			node,
			`${calleeName} reaches the pool (own transaction or pool query) — move it onto the transaction or behind rollback`,
		);
		return;
	}
	const positions = new Set<number>();
	for (const info of candidates)
		for (const position of info.poolViaParams) positions.add(position);
	if (positions.size === 0) return;
	for (const position of positions) {
		const arg = args[position];
		if (!arg || arg.type === "Identifier") {
			const name = arg?.type === "Identifier" ? (text(arg.name) ?? "") : "";
			const resolved = name ? resolve(scope, name) : undefined;
			const isHandle =
				!!name &&
				(ctx.handles.has(name) ||
					ctx.runners.has(name) ||
					ctx.composingSql.has(name) ||
					resolved?.binding.kind === "txAlias" ||
					resolved?.binding.kind === "safeRunner");
			if (ctx.classify) {
				if (!arg) return;
				if (isHandle) return;
				if (resolved?.binding.kind === "pool") {
					if (ctx.target) ctx.target.poolFixed = true;
					return;
				}
				if (
					resolved?.binding.kind === "param" &&
					resolved.scope === ctx.rootScope &&
					ctx.target
				)
					ctx.target.poolViaParams.add(resolved.binding.position ?? 0);
				return;
			}
			if (isHandle) continue;
			if (resolved?.binding.kind === "pool") {
				op(
					ctx,
					node,
					`${calleeName} is passed the pool (${name}) where the transaction is required`,
				);
				continue;
			}
			op(
				ctx,
				node,
				`${calleeName} must receive the transaction handle at argument ${position} (got ${name || "nothing"})`,
			);
		}
	}
}

/** A parameter called inside a region: follow it to the function values its
 * owner is called with — the check has to see the callbacks handed in from
 * the transaction's side. */
function reverseFollow(
	ctx: WalkContext,
	call: AstNode,
	_scope: Scope,
	calleeName: string,
	position: number,
) {
	const file = ctx.file;
	let owner: AstNode | undefined;
	let current: AstNode | undefined = call;
	while (current) {
		const parent = file.parentMap.get(current);
		if (!parent) break;
		current = parent;
		if (isFunctionNode(current)) {
			if (
				paramNameAt(current, position) === calleeName ||
				patternNamesOfParam(current, position).includes(calleeName)
			) {
				owner = current;
				break;
			}
		}
	}
	if (!owner) return;
	const ownerName = nameOfFunction(owner, file);
	if (!ownerName) return;
	for (const site of callSites(ctx, ownerName)) {
		const callback = nodes(site.arguments)[position];
		if (callback && isFunctionNode(callback) && !ctx.visited.has(callback))
			followRegion(ctx, callback);
	}
}

function patternNamesOfParam(fn: AstNode, position: number): string[] {
	const param = nodes(fn.params)[position];
	return param ? patternNames(param) : [];
}

function nameOfFunction(fn: AstNode, file: FileData): string | undefined {
	if (fn.type === "FunctionDeclaration" && isNode(fn.id))
		return text(fn.id.name) ?? undefined;
	const parent = file.parentMap.get(fn);
	if (!parent) return undefined;
	if (
		parent.type === "VariableDeclarator" &&
		isNode(parent.id) &&
		parent.id.type === "Identifier"
	)
		return text(parent.id.name) ?? undefined;
	if (parent.type === "Property") {
		const key = isNode(parent.key) ? text(parent.key.name) : undefined;
		return key ?? undefined;
	}
	if (parent.type === "ReturnStatement") {
		let current: AstNode = parent;
		let ancestor: AstNode | undefined = file.parentMap.get(current);
		while (ancestor) {
			if (
				(ancestor.type === "VariableDeclarator" &&
					isNode(ancestor.id) &&
					ancestor.id.type === "Identifier") ||
				(ancestor.type === "FunctionDeclaration" && isNode(ancestor.id))
			) {
				const id = isNode(ancestor.id) ? ancestor.id : undefined;
				return id?.type === "Identifier"
					? (text(id.name) ?? undefined)
					: undefined;
			}
			current = ancestor;
			ancestor = file.parentMap.get(current);
		}
	}
	return undefined;
}

function callSites(ctx: WalkContext, name: string): AstNode[] {
	return (
		(
			ctx.index as { callSitesByName: Map<string, AstNode[]> }
		).callSitesByName.get(name) ?? []
	);
}

/** Walk a callback as more of the current region: its `tx`/`run` params are
 * the transaction's handle and runner by convention, and its other params
 * compose. */
function followRegion(ctx: WalkContext, callback: AstNode) {
	if (ctx.visited.has(callback)) return;
	ctx.visited.add(callback);
	const file = ctx.fnFile.get(callback) ?? ctx.file;
	const snapshot = ctx.fnSnapshots.get(callback) ?? file.moduleScope;
	const childScope: Scope = { parent: snapshot, vars: new Map() };
	const params = nodes(callback.params);
	params.forEach((param, position) => {
		for (const name of patternNames(param))
			childScope.vars.set(name, { kind: "param", position });
	});
	const inner: WalkContext = {
		...ctx,
		file,
		rootScope: childScope,
		handles: new Set(ctx.handles),
		runners: new Set(ctx.runners),
		safeContexts: new Set(ctx.safeContexts),
		composingSql: new Set(ctx.composingSql),
	};
	for (const param of params) {
		for (const name of patternNames(param)) {
			if (TX_PARAM_NAMES.has(name)) inner.handles.add(name);
			if (RUNNER_PARAM_NAMES.has(name)) inner.runners.add(name);
		}
	}
	const parent = file.parentMap.get(callback);
	const property =
		parent?.type === "CallExpression" &&
		isNode(parent.callee) &&
		parent.callee.type === "MemberExpression"
			? text(
					isNode(parent.callee.property)
						? (parent.callee.property as AstNode).name
						: undefined,
				)
			: undefined;
	if (
		parent?.type === "CallExpression" &&
		nodes(parent.arguments)[0] === callback &&
		property === "contextWith"
	)
		for (const name of params[0] ? patternNames(params[0]) : [])
			inner.safeContexts.add(name);

	const body = isNode(callback.body) ? callback.body : undefined;
	if (body?.type === "BlockStatement") {
		for (const statement of nodes(body.body))
			visitNode(inner, statement, childScope);
	} else if (body) {
		visitNode(inner, body, childScope);
	}
}

export function walkFunctionBody(ctx: WalkContext, fn: AstNode) {
	const snapshot = ctx.fnSnapshots.get(fn) ?? ctx.file.moduleScope;
	const childScope: Scope = { parent: snapshot, vars: new Map() };
	nodes(fn.params).forEach((param, position) => {
		for (const name of patternNames(param))
			childScope.vars.set(name, { kind: "param", position });
	});
	const inner: WalkContext = { ...ctx, rootScope: childScope };
	const body = isNode(fn.body) ? fn.body : undefined;
	if (body?.type === "BlockStatement") {
		for (const statement of nodes(body.body))
			visitNode(inner, statement, childScope);
	} else if (body) {
		visitNode(inner, body, childScope);
	}
}
