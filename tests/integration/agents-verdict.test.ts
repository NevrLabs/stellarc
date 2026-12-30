import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { executeClaimed, PlaneClient } from "../../apps/stellarc-node/src/main";
import {
	agentsHttp,
	staticOperatorAuth,
} from "../../packages/agents/src/index";
import type { TaskDescriptor } from "../../packages/agents/src/protocol";
import { migrate } from "../../packages/db/src/migrate";
import { disposablePostgres } from "../helpers/postgres";

/** The operator's answer to a permission request reaches the node although any
 * heartbeat reply can be lost, and it answers that one request only. */

const OPERATOR = "test-operator-token";
const resources: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (resources.length > 0) await resources.pop()?.();
});

/** A plane, one machine and an agent that must ask for everything. */
async function plane() {
	const db = await disposablePostgres();
	resources.push(db.close);
	await migrate(db.sql);
	const agents = agentsHttp(db.sql, {
		operatorAuth: staticOperatorAuth(OPERATOR),
		leaseMs: 3000,
	});
	/** `lose`: how many replies that carry an answer still get lost on their
	 * way. The others are in `told`; `beats` counts all heartbeats.
	 * `loseAsked`: the same for the replies to a request. */
	const replies = { lose: 0, told: [] as string[], beats: 0, loseAsked: 0 };
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const res = await agents.handler(request);
			if (replies.loseAsked > 0 && /node.*permission$/.test(request.url)) {
				replies.loseAsked--;
				return new Response("proxy restarted", { status: 502 });
			}
			if (!request.url.endsWith("/heartbeat")) return res;
			replies.beats++;
			const { permission } = await res.clone().json();
			if (!permission) return res;
			if (replies.lose === 0) {
				replies.told.push(permission);
				return res;
			}
			replies.lose--;
			return new Response("proxy restarted", { status: 502 });
		},
	});
	resources.push(async () => {
		server.stop(true);
		await agents.dispose();
	});
	const url = server.url.origin;
	const call = async (path: string, token: string, body?: unknown) => {
		const res = await fetch(url + path, {
			method: body === undefined ? "GET" : "POST",
			headers: { authorization: `Bearer ${token}` },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		// biome-ignore lint/suspicious/noExplicitAny: test JSON
		return { status: res.status, body: (await res.json()) as any };
	};
	const op = (path: string, body?: unknown) =>
		call(`/orgs/acme/v1/${path}`, OPERATOR, body);

	const { token, node } = (await op("nodes", { name: "box" })).body;
	const client = new PlaneClient(url, token);
	await client.call("hello", { version: "t", harnesses: ["fake"] });
	const agent = await op("agents", {
		name: "careful",
		nodeId: node.id,
		harness: "fake",
		permissionPolicy: { autoAllow: [] },
	});
	expect(agent.status).toBe(201);

	/** A claimed task and what its operator and its machine can do with it. */
	const claimed = async (prompt = "go") => {
		const { id } = (await op("tasks", { agentId: agent.body.id, prompt })).body;
		const claim = await client.call<{ task: TaskDescriptor }>("claim", {});
		if (!claim || claim.task.id !== id)
			throw new Error("expected the new task");
		let attempt = 1;
		const send = (path: string, body: object) =>
			call(`/v1/node/tasks/${id}/${path}`, token, { attempt, ...body });
		const row = async () => (await op(`tasks/${id}`)).body;
		/** The operator's decision about one request; its status. */
		const answer = async (requestId: unknown, decision: "grant" | "deny") =>
			(await op(`tasks/${id}/permission`, { requestId, decision })).status;
		return {
			task: claim.task,
			row,
			answer,
			decide: async (decision: "grant" | "deny") => {
				const { permissionRequestId: requestId } = (await row()).task;
				const res = await op(`tasks/${id}/permission`, { requestId, decision });
				expect(res).toMatchObject({
					status: 200,
					body: { id, permissionRequestId: requestId, agentId: agent.body.id },
				});
			},
			/** The machine writes an approval into the transcript. */
			note: async (
				seq: number,
				requestNo: number | undefined,
				status: string,
			) =>
				expect(
					(
						await send("items", {
							items: [
								{
									seq,
									kind: "approval",
									body: { request: { requestNo }, status },
									occurredAt: "2026-01-01T00:00:00.000Z",
								},
							],
						})
					).status,
				).toBe(200),
			requests: async () =>
				(
					await db.sql`SELECT payload->'request'->>'requestId' AS id FROM event
						WHERE plugin_type='agents:task_permission_requested' AND payload->>'id'=${id}
						ORDER BY seq`
				).map((e) => e.id as string),
			cancel: () => op(`tasks/${id}/cancel`, {}),
			finish: async () =>
				expect((await send("finish", { outcome: "completed" })).status).toBe(
					200,
				),
			/** The machine lost its agent, and claims the task again. */
			retry: async () => {
				const outcome = {
					outcome: "failed",
					failureCode: "platform.harness_exited",
				};
				expect((await send("finish", outcome)).body.status).toBe("queued");
				const next = await client.call<{ task: TaskDescriptor }>("claim", {});
				expect(next?.task).toMatchObject({ id, attempt: 2 });
				attempt = 2;
			},
			/** `requestNo` left out: a node from before that field. */
			ask: async (requestNo?: number, status = 200) =>
				expect(
					(
						await send("permission", {
							request: {
								requestNo,
								sessionId: "s",
								toolCallId: "c",
								toolName: "deploy",
								title: null,
								options: [],
							},
						})
					).status,
				).toBe(status),
			/** `waiting` left out: a node from before that field. */
			beat: async (waiting?: boolean) => {
				const { status, body } = await send("heartbeat", { waiting });
				return status === 200 ? body : status;
			},
		};
	};
	/** The real node runs the task with the fake agent. */
	const run = async (task: TaskDescriptor) => {
		const workRoot = await mkdtemp(join(tmpdir(), "stellarc-verdict-"));
		resources.push(() => rm(workRoot, { recursive: true, force: true }));
		const fake = {
			command: process.execPath,
			args: [join(process.cwd(), "tests/fixtures/fake-acp-agent.ts")],
		};
		const config = { server: url, token, workRoot, concurrency: 1 };
		return executeClaimed(client, { ...config, harnesses: { fake } }, task);
	};
	/** The database as the server before 0012 left it, and then the new one. */
	const upgrade = async () => {
		await db.sql`DROP TABLE agent_task_message`;
		await db.sql`ALTER TABLE agent_task DROP COLUMN permission_request_no,
			DROP COLUMN tries_from, DROP COLUMN stopping_until,
			DROP COLUMN snoozed_until, DROP COLUMN snoozed_at, DROP COLUMN settled_at`;
		await db.sql`DELETE FROM stellarc_migration
			WHERE version IN ('0012_permission_request_id','0016_task_messages')`;
		await migrate(db.sql);
	};
	return { replies, claimed, run, upgrade };
}

const within = <T>(what: string, work: Promise<T>) =>
	Promise.race([
		work,
		new Promise<never>((_, reject) =>
			setTimeout(() => reject(new Error(`${what}: not within 12s`)), 12_000),
		),
	]);
const until = (what: string, seen: () => Promise<boolean>) =>
	within(
		what,
		(async () => {
			while (!(await seen())) await Bun.sleep(100);
		})(),
	);

const NOTHING = { cancelled: false };
const GRANTED = { cancelled: false, permission: "granted" };
const DENIED = { cancelled: false, permission: "denied" };

test("G1 a grant whose reply was lost comes with the next heartbeat", async () => {
	const p = await plane();
	const t = await p.claimed("perm-park please");
	const running = p.run(t.task);
	await until(
		"the request",
		async () => (await t.row()).task.status === "needs_permission",
	);
	p.replies.lose = 1;
	await t.decide("grant");
	const finish = await within("the run after the grant", running);
	expect(p.replies.lose).toBe(0);
	expect(finish.outcome).toBe("completed");
	const { task, items } = await t.row();
	expect(task).toMatchObject({ status: "completed", attempt: 1 });
	expect(JSON.stringify(items)).toContain("granted-and-ran");
});

test("G2 a denial whose reply was lost comes with the next heartbeat", async () => {
	const p = await plane();
	const t = await p.claimed("perm-park please");
	const running = p.run(t.task);
	await until(
		"the request",
		async () => (await t.row()).task.status === "needs_permission",
	);
	p.replies.lose = 1;
	await t.decide("deny");
	await within("the run after the denial", running);
	expect(p.replies.lose).toBe(0);
	// Not only that the task is over.
	expect(p.replies.told).toContain("denied");
	expect((await t.row()).task).toMatchObject({
		status: "failed",
		failureCode: "agent_error.permission_denied",
	});
});

test("G3 a grant that had to be repeated does not approve the next request", async () => {
	const p = await plane();
	const t = await p.claimed("perm-park twice");
	const running = p.run(t.task);
	const requests = async () => {
		const { task, items } = await t.row();
		const asked = items.filter(
			(i: { kind: string; body: { status: string } }) =>
				i.kind === "approval" && i.body.status === "pending",
		).length;
		return task.status === "needs_permission" ? asked : 0;
	};
	await until("the first request", async () => (await requests()) === 1);
	p.replies.lose = 2;
	await t.decide("grant");
	await until("the second request", async () => (await requests()) === 2);
	expect(p.replies.lose).toBe(0);
	// Nobody has answered this one.
	const before = p.replies.beats;
	await until("more heartbeats", async () => p.replies.beats > before + 2);
	expect((await t.row()).task).toMatchObject({
		status: "needs_permission",
		permissionDecision: null,
	});
	p.replies.lose = 1;
	await t.decide("grant");
	const finish = await within("the run after the second grant", running);
	expect(p.replies.lose).toBe(0);
	expect(finish.outcome).toBe("completed");
	expect(JSON.stringify((await t.row()).items)).toContain("picked:yes,yes");
});

test("G4 a waiting node is told until it has the answer, and never the answer to an earlier request", async () => {
	const p = await plane();
	const t = await p.claimed();
	await t.ask();
	expect(await t.beat(true)).toEqual(NOTHING);
	await t.decide("grant");
	// It left before the request was made and comes in only now.
	expect(await t.beat(false)).toEqual(NOTHING);
	// Answered, so a node that gave up on this request can make its next one.
	expect((await t.row()).task.status).toBe("running");
	for (let i = 0; i < 3; i++) expect(await t.beat(true)).toEqual(GRANTED);
	expect(await t.beat(false)).toEqual(NOTHING);

	await t.ask();
	for (let i = 0; i < 2; i++) expect(await t.beat(true)).toEqual(NOTHING);
	expect((await t.row()).task.status).toBe("needs_permission");
	await t.decide("deny");
	for (let i = 0; i < 2; i++) expect(await t.beat(true)).toEqual(DENIED);
	// It has the answer, or asked after this one left. The task is over, so the
	// node also stops the agent.
	expect(await t.beat(false)).toEqual({
		cancelled: true,
		permission: "denied",
	});
});

test("G5 a cancel replaces an answer that is still on its way", async () => {
	const p = await plane();
	for (const told of [false, true]) {
		const t = await p.claimed();
		await t.ask();
		await t.decide("grant");
		if (told) expect(await t.beat(true)).toEqual(GRANTED);
		expect((await t.cancel()).status).toBe(200);
		expect(await t.beat(true)).toEqual({ cancelled: true });
	}
});

test("G6 a node from before `waiting` is told once, as it expects", async () => {
	const p = await plane();
	const t = await p.claimed();
	await t.ask();
	await t.decide("grant");
	expect(await t.beat()).toEqual(GRANTED);
	expect(await t.beat()).toEqual(NOTHING);
	await t.ask();
	expect(await t.beat()).toEqual(NOTHING);
	await t.decide("deny");
	expect(await t.beat()).toEqual(DENIED);
	expect(await t.beat()).toBe(409);
});

test("G7 a decision counts only for the request it names", async () => {
	const p = await plane();
	const t = await p.claimed();
	// The second time from a node that does not name its requests.
	for (const [first, second] of [
		[1, 2],
		[undefined, undefined],
	]) {
		await t.ask(first);
		const seen = (await t.row()).task.permissionRequestId;
		expect(seen).toBe(`1.${first ?? 3}`);
		expect(await t.answer(seen, "grant")).toBe(200);
		expect(await t.beat(true)).toEqual(GRANTED);
		await t.ask(second);
		// A second person answers what they still see on their screen.
		for (const late of ["grant", "deny"] as const)
			expect(await t.answer(seen, late)).toBe(409);
		expect(await t.answer(undefined, "grant")).toBe(400);
		expect(await t.beat(true)).toEqual(NOTHING);
		expect((await t.row()).task).toMatchObject({
			status: "needs_permission",
			permissionDecision: null,
		});
		await t.decide("grant");
		expect(await t.beat(true)).toEqual(GRANTED);
	}
	expect(await t.requests()).toEqual(["1.1", "1.2", "1.3", "1.4"]);
});

test("G8 a request that is sent again is the same request, also once answered", async () => {
	const p = await plane();
	const t = await p.claimed();
	await t.ask(1);
	await t.ask(1);
	await t.decide("grant");
	await t.ask(1);
	expect(await t.beat(true)).toEqual(GRANTED);
	await t.ask(1);
	expect(await t.beat(true)).toEqual(GRANTED);
	await t.ask(2);
	await t.decide("deny");
	await t.ask(2);
	expect(await t.beat(true)).toEqual(DENIED);
	expect(await t.requests()).toEqual(["1.1", "1.2"]);
});

test("G10 a copy of an old request that arrives late changes nothing", async () => {
	const p = await plane();
	const t = await p.claimed();
	await t.ask(1);
	await t.decide("grant");
	expect(await t.beat(true)).toEqual(GRANTED);
	await t.ask(2);
	await t.ask(1);
	expect((await t.row()).task.permissionRequestId).toBe("1.2");
	await t.decide("grant");
	// The reply to this heartbeat is lost; the task runs again.
	expect(await t.beat(true)).toEqual(GRANTED);
	await t.ask(1);
	expect((await t.row()).task.status).toBe("running");
	expect(await t.beat(true)).toEqual(GRANTED);
	expect(await t.requests()).toEqual(["1.1", "1.2"]);
});

test("G11 a decision is final, also before the node has fetched it", async () => {
	const p = await plane();
	const t = await p.claimed();
	await t.ask(1);
	await t.decide("grant");
	for (const again of ["deny", "grant"] as const)
		expect(await t.answer("1.1", again)).toBe(409);
	expect(await t.beat(true)).toEqual(GRANTED);
});

test("G12 ending one request leaves the answers before it as they were", async () => {
	const p = await plane();
	// The last one from a node that does not name its requests.
	for (const [end, status, one, two] of [
		["deny", "denied", 1, 2],
		["cancel", "cancelled", 1, 2],
		["deny", "denied", undefined, undefined],
	] as const) {
		const t = await p.claimed();
		await t.note(0, one, "pending");
		await t.ask(one);
		await t.decide("grant");
		await t.beat(true);
		await t.note(1, one, "granted");
		await t.note(2, two, "pending");
		await t.ask(two);
		if (end === "deny") await t.decide("deny");
		else await t.cancel();
		expect(
			(await t.row()).items.map(
				(i: { body: { status: string } }) => i.body.status,
			),
		).toEqual(["pending", "granted", status]);
	}
});

test("G13 a transcript with gaps never gets a wrong answer", async () => {
	const p = await plane();
	const statuses = async (t: Awaited<ReturnType<typeof p.claimed>>) =>
		(await t.row()).items.map(
			(i: { body: { status: string } }) => i.body.status,
		);
	// The upload of the first answer was lost, and that of the second request.
	const t = await p.claimed();
	await t.note(0, 1, "pending");
	await t.ask(1);
	await t.decide("grant");
	await t.beat(true);
	await t.ask(2);
	await t.decide("deny");
	expect(await statuses(t)).toEqual(["pending"]);
	// The same, and the task is cancelled while the agent works.
	const u = await p.claimed();
	await u.note(0, 1, "pending");
	await u.ask(1);
	await u.decide("grant");
	await u.beat(true);
	await u.cancel();
	expect(await statuses(u)).toEqual(["pending"]);
	// Cancelled between the item and the request itself.
	const v = await p.claimed();
	await v.note(0, 1, "pending");
	await v.cancel();
	expect(await statuses(v)).toEqual(["cancelled"]);
	// The agent ended although nobody had answered.
	const w = await p.claimed();
	await w.note(0, 1, "pending");
	await w.ask(1);
	await w.finish();
	expect(await statuses(w)).toEqual(["cancelled"]);
	// The lost answer again, from a node that does not number its requests.
	const x = await p.claimed();
	await x.note(0, undefined, "pending");
	await x.ask();
	await x.decide("grant");
	await x.beat(true);
	await x.finish();
	expect(await statuses(x)).toEqual(["pending"]);
});

test("G14 a request that the machine gave up on does not block the next one", async () => {
	const p = await plane();
	const t = await p.claimed();
	for (const [decided, one, two] of [
		[false, 1, 2],
		[true, 3, 4],
	] as const) {
		await t.ask(one);
		if (decided) await t.decide("grant");
		await t.ask(two);
		expect(await t.answer(`1.${one}`, "grant")).toBe(409);
		expect(await t.beat(true)).toEqual(NOTHING);
		await t.decide("grant");
		expect(await t.beat(true)).toEqual(GRANTED);
	}
	// Without numbers nobody knows which of two is the newer one.
	await t.ask();
	await t.ask(undefined, 409);
	expect((await t.row()).task.permissionRequestId).toBe("1.5");
});

test("G15 a request that first arrives after a newer one changes nothing", async () => {
	const p = await plane();
	const t = await p.claimed();
	await t.ask(2);
	await t.ask(1);
	expect((await t.row()).task.permissionRequestId).toBe("1.2");
	expect(await t.answer("1.1", "grant")).toBe(409);
	expect(await t.beat(true)).toEqual(NOTHING);
	expect(await t.requests()).toEqual(["1.2"]);
});

test("G16 a decision about a failed attempt does not count for the next one", async () => {
	const p = await plane();
	const t = await p.claimed();
	await t.ask(1);
	await t.retry();
	expect((await t.row()).task.permissionRequestId).toBeNull();
	await t.ask(1);
	expect(await t.answer("1.1", "grant")).toBe(409);
	expect(await t.beat(true)).toEqual(NOTHING);
	expect(await t.answer("2.1", "grant")).toBe(200);
	expect(await t.beat(true)).toEqual(GRANTED);
});

test("G17 an attempt that is under way during the upgrade keeps its count", async () => {
	const p = await plane();
	const t = await p.claimed();
	await t.ask(1);
	await t.retry();
	for (const no of [1, 2]) {
		await t.ask(no);
		await t.decide("grant");
		await t.beat(true);
	}
	await t.ask(3);
	await p.upgrade();
	// A slow copy of the second one.
	await t.ask(2);
	expect((await t.row()).task.permissionRequestId).toBe("2.3");
	await t.decide("grant");
	expect(await t.beat(true)).toEqual(GRANTED);
	// Granted before the upgrade, and the upload of that answer was lost.
	const u = await p.claimed();
	await u.note(0, undefined, "pending");
	await u.ask();
	await u.decide("grant");
	await u.beat(true);
	await p.upgrade();
	await u.finish();
	expect((await u.row()).items[0].body.status).toBe("pending");
});

test("G9 the agent gets its answer although the reply to its request was lost", async () => {
	const p = await plane();
	const t = await p.claimed("perm-park please");
	p.replies.loseAsked = 2;
	const running = p.run(t.task);
	await until("the repeated request", async () => p.replies.loseAsked === 0);
	await t.decide("grant");
	const finish = await within("the run after the grant", running);
	expect(finish.outcome).toBe("completed");
	expect(JSON.stringify((await t.row()).items)).toContain("granted-and-ran");
	expect(await t.requests()).toHaveLength(1);
});
