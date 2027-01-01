import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { constants, existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	open,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import {
	executeClaimed,
	loadConfig,
	type NodeConfig,
	PlaneClient,
	PlaneError,
	runNode,
} from "./main";
import { collectPushes, snapshotPushState } from "./pushes";
import { type RunHooks, runTask, TranscriptFolder } from "./runner";

/**
 * Behavioural gate for the stellarc-node daemon. The daemon itself uses no
 * Effect (the v4 migration changed nothing here), so this test is deliberately
 * self-contained: a plain Bun.serve fake plane and the fake ACP agent fixture.
 * Assertions read the plane wire types through unannotated locals so the file
 * typechecks against packages/agents' protocol whether or not that package's
 * own v4 port has landed (its schema types are in flux in parallel work).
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
			readonly args: ReadonlyArray<string>;
			readonly env: ReadonlyArray<{ name: string; value: string }>;
		}>,
		/** Null preserves the legacy allow-once permission behaviour. */
		permissionPolicy: null,
	},
};
const workRoot = () => mkdtemp(join(tmpdir(), "stellarc-node-test-"));
const text = (body: unknown) =>
	(body as { content: Array<{ text: string }> }).content[0].text;

describe("TranscriptFolder", () => {
	test("coalesces consecutive message/thought chunks into ordered items", () => {
		const f = new TranscriptFolder();
		f.userPrompt("hi");
		f.update({
			sessionUpdate: "agent_thought_chunk",
			content: { type: "text", text: "thinking" },
		} as acp.SessionUpdate);
		f.update({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "Hello, " },
		} as acp.SessionUpdate);
		f.update({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "world" },
		} as acp.SessionUpdate);
		const items = f.take(true);
		const kinds: string[] = items.map((i) => i.kind);
		expect(kinds).toEqual(["message", "thinking", "message"]);
		const msg = items[2].body as { role: string };
		expect(msg.role).toBe("assistant");
		expect(text(items[2].body)).toBe("Hello, world");
	});
});

describe("runTask (fake ACP agent)", () => {
	test("echo prompt completes end_turn and streams the assistant reply", async () => {
		const items: unknown[] = [];
		const out = await runTask(TASK, FAKE, {
			workdir: await workRoot(),
			heartbeatMs: 5_000,
			onStart: async () => {},
			onItems: async (batch) => {
				items.push(...batch);
			},
			heartbeat: async () => ({ cancelled: false }),
			onPermissionRequest: async () => {
				throw new Error("policy-less agent never parks");
			},
		});
		expect(out).toEqual({ outcome: "completed", stopReason: "end_turn" });
		const replies = items
			.map((i) => i as { kind: string; body: unknown })
			.filter((i) => i.kind === "message")
			.map((i) => i.body as { role: string })
			.filter((b) => b.role === "assistant");
		expect(replies).toHaveLength(1);
		expect(text(replies[0])).toBe("Hello, PONG");
	});

	test("refusal maps to agent_error.refusal", async () => {
		const out = await runTask({ ...TASK, prompt: "refuse" }, FAKE, {
			workdir: await workRoot(),
			heartbeatMs: 5_000,
			onStart: async () => {},
			onItems: async () => {},
			heartbeat: async () => ({ cancelled: false }),
			onPermissionRequest: async () => {
				throw new Error("policy-less agent never parks");
			},
		});
		const failureCode = out.failureCode as string | undefined;
		expect(out.outcome).toBe("failed");
		expect(failureCode).toBe("agent_error.refusal");
	});

	test("harness crash maps to platform.harness_exited", async () => {
		const out = await runTask({ ...TASK, prompt: "crash" }, FAKE, {
			workdir: await workRoot(),
			heartbeatMs: 5_000,
			onStart: async () => {},
			onItems: async () => {},
			heartbeat: async () => ({ cancelled: false }),
			onPermissionRequest: async () => {
				throw new Error("policy-less agent never parks");
			},
		});
		const failureCode = out.failureCode as string | undefined;
		expect(out.outcome).toBe("failed");
		expect(failureCode).toBe("platform.harness_exited");
	});

	test("cancelled heartbeat cancels a hanging agent", async () => {
		const out = await runTask({ ...TASK, prompt: "hang" }, FAKE, {
			workdir: await workRoot(),
			heartbeatMs: 300,
			onStart: async () => {},
			onItems: async () => {},
			heartbeat: async () => ({ cancelled: true }),
			onPermissionRequest: async () => {
				throw new Error("policy-less agent never parks");
			},
		});
		const outcome = out.outcome as string;
		const stopReason = out.stopReason as string | undefined;
		expect(outcome).toBe("cancelled");
		expect(stopReason).toBe("cancelled");
	});
});

test("a run cancelled before its prompt never gets it", async () => {
	const items: Array<{ body: unknown }> = [];
	const out = await runTask(TASK, FAKE, {
		workdir: await workRoot(),
		heartbeatMs: 50,
		onStart: () => Bun.sleep(400),
		onItems: async (batch) => {
			items.push(...batch);
		},
		heartbeat: async () => ({ cancelled: true }),
		onPermissionRequest: async () => {},
	});
	expect(out.outcome as string).toBe("cancelled");
	expect(JSON.stringify(items)).not.toContain("Hello, PONG");
});

describe("a harness that does not stop", () => {
	const hooks = {
		heartbeatMs: 50,
		graceMs: 300,
		onStart: async () => {},
		onPermissionRequest: async () => {},
	};
	const never = () => new Promise<void>(() => {});
	/** Cancels the run once `word` is in the transcript, by default the prompt. */
	const cancel = async (
		prompt: string,
		{ upload = async () => {}, word = "", graceMs = 300 } = {},
	) => {
		const workdir = await workRoot();
		const log: string[] = [];
		const sent = Promise.withResolvers<void>();
		let cancelled = false;
		const out: {
			outcome: string;
			stopReason?: string;
			usage?: { tokensTotal?: number };
		} = await Promise.race([
			runTask(
				{ ...TASK, prompt },
				{
					command: "sh",
					args: [
						"-c",
						'echo $$ > pid; exec "$0" "$@"',
						FAKE.command,
						...FAKE.args,
					],
				},
				{
					...hooks,
					graceMs,
					workdir,
					log: (m) => log.push(m),
					onItems: async (batch) => {
						if (!JSON.stringify(batch).includes(word)) return;
						cancelled = true;
						sent.resolve();
						await upload();
					},
					heartbeat: async () => ({ cancelled }),
				},
			),
			sent.promise
				.then(() => Bun.sleep(2_500))
				.then(() => ({ outcome: "still running" })),
		]);
		const pid = Number(await Bun.file(join(workdir, "pid")).text());
		let alive = true;
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			alive = false;
		}
		const lost = log.some((m) => m.includes("upload given up"));
		return {
			outcome: out.outcome,
			stopReason: out.stopReason,
			tokens: out.usage?.tokensTotal,
			alive,
			lost,
		};
	};
	const ended = {
		outcome: "cancelled",
		stopReason: "cancelled" as string | undefined,
		tokens: undefined as number | undefined,
		alive: false,
		lost: false,
	};

	test("it is ended when it ignores the cancel", async () => {
		expect(await cancel("deaf")).toEqual(ended);
	});

	test("it is ended when the last upload hangs", async () => {
		expect(await cancel("hang", { upload: never })).toEqual({
			...ended,
			lost: true,
		});
	});

	test("it gets its time to stop only once, also when the last upload hangs", async () => {
		expect(await cancel("deaf", { upload: never, graceMs: 1_500 })).toEqual({
			...ended,
			lost: true,
		});
	});

	test("a cancel ends the wait for the last upload of finished work", async () => {
		expect(await cancel("echo", { upload: never, word: "Hello" })).toEqual({
			...ended,
			outcome: "completed",
			stopReason: "end_turn",
			lost: true,
		});
	});

	test("what it used until the cancel is passed on", async () => {
		expect(await cancel("hang spend")).toEqual({ ...ended, tokens: 1500 });
	});

	for (const stopReason of ["end_turn", "refusal"])
		test(`a turn that ends with ${stopReason} after the cancel is reported so, as cancelled`, async () => {
			expect(await cancel(`hang ${stopReason}`)).toEqual({
				...ended,
				stopReason,
				tokens: 1500,
			});
		});

	// It says one thing at a time, so that the prompt goes out on its own.
	const slowly =
		'"$0" "$@" | while read -r l; do printf "%s\\n" "$l"; sleep 0.6; done';

	test("uploads that wait behind one that was given up are not sent", async () => {
		let uploads = 0;
		const late = Promise.withResolvers<void>();
		const out = await runTask(
			{ ...TASK, prompt: "prompts", leaseMs: 200 },
			{ command: "sh", args: ["-c", slowly, FAKE.command, ...FAKE.args] },
			{
				...hooks,
				workdir: await workRoot(),
				onItems: () => {
					uploads++;
					return late.promise;
				},
				heartbeat: async () => ({ cancelled: false }),
			},
		);
		expect(out.outcome as string).toBe("completed");
		late.resolve();
		await Bun.sleep(50);
		expect(uploads).toBe(1);
	});

	test("an upload that fails is logged also when more follow", async () => {
		const log: string[] = [];
		let uploads = 0;
		const out = await runTask(
			{ ...TASK, prompt: "prompts" },
			{ command: "sh", args: ["-c", slowly, FAKE.command, ...FAKE.args] },
			{
				...hooks,
				workdir: await workRoot(),
				log: (m) => log.push(m),
				onItems: async () => {
					if (++uploads === 1) throw new PlaneError(502, "");
				},
				heartbeat: async () => ({ cancelled: false }),
			},
		);
		expect(out.outcome as string).toBe("completed");
		expect(uploads).toBe(2);
		expect(log.filter((m) => m.includes("502"))).toHaveLength(1);
	});

	test("finished work stays finished when its transcript never arrives", async () => {
		const log: string[] = [];
		const run = runTask({ ...TASK, leaseMs: 500 }, FAKE, {
			...hooks,
			workdir: await workRoot(),
			log: (m) => log.push(m),
			onItems: never,
			heartbeat: async () => ({ cancelled: false }),
		});
		const out = await Promise.race([run, Bun.sleep(4_000)]);
		expect(out?.outcome as string).toBe("completed");
		expect(log).toContain("last upload given up");
	});

	test("a slow last upload loses nothing", async () => {
		let arrived = false;
		const out = await runTask(TASK, FAKE, {
			...hooks,
			workdir: await workRoot(),
			onItems: async () => {
				await Bun.sleep(1_500);
				arrived = true;
			},
			heartbeat: async () => ({ cancelled: false }),
		});
		expect(out.outcome as string).toBe("completed");
		expect(arrived).toBe(true);
	});
});

describe("which request an answer belongs to", () => {
	const nothing = { cancelled: false };
	const granted = { cancelled: false, permission: "granted" as const };
	const denied = { cancelled: false, permission: "denied" as const };
	/** The agent asks twice; `told` are the options it got as answers. */
	const askTwice = async (
		hooks: Pick<RunHooks, "heartbeat" | "onPermissionRequest"> &
			Partial<RunHooks>,
	) => {
		const workdir = await workRoot();
		const agent = { ...TASK.agent, permissionPolicy: { autoAllow: [] } };
		const out = await runTask(
			{ ...TASK, prompt: "perm-park twice", agent },
			{
				command: "sh",
				args: ["-c", 'tee heard | "$0" "$@"', FAKE.command, ...FAKE.args],
			},
			{
				workdir,
				heartbeatMs: 50,
				onStart: async () => {},
				onItems: async () => {},
				...hooks,
			},
		);
		const heard = await Bun.file(join(workdir, "heard")).text();
		return {
			outcome: out.outcome as string,
			told: [...heard.matchAll(/"optionId":"(\w+)"/g)].map((m) => m[1]),
		};
	};
	const says = (batch: unknown, status: string) =>
		JSON.stringify(batch).includes(`"status":"${status}"`);

	test("a late reply with the first grant does not approve the second request", async () => {
		let asked = 0;
		let beats = 0;
		const late = Promise.withResolvers<void>();
		const { told } = await askTwice({
			onPermissionRequest: async () => {
				asked++;
			},
			heartbeat: async (waiting) => {
				if (!waiting) return nothing;
				if (asked === 1) {
					if (beats++ === 0) await late.promise;
					return granted;
				}
				late.resolve();
				return beats++ < 8 ? nothing : denied;
			},
		});
		expect(told).toEqual(["yes", "no"]);
	});

	test("a grant that comes before the plane confirmed the second request does not approve it", async () => {
		let asked = 0;
		let confirming = false;
		const waited: boolean[] = [];
		const { told } = await askTwice({
			onPermissionRequest: async () => {
				if (++asked === 1) return;
				confirming = true;
				while (waited.length < 2) await Bun.sleep(10);
				confirming = false;
			},
			heartbeat: async (waiting) => {
				if (confirming) {
					waited.push(waiting);
					return granted;
				}
				if (!waiting) return nothing;
				return asked === 1 ? granted : denied;
			},
		});
		expect(told).toEqual(["yes", "no"]);
		expect(new Set(waited)).toEqual(new Set([false]));
	});

	test("a grant that arrives after the cancel approves nothing", async () => {
		let beats = 0;
		const late = Promise.withResolvers<void>();
		const arrived = Promise.withResolvers<void>();
		const { outcome, told } = await askTwice({
			onPermissionRequest: async () => {},
			// The agent gets no answer, so it cannot end, before the grant is here.
			onItems: async (batch) => {
				if (says(batch, "cancelled")) await arrived.promise;
			},
			heartbeat: async (waiting) => {
				if (!waiting) return nothing;
				if (beats++ === 0) {
					await late.promise;
					setTimeout(arrived.resolve, 0);
					return granted;
				}
				setTimeout(late.resolve, 0);
				return { cancelled: true };
			},
		});
		expect(outcome).toBe("cancelled");
		expect(told).toEqual(["no", "no"]);
	});

	test("a cancel that comes before the agent has heard of its grant wins", async () => {
		let recording = false;
		const cancelled = Promise.withResolvers<void>();
		const { outcome, told } = await askTwice({
			onPermissionRequest: async () => {},
			// The grant goes into the transcript first, and that takes a while.
			onItems: async (batch) => {
				if (!says(batch, "granted")) return;
				recording = true;
				await cancelled.promise;
			},
			heartbeat: async (waiting) => {
				if (!recording) return waiting ? granted : nothing;
				setTimeout(cancelled.resolve, 0);
				return { cancelled: true };
			},
		});
		expect(outcome).toBe("cancelled");
		expect(told).toEqual(["no", "no"]);
	});

	for (const [earlier, status, answer] of [
		[500, 409, "no"],
		[500, 502, "yes"],
		[409, 502, "no"],
	] as const)
		test(`a grant whose transcript gets a ${status} after a ${earlier} is answered with "${answer}"`, async () => {
			let asked = 0;
			const { told } = await askTwice({
				onPermissionRequest: async () => {
					asked++;
				},
				onItems: async (batch) => {
					if (says(batch, "pending")) throw new PlaneError(earlier, "");
					if (says(batch, "granted")) throw new PlaneError(status, "");
				},
				heartbeat: async (waiting) => {
					if (!waiting) return nothing;
					return asked === 1 ? granted : denied;
				},
			});
			expect(told).toEqual([answer, "no"]);
		});

	test("a request that gets no answer is sent again as the same one", async () => {
		const ids: unknown[] = [];
		const { told } = await askTwice({
			onPermissionRequest: async ({ requestNo }) => {
				if (ids.push(requestNo) === 1) throw new PlaneError(502, "");
				if (ids.length === 2) throw new DOMException("", "TimeoutError");
			},
			heartbeat: async (waiting) => (waiting ? granted : nothing),
		});
		expect(told).toEqual(["yes", "yes"]);
		expect(ids).toEqual([1, 1, 1, 2]);
	});

	test("a request that is refused is not sent again", async () => {
		const ids: unknown[] = [];
		const { told } = await askTwice({
			onPermissionRequest: async ({ requestNo }) => {
				ids.push(requestNo);
				throw new PlaneError(409, "");
			},
			heartbeat: async () => nothing,
		});
		expect(told).not.toContain("yes");
		expect(ids.length).toBeGreaterThan(0);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("a request that the plane can never take ends in an error", async () => {
		const ids: unknown[] = [];
		const { told } = await askTwice({
			onPermissionRequest: async ({ requestNo }) => {
				ids.push(requestNo);
				throw new PlaneError(500, "");
			},
			heartbeat: async () => nothing,
		});
		expect(told).not.toContain("yes");
		expect(ids.length).toBeGreaterThan(0);
		expect(ids.length).toBe(5 * new Set(ids).size);
	});

	test("a cancel does not wait for a request that hangs", async () => {
		let asked = false;
		const { outcome, told } = await askTwice({
			onPermissionRequest: () => {
				asked = true;
				return new Promise(() => {});
			},
			heartbeat: async () => ({ cancelled: asked }),
		});
		expect(outcome).toBe("cancelled");
		expect(told).toEqual(["no", "no"]);
	});

	test("a cancel ends the asking", async () => {
		let asked = 0;
		const { outcome, told } = await askTwice({
			onPermissionRequest: async () => {
				asked++;
				throw new PlaneError(502, "");
			},
			heartbeat: async () => ({ cancelled: asked > 1 }),
		});
		expect(outcome).toBe("cancelled");
		expect(told).toEqual(["no", "no"]);
	});
});

describe("node ↔ plane protocol (fake plane)", () => {
	// biome-ignore lint/suspicious/noExplicitAny: wire bodies in test doubles
	const calls: Array<{ path: string; body: any; at?: number }> = [];
	const claimQueue: (typeof TASK)[] = [];
	let heartbeatCancelled = false;
	let revoked = false;
	let lost = false;
	let slow = 0;
	/** The statuses that the next reports get; then they are taken. */
	let refuse: number[] = [];
	/** How long a report is on its way. */
	let delay = 0;
	/** How long the answer to a start takes. */
	let starting = 0;
	/** The answers to the next heartbeats; then they get the usual one. */
	let beats: Array<() => Response | Promise<Response>> = [];
	const failing = () => new Response("no", { status: 500 });
	let server: ReturnType<typeof Bun.serve>;
	let url = "";

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			idleTimeout: 45,
			async fetch(req) {
				const path = new URL(req.url).pathname.replace(/^\/v1\/node\//, "");
				const body = await req.json().catch(() => ({}));
				calls.push({ path, body, at: Date.now() });
				if (revoked && path !== "tasks/t1/start")
					return new Response("revoked", { status: 401 });
				switch (path) {
					case "hello":
						return Response.json({ ok: true });
					case "claim":
						return claimQueue.length > 0
							? Response.json({ task: claimQueue.shift() })
							: new Response(null, { status: 204 });
					case "tasks/t1/finish": {
						await Bun.sleep(delay);
						const status = refuse.shift();
						if (status) return new Response("no", { status });
						return Response.json({ ok: true });
					}
					case "tasks/t1/start":
						await Bun.sleep(starting);
						return Response.json({ ok: true });
					case "tasks/t1/items":
						return Response.json({ ok: true });
					case "tasks/t1/heartbeat": {
						const next = beats.shift();
						if (next) return next();
						await Bun.sleep(slow);
						calls.push({ path: "answered", body });
						if (lost) return new Response("not yours", { status: 409 });
						return Response.json({ cancelled: heartbeatCancelled });
					}
					default:
						return new Response("nope", { status: 404 });
				}
			},
		});
		url = server.url.origin;
	});
	afterAll(() => server.stop(true));

	const config = async (
		harnesses: NodeConfig["harnesses"],
	): Promise<NodeConfig> => ({
		server: url,
		token: "test-token",
		workRoot: await workRoot(),
		concurrency: 1,
		harnesses,
	});

	test("PlaneClient parses JSON, maps 204 to null, raises PlaneError", async () => {
		const plane = new PlaneClient(url, "test-token");
		expect(await plane.call<{ ok: boolean }>("hello", { v: 1 })).toEqual({
			ok: true,
		});
		expect(await plane.call("claim", { waitMs: 0 })).toBeNull();
		expect(plane.call("bogus", {})).rejects.toThrow("plane 404");
	});

	test("executeClaimed drives start/items/finish and reports completion", async () => {
		calls.length = 0;
		const finish = await executeClaimed(
			new PlaneClient(url, "test-token"),
			await config({ fake: FAKE }),
			TASK,
		);
		const outcome = finish.outcome as string;
		const stopReason = finish.stopReason as string | undefined;
		expect(finish.attempt).toBe(1);
		expect(outcome).toBe("completed");
		expect(stopReason).toBe("end_turn");
		const paths = calls.map((c) => c.path);
		expect(paths).toContain("tasks/t1/start");
		expect(paths).toContain("tasks/t1/items");
		expect(paths).toContain("tasks/t1/finish");
		const start = calls.find((c) => c.path === "tasks/t1/start");
		expect(String(start?.body.nativeSessionId).startsWith("fake-")).toBe(true);
	});

	test("cancelled heartbeat finishes the task as cancelled", async () => {
		calls.length = 0;
		heartbeatCancelled = true;
		try {
			const finish = await executeClaimed(
				new PlaneClient(url, "test-token"),
				await config({ fake: FAKE }),
				{ ...TASK, prompt: "hang", leaseMs: 1500 },
			);
			const outcome = finish.outcome as string;
			const stopReason = finish.stopReason as string | undefined;
			expect(outcome).toBe("cancelled");
			expect(stopReason).toBe("cancelled");
			expect(calls.some((c) => c.path === "tasks/t1/heartbeat")).toBe(true);
		} finally {
			heartbeatCancelled = false;
		}
	});

	test("a machine that was revoked stops the agent it is running", async () => {
		revoked = true;
		try {
			await expect(
				executeClaimed(
					new PlaneClient(url, "test-token"),
					await config({ fake: FAKE }),
					{ ...TASK, prompt: "hang", leaseMs: 1500 },
				),
			).rejects.toThrow("plane 401");
		} finally {
			revoked = false;
		}
	});

	test("unconfigured harness fails with platform.harness_unavailable", async () => {
		const finish = await executeClaimed(
			new PlaneClient(url, "test-token"),
			await config({}),
			TASK,
		);
		const failureCode = finish.failureCode as string | undefined;
		const outcome = finish.outcome as string;
		expect(outcome).toBe("failed");
		expect(failureCode).toBe("platform.harness_unavailable");
	});

	/** A stand-in for the stellarc-workspaces program; the real one has its own tests. */
	const program = async (script: string) => {
		const dir = await workRoot();
		await mkdir(join(dir, "ws"));
		const command = join(dir, "stellarc-workspaces");
		await writeFile(
			command,
			`#!/bin/sh\ncd ${dir}; echo "$@" >> calls\n${script}`,
		);
		await chmod(command, 0o755);
		return { dir, command, projects: { byo: "shop" } };
	};

	test("a listed agent works in its workspace, with its database", async () => {
		const s = await program(
			`echo '{"path":"'$PWD'/ws","env":{"DATABASE_URL":"postgresql://copy"}}'`,
		);
		const seen = {
			command: "sh",
			args: [
				"-c",
				`echo "$PWD $DATABASE_URL" > ${s.dir}/seen; exec "$0" "$@"`,
				FAKE.command,
				...FAKE.args,
			],
		};
		const finish = await executeClaimed(
			new PlaneClient(url, "test-token"),
			{ ...(await config({ fake: seen })), workspaces: s },
			TASK,
		);
		expect(finish.outcome as string).toBe("completed");
		expect(await Bun.file(join(s.dir, "seen")).text()).toBe(
			`${s.dir}/ws postgresql://copy\n`,
		);
		expect(await Bun.file(join(s.dir, "calls")).text()).toBe(
			"ensure --attempt 1 -- shop acme/byo/t1\n",
		);
	});

	test("the workspace program never gets the daemon's token", async () => {
		const s = await program(`env > env; echo '{"path":"'$PWD'/ws","env":{}}'`);
		process.env.STELLARC_NODE_TOKEN = "leak";
		try {
			await executeClaimed(
				new PlaneClient(url, "test-token"),
				{ ...(await config({ fake: FAKE })), workspaces: s },
				TASK,
			);
		} finally {
			delete process.env.STELLARC_NODE_TOKEN;
		}
		const env = await Bun.file(join(s.dir, "env")).text();
		expect(env).toContain("PATH=");
		expect(env).not.toContain("leak");
	});

	test("the lease is kept while the workspace is prepared", async () => {
		calls.length = 0;
		const s = await program(`sleep 2.5; echo '{"path":"'$PWD'/ws","env":{}}'`);
		const finish = await executeClaimed(
			new PlaneClient(url, "test-token"),
			{ ...(await config({ fake: FAKE })), workspaces: s },
			{ ...TASK, leaseMs: 1500 },
		);
		const paths = calls.map((c) => c.path);
		expect(finish.outcome as string).toBe("completed");
		expect(
			paths
				.slice(0, paths.indexOf("tasks/t1/start"))
				.filter((p) => p === "tasks/t1/heartbeat").length,
		).toBeGreaterThanOrEqual(2);
	});

	test("no heartbeat from the preparation is left when the run starts", async () => {
		calls.length = 0;
		slow = 800;
		const s = await program(`sleep 1.2; echo '{"path":"'$PWD'/ws","env":{}}'`);
		try {
			await executeClaimed(
				new PlaneClient(url, "test-token"),
				{ ...(await config({ fake: FAKE })), workspaces: s },
				{ ...TASK, leaseMs: 1500 },
			);
		} finally {
			slow = 0;
		}
		const paths = calls.map((c) => c.path);
		expect(paths.slice(0, paths.indexOf("tasks/t1/start"))).toEqual([
			"tasks/t1/heartbeat",
			"answered",
		]);
	});

	for (const [what, seconds, answers, starts] of [
		["one heartbeat hangs", 1.2, [() => new Promise<Response>(() => {})], true],
		[
			"an older heartbeat says that the task is lost, after a newer one failed",
			2.3,
			[
				() => Bun.sleep(1800).then(() => new Response("", { status: 409 })),
				failing,
			],
			false,
		],
		[
			"every heartbeat fails for a whole lease",
			3.3,
			[failing, failing, failing],
			false,
		],
	] as const)
		test(`${what} while the workspace is prepared: the agent ${starts ? "starts once" : "never starts"}`, async () => {
			calls.length = 0;
			beats = [...answers];
			const s = await program(
				`sleep ${seconds}; echo '{"path":"'$PWD'/ws","env":{}}'`,
			);
			const seen = {
				command: "sh",
				args: [
					"-c",
					`echo once >> ${s.dir}/started; exec "$0" "$@"`,
					FAKE.command,
					...FAKE.args,
				],
			};
			const finish = await executeClaimed(
				new PlaneClient(url, "test-token"),
				{ ...(await config({ fake: seen })), workspaces: s },
				{ ...TASK, leaseMs: 3000 },
			);
			beats = [];
			const started = Bun.file(join(s.dir, "started"));
			expect(await started.text().catch(() => "")).toBe(starts ? "once\n" : "");
			expect(finish).toMatchObject(
				starts
					? { outcome: "completed" }
					: { failureCode: "platform.node_error" },
			);
			// One that hangs is given up after a lease. The next ones went out
			// meanwhile.
			const paths = calls.map((c) => c.path);
			expect(
				paths
					.slice(0, paths.indexOf(`tasks/t1/${starts ? "start" : "finish"}`))
					.filter((p) => p === "tasks/t1/heartbeat").length,
			).toBeGreaterThanOrEqual(2);
		}, 20_000);

	test("a task lost while the workspace is prepared stops that too", async () => {
		calls.length = 0;
		lost = true;
		const s = await program("exec sleep 20");
		const began = Date.now();
		try {
			const finish = await executeClaimed(
				new PlaneClient(url, "test-token"),
				{ ...(await config({ fake: FAKE })), workspaces: s },
				{ ...TASK, leaseMs: 1500 },
			);
			expect(finish.failureCode as string).toBe("platform.node_error");
			expect(Date.now() - began).toBeLessThan(5000);
			expect(calls.some((c) => c.path === "tasks/t1/start")).toBe(false);
		} finally {
			lost = false;
		}
	});

	test("a task lost just as its workspace is ready never starts the agent", async () => {
		lost = true;
		slow = 800;
		const s = await program(`sleep 1.2; echo '{"path":"'$PWD'/ws","env":{}}'`);
		const seen = { command: "sh", args: ["-c", `touch ${s.dir}/started`] };
		try {
			const finish = await executeClaimed(
				new PlaneClient(url, "test-token"),
				{ ...(await config({ fake: seen })), workspaces: s },
				{ ...TASK, leaseMs: 1500 },
			);
			expect(finish.failureCode as string).toBe("platform.node_error");
			expect(existsSync(join(s.dir, "started"))).toBe(false);
		} finally {
			lost = false;
			slow = 0;
		}
	});

	test("an unlisted agent with an unlucky name keeps its plain folder", async () => {
		const s = await program("exit 1");
		const finish = await executeClaimed(
			new PlaneClient(url, "test-token"),
			{ ...(await config({ fake: FAKE })), workspaces: s },
			{ ...TASK, agent: { ...TASK.agent, name: "constructor" } },
		);
		expect(finish.outcome as string).toBe("completed");
		expect(existsSync(join(s.dir, "calls"))).toBe(false);
	});

	test("shutting down does not wait for a clean-up", async () => {
		const s = await program(
			`[ "$1" = sweep ] && exec sleep 30; echo '{"ok":true,"checks":[]}'`,
		);
		const ctl = new AbortController();
		const node = runNode(
			{ ...(await config({ fake: FAKE })), workspaces: s },
			{ signal: ctl.signal },
		);
		while (
			!(
				await Bun.file(join(s.dir, "calls"))
					.text()
					.catch(() => "")
			).includes("sweep")
		)
			await Bun.sleep(50);
		const began = Date.now();
		ctl.abort();
		await node;
		expect(Date.now() - began).toBeLessThan(5000);
	});

	test("a workspace that is gone is not replaced by an empty folder", async () => {
		const s = await program(`echo '{"path":"'$PWD'/gone","env":{}}'`);
		const finish = await executeClaimed(
			new PlaneClient(url, "test-token"),
			{ ...(await config({ fake: FAKE })), workspaces: s },
			TASK,
		);
		expect(finish.failureCode as string).toBe("platform.node_error");
		expect(existsSync(join(s.dir, "gone"))).toBe(false);
	});

	test("an attempt that lost its task stops", async () => {
		lost = true;
		try {
			const finish = await executeClaimed(
				new PlaneClient(url, "test-token"),
				await config({ fake: FAKE }),
				{ ...TASK, prompt: "hang", leaseMs: 1500 },
			);
			expect(finish.outcome as string).toBe("cancelled");
		} finally {
			lost = false;
		}
	});

	test("no workspace: the task fails and the agent never starts", async () => {
		calls.length = 0;
		const s = await program(`echo "only 5% free" >&2; exit 1`);
		const finish = await executeClaimed(
			new PlaneClient(url, "test-token"),
			{ ...(await config({ fake: FAKE })), workspaces: s },
			TASK,
		);
		expect(finish.failureCode as string).toBe("platform.node_error");
		expect(finish.failureMessage).toContain("only 5% free");
		expect(calls.map((c) => c.path)).toEqual(["tasks/t1/finish"]);
	});

	test("a token that others can read is refused", async () => {
		const file = join(await workRoot(), "node.json");
		await writeFile(
			file,
			JSON.stringify({
				server: url,
				token: "t",
				harnesses: {},
				workspaces: { projects: {} },
			}),
		);
		await chmod(file, 0o644);
		await expect(loadConfig(file)).rejects.toThrow("chmod 600");
		await chmod(file, 0o600);
		expect((await loadConfig(file)).token).toBe("t");
	});

	test("a machine that is not ready takes no work", async () => {
		calls.length = 0;
		const s = await program(
			`echo '{"ok":false,"checks":[{"name":"storage","level":"fail","found":"not on btrfs","advice":"do this"}]}'; exit 1`,
		);
		await expect(
			runNode({ ...(await config({ fake: FAKE })), workspaces: s }),
		).rejects.toThrow("storage: not on btrfs -> do this");
		expect(calls).toEqual([]);
	});

	describe("the report of an attempt's end", () => {
		const reports = () =>
			calls.filter((c) => c.path === "tasks/t1/finish").length;
		/** No agent is needed: that there is none has to be reported too. */
		const report = async (
			statuses: number[],
			options?: Parameters<typeof executeClaimed>[4],
		) => {
			calls.length = 0;
			refuse = statuses;
			const ended = await executeClaimed(
				new PlaneClient(url, "test-token"),
				await config({}),
				{ ...TASK, leaseMs: 4500 },
				() => {},
				options,
			).then(
				() => "taken",
				(e) => e.status,
			);
			return [ended, reports()];
		};

		for (const status of [400, 401, 403, 409, 413])
			test(`a ${status} is final`, async () => {
				expect(await report([status])).toEqual([status, 1]);
			});
		// A proxy may say 404 while the plane restarts.
		for (const status of [404, 408, 429, 500, 503])
			test(`after a ${status} it is sent again`, async () => {
				expect(await report([status])).toEqual(["taken", 2]);
			});

		test("a plane that never takes it does not hold the slot for ever", async () => {
			const [ended, tries] = await report(Array(99).fill(500), {
				reportMs: 4500,
			});
			expect(ended).toBe(500);
			expect(tries).toBe(3);
			// It kept its lease until then, and no longer.
			const beats = () =>
				calls.filter((c) => c.path === "tasks/t1/heartbeat").length;
			const before = beats();
			expect(before).toBeGreaterThan(0);
			await Bun.sleep(2000);
			expect(beats()).toBe(before);
		}, 20_000);

		test("a machine that already shuts down gives it one more chance", async () => {
			const signal = AbortSignal.abort();
			expect(await report([503], { signal })).toEqual(["taken", 2]);
			expect(await report([503, 503], { signal })).toEqual([503, 2]);
		});

		test("a slow answer has the whole lease, also while the machine shuts down", async () => {
			delay = 2500;
			try {
				const signal = AbortSignal.abort();
				expect(await report([], { signal })).toEqual(["taken", 1]);
			} finally {
				delay = 0;
			}
		});

		test("shutting down does not wait for a plane that stays away, and says what was lost", async () => {
			calls.length = 0;
			refuse = Array(99).fill(503);
			claimQueue.push({ ...TASK, leaseMs: 4500 });
			const ctl = new AbortController();
			const log: string[] = [];
			const node = runNode(await config({}), {
				signal: ctl.signal,
				log: (m) => log.push(m),
			});
			while (reports() === 0) await Bun.sleep(20);
			ctl.abort();
			const ended = await Promise.race([
				node.then(() => "ended"),
				Bun.sleep(4500),
			]);
			expect(ended).toBe("ended");
			expect(log.join("\n")).toContain(
				"task t1 report failed: Error: plane 503",
			);
		});

		test("the lease is kept while the pushes are collected", async () => {
			calls.length = 0;
			refuse = [];
			const bin = await workRoot();
			// Once the agent ran, it hangs until the deadline.
			await writeFile(
				join(bin, "git"),
				"#!/bin/sh\n[ ! -e ran ] || exec sleep 9\n",
			);
			await chmod(join(bin, "git"), 0o755);
			const cfg = await config({
				fake: {
					command: "sh",
					args: ["-c", 'touch ran; exec "$0" "$@"', FAKE.command, ...FAKE.args],
				},
			});
			await mkdir(join(cfg.workRoot, "acme/byo/t1/.git"), { recursive: true });
			const path = process.env.PATH;
			process.env.PATH = `${bin}:${path}`;
			delay = 800;
			try {
				await executeClaimed(new PlaneClient(url, "test-token"), cfg, {
					...TASK,
					leaseMs: 3000,
				});
			} finally {
				process.env.PATH = path;
				delay = 0;
			}
			// One came as the read ended, not only a third of a lease later.
			const paths = calls.map((c) => c.path);
			expect(paths.slice(paths.lastIndexOf("tasks/t1/items"))).toContain(
				"tasks/t1/heartbeat",
			);
		}, 20_000);
	});

	describe("pushes, and a git folder that never answers", () => {
		const LOGS = ".git/logs/refs/remotes/origin";
		const LOG = `${LOGS}/main`;
		const PUSH = `git commit -q --allow-empty -m x
			git update-ref --create-reflog -m "update by push" refs/remotes/origin/main HEAD`;
		const pushAt = (seconds: string) =>
			`(export GIT_COMMITTER_DATE="${seconds} +0000"; ${PUSH})`;
		const OLD = pushAt("1000000000");
		const EMPTY = `git init -q .
			git config user.name a; git config user.email a@example.test
			git remote add origin https://example.test/repo.git`;
		// Its push has a later time than the run: only the size tells that it was
		// there before.
		const REPO = `${EMPTY}\n${pushAt("$(($(date +%s) + 3600))")}`;
		// Nobody ever writes to the FIFO, so whoever opens it waits.
		const STUCK = `mkfifo .git/stuck
			printf '[include]\\n\\tpath = stuck\\n' >> .git/config`;
		/** The real program with one slot: a task whose folder is made by `before`
		 * and whose agent does `during`, and then another task. */
		const run = async (
			before: string,
			during: string,
			{
				leaseMs = 15_000,
				cancelled = false,
				answers = [] as typeof beats,
				startMs = 0,
				path = process.env.PATH,
				preload = "",
			} = {},
		) => {
			calls.length = 0;
			refuse = [];
			heartbeatCancelled = cancelled;
			beats = [...answers];
			starting = startMs;
			const cfg = {
				...(await config({
					fake: {
						command: "sh",
						args: [
							"-ec",
							`touch started\n${during}\nexec "$0" "$@"`,
							FAKE.command,
							...FAKE.args,
						],
					},
				})),
				// A colon separates paths in some of git's variables.
				workRoot: join(await workRoot(), "a:b"),
			};
			const folder = join(cfg.workRoot, "acme/byo/t1");
			await mkdir(folder, { recursive: true });
			expect(
				await Bun.spawn(["sh", "-ec", before], { cwd: folder }).exited,
			).toBe(0);
			const file = join(cfg.workRoot, "node.json");
			await writeFile(file, JSON.stringify(cfg));
			const first = join(cfg.workRoot, "first.ts");
			await writeFile(first, preload);
			const task = { ...TASK, leaseMs };
			claimQueue.push(task, {
				...task,
				agent: { ...task.agent, harness: "none" },
			});
			const main = join(import.meta.dir, "main.ts");
			const node = Bun.spawn(
				[process.execPath, "--preload", first, main, file],
				{ stdout: "pipe", env: { ...process.env, PATH: path } },
			);
			const seen = (what: string) =>
				calls.filter((c) => c.path === `tasks/t1/${what}`);
			const end = Date.now() + 16_000;
			while (seen("finish").length < 2 && Date.now() < end) await Bun.sleep(50);
			const paths = calls.map((c) => c.path);
			const sofar = seen("heartbeat").length;
			await Bun.sleep(1500);
			const later = seen("heartbeat").length - sofar;
			// Opening it like this fails if nobody waits at the other end.
			const reader = await open(
				join(folder, ".git/stuck"),
				constants.O_WRONLY | constants.O_NONBLOCK,
			).then(
				(f) => f.close().then(() => true),
				() => false,
			);
			node.kill("SIGTERM");
			const exited = await Promise.race([
				node.exited.then(() => true),
				Bun.sleep(3000).then(() => false),
			]);
			node.kill("SIGKILL");
			claimQueue.length = 0;
			heartbeatCancelled = false;
			beats = [];
			starting = 0;
			// Not to its end: a child that git left behind may still have it open.
			const log = await Promise.race([
				new Response(node.stdout).text(),
				Bun.sleep(3000).then(() => "the log did not end"),
			]);
			return {
				started: existsSync(join(folder, "started")),
				/** What was pushed last, in the repository of that name. */
				head: (repo = ".") =>
					Bun.$`git rev-parse HEAD`
						.cwd(join(folder, repo))
						.text()
						.then((sha) => sha.trim()),
				reports: seen("finish").map((c) => c.body),
				/** How long after the claim the first report came. */
				took:
					(seen("finish")[0]?.at ?? Number.NaN) -
					(calls.find((c) => c.path === "claim")?.at ?? 0),
				/** The heartbeats before the first report. */
				beats: paths
					.slice(0, paths.indexOf("tasks/t1/finish"))
					.filter((p) => p === "tasks/t1/heartbeat").length,
				left: { later, reader, exited },
				log,
			};
		};

		for (const [when, before, during] of [
			["after the run", ":", `${REPO}\n${STUCK}`],
			// Mended, the folder can be read again and has its old push.
			[
				"before it, from an earlier attempt",
				`${REPO}\n${STUCK}`,
				`sed -i /stuck/d .git/config\n${PUSH}`,
			],
		])
			test(`git hangs ${when}: the work is reported without pushes`, async () => {
				const { reports, beats, left, log } = await run(before, during, {
					leaseMs: 6000,
				});
				expect(reports).toMatchObject([
					{ outcome: "completed" },
					{ failureCode: "platform.harness_unavailable" },
				]);
				expect(reports[0].pushes).toBeUndefined();
				expect(log).toMatch(/pushes in .* unknown: TimeoutError/);
				// It took a third of the lease, not all of it.
				expect(beats).toBeLessThanOrEqual(1);
				expect(left).toEqual({ later: 0, reader: false, exited: true });
			}, 30_000);

		test("a child that git leaves behind holds nothing up", async () => {
			const bin = await workRoot();
			await writeFile(join(bin, "git"), "#!/bin/sh\nsleep 25 &\n");
			await chmod(join(bin, "git"), 0o755);
			const { reports, left, log } = await run(":", "mkdir .git", {
				leaseMs: 3000,
				path: `${bin}:${process.env.PATH}`,
			});
			expect(reports[0]).toMatchObject({ outcome: "completed" });
			expect(log).toMatch(/pushes in .* unknown: TimeoutError/);
			expect(left).toEqual({ later: 0, reader: false, exited: true });
		}, 30_000);

		test("a file system that never answers holds nothing up", async () => {
			const { reports, left, log } = await run(REPO, PUSH, {
				leaseMs: 3000,
				preload: `const fs = require("node:fs/promises"), { lstat } = fs;
					fs.lstat = (p) => p.includes("/logs/") ? new Promise(() => {}) : lstat(p);`,
			});
			expect(reports).toHaveLength(2);
			expect(reports[0].outcome).toBe("completed");
			expect(reports[0].pushes).toBeUndefined();
			expect(log).toMatch(/pushes in .* unknown: TimeoutError/);
			expect(left.exited).toBe(true);
		}, 30_000);

		test("a cancel during the read before the run: the agent never starts", async () => {
			const { reports, started } = await run(`${REPO}\n${STUCK}`, ":", {
				leaseMs: 3000,
				cancelled: true,
			});
			expect(started).toBe(false);
			expect(reports[0]).toMatchObject({ failureCode: "platform.node_error" });
		}, 30_000);

		for (const missing of ["git", "tail"])
			test(`without ${missing} nothing is reported as pushed, and the log says so`, async () => {
				const bin = await workRoot();
				for (const program of ["sh", "touch", "git", "tail"])
					if (program !== missing)
						await symlink(Bun.which(program) ?? "", join(bin, program));
				const during = missing === "git" ? ":" : PUSH;
				const { reports, log } = await run(REPO, during, { path: bin });
				expect(reports[0].outcome).toBe("completed");
				expect(reports[0].pushes).toBeUndefined();
				expect(log).toMatch(/pushes in .* unknown: .*not found/);
			}, 30_000);

		test("a push of the run is reported, one from before it is not", async () => {
			const { reports, log, head } = await run(REPO, PUSH);
			expect(reports[0]).toMatchObject({
				outcome: "completed",
				pushes: [
					{
						commitSha: await head(),
						ref: "refs/remotes/origin/main",
						remote: "https://example.test/repo.git",
					},
				],
			});
			expect(reports[0].pushes).toHaveLength(1);
			expect(log).not.toContain("unknown");
		}, 30_000);

		test("pushes from a linked worktree and from a submodule are reported", async () => {
			const { reports, log, head } = await run(
				// Their .git is a file. The hidden folder itself is not looked at.
				`mkdir .m; (cd .m; ${REPO}; git worktree add -q ../w)
				git init -q .
				git -c protocol.file.allow=always submodule --quiet add "$PWD/.m" s
				cd s; git config user.name a; git config user.email a@example.test`,
				`test -f w/.git; test -f s/.git
				(cd w; ${PUSH}); (cd s; ${PUSH})`,
			);
			expect(
				reports[0].pushes
					?.map((p: { commitSha: string }) => p.commitSha)
					.sort(),
			).toEqual([await head("w"), await head("s")].sort());
			expect(log).not.toContain("unknown");
		}, 30_000);

		// Put back during the run, each has its old push again.
		for (const [what, make] of Object.entries({
			"a FIFO": `mkfifo ${LOG}`,
			"a folder": `mkdir ${LOG}`,
			"nothing, below a file": `rmdir ${LOGS}; touch ${LOGS}`,
		}))
			test(`a reflog that is ${what} before the run is not an empty one`, async () => {
				const { reports, log } = await run(
					`${REPO}\nmv ${LOG} .git/old; ${make}`,
					`rm -r ${LOGS}; mkdir ${LOGS}; mv .git/old ${LOG}\n${PUSH}`,
				);
				expect(reports[0].outcome).toBe("completed");
				expect(reports[0].pushes).toBeUndefined();
				expect(log).toMatch(/pushes in .* unknown: Error/);
			}, 30_000);

		test("after `git gc` cut a reflog, its new push is reported", async () => {
			const { reports, log, head } = await run(
				`${EMPTY}\n${OLD}\n${OLD}\n${OLD}`,
				// In a new file, one in the first second of the run would count as old.
				`tail -n 1 ${LOG} > .git/kept; mv .git/kept ${LOG}; sleep 1.1\n${PUSH}`,
			);
			expect(reports[0].pushes).toMatchObject([{ commitSha: await head() }]);
			expect(reports[0].pushes).toHaveLength(1);
			expect(log).toMatch(
				/pushes to \S*\/main in .* from before the run, not reported: \d/,
			);
		}, 30_000);

		test("an old push of a repository that replaced another one is not reported", async () => {
			const { reports, log } = await run(
				// The hidden folder is not looked at.
				`${REPO}\nmkdir .m; cd .m; ${EMPTY}\n${OLD}\n${OLD}`,
				"rm -rf .git; mv .m/.git .git",
			);
			expect(reports[0].outcome).toBe("completed");
			expect(reports[0].pushes).toBeUndefined();
			expect(log).toMatch(
				/pushes to \S*\/main in .* from before the run, not reported: \d/,
			);
		}, 30_000);

		const cancel = () => Response.json({ cancelled: true });
		const deny = () =>
			Response.json({ cancelled: false, permission: "denied" });
		const slowly = () =>
			Bun.sleep(1900).then(() => Response.json({ cancelled: false }));
		for (const [what, leaseMs, answers, startMs, within] of [
			["was not renewed", 12_000, Array(9).fill(failing), 8500, 12_400],
			[
				"ended by a cancel",
				12_000,
				[failing, ...Array(9).fill(cancel)],
				8500,
				12_400,
			],
			["ended by a denial", 12_000, Array(9).fill(deny), 8500, 12_400],
			// It counts from when the heartbeat was sent, after two seconds.
			[
				"was renewed by a slow answer",
				6000,
				[slowly, ...Array(9).fill(failing)],
				7000,
				8600,
			],
		] as const)
			test(`a lease that ${what} leaves the read less time`, async () => {
				const { reports, took, log } = await run(":", `${REPO}\n${STUCK}`, {
					leaseMs,
					answers: [...answers],
					startMs,
				});
				expect(reports[0].pushes).toBeUndefined();
				expect(log).toMatch(/pushes in .* unknown: TimeoutError/);
				expect(took).toBeLessThan(within);
			}, 30_000);

		test("a push is reported also if no renewal is known any more", async () => {
			const { reports, head } = await run(REPO, PUSH, {
				leaseMs: 3000,
				answers: Array(9).fill(failing),
				startMs: 3200,
			});
			expect(reports[0].outcome).toBe("completed");
			expect(reports[0].pushes).toMatchObject([{ commitSha: await head() }]);
		}, 30_000);

		test("a start that the plane took renews the lease", async () => {
			// Longer than the second that every read gets, but not than a third of
			// the lease.
			const bin = await workRoot();
			await writeFile(
				join(bin, "tail"),
				`#!/bin/sh\nsleep 1.4; exec ${Bun.which("tail")} "$@"\n`,
			);
			await chmod(join(bin, "tail"), 0o755);
			const { reports, head } = await run(REPO, `${PUSH}\nsleep 6`, {
				leaseMs: 6000,
				// None before the start is taken, and the first after it is late.
				answers: Array(9).fill(() => new Promise<Response>(() => {})),
				path: `${bin}:${process.env.PATH}`,
			});
			expect(reports[0].outcome).toBe("completed");
			expect(reports[0].pushes).toMatchObject([{ commitSha: await head() }]);
		}, 30_000);

		describe("which entries of a reflog are new", () => {
			const SINCE = 2_000_000_000;
			/** An entry so many seconds after the run began. */
			const at = (seconds: number, message = "update by push") =>
				`(export GIT_COMMITTER_DATE="${SINCE + seconds} +0000"
				git commit -q --allow-empty -m x
				git update-ref --create-reflog -m "${message}" refs/remotes/origin/main HEAD)`;
			const LONG = "x".repeat(300);
			for (const [what, before, during, found, old, other] of [
				["the same file, in the first second", at(0), at(0), [0], 0],
				["a ref that was not there", ":", at(0), [0], 0],
				[
					"a ref that had no reflog",
					`${at(0)}; rm ${LOG}`,
					`${at(0)}; ${at(1)}`,
					[0, 1],
					0,
				],
				[
					"another repository, with an old push in the first second",
					`${at(-9)}; ${at(-9)}; mkdir .m; (cd .m; ${EMPTY}; ${at(-5, LONG)}; ${at(0)})`,
					"rm -rf .git; mv .m/.git .git",
					[],
					1,
				],
				[
					"a ref that was made again and has a longer reflog",
					at(-9, LONG.slice(200)),
					`git update-ref -d refs/remotes/origin/main; ${at(5)}; ${at(5)}`,
					[5, 5],
					0,
				],
				[
					"another file of the same size",
					at(-9),
					`rm ${LOG}; ${at(5)}`,
					[5],
					0,
				],
				[
					"`git gc` that writes the file anew, and it grows",
					`${at(-9)}; ${at(-8)}`,
					`git gc -q; ${at(5)}`,
					[5],
					2,
				],
				[
					"a file that was cut",
					`${at(-9)}; ${at(-9)}; ${at(-9)}`,
					`: > ${LOG}; ${at(0)}; ${at(5)}`,
					[5],
					1,
				],
				// These two change what was noted: a number is used again now and then.
				["a file with another number", at(-9), at(0), [], 2, "ino"],
				["one with the same number again", at(-9), at(0), [], 2, "birthtimeMs"],
			] as [string, string, string, number[], number, string?][])
				test(what, async () => {
					const dir = await workRoot();
					const sh = async (script: string) =>
						expect(
							await Bun.spawn(["sh", "-ec", script], { cwd: dir }).exited,
						).toBe(0);
					const log: string[] = [];
					const signal = AbortSignal.timeout(20_000);
					const say = (m: string) => log.push(m);
					await sh(`${EMPTY}\n${before}`);
					const baseline = await snapshotPushState(dir, signal, say);
					for (const noted of baseline?.get(dir)?.values() ?? [])
						if (other) Object.assign(noted, { [other]: 1 });
					await sh(during);
					const pushes = await collectPushes(dir, baseline, SINCE, signal, say);
					expect(
						pushes.map((p) => Date.parse(p.pushedAt) / 1000 - SINCE),
					).toEqual(found);
					expect(log.join("\n").match(/not reported: (\d+)/)?.[1] ?? "0").toBe(
						`${old}`,
					);
				}, 30_000);
		});

		test("the output of a child that git leaves behind is closed at the deadline", async () => {
			const bin = await workRoot();
			await writeFile(
				join(bin, "git"),
				`#!/bin/sh
				trap "" PIPE; cd ${bin}
				(while [ ! -e go ]; do sleep 0.1; done
				echo x || touch stdout; echo x >&2 || touch stderr; touch done) &`,
			);
			await chmod(join(bin, "git"), 0o755);
			await mkdir(join(bin, ".git"));
			const path = process.env.PATH;
			process.env.PATH = `${bin}:${path}`;
			try {
				await snapshotPushState(bin, AbortSignal.timeout(500), () => {});
			} finally {
				process.env.PATH = path;
			}
			await Bun.sleep(300);
			await writeFile(join(bin, "go"), "");
			while (!existsSync(join(bin, "done"))) await Bun.sleep(50);
			expect(existsSync(join(bin, "stdout"))).toBe(true);
			expect(existsSync(join(bin, "stderr"))).toBe(true);
		}, 20_000);

		test("a reflog that grows a lot is read", async () => {
			const { reports, head } = await run(
				REPO,
				`awk '{ sub("update by push", "fetch"); for (i = 0; i < 80000; i++) print }' ${LOG} > .git/long
				[ $(wc -c < .git/long) -gt 9000000 ]; cat .git/long >> ${LOG}
				${PUSH}`,
			);
			expect(reports[0].pushes).toMatchObject([{ commitSha: await head() }]);
			expect(reports[0].pushes).toHaveLength(1);
		}, 30_000);

		test("a repository that cannot be read costs the others nothing", async () => {
			const { reports, log, head } = await run(
				// A stuck one on either side, whichever is read first.
				`mkdir -p a b/.git c d; (cd c; ${REPO})
				for r in a d; do (cd $r; ${REPO}\n${STUCK}); done`,
				`(cd c; ${PUSH})`,
				{ leaseMs: 6000 },
			);
			expect(reports[0].pushes).toMatchObject([{ commitSha: await head("c") }]);
			expect(reports[0].pushes).toHaveLength(1);
			expect(log).toMatch(/pushes in \S*\/a unknown/);
			expect(log).toMatch(/pushes in \S*\/b unknown/);
		}, 30_000);

		test("a broken repository is not taken for the one around it", async () => {
			const { reports, log } = await run(REPO, "mkdir -p x/.git");
			expect(reports[0].outcome).toBe("completed");
			expect(reports[0].pushes).toBeUndefined();
			expect(log).toMatch(/pushes in \S*\/x unknown/);
		}, 30_000);
	});

	test("runNode long-polls claims, runs the task, drains on abort", async () => {
		calls.length = 0;
		claimQueue.push(TASK);
		const ctl = new AbortController();
		const node = runNode(await config({ fake: FAKE }), {
			signal: ctl.signal,
		});
		const deadline = Date.now() + 60_000;
		while (
			!calls.some((c) => c.path === "tasks/t1/finish") &&
			Date.now() < deadline
		)
			await Bun.sleep(200);
		ctl.abort();
		await node; // must resolve: all in-flight work drained
		const firstClaim = calls.find((c) => c.path === "claim");
		expect(firstClaim?.body.waitMs).toBe(20000);
		expect(calls.some((c) => c.path === "tasks/t1/finish")).toBe(true);
	});
});
