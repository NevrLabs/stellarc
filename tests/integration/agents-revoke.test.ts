import { Effect } from "effect";
import type { TransactionSql } from "postgres";
import { afterEach, expect, test } from "vitest";
import {
	agentsHttp,
	staticOperatorAuth,
} from "../../packages/agents/src/index";
import type { TaskDescriptor } from "../../packages/agents/src/protocol";
import { migrate } from "../../packages/db/src/migrate";
import { disposablePostgres } from "../helpers/postgres";

/** Stopping a machine for good: once the revoke has answered, nothing its
 * token sends changes anything, and its work can go to another machine. */

const OPERATOR = "test-operator-token";
const resources: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (resources.length > 0) await resources.pop()?.();
});

interface Answer {
	status: number;
	// biome-ignore lint/suspicious/noExplicitAny: test JSON
	body: any;
}

async function plane(leaseMs?: number) {
	const db = await disposablePostgres();
	resources.push(db.close);
	await migrate(db.sql);
	const agents = agentsHttp(db.sql, {
		operatorAuth: staticOperatorAuth(OPERATOR),
		leaseMs,
	});
	resources.push(agents.dispose);
	const call = async (
		method: string,
		path: string,
		token: string,
		body?: unknown,
	): Promise<Answer> => {
		const res = await agents.handler(
			new Request(`http://plane${path}`, {
				method,
				headers: { authorization: `Bearer ${token}` },
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
		return { status: res.status, body: await res.json().catch(() => null) };
	};
	const op = (method: string, path: string, body?: unknown, org = "acme") =>
		call(method, `/orgs/${org}/v1/${path}`, OPERATOR, body);
	/** A registered machine that offers one harness. */
	const machine = async (name: string, harness = "fake") => {
		const { status, body } = await op("POST", "nodes", { name });
		expect(status).toBe(201);
		const send = (path: string, b: unknown) =>
			call("POST", `/v1/node/${path}`, body.token, b);
		const hello = await send("hello", { version: "t", harnesses: [harness] });
		expect(hello.status).toBe(200);
		return {
			id: body.node.id as string,
			token: body.token as string,
			send,
			claim: (waitMs = 0) => send("claim", { waitMs }),
			revoke: () => op("POST", `nodes/${body.node.id}/revoke`),
		};
	};
	const agentOn = async (nodeId: string) => {
		const a = await op("POST", "agents", {
			name: "builder",
			nodeId,
			harness: "fake",
		});
		expect(a.status).toBe(201);
		return a.body.id as string;
	};
	const newTask = async (agentId: string, maxAttempts?: number) => {
		const t = await op("POST", "tasks", { agentId, prompt: "go", maxAttempts });
		expect(t.status).toBe(201);
		return t.body.id as string;
	};
	const task = async (id: string) => (await op("GET", `tasks/${id}`)).body;
	/** Everything a machine could change. */
	const state = () =>
		db.sql`SELECT
			(SELECT jsonb_agg(to_jsonb(n) ORDER BY id) FROM agent_node n) AS nodes,
			(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM agent_task t) AS tasks,
			(SELECT jsonb_agg(to_jsonb(i) ORDER BY task_id, attempt, seq) FROM agent_task_item i) AS items,
			(SELECT jsonb_agg(to_jsonb(u)) FROM agent_task_usage u) AS usage,
			(SELECT jsonb_agg(to_jsonb(p)) FROM agent_task_push p) AS pushes,
			(SELECT jsonb_agg(to_jsonb(r)) FROM agent_task_context_receipt r) AS receipts,
			(SELECT jsonb_agg(to_jsonb(e) ORDER BY org, seq) FROM event e) AS events`.then(
			([row]) => JSON.parse(JSON.stringify(row)),
		);
	/** The calls in this order, all past their token check before the first goes
	 * on: PostgreSQL lets those that wait for one row through in the order they
	 * came. Held is the machine's row, or the event counter: then the first call
	 * has done all but its last write. The idea of `overlap` in the Auth checks. */
	const inOrder = async (
		hold: { node: string } | "counter",
		calls: Array<() => Promise<Answer>>,
	) => {
		const running: Promise<Answer>[] = [];
		let early: Answer | undefined;
		try {
			await db.sql.begin(async (tx: TransactionSql) => {
				if (hold === "counter")
					await tx`SELECT 1 FROM org_event_counter WHERE org='acme' FOR UPDATE`;
				else
					await tx`SELECT 1 FROM agent_node WHERE id=${hold.node} FOR UPDATE`;
				for (const start of calls) {
					const answer = start();
					running.push(answer);
					answer.then((a) => {
						early ??= a;
					});
					for (let i = 0; ; i++) {
						const [{ n }] = await db.sql`
							SELECT count(*)::int AS n FROM pg_stat_activity
							WHERE wait_event_type='Lock' AND datname=current_database()`;
						if (early)
							throw new Error(`answered without waiting: ${early.status}`);
						if (n === running.length) break;
						if (i === 100)
							throw new Error(`${n} of ${running.length} calls wait`);
						await new Promise((r) => setTimeout(r, 20));
					}
				}
			});
		} finally {
			await Promise.allSettled(running);
		}
		return Promise.all(running);
	};
	/** Another task's use has reached the budget, so this one is parked. */
	const parked = async (occurredAt: string) => {
		const m = await machine("box");
		const agentId = await agentOn(m.id);
		const budget = await op("POST", "budgets", {
			scope: "org",
			window: "daily",
			ceilingTokens: 1000,
		});
		expect(budget.status).toBe(201);
		const spent = await newTask(agentId);
		await m.claim();
		const usage = { ...item(0, "usage", { tokensTotal: 5000 }), occurredAt };
		const sent = { attempt: 1, items: [usage] };
		expect((await m.send(`tasks/${spent}/items`, sent)).status).toBe(200);
		await m.send(`tasks/${spent}/finish`, { attempt: 1, outcome: "completed" });
		const id = await newTask(agentId);
		expect((await m.claim()).status).toBe(204);
		expect((await task(id)).task.status).toBe("budget_exhausted");
		return { m, id, budgetId: budget.body.id as string };
	};
	return {
		db,
		call,
		parked,
		store: agents.store,
		op,
		machine,
		agentOn,
		newTask,
		task,
		state,
		inOrder,
	};
}

const PUSH = {
	commitSha: "a".repeat(40),
	ref: "refs/heads/main",
	remote: "https://git.example/x.git",
	pushedAt: "2026-01-01T00:00:00.000Z",
};
const item = (seq: number, kind: string, body: unknown) => ({
	seq,
	kind,
	body,
	occurredAt: "2026-01-01T00:00:00.000Z",
});
/** Every route a machine has, with a report that is valid for attempt 1. */
const reports = (id: string): Array<[string, unknown]> => [
	["hello", { version: "2", harnesses: ["other"] }],
	["claim", { waitMs: 0 }],
	[
		`tasks/${id}/start`,
		{
			attempt: 1,
			contextReceipt: [
				{
					kind: "prompt",
					name: "prompt",
					bytes: 2,
					sha256: "0".repeat(12),
					delivery: "inline",
					confidence: "seeded",
				},
			],
		},
	],
	[`tasks/${id}/heartbeat`, { attempt: 1 }],
	[
		`tasks/${id}/items`,
		{ attempt: 1, items: [item(7, "usage", { tokensTotal: 5 })] },
	],
	[
		`tasks/${id}/permission`,
		{
			attempt: 1,
			request: {
				sessionId: "s",
				toolCallId: "c",
				toolName: null,
				title: null,
				options: [],
			},
		},
	],
	[`tasks/${id}/finish`, { attempt: 1, outcome: "completed", pushes: [PUSH] }],
];

test("V1 a revoked machine is cut off, its task finishes on another, and the log says who did it", async () => {
	const p = await plane();
	const old = await p.machine("old");
	const agentId = await p.agentOn(old.id);
	const id = await p.newTask(agentId);
	expect((await old.claim()).body.task.id).toBe(id);
	await old.send(`tasks/${id}/start`, { attempt: 1 });

	expect(await old.revoke()).toEqual({
		status: 200,
		body: { id: old.id, revoked: true },
	});
	const { task } = await p.task(id);
	expect(task).toMatchObject({
		status: "queued",
		attempt: 1,
		leaseUntil: null,
		failureCode: "platform.node_revoked",
	});
	const events = await p.db.sql`
		SELECT plugin_type, actor, payload FROM event WHERE org='acme' ORDER BY seq DESC LIMIT 2`;
	expect([...events]).toEqual([
		{
			plugin_type: "agents:task-requeued",
			actor: "operator",
			payload: { id, attempt: 1, failureCode: "platform.node_revoked" },
		},
		{
			plugin_type: "agents:node-revoked",
			actor: "operator",
			payload: { id: old.id, name: "old" },
		},
	]);

	const before = await p.state();
	for (const [path, body] of reports(id))
		expect([path, (await old.send(path, body)).status]).toEqual([path, 401]);
	expect(await p.state()).toEqual(before);

	const fresh = await p.machine("fresh");
	expect((await fresh.claim()).status).toBe(204);
	const moved = await p.op("POST", `agents/${agentId}/move`, {
		nodeId: fresh.id,
	});
	expect(moved).toMatchObject({ status: 200, body: { nodeId: fresh.id } });
	const again = (await fresh.claim()).body.task as TaskDescriptor;
	expect(again).toMatchObject({ id, attempt: 2 });
	const done = await fresh.send(`tasks/${id}/finish`, {
		attempt: 2,
		outcome: "completed",
	});
	expect(done).toMatchObject({ status: 200, body: { status: "completed" } });
	const [last] = await p.db.sql`
		SELECT actor, payload FROM event WHERE plugin_type='agents:agent-moved'`;
	expect(last).toEqual({
		actor: "operator",
		payload: { id: agentId, from: old.id, to: fresh.id },
	});
});

test("V2 the revoke refuses another organization's machine, an unknown one, a second time and a machine's own token", async () => {
	const p = await plane();
	const m = await p.machine("box");
	const path = `nodes/${m.id}/revoke`;
	const before = await p.state();
	expect((await p.op("POST", path, undefined, "other")).status).toBe(404);
	expect((await p.op("POST", "nodes/node_none/revoke")).status).toBe(404);
	const own = await p.call("POST", `/orgs/acme/v1/${path}`, m.token);
	const move = "/orgs/acme/v1/agents/agt_none/move";
	const moved = await p.call("POST", move, m.token, { nodeId: m.id });
	expect([own.status, moved.status]).toEqual([403, 403]);
	expect(await p.state()).toEqual(before);
	expect((await m.claim()).status).toBe(204);

	// Two at once: one of them did it.
	const both = await p.inOrder({ node: m.id }, [m.revoke, m.revoke]);
	expect(both.map((r) => r.status)).toEqual([200, 409]);
	const after = await p.state();
	expect((await m.revoke()).status).toBe(409);
	expect(await p.state()).toEqual(after);
	expect((await p.op("GET", "nodes")).body.nodes).toEqual([]);
	// The name stays taken: one name in the log is one machine.
	expect((await p.op("POST", "nodes", { name: "box" })).status).toBe(409);
	const agent = { name: "late", nodeId: m.id, harness: "fake" };
	expect((await p.op("POST", "agents", agent)).status).toBe(404);
});

test("V3 revoke first: every request already past its token check is refused and changes nothing", async () => {
	const p = await plane();
	const calls = reports("x").length;
	for (let i = 0; i < calls; i++) {
		const m = await p.machine(`box-${i}`);
		const a = await p.op("POST", "agents", {
			name: `agent-${i}`,
			nodeId: m.id,
			harness: "fake",
		});
		const id = await p.newTask(a.body.id);
		await m.claim();
		// A second task waits, so that the claim has something to take.
		const waiting = await p.newTask(a.body.id);
		const [path, body] = reports(id)[i];
		const [revoked, late] = await p.inOrder({ node: m.id }, [
			m.revoke,
			() => m.send(path, body),
		]);
		expect([path, revoked.status, late.status]).toEqual([path, 200, 401]);
		const [after] = await p.db.sql`
			SELECT n.version, n.last_seen_at > n.revoked_at AS seen,
				(SELECT count(*)::int FROM event e WHERE e.actor=${`node:${m.id}`} AND e.seq >
					(SELECT seq FROM event WHERE plugin_type='agents:node-revoked' AND payload->>'id'=n.id)) AS events
			FROM agent_node n WHERE n.id=${m.id}`;
		expect(after).toEqual({ version: "t", seen: false, events: 0 });
		expect((await p.task(id)).task.status).toBe("queued");
		expect((await p.task(waiting)).task).toMatchObject({
			status: "queued",
			attempt: 0,
			nodeId: null,
		});
	}
});

test("V4 the machine first: a claim is taken back, a result stays", async () => {
	const p = await plane();
	const m = await p.machine("box");
	const id = await p.newTask(await p.agentOn(m.id));
	const [claim, revoked] = await p.inOrder("counter", [
		() => m.claim(),
		m.revoke,
	]);
	expect([claim.status, revoked.status]).toEqual([200, 200]);
	expect(claim.body.task).toMatchObject({ id, attempt: 1 });
	expect((await p.task(id)).task).toMatchObject({
		status: "queued",
		attempt: 1,
		leaseUntil: null,
		failureCode: "platform.node_revoked",
	});

	const n = await p.machine("next");
	const agentId = (await p.op("GET", "agents")).body.agents[0].id;
	await p.op("POST", `agents/${agentId}/move`, { nodeId: n.id });
	await n.claim();
	const [result, stopped] = await p.inOrder("counter", [
		() => n.send(`tasks/${id}/finish`, { attempt: 2, outcome: "completed" }),
		n.revoke,
	]);
	expect([result.status, stopped.status]).toEqual([200, 200]);
	expect((await p.task(id)).task).toMatchObject({
		status: "completed",
		attempt: 2,
		failureCode: null,
	});
});

test("V5 a claim that is already waiting ends soon after the revoke, and gets no later task", async () => {
	const p = await plane();
	const m = await p.machine("box");
	const agentId = await p.agentOn(m.id);
	const waiting = m.claim(20_000);
	await new Promise((r) => setTimeout(r, 400));
	expect((await m.revoke()).status).toBe(200);
	const at = Date.now();
	const id = await p.newTask(agentId);
	expect((await waiting).status).toBe(401);
	expect(Date.now() - at).toBeLessThan(5_000);
	expect((await p.task(id)).task).toMatchObject({
		status: "queued",
		attempt: 0,
	});
});

test("V5b revoke first: a claim that is past everything but taking the task gets none", async () => {
	const p = await plane();
	const m = await p.machine("box");
	const id = await p.newTask(await p.agentOn(m.id));
	const row = await Effect.runPromise(p.store.authenticateNode(m.token));
	// Each poll of a waiting claim is this step alone.
	const poll = () =>
		Effect.runPromise(
			p.store.claimOnce(row).pipe(
				Effect.map((body) => ({ status: 200, body })),
				Effect.catch((body) => Effect.succeed({ status: 401, body })),
			),
		);
	const [revoked, claim] = await p.inOrder({ node: m.id }, [m.revoke, poll]);
	expect([revoked.status, claim.status]).toEqual([200, 401]);
	expect(claim.body).toMatchObject({ _tag: "Unauthenticated" });
	expect((await p.task(id)).task).toMatchObject({
		status: "queued",
		attempt: 0,
	});
});

test("V6 a claim that waits behind the revoke does not even clear another machine's ended lease", async () => {
	const p = await plane(200);
	const other = await p.machine("other");
	const id = await p.newTask(await p.agentOn(other.id));
	await other.claim();
	// The plane, just started, ends none before two leases.
	await new Promise((r) => setTimeout(r, 500));
	const m = await p.machine("box");
	const [revoked, claim] = await p.inOrder({ node: m.id }, [
		m.revoke,
		() => m.claim(),
	]);
	expect([revoked.status, claim.status]).toEqual([200, 401]);
	expect((await p.task(id)).task.status).toBe("claimed");
});

test("V7 a last attempt fails, a parked one is settled, and finished work stays as it was", async () => {
	const p = await plane();
	const m = await p.machine("box");
	const agentId = await p.agentOn(m.id);
	const done = await p.newTask(agentId);
	await m.claim();
	await m.send(`tasks/${done}/finish`, { attempt: 1, outcome: "completed" });
	const last = await p.newTask(agentId, 1);
	await m.claim();
	const parked = await p.newTask(agentId);
	await m.claim();
	await m.send(`tasks/${parked}/items`, {
		attempt: 1,
		items: [item(0, "approval", { status: "pending" })],
	});
	const [, ask] = reports(parked)[5];
	expect((await m.send(`tasks/${parked}/permission`, ask)).status).toBe(200);
	// Revoked after the request was written down, before the task was parked.
	const asking = await p.newTask(agentId);
	await m.claim();
	await m.send(`tasks/${asking}/items`, {
		attempt: 1,
		items: [item(0, "approval", { status: "pending" })],
	});

	const before = await p.task(done);
	expect((await m.revoke()).status).toBe(200);
	expect(await p.task(done)).toEqual(before);
	expect((await p.task(last)).task).toMatchObject({
		status: "failed",
		failureCode: "platform.node_revoked",
	});
	for (const id of [parked, asking]) {
		const { task, items } = await p.task(id);
		expect(task.status).toBe("queued");
		expect(items[0].body).toMatchObject({
			status: "cancelled",
			decidedBy: "operator",
		});
	}
	// Too late to decide: the machine that asked is gone.
	const grant = await p.op("POST", `tasks/${parked}/permission`, {
		requestId: (await p.task(parked)).task.permissionRequestId,
		decision: "grant",
	});
	expect(grant.status).toBe(409);
});

test("V8 the next machine starts afresh: nothing a revoked machine wrote is put into its prompt", async () => {
	const p = await plane();
	const old = await p.machine("old");
	const agentId = await p.agentOn(old.id);
	const id = await p.newTask(agentId, 3);
	await old.claim();
	await old.send(`tasks/${id}/items`, {
		attempt: 1,
		items: [item(0, "message", { role: "assistant", content: "planted" })],
	});
	// The machine gives the task back itself, with a code that is resumed.
	await old.send(`tasks/${id}/finish`, {
		attempt: 1,
		outcome: "failed",
		failureCode: "platform.node_error",
	});
	await old.revoke();
	const fresh = await p.machine("fresh");
	await p.op("POST", `agents/${agentId}/move`, { nodeId: fresh.id });
	const { task } = (await fresh.claim()).body;
	expect(task).toMatchObject({ id, attempt: 2 });
	expect(task.resume).toBeUndefined();
	expect(JSON.stringify(task)).not.toContain("planted");

	// Its own next attempt resumes what it wrote itself, and only that.
	await fresh.send(`tasks/${id}/items`, {
		attempt: 2,
		items: [item(0, "message", { role: "assistant", content: "my own" })],
	});
	await fresh.send(`tasks/${id}/finish`, {
		attempt: 2,
		outcome: "failed",
		failureCode: "platform.node_error",
	});
	const third = (await fresh.claim()).body.task;
	expect(third).toMatchObject({ id, attempt: 3 });
	expect(JSON.stringify(third.resume)).toContain("my own");
	expect(JSON.stringify(third)).not.toContain("planted");
});

test("V9 an agent moves only off a revoked machine, and only to one that can run it", async () => {
	const p = await plane();
	const old = await p.machine("old");
	const fresh = await p.machine("fresh");
	const wrong = await p.machine("wrong", "another-harness");
	const gone = await p.machine("gone");
	await gone.revoke();
	const foreign = await p.op("POST", "nodes", { name: "f" }, "other");
	const agentId = await p.agentOn(old.id);
	const move = async (nodeId: string, agent = agentId, org = "acme") =>
		(await p.op("POST", `agents/${agent}/move`, { nodeId }, org)).status;

	expect(await move(fresh.id)).toBe(409);
	await old.revoke();
	const before = await p.state();
	expect(await move(old.id)).toBe(404);
	expect(await move(gone.id)).toBe(404);
	expect(await move(foreign.body.node.id)).toBe(404);
	expect(await move(foreign.body.node.id, agentId, "other")).toBe(404);
	expect(await move(fresh.id, "agt_none")).toBe(404);
	expect(await move(wrong.id)).toBe(400);
	expect(await p.state()).toEqual(before);

	// A move and an agent behind the revoke of their new machine see it.
	const [revoked, moved, created] = await p.inOrder({ node: fresh.id }, [
		fresh.revoke,
		() => p.op("POST", `agents/${agentId}/move`, { nodeId: fresh.id }),
		() =>
			p.op("POST", "agents", {
				name: "late",
				nodeId: fresh.id,
				harness: "fake",
			}),
	]);
	expect([revoked.status, moved.status, created.status]).toEqual([
		200, 404, 404,
	]);
});

test("V10 use that a machine dates in the future counts today, not in every window to come", async () => {
	const p = await plane();
	const { m, id } = await p.parked("9999-12-31T00:00:00.000Z");
	// The next day.
	await p.db
		.sql`UPDATE agent_task_usage SET occurred_at = occurred_at - interval '1 day'`;
	expect((await m.claim()).body?.task).toMatchObject({ id, attempt: 1 });
});

test("V10b use dated in the future that is already stored doesn't count until then", async () => {
	const p = await plane();
	const { m, id } = await p.parked(new Date().toISOString());
	await p.db
		.sql`UPDATE agent_task_usage SET occurred_at = now() + interval '400 days'`;
	expect((await m.claim()).body?.task).toMatchObject({ id, attempt: 1 });
});

test("V11 a parked task that is cancelled while its budget is removed stays cancelled", async () => {
	const p = await plane();
	const { id, budgetId } = await p.parked(new Date().toISOString());
	const [cancelled, removed] = await p.inOrder("counter", [
		() => p.op("POST", `tasks/${id}/cancel`),
		() => p.op("POST", `budgets/${budgetId}/delete`),
	]);
	expect(cancelled.status).toBe(200);
	expect(removed).toMatchObject({ status: 200, body: { requeued: 0 } });
	expect((await p.task(id)).task.status).toBe("cancelled");
});
