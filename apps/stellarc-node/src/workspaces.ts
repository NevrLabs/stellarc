import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { harnessEnv } from "./runner";

/** Optional: gives each task its own copy of a repo and its database, through
 * the `stellarc-workspaces` program in ../workspaces. Agents that are not listed
 * keep their plain folder under `workRoot`. */
export interface WorkspacesConfig {
	/** Agent name → project. */
	readonly projects: Readonly<Record<string, string>>;
	/** Default: `stellarc-workspaces` from the PATH. */
	readonly command?: string;
}

const exec = promisify(execFile);

async function workspaces(
	config: WorkspacesConfig,
	args: ReadonlyArray<string>,
	timeout = 0,
	signal?: AbortSignal,
) {
	try {
		const { stdout } = await exec(
			config.command ?? "stellarc-workspaces",
			[...args],
			{
				timeout,
				signal,
				// Never our own token: what it starts, an agent can look into.
				env: harnessEnv({
					env: process.env.STELLARC_WORKSPACES_ROOT
						? { STELLARC_WORKSPACES_ROOT: process.env.STELLARC_WORKSPACES_ROOT }
						: {},
				}),
				maxBuffer: 16 * 1024 * 1024,
			},
		);
		return stdout;
	} catch (error) {
		const e = error as Error & { stderr?: string; stdout?: string };
		throw Object.assign(new Error(e.stderr?.trim() || e.message), {
			stdout: e.stdout,
		});
	}
}

/** The task's workspace. The same task gets the same one again, so a retry
 * continues in it. Whatever an earlier attempt left running there is ended
 * first: the plane gave the task to this attempt, so the old one has lost it.
 * An old attempt that comes late is refused.
 * Being stopped half-way is safe: the next call finishes it. */
export async function ensureWorkspace(
	config: WorkspacesConfig,
	project: string,
	run: string,
	attempt: number,
	signal: AbortSignal,
) {
	const out = await workspaces(
		config,
		["ensure", "--attempt", String(attempt), "--", project, run],
		300_000,
		signal,
	);
	const ws = JSON.parse(out) as { path: string; env: Record<string, string> };
	if (!(await stat(ws.path)).isDirectory())
		throw new Error(`${ws.path} is not a folder`);
	return ws;
}

/** Refuses to start on a machine that is not fit for it. */
export async function checkMachine(config: WorkspacesConfig) {
	const projects = Object.values(config.projects);
	const args = projects.flatMap((p) => ["--project", p]);
	const out = await workspaces(config, ["check", "--json", ...args]).catch(
		(error) => {
			// It exits with 1 when something is wrong, and still says what.
			if (error.stdout) return error.stdout as string;
			throw new Error(
				`workspaces are configured, but stellarc-workspaces does not run: ${error.message}`,
			);
		},
	);
	const report = JSON.parse(out) as {
		ok: boolean;
		checks: Array<{
			name: string;
			level: string;
			found: string;
			advice?: string;
		}>;
	};
	if (report.ok) return;
	const failed = report.checks.filter((c) => c.level === "fail");
	throw new Error(
		`this machine is not ready:\n${failed.map((c) => `  ${c.name}: ${c.found} -> ${c.advice ?? ""}`).join("\n")}`,
	);
}

/** Stopping it half-way is safe too. */
export const sweep = (config: WorkspacesConfig, signal?: AbortSignal) =>
	workspaces(config, ["sweep"], 600_000, signal);
