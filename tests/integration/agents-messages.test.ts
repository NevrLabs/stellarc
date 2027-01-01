import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { executeClaimed, PlaneClient } from "../../apps/stellarc-node/src/main";
import {
	agentsHttp,
	staticOperatorAuth,
} from "../../packages/agents/src/index";
import type { TaskDescriptor } from "../../packages/agents/src/protocol";
import { migrate, runMigration } from "../../packages/db/src/migrate";
import { disposablePostgres } from "../helpers/postgres";

/** A task is a conversation: people write to its agent again, whatever ended
 * the last attempt, and put it away when they are done. */

const OPERATOR = "test-operator-token";
const resources: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (resources.length > 0) await resources.pop()?.();
});

async function plane({ load = false, policy = false, leaseMs = 3000 } = {}) {
	const db = await disposablePostgres();
	resources.push(db.close);
	await migrate(db.sql);
	let started = 0;
	const begin = () => {
		started = Date.now();
		return agentsHttp(db.sql, {
			operatorAuth: staticOperatorAuth(OPERATOR),
			leaseMs,
		});
	};
	let agents = begin();
	/** While set, no transcript arrives, or only after so many milliseconds. */
	const net = { loseItems: false, slowItems: 0 };
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 60,
		fetch: async (r) => {
			if (r.url.endsWith("/items")) {
				if (net.loseItems) return new Response(null, { status: 502 });
				if (net.slowItems) await Bun.sleep(net.slowItems);
				if (r.signal.aborted) return new Response(null, { status: 499 });
			}
			return agents.handler(r);
		},
	});
	resources.push(async () => {
		server.stop(true);
		await agents.dispose();
	});
	const workRoot = await mkdtemp(join(tmpdir(), "stellarc-messages-"));
	resources.push(() => rm(workRoot, { recursive: true, force: true }));
	const op = async (path: string, body?: unknown) => {
		const res = await fetch(`${server.url.origin}/orgs/acme/v1/${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: { authorization: `Bearer ${OPERATOR}` },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		// biome-ignore lint/suspicious/noExplicitAny: test JSON
		return { status: res.status, body: (await res.json()) as any };
	};
	const machine = async (name: string) => {
		const { token, node } = (await op("nodes", { name })).body;
		const client = new PlaneClient(server.url.origin, token);
		await client.call("hello", { version: "t", harnesses: ["fake"] });
		const claim = async () =>
			(await client.call<{ task: TaskDescriptor }>("claim", {}))?.task;
		const run = (task: TaskDescriptor) =>
			executeClaimed(
				client,
				{
					server: server.url.origin,
					token,
					workRoot,
					concurrency: 1,
					harnesses: {
						fake: {
							command: process.execPath,
							args: [join(process.cwd(), "tests/fixtures/fake-acp-agent.ts")],
							env: load ? { FAKE_LOAD: "1" } : {},
						},
					},
				},
				task,
			);
		/** The next attempt, from start to end. */
		const next = async () => {
			const task = await claim();
			if (!task) throw new Error("nothing to claim");
			await run(task);
			return task;
		};
		return { id: node.id as string, client, claim, run, next };
	};
	const box = await machine("box");
	const agent = await op("agents", {
		name: "builder",
		nodeId: box.id,
		harness: "fake",
		instructions: "You are terse.",
		...(policy ? { permissionPolicy: { autoAllow: [] } } : {}),
	});
	expect(agent.status).toBe(201);
	const start = async (prompt: string, maxAttempts = 3) => {
		const { id } = (
			await op("tasks", { agentId: agent.body.id, prompt, maxAttempts })
		).body;
		return {
			id: id as string,
			read: async () => (await op(`tasks/${id}`)).body,
			status: async () => (await op(`tasks/${id}`)).body.task.status,
			say: async (text: string, name?: string) => {
				const res = await op(`tasks/${id}/messages`, { text, id: name });
				expect(res.status).toBe(201);
				return res.body;
			},
			act: (action: string, body: object = {}) =>
				op(`tasks/${id}/${action}`, body),
			/** What the agent said in its last attempt. */
			heard: async () => {
				const { task, items } = (await op(`tasks/${id}`)).body;
				return items
					.filter(
						(i: { attempt: number; body: { role?: string } }) =>
							i.attempt === task.attempt && i.body.role === "assistant",
					)
					.map(
						(i: { body: { content: { text: string }[] } }) =>
							i.body.content[0].text,
					)
					.join("");
			},
		};
	};
	return {
		db,
		net,
		/** The plane stops, and a new one takes over. */
		restart: async () => {
			await agents.dispose();
			agents = begin();
		},
		/** Until the plane has been up for two leases: before that it ends none, and
		 * a test that a lease is held shows nothing. */
		settled: () =>
			Bun.sleep(Math.max(0, started + 2 * leaseMs + 100 - Date.now())),
		op,
		box,
		machine,
		agent: agent.body.id as string,
		start,
		workRoot,
	};
}

const until = async (check: () => Promise<unknown>) => {
	const end = Date.now() + 15_000;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timeout");
		await new Promise((r) => setTimeout(r, 50));
	}
};

test("a message goes on in the harness's own session: nothing is told twice, and the transcript has no repeats", async () => {
	const p = await plane({ load: true });
	const t = await p.start("echo one");
	await p.box.next();
	const { nativeSessionId } = (await t.read()).task;
	const sent = await t.say("prompts");
	expect(sent).toMatchObject({ status: "queued", attempt: 1 });

	const second = await p.box.next();
	expect(second).toMatchObject({
		attempt: 2,
		prompt: "prompts",
		resume: { fromAttempt: 1, failureCode: null, nativeSessionId },
	});
	const told = (await t.heard())
		.trim()
		.split("\n")
		.map((l: string) => JSON.parse(l));
	expect(told).toEqual(["You are terse.\n\n---\n\necho one", "prompts"]);
	const after = await t.read();
	expect(after.task).toMatchObject({ status: "completed", nativeSessionId });
	expect(JSON.stringify(after.items)).not.toContain("REPEATED");
	expect(
		after.messages.map((m: { text: string; attempt: number }) => [
			m.text,
			m.attempt,
		]),
	).toEqual([
		["echo one", 1],
		["prompts", 2],
	]);
	// Both attempts worked in one folder.
	expect(await readdir(join(p.workRoot, "acme", "builder"))).toEqual([t.id]);
});

test("a harness that cannot load its session, or has lost it, gets the conversation as text", async () => {
	for (const load of [false, true]) {
		const p = await plane({ load });
		const t = await p.start("echo blue");
		await p.box.next();
		if (load)
			await p.db
				.sql`UPDATE agent_task SET native_session_id='gone' WHERE id=${t.id}`;
		await t.say("prompts");
		await p.box.next();
		const [told, ...more] = (await t.heard())
			.trim()
			.split("\n")
			.map((l: string) => JSON.parse(l));
		expect(more).toEqual([]);
		expect(told).toMatch(/^You are terse\./);
		expect(told).toContain("## The conversation so far");
		expect(told).toContain("[assistant] Hello, blue");
		expect(told).toMatch(/\nprompts$/);
		// Nobody was cut off, and nobody should be told so.
		expect(told).not.toContain("interrupted");
		// And the third message still knows the first.
		await t.say("prompts");
		const third = await p.box.claim();
		expect(JSON.stringify(third?.resume?.items)).toContain("Hello, blue");
	}
});

test("messages sent while the agent works wait for it, and go out together", async () => {
	const p = await plane({ leaseMs: 1500 });
	const t = await p.start("echo one");
	await p.settled();
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	expect((await t.say("echo two")).status).toBe("claimed");
	await t.say("echo three");
	expect(await p.box.claim()).toBeUndefined();
	await p.box.run(first);
	// Not done: there is more to say.
	expect(await t.status()).toBe("queued");
	const second = await p.box.next();
	expect(second.prompt).toBe("echo two\n\necho three");
	expect(await t.status()).toBe("completed");
	expect(await p.box.claim()).toBeUndefined();
	expect(
		(await t.read()).messages.map((m: { attempt: number }) => m.attempt),
	).toEqual([1, 2, 2]);
});

test("after a cancel the next attempt waits until the machine says that the last one stopped", async () => {
	const p = await plane();
	const t = await p.start("hang");
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	const running = p.box.run(first);
	// The transcript shows that the agent got the first message.
	await until(async () => (await t.read()).items.length > 0);
	await t.say("echo waits");
	expect((await t.act("cancel")).body.status).toBe("cancelled");
	// What waited does not go on by itself: somebody just said stop.
	expect(await p.box.claim()).toBeUndefined();
	expect((await t.say("echo next")).status).toBe("queued");
	expect(await p.box.claim()).toBeUndefined();
	expect((await running).outcome).toBe("cancelled");
	expect(await t.status()).toBe("queued");
	const second = await p.box.next();
	expect(second.prompt).toBe("echo waits\n\necho next");
	expect(await t.status()).toBe("completed");
});

test("after a cancel a message that waited stays, also once the machine has stopped", async () => {
	const p = await plane();
	const t = await p.start("hang");
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	const running = p.box.run(first);
	await until(async () => (await t.status()) === "running");
	await t.say("echo waits");
	await t.act("cancel");
	await running;
	expect(await t.status()).toBe("cancelled");
	expect(await p.box.claim()).toBeUndefined();
});

test("a cancel before the agent got the message does not lose it, nor tell of work that never was", async () => {
	const p = await plane();
	const t = await p.start("echo one");
	const first = await p.box.claim();
	const attempt = first?.attempt;
	await p.box.client.call(`tasks/${t.id}/start`, { attempt });
	await t.act("cancel");
	await t.say("echo two");
	// For a machine that only knows this answer.
	expect(
		await p.box.client.call(`tasks/${t.id}/heartbeat`, { attempt }),
	).toEqual({ cancelled: true });
	await p.box.client.call(`tasks/${t.id}/finish`, {
		attempt,
		outcome: "cancelled",
	});
	const second = await p.box.claim();
	expect(second?.prompt).toBe("echo one\n\necho two");
	expect(second?.resume).toBeUndefined();
});

test("a machine that never says it stopped holds the next message no longer than its lease", async () => {
	const p = await plane({ leaseMs: 1500 });
	const t = await p.start("echo one");
	await p.settled();
	const first = await p.box.claim();
	await t.act("cancel");
	await t.say("echo two");
	expect(await p.box.claim()).toBeUndefined();
	await p.db
		.sql`UPDATE agent_task SET stopping_until=now() - interval '1 second' WHERE id=${t.id}`;
	const second = await p.box.claim();
	// The agent never got the first message, so it comes along.
	expect(second?.prompt).toBe("echo one\n\necho two");
	// The late machine cannot end the new attempt.
	await expect(
		p.box.client.call(`tasks/${t.id}/finish`, {
			attempt: first?.attempt,
			outcome: "cancelled",
		}),
	).rejects.toMatchObject({ status: 409 });
	expect(await t.status()).toBe("claimed");
});

test("after a denial a person can go on, once the machine has stopped", async () => {
	const p = await plane({ policy: true });
	const t = await p.start("perm-park");
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	const running = p.box.run(first);
	await until(async () => (await t.status()) === "needs_permission");
	// Putting it away would hide the question.
	const until1 = new Date(Date.now() + 60_000).toISOString();
	expect((await t.act("snooze", { until: until1 })).status).toBe(409);
	expect((await t.act("settle")).status).toBe(409);
	const { permissionRequestId: requestId } = (await t.read()).task;
	await t.act("permission", { requestId, decision: "deny" });
	await t.say("echo instead");
	expect(await p.box.claim()).toBeUndefined();
	await running;
	await p.box.next();
	expect(await t.status()).toBe("completed");
	expect(await t.heard()).toBe("Hello, instead");
});

test("a question that stays open for longer than a lease keeps its attempt", async () => {
	const p = await plane({ policy: true, leaseMs: 2000 });
	const t = await p.start("perm-park");
	await p.settled();
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	const running = p.box.run(first);
	await until(async () => (await t.status()) === "needs_permission");
	// Nobody answers for more than two leases.
	const answered = Date.now() + 4500;
	while (Date.now() < answered) {
		expect(await p.box.claim()).toBeUndefined();
		await Bun.sleep(50);
	}
	const { permissionRequestId: requestId } = (await t.read()).task;
	expect(
		(await t.act("permission", { requestId, decision: "grant" })).status,
	).toBe(200);
	expect((await running).outcome).toBe("completed");
	expect((await t.read()).task).toMatchObject({
		status: "completed",
		attempt: 1,
	});
});

test("a retry says the message again, and every message has its own tries", async () => {
	const p = await plane();
	const t = await p.start("crash", 2);
	expect((await p.box.next()).prompt).toBe("crash");
	expect((await p.box.next()).prompt).toBe("crash");
	expect(await t.status()).toBe("failed");
	await t.say("crash");
	// Nobody knows whether the agent saw the last one before it died.
	const third = await p.box.next();
	expect(third.prompt).toBe("crash\n\ncrash");
	expect(third.resume).toMatchObject({
		failureCode: "platform.harness_exited",
	});
	expect(third.resume?.nativeSessionId).toBeUndefined();
	expect(await t.status()).toBe("queued");
	await p.box.next();
	expect(await t.status()).toBe("failed");
	expect((await t.read()).task.attempt).toBe(4);

	// Also a message that joins a retry, or an attempt that then dies.
	await t.say("crash");
	await p.box.next();
	await t.say("crash");
	await p.box.next();
	expect(await t.status()).toBe("queued");
	const last = await p.box.claim();
	await t.say("echo saved");
	await p.settled();
	await p.db
		.sql`UPDATE agent_task SET lease_until=now() - interval '1 second' WHERE id=${t.id}`;
	expect((await p.box.next()).prompt).toMatch(/crash\n\necho saved$/);
	expect(last?.attempt).toBe(7);
	expect(await t.status()).toBe("completed");
});

test("a session that a fault cut off is not loaded later either", async () => {
	const p = await plane({ load: true });
	const t = await p.start("crash");
	await p.box.next();
	const second = await p.box.claim();
	expect(second?.resume?.nativeSessionId).toBeUndefined();
	await t.act("cancel");
	await p.box.client.call(`tasks/${t.id}/finish`, {
		attempt: 2,
		outcome: "cancelled",
	});
	await t.say("echo two");
	const third = await p.box.claim();
	expect(third?.resume).toMatchObject({ fromAttempt: 1, failureCode: null });
	expect(third?.resume?.nativeSessionId).toBeUndefined();
});

test("a task that an older server made during the upgrade still says its prompt", async () => {
	const p = await plane();
	for (const more of [false, true]) {
		const t = await p.start("echo one");
		await p.db.sql`DELETE FROM agent_task_message WHERE task_id=${t.id}`;
		if (more) await t.say("echo two");
		expect((await p.box.next()).prompt).toBe(
			more ? "echo one\n\necho two" : "echo one",
		);
		expect(await t.status()).toBe("completed");
	}
});

test("a cancel ends a run whose harness never answers the load", async () => {
	const p = await plane({ load: true });
	const t = await p.start("echo one");
	await p.box.next();
	await p.db
		.sql`UPDATE agent_task SET native_session_id='stuck' WHERE id=${t.id}`;
	await t.say("echo two");
	const second = await p.box.claim();
	if (!second) throw new Error("nothing to claim");
	const running = p.box.run(second);
	await t.act("cancel");
	expect((await running).outcome).toBe("cancelled");
	await t.say("echo three");
	expect((await p.box.claim())?.prompt).toBe("echo two\n\necho three");
});

test("a fault during a later message keeps the conversation before it", async () => {
	const p = await plane();
	const t = await p.start("echo blue");
	await p.box.next();
	await t.say("echo two");
	const occurredAt = new Date().toISOString();
	// The harness broke the protocol; then one died after it only said hello.
	for (const [attempt, failureCode] of [
		[2, "platform.protocol_error"],
		[3, "platform.harness_exited"],
	] as const) {
		expect((await p.box.claim())?.attempt).toBe(attempt);
		await p.box.client.call(`tasks/${t.id}/items`, {
			attempt,
			items: [{ seq: 0, kind: "harness_meta", body: {}, occurredAt }],
		});
		await p.box.client.call(`tasks/${t.id}/finish`, {
			attempt,
			outcome: "failed",
			failureCode,
		});
	}
	const last = await p.box.claim();
	expect(last).toMatchObject({
		prompt: "echo two",
		resume: { fromAttempt: 1 },
	});
	expect(JSON.stringify(last?.resume?.items)).toContain("Hello, blue");
});

test("a protocol error is left out also when another message waits", async () => {
	const p = await plane();
	const t = await p.start("echo blue");
	await p.box.next();
	await t.say("echo two");
	await p.box.claim();
	await t.say("echo three");
	await p.box.client.call(`tasks/${t.id}/items`, {
		attempt: 2,
		items: [
			{
				seq: 0,
				kind: "message",
				body: {
					role: "assistant",
					content: [{ type: "text", text: "BROKEN" }],
				},
				occurredAt: new Date().toISOString(),
			},
		],
	});
	await p.box.client.call(`tasks/${t.id}/finish`, {
		attempt: 2,
		outcome: "failed",
		failureCode: "platform.protocol_error",
	});
	const third = await p.box.claim();
	expect(third).toMatchObject({
		prompt: "echo two\n\necho three",
		resume: { fromAttempt: 1 },
	});
	const items = JSON.stringify(third?.resume?.items);
	expect(items).toContain("Hello, blue");
	expect(items).not.toContain("BROKEN");
});

test("a message sent again under its id changes nothing", async () => {
	const p = await plane();
	const t = await p.start("echo one");
	await p.box.next();
	const [a, b] = await Promise.all([
		t.say("echo two", "m1"),
		t.say("echo two", "m1"),
	]);
	expect(a).toEqual(b);
	expect((await p.box.next()).prompt).toBe("echo two");

	const log = async () => (await p.db.sql`SELECT 1 FROM event`).length;
	const until = new Date(Date.now() + 3_600_000).toISOString();
	for (const [action, body] of [
		["settle", {}],
		["snooze", { until }],
	] as const) {
		await t.act(action, body);
		const [before, events] = [await t.read(), await log()];
		expect(await t.say("echo two", "m1")).toEqual(before.task);
		expect(await t.read()).toEqual(before);
		expect(await log()).toBe(events);
	}
	expect(await p.box.claim()).toBeUndefined();

	// Under one id there is one text.
	const other = { text: "echo three", id: "m1" };
	expect((await t.act("messages", other)).status).toBe(409);
	expect((await t.read()).messages).toHaveLength(2);
	for (const id of ["", "x".repeat(129)])
		expect((await t.act("messages", { text: "hi", id })).status).toBe(400);
	// The same words without that id are a new message, and so are they in
	// another task.
	await t.say("echo two");
	await t.say("echo two", "m2");
	expect((await p.box.next()).prompt).toBe("echo two\n\necho two");
	const second = await p.start("echo one");
	await second.say("echo else", "m1");
	expect((await second.read()).messages).toHaveLength(2);
	// It was taken while the agent was still there.
	await p.db.sql`UPDATE agent SET archived_at=now()`;
	await t.say("echo two", "m2");
});

test("a cancelled prompt is never said twice in one session", async () => {
	for (const seen of [true, false]) {
		const p = await plane({ load: true });
		const t = await p.start("hang");
		const first = await p.box.claim();
		if (!first) throw new Error("nothing to claim");
		p.net.loseItems = !seen;
		const running = p.box.run(first);
		// The session keeps a file of what it was told.
		const folder = join(p.workRoot, "acme", "builder", t.id);
		await until(async () =>
			seen
				? (await t.read()).items.length > 0
				: (await readdir(folder).catch(() => [])).length > 0,
		);
		await t.act("cancel");
		await running;
		p.net.loseItems = false;
		await t.say("prompts");
		await p.box.next();
		const told = (await t.heard())
			.trim()
			.split("\n")
			.map((l: string) => JSON.parse(l));
		expect(told).toEqual(
			seen
				? ["You are terse.\n\n---\n\nhang", "prompts"]
				: ["You are terse.\n\n---\n\nhang\n\nprompts"],
		);
	}
});

test("work that is done is not given out again while its last upload hangs", async () => {
	const p = await plane();
	const t = await p.start("echo one");
	await p.settled();
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	// The lease is three seconds.
	p.net.slowItems = 4500;
	let running = true;
	const run = p.box.run(first).then(
		(f) => f.outcome as string,
		(e) => String(e),
	);
	void run.then(() => {
		running = false;
	});
	// The machine gives the upload up after a lease as well, just as the lease ends.
	// So that this is not left to chance, it ends a second earlier, unless renewed.
	await until(async () => (await t.status()) === "running");
	await p.db
		.sql`UPDATE agent_task SET lease_until=lease_until - interval '1 second' WHERE id=${t.id}`;
	const again: unknown[] = [];
	while (running) {
		const task = await p.box.claim();
		if (task) again.push(task.prompt);
		await Bun.sleep(50);
	}
	expect(again).toEqual([]);
	expect(await run).toBe("completed");
	expect((await t.read()).task).toMatchObject({
		status: "completed",
		attempt: 1,
	});
}, 60_000);

test("an upload that gets no answer does not hold up the next ones", async () => {
	const p = await plane({ policy: true });
	const t = await p.start("perm-park");
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	p.net.slowItems = 40_000;
	const running = p.box.run(first);
	// It uploads what it wants to do before it asks.
	await until(async () => (await t.status()) === "needs_permission");
	await t.act("cancel");
	expect((await running).outcome).toBe("cancelled");
}, 60_000);

test("a cancel before the next attempt does not bring back finished work", async () => {
	for (const parked of [false, true]) {
		const p = await plane({ load: true });
		const t = await p.start("spend");
		p.net.loseItems = true;
		await p.box.next();
		p.net.loseItems = false;
		const { nativeSessionId } = (await t.read()).task;
		if (parked)
			await p.op("budgets", {
				scope: "org",
				window: "daily",
				ceilingTokens: 1000,
			});
		await t.say("echo two");
		if (parked) expect(await p.box.claim()).toBeUndefined();
		expect(await t.status()).toBe(parked ? "budget_exhausted" : "queued");
		expect((await t.act("cancel")).status).toBe(200);
		expect(await t.status()).toBe("cancelled");
		await p.db.sql`UPDATE agent_budget SET archived_at=now()`;
		await t.say("echo three");
		expect(await p.box.claim()).toMatchObject({
			prompt: "echo two\n\necho three",
			resume: { nativeSessionId },
		});
	}
});

test("finished work that is cancelled while its last upload hangs does not come back", async () => {
	const p = await plane({ load: true });
	const t = await p.start("echo one");
	await p.settled();
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	p.net.slowItems = 40_000;
	const running = p.box.run(first);
	const folder = join(p.workRoot, "acme", "builder", t.id);
	await until(async () => (await readdir(folder).catch(() => [])).length > 0);
	// The agent has its prompt, and needs no time for it.
	await Bun.sleep(500);
	expect((await t.act("cancel")).body.status).toBe("cancelled");
	// The same second as above: only a heartbeat tells the machine of the cancel in time.
	await p.db
		.sql`UPDATE agent_task SET stopping_until=stopping_until - interval '1 second' WHERE id=${t.id}`;
	await t.say("echo two");
	const { nativeSessionId } = (await t.read()).task;
	let second: TaskDescriptor | undefined;
	await until(async () => {
		second = await p.box.claim();
		return second;
	});
	expect(second).toMatchObject({
		attempt: 2,
		prompt: "echo two",
		resume: { nativeSessionId },
	});
	expect((await running).outcome).toBe("completed");
	p.net.slowItems = 0;
	if (second) await p.box.run(second);
	expect(await p.box.claim()).toBeUndefined();
	expect((await t.read()).messages).toMatchObject([
		{ text: "echo one", attempt: 1 },
		{ text: "echo two", attempt: 2 },
	]);
}, 60_000);

test("an agent that ends its turn after the cancel had the message, and what it used counts", async () => {
	for (const how of ["end_turn", "refusal"]) {
		const p = await plane({ load: true });
		const t = await p.start(`hang ${how}`);
		const first = await p.box.claim();
		if (!first) throw new Error("nothing to claim");
		p.net.loseItems = true;
		const running = p.box.run(first);
		const folder = join(p.workRoot, "acme", "builder", t.id);
		await until(async () => (await readdir(folder).catch(() => [])).length > 0);
		await t.act("cancel");
		expect(await running).toMatchObject({
			outcome: "cancelled",
			stopReason: how,
		});
		const after = await t.read();
		expect(after.task).toMatchObject({
			status: "cancelled",
			stopReason: "cancelled",
			failureCode: null,
		});
		expect(after.usage).toMatchObject([{ attempt: 1, tokensTotal: 1500 }]);
		await t.say("echo two");
		expect((await p.box.claim())?.prompt, how).toBe("echo two");
	}
});

/** An attempt that has started, and of whose transcript nothing arrives. */
const silent = async (p: Awaited<ReturnType<typeof plane>>) => {
	const t = await p.start("echo one");
	const attempt = (await p.box.claim())?.attempt;
	const report = (body: object, path = "finish") =>
		p.box.client.call(`tasks/${t.id}/${path}`, { attempt, ...body });
	await report({ nativeSessionId: "old" }, "start");
	return {
		...t,
		report,
		cancel: async () => {
			expect((await t.act("cancel")).status).toBe(200);
			expect(await t.status()).toBe("cancelled");
		},
		/** The machine was given time to say that it stopped, and did not. */
		overdue: async () => {
			await p.settled();
			await p.db
				.sql`UPDATE agent_task SET stopping_until=now() - interval '1 second' WHERE id=${t.id}`;
		},
	};
};

for (const [name, body, again] of [
	["completed", { outcome: "completed" }, false],
	[
		"cancelled, turn ended",
		{ outcome: "cancelled", stopReason: "end_turn" },
		false,
	],
	[
		"cancelled, refused",
		{ outcome: "cancelled", stopReason: "refusal" },
		false,
	],
	["cancelled", { outcome: "cancelled", stopReason: "cancelled" }, true],
	["cancelled, by an older machine", { outcome: "cancelled" }, true],
	[
		"failed",
		{ outcome: "failed", failureCode: "platform.harness_exited" },
		true,
	],
	["nothing", null, true],
] as const)
	test(`after a cancel the machine reports ${name}: the message ${again ? "goes out again" : "was delivered"}`, async () => {
		const p = await plane({ leaseMs: 1500 });
		for (const order of ["report first", "message first", "cancelled twice"]) {
			const t = await silent(p);
			await t.cancel();
			// Nobody knows yet.
			expect((await t.read()).messages[0].attempt).toBe(1);
			const report = async () => {
				if (!body) return t.overdue();
				await t.report(body);
				// The same report again.
				await t.report(body).catch((e) => expect(e.status).toBe(409));
			};
			if (order === "report first") await report();
			await t.say("echo two");
			if (order === "cancelled twice") {
				await t.cancel();
				await t.say("echo three");
			}
			if (order !== "report first") {
				expect(await p.box.claim(), order).toBeUndefined();
				await report();
			}
			const next = await p.box.claim();
			expect(next?.prompt, order).toBe(
				[
					...(again ? ["echo one"] : []),
					"echo two",
					...(order === "cancelled twice" ? ["echo three"] : []),
				].join("\n\n"),
			);
			expect(next?.resume?.nativeSessionId, order).toBe(
				again ? undefined : "old",
			);
			// Its tries count from here.
			const [{ tries_from }] = await p.db
				.sql`SELECT tries_from FROM agent_task WHERE id=${t.id}`;
			expect(tries_from).toBe(1);
			await p.box.client.call(`tasks/${t.id}/finish`, {
				attempt: 2,
				outcome: "completed",
			});
			expect(await t.status()).toBe("completed");
		}
	});

test("a cancelled attempt that nobody reported yet, and a budget that parks the task", async () => {
	for (const reported of [false, true]) {
		const p = await plane({ leaseMs: 1500 });
		const t = await silent(p);
		await t.report(
			{
				items: [
					{
						seq: 0,
						kind: "usage",
						body: { tokensTotal: 1500 },
						occurredAt: new Date().toISOString(),
					},
				],
			},
			"items",
		);
		await t.cancel();
		await t.say("echo two");
		await p.op("budgets", {
			scope: "org",
			window: "daily",
			ceilingTokens: 1000,
		});
		await t.overdue();
		expect(await p.box.claim()).toBeUndefined();
		expect(await t.status()).toBe("budget_exhausted");
		// Late, but before anybody had to guess.
		if (reported) await t.report({ outcome: "completed" });
		await p.db.sql`UPDATE agent_budget SET archived_at=now()`;
		expect((await p.box.claim())?.prompt).toBe(
			reported ? "echo two" : "echo one\n\necho two",
		);
	}
});

test("a cancelled attempt whose machine is revoked goes out again on the next one", async () => {
	const p = await plane({ leaseMs: 1500 });
	const t = await silent(p);
	await t.cancel();
	await t.say("echo two");
	const spare = await p.machine("spare");
	await p.op(`nodes/${p.box.id}/revoke`, {});
	await expect(t.report({ outcome: "completed" })).rejects.toMatchObject({
		status: 401,
	});
	await p.op(`agents/${p.agent}/move`, { nodeId: spare.id });
	expect(await spare.claim()).toBeUndefined();
	await t.overdue();
	const next = await spare.claim();
	expect(next?.prompt).toBe("echo one\n\necho two");
	expect(next?.resume).toBeUndefined();
});

test("a denied attempt had its message, also when somebody cancels after it", async () => {
	for (const cancelled of [false, true])
		for (const reported of [false, true]) {
			const p = await plane({ leaseMs: 1500 });
			const t = await silent(p);
			await t.report(
				{
					request: {
						requestNo: 1,
						sessionId: "s",
						toolCallId: "c",
						toolName: null,
						title: null,
						options: [],
					},
				},
				"permission",
			);
			const decided = await t.act("permission", {
				requestId: "1.1",
				decision: "deny",
			});
			expect(decided.status).toBe(200);
			await t.say("echo two");
			if (cancelled) {
				await t.cancel();
				await t.say("echo three");
			}
			if (reported) await t.report({ outcome: "cancelled" });
			else await t.overdue();
			expect((await p.box.claim())?.prompt).toBe(
				cancelled ? "echo two\n\necho three" : "echo two",
			);
		}
});

test("a cancel while a task waits for its retry loses no message", async () => {
	for (const parked of [false, true]) {
		const p = await plane({ leaseMs: 1500 });
		const t = await p.start("echo one");
		await p.box.next();
		await t.say("echo two");
		await p.box.claim();
		await p.settled();
		await p.db
			.sql`UPDATE agent_task SET lease_until=now() - interval '1 second' WHERE id=${t.id}`;
		// Another machine's claim only finds that the lease ran out.
		expect(await (await p.machine("other")).claim()).toBeUndefined();
		expect(await t.status()).toBe("queued");
		if (parked)
			await p.db
				.sql`UPDATE agent_task SET status='budget_exhausted' WHERE id=${t.id}`;
		expect((await t.act("cancel")).status).toBe(200);
		expect(await t.status()).toBe("cancelled");
		await t.say("echo three");
		expect((await p.box.claim())?.prompt).toBe("echo two\n\necho three");
	}
});

test("after a denial a message that waited stays, and goes with the next one", async () => {
	const p = await plane({ policy: true });
	const t = await p.start("perm-park");
	const first = await p.box.claim();
	if (!first) throw new Error("nothing to claim");
	const running = p.box.run(first);
	await until(async () => (await t.status()) === "needs_permission");
	await t.say("echo waits");
	const { permissionRequestId: requestId } = (await t.read()).task;
	await t.act("permission", { requestId, decision: "deny" });
	await running;
	expect(await p.box.claim()).toBeUndefined();
	expect(await t.status()).toBe("failed");
	await t.say("echo next");
	expect((await p.box.claim())?.prompt).toBe("echo waits\n\necho next");
});

test("what an attempt used counts, once, also when a person has ended it", async () => {
	const p = await plane({ policy: true });
	for (const end of ["cancel", "cancel and write", "deny"]) {
		const t = await p.start("echo one");
		await p.box.claim();
		const report = (path: string, body: object) =>
			p.box.client.call(`tasks/${t.id}/${path}`, { attempt: 1, ...body });
		await report("start", {});
		if (end === "deny") {
			await report("permission", {
				request: {
					requestNo: 1,
					sessionId: "s",
					toolCallId: "c",
					toolName: null,
					title: null,
					options: [],
				},
			});
			await t.act("permission", { requestId: "1.1", decision: "deny" });
		} else await t.act("cancel");
		if (end === "cancel and write") await t.say("echo two");
		const finish = () =>
			report("finish", { outcome: "completed", usage: { tokensTotal: 1500 } });
		await finish();
		expect((await t.read()).usage, end).toMatchObject([
			{ attempt: 1, tokensTotal: 1500 },
		]);
		// The same report again: a later day must not count it again.
		await p.db
			.sql`UPDATE agent_task_usage SET occurred_at='2026-01-01' WHERE task_id=${t.id}`;
		await finish().catch(() => {});
		const [{ days, events }] = await p.db.sql`SELECT
			(SELECT count(*)::int FROM agent_task_usage WHERE task_id=${t.id} AND occurred_at='2026-01-01') AS days,
			(SELECT count(*)::int FROM event WHERE plugin_type='agents:usage_recorded' AND payload->>'taskId'=${t.id}) AS events`;
		expect([days, events], end).toEqual([1, 1]);
		await t.act("cancel");
	}
});

test("an old task that goes on is in the list again", async () => {
	const p = await plane();
	const t = await p.start("echo one");
	await p.box.next();
	await p.db
		.sql`INSERT INTO agent_task(id,org,agent_id,prompt,max_attempts,created_by)
		SELECT 'new_' || lpad(i::text, 3, '0'), 'acme', ${p.agent}, 'echo', 3, 'operator'
		FROM generate_series(1, 200) i`;
	const list = async (query = "") =>
		(await p.op(`tasks${query}`)).body.tasks.map((x: { id: string }) => x.id);
	// They are of one moment, so the id decides.
	const news = Array.from(
		{ length: 200 },
		(_, i) => `new_${String(200 - i).padStart(3, "0")}`,
	);
	expect(await list()).toEqual(news);
	await t.say("echo two");
	for (const query of ["", `?agentId=${p.agent}`])
		expect(await list(query)).toEqual([t.id, ...news.slice(0, 199)]);
});

test("a message to a task that waits for its budget goes out when that allows it", async () => {
	const p = await plane();
	const t = await p.start("spend");
	await p.box.next();
	const budget = await p.op("budgets", {
		scope: "org",
		window: "daily",
		ceilingTokens: 1000,
	});
	expect(budget.status).toBe(201);
	await t.say("echo two");
	expect(await p.box.claim()).toBeUndefined();
	expect(await t.status()).toBe("budget_exhausted");
	expect((await t.say("echo three")).status).toBe("budget_exhausted");
	await p.db.sql`UPDATE agent_budget SET archived_at=now()`;
	expect((await p.box.next()).prompt).toBe("echo two\n\necho three");
	expect(await t.status()).toBe("completed");
});

test("an attempt that dies before its first word does not lose the conversation", async () => {
	const p = await plane({ leaseMs: 1500 });
	const t = await p.start("echo blue");
	await p.box.next();
	await t.say("echo two");
	await p.box.claim();
	await p.settled();
	await p.db
		.sql`UPDATE agent_task SET lease_until=now() - interval '1 second' WHERE id=${t.id}`;
	const third = await p.box.claim();
	expect(third).toMatchObject({ attempt: 3, prompt: "echo two" });
	expect(third?.resume?.fromAttempt).toBe(1);
	expect(JSON.stringify(third?.resume?.items)).toContain("Hello, blue");
});

test("another machine gets the new message, and nothing that a revoked one wrote", async () => {
	const p = await plane();
	const t = await p.start("echo secret");
	await p.box.next();
	const spare = await p.machine("spare");
	await p.op(`nodes/${p.box.id}/revoke`, {});
	await t.say("prompts");
	await p.op(`agents/${p.agent}/move`, { nodeId: spare.id });
	const task = await spare.next();
	expect(task.resume).toBeUndefined();
	expect(await t.heard()).not.toContain("secret");
});

test("put away and brought back: only when it hides nothing, and a message always brings it back", async () => {
	const p = await plane();
	const t = await p.start("echo one");
	const soon = new Date(Date.now() + 3_600_000).toISOString();
	const never = "9999-12-31T23:59:59.000Z";
	// It still has something to do.
	expect((await t.act("settle")).status).toBe(409);
	expect((await t.act("snooze", { until: soon })).body.snoozedUntil).toBe(soon);
	await p.box.next();
	const { updatedAt } = (await t.read()).task;

	expect((await t.act("settle")).body).toMatchObject({
		snoozedUntil: null,
		snoozedAt: null,
		settledAt: expect.any(String),
		updatedAt,
	});
	expect((await t.act("snooze", { until: never })).body).toMatchObject({
		snoozedUntil: never,
		snoozedAt: expect.any(String),
		settledAt: null,
	});
	expect((await t.act("reopen")).body).toMatchObject({
		snoozedUntil: null,
		snoozedAt: null,
		settledAt: null,
	});
	for (const until of [
		new Date(0).toISOString(),
		"soon",
		"+012026-01-01T00:00:00Z",
	])
		expect((await t.act("snooze", { until })).status, until).toBe(400);

	await t.act("settle");
	expect(await t.say("echo two")).toMatchObject({
		status: "queued",
		settledAt: null,
	});
	await t.act("snooze", { until: soon });
	expect(await t.say("echo three")).toMatchObject({
		snoozedUntil: null,
		snoozedAt: null,
	});
	const log = await p.db.sql`SELECT plugin_type, actor, payload FROM event
		WHERE payload->>'id'=${t.id} AND plugin_type ~ 'settled|snoozed|reopened|message' ORDER BY seq`;
	expect(log.map((e) => e.plugin_type)).toEqual([
		"agents:task-snoozed",
		"agents:task-settled",
		"agents:task-snoozed",
		"agents:task-reopened",
		"agents:task-settled",
		"agents:task-message-sent",
		"agents:task-snoozed",
		"agents:task-message-sent",
	]);
	// Who did it, never what they wrote.
	expect(
		log.every((e) => e.actor && !JSON.stringify(e.payload).includes("two")),
	).toBe(true);
});

test("another org's task cannot be written to or put away", async () => {
	const p = await plane();
	const t = await p.start("echo one");
	await p.box.next();
	await p.db.sql`UPDATE agent_task SET org='globex' WHERE id=${t.id}`;
	for (const [action, body] of [
		["messages", { text: "hi" }],
		["settle", {}],
		["snooze", { until: "9999-01-01T00:00:00Z" }],
		["reopen", {}],
	] as const)
		expect((await t.act(action, body)).status, action).toBe(404);
	expect((await p.db.sql`SELECT 1 FROM agent_task_message`).length).toBe(1);
});

test("0016 gives the tasks that were there their first message", async () => {
	const p = await plane();
	const [ran, waits] = [await p.start("echo one"), await p.start("echo two")];
	await p.box.next();
	const stopped = await p.start("echo three");
	// Cancelled while it waited for its retry, after the agent had the prompt.
	const retried = await p.start("echo four");
	await p.db
		.sql`UPDATE agent_task SET status='cancelled', attempt=1, node_id=${p.box.id},
		failure_code='platform.lease_expired' WHERE id=${retried.id}`;
	await p.db
		.sql`INSERT INTO agent_task_item(org,task_id,attempt,seq,kind,body,occurred_at)
		VALUES ('acme',${retried.id},1,0,'message',${p.db.sql.json({ role: "user", content: [] })},now())`;
	await p.db
		.sql`UPDATE agent_task SET status='cancelled', attempt=1, native_session_id='old' WHERE id=${stopped.id}`;
	await p.db.sql.unsafe(`
		DELETE FROM stellarc_migration WHERE version='0016_task_messages';
		DROP TABLE agent_task_message;
		ALTER TABLE agent_task DROP COLUMN tries_from, DROP COLUMN stopping_until,
			DROP COLUMN snoozed_until, DROP COLUMN snoozed_at, DROP COLUMN settled_at`);
	await runMigration(p.db.sql);
	const first = async (t: typeof ran) => (await t.read()).messages[0];
	expect(await first(ran)).toMatchObject({ text: "echo one", attempt: 1 });
	expect(await first(waits)).toMatchObject({ text: "echo two", attempt: null });
	// Nothing shows that the agent got this one.
	expect((await first(stopped)).attempt).toBe(null);
	// But its session may have it all the same, and is not used again.
	expect((await stopped.read()).task.nativeSessionId).toBe(null);
	expect((await ran.read()).task.nativeSessionId).toMatch(/^fake-/);
	await p.box.next();
	expect(await waits.status()).toBe("completed");
	await retried.say("echo five");
	expect((await p.box.claim())?.prompt).toBe("echo four\n\necho five");
});

for (const cancelled of [false, true])
	test(`a report that waited for a plane that was away still counts${cancelled ? " after a cancel" : ""}`, async () => {
		const p = await plane({ leaseMs: 2000 });
		const t = await p.start("echo one");
		await p.box.claim();
		const report = (path: string, body: object = {}) =>
			p.box.client.call(`tasks/${t.id}/${path}`, { attempt: 1, ...body });
		await report("start");
		if (cancelled) {
			expect((await t.act("cancel")).status).toBe(200);
			expect(await t.status()).toBe("cancelled");
			await t.say("echo two");
		}
		// It was away for longer than the lease.
		const [left] = await p.db
			.sql`UPDATE agent_task SET lease_until=lease_until - interval '1 hour',
			stopping_until=stopping_until - interval '1 hour'
			RETURNING status, lease_until < now() AS lease, stopping_until < now() AS stopping`;
		expect(left).toEqual(
			cancelled
				? { status: "queued", lease: null, stopping: true }
				: { status: "running", lease: true, stopping: null },
		);
		await p.restart();
		expect(await p.box.claim()).toBeUndefined();
		// A try that hung as the plane went away is given up only after a lease.
		await Bun.sleep(2200);
		expect(await p.box.claim()).toBeUndefined();
		await report("finish", { outcome: "completed" });
		if (cancelled) expect((await p.box.claim())?.prompt).toBe("echo two");
		else
			expect((await t.read()).task).toMatchObject({
				status: "completed",
				attempt: 1,
			});
	});

for (const [what, lost] of [
	["the upload with the link failed", "upload"],
	["only what the harness said before it arrived", "later"],
	["only the transcript has the link", "event"],
] as const)
	test(`the conversation goes back to its first attempt when ${what}`, async () => {
		const p = await plane();
		const t = await p.start("echo blue");
		await p.box.next();
		await t.say("echo two");
		await p.box.next();
		if (lost === "event") {
			const { count } = await p.db
				.sql`DELETE FROM event WHERE plugin_type='agents:task-resumed'`;
			expect(count).toBe(1);
		} else {
			// The link and the user's message go out in one upload.
			if (lost === "later")
				await p.db
					.sql`UPDATE agent_task_item SET kind='harness_meta', body='{}' WHERE attempt=2 AND seq=0`;
			const { count } = await p.db
				.sql`DELETE FROM agent_task_item WHERE attempt=2 AND (kind='resumed_from' OR body->>'role'='user')`;
			expect(count).toBe(lost === "later" ? 1 : 2);
		}
		await t.say("echo three");
		const third = await p.box.claim();
		expect(third?.resume?.fromAttempt).toBe(2);
		const heard = JSON.stringify(third?.resume?.items);
		expect(heard).toContain("Hello, blue");
		expect(heard).toContain("Hello, two");
	});

test("an attempt that began fresh and has its transcript is not looked up in the log", async () => {
	const p = await plane();
	const t = await p.start("echo blue");
	await p.box.next();
	const spare = await p.machine("spare");
	await p.op(`nodes/${p.box.id}/revoke`, {});
	await p.op(`agents/${p.agent}/move`, { nodeId: spare.id });
	await t.say("echo two");
	expect((await spare.next()).resume).toBeUndefined();
	// A wrong link: whoever looks follows it.
	const { count } = await p.db
		.sql`UPDATE event SET plugin_type='agents:task-resumed', payload=payload || '{"resumedFromAttempt":1}'
			WHERE plugin_type='agents:task-claimed' AND payload->>'attempt'='2'`;
	expect(count).toBe(1);
	await t.say("echo three");
	const heard = JSON.stringify((await spare.claim())?.resume?.items);
	expect(heard).toContain("Hello, two");
	expect(heard).not.toContain("Hello, blue");
});
