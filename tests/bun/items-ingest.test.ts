import { afterEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlaneClient, PlaneError } from "../../apps/stellarc-node/src/main";
import { runTask } from "../../apps/stellarc-node/src/runner";
import {
	agentsHttp,
	staticOperatorAuth,
} from "../../packages/agents/src/index";
import type { Item, TaskDescriptor } from "../../packages/agents/src/protocol";
import { migrate } from "../../packages/db/src/migrate";
import { disposablePostgres } from "../helpers/postgres";

/**
 * NEVR-890 — forward-compatible items ingest (the Paseo #11284 fix class:
 * accept newer list variants instead of dropping whole messages). Nodes are
 * independently upgradable (BYO-agent), so a node running ahead of the plane
 * can emit an item kind the plane has not learned. An unknown kind must cost
 * ONE element, never the batch — today the strict Items decode rejects the
 * whole report with a 400, the node's flush chain poisons, and the attempt
 * silently loses the rest of its transcript.
 *
 * Regression plays (pre-registered on the issue):
 * - (a) one unknown-kind element between two valid ones: the two persist,
 *   the skip is recorded as data (seq/kind/path in the response), 200. A
 *   re-send of the same report is lossless (ON CONFLICT DO NOTHING — the
 *   node-side re-flush precondition).
 * - (b) extra keys on the report and on an item are accepted (already true
 *   today; locked here so it stays true).
 * - (c) a known kind with a malformed field fails the report — never a
 *   silent shrink. An unknown kind that is ALSO malformed fails too: the
 *   drop rule is "the element's only failures are unknown kind literals".
 * - (d) the node survives a 4xx on the items POST: logged, the attempt
 *   completes, and the failed batch is re-flushed by seq.
 *
 * Sabotage (proves these tests can go red): revert the items route in
 * packages/agents/src/http.ts to the strict whole-report decode — (a) then
 * throws PlaneError 400 at the first client call. Revert the flush chain in
 * apps/stellarc-node/src/runner.ts to the un-caught
 * `flushing.then(() => hooks.onItems(items))` — (d) then delivers nothing
 * after the failure and logs "final flush failed", not "items flush failed".
 */

const OPERATOR = "test-operator-token";
const FAKE = {
	command: process.execPath,
	args: [join(process.cwd(), "tests/fixtures/fake-acp-agent.ts")],
};
const at = (i: number) => `2026-11-29T00:00:0${i}.000Z`;

const resources: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (resources.length > 0) await resources.pop()?.();
});

async function plane() {
	const db = await disposablePostgres();
	resources.push(db.close);
	await migrate(db.sql);
	const agents = agentsHttp(db.sql, {
		operatorAuth: staticOperatorAuth(OPERATOR),
	});
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 45,
		fetch: (r) =>
			agents.matches(r)
				? agents.handler(r)
				: new Response("nope", { status: 404 }),
	});
	resources.push(async () => {
		server.stop(true);
		await agents.dispose();
	});
	const op = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(`${server.url.origin}/orgs/acme/v1/${path}`, {
			method,
			headers: {
				authorization: `Bearer ${OPERATOR}`,
				"content-type": "application/json",
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return {
			status: res.status,
			// biome-ignore lint/suspicious/noExplicitAny: test JSON
			body: (await res.json().catch(() => null)) as any,
		};
	};
	return { db, url: server.url.origin, op };
}

async function registerNodeAndAgent(p: Awaited<ReturnType<typeof plane>>) {
	const n = await p.op("POST", "nodes", { name: "laptop" });
	expect(n.status).toBe(201);
	const client = new PlaneClient(p.url, n.body.token);
	await client.call("hello", { version: "test", harnesses: ["fake"] });
	const a = await p.op("POST", "agents", {
		name: "builder",
		nodeId: n.body.node.id,
		harness: "fake",
	});
	expect(a.status).toBe(201);
	return { token: n.body.token as string, agentId: a.body.id as string };
}

/** A claimed-and-started task to report items against, through the real
 * plane seams (node auth, ownership, attempt match). */
async function startedTask(
	p: Awaited<ReturnType<typeof plane>>,
	token: string,
	agentId: string,
) {
	const t = await p.op("POST", "tasks", { agentId, prompt: "echo x" });
	expect(t.status).toBe(201);
	const client = new PlaneClient(p.url, token);
	const c = await client.call<{ task: TaskDescriptor }>("claim", {
		waitMs: 0,
	});
	if (!c) throw new Error("expected a claimable task");
	await client.call(`tasks/${c.task.id}/start`, {
		attempt: 1,
		nativeSessionId: "sess-nevr890",
	});
	return { client, id: c.task.id as string };
}

/** POST an items report, mapping a plane 4xx to its status instead of a
 * thrown PlaneError (the node-side behaviour under test in (d)). */
async function postItems<T>(client: PlaneClient, id: string, report: unknown) {
	try {
		const body = await client.call<T>(`tasks/${id}/items`, report);
		return { status: 200, body };
	} catch (error) {
		if (error instanceof PlaneError)
			return { status: error.status, body: null };
		throw error;
	}
}

// ── (a): an unknown kind costs one element, never the batch ─────────────────

test("(a) one unknown-kind element between two valid ones: the two persist, the skip is recorded, 200", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const { client, id } = await startedTask(p, token, agentId);

	const report = {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "message",
				body: { role: "assistant", content: [{ type: "text", text: "one" }] },
				occurredAt: at(0),
			},
			// A node running ahead of the plane's protocol: an item kind the
			// plane has not learned yet, well-shaped otherwise.
			{
				seq: 1,
				kind: "future_telemetry",
				body: { anything: true },
				occurredAt: at(1),
			},
			{
				seq: 2,
				kind: "message",
				body: { role: "assistant", content: [{ type: "text", text: "two" }] },
				occurredAt: at(2),
			},
		],
	};
	const res = await postItems<{
		inserted: number;
		skipped: Array<{ seq: number; kind: string; path: string }>;
	}>(client, id, report);
	expect(res.status).toBe(200);
	expect(res.body?.inserted).toBe(2);
	expect(res.body?.skipped).toEqual([
		{ seq: 1, kind: "future_telemetry", path: '["items"][1]["kind"]' },
	]);

	const rows = await p.db.sql<Array<{ seq: number; kind: string }>>`
		SELECT seq, kind FROM agent_task_item
		WHERE task_id=${id} AND attempt=1 ORDER BY seq`;
	expect(rows.map((r) => ({ seq: r.seq, kind: r.kind }))).toEqual([
		{ seq: 0, kind: "message" },
		{ seq: 2, kind: "message" },
	]);

	// The node-side pair's precondition: re-sending the same batch is
	// lossless — the plane keeps what it already accepted (seq-keyed ON
	// CONFLICT DO NOTHING) and reports inserted=0.
	const again = await postItems<{
		inserted: number;
		skipped: Array<{ seq: number; kind: string }>;
	}>(client, id, report);
	expect(again.status).toBe(200);
	expect(again.body?.inserted).toBe(0);
	const rowsAfter = await p.db.sql`
		SELECT seq FROM agent_task_item WHERE task_id=${id} ORDER BY seq`;
	expect(rowsAfter.length).toBe(2);
}, 120_000);

// ── (b): extra keys are tolerated (already true — locked so it stays true) ──

test("(b) extra keys on the report and on an item are accepted", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const { client, id } = await startedTask(p, token, agentId);

	const res = await postItems<{ inserted: number; skipped: unknown[] }>(
		client,
		id,
		{
			attempt: 1,
			futureReportField: true,
			items: [
				{
					seq: 0,
					kind: "message",
					body: { role: "assistant", content: [] },
					occurredAt: at(0),
					futureItemField: "v2 field",
				},
			],
		},
	);
	expect(res.status).toBe(200);
	expect(res.body?.inserted).toBe(1);
	expect(res.body?.skipped).toEqual([]);
	const rows = await p.db.sql`
		SELECT kind FROM agent_task_item WHERE task_id=${id}`;
	expect(rows.length).toBe(1);
}, 120_000);

// ── (c): known-bad still fails the report — never a silent shrink ────────────

test("(c) a malformed element fails the whole report: known kind, and unknown-kind-with-bad-fields", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const { client, id } = await startedTask(p, token, agentId);

	// A known kind with a missing required field.
	const knownBad = await postItems(client, id, {
		attempt: 1,
		items: [{ seq: 0, kind: "message", body: {} }],
	});
	expect(knownBad.status).toBe(400);

	// An unknown kind that is ALSO malformed: not "only unknown kind
	// literals", so it fails rather than silently shrinking the batch.
	const unknownAndBad = await postItems(client, id, {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "message",
				body: {},
				occurredAt: at(0),
			},
			{ seq: 1, kind: "future_telemetry", body: {} },
		],
	});
	expect(unknownAndBad.status).toBe(400);

	// Nothing persisted: the transcript did not shrink invisibly.
	const rows = await p.db.sql`
		SELECT seq FROM agent_task_item WHERE task_id=${id}`;
	expect(rows.length).toBe(0);
}, 120_000);

// ── (d): the node survives a 4xx on the items POST ───────────────────────────

const TASK: TaskDescriptor = {
	id: "t-nevr890",
	org: "acme",
	attempt: 1,
	prompt: "slow 2500",
	subjectRef: null,
	leaseMs: 60_000,
	agent: {
		id: "a1",
		name: "byo",
		harness: "fake",
		model: null,
		instructions: "",
		mcpServers: [],
		permissionPolicy: null,
	},
};

test("(d) a 4xx on the items POST never kills the attempt: logged, batch re-flushed by seq", async () => {
	const logs: string[] = [];
	const sends: Array<{ ok: boolean; seqs: number[] }> = [];
	let failFirst = true;

	const out = await runTask(TASK, FAKE, {
		workdir: await mkdtemp(join(tmpdir(), "nevr890-node-")),
		heartbeatMs: 5_000,
		log: (m) => logs.push(m),
		onStart: async () => {},
		onItems: async (batch: ReadonlyArray<Item>) => {
			const seqs = batch.map((i) => i.seq);
			if (failFirst) {
				failFirst = false;
				sends.push({ ok: false, seqs });
				// A version-skewed plane rejecting the batch wholesale —
				// exactly what PlaneClient throws on a 4xx.
				throw new PlaneError(
					400,
					'{"_tag":"BadRequest","message":"strict decode"}',
				);
			}
			sends.push({ ok: true, seqs });
		},
		heartbeat: async () => ({ cancelled: false }),
		onPermissionRequest: async () => {},
	});

	// The attempt survived: the drive loop never saw the send failure.
	expect(out.outcome).toBe("completed");
	expect(out.stopReason).toBe("end_turn");

	// The first send failed and carried real items...
	const failedSeqs = sends.find((s) => !s.ok)?.seqs ?? [];
	expect(failedSeqs.length).toBeGreaterThan(0);
	// ...the skip surfaced as a log line...
	expect(logs.some((l) => l.startsWith("items flush failed"))).toBe(true);
	// ...and the failed batch came back, re-flushed by seq, in a later
	// successful send — nothing lost across the whole run.
	const delivered = sends.filter((s) => s.ok).flatMap((s) => s.seqs);
	for (const seq of failedSeqs) expect(delivered).toContain(seq);
	expect([...new Set(delivered)].sort((a, b) => a - b)).toEqual([0, 1]);
}, 60_000);
