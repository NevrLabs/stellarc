import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	Finish,
	Item,
	TaskDescriptor,
} from "../../../packages/agents/src/protocol";
import { collectPushes, snapshotPushState } from "./pushes";
import { type HarnessSpec, runTask, taskIsLost } from "./runner";
import {
	checkMachine,
	ensureWorkspace,
	sweep,
	type WorkspacesConfig,
} from "./workspaces";

/** stellarc-node: the bring-your-own-agent runtime. Runs on the agent owner's
 * machine, holds harness binaries + credentials, pulls tasks routed to agents
 * bound to this node, drives them over ACP, and reports claims back (D14). */

export interface NodeConfig {
	readonly server: string;
	readonly token: string;
	readonly workRoot: string;
	readonly concurrency: number;
	readonly harnesses: Readonly<Record<string, HarnessSpec>>;
	readonly workspaces?: WorkspacesConfig;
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
		workspaces?: WorkspacesConfig;
	};
	const token =
		raw.token ??
		(raw.tokenEnv ? process.env[raw.tokenEnv] : undefined) ??
		process.env.STELLARC_NODE_TOKEN;
	if (!token)
		throw new Error(
			"node token missing (token, tokenEnv or STELLARC_NODE_TOKEN)",
		);
	// With workspaces, several agents work here as this user's neighbours.
	if (raw.workspaces && raw.token && (await stat(file)).mode & 0o077)
		throw new Error(`other users can read the token: chmod 600 ${file}`);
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
		workspaces: raw.workspaces,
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

/** How long to go on reporting an attempt's end. No rollout takes an hour, and a
 * plane that is there but fails on this one report must not hold a slot for ever. */
const REPORT_MS = 3_600_000;

/** An answer that the same request gets again. Not a 404: the plane loses no
 * task, but a proxy may say so while the plane restarts. */
const isFinal = (error: unknown) => {
	const { status = 0 } = error as { status?: number };
	return status >= 400 && status < 500 && ![404, 408, 429].includes(status);
};

/** Rejects if the plane did not take the attempt's end, also with the 409 for
 * one that it has already, because the answer to an earlier try was lost. */
export async function executeClaimed(
	plane: PlaneClient,
	config: NodeConfig,
	task: TaskDescriptor,
	log: (m: string) => void = () => {},
	{
		signal,
		reportMs = REPORT_MS,
	}: { signal?: AbortSignal; reportMs?: number } = {},
): Promise<Finish> {
	const base = { attempt: task.attempt };
	let harness = config.harnesses[task.agent.harness];
	let workdir = join(config.workRoot, task.org, task.agent.name, task.id);
	let workspaceError: unknown;
	const heartbeatMs = Math.max(1000, Math.floor(task.leaseMs / 3));
	/** When the last renewal was sent that the plane took: the lease lasts at least
	 * its whole time from then. It starts with the claim. Not a monotonic clock:
	 * that stands still while a laptop sleeps, and a lost lease would look alive. */
	let renewed = Date.now();
	const heartbeat = async (waiting: boolean) => {
		const sent = Date.now();
		const state = await plane
			.call<{
				cancelled: boolean;
				permission?: "granted" | "denied";
			}>(
				`tasks/${task.id}/heartbeat`,
				{ ...base, waiting },
				AbortSignal.timeout(task.leaseMs),
			)
			.then((answer) => {
				// The plane renews nothing for a task that a person ended.
				if (!answer?.cancelled && answer?.permission !== "denied")
					renewed = Math.max(renewed, sent);
				return answer;
			})
			.catch((error) => {
				if (taskIsLost(error)) return { cancelled: true };
				throw error;
			});
		return state ?? { cancelled: false };
	};
	// Only what is really listed: an agent may be called "constructor".
	const projects = config.workspaces?.projects ?? {};
	const project = Object.hasOwn(projects, task.agent.name)
		? projects[task.agent.name]
		: undefined;
	const lost = "the task is no longer ours";
	const gone = new AbortController();
	let beating: Promise<unknown> | undefined;
	let beat: ReturnType<typeof setInterval> | undefined;
	/** Around the run, which has its own heartbeat, until the plane has the
	 * report: without a lease it gives finished work out again. */
	const holdLease = () => {
		beat ??= setInterval(() => {
			const answer = heartbeat(false)
				// Cancelled, or another attempt has it: do not start this one.
				.then((s) => s.cancelled && gone.abort(lost))
				.catch((e) => log(`heartbeat failed: ${e}`));
			beating = Promise.all([beating, answer]);
		}, heartbeatMs);
	};
	holdLease();
	if (harness && config.workspaces && project)
		try {
			// It can take longer than a lease: a database may have to recover first.
			const ws = await ensureWorkspace(
				config.workspaces,
				project,
				`${task.org}/${task.agent.name}/${task.id}`,
				task.attempt,
				gone.signal,
			);
			workdir = ws.path;
			harness = { ...harness, env: { ...harness.env, ...ws.env } };
		} catch (error) {
			workspaceError = error;
		}
	// The git folder may never answer. It gets a third of a lease, but not more than
	// is left of this one, less a twelfth as a reserve for the report: after a cancel
	// the plane waits for that only until the lease would have ended. Always a second:
	// a read that works needs less, and a renewal may have gone unnoticed.
	const deadline = () => {
		const left = renewed + (task.leaseMs * 11) / 12 - Date.now();
		return AbortSignal.timeout(Math.max(1000, Math.min(heartbeatMs, left)));
	};
	// Durable push attribution (NEVR-199): snapshot the workdir's reflogs
	// before the harness spawns; at finish, what was appended since are this
	// run's pushes. The plane never runs git (D4/D14).
	const since = Math.floor(Date.now() / 1000);
	const baseline =
		harness && !workspaceError
			? await snapshotPushState(workdir, deadline(), log)
			: null;
	// Those on their way now may say that the task is lost, with everything just
	// ready. They may hang as well, so the next ones keep the lease meanwhile. If
	// none did for a whole lease, another attempt may have the task. This only saves
	// work: the plane decides when it answers the start, before the agent is told
	// anything.
	await beating;
	if (Date.now() - renewed >= task.leaseMs) gone.abort(lost);
	clearInterval(beat);
	beat = undefined;
	if (gone.signal.aborted) workspaceError ??= lost;
	let finish: Finish;
	if (!harness) {
		finish = {
			...base,
			outcome: "failed",
			failureCode: "platform.harness_unavailable",
			failureMessage: `harness "${task.agent.harness}" not configured on this node`,
		};
	} else if (workspaceError) {
		// Never fall back to an empty folder: the agent would work on nothing.
		finish = {
			...base,
			outcome: "failed",
			failureCode: "platform.node_error",
			failureMessage: `no workspace: ${workspaceError}`.slice(0, 4000),
		};
	} else {
		const result = await runTask(task, harness, {
			workdir,
			workdirExists: Boolean(project),
			heartbeatMs,
			log,
			onStart: async (nativeSessionId, contextReceipt) => {
				const sent = Date.now();
				await plane.call(`tasks/${task.id}/start`, {
					...base,
					nativeSessionId,
					contextReceipt,
				});
				renewed = Math.max(renewed, sent);
			},
			onItems: async (items: ReadonlyArray<Item>) => {
				await plane.call(
					`tasks/${task.id}/items`,
					{ ...base, items },
					AbortSignal.timeout(task.leaseMs),
				);
			},
			heartbeat,
			onPermissionRequest: async (request) => {
				await plane.call(
					`tasks/${task.id}/permission`,
					{ ...base, request },
					AbortSignal.timeout(task.leaseMs),
				);
			},
		});
		holdLease();
		// Durable push attribution (NEVR-199): read what THIS run pushed from
		// the workdir's remote-tracking reflogs; failures never fail the finish.
		const pushes = await collectPushes(
			workdir,
			baseline,
			since,
			deadline(),
			log,
		);
		if (pushes.length > 0)
			log(`task ${task.id} pushed ${pushes.length} ref(s)`);
		finish =
			pushes.length > 0
				? { ...base, ...result, pushes }
				: { ...base, ...result };
	}
	holdLease();
	try {
		let end = Date.now() + reportMs;
		for (let pause = 1000; ; pause = Math.min(pause * 2, 5000)) {
			try {
				await plane.call(
					`tasks/${task.id}/finish`,
					finish,
					// The heartbeat holds the lease, so a slow answer has time.
					AbortSignal.timeout(task.leaseMs),
				);
				return finish;
			} catch (error) {
				// Its pushes are the only part that the plane may never take, for
				// their number or a long name: the end of the work matters more.
				if (finish.pushes && (error as PlaneError).status === 400) {
					log(`task ${task.id} is reported again, without pushes: ${error}`);
					finish = { ...finish, pushes: undefined };
					continue;
				}
				// A machine that shuts down starts no try after a third of a lease.
				if (signal?.aborted) end = Math.min(end, Date.now() + heartbeatMs);
				if (isFinal(error) || Date.now() + pause > end) throw error;
				log(`task ${task.id} not reported yet: ${error}`);
				await new Promise((r) => setTimeout(r, pause));
			}
		}
	} finally {
		clearInterval(beat);
	}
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
	const { workspaces } = config;
	if (workspaces) await checkMachine(workspaces);
	await plane.call("hello", {
		version: options.version ?? "0.1.0",
		harnesses: Object.keys(config.harnesses),
	});
	log(
		`connected to ${config.server}; harnesses: ${Object.keys(config.harnesses).join(", ")}`,
	);
	let sweeping: Promise<unknown> | undefined;
	const clean = () => {
		if (!workspaces || sweeping) return;
		sweeping = sweep(workspaces, options.signal)
			.catch((e) => log(`clean-up failed: ${e}`))
			.finally(() => {
				sweeping = undefined;
			});
	};
	clean();
	const cleaning = setInterval(clean, 3_600_000);
	const running = new Set<Promise<unknown>>();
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
				{ waitMs: 20000 },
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
		log(
			`task ${task.id} attempt ${task.attempt} → ${task.agent.name} (${task.agent.harness})`,
		);
		const p = executeClaimed(plane, config, task, log, options)
			.then((f) =>
				log(
					`task ${task.id} ${f.outcome}${f.failureCode ? ` (${f.failureCode})` : ""}`,
				),
			)
			.catch((error) => log(`task ${task.id} report failed: ${error}`))
			.finally(() => running.delete(p));
		running.add(p);
	}
	clearInterval(cleaning);
	await Promise.allSettled(running);
	await sweeping;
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
	// Not only when nothing is left: a read that was given up may never end.
	process.exit();
}
