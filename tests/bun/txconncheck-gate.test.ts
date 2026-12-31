import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { run } from "../../tools/txconncheck/run.ts";

/**
 * NEVR-1417 — the single-connection transaction law, gated. Precedent:
 * Multica #14252 (MUL-12539): a transaction that then queries the pool holds
 * one connection while waiting for another, so 30 and 50 concurrent
 * chat-task completions failed a three-second limit; the same flaw had been
 * fixed endpoint-at-a-time five times before, and the guard that stopped the
 * recurrence was a CI check that walks every transaction site and fails on a
 * pool reach. This gate pins that guard the way the NEVR-603 scope-audit
 * gate pins its detector.
 *
 * Part (a) pins the wiring: the `txconncheck` script, the tsconfig coverage,
 * the blocking CI job. Part (b) pins the baseline: the check exits 0 on the
 * clean tree and sees the site census (precision 2 of the issue — seven
 * tool-approval sites, the withTransaction trio, both model-shares
 * admission sites, the store's own begin/admission bridge). Part (c) is the
 * catch-behaviour negative control, end-to-end through the CLI: a seeded
 * pool query inside a transaction reddens it (the Multica shape), a seeded
 * nested transaction reddens it, a seeded db.ts runner inside an effect
 * transaction reddens it — and the suppression contract holds: a
 * suppression with a reason passes, a dead suppression fails, a suppression
 * without a reason fails.
 */

const ROOT = join(import.meta.dir, "..", "..");
const RUNNER = join(ROOT, "tools", "txconncheck", "run.ts");
const TOOL_APPROVAL = join(ROOT, "apps", "toolgw", "src", "tool-approval.ts");
const AUTH_MAIN = join(ROOT, "apps", "stellarc-auth", "src", "main.ts");

function runCli(): { status: number | null; output: string } {
	const result = spawnSync(process.execPath, [RUNNER], {
		cwd: ROOT,
		encoding: "utf8",
		timeout: 120_000,
	});
	return {
		status: result.status,
		output: `${result.stdout}\n${result.stderr}`,
	};
}

/** Seed a violation, expect the CLI to catch exactly it, always restore. */
function withMutation(
	file: string,
	mutate: (text: string) => string,
	assert: () => void,
): void {
	const original = readFileSync(file, "utf8");
	const mutated = mutate(original);
	expect(mutated, "mutation anchor must match exactly once").not.toBe(original);
	let restored = false;
	try {
		writeFileSync(file, mutated);
		assert();
	} finally {
		writeFileSync(file, original);
		restored = true;
	}
	expect(restored, "mutation must be restored").toBe(true);
}

// --- part (a): wiring -------------------------------------------------------------------------

test("NEVR-1417 wiring: txconncheck script, tsconfig coverage, blocking CI job", () => {
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
		scripts?: Record<string, string>;
	};
	expect(pkg.scripts?.txconncheck).toBe("bun tools/txconncheck/run.ts");

	const tsconfig = readFileSync(join(ROOT, "tsconfig.json"), "utf8");
	expect(
		tsconfig.includes('"tools/txconncheck/**/*.ts"'),
		"tsconfig include must cover the checker (typecheck gates it too)",
	).toBe(true);

	const ci = parse(
		readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"),
	) as {
		jobs?: Record<string, Record<string, unknown>>;
	};
	const job = ci.jobs?.txconncheck;
	expect(job, "ci.yml must define the txconncheck job").toBeDefined();
	expect(job?.["continue-on-error"]).toBeUndefined();
	const steps = (job?.steps as Array<Record<string, unknown>>) ?? [];
	const runSteps = steps
		.filter((step) => typeof step.run === "string")
		.map((step) => step.run as string);
	expect(
		runSteps.some((step) => step.includes("bun run txconncheck")),
		"the job must run the check script itself",
	).toBe(true);
	expect(
		steps.some((step) =>
			step.uses?.toString().startsWith("actions/upload-artifact"),
		),
		"the job must upload the check log on failure",
	).toBe(true);
});

// --- part (b): clean-tree baseline + the site census --------------------------------------------

describe("NEVR-1417 baseline", () => {
	const result = run(ROOT);

	test("clean tree: every transaction statement is routed through its own transaction", () => {
		expect(
			result.violations,
			JSON.stringify(result.violations, null, 2),
		).toEqual([]);
		expect(result.files).toBeGreaterThanOrEqual(70);
		expect(result.sites).toBeGreaterThanOrEqual(107);
	});

	test("site census (precision 2): the seven tool-approval sites, the withTransaction trio, the admission pair", () => {
		const countOf = (file: string, kind: string) =>
			result.siteLines.filter(
				(line) => line.startsWith(`${file}:`) && line.endsWith(` ${kind}`),
			).length;
		// the issue's exact census — an eighth site here is a new audit
		// obligation and must redden this pin.
		expect(countOf("apps/toolgw/src/tool-approval.ts", "transaction")).toBe(7);
		expect(
			countOf("apps/llmgw/src/model-share-cli.ts", "withTransaction"),
		).toBe(1);
		expect(countOf("apps/stellarc-auth/src/db.ts", "withTransaction")).toBe(1);
		expect(
			countOf("apps/stellarc-gateway/src/main.ts", "withTransaction"),
		).toBe(1);
		expect(
			countOf("apps/llmgw/src/model-shares.ts", "admissionTransaction"),
		).toBe(2);
		expect(countOf("packages/core-auth/src/store.ts", "admission")).toBe(1);
		// the audit's expanded surface (beyond the issue's census) — floor
		// pins, so growth is visible but not brittle.
		expect(
			countOf("apps/toolgw/src/upstream-connections.ts", "transaction"),
		).toBeGreaterThanOrEqual(6);
		expect(
			countOf("packages/core-auth/src/store.ts", "begin"),
		).toBeGreaterThanOrEqual(1);
		expect(
			countOf("packages/core-auth/src/migrate.ts", "begin"),
		).toBeGreaterThanOrEqual(4);
		expect(
			countOf("packages/core-auth/src/issuer-binding.ts", "begin"),
		).toBeGreaterThanOrEqual(1);
		expect(result.regions).toBeGreaterThanOrEqual(140);
	});

	test("CLI: exits 0 on the clean tree", () => {
		const { status, output } = runCli();
		if (status !== 0) console.error(output);
		expect(status, `txconncheck must exit 0 on a clean tree:\n${output}`).toBe(
			0,
		);
		expect(output).toContain("transaction sites");
		expect(output).toContain("PASS");
	});
});

// --- part (c): catch behaviour — end-to-end through the CLI ------------------------------------

test("NEVR-1417 R1: a pool query inside a transaction fails the check (the Multica shape)", () => {
	withMutation(
		TOOL_APPROVAL,
		(text) =>
			text.replace(
				"return store.transaction(async (tx) => {\n\t\t\tconst [{ n }] =",
				"return store.transaction(async (tx) => {\n\t\t\t\tawait store.sql`SELECT 1`; // seeded pool reach\n\t\t\tconst [{ n }] =",
			),
		() => {
			const { status, output } = runCli();
			expect(
				status,
				`seeded pool reach must redden the check:\n${output}`,
			).toBe(1);
			expect(output).toContain("pool query via store.sql");
		},
	);
});

test("NEVR-1417 R2: a nested transaction inside a transaction fails the check", () => {
	withMutation(
		TOOL_APPROVAL,
		(text) =>
			text.replace(
				"return store.transaction(async (tx) => {\n\t\t\tconst [{ n }] =",
				"return store.transaction(async (tx) => {\n\t\t\t\tawait store.transaction(async (nested) => { await nested`SELECT 1`; });\n\t\t\tconst [{ n }] =",
			),
		() => {
			const { status, output } = runCli();
			expect(
				status,
				`seeded nested transaction must redden the check:\n${output}`,
			).toBe(1);
			expect(output).toContain("nested transaction: store.transaction");
		},
	);
});

test("NEVR-1417 R3: the db.ts pool runner inside an effect transaction fails the check", () => {
	withMutation(
		AUTH_MAIN,
		(text) =>
			text.replace(
				"await transaction(sql, assertNoStrangers(sql));",
				"await transaction(sql, (run(Effect.succeed(1)), assertNoStrangers(sql)));",
			),
		() => {
			const { status, output } = runCli();
			expect(
				status,
				`seeded db.ts runner must redden the check:\n${output}`,
			).toBe(1);
			expect(output).toContain(
				"db.ts run — the pool's runner — inside a transaction",
			);
		},
	);
});

test("NEVR-1417 S1: a suppression with a reason passes", () => {
	withMutation(
		TOOL_APPROVAL,
		(text) =>
			text.replace(
				"return store.transaction(async (tx) => {\n\t\t\tconst [{ n }] =",
				"return store.transaction(async (tx) => {\n\t\t\t\t// txconncheck:allow seeded reach for the gate (multica #14252 shape)\n\t\t\t\tawait store.sql`SELECT 1`;\n\t\t\tconst [{ n }] =",
			),
		() => {
			const { status, output } = runCli();
			expect(status, `a reasoned suppression must pass:\n${output}`).toBe(0);
		},
	);
});

test("NEVR-1417 S2: a dead suppression is itself an error", () => {
	withMutation(
		TOOL_APPROVAL,
		(text) =>
			text.replace(
				"return store.transaction(async (tx) => {\n\t\t\tconst [{ n }] =",
				"return store.transaction(async (tx) => {\n\t\t\t\t// txconncheck:allow seeded reach for the gate (multica #14252 shape)\n\t\t\tconst [{ n }] =",
			),
		() => {
			const { status, output } = runCli();
			expect(
				status,
				`a suppression that no longer suppresses anything must fail:\n${output}`,
			).toBe(1);
			expect(output).toContain("dead suppression");
		},
	);
});

test("NEVR-1417 S3: a suppression without a reason is an error", () => {
	withMutation(
		TOOL_APPROVAL,
		(text) =>
			text.replace(
				"return store.transaction(async (tx) => {\n\t\t\tconst [{ n }] =",
				"return store.transaction(async (tx) => {\n\t\t\t\t// txconncheck:allow\n\t\t\t\tawait store.sql`SELECT 1`;\n\t\t\tconst [{ n }] =",
			),
		() => {
			const { status, output } = runCli();
			expect(status, `a reason-less suppression must fail:\n${output}`).toBe(1);
			expect(output).toContain("carries no reason");
		},
	);
});
