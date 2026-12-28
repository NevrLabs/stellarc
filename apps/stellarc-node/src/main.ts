import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	ContextReceiptRow,
	Finish,
	Item,
	Push,
	TaskDescriptor,
} from "../../../packages/agents/src/protocol";
import { collectPushes, snapshotPushState } from "./pushes";
import { type HarnessSpec, runTask, StartAborted } from "./runner";

/** stellarc-node: the bring-your-own-agent runtime. Runs on the agent owner's
 * machine, holds harness binaries + credentials, pulls tasks routed to agents
 * bound to this node, drives them over ACP, and reports claims back (D14). */

export interface NodeConfig {
	readonly server: string;
	readonly token: string;
	readonly workRoot: string;
	readonly concurrency: number;
	readonly harnesses: Readonly<Record<string, HarnessSpec>>;
	/** How long a start report may stay unsettled before the run is
	 * abandoned (NEVR-1368): a deadline releases the lane, never the claim.
	 * Defaults to each task's own lease — the node stops waiting about when
	 * the claim's admission horizon would lapse anyway. */
	readonly startResolveMs?: number;
}

/** Well-known ACP launchers, used when the node config names a harness without
 * a command. Each entry is just a local default; owners may override any. */
export const KNOWN_HARNESSES: Readonly<Record<string, HarnessSpec>> = {
	hermes: { command: "hermes", args: ["acp"] },
	goose: { command: "goose", args: ["acp"] },
	"claude-code": {
		command: "npx",
		args: ["-y", "@zed-industries/claude-code-acp"],
	},
	codex: { command: "npx", args: ["-y", "@zed-industries/codex-acp"] },
	gemini: { command: "gemini", args: ["--experimental-acp"] },
	opencode: { command: "opencode", args: ["acp"] },
};

export async function loadConfig(path?: string): Promise<NodeConfig> {
	const file =
		path ??
		process.env.STELLARC_NODE_CONFIG ??
		join(homedir(), ".config", "stellarc", "node.json");
	const raw = JSON.parse(await readFile(file, "utf8")) as {
		server: string;
		token?: string;
		tokenEnv?: string;
		workRoot?: string;
		concurrency?: number;
		harnesses: Record<string, Partial<HarnessSpec> | null>;
	};
	const token =
		raw.token ??
		(raw.tokenEnv ? process.env[raw.tokenEnv] : undefined) ??
		process.env.STELLARC_NODE_TOKEN;
	if (!token)
		throw new Error(
			"node token missing (token, tokenEnv or STELLARC_NODE_TOKEN)",
		);
	const harnesses: Record<string, HarnessSpec> = {};
	for (const [name, spec] of Object.entries(raw.harnesses)) {
		const base = KNOWN_HARNESSES[name];
		const command = spec?.command ?? base?.command;
		if (!command) throw new Error(`harness "${name}" needs a command`);
		harnesses[name] = {
			command,
			args: spec?.args ?? (spec?.command ? [] : (base?.args ?? [])),
			env: spec?.env,
		};
	}
	return {
		server: raw.server.replace(/\/$/, ""),
		token,
		workRoot:
			raw.workRoot ??
			join(homedir(), ".local", "share", "stellarc-node", "work"),
		concurrency: raw.concurrency ?? 2,
		harnesses,
	};
}

export class PlaneClient {
	constructor(
		private readonly server: string,
		private readonly token: string,
	) {}
	async call<T>(
		path: string,
		body: unknown,
		signal?: AbortSignal,
	): Promise<T | null> {
		const res = await fetch(`${this.server}/v1/node/${path}`, {
			method: "POST",
			signal,
			headers: {
				authorization: `Bearer ${this.token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		if (res.status === 204) return null;
		const text = await res.text();
		if (!res.ok) throw new PlaneError(res.status, text);
		return JSON.parse(text) as T;
	}
}
export class PlaneError extends Error {
	constructor(
		readonly status: number,
		readonly body: string,
	) {
		super(`plane ${status}: ${body.slice(0, 300)}`);
	}
}

/** Resolve a start report to settlement (NEVR-1368, Paseo #15352 pattern).
 *
 * `tasks/{id}/start`'s response can be lost AFTER the plane processed it, so
 * a transport failure is not a verdict — the original start may still be
 * settling. Retry until the plane answers:
 * - 200 settles it as SUCCESS — a fresh claim's first start, or, for the
 *   SAME generation on a row already running, the plane's idempotent
 *   re-start: the original settled and the receipt completes;
 * - 409 settles it as REFUSED — a superseded generation, or a task reaped,
 *   cancelled or otherwise re-admitted out from under this descriptor: the
 *   run is abandoned with NO report, and the work returns through the
 *   plane's queue or the redelivery lane with no attempt burn;
 * - anything else is unresolved: keep waiting — the run's heartbeats keep
 *   the claim admitted and its held-set membership keeps the task
 *   un-redeliverable while the original settles — until the deadline. A
 *   deadline releases the lane, never the claim: past it the run is
 *   abandoned with no report, and the task stays claimed or queued wherever
 *   the plane holds it. */
async function resolveStart(
	plane: PlaneClient,
	config: NodeConfig,
	task: TaskDescriptor,
	log: (m: string) => void,
	nativeSessionId?: string,
	contextReceipt?: ReadonlyArray<ContextReceiptRow>,
): Promise<void> {
	const deadline = Date.now() + (config.startResolveMs ?? task.leaseMs);
	for (let backoff = 250; ; backoff = Math.min(backoff * 2, 2000)) {
		try {
			await plane.call(`tasks/${task.id}/start`, {
				attempt: task.attempt,
				claimGen: task.claimGen,
				nativeSessionId,
				contextReceipt,
			});
			return;
		} catch (error) {
			if (error instanceof PlaneError && error.status === 409)
				throw new StartAborted("refused");
			if (Date.now() >= deadline) throw new StartAborted("unresolved");
			const wait = Math.min(backoff, Math.max(0, deadline - Date.now()));
			log(
				`task ${task.id} start not settled (${error}); retrying in ${wait}ms`,
			);
			await new Promise((r) => setTimeout(r, wait));
		}
	}
}

export async function executeClaimed(
	plane: PlaneClient,
	config: NodeConfig,
	task: TaskDescriptor,
	log: (m: string) => void = () => {},
): Promise<Finish> {
	// Every report for this attempt carries the claim generation (NEVR-983):
	// a redelivery bumps it, and the plane's CAS rejects a superseded
	// generation's late reports.
	const base = { attempt: task.attempt, claimGen: task.claimGen };
	const harness = config.harnesses[task.agent.harness];
	const workdir = join(config.workRoot, task.org, task.agent.name, task.id);
	let finish: Finish;
	if (!harness) {
		finish = {
			...base,
			outcome: "failed",
			failureCode: "platform.harness_unavailable",
			failureMessage: `harness "${task.agent.harness}" not configured on this node`,
		};
	} else {
		// Durable push attribution (NEVR-199): snapshot the workdir's reflogs
		// before the harness spawns; at finish, exactly the entries appended
		// since are this run's pushes. The plane never runs git (D4/D14).
		const baseline = await snapshotPushState(workdir);
		const result = await runTask(task, harness, {
			workdir,
			heartbeatMs: Math.max(1000, Math.floor(task.leaseMs / 3)),
			log,
			onStart: async (nativeSessionId, contextReceipt) => {
				await resolveStart(
					plane,
					config,
					task,
					log,
					nativeSessionId,
					contextReceipt,
				);
			},
			onItems: async (items: ReadonlyArray<Item>) => {
				await plane.call(`tasks/${task.id}/items`, { ...base, items });
			},
			heartbeat: async () => {
				const state = await plane.call<{
					cancelled: boolean;
					permission?: "granted" | "denied";
				}>(`tasks/${task.id}/heartbeat`, base);
				return state ?? { cancelled: false };
			},
			onPermissionRequest: async (request) => {
				await plane.call(`tasks/${task.id}/permission`, {
					...base,
					request,
				});
			},
		});
		// Durable push attribution (NEVR-199): read what THIS run pushed from
		// the workdir's remote-tracking reflogs; failures never fail the finish.
		let pushes: Push[] = [];
		try {
			pushes = await collectPushes(workdir, baseline);
			if (pushes.length > 0)
				log(`task ${task.id} pushed ${pushes.length} ref(s)`);
		} catch (error) {
			log(`push collection failed: ${error}`);
		}
		finish =
			pushes.length > 0
				? { ...base, ...result, pushes }
				: { ...base, ...result };
	}
	await plane.call(`tasks/${task.id}/finish`, finish);
	return finish;
}

export async function runNode(
	config: NodeConfig,
	options: {
		signal?: AbortSignal;
		log?: (m: string) => void;
		version?: string;
	} = {},
) {
	const log = options.log ?? (() => {});
	const plane = new PlaneClient(config.server, config.token);
	await plane.call("hello", {
		version: options.version ?? "0.1.0",
		harnesses: Object.keys(config.harnesses),
	});
	log(
		`connected to ${config.server}; harnesses: ${Object.keys(config.harnesses).join(", ")}`,
	);
	const running = new Set<Promise<unknown>>();
	// Held-task report (NEVR-983, Multica #12061 / MUL-10604 pattern): every
	// task id this node holds — in flight plus terminal reports still in
	// delivery (the running set's lifecycle). The plane redelivers its
	// claimed-but-unheld tasks: a claim whose response never reached this
	// node is never added here, so the NEXT claim reports the list without it
	// — that is the redelivery signal. Removed when the finish report
	// completes (or fails): the plane's reaper owns anything after that.
	const held = new Set<string>();
	let backoff = 1000;
	while (!options.signal?.aborted) {
		if (running.size >= config.concurrency) {
			await Promise.race(running);
			continue;
		}
		let claimed: { task: TaskDescriptor } | null;
		try {
			claimed = await plane.call<{ task: TaskDescriptor }>(
				"claim",
				{ waitMs: 20000, heldTaskIds: [...held] },
				options.signal,
			);
			backoff = 1000;
		} catch (error) {
			if (options.signal?.aborted) break;
			log(`claim failed: ${error}; retrying in ${backoff}ms`);
			await new Promise((r) => setTimeout(r, backoff));
			backoff = Math.min(backoff * 2, 30000);
			continue;
		}
		if (!claimed) continue;
		const { task } = claimed;
		held.add(task.id);
		log(
			`task ${task.id} attempt ${task.attempt} → ${task.agent.name} (${task.agent.harness})`,
		);
		const p = executeClaimed(plane, config, task, log)
			.then((f) =>
				log(
					`task ${task.id} ${f.outcome}${f.failureCode ? ` (${f.failureCode})` : ""}`,
				),
			)
			.catch((error) => {
				// The settle seam (NEVR-1368): a refused or unresolved start
				// abandons the run with NO report — the work returns via the
				// plane's queue or the redelivery lane, never a phantom
				// platform fault burning an attempt.
				if (error instanceof StartAborted) {
					log(`task ${task.id} abandoned: ${error.message}`);
					return;
				}
				log(`task ${task.id} report failed: ${error}`);
			})
			.finally(() => {
				held.delete(task.id);
				running.delete(p);
			});
		running.add(p);
	}
	await Promise.allSettled(running);
}

if (import.meta.main) {
	const config = await loadConfig(process.argv[2]);
	const controller = new AbortController();
	process.on("SIGINT", () => controller.abort());
	process.on("SIGTERM", () => controller.abort());
	await runNode(config, {
		signal: controller.signal,
		log: (m) => console.log(`[stellarc-node] ${new Date().toISOString()} ${m}`),
	});
}
