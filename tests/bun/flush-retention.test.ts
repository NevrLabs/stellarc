import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlaneError } from "../../apps/stellarc-node/src/main";
import { runTask } from "../../apps/stellarc-node/src/runner";
import type { TaskDescriptor } from "../../packages/agents/src/protocol";

/**
 * NEVR-938 — flush retention in the runner (the write half of the
 * Paseo #11711 / Multica #9999 family: a failure must never resolve as a
 * successful empty and latch into the durable record as if it were the
 * record).
 *
 * Coverage (the runner's flush seam, driven directly with hooks — no plane,
 * no PG; the store-side truncation marker lives in
 * tests/integration/agents.test.ts T1):
 * - F1 a PERSISTENT append failure fails the run loudly as
 *   platform.node_error — retained items are never a silent gap.
 * - F2 a TRANSIENT append failure retains its undelivered items and the
 *   next 500 ms tick delivers exactly them (nothing lost, order kept) —
 *   and the flush chain heals instead of going permanently dark.
 * - F3 a plane REFUSAL (terminal 409 — the shape appendItems answers
 *   after a cancel reaps the row) drops the items with a log line, never
 *   retries, and never fails the run.
 */

const FAKE = {
	command: process.execPath,
	args: [join(process.cwd(), "tests/fixtures/fake-acp-agent.ts")],
};
const TASK = {
	id: "t1",
	org: "acme",
	attempt: 1,
	prompt: "echo PONG",
	subjectRef: null,
	leaseMs: 60_000,
	agent: {
		id: "a1",
		name: "byo",
		harness: "fake",
		model: null,
		instructions: "",
		mcpServers: [] as ReadonlyArray<{
			readonly name: string;
			readonly command: string;
			readonly args: readonly string[];
			readonly env: ReadonlyArray<{
				readonly name: string;
				readonly value: string;
			}>;
		}>,
		/** Null preserves the legacy allow-once permission behaviour. */
		permissionPolicy: null,
	},
} satisfies TaskDescriptor;

const resources: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (resources.length > 0) await resources.pop()?.();
});
const workRoot = async () => {
	const dir = await mkdtemp(join(tmpdir(), "stellarc-flush-"));
	resources.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
};

test("F1 a persistent append failure fails the run loudly — retained items are never a silent transcript gap", async () => {
	const logs: string[] = [];
	const out = await runTask(TASK, FAKE, {
		workdir: await workRoot(),
		heartbeatMs: 5_000,
		onStart: async () => {},
		onItems: async () => {
			throw new Error("plane unreachable");
		},
		heartbeat: async () => ({ cancelled: false }),
		onPermissionRequest: async () => {
			throw new Error("policy-less agent never parks");
		},
		log: (m) => logs.push(m),
	});
	// Pre-NEVR-938 this run reported `completed` with every item silently
	// dropped on the floor.
	expect(out.outcome).toBe("failed");
	expect(out.failureCode).toBe("platform.node_error");
	expect(String(out.failureMessage)).toMatch(
		/item\(s\) were retained but never reached the plane/,
	);
	expect(logs.some((m) => m.includes("never reached the plane"))).toBe(true);
});

test("F2 a transient append failure retains its items and the next flush tick delivers exactly them", async () => {
	const logs: string[] = [];
	const delivered: string[] = []; // item kinds, in delivery order
	let failedBatch: string[] = []; // kinds of the append that failed
	let appendCalls = 0;
	let deliveredAfterRetry = false;
	const start = Date.now();
	// "hang" keeps the run alive across flush ticks; the heartbeat cancels
	// as soon as the retained items actually land (event-driven, no clock
	// race) with a wall-clock backstop so a pre-fix tree fails fast instead
	// of timing out.
	const out = await runTask({ ...TASK, prompt: "hang" }, FAKE, {
		workdir: await workRoot(),
		heartbeatMs: 100,
		onStart: async () => {},
		onItems: async (batch) => {
			appendCalls += 1;
			if (appendCalls === 1) {
				failedBatch = batch.map((i) => i.kind);
				throw new Error("plane unreachable");
			}
			delivered.push(...batch.map((i) => i.kind));
			deliveredAfterRetry = true;
		},
		heartbeat: async () => ({
			cancelled: deliveredAfterRetry || Date.now() - start > 8_000,
		}),
		onPermissionRequest: async () => {
			throw new Error("policy-less agent never parks");
		},
		log: (m) => logs.push(m),
	});
	expect(out.outcome).toBe("cancelled");
	// The failed append was retained, not dropped: a later link ran —
	// pre-NEVR-938 one rejection poisoned the whole flush chain.
	expect(appendCalls).toBeGreaterThanOrEqual(2);
	// Exactly the batch that failed is the batch that later arrived:
	// nothing lost, order kept.
	expect(delivered).toEqual(failedBatch);
	expect(logs.some((m) => /retained \d+ item\(s\) for retry/.test(m))).toBe(
		true,
	);
});

test("F3 a plane refusal (terminal 409) drops the undelivered items with a log line — never a retry loop, never a failed run", async () => {
	const logs: string[] = [];
	let refusals = 0;
	let refused = false;
	const start = Date.now();
	const out = await runTask({ ...TASK, prompt: "hang" }, FAKE, {
		workdir: await workRoot(),
		heartbeatMs: 100,
		onStart: async () => {},
		onItems: async () => {
			refusals += 1;
			refused = true;
			throw new PlaneError(409, "task is cancelled");
		},
		heartbeat: async () => ({
			cancelled: refused || Date.now() - start > 8_000,
		}),
		onPermissionRequest: async () => {
			throw new Error("policy-less agent never parks");
		},
		log: (m) => logs.push(m),
	});
	expect(out.outcome).toBe("cancelled");
	// A 4xx refusal is permanent for this run — one attempt, then a logged
	// drop; retained stays empty, so no retry loop hammers a terminal row.
	expect(refusals).toBe(1);
	expect(logs.some((m) => m.includes("they will not be retried"))).toBe(true);
	expect(logs.some((m) => m.includes("retained"))).toBe(false);
});
