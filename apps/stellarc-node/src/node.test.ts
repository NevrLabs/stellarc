import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { sanitizeFailureDiagnostics } from "./failure-diagnostics";
import { executeClaimed, type NodeConfig, PlaneClient, runNode } from "./main";
import { runTask, TranscriptFolder } from "./runner";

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

describe("sanitizeFailureDiagnostics (FD1 ingest law, NEVR-1099)", () => {
	test("strips whole SGR sequences, keeps their visible text", () => {
		expect(sanitizeFailureDiagnostics("\x1b[2mdim\x1b[0m plain")).toBe(
			"dim plain",
		);
		expect(sanitizeFailureDiagnostics("\x1b[38;5;196mred\x1b[0m")).toBe("red");
		expect(sanitizeFailureDiagnostics("\x1b[2m")).toBe("");
	});

	test("strips BEL-terminated OSC whole", () => {
		expect(sanitizeFailureDiagnostics("a\x1b]0;title\x07b")).toBe("ab");
	});

	test("ST-terminated OSC stops at its OWN terminator, keeping the text between", () => {
		// Two hyperlink OSC-8 wraps around literal [5m]: a matcher greedy
		// to the LAST terminator would swallow the literal text whole.
		expect(
			sanitizeFailureDiagnostics(
				"\x1b]8;;http://x\x1b\\[5m]\x1b]8;;\x1b\\tail",
			),
		).toBe("[5m]tail");
	});

	test("keeps literal bracket text (no ESC, no strip)", () => {
		expect(sanitizeFailureDiagnostics("see [5m] in the log")).toBe(
			"see [5m] in the log",
		);
	});

	test("drops stream artifacts: carriage returns, backspaces, NUL", () => {
		expect(sanitizeFailureDiagnostics("spin\r\x08x")).toBe("spinx");
		expect(sanitizeFailureDiagnostics("line1\r\nline2")).toBe("line1\nline2");
		expect(sanitizeFailureDiagnostics("a\x00b")).toBe("ab");
	});

	test("keeps tabs and newlines", () => {
		expect(sanitizeFailureDiagnostics("a\tb\nc")).toBe("a\tb\nc");
	});

	test("consumes a sequence the harness died mid-write", () => {
		expect(sanitizeFailureDiagnostics("dying \x1b[2")).toBe("dying ");
		expect(sanitizeFailureDiagnostics("dying \x1b]0;never")).toBe("dying ");
	});

	test("empty and clean input pass through unchanged", () => {
		expect(sanitizeFailureDiagnostics("")).toBe("");
		expect(sanitizeFailureDiagnostics("plain failure")).toBe("plain failure");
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

	test("noisy crash stores a failure message with no escape fragments (FD1 play a+b)", async () => {
		const out = await runTask({ ...TASK, prompt: "crashnoisy" }, FAKE, {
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
		const failureMessage = out.failureMessage as string;
		expect(out.outcome).toBe("failed");
		expect(failureCode).toBe("platform.harness_exited");
		// The fixture's stderr carries SGR, BEL- and ST-terminated OSC
		// around a literal [5m]. No escape survives ingest (play a)…
		expect(failureMessage).not.toContain("\x1b");
		expect(failureMessage).not.toContain("\x07");
		expect(failureMessage).toContain("harness exited (code=3");
		// …while the visible text and the literal bracket text do (play b).
		expect(failureMessage).toContain("dim error");
		expect(failureMessage).toContain("[5m]");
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

describe("node ↔ plane protocol (fake plane)", () => {
	// biome-ignore lint/suspicious/noExplicitAny: wire bodies in test doubles
	const calls: Array<{ path: string; body: any }> = [];
	const claimQueue: (typeof TASK)[] = [];
	let heartbeatCancelled = false;
	let revoked = false;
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
				calls.push({ path, body });
				if (revoked && path !== "tasks/t1/start")
					return new Response("revoked", { status: 401 });
				switch (path) {
					case "hello":
						return Response.json({ ok: true });
					case "claim":
						return claimQueue.length > 0
							? Response.json({ task: claimQueue.shift() })
							: new Response(null, { status: 204 });
					case "tasks/t1/start":
					case "tasks/t1/items":
					case "tasks/t1/finish":
						return Response.json({ ok: true });
					case "tasks/t1/heartbeat":
						return Response.json({ cancelled: heartbeatCancelled });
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

	test("noisy crash finish payload carries no escape fragments (FD1 play c)", async () => {
		calls.length = 0;
		const finish = await executeClaimed(
			new PlaneClient(url, "test-token"),
			await config({ fake: FAKE }),
			{ ...TASK, prompt: "crashnoisy" },
		);
		expect(finish.outcome).toBe("failed");
		const finishCall = calls.find((c) => c.path === "tasks/t1/finish");
		expect(finishCall, "the plane must receive the finish body").toBeDefined();
		const body = (finishCall?.body ?? {}) as { failureMessage?: string };
		const failureMessage = String(body.failureMessage ?? "");
		// The plane stores failure_message as-is (store.ts finishTask), so
		// this payload is the error text every surface renders: it must
		// carry the visible text, the literal bracket text, and no escape.
		expect(failureMessage).not.toContain("\x1b");
		expect(failureMessage).not.toContain("\x07");
		expect(failureMessage).toContain("dim error");
		expect(failureMessage).toContain("[5m]");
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
