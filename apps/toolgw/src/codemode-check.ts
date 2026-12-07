import assert from "node:assert/strict";
import { type CodeTool, codeLimits, runCode } from "./codemode";

// Sandbox and host-boundary checks for code mode; no database or network.
const sends: string[] = [];
let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let cancelled = 0;
const tools: CodeTool[] = [
	{
		path: "fixture.echo",
		description: "Echo the input back.",
		signature: "(input: { value: unknown }) => Promise<{ value: unknown }>",
		call: async (input) => {
			sends.push("echo");
			return { value: (input as { value: unknown }).value };
		},
	},
	{
		path: "fixture.secret",
		description: "Always denied; its host error must not reach the program.",
		signature: "(input: {}) => Promise<never>",
		call: async () => {
			sends.push("secret");
			throw new Error("host-only-detail sk_live_fixture");
		},
	},
	{
		path: "fixture.slow",
		description: "Waits until released or cancelled.",
		signature: "(input: {}) => Promise<{}>",
		call: (_input, signal) =>
			new Promise((resolve, reject) => {
				sends.push("slow");
				signal.addEventListener("abort", () => {
					cancelled++;
					reject(new Error("cancelled"));
				});
				held?.promise.then(() => resolve({}));
			}),
	},
];
const signal = new AbortController().signal;
const execute = (code: string, list = tools, s = signal) =>
	runCode(code, list, s);

// Composition: chain calls, filter, log, Executor-style discovery.
const chained = await execute(`
	const found = await tools.search({ query: "echo" });
	const described = await tools.search.describe({ paths: [found.items[0].path, "tools.nope"] });
	const [a, b] = await Promise.all([tools.fixture.echo({ value: 1 }), tools.fixture.echo({ value: 2 })]);
	console.log("sum", a.value + b.value);
	return { path: found.items[0].path, signature: described.items[0].signature, missing: described.missing, sum: a.value + b.value };
`);
assert.deepEqual(chained, {
	ok: true,
	value: {
		path: "tools.fixture.echo",
		signature: tools[0].signature,
		missing: ["tools.nope"],
		sum: 3,
	},
	logs: ["sum 3"],
	toolCalls: [
		{ path: "fixture.echo", ok: true },
		{ path: "fixture.echo", ok: true },
	],
});
console.log("PASS codemode-compose-discover-log");

// No ambient authority: host globals, private bindings and frozen tools.
const ambient = await execute(`
	return {
		fetch: typeof fetch, process: typeof process, require: typeof require,
		setTimeout: typeof setTimeout, Bun: typeof Bun, call: typeof __call,
		log: typeof __log, catalog: typeof __catalog, frozen: Object.isFrozen(tools.fixture),
		mutated: (() => { try { tools.fixture.echo = 1; } catch { return false; } return tools.fixture.echo === 1; })(),
	};
`);
assert.deepEqual(ambient.value, {
	fetch: "undefined",
	process: "undefined",
	require: "undefined",
	setTimeout: "undefined",
	Bun: "undefined",
	call: "undefined",
	log: "undefined",
	catalog: "undefined",
	frozen: true,
	mutated: false,
});
const imported = await execute(`return await import("node:fs");`);
assert.equal(imported.ok, false);
console.log("PASS codemode-no-ambient-authority");

// Host errors stay opaque; one failure does not cancel siblings.
sends.length = 0;
const opaque = await execute(`
	const [denied, echoed] = await Promise.allSettled([tools.fixture.secret({}), tools.fixture.echo({ value: "x" })]);
	return { denied: denied.reason.message, echoed: echoed.value.value };
`);
assert.deepEqual(opaque.value, {
	denied: "Tool denied or unavailable",
	echoed: "x",
});
assert.doesNotMatch(JSON.stringify(opaque), /host-only-detail|sk_live/);
const unknown = await execute(
	`return await tools.fixture.echo.call(null, { value: 1 }) && "ok";`,
	[tools[1]],
);
assert.equal(unknown.ok, false);
console.log("PASS codemode-opaque-errors-and-unknown-tool");

// Call cap counts every attempt; calls beyond it never reach the host.
sends.length = 0;
const capped = await execute(`
	const results = await Promise.allSettled(Array.from({ length: ${codeLimits.calls + 5} }, () => tools.fixture.echo({ value: 0 })));
	return results.filter((r) => r.status === "fulfilled").length;
`);
assert.equal(capped.value, codeLimits.calls);
assert.equal(sends.length, codeLimits.calls);
assert.equal(capped.toolCalls.length, codeLimits.calls);
// A refusal loop past the cap does not grow the result.
const flood = await execute(`
	for (let i = 0; i < 5000; i++) tools.fixture.echo({ value: i }).catch(() => {});
	return 1;
`);
assert.ok(flood.toolCalls.length <= codeLimits.calls);
// Admitted calls (each holding a run) are bounded per program.
let active = 0;
let peak = 0;
const gated: CodeTool = {
	path: "fixture.gated",
	description: "Tracks concurrent host calls.",
	signature: "(input: {}) => Promise<{}>",
	call: async () => {
		peak = Math.max(peak, ++active);
		await Bun.sleep(20);
		active--;
		return {};
	},
};
const parallel = await execute(
	`await Promise.all(Array.from({ length: 12 }, () => tools.fixture.gated({}))); return "done";`,
	[gated],
);
assert.equal(parallel.value, "done");
assert.equal(peak, codeLimits.concurrentCalls);
console.log("PASS codemode-call-cap");

// A busy loop is interrupted per slice and does not starve the event loop.
let ticks = 0;
const ticker = setInterval(() => ticks++, 10);
const started = Date.now();
const spin = await execute("while (true) {}");
clearInterval(ticker);
assert.equal(spin.ok, false);
assert.match(spin.error ?? "", /interrupted/i);
assert.ok(Date.now() - started < 2_000, "slice interrupt must fire quickly");
const looped = await execute(`
	let n = 0;
	for (let i = 0; i < 3; i++) { await tools.fixture.echo({ value: i }); n++; }
	return n;
`);
assert.equal(looped.value, 3);
const hog = await execute(
	`const a = []; while (true) a.push("x".repeat(1024));`,
);
assert.equal(hog.ok, false);
// The guest must not be able to swallow the interrupt and spin again, in
// the program body, inside an awaited async frame, or in a queued job.
for (const code of [
	"try { while (true) {} } catch {}\nwhile (true) {}",
	"try { await (async () => { while (true) {} })(); } catch {}\nwhile (true) {}",
	"await tools.fixture.echo({ value: 1 });\ntry { while (true) {} } catch {}\nwhile (true) {}",
	"Promise.resolve().then(() => { try { while (true) {} } catch {} });\nawait tools.fixture.echo({ value: 1 });\nwhile (true) {}",
	"for (let i = 0; i < 50; i++) { try { while (true) {} } catch {} }\nreturn 'escaped';",
	// Routes that regain synchronous control without a JS catch.
	"try { while (true) {} } finally { while (true) {} }",
	"(async () => { while (true) {} })(); while (true) {}",
	"new Promise(() => { while (true) {} }); while (true) {}",
	"(async () => { while (true) {} })().catch(() => { while (true) {} });\nawait tools.fixture.echo({ value: 1 });\nwhile (true) {}",
]) {
	const begun = Date.now();
	const swallowed = await execute(code);
	assert.equal(swallowed.ok, false, code);
	assert.match(swallowed.error ?? "", /interrupted/i, code);
	assert.ok(Date.now() - begun < 2_000, `interrupt must hold: ${code}`);
}
console.log("PASS codemode-cpu-and-memory-bounds");

// Size limits on source, values and logs.
assert.equal(
	(await execute("x".repeat(codeLimits.sourceChars + 1))).error,
	"source_too_large",
);
const big = await execute(`return "x".repeat(${codeLimits.valueBytes + 1});`);
assert.equal(big.error, "result_too_large");
// A bare function expression (Executor v1's `async () => {...}` convention) is
// a statement whose value is discarded; refuse it instead of returning null.
for (const bare of [
	"async () => { return 1; }",
	"() => 1",
	"(async () => { return 1; })",
	"(function () { return 1; })",
	"return () => 1;",
	"const f = () => 1; f;",
]) {
	const refused = await execute(bare);
	assert.equal(refused.ok, false);
	assert.equal(refused.error, "program_is_a_function");
}
for (const [fine, value] of [
	["", null],
	["function f() { return 1; }", null],
	["function f() { return 1; } return f();", 1],
	["return null;", null],
	// An unreturned IIFE is a legitimate no-op; a returned one resolves.
	["(async () => { return 1; })()", null],
	["return (async () => { return 1; })();", 1],
	["return 1;", 1],
	// The sentinel-looking strings round-trip as values.
	['return "!function";', "!function"],
	['return "";', ""],
	// A log line alone is a legitimate program.
	['console.log("x")', null],
] as const) {
	const result = await execute(fine);
	assert.equal(result.ok, true);
	assert.equal(result.value, value);
}
sends.length = 0;
const bigInput = await execute(
	`return await tools.fixture.echo({ value: "x".repeat(${codeLimits.valueBytes + 1}) });`,
);
assert.equal(bigInput.ok, false);
assert.equal(sends.length, 0);
const chatty = await execute(
	`for (let i = 0; i < 100; i++) console.log("y".repeat(1024)); return 1;`,
);
assert.ok(
	chatty.logs.join("").length <= codeLimits.logBytes,
	"logs are bounded",
);
console.log("PASS codemode-size-limits");

// A program awaiting nothing the host owns ends instead of hanging.
const stalled = await execute("await new Promise(() => {}); return 1;");
assert.equal(stalled.error, "program_stalled");
console.log("PASS codemode-stall-detected");

// Caller abort cancels in-flight host calls and joins them before returning.
held = Promise.withResolvers<void>();
const controller = new AbortController();
const pending = execute(
	`await tools.fixture.slow({}); return "released";`,
	tools,
	controller.signal,
);
while (!sends.includes("slow")) await Bun.sleep(5);
controller.abort();
const aborted = await pending;
assert.equal(aborted.ok, false);
assert.equal(aborted.error, "deadline_exceeded");
assert.equal(cancelled, 1, "in-flight call observed cancellation");
assert.deepEqual(aborted.toolCalls, [{ path: "fixture.slow", ok: false }]);
held.resolve();
console.log("PASS codemode-abort-joins-inflight");
