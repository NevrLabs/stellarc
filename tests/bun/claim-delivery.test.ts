import { afterEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
	executeClaimed,
	type NodeConfig,
	PlaneClient,
} from "../../apps/stellarc-node/src/main";
import { StartAborted } from "../../apps/stellarc-node/src/runner";
import {
	agentsHttp,
	staticOperatorAuth,
} from "../../packages/agents/src/index";
import type { TaskDescriptor } from "../../packages/agents/src/protocol";
import { AgentStore } from "../../packages/agents/src/store";
import { migrate } from "../../packages/db/src/migrate";
import { disposablePostgres } from "../helpers/postgres";

/**
 * NEVR-983 — held-task reporting on claim, bounded redelivery of
 * claimed-but-undelivered tasks, and the terminal `platform.delivery_failed`
 * failure code (Multica #12061 / MUL-10604 pattern). A claim commits
 * server-side before the node has received anything, so a lost claim response
 * used to leave the task invisible until its lease expired — burning a
 * phantom attempt misattributed as "Node stopped heartbeating".
 *
 * Coverage (driven through the REAL HTTP seam; a "lost" claim response is
 * simulated by simply not reporting the task as held):
 * - D1 lost claim response ⇒ the node's next claim omits it from its held
 *   report ⇒ redelivered on that very claim: same attempt (never burns one),
 *   claim generation bumped, `task-redelivered` event.
 * - D2 a task the node DOES hold is never redelivered.
 * - D3 claim-generation fence: a superseded generation's reports 409; the
 *   current generation's drive the attempt to completion.
 * - D4 bounded delivery: a claim undeliverable past the delivery window
 *   fails terminally with `platform.delivery_failed` — and stays failed.
 * - D5 attribution: a never-started claim on an ALIVE node (heartbeating a
 *   sibling task) requeues as `platform.delivery_failed`, never "Node stopped
 *   heartbeating"; a dark node keeps the lease_expired semantics (A7).
 * - D6 a redelivered claim carries the SAME resume the lost response had.
 * - D7 unparseable/oversized held lists disable recovery for that claim —
 *   they never read as "holds nothing" and mass-redeliver.
 *
 * The settle seam (NEVR-1368, Paseo #15352 pattern — a deadline releases the
 * lane, never the claim), driven end-to-end through executeClaimed, the real
 * plane, and the fake ACP harness:
 * - S1 a start whose response is lost, with the plane having processed it, is
 *   never re-admitted while the original settles: the node's retry settles
 *   idempotently against the same generation and the attempt completes.
 * - S2 a late items upload and finish from a superseded generation are
 *   rejected at the claim-generation fence, never merged.
 * - S3 a refused start is abandoned with NO failure report — the work returns
 *   through the redelivery lane with no attempt burn.
 * - S4 a start that never settles within the deadline releases the lane, never
 *   the claim: no report, no requeue, no burn; redelivery re-hands the attempt.
 * - S5 a retried start from the current generation settles idempotently: 200,
 *   one task-started, no rewrite.
 */

const OPERATOR = "test-operator-token";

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
		instructions: "You are terse.",
	});
	expect(a.status).toBe(201);
	return { token: n.body.token as string, agentId: a.body.id as string };
}

/** Claim with the given held-task report (undefined = a node that reports
 * nothing; the raw value passes through unvalidated on purpose — D7). */
const claim = (client: PlaneClient, heldTaskIds?: unknown) =>
	client.call<{ task: TaskDescriptor }>(
		"claim",
		heldTaskIds === undefined ? { waitMs: 0 } : { waitMs: 0, heldTaskIds },
	);

const createTask = async (
	p: Awaited<ReturnType<typeof plane>>,
	agentId: string,
	prompt: string,
) => {
	const t = await p.op("POST", "tasks", { agentId, prompt });
	expect(t.status).toBe(201);
	return t.body.id as string;
};

const taskRow = async (p: Awaited<ReturnType<typeof plane>>, id: string) => {
	const [row] = await p.db
		.sql`SELECT * FROM agent_task WHERE id=${id} AND org='acme'`;
	// biome-ignore lint/suspicious/noExplicitAny: test row
	return row as any;
};

const events = async (p: Awaited<ReturnType<typeof plane>>) =>
	(
		await p.db.sql<
			// biome-ignore lint/suspicious/noExplicitAny: test payload JSON
			{ plugin_type: string; payload: any }[]
		>`SELECT plugin_type, payload FROM event WHERE org='acme' ORDER BY seq`
	).map((e) => ({ type: e.plugin_type, payload: e.payload }));

const reap = (p: Awaited<ReturnType<typeof plane>>) =>
	Effect.runPromise(new AgentStore(p.db.sql).reapExpired());

/** Expect a plane call to 409 (the CAS fence rejecting a stale report). */
async function expectConflict(fn: () => Promise<unknown>) {
	let status = -1;
	try {
		await fn();
	} catch (error) {
		status = (error as { status?: number }).status ?? -1;
	}
	expect(status).toBe(409);
}

// ── the settle seam (NEVR-1368): S-play harness ─────────────────────────────

/** Fake ACP harness (the node test fixture): "echo <text>" answers the prompt
 * and ends the turn — enough to drive executeClaimed end-to-end against the
 * real plane. */
const FAKE_HARNESS = {
	command: process.execPath,
	args: [join(import.meta.dir, "../fixtures/fake-acp-agent.ts")],
};

/** A node config pointing one "fake" harness at a fresh work root; the token
 * is inert (executeClaimed authenticates through the plane it is handed). */
async function nodeConfig(
	server: string,
	startResolveMs?: number,
): Promise<NodeConfig> {
	return {
		server,
		token: "inert-under-executeClaimed",
		workRoot: await mkdtemp(join(tmpdir(), "settle-seam-")),
		concurrency: 1,
		harnesses: { fake: FAKE_HARNESS },
		startResolveMs,
	};
}

/** A PlaneClient for the settle-seam plays: every call is forwarded to the
 * real plane over the real HTTP seam, but start reports can be made to die
 * in transit, and finish reports are recorded. Per start attempt (1-based):
 * - "blackhole" — the request never reaches the plane (dead network);
 * - "lost" — the plane processes it, the response dies on the way back;
 * - "forward" — normal delivery. */
class SeamPlane extends PlaneClient {
	readonly finishCalls: string[] = [];
	private startCalls = 0;
	constructor(
		server: string,
		token: string,
		private readonly startMode: (n: number) => "blackhole" | "lost" | "forward",
	) {
		super(server, token);
	}
	override async call<T>(
		path: string,
		body: unknown,
		signal?: AbortSignal,
	): Promise<T | null> {
		if (path.endsWith("/finish")) this.finishCalls.push(path);
		if (path.endsWith("/start")) {
			const mode = this.startMode(++this.startCalls);
			if (mode === "blackhole") throw new Error("simulated dead network");
			const reply = await super.call<T>(path, body, signal);
			if (mode === "lost") throw new Error("simulated lost start response");
			return reply;
		}
		return super.call<T>(path, body, signal);
	}
}

// ── D1: lost claim response redelivered on the very next claim ──────────────

test("D1 a lost claim response is redelivered on the next claim: same attempt, bumped generation, event", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client);
	expect(t1?.task.id).toBe(id);
	expect(t1?.task.attempt).toBe(1);
	expect(t1?.task.claimGen).toBe(1);

	// The response never reached the node: the next claim reports "I hold
	// nothing" — the redelivery signal.
	const t2 = await claim(client, []);
	expect(t2?.task.id).toBe(id);
	expect(t2?.task.attempt).toBe(1); // redelivery never burns an attempt
	expect(t2?.task.claimGen).toBe(2); // the generation fence bumped

	const row = await taskRow(p, id);
	expect(row.status).toBe("claimed");
	expect(row.attempt).toBe(1);
	expect(row.claim_gen).toBe(2);
	expect(row.first_claimed_at).not.toBeNull();

	const evs = await events(p);
	expect(evs.filter((e) => e.type === "agents:task-redelivered")).toEqual([
		{
			type: "agents:task-redelivered",
			payload: { id, attempt: 1, nodeId: expect.any(String), claimGen: 2 },
		},
	]);
}, 120_000);

// ── D2: a held task is never redelivered ────────────────────────────────────

test("D2 a task the node reports as held is never redelivered", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client);
	expect(t1?.task.claimGen).toBe(1);

	const t2 = await claim(client, [id]);
	expect(t2).toBeNull(); // held: no redelivery, nothing else queued

	const row = await taskRow(p, id);
	expect(row.claim_gen).toBe(1);
}, 120_000);

// ── D3: the claim-generation fence ──────────────────────────────────────────

test("D3 a superseded generation's reports are 409'd; the current generation completes the attempt", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client);
	expect(t1?.task.claimGen).toBe(1);
	const t2 = await claim(client, []);
	expect(t2?.task.claimGen).toBe(2);

	// The node received only the redelivery (gen 2). A late start from the
	// superseded generation loses its CAS.
	await expectConflict(() =>
		client.call(`tasks/${id}/start`, { attempt: 1, claimGen: 1 }),
	);
	await client.call(`tasks/${id}/start`, { attempt: 1, claimGen: 2 });

	// A late finish from the old generation also loses; the current one lands.
	await expectConflict(() =>
		client.call(`tasks/${id}/finish`, {
			attempt: 1,
			claimGen: 1,
			outcome: "completed",
		}),
	);
	await client.call(`tasks/${id}/finish`, {
		attempt: 1,
		claimGen: 2,
		outcome: "completed",
	});
	const got = await p.op("GET", `tasks/${id}`);
	expect(got.body.task.status).toBe("completed");
}, 120_000);

// ── D4: bounded delivery window ─────────────────────────────────────────────

test("D4 a claim undeliverable past the delivery window fails terminally with platform.delivery_failed — and stays failed", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client); // response lost
	expect(t1).not.toBeNull();

	// Past the (default 10-minute) delivery window, lease expired.
	await p.db.sql`UPDATE agent_task SET lease_until=now() - interval '1 second',
    first_claimed_at=now() - interval '601 seconds' WHERE id=${id}`;
	await reap(p);

	const row = await taskRow(p, id);
	expect(row.status).toBe("failed");
	expect(row.failure_code).toBe("platform.delivery_failed");
	expect(row.failure_message).toBe("task could not be delivered to its node");

	const evs = await events(p);
	expect(
		evs.filter((e) => e.type === "agents:task-finished").map((e) => e.payload),
	).toEqual([
		{
			id,
			attempt: 1,
			outcome: "failed",
			failureCode: "platform.delivery_failed",
		},
	]);

	// Bounded: reaping again never recycles it — no second terminal event.
	await reap(p);
	const evs2 = await events(p);
	expect(evs2.filter((e) => e.type === "agents:task-finished").length).toBe(1);
}, 120_000);

// ── D5: attribution — alive node vs dark node ───────────────────────────────

test("D5 a never-started claim on an ALIVE node requeues as platform.delivery_failed; a dark node keeps lease_expired", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);

	// A: running and heartbeating. B and C: claimed, responses lost, never
	// started (all claims happen BEFORE any reaping, so no claim races a
	// requeue).
	const a = await createTask(p, agentId, "run long");
	const b = await createTask(p, agentId, "echo done");
	const c = await createTask(p, agentId, "echo twice");
	const ta = await claim(client);
	expect(ta?.task.id).toBe(a);
	await client.call(`tasks/${a}/start`, {
		attempt: 1,
		claimGen: 1,
	});
	const tb = await claim(client);
	expect(tb?.task.id).toBe(b);
	const tc = await claim(client);
	expect(tc?.task.id).toBe(c);

	// The node is demonstrably alive — it just heartbeated its OTHER task.
	await client.call(`tasks/${a}/heartbeat`, { attempt: 1, claimGen: 1 });

	// B's lease lapses while the node keeps beating.
	await p.db
		.sql`UPDATE agent_task SET lease_until=now() - interval '1 second' WHERE id=${b}`;
	await reap(p);

	const rowB = await taskRow(p, b);
	expect(rowB.status).toBe("queued");
	expect(rowB.attempt).toBe(1); // requeued, no attempt consumed yet
	expect(rowB.failure_code).toBe("platform.delivery_failed");
	expect(rowB.failure_message).toBe("Claim was never delivered to the node");

	// The dark-node case keeps today's semantics exactly (A7): a node that
	// stopped heartbeating names the lease fault, not a delivery loss.
	await p.db
		.sql`UPDATE agent_task SET lease_until=now() - interval '1 second' WHERE id=${c}`;
	await p.db
		.sql`UPDATE agent_node SET last_seen_at=now() - interval '120 seconds'`;
	await reap(p);

	const rowC = await taskRow(p, c);
	expect(rowC.status).toBe("queued");
	expect(rowC.failure_code).toBe("platform.lease_expired");
	expect(rowC.failure_message).toBe("Node stopped heartbeating");
}, 120_000);

// ── D6: a redelivered claim carries the same resume the lost response had ───

test("D6 a redelivered claim carries the same resume the lost response carried", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	// Attempt 1 starts and reports one item, then the node goes dark.
	const t1 = await claim(client);
	expect(t1?.task.attempt).toBe(1);
	await client.call(`tasks/${id}/start`, {
		attempt: 1,
		claimGen: 1,
	});
	const item = {
		seq: 0,
		kind: "message",
		body: { text: "step one" },
		occurredAt: new Date().toISOString(),
	};
	await client.call(`tasks/${id}/items`, {
		attempt: 1,
		claimGen: 1,
		items: [item],
	});
	await p.db
		.sql`UPDATE agent_task SET lease_until=now() - interval '1 second' WHERE id=${id}`;
	await p.db
		.sql`UPDATE agent_node SET last_seen_at=now() - interval '120 seconds'`;
	await reap(p); // dark node ⇒ requeued platform.lease_expired

	// Attempt 2 is claimed with its resume — and that response is lost (the
	// task is never held by the node).
	const t2 = await claim(client);
	expect(t2?.task.attempt).toBe(2);
	expect(t2?.task.claimGen).toBe(2);
	expect(t2?.task.resume).toEqual({
		fromAttempt: 1,
		failureCode: "platform.lease_expired",
		items: [
			{
				seq: 0,
				kind: "message",
				body: { text: "step one" },
				occurredAt: item.occurredAt,
			},
		],
		omitted: 0,
	});

	// The redelivery must hand the node EXACTLY what the lost response
	// carried: same attempt, same resume — only the generation moved.
	const t3 = await claim(client, []);
	expect(t3?.task.attempt).toBe(2);
	expect(t3?.task.claimGen).toBe(3);
	expect(t3?.task.resume).toEqual(t2?.task.resume);

	// And the redelivered attempt drives to completion through the fence.
	await client.call(`tasks/${id}/start`, {
		attempt: 2,
		claimGen: 3,
	});
	await client.call(`tasks/${id}/finish`, {
		attempt: 2,
		claimGen: 3,
		outcome: "completed",
	});
	const got = await p.op("GET", `tasks/${id}`);
	expect(got.body.task.status).toBe("completed");
}, 120_000);

// ── D7: unparseable/oversized held lists disable recovery, never empty ──────

test("D7 an unparseable or oversized held list disables recovery for that claim — never reads as empty", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client); // response lost
	expect(t1).not.toBeNull();

	// A garbage list decodes to null (recovery disabled), not to []: nothing
	// is redelivered while the node may be actively running the task.
	expect(await claim(client, "garbage")).toBeNull();
	expect(
		await claim(
			client,
			Array.from({ length: 1001 }, (_, i) => i),
		),
	).toBeNull();
	const row = await taskRow(p, id);
	expect(row.claim_gen).toBe(1); // untouched — recovery was disabled

	// A well-formed empty list is a real report and DOES redeliver.
	const t2 = await claim(client, []);
	expect(t2?.task.claimGen).toBe(2);
}, 120_000);

// ── S1: the settle seam — a lost start response, plane having processed it ──

test("S1 a lost start response, plane having processed it, never re-admits: the retry settles idempotently and the attempt completes", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client);
	if (!t1) throw new Error("expected a task");
	expect(t1.task.claimGen).toBe(1);

	// The first start is processed by the plane (row running, task-started
	// written, receipts recorded) but its response dies in transit: the node
	// cannot know whether the plane got it.
	const seam = new SeamPlane(p.url, token, (n) =>
		n === 1 ? "lost" : "forward",
	);
	await executeClaimed(seam, await nodeConfig(p.url), t1.task);

	// The retry settled against the SAME generation — the receipt completed
	// on the original's resolution — and the run finished normally: no
	// re-admission, no phantom fault, no second start event.
	const row = await taskRow(p, id);
	expect(row.status).toBe("completed");
	expect(row.attempt).toBe(1);
	expect(row.claim_gen).toBe(1);
	expect(row.failure_code).toBeNull();

	const evs = await events(p);
	expect(evs.filter((e) => e.type === "agents:task-redelivered")).toEqual([]);
	expect(evs.filter((e) => e.type === "agents:task-requeued")).toEqual([]);
	expect(evs.filter((e) => e.type === "agents:task-started")).toHaveLength(1);
}, 120_000);

// ── S2: the fence rejects a superseded generation's upload, never merges ────

test("S2 a late items upload and finish from a superseded generation are 409'd at the fence, never merged", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client);
	if (!t1) throw new Error("expected a task");
	const t2 = await claim(client, []); // redelivery: generation 2
	if (!t2) throw new Error("expected a redelivery");
	expect(t2.task.claimGen).toBe(2);
	await client.call(`tasks/${id}/start`, { attempt: 1, claimGen: 2 });

	// The superseded generation's late upload and finish are rejected at the
	// claim-generation fence (owned()'s CAS) — never merged.
	const stale = {
		seq: 0,
		kind: "message",
		body: { text: "stale write" },
		occurredAt: new Date().toISOString(),
	};
	await expectConflict(() =>
		client.call(`tasks/${id}/items`, {
			attempt: 1,
			claimGen: 1,
			items: [stale],
		}),
	);
	await expectConflict(() =>
		client.call(`tasks/${id}/finish`, {
			attempt: 1,
			claimGen: 1,
			outcome: "completed",
		}),
	);

	// The current generation's upload and finish land.
	const live = {
		seq: 0,
		kind: "message",
		body: { text: "live write" },
		occurredAt: new Date().toISOString(),
	};
	await client.call(`tasks/${id}/items`, {
		attempt: 1,
		claimGen: 2,
		items: [live],
	});
	await client.call(`tasks/${id}/finish`, {
		attempt: 1,
		claimGen: 2,
		outcome: "completed",
	});

	const items = await p.db.sql<
		{ body: { text: string } }[]
	>`SELECT body FROM agent_task_item WHERE task_id=${id} AND kind='message' ORDER BY seq`;
	expect(items.map((r) => r.body.text)).toEqual(["live write"]);
	const row = await taskRow(p, id);
	expect(row.status).toBe("completed");
}, 120_000);

// ── S3: a refused start is abandoned with no report, no attempt burn ────────

test("S3 a refused start is abandoned with NO failure report — the work returns through redelivery with no attempt burn", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client);
	if (!t1) throw new Error("expected a task");
	const t2 = await claim(client, []); // redelivery: generation 2
	if (!t2) throw new Error("expected a redelivery");
	expect(t2.task.claimGen).toBe(2);

	// The node is still driving the STALE generation-1 descriptor; the plane
	// refuses its start at the fence.
	const seam = new SeamPlane(p.url, token, () => "forward");
	await expect(
		executeClaimed(seam, await nodeConfig(p.url), t1.task),
	).rejects.toBeInstanceOf(StartAborted);

	// A refusal is not a run failure: no finish was even attempted, and the
	// row is untouched — claimed, generation 2, no failure code.
	expect(seam.finishCalls).toEqual([]);
	const row = await taskRow(p, id);
	expect(row.status).toBe("claimed");
	expect(row.attempt).toBe(1);
	expect(row.claim_gen).toBe(2);
	expect(row.failure_code).toBeNull();

	// The current generation completes the work as attempt 1 — the refused
	// start burned nothing.
	await executeClaimed(client, await nodeConfig(p.url), t2.task);
	const done = await taskRow(p, id);
	expect(done.status).toBe("completed");
	expect(done.attempt).toBe(1);
	expect(done.claim_gen).toBe(2);
}, 120_000);

// ── S4: a deadline releases the lane, never the claim ───────────────────────

test("S4 a start that never settles releases the lane, never the claim: no report, no requeue, redelivery re-hands the attempt", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client);
	if (!t1) throw new Error("expected a task");

	// The network to the plane is dead for start: every request dies in
	// transit, so the original start never settles within the deadline.
	const seam = new SeamPlane(p.url, token, () => "blackhole");
	await expect(
		executeClaimed(seam, await nodeConfig(p.url, 300), t1.task),
	).rejects.toBeInstanceOf(StartAborted);

	// The deadline released the lane — not the admission: no report, no
	// requeue, no failure code; the task is still claimed, attempt 1.
	expect(seam.finishCalls).toEqual([]);
	const row = await taskRow(p, id);
	expect(row.status).toBe("claimed");
	expect(row.attempt).toBe(1);
	expect(row.claim_gen).toBe(1);
	expect(row.failure_code).toBeNull();
	const evs = await events(p);
	expect(evs.filter((e) => e.type === "agents:task-finished")).toEqual([]);
	expect(evs.filter((e) => e.type === "agents:task-requeued")).toEqual([]);

	// The node's next claim reports the task unheld: the redelivery lane
	// re-hands the SAME attempt — no burn.
	const t2 = await claim(client, []);
	expect(t2?.task.attempt).toBe(1);
	expect(t2?.task.claimGen).toBe(2);
}, 120_000);

// ── S5: a retried start from the current generation settles idempotently ────

test("S5 a retried start from the current generation settles idempotently: 200, one task-started, no rewrite", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const id = await createTask(p, agentId, "echo done");

	const t1 = await claim(client);
	if (!t1) throw new Error("expected a task");
	expect(t1.task.claimGen).toBe(1);
	await client.call(`tasks/${id}/start`, {
		attempt: 1,
		claimGen: 1,
		nativeSessionId: "s1",
	});

	// The retry (a lost response, the plane had processed it): same
	// generation — settles idempotently, never a 409 for a start that
	// succeeded.
	await client.call(`tasks/${id}/start`, {
		attempt: 1,
		claimGen: 1,
		nativeSessionId: "s1",
	});

	const row = await taskRow(p, id);
	expect(row.status).toBe("running");
	expect(row.native_session_id).toBe("s1"); // no rewrite
	const evs = await events(p);
	expect(evs.filter((e) => e.type === "agents:task-started")).toHaveLength(1);
}, 120_000);
