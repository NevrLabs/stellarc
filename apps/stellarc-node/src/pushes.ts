import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Push } from "../../../packages/agents/src/protocol";

/** Push attribution collected from the harness workdir's git state (NEVR-199).
 * The node owns the workdir (D14); the plane never runs git. A push is a fact
 * git itself records durably: every `git push` appends an `update by push`
 * entry to the remote-tracking ref's reflog, with its own timestamp and the
 * pushed sha. The node snapshots each reflog's length before the harness
 * spawns and, at finish, attributes exactly the entries appended since —
 * count-based, so reflog timestamps being second-granular can never
 * misattribute a push that landed in the same clock second as the run start
 * (e.g. a fast retry), and a clone or fetch the harness did mid-run writes
 * different reflog messages and is never counted. No GitHub API at this stage
 * (the Kaneo-parity GitHub linkage owns that). */

const execFileAsync = promisify(execFile);

/** What the agent left may never answer, a FIFO for instance. So even a file is
 * read by a program of its own: that can be stopped, a read in here cannot. */
async function run(
	command: "git" | "cat",
	repo: string,
	args: ReadonlyArray<string>,
	signal: AbortSignal,
): Promise<string> {
	signal.throwIfAborted();
	const running = execFileAsync(command, [...args], {
		cwd: repo,
		// Git must not take a broken repo for the one around it.
		env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(repo) },
		// For the memory. A longer reflog is unknown, like all that fails here.
		maxBuffer: 256 * 1024 * 1024,
	});
	// The pipes too: a child that git left behind may keep them open.
	const stop = () => {
		running.child.kill("SIGKILL");
		running.child.stdout?.destroy();
		running.child.stderr?.destroy();
	};
	signal.addEventListener("abort", stop);
	try {
		const { stdout } = await running;
		signal.throwIfAborted();
		return stdout;
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

/** Whether something is there, without opening it. Rejects if nobody can tell. */
const isThere = (path: string) =>
	lstat(path).then(
		() => true,
		(error) => {
			if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
			throw error;
		},
	);

const FULL_SHA = /^[0-9a-f]{40}$/;
const PUSH_MARKER = "update by push";

/** Git repos whose pushes this workdir can produce: the workdir itself when
 * it is a repo, plus first-level subdirectories that are repos (the two ways
 * a harness checks out code: init at the root, or clone into a subdir).
 * Discovery is by `.git` presence only, so it can never crawl above the
 * workdir into the node's own repositories. */
async function repoCandidates(workdir: string): Promise<string[]> {
	const names = (await isThere(workdir)) ? await readdir(workdir) : [];
	const out: string[] = [];
	for (const name of [".", ...names.filter((n) => !n.startsWith("."))]) {
		const dir = join(workdir, name);
		// If nobody can tell, it is one, and git will fail there.
		if (await isThere(join(dir, ".git")).catch(() => true)) out.push(dir);
	}
	return out;
}

/** Reads every repo of the workdir, each on its own: one that never answers costs
 * the others nothing. What cannot be read is unknown, never empty: it is logged,
 * and null.
 * ponytail: all at once, a limit if a folder ever has hundreds of repos. */
async function readRepos<T>(
	workdir: string,
	signal: AbortSignal,
	log: (m: string) => void,
	read: (repo: string) => Promise<T>,
): Promise<ReadonlyMap<string, T | null> | null> {
	const known = <U>(where: string, reading: Promise<U>) =>
		reading.catch((error) => {
			log(`pushes in ${where} unknown: ${signal.reason ?? error}`);
			return null;
		});
	const repos = await known(workdir, repoCandidates(workdir));
	return (
		repos &&
		new Map(
			await Promise.all(
				repos.map(
					async (repo) => [repo, await known(repo, read(repo))] as const,
				),
			),
		)
	);
}

/** Reflog entry count per repo and remote-tracking ref at run start. Without the
 * repos that were not there yet: every push in them is new. */
export type PushBaseline = Awaited<ReturnType<typeof snapshotPushState>>;

/** Read each remote-tracking ref's reflog length BEFORE the harness spawns. */
export const snapshotPushState = (
	workdir: string,
	signal: AbortSignal,
	log: (m: string) => void,
) =>
	readRepos(workdir, signal, log, async (repo) => {
		const counts = new Map<string, number>();
		for await (const [ref, entries] of reflogs(repo, signal))
			counts.set(ref, entries.length);
		return counts;
	});

/** Pushes appended to the reflogs since the baseline: one tuple per
 * `update by push` entry. Refs created after the baseline (mid-run clone)
 * start from count zero. A repo that was unknown then stays so. */
export async function collectPushes(
	workdir: string,
	baseline: PushBaseline,
	signal: AbortSignal,
	log: (m: string) => void,
): Promise<Push[]> {
	if (!baseline) return [];
	const found = await readRepos(workdir, signal, log, async (repo) => {
		const out: Push[] = [];
		const before = baseline.get(repo);
		if (before === null) return out;
		const remotes = await listRemotes(repo, signal);
		for await (const [ref, entries] of reflogs(repo, signal)) {
			const url = remotes.get(ref.split("/")[2] ?? "");
			if (!url) continue;
			for (const line of entries.slice(before?.get(ref) ?? 0)) {
				const parsed = parseReflogLine(line);
				if (!parsed || parsed.message !== PUSH_MARKER) continue;
				out.push({
					commitSha: parsed.newSha,
					ref,
					remote: redactRemote(url),
					pushedAt: new Date(parsed.atSec * 1000).toISOString(),
				});
			}
		}
		return out;
	});
	return [...(found?.values() ?? [])].flatMap((pushes) => pushes ?? []);
}

/** Strip userinfo (`user:pass@`, `token@`) from a remote URL before it leaves
 * the node: credentials a harness embedded in its remote URL never reach the
 * plane (D16 — the plane stores references, never values). Handles scheme
 * URLs (`https://user:***@host/...`, `ssh://git@host/...`) and scp-style
 * (`user:pass@host:path`, `git@host:path`). */
export function redactRemote(url: string): string {
	return url
		.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@/]+@/, "$1")
		.replace(/^[^/@\s]+@(?=[^/]*:)/, "");
}

/** Raw reflog line: `<old> <new> <who> <email> <unix-ts> <tz>` TAB `<message>`. */
function parseReflogLine(line: string) {
	const [meta, message = ""] = line.split("\t");
	const parts = meta.trim().split(" ");
	if (parts.length < 6) return null;
	const newSha = parts[1];
	const atSec = Number(parts[parts.length - 2]);
	if (!FULL_SHA.test(newSha) || !Number.isFinite(atSec)) return null;
	return { newSha, atSec, message: message.trim() };
}

/** remote name → fetch URL. */
async function listRemotes(
	repo: string,
	signal: AbortSignal,
): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const text = await run("git", repo, ["remote", "-v"], signal);
	for (const line of text.split("\n")) {
		const m = line.match(/^([^\t]+)\t(\S+)\s+\(fetch\)$/);
		if (m) out.set(m[1], m[2]);
	}
	return out;
}

/** The remote-tracking refs of one repo (none before the first push) with the
 * lines of their reflogs. Git says where those are: it may be a worktree. */
async function* reflogs(
	repo: string,
	signal: AbortSignal,
): AsyncGenerator<[ref: string, entries: string[]]> {
	const lines = (text: string) => text.split("\n").filter((l) => l.length > 0);
	const git = (...args: string[]) => run("git", repo, args, signal);
	const refs = await git(
		"for-each-ref",
		"refs/remotes/",
		"--format=%(refname)",
	);
	if (!refs) return;
	const logs = (await git("rev-parse", "--git-path", "logs")).trim();
	for (const ref of lines(refs)) {
		const file = resolve(repo, logs, ref);
		// Not there e.g. for a clone before the first push.
		yield [
			ref,
			(await isThere(file))
				? lines(await run("cat", repo, ["--", file], signal))
				: [],
		];
	}
}
