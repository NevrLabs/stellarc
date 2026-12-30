import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { Sql, TransactionSql } from "postgres";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	executeClaimed,
	PlaneClient,
	runNode,
} from "../../apps/stellarc-node/src/main";
import {
	renderResumeDigest,
	runTask,
} from "../../apps/stellarc-node/src/runner";
import {
	AgentStore,
	agentsHttp,
	staticOperatorAuth,
} from "../../packages/agents/src/index";
import type { Item, TaskDescriptor } from "../../packages/agents/src/protocol";
import { migrate } from "../../packages/db/src/migrate";
import { disposablePostgres } from "../helpers/postgres";

const OPERATOR = "test-operator-token";
const FAKE = {
	command: process.execPath,
	args: [join(process.cwd(), "tests/fixtures/fake-acp-agent.ts")],
};
const resources: Array<() => Promise<void>> = [];
beforeEach(() => expect(resources).toHaveLength(0));
afterEach(async () => {
	while (resources.length > 0) await resources.pop()?.();
});

async function plane(leaseMs = 60_000) {
	const db = await disposablePostgres();
	resources.push(db.close);
	await migrate(db.sql);
	const agents = agentsHttp(db.sql, {
		operatorAuth: staticOperatorAuth(OPERATOR),
		leaseMs,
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
	const url = server.url.origin;
	const op = async (
		method: string,
		path: string,
		body?: unknown,
		token = OPERATOR,
	) => {
		const res = await fetch(`${url}/orgs/acme/v1/${path}`, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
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
	return { db, url, op, store: agents.store };
}

async function workRoot() {
	const dir = await mkdtemp(join(tmpdir(), "stellarc-node-"));
	resources.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function registerNodeAndAgent(
	p: Awaited<ReturnType<typeof plane>>,
	harness = "fake",
) {
	const n = await p.op("POST", "nodes", { name: "laptop" });
	expect(n.status).toBe(201);
	const client = new PlaneClient(p.url, n.body.token);
	await client.call("hello", { version: "test", harnesses: [harness] });
	const a = await p.op("POST", "agents", {
		name: "builder",
		nodeId: n.body.node.id,
		harness,
		model: "fake-large",
		instructions: "You are terse.",
		mcpServers: [{ name: "kaneo", command: "kaneo-mcp" }],
	});
	expect(a.status).toBe(201);
	return {
		token: n.body.token as string,
		nodeId: n.body.node.id as string,
		agentId: a.body.id as string,
		client,
	};
}

const claim = async (client: PlaneClient) => {
	const c = await client.call<{ task: TaskDescriptor }>("claim", { waitMs: 0 });
	if (!c) throw new Error("expected a claimable task");
	return c;
};

/** Bare git repo the fake agent clones and pushes to (NEVR-199). */
async function bareRepo() {
	const dir = await mkdtemp(join(tmpdir(), "stellarc-remote-"));
	resources.push(() => rm(dir, { recursive: true, force: true }));
	const bare = join(dir, "origin.git");
	await mkdir(bare, { recursive: true });
	execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
	return { dir, bare };
}

/** Run the next claimed task end-to-end through the node seam. */
async function runOne(p: Awaited<ReturnType<typeof plane>>, token: string) {
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	return executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
}

const waitFor = async <T>(f: () => Promise<T | undefined>, ms = 15000) => {
	const end = Date.now() + ms;
	for (;;) {
		const v = await f();
		if (v !== undefined) return v;
		if (Date.now() > end) throw new Error("timeout");
		await new Promise((r) => setTimeout(r, 100));
	}
};

test("A1 operator auth: no token 401, wrong token 403, node token cannot act as operator", async () => {
	const p = await plane();
	expect((await p.op("GET", "agents", undefined, "")).status).toBe(401);
	expect((await p.op("GET", "agents", undefined, "wrong")).status).toBe(403);
	const n = await p.op("POST", "nodes", { name: "box" });
	expect((await p.op("GET", "agents", undefined, n.body.token)).status).toBe(
		403,
	);
	const res = await fetch(`${p.url}/v1/node/claim`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${OPERATOR}`,
			"content-type": "application/json",
		},
		body: "{}",
	});
	expect(res.status).toBe(401);
});

test("A2 agent creation requires the node to offer the harness", async () => {
	const p = await plane();
	const n = await p.op("POST", "nodes", { name: "box" });
	const bad = await p.op("POST", "agents", {
		name: "x",
		nodeId: n.body.node.id,
		harness: "fake",
	});
	expect(bad.status).toBe(400);
	expect(bad.body.message).toContain("has not connected");
	await new PlaneClient(p.url, n.body.token).call("hello", {
		version: "t",
		harnesses: ["fake"],
	});
	expect(
		(
			await p.op("POST", "agents", {
				name: "x",
				nodeId: n.body.node.id,
				harness: "fake",
			})
		).status,
	).toBe(201);
	expect(
		(
			await p.op("POST", "agents", {
				name: "x",
				nodeId: n.body.node.id,
				harness: "fake",
			})
		).status,
	).toBe(409);
});

test("A3 end to end: task → node daemon → ACP agent → transcript + completion + event log", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "tool world",
		subjectRef: "kaneo:KFL-1",
	});
	expect(t.status).toBe(201);
	expect(t.body.status).toBe("queued");
	const controller = new AbortController();
	const node = runNode(
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		{ signal: controller.signal },
	);
	resources.push(async () => {
		controller.abort();
		await node;
	});
	const done = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${t.body.id}`);
		return ["completed", "failed"].includes(r.body.task.status)
			? r.body
			: undefined;
	});
	expect(done.task.status).toBe("completed");
	expect(done.task.stopReason).toBe("end_turn");
	expect(done.task.nativeSessionId).toMatch(/^fake-/);
	const kinds = done.items.map((i: { kind: string }) => i.kind);
	// NEVR-701: the null-policy auto-allow now leaves its audit item between
	// the tool_call and its result — an auto-answer is distinguishable from
	// a park in the trail.
	expect(kinds).toEqual([
		"config",
		"message",
		"thinking",
		"tool_call",
		"approval",
		"tool_result",
		"message",
	]);
	const config = done.items[0].body;
	expect(config).toEqual({ model: "fake-large", applied: true });
	const user = done.items[1].body;
	expect(user.role).toBe("user");
	expect(user.content[0].text).toContain("You are terse.");
	expect(done.items[4].body).toMatchObject({
		status: "auto_allowed",
		decidedBy: "policy",
	});
	expect(done.items[5].body.output).toEqual({ permission: "yes" });
	// Chunks coalesce: one assistant item, not one per chunk.
	expect(done.items[6].body.content[0].text).toBe("Hello, world");
	const events = await p.db.sql<{ plugin_type: string; actor: string }[]>`
    SELECT plugin_type, actor FROM event WHERE org='acme' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toEqual([
		"agents:node-registered",
		"agents:node-hello",
		"agents:agent-created",
		"agents:task-created",
		"agents:node-hello", // the daemon's own hello on connect
		"agents:task-claimed",
		"agents:task-started",
		// Context receipt (NEVR-624): instructions + prompt + the kaneo MCP
		// server, one event per source, same transaction as task-started.
		"agents:context-receipt",
		"agents:context-receipt",
		"agents:context-receipt",
		"agents:task-finished",
	]);
	expect(events[5].actor).toMatch(/^node:node_/);
});

test("A4 agent refusal is agent_error and is NOT retried", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const t = await p.op("POST", "tasks", { agentId, prompt: "refuse" });
	const client = new PlaneClient(p.url, token);
	const claimed = await claim(client);
	const finish = await executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		claimed.task,
	);
	expect(finish.failureCode).toBe("agent_error.refusal");
	const r = await p.op("GET", `tasks/${t.body.id}`);
	expect(r.body.task.status).toBe("failed");
	expect(r.body.task.attempt).toBe(1);
});

test("A5 harness crash is a platform fault: requeued, then fails after max attempts", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "crash",
		maxAttempts: 2,
	});
	const client = new PlaneClient(p.url, token);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	for (const expected of ["queued", "failed"]) {
		const c = await claim(client);
		const f = await executeClaimed(client, cfg, c.task);
		expect(f.failureCode).toBe("platform.harness_exited");
		expect((await p.op("GET", `tasks/${t.body.id}`)).body.task.status).toBe(
			expected,
		);
	}
	expect(await client.call("claim", { waitMs: 0 })).toBeNull();
});

test("A6 operator cancel reaches a hanging agent through the heartbeat", async () => {
	const p = await plane(3000);
	const { token, agentId } = await registerNodeAndAgent(p);
	const t = await p.op("POST", "tasks", { agentId, prompt: "hang" });
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const running = executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	await waitFor(async () =>
		(await p.op("GET", `tasks/${t.body.id}`)).body.task.status === "running"
			? true
			: undefined,
	);
	expect((await p.op("POST", `tasks/${t.body.id}/cancel`)).status).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("cancelled");
	expect((await p.op("GET", `tasks/${t.body.id}`)).body.task.status).toBe(
		"cancelled",
	);
});

test("A7 lease expiry requeues a task whose node went dark; stale node cannot report", async () => {
	const p = await plane(300);
	const { token, agentId } = await registerNodeAndAgent(p);
	const t = await p.op("POST", "tasks", { agentId, prompt: "echo hi" });
	const client = new PlaneClient(p.url, token);
	const first = await claim(client);
	expect(first.task.attempt).toBe(1);
	await new Promise((r) => setTimeout(r, 450));
	const second = await claim(client);
	expect(second.task.id).toBe(t.body.id);
	expect(second.task.attempt).toBe(2);
	await expect(
		client.call(`tasks/${t.body.id}/finish`, {
			attempt: 1,
			outcome: "completed",
		}),
	).rejects.toThrow(/409/);
});

test("A8 tasks only route to the node their agent is bound to", async () => {
	const p = await plane();
	const { agentId } = await registerNodeAndAgent(p);
	const other = await p.op("POST", "nodes", { name: "other" });
	await p.op("POST", "tasks", { agentId, prompt: "echo x" });
	const stranger = new PlaneClient(p.url, other.body.token);
	expect(await stranger.call("claim", { waitMs: 0 })).toBeNull();
	// and the store refuses cross-node reports outright
	const rows = await Effect.runPromise(p.store.listTasks("acme"));
	await expect(
		stranger.call(`tasks/${rows[0].id}/start`, { attempt: 1 }),
	).rejects.toThrow(/409/);
});

// ── run budgets (NEVR-178) ──────────────────────────────────────────────────

test("B1 budget exhaustion parks the task (no attempt burn) and the window reset resumes it", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	// The fake "spend" run reports exactly 1500 total tokens at finish.
	const b = await p.op("POST", "budgets", {
		scope: "agent",
		agentId,
		window: "daily",
		ceilingTokens: 1500,
	});
	expect(b.status).toBe(201);
	expect(b.body.ceilingTokens).toBe(1500);

	// First run fits inside the ceiling and completes normally.
	const first = await p.op("POST", "tasks", { agentId, prompt: "spend" });
	const client = new PlaneClient(p.url, token);
	const c1 = await claim(client);
	expect(c1.task.id).toBe(first.body.id);
	const done1 = await executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c1.task,
	);
	expect(done1.outcome).toBe("completed");
	expect((await p.op("GET", `tasks/${first.body.id}`)).body.task.status).toBe(
		"completed",
	);

	// The next task parks: 1500 consumed >= 1500 ceiling, daily window.
	const second = await p.op("POST", "tasks", { agentId, prompt: "echo hi" });
	expect(await client.call("claim", { waitMs: 0 })).toBeNull();
	const parked = (await p.op("GET", `tasks/${second.body.id}`)).body;
	expect(parked.task.status).toBe("budget_exhausted");
	expect(parked.task.attempt).toBe(0); // no attempt burn
	expect(parked.task.failureCode).toBeNull(); // parked, not failed
	expect(parked.task.parked).toMatchObject({
		budgetId: b.body.id,
		window: "daily",
		consumedTokens: 1500,
		ceilingTokens: 1500,
	});
	expect(typeof parked.task.parked.resetAt).toBe("string");
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toContain("agents:task_parked");

	// Window reset: backdate the usage out of the current window (same state a
	// rolled-over daily window produces), then the claim loop resumes the task.
	await p.db
		.sql`UPDATE agent_task_usage SET occurred_at = now() - interval '2 days'`;
	const c2 = await claim(client);
	expect(c2.task.id).toBe(second.body.id); // same task, not a new one
	expect(c2.task.attempt).toBe(1); // first attempt ever → nothing was burned
	const done2 = await executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c2.task,
	);
	expect(done2.outcome).toBe("completed");
	expect((await p.op("GET", `tasks/${second.body.id}`)).body.task.status).toBe(
		"completed",
	);
});

test("B2 usage lands as a typed record + agents:usage_recorded event with txid; a raise resumes the parked task", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const b = await p.op("POST", "budgets", {
		scope: "agent",
		agentId,
		window: "daily",
		ceilingTokens: 1000, // below one "spend" run (1500)
	});
	expect(b.status).toBe(201);
	const client = new PlaneClient(p.url, token);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const t = await p.op("POST", "tasks", { agentId, prompt: "spend" });
	const c = await claim(client);
	await executeClaimed(client, cfg, c.task);

	// Typed usage row: token totals from PromptResponse.usage, cost/context from
	// the mid-run usage_update, merged into one record.
	const [usage] = (await p.db.sql`
    SELECT tokens_total::text AS tokens_total, tokens_in::text AS tokens_in, tokens_out::text AS tokens_out,
      thought_tokens::text AS thought_tokens, cached_read_tokens::text AS cached_read_tokens,
      context_tokens::text AS context_tokens, cost_amount::text AS cost_amount, cost_currency
    FROM agent_task_usage WHERE task_id=${t.body.id} AND attempt=1`) as {
		tokens_total: string;
		tokens_in: string;
		tokens_out: string;
		thought_tokens: string;
		cached_read_tokens: string;
		context_tokens: string;
		cost_amount: string;
		cost_currency: string;
	}[];
	expect(Number(usage.tokens_total)).toBe(1500);
	expect(Number(usage.tokens_in)).toBe(1000);
	expect(Number(usage.tokens_out)).toBe(500);
	expect(Number(usage.thought_tokens)).toBe(50);
	expect(Number(usage.cached_read_tokens)).toBe(200);
	expect(Number(usage.context_tokens)).toBe(1200);
	expect(Number(usage.cost_amount)).toBe(0.42);
	expect(usage.cost_currency).toBe("USD");

	// Org-log event with a real txid.
	const [ev] = await p.db.sql<{ plugin_type: string; txid: string }[]>`
    SELECT plugin_type, txid FROM event WHERE org='acme' AND plugin_type='agents:usage_recorded'`;
	expect(ev).toBeDefined();
	expect(Number(ev.txid)).toBeGreaterThan(0);

	// Second task parks (1500 >= 1000)…
	const t2 = await p.op("POST", "tasks", { agentId, prompt: "echo x" });
	expect(await client.call("claim", { waitMs: 0 })).toBeNull();
	expect((await p.op("GET", `tasks/${t2.body.id}`)).body.task.status).toBe(
		"budget_exhausted",
	);
	// …and an admin raise resumes it without creating a new task.
	const raise = await p.op("PATCH", `budgets/${b.body.id}`, {
		ceilingTokens: 100000,
	});
	expect(raise.status).toBe(200);
	expect(raise.body.requeued).toBe(1);
	expect((await p.op("GET", `tasks/${t2.body.id}`)).body.task.status).toBe(
		"queued",
	);
	const c2 = await claim(client);
	expect(c2.task.id).toBe(t2.body.id);
	const done = await executeClaimed(client, cfg, c2.task);
	expect(done.outcome).toBe("completed");
	const listed = await p.op("GET", "tasks");
	expect(listed.body.tasks).toHaveLength(2); // no new task was created
	const types = (
		await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' ORDER BY seq`
	).map((e) => e.plugin_type);
	for (const expected of [
		"agents:budget_created",
		"agents:usage_recorded",
		"agents:task_parked",
		"agents:budget_updated",
	])
		expect(types).toContain(expected);
});

test("B3 negative control: no budget configured → claim/finish unchanged, and agent_error never retries", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	// A usage-reporting run completes and records usage, but parks nothing.
	await p.op("POST", "tasks", { agentId, prompt: "spend" });
	const c = await claim(client);
	const done = await executeClaimed(client, cfg, c.task);
	expect(done.outcome).toBe("completed");
	// The very next task claims immediately — no budget gating at all.
	const t2 = await p.op("POST", "tasks", { agentId, prompt: "echo x" });
	const c2 = await claim(client);
	expect(c2.task.id).toBe(t2.body.id);
	await executeClaimed(client, cfg, c2.task);
	expect((await p.op("GET", `tasks/${t2.body.id}`)).body.task.status).toBe(
		"completed",
	);
	const types = (
		await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' ORDER BY seq`
	).map((e) => e.plugin_type);
	expect(types).not.toContain("agents:task_parked");
	expect(types.filter((x) => x.startsWith("agents:budget_"))).toHaveLength(0);
	// agent_error.* still fails out at the first attempt, never retried.
	const t3 = await p.op("POST", "tasks", { agentId, prompt: "refuse" });
	const c3 = await claim(client);
	const failed = await executeClaimed(client, cfg, c3.task);
	expect(failed.failureCode).toBe("agent_error.refusal");
	const after = (await p.op("GET", `tasks/${t3.body.id}`)).body.task;
	expect(after.status).toBe("failed");
	expect(after.attempt).toBe(1);
	expect(await client.call("claim", { waitMs: 0 })).toBeNull();
});

// ── usage read path (NEVR-243) ──────────────────────────────────────────────

test("U1 getTask serves per-attempt usage rows from agent_task_usage: merged finals, absent stays null, tokens-only never invents cost", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const t = await p.op("POST", "tasks", { agentId, prompt: "spend" });
	expect(t.status).toBe(201);
	const c = await claim(client);
	const done = await executeClaimed(client, cfg, c.task);
	expect(done.outcome).toBe("completed");

	// The read path serves what the write path recorded: one row for attempt 1,
	// token totals from the finish report, context + cost from the mid-run
	// usage_update, COALESCE-merged into one record.
	const r = await p.op("GET", `tasks/${t.body.id}`);
	expect(r.status).toBe(200);
	expect(Array.isArray(r.body.usage)).toBe(true);
	expect(r.body.usage).toHaveLength(1);
	const [u1] = r.body.usage;
	expect(u1.attempt).toBe(1);
	// merged finals (write path proven in B2): tokens from PromptResponse.usage
	expect(u1.tokensTotal).toBe(1500);
	expect(u1.tokensIn).toBe(1000);
	expect(u1.tokensOut).toBe(500);
	expect(u1.thoughtTokens).toBe(50);
	expect(u1.cachedReadTokens).toBe(200);
	// context + cost from the usage_update session update
	expect(u1.contextTokens).toBe(1200);
	expect(u1.contextWindowSize).toBe(200000);
	expect(u1.costAmount).toBe(0.42);
	expect(u1.costCurrency).toBe("USD");
	// the plane reports numbers, not strings, across the JSON seam
	for (const field of [
		"tokensTotal",
		"tokensIn",
		"tokensOut",
		"thoughtTokens",
		"cachedReadTokens",
		"cachedWriteTokens",
		"contextTokens",
		"contextWindowSize",
		"costAmount",
	]) {
		expect(typeof u1[field]).toBe("number");
	}
	// cachedWriteTokens: the harness reported 0 — recorded as 0, not null
	expect(u1.cachedWriteTokens).toBe(0);

	// A tokens-only task (plain "echo") reports no cost anywhere: the usage
	// row must stay absent entirely (upsertUsage skips an all-null input), so
	// cost never serializes as 0 anywhere in the response.
	const t2 = await p.op("POST", "tasks", { agentId, prompt: "echo x" });
	const c2 = await claim(client);
	await executeClaimed(client, cfg, c2.task);
	const r2 = await p.op("GET", `tasks/${t2.body.id}`);
	expect(r2.body.usage).toEqual([]);
	const raw = JSON.stringify(r2.body);
	expect(raw).not.toContain('"costAmount":0');
	expect(raw).not.toContain('"costAmount":0.00');

	// A second task with spend proves rows are per task (no cross-task leak):
	const t3 = await p.op("POST", "tasks", { agentId, prompt: "spend" });
	const c3 = await claim(client);
	await executeClaimed(client, cfg, c3.task);
	const r3 = await p.op("GET", `tasks/${t3.body.id}`);
	expect(r3.body.usage).toHaveLength(1);
	expect(r3.body.usage[0].attempt).toBe(1);
	expect(r3.body.usage[0].tokensTotal).toBe(1500);

	// usage_recorded remains the only write path: each spend run emitted two
	// events (the mid-run usage item + the finish report — one upsert each,
	// merged into one row), the echo run none.
	const events = await p.db.sql<{ c: number }[]>`
    SELECT count(*)::int AS c FROM event WHERE org='acme' AND plugin_type='agents:usage_recorded'`;
	expect(Number(events[0].c)).toBe(4);
});

test("U2 getTask returns one usage row per attempt, ordered by attempt (retry path)", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	// crash is a platform.* fault → the task requeues and a second attempt
	// claims the same task; each attempt reports its own usage.
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "spend",
		maxAttempts: 2,
	});
	// Attempt 1: simulate a node that reported usage mid-run, then died with
	// a retryable platform fault before finishing (lease expiry path).
	const c1 = await claim(client);
	await client.call(`tasks/${c1.task.id}/start`, {
		attempt: c1.task.attempt,
		nativeSessionId: "sess-u2",
	});
	await client.call(`tasks/${c1.task.id}/items`, {
		attempt: c1.task.attempt,
		items: [
			{
				seq: 0,
				kind: "usage",
				body: { contextTokens: 800, contextWindowSize: 200000 },
				occurredAt: new Date().toISOString(),
			},
		],
	});
	await client.call(`tasks/${c1.task.id}/finish`, {
		attempt: c1.task.attempt,
		outcome: "failed",
		failureCode: "platform.lease_expired",
		failureMessage: "node went dark",
	});
	const mid = await p.op("GET", `tasks/${t.body.id}`);
	expect(mid.body.task.status).toBe("queued"); // requeued, not failed out

	// Attempt 2: a full spend run to completion.
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	const done = await executeClaimed(client, cfg, c2.task);
	expect(done.outcome).toBe("completed");

	const r = await p.op("GET", `tasks/${t.body.id}`);
	expect(r.body.usage).toHaveLength(2);
	// ordered by attempt
	expect(r.body.usage.map((u: { attempt: number }) => u.attempt)).toEqual([
		1, 2,
	]);
	// attempt 1 kept only what it reported: context from the usage item,
	// everything else absent — null, never 0, never invented.
	const [a1, a2] = r.body.usage;
	expect(a1.contextTokens).toBe(800);
	expect(a1.contextWindowSize).toBe(200000);
	expect(a1.tokensTotal).toBeNull();
	expect(a1.tokensIn).toBeNull();
	expect(a1.tokensOut).toBeNull();
	expect(a1.costAmount).toBeNull();
	expect(a1.costCurrency).toBeNull();
	// attempt 2 merged both sources (usage_update + finish) as in U1.
	expect(a2.tokensTotal).toBe(1500);
	expect(a2.costAmount).toBe(0.42);
	expect(a2.costCurrency).toBe("USD");
});

// ── push attribution (NEVR-199) ─────────────────────────────────────────────

test("P1 a run that pushes records one agents:task_pushed event per push, typed and queryable", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const { bare } = await bareRepo();
	// The fake agent clones the bare repo inside the harness workdir, commits
	// as the agent, and pushes — real git in the harness workdir.
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: `push ${bare}`,
	});
	expect(t.status).toBe(201);
	const finish = await runOne(p, token);
	expect(finish.outcome).toBe("completed");
	expect(finish.pushes).toHaveLength(1);
	const [push] = finish.pushes as [
		{ commitSha: string; ref: string; remote: string; pushedAt: string },
	];
	expect(push.commitSha).toMatch(/^[0-9a-f]{40}$/);
	expect(push.ref).toBe("refs/remotes/origin/main");
	expect(push.remote).toContain(bare);

	// Read surface: the push tuple is queryable on the task view.
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	expect(view.pushes).toHaveLength(1);
	expect(view.pushes[0]).toMatchObject({
		attempt: 1,
		commitSha: push.commitSha,
		ref: "refs/remotes/origin/main",
		remote: push.remote,
	});
	// Typed transcript item, never harness_meta.
	const pushItems = view.items.filter(
		(i: { kind: string }) => i.kind === "push",
	);
	expect(pushItems).toHaveLength(1);
	expect(pushItems[0].body).toMatchObject({
		commitSha: push.commitSha,
		ref: "refs/remotes/origin/main",
	});
	// The pushed sha is real: it is the bare repo's new main.
	const remoteHead = execFileSync("git", [
		"--git-dir",
		bare,
		"rev-parse",
		"refs/heads/main",
	])
		.toString()
		.trim();
	expect(push.commitSha).toBe(remoteHead);

	// Org log: one task_pushed event with the D12 attribution chain —
	// actor = the agent principal, onBehalfOf = the task creator ("operator").
	const events = await p.db.sql<
		{
			plugin_type: string;
			actor: string;
			payload: {
				id: string;
				attempt: number;
				agentId: string;
				commitSha: string;
				ref: string;
				remote: string;
				onBehalfOf: string;
			};
		}[]
	>`SELECT plugin_type, actor, payload FROM event WHERE org='acme' AND plugin_type='agents:task_pushed' ORDER BY seq`;
	expect(events).toHaveLength(1);
	const [ev] = events;
	expect(ev.actor).toBe(`agent:${agentId}`);
	expect(ev.payload).toMatchObject({
		id: t.body.id,
		attempt: 1,
		agentId,
		commitSha: push.commitSha,
		ref: "refs/remotes/origin/main",
		remote: push.remote,
		onBehalfOf: "operator",
	});
});

test("P2 runs with no pushes emit nothing", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const t = await p.op("POST", "tasks", { agentId, prompt: "echo hi" });
	const finish = await runOne(p, token);
	expect(finish.outcome).toBe("completed");
	// Node omits the field entirely when nothing was pushed.
	expect(finish.pushes).toBeUndefined();
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	expect(view.pushes).toEqual([]);
	expect(
		view.items.filter((i: { kind: string }) => i.kind === "push"),
	).toHaveLength(0);
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type='agents:task_pushed'`;
	expect(events).toHaveLength(0);
});

test("P3 per-attempt attribution with a shared workdir: a crash-after-push retry never re-records the earlier push", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const { bare } = await bareRepo();
	const client = new PlaneClient(p.url, token);
	// One task, two attempts, ONE workdir (workdir is keyed by task id). The
	// harness pushes a commit and then crashes; the retry pushes another.
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: `pushcrash ${bare}`,
		maxAttempts: 2,
	});
	expect(t.status).toBe(201);
	const workRootDir = await workRoot();
	const cfg = {
		server: p.url,
		token,
		workRoot: workRootDir,
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const first = await executeClaimed(client, cfg, (await claim(client)).task);
	expect(first.failureCode).toBe("platform.harness_exited");
	// The push still landed and is attributed — the commit exists on the
	// remote regardless of the harness crashing afterwards.
	expect(first.pushes).toHaveLength(1);
	const second = await executeClaimed(client, cfg, (await claim(client)).task);
	expect(second.failureCode).toBe("platform.harness_exited");
	expect(second.pushes).toHaveLength(1);
	expect(second.pushes?.[0].commitSha).not.toBe(first.pushes?.[0].commitSha);

	// Org log: exactly two task_pushed events, one per attempt, distinct shas.
	const events = await p.db.sql<
		{ payload: { attempt: number; commitSha: string } }[]
	>`
    SELECT payload FROM event WHERE org='acme' AND plugin_type='agents:task_pushed' ORDER BY seq`;
	expect(events).toHaveLength(2);
	expect(events[0].payload.attempt).toBe(1);
	expect(events[1].payload.attempt).toBe(2);
	expect(events[0].payload.commitSha).not.toBe(events[1].payload.commitSha);

	// Read surface carries both, keyed by attempt.
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	expect(view.task.status).toBe("failed");
	expect(view.pushes).toHaveLength(2);
	expect(view.pushes.map((x: { attempt: number }) => x.attempt)).toEqual([
		1, 2,
	]);
});

test("P4 remote credentials never leave the node: userinfo stripped from finish, org log, and read surface", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const { bare } = await bareRepo();
	// The harness pushes, then rewrites its remote URL to embed credentials —
	// the node reads the reflog AFTER the harness ran, so the URL it sees
	// carries the secret. The secret must be stripped everywhere downstream.
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: `pushsecret ${bare}`,
	});
	expect(t.status).toBe(201);
	const finish = await runOne(p, token);
	expect(finish.outcome).toBe("completed");
	expect(finish.pushes).toHaveLength(1);
	expect(finish.pushes?.[0].remote).toBe("https://github.com/org/repo.git");
	// Nothing the plane stores or emits contains the secret.
	const view = JSON.stringify((await p.op("GET", `tasks/${t.body.id}`)).body);
	expect(view).not.toContain("sekrit");
	const events = await p.db.sql<{ payload: unknown }[]>`
    SELECT payload FROM event WHERE org='acme' AND plugin_type='agents:task_pushed'`;
	expect(events).toHaveLength(1);
	expect(JSON.stringify(events)).not.toContain("sekrit");
	expect(events[0].payload).toMatchObject({
		remote: "https://github.com/org/repo.git",
	});
});

test("P5 a cancelled finish still records the pushes the harness already made", async () => {
	const p = await plane(3000);
	const { token, agentId } = await registerNodeAndAgent(p);
	const { bare } = await bareRepo();
	const client = new PlaneClient(p.url, token);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: `pushhang ${bare}`,
	});
	expect(t.status).toBe(201);
	const c = await claim(client);
	const running = executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	await waitFor(async () =>
		(await p.op("GET", `tasks/${t.body.id}`)).body.task.status === "running"
			? true
			: undefined,
	);
	expect((await p.op("POST", `tasks/${t.body.id}/cancel`)).status).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("cancelled");
	// The push that landed before the cancel is recorded anyway.
	expect(f.pushes).toHaveLength(1);
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	expect(view.task.status).toBe("cancelled");
	expect(view.pushes).toHaveLength(1);
	expect(view.pushes[0].attempt).toBe(1);
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type='agents:task_pushed'`;
	expect(events).toHaveLength(1);
});

test("P6 plane-side redaction: a node that reports a credential-bearing remote gets it stripped on ingest", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const t = await p.op("POST", "tasks", { agentId, prompt: "echo x" });
	expect(t.status).toBe(201);
	const c = await claim(client);
	// A misbehaving node reports the secret directly in Finish.pushes.
	await client.call(`tasks/${c.task.id}/finish`, {
		attempt: c.task.attempt,
		outcome: "completed",
		pushes: [
			{
				commitSha: "a".repeat(40),
				ref: "refs/remotes/origin/main",
				remote: "https://agent:tok3n@github.com/org/repo.git",
				pushedAt: new Date().toISOString(),
			},
		],
	});
	const view = JSON.stringify((await p.op("GET", `tasks/${t.body.id}`)).body);
	expect(view).not.toContain("tok3n");
	const events = await p.db.sql<{ payload: unknown }[]>`
    SELECT payload FROM event WHERE org='acme' AND plugin_type='agents:task_pushed'`;
	expect(events).toHaveLength(1);
	expect(JSON.stringify(events)).not.toContain("tok3n");
});

// ── scoped permissions (NEVR-198) ───────────────────────────────────────────

/** registerNodeAndAgent variant that takes a permissionPolicy. */
async function registerNodeAndPolicyAgent(
	p: Awaited<ReturnType<typeof plane>>,
	permissionPolicy: { autoAllow: string[]; ask?: string[] } | undefined,
) {
	const n = await p.op("POST", "nodes", { name: "laptop" });
	expect(n.status).toBe(201);
	const client = new PlaneClient(p.url, n.body.token);
	await client.call("hello", { version: "test", harnesses: ["fake"] });
	const a = await p.op("POST", "agents", {
		name: "scoped",
		nodeId: n.body.node.id,
		harness: "fake",
		permissionPolicy,
	});
	expect(a.status).toBe(201);
	return {
		token: n.body.token as string,
		agentId: a.body.id as string,
		client,
	};
}

test("P1 env isolation: harness child and MCP descendant see no STELLARC_* var", async () => {
	process.env.STELLARC_NODE_TOKEN = "stln_super_secret_node_token";
	process.env.STELLARC_OPERATOR_TOKEN = "op_secret";
	try {
		const p = await plane();
		// The agent carries a REAL MCP server entry: the node injects it over
		// session/new, the fake harness launches it as its own child (the
		// exact path a leaked credential would take), and the probe prints
		// what that child can see.
		const n = await p.op("POST", "nodes", { name: "laptop" });
		const client = new PlaneClient(p.url, n.body.token);
		await client.call("hello", { version: "test", harnesses: ["fake"] });
		const a = await p.op("POST", "agents", {
			name: "scoped",
			nodeId: n.body.node.id,
			harness: "fake",
			mcpServers: [
				{
					name: "env-probe",
					command: process.execPath,
					args: [
						"-e",
						"console.log(JSON.stringify(Object.keys(process.env).sort()))",
					],
				},
			],
		});
		expect(a.status).toBe(201);
		const agentId = a.body.id as string;
		const token = n.body.token as string;
		const t = await p.op("POST", "tasks", { agentId, prompt: "env probe" });
		const c = await claim(client);
		const done = await executeClaimed(
			client,
			{
				server: p.url,
				token,
				workRoot: await workRoot(),
				concurrency: 1,
				harnesses: { fake: FAKE },
			},
			c.task,
		);
		expect(done.outcome).toBe("completed");
		const r = await p.op("GET", `tasks/${t.body.id}`);
		const text = r.body.items
			.filter((i: { kind: string }) => i.kind === "message")
			.map(
				(i: { body: { content: { text: string }[] } }) =>
					i.body.content[0].text,
			)
			.join("");
		const seen = JSON.parse(text.slice(text.indexOf("{"))) as {
			stellarcKeys: string[];
			env: Record<string, string | undefined>;
		};
		// The harness child cannot observe any STELLARC_* var…
		expect(seen.stellarcKeys).toEqual([]);
		expect(seen.env.STELLARC_NODE_TOKEN).toBeUndefined();
		// …but the allowlist essentials survive.
		expect(seen.env.PATH).toContain("/");
		// MCP descendant: launched from the session's mcpServers config with
		// the harness's own inherited env — still no STELLARC_* keys.
		const t2 = await p.op("POST", "tasks", {
			agentId,
			prompt: "mcp-env probe",
		});
		const c2 = await claim(client);
		await executeClaimed(
			client,
			{
				server: p.url,
				token,
				workRoot: await workRoot(),
				concurrency: 1,
				harnesses: { fake: FAKE },
			},
			c2.task,
		);
		const r2 = await p.op("GET", `tasks/${t2.body.id}`);
		const text2 = r2.body.items
			.filter((i: { kind: string }) => i.kind === "message")
			.map(
				(i: { body: { content: { text: string }[] } }) =>
					i.body.content[0].text,
			)
			.join("");
		// The harness relays "<mcp-name>:<probe output>"; the probe output is
		// itself a JSON array of env keys.
		const relayed = text2.slice(text2.indexOf("env-probe:"));
		const childKeys = JSON.parse(
			relayed.slice(relayed.indexOf("["), relayed.lastIndexOf("]") + 1),
		) as string[];
		expect(childKeys).toContain("PATH"); // the harness env it inherited
		expect(childKeys.filter((k) => k.startsWith("STELLARC"))).toEqual([]);
	} finally {
		delete process.env.STELLARC_NODE_TOKEN;
		delete process.env.STELLARC_OPERATOR_TOKEN;
	}
});

test("P2 non-allowlisted request parks in needs_permission: approval item with resolved values, no attempt burn", async () => {
	// Short lease: the deny verdict rides the next heartbeat, and the default
	// 60s lease would beat every 20s — far past the 30s vitest timeout.
	const p = await plane(3000);
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: ["read", "grep"],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park please",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	expect(c.task.attempt).toBe(1);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	// Drive the run but do NOT await it: the permission park must hold it open.
	const running = executeClaimed(client, cfg, c.task);
	const parked = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${t.body.id}`);
		return r.body.task.status === "needs_permission" ? r.body : undefined;
	});
	// Parked, not failed: same attempt, no failure code, lease alive.
	expect(parked.task.attempt).toBe(1);
	expect(parked.task.failureCode).toBeNull();
	expect(parked.task.nativeSessionId).toMatch(/^fake-/);
	// The approval item carries options AND resolved argument values.
	const approvals = parked.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(approvals).toHaveLength(1);
	const body = approvals[0].body as {
		request: { toolName: string; arguments: unknown };
		status: string;
	};
	expect(body.request.toolName).toBe("deploy");
	expect(body.request.arguments).toEqual({ target: "prod", force: true });
	expect(body.status).toBe("pending");
	// Parked tasks are excluded from claims.
	expect(await client.call("claim", { waitMs: 0 })).toBeNull();
	// Deny: fails exactly once with agent_error.permission_denied.
	expect(
		(await p.op("POST", `tasks/${t.body.id}/permission`, { decision: "deny" }))
			.status,
	).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("completed"); // the harness ran to its rejected end_turn
	const after = await p.op("GET", `tasks/${t.body.id}`);
	expect(after.body.task.status).toBe("failed");
	expect(after.body.task.failureCode).toBe("agent_error.permission_denied");
	expect(after.body.task.attempt).toBe(1);
	// Denied tasks never retry.
	expect(await client.call("claim", { waitMs: 0 })).toBeNull();
	// The approval item is settled by the deny itself (the node's flush
	// would 409 on the terminal row): denied, with who and when.
	const deniedItems = after.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(deniedItems).toHaveLength(1);
	const deniedBody = deniedItems[0].body as {
		status: string;
		decidedAt?: string;
		decidedBy?: string;
	};
	expect(deniedBody.status).toBe("denied");
	expect(deniedBody.decidedAt).toBeTruthy();
	expect(deniedBody.decidedBy).toBe("operator");
	// Second decision attempt conflicts.
	expect(
		(await p.op("POST", `tasks/${t.body.id}/permission`, { decision: "grant" }))
			.status,
	).toBe(409);
	// Events: requested (node actor) + denied (operator actor) on the org log.
	const events = await p.db.sql<
		{ plugin_type: string; actor: string; payload: unknown }[]
	>`SELECT plugin_type, actor, payload FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toEqual([
		"agents:task_permission_requested",
		"agents:task_permission_denied",
	]);
	expect(events[0].actor).toMatch(/^node:node_/);
	expect(events[1].actor).toBe("operator");
});

test("P3 grant resumes the same attempt and native session", async () => {
	const p = await plane(3000);
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: [],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park please",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const running = executeClaimed(client, cfg, c.task);
	const parked = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${t.body.id}`);
		return r.body.task.status === "needs_permission" ? r.body : undefined;
	});
	const native = parked.task.nativeSessionId;
	// Wait for the harness to actually block on the permission request, then
	// grant: the node continues the held session (no reclaim, same attempt).
	await waitFor(async () =>
		parked.items.some((i: { kind: string }) => i.kind === "approval")
			? true
			: undefined,
	);
	expect(
		(await p.op("POST", `tasks/${t.body.id}/permission`, { decision: "grant" }))
			.status,
	).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("completed");
	const after = await p.op("GET", `tasks/${t.body.id}`);
	expect(after.body.task.status).toBe("completed");
	expect(after.body.task.attempt).toBe(1); // same attempt
	expect(after.body.task.nativeSessionId).toBe(native); // same native session
	// Approval lifecycle recorded: pending → granted.
	const approvals = after.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(
		approvals.map((a: { body: { status: string } }) => a.body.status),
	).toEqual(["pending", "granted"]);
	// The tool actually ran after the grant.
	const toolResult = after.body.items.find(
		(i: { kind: string }) => i.kind === "tool_result",
	);
	expect(toolResult.body.output).toEqual({ picked: "yes" });
	const events = await p.db.sql<{ plugin_type: string; actor: string }[]>`
    SELECT plugin_type, actor FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toEqual([
		"agents:task_permission_requested",
		"agents:task_permission_granted",
	]);
	expect(events[1].actor).toBe("operator");
});

test("P4 allowlisted tool auto-approves with no plane round-trip", async () => {
	const p = await plane();
	// Policy allows the tool the fake agent requests ("deploy" via verb
	// perm-park); everything else parks.
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: ["deploy"],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park please",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const done = await executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	expect(done.outcome).toBe("completed");
	const r = await p.op("GET", `tasks/${t.body.id}`);
	expect(r.body.task.status).toBe("completed");
	// No park and no permission events — but the auto-allow is AUDITED
	// (NEVR-701): one approval item, settled by the policy itself, so a
	// policy answer is distinguishable from a park in the trail.
	const autoItems = r.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(autoItems).toHaveLength(1);
	expect(autoItems[0].body).toMatchObject({
		status: "auto_allowed",
		decidedBy: "policy",
	});
	expect(autoItems[0].body.decidedAt).toBeTruthy();
	expect(autoItems[0].body.request.toolName).toBe("deploy");
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%'`;
	expect(events).toHaveLength(0);
	// The tool ran (auto-allow chose allow_once).
	const toolResult = r.body.items.find(
		(i: { kind: string }) => i.kind === "tool_result",
	);
	expect(toolResult.body.output).toEqual({ picked: "yes" });
});

test("P5 negative control: no policy → legacy behaviour, everything auto-allowed", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndPolicyAgent(p, undefined);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park please",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const done = await executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	expect(done.outcome).toBe("completed");
	const r = await p.op("GET", `tasks/${t.body.id}`);
	expect(r.body.task.status).toBe("completed");
	// Legacy answers are byte-compatible (still allow_once, still no park,
	// no permission events) except the new audit item (NEVR-701): the
	// null-policy auto-allow is recorded with decidedBy "policy".
	const autoItems = r.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(autoItems).toHaveLength(1);
	expect(autoItems[0].body).toMatchObject({
		status: "auto_allowed",
		decidedBy: "policy",
	});
	expect(autoItems[0].body.decidedAt).toBeTruthy();
	const toolResult = r.body.items.find(
		(i: { kind: string }) => i.kind === "tool_result",
	);
	expect(toolResult.body.output).toEqual({ picked: "yes" });
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%'`;
	expect(events).toHaveLength(0);
});

test("P6 one grant approves exactly one request (NEVR-201 defect 1): the second parks again", async () => {
	const p = await plane(3000);
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: [],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park twice",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const running = executeClaimed(client, cfg, c.task);
	// First request parks; grant it.
	await waitFor(async () =>
		(await p.op("GET", `tasks/${t.body.id}`)).body.task.status ===
		"needs_permission"
			? true
			: undefined,
	);
	expect(
		(
			await p.op("POST", `tasks/${t.body.id}/permission`, {
				decision: "grant",
			})
		).status,
	).toBe(200);
	// The second request must park AGAIN — the grant must not leak. NOTE: a
	// grant keeps status=needs_permission until the node's heartbeat delivers
	// it, so status alone cannot distinguish park #1 from park #2 — the
	// approval items are the source of truth. Wait for the first grant to be
	// consumed and the SECOND request to park with its own pending item
	// (tool "destroy").
	const second = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${t.body.id}`);
		const approvals = r.body.items.filter(
			(i: { kind: string }) => i.kind === "approval",
		);
		const statuses = approvals.map(
			(a: { body: { status: string } }) => a.body.status,
		);
		return statuses.length >= 3 &&
			statuses[1] === "granted" &&
			statuses[2] === "pending"
			? r.body
			: undefined;
	});
	const approvals = second.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	// pending(deploy) + granted(deploy) + pending(destroy): the second
	// request is awaiting its OWN verdict.
	expect(
		approvals.map((a: { body: { status: string } }) => a.body.status),
	).toEqual(["pending", "granted", "pending"]);
	expect(approvals[2].body.request.toolName).toBe("destroy");
	// NEGATIVE-CONTROL WINDOW: with no second verdict delivered, the run must
	// stay parked at the second request — a leaked/sticky grant would
	// auto-approve it (NEVR-201 defect 1). Two-plus heartbeat periods.
	await new Promise((r) => setTimeout(r, 2000));
	const mid = await p.op("GET", `tasks/${t.body.id}`);
	const midApprovals = mid.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(
		midApprovals.map((a: { body: { status: string } }) => a.body.status),
	).toEqual(["pending", "granted", "pending"]);
	expect(mid.body.task.status).toBe("needs_permission");
	// Grant the second too; the run completes with BOTH tools allowed.
	expect(
		(
			await p.op("POST", `tasks/${t.body.id}/permission`, {
				decision: "grant",
			})
		).status,
	).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("completed");
	const after = await p.op("GET", `tasks/${t.body.id}`);
	const msg = after.body.items
		.filter((i: { kind: string }) => i.kind === "message")
		.map(
			(i: { body: { content: { text: string }[] } }) => i.body.content[0].text,
		)
		.join("");
	expect(msg).toContain("picked:yes,yes");
	// Both requests got their own decision events.
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toEqual([
		"agents:task_permission_requested",
		"agents:task_permission_granted",
		"agents:task_permission_requested",
		"agents:task_permission_granted",
	]);
});

test("P7 operator cancel while parked releases the run (NEVR-201 defect 2): no leaked node run or child", async () => {
	const p = await plane(3000);
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: [],
	});
	const t = await p.op("POST", "tasks", { agentId, prompt: "perm-park hold" });
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const running = executeClaimed(client, cfg, c.task);
	await waitFor(async () =>
		(await p.op("GET", `tasks/${t.body.id}`)).body.task.status ===
		"needs_permission"
			? true
			: undefined,
	);
	// Cancel while parked. The parked permission request must settle (reject)
	// and the whole run must wind down to a cancelled outcome. Race a deadline
	// so a leaked run fails the test with a clear message instead of hanging.
	expect((await p.op("POST", `tasks/${t.body.id}/cancel`)).status).toBe(200);
	const f = await Promise.race([
		running,
		new Promise<never>((_, reject) =>
			setTimeout(
				() =>
					reject(
						new Error(
							"run did not settle within 15s of cancel — parked request leaked",
						),
					),
				15000,
			),
		),
	]);
	expect(f.outcome).toBe("cancelled");
	const after = await p.op("GET", `tasks/${t.body.id}`);
	expect(after.body.task.status).toBe("cancelled");
	// The approval item records the cancellation, not a phantom decision:
	// the plane settles the pending item atomically with the cancel (the
	// node's post-cancel flush correctly 409s on a terminal row).
	const approvals = after.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(
		approvals.map((a: { body: { status: string } }) => a.body.status),
	).toEqual(["cancelled"]);
	expect(approvals[0].body.decidedAt).toBeTruthy();
	// Operator attribution (NEVR-415 pins Paseo #8453 P2): cancelTask settles
	// the pending approval in the operator's name, never the plane's.
	expect(approvals[0].body.decidedBy).toBe("operator");
	// No stray grant can resurrect it.
	expect(
		(
			await p.op("POST", `tasks/${t.body.id}/permission`, {
				decision: "grant",
			})
		).status,
	).toBe(409);
});

test("P8 two concurrent requests each park and are decided individually (NEVR-212 defect 1): no orphan, no requeue", async () => {
	const p = await plane(3000);
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: [],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park parallel",
	});
	const taskId = t.body.id as string;
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const running = executeClaimed(client, cfg, c.task);
	type Approval = {
		body: { status: string; request: { toolName: string } };
	};
	const approvalsOf = (b: { items: unknown[] }) =>
		b.items.filter(
			(i): i is Approval =>
				typeof i === "object" &&
				i !== null &&
				(i as { kind?: string }).kind === "approval",
		);
	// The first request (deploy) parks; the second (destroy) queues behind it.
	// NOTE: the pending approval item flushes BEFORE the park POST, so wait
	// for the row to actually reach needs_permission, not just the item.
	const first = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${taskId}`);
		const a = approvalsOf(r.body);
		return r.body.task.status === "needs_permission" &&
			a.length >= 1 &&
			a[0].body.status === "pending"
			? r.body
			: undefined;
	});
	expect(first.task.status).toBe("needs_permission");
	expect(approvalsOf(first)[0].body.request.toolName).toBe("deploy");
	// Grant #1. The queued second request must then park for its OWN
	// verdict — not be auto-approved, orphaned, or requeued onto a fresh
	// attempt.
	expect(
		(
			await p.op("POST", `tasks/${taskId}/permission`, {
				decision: "grant",
			})
		).status,
	).toBe(200);
	const second = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${taskId}`);
		const a = approvalsOf(r.body);
		const s = a.map((x) => x.body.status);
		// Append semantics: [pending(deploy), granted(deploy), pending(destroy)]
		return r.body.task.status === "needs_permission" &&
			s.length >= 3 &&
			s[1] === "granted" &&
			s[2] === "pending" &&
			a[2].body.request.toolName === "destroy"
			? r.body
			: undefined;
	});
	expect(second.task.attempt).toBe(c.task.attempt); // never requeued
	expect(approvalsOf(second)[2].body.request.toolName).toBe("destroy");
	// Grant #2; the run completes with BOTH requests individually allowed.
	expect(
		(
			await p.op("POST", `tasks/${taskId}/permission`, {
				decision: "grant",
			})
		).status,
	).toBe(200);
	const f = await Promise.race([
		running,
		new Promise<never>((_, reject) =>
			setTimeout(
				() =>
					reject(
						new Error("run did not settle within 15s — concurrent park wedged"),
					),
				15000,
			),
		),
	]);
	expect(f.outcome).toBe("completed");
	const after = await p.op("GET", `tasks/${taskId}`);
	expect(after.body.task.attempt).toBe(c.task.attempt);
	const msg = after.body.items
		.filter((i: { kind: string }) => i.kind === "message")
		.map(
			(i: { body: { content: { text: string }[] } }) => i.body.content[0].text,
		)
		.join("");
	expect(msg).toContain("picked:yes,yes");
	// No requeue ever happened for this task, and every request got its own
	// decision event — one grant never approved both.
	const events = await p.db.sql<
		{
			plugin_type: string;
			payload: unknown;
		}[]
	>`SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_%permission%' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toEqual([
		"agents:task_permission_requested",
		"agents:task_permission_granted",
		"agents:task_permission_requested",
		"agents:task_permission_granted",
	]);
	const requeues = await p.db.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM event WHERE org='acme' AND plugin_type='agents:task_requeued'`;
	expect(requeues[0].n).toBe(0);
});

test("P9 ask outranks autoAllow (Paseo #9927 law, NEVR-701): a tool matching both parks, never auto-answers", async () => {
	const p = await plane(3000);
	// Register a VALID policy (ask disjoint from autoAllow), then patch the
	// stored row to the #9927 shape — ask and autoAllow globs that both match
	// one tool. Registration rejects exactly this overlap (P10), but the
	// runner must still evaluate ask FIRST for any policy that reaches it:
	// rows written before the check, a future update path, or a manual fix.
	// This is the defense-in-depth the law demands — the Paseo bug was an
	// auto-accept default steamrolling an explicit ask requirement.
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		ask: ["mcp:github.create_*"],
		autoAllow: ["mcp:github.list_*"],
	});
	await p.db
		.sql`UPDATE agent SET permission_policy=${p.db.sql.json({ ask: ["mcp:github.create_*"], autoAllow: ["mcp:github.*"] })} WHERE id=${agentId}`;
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park tool=mcp:github.create_issue",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const running = executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	// The request PARKS — task needs_permission, pending approval item,
	// task_permission_requested event — despite the autoAllow glob also
	// matching. NOT auto-answered: no auto_allowed item exists.
	const parked = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${t.body.id}`);
		return r.body.task.status === "needs_permission" ? r.body : undefined;
	});
	const approvals = parked.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(approvals).toHaveLength(1);
	expect(approvals[0].body.status).toBe("pending");
	expect(approvals[0].body.request.toolName).toBe("mcp:github.create_issue");
	// A grant settles it like any park: allow_once selected, run completes.
	expect(
		(
			await p.op("POST", `tasks/${t.body.id}/permission`, {
				decision: "grant",
			})
		).status,
	).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("completed");
	const after = await p.op("GET", `tasks/${t.body.id}`);
	expect(after.body.task.status).toBe("completed");
	expect(
		after.body.items
			.filter((i: { kind: string }) => i.kind === "approval")
			.map((a: { body: { status: string } }) => a.body.status),
	).toEqual(["pending", "granted"]);
	const msg = after.body.items
		.filter((i: { kind: string }) => i.kind === "message")
		.map(
			(i: { body: { content: { text: string }[] } }) => i.body.content[0].text,
		)
		.join("");
	expect(msg).toContain("granted-and-ran"); // allow_once was selected
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toEqual([
		"agents:task_permission_requested",
		"agents:task_permission_granted",
	]);
});

test("P10 registration rejects an ask/autoAllow glob overlap naming both patterns; a null policy registers cleanly (NEVR-701)", async () => {
	const p = await plane();
	const n = await p.op("POST", "nodes", { name: "laptop" });
	expect(n.status).toBe(201);
	const client = new PlaneClient(p.url, n.body.token);
	await client.call("hello", { version: "test", harnesses: ["fake"] });
	const register = (permissionPolicy: unknown, name: string) =>
		p.op("POST", "agents", {
			name,
			nodeId: n.body.node.id,
			harness: "fake",
			permissionPolicy,
		});
	// Glob intersection, not string equality: `mcp:github.*` overlaps
	// `mcp:github.create_*` (both match mcp:github.create_issue) → 409
	// naming BOTH patterns.
	const overlap = await register(
		{ ask: ["mcp:github.create_*"], autoAllow: ["mcp:github.*"] },
		"overlap-glob",
	);
	expect(overlap.status).toBe(409);
	expect(overlap.body._tag).toBe("Conflict");
	expect(overlap.body.message).toContain("mcp:github.create_*");
	expect(overlap.body.message).toContain("mcp:github.*");
	// Exact string overlap too.
	const same = await register(
		{ ask: ["deploy"], autoAllow: ["deploy"] },
		"overlap-exact",
	);
	expect(same.status).toBe(409);
	expect(same.body.message).toContain("deploy");
	// Disjoint globs register cleanly — the realistic scoped config.
	const disjoint = await register(
		{ ask: ["mcp:github.create_*"], autoAllow: ["mcp:github.list_*"] },
		"disjoint",
	);
	expect(disjoint.status).toBe(201);
	expect(disjoint.body.permissionPolicy).toEqual({
		ask: ["mcp:github.create_*"],
		autoAllow: ["mcp:github.list_*"],
	});
	// A null policy (no policy at all) is the documented bypass mode.
	const bypass = await register(undefined, "bypass");
	expect(bypass.status).toBe(201);
	expect(bypass.body.permissionPolicy).toBeNull();
});

test("P11 reject-only options park instead of a silent cancelled (NEVR-701): deny selects the reject option", async () => {
	const p = await plane(3000);
	// NULL policy — the worst case today: the legacy path silently answered
	// cancelled. The request must park so the operator sees the shape.
	const { token, agentId } = await registerNodeAndPolicyAgent(p, undefined);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park reject-only",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const running = executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	const parked = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${t.body.id}`);
		return r.body.task.status === "needs_permission" ? r.body : undefined;
	});
	// Parked, and the offered options are visible to the operator — both
	// reject kinds, no allow kind.
	const approvals = parked.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(approvals).toHaveLength(1);
	expect(approvals[0].body.status).toBe("pending");
	expect(
		approvals[0].body.request.options.map((o: { kind: string }) => o.kind),
	).toEqual(["reject_once", "reject_always"]);
	// Deny: the reject_once option is SELECTED (not a bare cancelled) — the
	// harness log records the human's actual choice.
	expect(
		(
			await p.op("POST", `tasks/${t.body.id}/permission`, {
				decision: "deny",
			})
		).status,
	).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("completed");
	const after = await p.op("GET", `tasks/${t.body.id}`);
	expect(after.body.task.status).toBe("failed");
	expect(after.body.task.failureCode).toBe("agent_error.permission_denied");
	// NOTE: the harness's post-verdict transcript (its "rejected:<picked>"
	// message and the tool_call_update carrying the selected option) cannot
	// land here — the deny already failed the row, so the node's final flush
	// 409s. The WIRE answer itself (deny selects reject_once) is proven at
	// the harness seam in P13 below, on a direct run with stub hooks.
	const settled = after.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(settled).toHaveLength(1);
	expect(settled[0].body.status).toBe("denied");
	expect(settled[0].body.decidedBy).toBe("operator");
});

test("P12 reject-only options parked, then granted (NEVR-701): outcome cancelled, never a reject option; the item records the operator's grant", async () => {
	const p = await plane(3000);
	// Allowlisted agent — the second silent-cancel site: today the
	// auto-allow path answered cancelled without anyone seeing the request.
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: ["deploy"],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park reject-only",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const running = executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	await waitFor(async () =>
		(await p.op("GET", `tasks/${t.body.id}`)).body.task.status ===
		"needs_permission"
			? true
			: undefined,
	);
	// Grant on a request with no allow kind: the protocol's no-selection
	// settle (cancelled) — selecting a reject option would misattribute the
	// operator's choice in the harness's own log.
	expect(
		(
			await p.op("POST", `tasks/${t.body.id}/permission`, {
				decision: "grant",
			})
		).status,
	).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("completed");
	const after = await p.op("GET", `tasks/${t.body.id}`);
	expect(after.body.task.status).toBe("completed");
	const msg = after.body.items
		.filter((i: { kind: string }) => i.kind === "message")
		.map(
			(i: { body: { content: { text: string }[] } }) => i.body.content[0].text,
		)
		.join("");
	expect(msg).toContain("rejected:none"); // cancelled outcome, no selection
	// The approval pair records the OPERATOR's actual decision — granted —
	// not a policy answer and not a phantom denial.
	const approvals = after.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(
		approvals.map((a: { body: { status: string } }) => a.body.status),
	).toEqual(["pending", "granted"]);
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toEqual([
		"agents:task_permission_requested",
		"agents:task_permission_granted",
	]);
});

test("P13 reject-only wire answers at the harness seam (NEVR-701): deny selects reject_once, grant settles cancelled — never a reject option on a grant", async () => {
	// A deny fails the plane row before the node can flush the harness's
	// post-verdict transcript, so the WIRE answers are proven here instead:
	// a direct runTask with stub hooks captures every item in-process. The
	// agent is null-policy — the configuration whose silent `cancelled` this
	// issue removes.
	const root = await workRoot();
	const run = async (verdict: "granted" | "denied") => {
		const items: Item[] = [];
		let parked = false;
		const outcome = await runTask(
			{
				id: `t-p13-${verdict}`,
				org: "acme",
				attempt: 1,
				prompt: "perm-park reject-only",
				subjectRef: null,
				leaseMs: 60_000,
				agent: {
					id: "agt_p13",
					name: "scoped",
					harness: "fake",
					model: null,
					instructions: "",
					mcpServers: [],
					permissionPolicy: null,
				},
			},
			FAKE,
			{
				workdir: join(root, `p13-${verdict}`),
				heartbeatMs: 100,
				onStart: async () => {},
				onItems: async (batch) => {
					items.push(...batch);
				},
				heartbeat: async () => {
					if (parked) {
						parked = false;
						return { cancelled: false, permission: verdict };
					}
					return { cancelled: false };
				},
				onPermissionRequest: async () => {
					parked = true;
				},
			},
		);
		return { outcome, items };
	};
	// The reject-only request PARKS (never a silent answer)…
	const denied = await run("denied");
	expect(denied.outcome.outcome).toBe("completed");
	const statuses = denied.items
		.filter((i) => i.kind === "approval")
		.map((i) => (i.body as { status: string }).status);
	expect(statuses).toEqual(["pending", "denied"]);
	// …and the deny VERDICT selects reject_once on the wire: the harness
	// received optionId "no", not a cancelled outcome.
	const deniedResult = denied.items.find((i) => i.kind === "tool_result");
	expect(deniedResult).toBeDefined();
	expect(((deniedResult as Item).body as { output: unknown }).output).toEqual({
		picked: "no",
	});
	// A grant settles cancelled — the no-selection outcome — and NEVER
	// selects a reject-kind option: the harness received no optionId.
	const granted = await run("granted");
	expect(granted.outcome.outcome).toBe("completed");
	const grantedStatuses = granted.items
		.filter((i) => i.kind === "approval")
		.map((i) => (i.body as { status: string }).status);
	expect(grantedStatuses).toEqual(["pending", "granted"]);
	const grantedResult = granted.items.find((i) => i.kind === "tool_result");
	expect(grantedResult).toBeDefined();
	expect(((grantedResult as Item).body as { output: unknown }).output).toEqual({
		picked: "none",
	});
	const grantedMsg = granted.items
		.filter((i) => i.kind === "message")
		.map(
			(i) =>
				((i.body as { content?: Array<{ text?: string }> }).content ?? [])[0]
					?.text ?? "",
		)
		.join("");
	expect(grantedMsg).toContain("rejected:none");
});

// ── the choice-is-not-an-approval law (NEVR-701 amendment, after Multica
// #12370 / MUL-10891 and Paseo #12907) ──────────────────────────────────────
// A permission request offering more than one allow_once option is a choice,
// not an approval: ACP routes AskUserQuestion-style questions exactly this
// way, and an auto-answer that selects an option picks an answer on the
// user's behalf (MUL-10891's headless auto-approver answered every question
// "within milliseconds with the first option"). Regression plays (a)-(c)
// below; play (d) — a single-allow_once approval auto-answered exactly as
// today — is pinned unchanged by P4/P5 above.

test("P14 a choice under an autoAllow-matching policy is dismissed, never selected (NEVR-701 amendment): the reject_once is answered, not the first allow_once", async () => {
	const p = await plane();
	// The policy allowlists "deploy" — the tool the choice requests. Old
	// behaviour: pickPermission selected the FIRST allow_once ("yes") on
	// the user's behalf.
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: ["deploy"],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park choice",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const done = await executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	expect(done.outcome).toBe("completed");
	const r = await p.op("GET", `tasks/${t.body.id}`);
	expect(r.body.task.status).toBe("completed");
	// No park, no permission events — the choice is answered, not parked.
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%'`;
	expect(events).toHaveLength(0);
	// The WIRE answer: the harness received the reject_once optionId ("no")
	// — the dismissed-without-answer signal — never the first allow_once
	// ("yes") an auto-approver would have picked.
	const toolResult = r.body.items.find(
		(i: { kind: string }) => i.kind === "tool_result",
	);
	expect(toolResult.body.output).toEqual({ picked: "no" });
	const msg = r.body.items
		.filter((i: { kind: string }) => i.kind === "message")
		.map(
			(i: { body: { content: { text: string }[] } }) => i.body.content[0].text,
		)
		.join("");
	expect(msg).toContain("rejected:no");
	// The audit item: a policy-answered choice is distinguishable from a
	// park in the trail, same settle shape as an auto-allow — the status
	// says what actually happened (a dismissal, not an allow).
	const approvals = r.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(approvals).toHaveLength(1);
	expect(approvals[0].body).toMatchObject({
		status: "auto_dismissed",
		decidedBy: "policy",
	});
	expect(approvals[0].body.decidedAt).toBeTruthy();
	expect(
		approvals[0].body.request.options.map((o: { kind: string }) => o.kind),
	).toEqual(["allow_once", "allow_once", "reject_once"]);
});

test("P15 the same under a null policy (NEVR-701 amendment): the legacy allow-all dismisses the choice, never selects", async () => {
	const p = await plane();
	// NULL policy — the everything-auto-allowed default whose doc comment
	// promised allow_once for every request. A choice is the exception the
	// law carves out: the legacy path answers the dismiss signal too.
	const { token, agentId } = await registerNodeAndPolicyAgent(p, undefined);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park choice",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const done = await executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	expect(done.outcome).toBe("completed");
	const r = await p.op("GET", `tasks/${t.body.id}`);
	expect(r.body.task.status).toBe("completed");
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%'`;
	expect(events).toHaveLength(0);
	const toolResult = r.body.items.find(
		(i: { kind: string }) => i.kind === "tool_result",
	);
	expect(toolResult.body.output).toEqual({ picked: "no" });
	const msg = r.body.items
		.filter((i: { kind: string }) => i.kind === "message")
		.map(
			(i: { body: { content: { text: string }[] } }) => i.body.content[0].text,
		)
		.join("");
	expect(msg).toContain("rejected:no");
	const approvals = r.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(approvals).toHaveLength(1);
	expect(approvals[0].body).toMatchObject({
		status: "auto_dismissed",
		decidedBy: "policy",
	});
	expect(approvals[0].body.decidedAt).toBeTruthy();
});

test("P16 a grant on a parked choice settles cancelled, never a selection (NEVR-701 amendment): the approval item records the operator's actual decision", async () => {
	const p = await plane(3000);
	// Nothing allowlisted: the multi-allow_once request PARKS (a choice
	// parks under the park class exactly like an approval would). The
	// operator grants — but a grant cannot say WHICH allow_once, so the
	// verdict settle is the no-selection cancelled, extended from the
	// reject-only case (P12) to the choice class.
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: [],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park choice",
	});
	const client = new PlaneClient(p.url, token);
	const c = await claim(client);
	const running = executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c.task,
	);
	const parked = await waitFor(async () => {
		const r = await p.op("GET", `tasks/${t.body.id}`);
		return r.body.task.status === "needs_permission" ? r.body : undefined;
	});
	// The parked request shows the operator the choice shape — two
	// allow_once options, one reject.
	const parkedApprovals = parked.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(parkedApprovals).toHaveLength(1);
	expect(parkedApprovals[0].body.status).toBe("pending");
	expect(
		parkedApprovals[0].body.request.options.map(
			(o: { kind: string }) => o.kind,
		),
	).toEqual(["allow_once", "allow_once", "reject_once"]);
	expect(
		(
			await p.op("POST", `tasks/${t.body.id}/permission`, {
				decision: "grant",
			})
		).status,
	).toBe(200);
	const f = await running;
	expect(f.outcome).toBe("completed");
	const after = await p.op("GET", `tasks/${t.body.id}`);
	expect(after.body.task.status).toBe("completed");
	expect(after.body.task.attempt).toBe(1); // same attempt, same session
	// The WIRE answer: cancelled — no optionId. The first allow_once ("yes")
	// was NOT selected on the operator's behalf.
	const toolResult = after.body.items.find(
		(i: { kind: string }) => i.kind === "tool_result",
	);
	expect(toolResult.body.output).toEqual({ picked: "none" });
	const msg = after.body.items
		.filter((i: { kind: string }) => i.kind === "message")
		.map(
			(i: { body: { content: { text: string }[] } }) => i.body.content[0].text,
		)
		.join("");
	expect(msg).toContain("rejected:none");
	// The approval pair records the OPERATOR's actual decision — granted —
	// not a policy answer and not a phantom denial.
	const approvals = after.body.items.filter(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(
		approvals.map((a: { body: { status: string } }) => a.body.status),
	).toEqual(["pending", "granted"]);
	const events = await p.db.sql<{ plugin_type: string }[]>`
    SELECT plugin_type FROM event WHERE org='acme' AND plugin_type LIKE 'agents:task_permission%' ORDER BY seq`;
	expect(events.map((e) => e.plugin_type)).toEqual([
		"agents:task_permission_requested",
		"agents:task_permission_granted",
	]);
});

test("P17 a choice offering no reject kind settles cancelled on the auto path (NEVR-701 amendment): proven at the harness seam", async () => {
	// The law's last clause: a choice with NO reject kind offered answers
	// outcome "cancelled" — denyPermission's no-selection settle. Direct
	// runTask with stub hooks (P13 pattern): a null-policy agent, a request
	// with two allow_once and no reject kind; it never parks, so the
	// heartbeat carries no verdict.
	const root = await workRoot();
	const items: Item[] = [];
	const outcome = await runTask(
		{
			id: "t-p17",
			org: "acme",
			attempt: 1,
			prompt: "perm-park choice-no-reject",
			subjectRef: null,
			leaseMs: 60_000,
			agent: {
				id: "agt_p17",
				name: "scoped",
				harness: "fake",
				model: null,
				instructions: "",
				mcpServers: [],
				permissionPolicy: null,
			},
		},
		FAKE,
		{
			workdir: join(root, "p17"),
			heartbeatMs: 100,
			onStart: async () => {},
			onItems: async (batch) => {
				items.push(...batch);
			},
			heartbeat: async () => ({ cancelled: false }),
			onPermissionRequest: async () => {},
		},
	);
	expect(outcome.outcome).toBe("completed");
	// The WIRE answer: cancelled — the harness received no optionId (it
	// offered no reject kind to signal dismissal with).
	const toolResult = items.find((i) => i.kind === "tool_result");
	expect(toolResult).toBeDefined();
	expect(((toolResult as Item).body as { output: unknown }).output).toEqual({
		picked: "none",
	});
	// The audit item, settled by the policy: one auto_dismissed.
	const statuses = items
		.filter((i) => i.kind === "approval")
		.map((i) => (i.body as { status: string }).status);
	expect(statuses).toEqual(["auto_dismissed"]);
	const msg = items
		.filter((i) => i.kind === "message")
		.map(
			(i) =>
				((i.body as { content?: Array<{ text?: string }> }).content ?? [])[0]
					?.text ?? "",
		)
		.join("");
	expect(msg).toContain("rejected:none");
});

// ── attempt continuity (NEVR-415) ───────────────────────────────────────────

test("R1 a lease-expiry retry replays the prior attempt's transcript into the new session — resume marker, not a cold re-run", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "spend",
		maxAttempts: 3,
	});
	// Attempt 1: the node claims, starts, streams a real-ish transcript plus
	// a usage report, then dies without heartbeating — the same retryable
	// platform fault reapExpired also writes.
	const c1 = await claim(client);
	expect(c1.task.attempt).toBe(1);
	expect(c1.task.resume).toBeUndefined(); // fresh attempt never resumes
	const at = new Date().toISOString();
	await client.call(`tasks/${c1.task.id}/start`, {
		attempt: 1,
		nativeSessionId: "sess-r1",
	});
	await client.call(`tasks/${c1.task.id}/items`, {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "message",
				body: {
					role: "user",
					content: [{ type: "text", text: "spend" }],
				},
				occurredAt: at,
			},
			{
				seq: 1,
				kind: "message",
				body: {
					role: "assistant",
					content: [{ type: "text", text: "I will report usage now." }],
				},
				occurredAt: at,
			},
			{
				seq: 2,
				kind: "tool_call",
				body: {
					call_id: "call-9",
					title: "Report usage",
					kind: "execute",
					status: "pending",
					input: { verb: "spend" },
					locations: [],
				},
				occurredAt: at,
			},
			{
				seq: 3,
				kind: "tool_result",
				body: {
					call_id: "call-9",
					status: "completed",
					is_error: false,
					title: "Report usage",
					content: [],
					output: { ok: true },
				},
				occurredAt: at,
			},
			{
				seq: 4,
				kind: "usage",
				body: { contextTokens: 800, contextWindowSize: 200000 },
				occurredAt: at,
			},
		],
	});
	await client.call(`tasks/${c1.task.id}/finish`, {
		attempt: 1,
		outcome: "failed",
		failureCode: "platform.lease_expired",
		failureMessage: "node went dark",
	});

	// Requeue → claim: the descriptor carries the replay payload.
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	const resume = c2.task.resume;
	expect(resume).toBeDefined();
	expect(resume?.fromAttempt).toBe(1);
	expect(resume?.failureCode).toBe("platform.lease_expired");
	expect(resume?.omitted).toBe(0);
	// usage is plane bookkeeping — everything else replays, in order.
	expect(resume?.items.map((i) => i.kind)).toEqual([
		"message",
		"message",
		"tool_call",
		"tool_result",
	]);
	expect(resume?.items[1].body).toMatchObject({
		content: [{ text: expect.stringContaining("report usage") }],
	});

	// Task row + org log record the seam.
	expect(
		(await p.op("GET", `tasks/${t.body.id}`)).body.task.resumedFromAttempt,
	).toBe(1);
	const [ev] = await p.db.sql<
		{ actor: string; payload: { resumedFromAttempt: number } }[]
	>`SELECT actor, payload FROM event WHERE org='acme' AND plugin_type='agents:task-resumed'`;
	expect(ev.payload).toMatchObject({
		id: t.body.id,
		attempt: 2,
		resumedFromAttempt: 1,
		failureCode: "platform.lease_expired",
	});
	expect(ev.actor).toMatch(/^node:node_/);

	// Attempt 2 runs the seeded session: the marker is its first item, the
	// digest rides the user prompt, and its usage lands as continued work.
	const done = await executeClaimed(client, cfg, c2.task);
	expect(done.outcome).toBe("completed");
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	const second = view.items.filter((i: { attempt: number }) => i.attempt === 2);
	expect(second.map((i: { kind: string }) => i.kind)).toEqual([
		"config",
		"resumed_from",
		"message",
		"usage",
	]);
	expect(second[1].body).toMatchObject({
		resumedFromAttempt: 1,
		failureCode: "platform.lease_expired",
		items: 4,
		omitted: 0,
	});
	const promptText = second[2].body.content[0].text as string;
	expect(promptText).toContain("You are terse."); // instructions still lead
	// Rework defect 1: the STORED user message stays digest-free — the digest
	// rides the ACP prompt only, so a chained resume's replay never carries a
	// nested digest the renderer's clip would collapse. R4 proves the wire
	// side; this pins the storage side.
	expect(promptText).not.toContain("Prior attempt context");
	// The original prompt is the imperative, last.
	expect(promptText.split("\n").pop()?.trim()).toBe("spend");
	// Continued work is metered per attempt: attempt 1 kept its context
	// report, attempt 2 recorded its own run.
	expect(view.usage.map((u: { attempt: number }) => u.attempt)).toEqual([1, 2]);
	expect(view.usage[1].tokensTotal).toBe(1500);
});

test("R2 negative control: held-out protocol_error retries never resume, and agent_error never retries", async () => {
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "echo x",
		maxAttempts: 3,
	});
	// Attempt 1 dies of a protocol violation — retried (isRetryable takes
	// every platform.*), but protocol_error stays HELD OUT of
	// RESUMABLE_FAILURE_CODES (NEVR-462): a harness violating the protocol
	// mid-stream deserves one real case as evidence before its transcript
	// rides a replay, and the runner's attribution race already moves most
	// real exits to harness_exited, which IS admitted. The other exclusion
	// law is unchanged: agent_error.* never even retries.
	const c1 = await claim(client);
	await client.call(`tasks/${c1.task.id}/finish`, {
		attempt: 1,
		outcome: "failed",
		failureCode: "platform.protocol_error",
		failureMessage: "malformed session update",
	});
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	expect(c2.task.resume).toBeUndefined();
	expect(
		(await p.op("GET", `tasks/${t.body.id}`)).body.task.resumedFromAttempt,
	).toBeNull();
	const resumed = await p.db.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM event WHERE org='acme' AND plugin_type='agents:task-resumed'`;
	expect(resumed[0].n).toBe(0);
	// And the cold-start retry still completes normally.
	const done = await executeClaimed(
		client,
		{
			server: p.url,
			token,
			workRoot: await workRoot(),
			concurrency: 1,
			harnesses: { fake: FAKE },
		},
		c2.task,
	);
	expect(done.outcome).toBe("completed");
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	expect(
		view.items.filter(
			(i: { attempt: number; kind: string }) =>
				i.attempt === 2 && i.kind === "resumed_from",
		),
	).toHaveLength(0);
});

test("R3 lease expiry under needs_permission settles the parked approval as 'plane', and the retry replays the settled request", async () => {
	// Short lease: the parked node stops heartbeating and the lease lapses.
	const p = await plane(300);
	const { token, agentId } = await registerNodeAndPolicyAgent(p, {
		autoAllow: [],
	});
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "perm-park hold",
		maxAttempts: 3,
	});
	const client = new PlaneClient(p.url, token);
	const c1 = await claim(client);
	expect(c1.task.attempt).toBe(1);
	// The node parks: approval item flushed, permission reported, then dark.
	await client.call(`tasks/${c1.task.id}/items`, {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "approval",
				body: {
					request: {
						sessionId: "fake-1",
						toolCallId: "call-park",
						toolName: "deploy",
						title: "Run deploy",
						options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
						arguments: { target: "prod", force: true },
					},
					status: "pending",
				},
				occurredAt: new Date().toISOString(),
			},
		],
	});
	await client.call(`tasks/${c1.task.id}/permission`, {
		attempt: 1,
		request: {
			sessionId: "fake-1",
			toolCallId: "call-park",
			toolName: "deploy",
			title: "Run deploy",
			options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
		},
	});
	expect((await p.op("GET", `tasks/${t.body.id}`)).body.task.status).toBe(
		"needs_permission",
	);
	// The lease lapses; the next claim reaps it first.
	await new Promise((r) => setTimeout(r, 450));
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	// The parked approval was settled by the PLANE (Paseo #8453 P2): the
	// audit trail never shows a request still awaiting an answer.
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	const settled = view.items.find(
		(i: { kind: string }) => i.kind === "approval",
	);
	expect(settled.body.status).toBe("cancelled");
	expect(settled.body.decidedBy).toBe("plane");
	expect(settled.body.decidedAt).toBeTruthy();
	// The requeue itself is plane-attributed.
	const [requeue] = await p.db.sql<{ actor: string }[]>`
    SELECT actor FROM event WHERE org='acme' AND plugin_type='agents:task-requeued'`;
	expect(requeue.actor).toBe("plane");
	// The retry carries the settled request — the resumed session sees the
	// operator never answered, instead of re-asking blind.
	const resume = c2.task.resume;
	expect(resume?.fromAttempt).toBe(1);
	const replayedApproval = resume?.items.find((i) => i.kind === "approval");
	const replayedBody = replayedApproval?.body as
		| { status: string; decidedBy: string }
		| undefined;
	expect(replayedBody?.status).toBe("cancelled");
	expect(replayedBody?.decidedBy).toBe("plane");
});

test("R4 chained lease expiries keep the whole chain's context: attempt 3 replays attempt 1's tool_call, and no digest ever nests into a transcript", async () => {
	// Rework defects 1+2 (NEVR-416): a second consecutive lease expiry must
	// not lose the first attempt's context. Short lease (R3's pattern) —
	// attempt 2 runs on the REAL node seam, then the node dies before
	// reporting; the lease lapses and the next claim reaps it.
	const p = await plane(300);
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "chain work",
		maxAttempts: 3,
	});
	// Attempt 1 (hand-driven, R1's pattern): streams a distinctive tool_call,
	// then dies of lease expiry.
	const c1 = await claim(client);
	expect(c1.task.attempt).toBe(1);
	const at = new Date().toISOString();
	await client.call(`tasks/${c1.task.id}/start`, {
		attempt: 1,
		nativeSessionId: "sess-r4a",
	});
	await client.call(`tasks/${c1.task.id}/items`, {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "message",
				body: {
					role: "user",
					content: [{ type: "text", text: "chain work" }],
				},
				occurredAt: at,
			},
			{
				seq: 1,
				kind: "tool_call",
				body: {
					call_id: "call-prepare-a1",
					title: "Prepare",
					kind: "execute",
					status: "pending",
					input: { command: "prepare attempt one" },
					locations: [],
				},
				occurredAt: at,
			},
		],
	});
	await client.call(`tasks/${c1.task.id}/finish`, {
		attempt: 1,
		outcome: "failed",
		failureCode: "platform.lease_expired",
		failureMessage: "node went dark",
	});

	// Attempt 2: the REAL node seam. The seeded session streams its own
	// tool_call and the harness even finishes its turn — but the node dies
	// before reporting, exactly a runtime killed under a running agent.
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	expect(c2.task.resume?.fromAttempt).toBe(1);
	const cfg = {
		server: p.url,
		token,
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses: { fake: FAKE },
	};
	const outcome = await runTask(c2.task, FAKE, {
		workdir: join(cfg.workRoot, "acme", "builder", c2.task.id),
		heartbeatMs: 1000,
		onStart: async (nativeSessionId) => {
			await client.call(`tasks/${c2.task.id}/start`, {
				attempt: 2,
				nativeSessionId,
			});
		},
		onItems: async (items) => {
			await client.call(`tasks/${c2.task.id}/items`, {
				attempt: 2,
				items,
			});
		},
		// The node never heartbeats the plane — the lease lapses on its own.
		heartbeat: async () => ({ cancelled: false }),
		onPermissionRequest: async () => {
			throw new Error("policy-less agent never parks");
		},
	});
	expect(outcome.outcome).toBe("completed"); // finished locally, never reported

	// Attempt 2's stored transcript: the seeded user message stayed
	// DIGEST-FREE (rework defect 1)…
	const mid = (await p.op("GET", `tasks/${t.body.id}`)).body;
	const second = mid.items.filter((i: { attempt: number }) => i.attempt === 2);
	const userItem = second.find(
		(i: { kind: string; body: { role?: string } }) =>
			i.kind === "message" && i.body.role === "user",
	);
	const userText = userItem.body.content[0].text as string;
	expect(userText).toContain("You are terse.");
	expect(userText).not.toContain("Prior attempt context");
	expect(userText.split("\n").pop()?.trim()).toBe("chain work");
	// …while the WIRE carried the digest: the harness saw it before the
	// imperative (the "chain" verb's seed report).
	const said = second.filter(
		(i: { kind: string; body: { role?: string } }) =>
			i.kind === "message" && i.body.role === "assistant",
	);
	expect(said.at(-1).body.content[0].text).toBe("seed:1:chain work");

	// The node went dark: the lease lapses, the next claim reaps attempt 2 as
	// platform.lease_expired and resumes the CHAIN.
	await new Promise((r) => setTimeout(r, 450));
	const c3 = await claim(client);
	expect(c3.task.attempt).toBe(3);
	const resume = c3.task.resume;
	expect(resume?.fromAttempt).toBe(2);
	expect(resume?.failureCode).toBe("platform.lease_expired");
	// THE CHAIN: attempt 1's tool_call rides attempt 3's replay as a REAL
	// item — not as text buried in a clipped nested digest.
	const items = resume?.items ?? [];
	const a1Call = items.find(
		(i) =>
			i.kind === "tool_call" &&
			(i.body as { call_id?: string }).call_id === "call-prepare-a1",
	);
	expect(a1Call).toBeDefined();
	const a2Call = items.find(
		(i) =>
			i.kind === "tool_call" &&
			(i.body as { call_id?: string }).call_id === "call-chain",
	);
	expect(a2Call).toBeDefined();
	const seam = items.findIndex((i) => i.kind === "resumed_from");
	expect(seam).toBeGreaterThanOrEqual(0);
	expect(items.indexOf(a1Call as (typeof items)[number])).toBeLessThan(seam);
	expect(seam).toBeLessThan(items.indexOf(a2Call as (typeof items)[number]));
	// The rendered digest carries attempt 1's content through the seam.
	const digest = renderResumeDigest(resume as NonNullable<typeof resume>);
	expect(digest).toContain(
		'[tool_call Prepare (call-prepare-a1)] {"command":"prepare attempt one"}',
	);
	expect(digest).toContain("[resumed from attempt 1]");
	// No nested digest ever rides the payload: user messages are
	// instructions + prompt only.
	for (const i of items) {
		if (i.kind === "message" && (i.body as { role?: string }).role === "user")
			expect(JSON.stringify(i.body)).not.toContain("Prior attempt context");
	}

	// Attempt 3 completes the chain end to end.
	const done = await executeClaimed(client, cfg, c3.task);
	expect(done.outcome).toBe("completed");
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	const third = view.items.filter((i: { attempt: number }) => i.attempt === 3);
	const marker = third.find((i: { kind: string }) => i.kind === "resumed_from");
	expect(marker.body).toMatchObject({
		resumedFromAttempt: 2,
		failureCode: "platform.lease_expired",
	});
	// The chain's digest (attempts 1+2) still rode attempt 3's wire.
	const said3 = third.filter(
		(i: { kind: string; body: { role?: string } }) =>
			i.kind === "message" && i.body.role === "assistant",
	);
	expect(said3.at(-1).body.content[0].text).toBe("seed:1:chain work");
});

// ── attempt continuity across the widened platform codes (NEVR-462) ─────────

test("NEVR-462 harness_exited after items resumes: the retry carries the transcript and the digest names the code", async () => {
	// Admission 1: process death under the agent (OOM, crash, wrapper
	// failure) can truncate the persisted stream but never corrupt it —
	// every item body is Schema-decoded at the ingest seam before insert.
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "exit work",
		maxAttempts: 3,
	});
	// Attempt 1: streams real items, then the harness dies and the node
	// reports platform.harness_exited.
	const c1 = await claim(client);
	expect(c1.task.attempt).toBe(1);
	const at = new Date().toISOString();
	await client.call(`tasks/${c1.task.id}/start`, {
		attempt: 1,
		nativeSessionId: "sess-462a",
	});
	await client.call(`tasks/${c1.task.id}/items`, {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "message",
				body: {
					role: "user",
					content: [{ type: "text", text: "exit work" }],
				},
				occurredAt: at,
			},
			{
				seq: 1,
				kind: "tool_call",
				body: {
					call_id: "call-462",
					title: "Prepare",
					kind: "execute",
					status: "pending",
					input: { command: "prepare before death" },
					locations: [],
				},
				occurredAt: at,
			},
		],
	});
	await client.call(`tasks/${c1.task.id}/finish`, {
		attempt: 1,
		outcome: "failed",
		failureCode: "platform.harness_exited",
		failureMessage: "child exited with code 137 (OOM)",
	});
	// A platform fault requeues for retry (isRetryable takes every
	// platform.*) — the retry must now RESUME, not cold-start.
	const mid = (await p.op("GET", `tasks/${t.body.id}`)).body;
	expect(mid.task.status).toBe("queued");
	expect(mid.task.failureCode).toBe("platform.harness_exited");
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	const resume = c2.task.resume;
	expect(resume?.fromAttempt).toBe(1);
	expect(resume?.failureCode).toBe("platform.harness_exited");
	const call = resume?.items.find(
		(i) =>
			i.kind === "tool_call" &&
			(i.body as { call_id?: string }).call_id === "call-462",
	);
	expect(call).toBeDefined();
	const digest = renderResumeDigest(resume as NonNullable<typeof resume>);
	expect(digest).toContain("platform.harness_exited");
	expect(digest).toContain(
		'[tool_call Prepare (call-462)] {"command":"prepare before death"}',
	);
});

test("NEVR-462 agent_error.* never replays: the finish is terminal, and a requeued agent_error row still cold-starts", async () => {
	// The exclusion law: the transcript may be the poison. An agent fault is
	// never retried; even when an operator pushes the failed row back to
	// queued (no public requeue API — the same write an operator surface
	// would make), the claim must seed a cold start.
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	const t = await p.op("POST", "tasks", {
		agentId,
		prompt: "poison work",
		maxAttempts: 3,
	});
	const c1 = await claim(client);
	expect(c1.task.attempt).toBe(1);
	const at = new Date().toISOString();
	await client.call(`tasks/${c1.task.id}/start`, {
		attempt: 1,
		nativeSessionId: "sess-462b",
	});
	await client.call(`tasks/${c1.task.id}/items`, {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "tool_call",
				body: {
					call_id: "call-462b",
					title: "Poison",
					kind: "execute",
					status: "pending",
					input: { command: "possibly the poison" },
					locations: [],
				},
				occurredAt: at,
			},
		],
	});
	await client.call(`tasks/${c1.task.id}/finish`, {
		attempt: 1,
		outcome: "failed",
		failureCode: "agent_error.max_tokens",
		failureMessage: "ran out of tokens",
	});
	// Agent faults are terminal — attempts left or not.
	const view = (await p.op("GET", `tasks/${t.body.id}`)).body;
	expect(view.task.status).toBe("failed");
	expect(view.task.failureCode).toBe("agent_error.max_tokens");
	// The operator unblock: failed → queued, failure_code still on the row.
	await p.db
		.sql`UPDATE agent_task SET status='queued', updated_at=now() WHERE id=${t.body.id}`;
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	expect(c2.task.resume).toBeUndefined();
});

test("NEVR-462 chained platform faults across the widened codes keep the chain: harness_unavailable then node_error replay attempt 1 into attempt 3", async () => {
	// Admissions 2+3. harness_unavailable's old premise ("the prior
	// transcript is empty. Replay adds nothing") is stale in the chain
	// world: attempt 1 DID run items before the harness failed to come up
	// for attempt 2's spawn — and without admission, a platform fault
	// consecutive to a resumed attempt (here node_error on attempt 2)
	// drops the chain. Attempts 2 and 3 are hand-driven (items + finish),
	// the same seam the node uses.
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	await p.op("POST", "tasks", {
		agentId,
		prompt: "chain across codes",
		maxAttempts: 3,
	});
	// Attempt 1: real work, then the harness never came up again.
	const c1 = await claim(client);
	expect(c1.task.attempt).toBe(1);
	const at = new Date().toISOString();
	await client.call(`tasks/${c1.task.id}/start`, {
		attempt: 1,
		nativeSessionId: "sess-462c1",
	});
	await client.call(`tasks/${c1.task.id}/items`, {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "message",
				body: {
					role: "user",
					content: [{ type: "text", text: "chain across codes" }],
				},
				occurredAt: at,
			},
			{
				seq: 1,
				kind: "tool_call",
				body: {
					call_id: "call-462a1",
					title: "Prepare",
					kind: "execute",
					status: "pending",
					input: { command: "attempt one work" },
					locations: [],
				},
				occurredAt: at,
			},
		],
	});
	await client.call(`tasks/${c1.task.id}/finish`, {
		attempt: 1,
		outcome: "failed",
		failureCode: "platform.harness_unavailable",
		failureMessage: "spawn ENOENT",
	});
	// Attempt 2 resumes from 1 — carrying attempt 1's items.
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	expect(c2.task.resume?.fromAttempt).toBe(1);
	expect(c2.task.resume?.failureCode).toBe("platform.harness_unavailable");
	const a1OnTwo = c2.task.resume?.items.find(
		(i) =>
			i.kind === "tool_call" &&
			(i.body as { call_id?: string }).call_id === "call-462a1",
	);
	expect(a1OnTwo).toBeDefined();
	// Attempt 2 runs: the resumed_from marker the node pushes as its first
	// item, plus fresh work — then the node itself faults.
	await client.call(`tasks/${c2.task.id}/start`, {
		attempt: 2,
		nativeSessionId: "sess-462c2",
	});
	await client.call(`tasks/${c2.task.id}/items`, {
		attempt: 2,
		items: [
			{
				seq: 0,
				kind: "resumed_from",
				body: {
					resumedFromAttempt: 1,
					failureCode: "platform.harness_unavailable",
					items: 2,
					omitted: 0,
				},
				occurredAt: at,
			},
			{
				seq: 1,
				kind: "tool_call",
				body: {
					call_id: "call-462b2",
					title: "Continue",
					kind: "execute",
					status: "pending",
					input: { command: "attempt two work" },
					locations: [],
				},
				occurredAt: at,
			},
		],
	});
	await client.call(`tasks/${c2.task.id}/finish`, {
		attempt: 2,
		outcome: "failed",
		failureCode: "platform.node_error",
		failureMessage: "node disk full while persisting",
	});
	// Attempt 3 resumes the CHAIN: attempt 1's work, the seam marker,
	// attempt 2's work — in order — named with the code that killed it.
	const c3 = await claim(client);
	expect(c3.task.attempt).toBe(3);
	const resume = c3.task.resume;
	expect(resume?.fromAttempt).toBe(2);
	expect(resume?.failureCode).toBe("platform.node_error");
	const items = resume?.items ?? [];
	const a1 = items.findIndex(
		(i) => (i.body as { call_id?: string }).call_id === "call-462a1",
	);
	const seam = items.findIndex((i) => i.kind === "resumed_from");
	const a2 = items.findIndex(
		(i) => (i.body as { call_id?: string }).call_id === "call-462b2",
	);
	expect(a1).toBeGreaterThanOrEqual(0);
	expect(a2).toBeGreaterThanOrEqual(0);
	expect(seam).toBeGreaterThanOrEqual(0);
	expect(a1).toBeLessThan(seam);
	expect(seam).toBeLessThan(a2);
	const digest = renderResumeDigest(resume as NonNullable<typeof resume>);
	expect(digest).toContain("platform.node_error");
	expect(digest).toContain(
		'[tool_call Prepare (call-462a1)] {"command":"attempt one work"}',
	);
	expect(digest).toContain(
		'[tool_call Continue (call-462b2)] {"command":"attempt two work"}',
	);
});

test("NEVR-462 protocol_error stays held out: the retry is queued but cold-starts", async () => {
	// The hold: a harness violating the protocol mid-stream deserves one
	// real case as evidence before admission (the attribution race already
	// moves most exits to harness_exited). The retry still happens —
	// isRetryable takes every platform.* — it just replays nothing.
	const p = await plane();
	const { token, agentId } = await registerNodeAndAgent(p);
	const client = new PlaneClient(p.url, token);
	await p.op("POST", "tasks", {
		agentId,
		prompt: "protocol work",
		maxAttempts: 3,
	});
	const c1 = await claim(client);
	const at = new Date().toISOString();
	await client.call(`tasks/${c1.task.id}/start`, {
		attempt: 1,
		nativeSessionId: "sess-462d",
	});
	await client.call(`tasks/${c1.task.id}/items`, {
		attempt: 1,
		items: [
			{
				seq: 0,
				kind: "tool_call",
				body: {
					call_id: "call-462d",
					title: "Prepare",
					kind: "execute",
					status: "pending",
					input: { command: "work before the violation" },
					locations: [],
				},
				occurredAt: at,
			},
		],
	});
	await client.call(`tasks/${c1.task.id}/finish`, {
		attempt: 1,
		outcome: "failed",
		failureCode: "platform.protocol_error",
		failureMessage: "malformed session update",
	});
	const mid = (await p.op("GET", `tasks/${c1.task.id}`)).body;
	expect(mid.task.status).toBe("queued"); // retried…
	const c2 = await claim(client);
	expect(c2.task.attempt).toBe(2);
	expect(c2.task.resume).toBeUndefined(); // …but never resumes
});

// ── event-seq allocation (NEVR-565) ─────────────────────────────────────────

/** Seed the drift that causes the outage (NEVR-565): `event` rows ABOVE the
 * counter — exactly the state a partial restore, manual data fix, backfill,
 * or a future second writer leaves behind. INSERT is the only path tests
 * need (UPDATE/DELETE on event is revoked); the store's own writers cannot
 * produce this state, which is the point. */
async function seedDriftAboveCounter(
	sql: Sql,
	org: string,
	from: number,
	to: number,
) {
	for (let seq = from; seq <= to; seq++) {
		await sql`INSERT INTO event(org,seq,plugin_type,actor,payload,schema_version,txid)
			VALUES (${org}, ${seq}, 'agents:drift-seed', 'operator', ${sql.json({ seeded: seq })}, 1,
			pg_current_xact_id()::text::bigint)`;
	}
}

/** Instrumented `sql` for store-path tests (NEVR-565): records every statement
 * (template text, parameters elided) and every `sql.begin` attempt, with an
 * optional hook that runs just before begin #n — how the tests force the one
 * race a drifted counter alone cannot produce deterministically (a concurrent
 * writer taking the seq the retry will allocate). */
function instrumentSql(
	base: Sql,
	beforeBegin?: (attempt: number) => Promise<void>,
) {
	const statements: string[] = [];
	const begins: number[] = [];
	const wrap = (tag: unknown): Sql => {
		const call = (strings: TemplateStringsArray, ...values: unknown[]) => {
			statements.push(strings.join("⟨?⟩"));
			return (tag as (...a: unknown[]) => unknown)(strings, ...values);
		};
		// biome-ignore lint/suspicious/noExplicitAny: proxying the postgres tag
		return new Proxy(call as any, {
			get: (_t, prop) => {
				if (prop === "begin")
					return (body: (tx: TransactionSql) => Promise<unknown>) =>
						base.begin(async (rawTx) => {
							const attempt = begins.push(begins.length + 1);
							await beforeBegin?.(attempt);
							return body(wrap(rawTx) as unknown as TransactionSql);
						});
				const value = Reflect.get(tag as object, prop);
				return typeof value === "function"
					? (value as (...a: unknown[]) => unknown).bind(tag)
					: value;
			},
		}) as Sql;
	};
	return { sql: wrap(base), statements, begins };
}

test("NEVR-565 E1 a counter drifted below MAX(event.seq) heals on collision: the next append recovers, seq > MAX, no duplicate PK", async () => {
	const p = await plane();
	await registerNodeAndAgent(p);
	// Three events so far (node-registered, node-hello, agent-created): the
	// counter sits at 3. Drift: rows 4..6 exist above it. Pre-fix this is the
	// permanent outage — every append collides on the taken seqs, the rollback
	// un-bumps the counter, and the next append is handed the same seqs again.
	await seedDriftAboveCounter(p.db.sql, "acme", 4, 6);
	const n = await p.op("POST", "nodes", { name: "healed" });
	expect(n.status).toBe(201);
	const events = await p.db.sql<{ seq: string; plugin_type: string }[]>`
		SELECT seq::text, plugin_type FROM event WHERE org='acme' ORDER BY seq`;
	// The INSERT succeeded at a seq strictly above the seeded MAX — the PK
	// guarantees no duplicate landed, and the counter now agrees with it.
	const last = events.at(-1);
	expect(last?.plugin_type).toBe("agents:node-registered");
	expect(Number(last?.seq)).toBe(7); // healed to MAX=6, then allocated 7
	const [counter] = await p.db.sql<{ seq: string }[]>`
		SELECT seq::text FROM org_event_counter WHERE org='acme'`;
	expect(Number(counter.seq)).toBe(7);
	// The next append stays healthy — the heal was once, not a new regime.
	const again = await p.op("POST", "nodes", { name: "healed-2" });
	expect(again.status).toBe(201);
	const seqs = (
		await p.db.sql<{ seq: string }[]>`
			SELECT seq::text FROM event WHERE org='acme' ORDER BY seq`
	).map((r) => Number(r.seq));
	expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

test("NEVR-565 E2 a second consecutive collision after heal-and-retry surfaces a typed AgentsError, never a loop", async () => {
	const p = await plane();
	await registerNodeAndAgent(p);
	await seedDriftAboveCounter(p.db.sql, "acme", 4, 5); // counter 3, MAX 5
	// Deterministic stand-in for the concurrent writer that takes the seq the
	// retry will allocate: occupy MAX+1 = 6 just before begin #2 (the retry).
	const { sql, statements, begins } = instrumentSql(
		p.db.sql,
		async (attempt) => {
			if (attempt === 2)
				await p.db
					.sql`INSERT INTO event(org,seq,plugin_type,actor,payload,schema_version,txid)
				VALUES ('acme', 6, 'agents:race-writer', 'operator', ${p.db.sql.json({ taken: true })}, 1,
				pg_current_xact_id()::text::bigint)`;
		},
	);
	const store = new AgentStore(sql);
	await expect(
		Effect.runPromise(store.createNode("acme", "operator", "looped")),
	).rejects.toMatchObject({
		_tag: "Conflict",
		message: expect.stringContaining("heal"),
	});
	// Exactly one heal-and-retry: begin #1 collided, begin #2 collided, and
	// there is no begin #3 — the loop bound is structural, not temporal.
	expect(begins).toHaveLength(2);
	// One heal statement ran, outside any begin (own committed transaction).
	expect(
		statements.filter((s) => s.includes("UPDATE org_event_counter c")),
	).toHaveLength(1);
	// Neither failed attempt left partial state behind: both rolled back.
	const rows = await p.db.sql<{ n: number }[]>`
		SELECT count(*)::int AS n FROM agent_node WHERE org='acme' AND name='looped'`;
	expect(rows[0].n).toBe(0);
});

test("NEVR-565 E3 healthy path unchanged: a non-colliding append performs exactly today's statements — no heal, no extra reads", async () => {
	const p = await plane();
	const { sql, statements, begins } = instrumentSql(p.db.sql);
	const store = new AgentStore(sql);
	await Effect.runPromise(store.createNode("acme", "operator", "plain"));
	expect(begins).toHaveLength(1); // one transaction, no retry
	// The exact pre-NEVR-565 statement list: dup-check SELECT, node INSERT,
	// counter INSERT, counter bump, txid SELECT, event INSERT. Any new read,
	// eager reconcile, or heal on the hot path shows up here.
	expect(statements).toEqual([
		"SELECT 1 FROM agent_node WHERE org=⟨?⟩ AND name=⟨?⟩",
		"INSERT INTO agent_node(id,org,name,token_hash,created_by)\n        VALUES (⟨?⟩,⟨?⟩,⟨?⟩,⟨?⟩,⟨?⟩) RETURNING *",
		"INSERT INTO org_event_counter(org) VALUES (⟨?⟩) ON CONFLICT DO NOTHING",
		"UPDATE org_event_counter SET seq=seq+⟨?⟩ WHERE org=⟨?⟩ RETURNING seq::text",
		"SELECT pg_current_xact_id()::text AS txid",
		"INSERT INTO event(org,seq,plugin_type,actor,payload,schema_version,txid)\n      VALUES (⟨?⟩,⟨?⟩,⟨?⟩,⟨?⟩,⟨?⟩,1,⟨?⟩)",
	]);
});

test("NEVR-565 E4 the allocation law is pinned in store.ts, naming the second allocation site", () => {
	const src = readFileSync(
		join(process.cwd(), "packages/agents/src/store.ts"),
		"utf8",
	);
	expect(src).toContain(
		"must heal on collision, or one drift becomes a permanent write outage",
	);
	expect(src).toContain("packages/domain/src/index.ts:128");
});
