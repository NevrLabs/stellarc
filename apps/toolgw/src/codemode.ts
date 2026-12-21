import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
	newQuickJSWASMModuleFromVariant,
	type QuickJSDeferredPromise,
	type QuickJSHandle,
} from "quickjs-emscripten-core";
import { isPendingApproval, type PendingApproval } from "./pending-approval";

// Code mode: a model writes one JavaScript program over `tools.*` instead of
// issuing one MCP call per step. The program runs in a fresh QuickJS (WASM)
// runtime with no fetch, process, timers, imports or host objects; a granted
// tool call is its only way out, and each call is authorized by the host.
// Discovery mirrors Executor: `tools.search` / `tools.search.describe`.
export type CodeTool = {
	path: string;
	description: string;
	signature: string;
	/** Operation scope a successful result was read under. */
	scope?: string;
	call: (
		input: unknown,
		signal: AbortSignal,
		program?: ProgramGate,
	) => Promise<unknown>;
};
/** Per-program state a tool may use. A tool about to enqueue a write calls
 * `claimWrite` synchronously, before it awaits anything. */
export type ProgramGate = { claimWrite: () => void };
/** Refused because this program has already used its one write — the earlier
 * write may be awaiting approval OR may have failed before it completed; the
 * program's write budget is spent either way. */
export class WriteRefused extends Error {
	constructor() {
		super("write_already_pending");
	}
}
/** Thrown by a tool that froze a request for a later decision. The program
 * ends there with `pending` as its result and is never resumed. */
export class ProgramPaused extends Error {
	constructor(readonly pending: PendingApproval) {
		super("program_paused");
		// ProgramPaused is the boundary between a host tool and the program
		// result. Validate there: a malformed pause is a tool failure, never a
		// pending approval projection.
		if (!isPendingApproval(pending))
			throw new Error("invalid_pending_approval");
	}
}
export type CodeResult = {
	ok: boolean;
	value?: unknown;
	error?: string;
	logs: string[];
	toolCalls: { path: string; ok: boolean; awaitingApproval?: true }[];
	/** Set when a write froze a request: the program's whole result. */
	pending?: PendingApproval;
};
export const codeLimits = Object.freeze({
	sourceChars: 65_536,
	calls: 20,
	// Each call holds an admitted run against the gateway-wide run ceiling.
	concurrentCalls: 4,
	millis: 10_000,
	sliceMillis: 100,
	memoryBytes: 32 * 1024 * 1024,
	stackBytes: 512 * 1024,
	valueBytes: 65_536,
	logBytes: 16_384,
});
// Lazy: the QuickJS WASM module instantiates asynchronously, which the
// workerd runtime forbids at global scope (and which is pointless before
// the first code-mode call). Memoized on first use.
let enginePromise: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;
const getEngine = () => (enginePromise ??= newQuickJSWASMModuleFromVariant(variant));
const bytes = (text: string) => Buffer.byteLength(text);

// Runs before user code; private bindings stay inside the IIFE closure.
const prelude = `(() => {
	const call = globalThis.__call, log = globalThis.__log;
	const catalog = JSON.parse(globalThis.__catalog);
	delete globalThis.__call; delete globalThis.__log; delete globalThis.__catalog;
	const invoke = async (path, input) =>
		JSON.parse(await call(path, JSON.stringify(input === undefined ? {} : input)));
	const tools = {};
	for (const { path } of catalog) {
		const parts = path.split(".");
		let node = tools;
		for (const part of parts.slice(0, -1)) node = node[part] ??= {};
		node[parts.at(-1)] = (input) => invoke(path, input);
	}
	const shown = (t) => ({ ...t, path: "tools." + t.path });
	const bare = (p) => String(p).replace(/^tools\\./, "");
	tools.search = async ({ query = "", limit = 10 } = {}) => {
		const words = String(query).toLowerCase().split(/\\s+/).filter(Boolean);
		const items = catalog
			.filter((t) => words.every((w) => (t.path + " " + t.description).toLowerCase().includes(w)))
			.slice(0, Math.max(1, Math.min(50, Number(limit) || 10)))
			.map(shown);
		return { items, next: null };
	};
	tools.search.describe = async ({ paths = [] } = {}) => ({
		items: catalog.filter((t) => paths.map(bare).includes(t.path)).map(shown),
		missing: paths.filter((p) => !catalog.some((t) => t.path === bare(p))),
	});
	tools.describe = tools.search.describe;
	const freeze = (o) => { for (const v of Object.values(o)) freeze(v); return Object.freeze(o); };
	globalThis.tools = freeze(tools);
	globalThis.console = Object.freeze({
		log: (...args) => log(args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ")),
	});
})();`;

export async function runCode(
	code: string,
	tools: CodeTool[],
	parent: AbortSignal,
): Promise<CodeResult> {
	const held: Held = { logs: [], toolCalls: [] };
	let result: CodeResult;
	try {
		result = await runProgram(code, tools, parent, held);
	} catch (error) {
		if (!held.pending) throw error;
		result = {
			ok: false,
			error: "program_failed",
			logs: held.logs,
			toolCalls: held.toolCalls,
		};
	}
	// The program is joined, so no host call is still running and `held` is
	// final. A frozen write outranks every other ending (a deadline, an abort,
	// a program error, a value returned without awaiting it): its approval row
	// is committed, so its requestId must reach the caller.
	return held.pending
		? {
				...result,
				ok: false,
				error: "approval_pending",
				pending: held.pending.value,
			}
		: result;
}

type Held = {
	pending?: { value: PendingApproval };
	logs: string[];
	toolCalls: CodeResult["toolCalls"];
};

async function runProgram(
	code: string,
	tools: CodeTool[],
	parent: AbortSignal,
	held: Held,
): Promise<CodeResult> {
	const { logs, toolCalls } = held;
	const fail = (error: string): CodeResult => ({
		ok: false,
		error,
		logs,
		toolCalls,
	});
	if (typeof code !== "string" || code.length > codeLimits.sourceChars)
		return fail("source_too_large");
	const byPath = new Map(tools.map((t) => [t.path, t]));
	const runtime = (await getEngine()).newRuntime();
	const abort = new AbortController();
	const stop = () => abort.abort();
	parent.addEventListener("abort", stop, { once: true });
	if (parent.aborted) stop();
	const deadline = Date.now() + codeLimits.millis;
	const timer = setTimeout(stop, codeLimits.millis);
	const aborted = new Promise<void>((resolve) =>
		abort.signal.addEventListener("abort", () => resolve(), { once: true }),
	);
	runtime.setMemoryLimit(codeLimits.memoryBytes);
	runtime.setMaxStackSize(codeLimits.stackBytes);
	// QuickJS runs on the gateway's event loop. Bound each synchronous slice as
	// well as the whole program so a busy loop cannot stall other requests.
	// The pinned QuickJS raises the interrupt as an uncatchable error (see the
	// swallow-and-spin cases in codemode-check.ts); recheck that on upgrade.
	// ponytail: main-thread slices (~(calls+2) x sliceMillis CPU per program);
	// move to a Worker if programs need sustained compute.
	let slice = 0;
	runtime.setInterruptHandler(() => {
		const now = Date.now();
		return now > slice || now > deadline;
	});
	const run = <T>(work: () => T) => {
		slice = Date.now() + codeLimits.sliceMillis;
		return work();
	};
	const ctx = runtime.newContext();
	const deferreds = new Set<QuickJSDeferredPromise>();
	const inflight = new Set<Promise<void>>();
	let closed = false;
	let logged = 0;
	let calls = 0;
	let running = 0;
	const waiting: (() => void)[] = [];
	// One write per program. Set synchronously by the tool on entry, before it
	// awaits anything, so two concurrent writes cannot both reach the enqueue.
	let writePending = false;
	const program: ProgramGate = {
		claimWrite: () => {
			if (writePending) throw new WriteRefused();
			writePending = true;
		},
	};
	const message = (handle: QuickJSHandle) => {
		const e = ctx.dump(handle);
		handle.dispose();
		const text =
			e && typeof e === "object"
				? `${e.name ?? "Error"}: ${e.message ?? ""}`
				: String(e);
		return text.slice(0, 1024);
	};
	try {
		const callFn = ctx.newFunction("__call", (pathHandle, inputHandle) => {
			const path = ctx.getString(pathHandle);
			const input = ctx.getString(inputHandle);
			const deferred = ctx.newPromise();
			deferreds.add(deferred);
			// Calls refused past the cap are not recorded individually.
			const counted = ++calls <= codeLimits.calls;
			const work = (async () => {
				const tool = byPath.get(path);
				if (!tool || !counted || abort.signal.aborted)
					throw new Error("tool_unavailable");
				if (bytes(input) > codeLimits.valueBytes)
					throw new Error("input_too_large");
				while (running >= codeLimits.concurrentCalls) {
					await Promise.race([
						new Promise<void>((resolve) => waiting.push(resolve)),
						aborted,
					]);
					if (abort.signal.aborted) throw new Error("tool_unavailable");
				}
				running++;
				try {
					// Once a write has claimed the program nothing else starts: the
					// rest of the program is not run, and a call that was queued
					// behind the concurrency cap does not start after it.
					if (writePending) throw new WriteRefused();
					const out = JSON.stringify(
						(await tool.call(JSON.parse(input), abort.signal, program)) ?? null,
					);
					if (bytes(out) > codeLimits.valueBytes)
						throw new Error("result_too_large");
					return out;
				} finally {
					running--;
					waiting.shift()?.();
				}
			})();
			const settled = work
				.then(
					(out) => {
						toolCalls.push({ path, ok: true });
						if (closed) return;
						const value = ctx.newString(out);
						deferred.resolve(value);
						value.dispose();
					},
					(failure) => {
						// A frozen write: record it and leave its promise unsettled so
						// the program cannot continue past it.
						if (failure instanceof ProgramPaused && !held.pending) {
							held.pending = { value: failure.pending };
							toolCalls.push({ path, ok: false, awaitingApproval: true });
							return;
						}
						if (counted) toolCalls.push({ path, ok: false });
						if (closed) return;
						// Never forward host error details into the program; the
						// second-write refusal is a fixed, typed message.
						const error = ctx.newError(
							failure instanceof WriteRefused
								? "WriteRefused: this program has already used its one write; no further tool calls run"
								: "Tool denied or unavailable",
						);
						deferred.reject(error);
						error.dispose();
					},
				)
				.finally(() => inflight.delete(settled));
			inflight.add(settled);
			return deferred.handle;
		});
		const logFn = ctx.newFunction("__log", (line) => {
			const text = ctx.getString(line);
			logged += bytes(text);
			if (logged <= codeLimits.logBytes) logs.push(text);
		});
		const catalog = ctx.newString(
			JSON.stringify(
				tools.map(({ path, description, signature }) => ({
					path,
					description,
					signature,
				})),
			),
		);
		ctx.setProp(ctx.global, "__call", callFn);
		ctx.setProp(ctx.global, "__log", logFn);
		ctx.setProp(ctx.global, "__catalog", catalog);
		for (const handle of [callFn, logFn, catalog]) handle.dispose();
		const setup = run(() => ctx.evalCode(prelude, "prelude.js"));
		if (setup.error) return fail(message(setup.error));
		setup.value.dispose();
		const started = run(() =>
			ctx.evalCode(
				`(async () => { const stringify = JSON.stringify; const value = await (async () => {\n${code}\n})(); return typeof value === "function" ? "!function" : value === undefined ? "" : stringify(value); })()`,
				"execute.js",
			),
		);
		if (started.error) return fail(message(started.error));
		const promise = started.value;
		try {
			while (true) {
				// A frozen write ends the program: nothing after it runs.
				if (held.pending) return fail("approval_pending");
				const jobs = run(() => runtime.executePendingJobs());
				if (jobs.error) return fail(message(jobs.error));
				if (abort.signal.aborted) return fail("deadline_exceeded");
				const state = ctx.getPromiseState(promise);
				if (state.type === "fulfilled") {
					const text = ctx.getString(state.value);
					state.value.dispose();
					// "!function" and "" are never JSON text, so they cannot collide
					// with a real result (and carry no NUL, which the string bridge
					// would truncate at).
					if (text === "!function") return fail("program_is_a_function");
					// A bare function expression as a statement leaves no value, no
					// call and no log. Ask an empty context (no tools) what the
					// program evaluates to, instead of returning a silent null.
					if (text === "" && !toolCalls.length && !logs.length) {
						try {
							const probeCtx = runtime.newContext();
							try {
								const probe = run(() => probeCtx.evalCode(code, "probe.js"));
								// A probe error (return or await at top level, a missing
								// global) means the program is not a bare function.
								if ("value" in probe) {
									let bareFunction = false;
									try {
										bareFunction = probeCtx.typeof(probe.value) === "function";
									} finally {
										probe.value.dispose();
									}
									if (bareFunction) return fail("program_is_a_function");
								} else probe.error.dispose();
							} finally {
								probeCtx.dispose();
							}
						} catch {
							// The program already filled the runtime's memory: keep the
							// plain result rather than failing the whole run.
						}
					}
					if (bytes(text) > codeLimits.valueBytes)
						return fail("result_too_large");
					return {
						ok: true,
						value: text ? JSON.parse(text) : null,
						logs,
						toolCalls,
					};
				}
				if (state.type === "rejected") return fail(message(state.error));
				// Awaiting something no host call will ever settle.
				if (!inflight.size) return fail("program_stalled");
				await Promise.race([...inflight, aborted]);
			}
		} finally {
			promise.dispose();
		}
	} finally {
		// Cancel and join host calls so every admitted run is settled before the
		// runtime (and the handles those calls would resolve) is freed.
		abort.abort();
		await Promise.allSettled([...inflight]);
		closed = true;
		clearTimeout(timer);
		parent.removeEventListener("abort", stop);
		for (const deferred of deferreds) deferred.dispose();
		ctx.dispose();
		runtime.dispose();
	}
}
