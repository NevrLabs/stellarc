import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Push } from "../../../packages/agents/src/protocol";

/** Push attribution collected from the harness workdir's git state (NEVR-199).
 * The node owns the workdir (D14); the plane never runs git. A push is a fact
 * git itself records durably: every `git push` appends an `update by push`
 * entry to the remote-tracking ref's reflog, with its own timestamp and the
 * pushed sha. A push adds its entry at the end, so the node notes the size of each
 * reflog before the harness spawns and, at finish, attributes what is behind it.
 * The size tells apart pushes in the same clock second as the run start (e.g. a
 * fast retry). If the file is another one by then, or was cut, all of it is read,
 * and the time of an entry tells what is old. A clone or fetch the harness did
 * mid-run writes different reflog messages and is not counted. No GitHub API at
 * this stage (the Kaneo-parity GitHub linkage owns that). */

const execFileAsync = promisify(execFile);

/** What the agent left may never answer. So even a file is read by a program of its
 * own: that can be stopped, a read in here cannot. */
const run = async (
	command: "git" | "tail",
	repo: string,
	args: ReadonlyArray<string>,
	signal: AbortSignal,
) => {
	const running = execFileAsync(command, [...args], {
		cwd: repo,
		// For the memory. More than that is unknown, like all that fails here.
		maxBuffer: 256 * 1024 * 1024,
		signal,
		killSignal: "SIGKILL",
	});
	// A child that git left behind may keep them open.
	const close = () => {
		running.child.stdout?.destroy();
		running.child.stderr?.destroy();
	};
	signal.addEventListener("abort", close);
	const { stdout } = await running.finally(() =>
		signal.removeEventListener("abort", close),
	);
	return stdout.split("\n").filter((l) => l.length > 0);
};
/** Only in the repo's own `.git`: never in the one around a broken repo. */
const git = (repo: string, signal: AbortSignal, ...args: string[]) =>
	run("git", repo, ["--git-dir=.git", ...args], signal);

/** What is at `path`, without opening it, or null if one of the errors `none`
 * says that nothing is. Rejects if nobody can tell. */
const look = (path: string, ...none: string[]) =>
	lstat(path).catch((error) => {
		if (none.includes(error.code)) return null;
		throw error;
	});

const FULL_SHA = /^[0-9a-f]{40}$/;
const PUSH_MARKER = "update by push";

/** Git repos whose pushes this workdir can produce: the workdir itself when
 * it is a repo, plus first-level subdirectories that are repos (the two ways
 * a harness checks out code: init at the root, or clone into a subdir).
 * Discovery is by `.git` presence only, so it can never crawl above the
 * workdir into the node's own repositories. */
async function repoCandidates(workdir: string): Promise<string[]> {
	const names = (await look(workdir, "ENOENT")) ? await readdir(workdir) : [];
	const out: string[] = [];
	for (const name of [".", ...names.filter((n) => !n.startsWith("."))]) {
		const dir = join(workdir, name);
		// If nobody can tell, it is one, and git will fail there.
		const found = look(join(dir, ".git"), "ENOENT", "ENOTDIR");
		if (await found.catch(() => true)) out.push(dir);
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
	const over = new Promise<never>((_, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason));
	});
	/** Also what has no end of its own: a look at a dead network drive, or a pipe
	 * that a child of git keeps open. */
	const known = <U>(where: string, reading: Promise<U>) =>
		Promise.race([reading, over]).catch((error) => {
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

/** The reflogs of each repo at run start, without the repos that were not there
 * yet. */
export type PushBaseline = Awaited<ReturnType<typeof snapshotPushState>>;

/** Note each remote-tracking ref's reflog, not its content, BEFORE the harness
 * spawns. */
export const snapshotPushState = (
	workdir: string,
	signal: AbortSignal,
	log: (m: string) => void,
) => readRepos(workdir, signal, log, (repo) => reflogs(repo, signal));

/** Pushes appended to the reflogs since the baseline, which was taken at `since`
 * (in seconds): one tuple per `update by push` entry. Refs created after the
 * baseline (mid-run clone) start from zero. A repo that was unknown then stays so. */
export async function collectPushes(
	workdir: string,
	baseline: PushBaseline,
	since: number,
	signal: AbortSignal,
	log: (m: string) => void,
): Promise<Push[]> {
	if (!baseline) return [];
	const found = await readRepos(workdir, signal, log, async (repo) => {
		const out: Push[] = [];
		const before = baseline.get(repo);
		if (before === null) return out;
		const remotes = await listRemotes(repo, signal);
		for (const [ref, now] of await reflogs(repo, signal)) {
			const url = remotes.get(ref.split("/")[2] ?? "");
			const was = before?.get(ref);
			// A push keeps the file. `git gc` writes a new one, and so does a ref that
			// is made again. The number alone may be used again.
			const same =
				was &&
				was.ino === now.ino &&
				was.birthtimeMs === now.birthtimeMs &&
				was.size <= now.size;
			const from = same ? was.size : 0;
			if (!url || now.size === from) continue;
			// Without the size nobody knows if one of the first second is old.
			const first = was?.ino && !same ? since + 1 : since;
			const args = ["-c", `+${from + 1}`, now.file];
			let old = 0;
			for (const line of await run("tail", repo, args, signal)) {
				const parsed = parseReflogLine(line);
				if (!parsed || parsed.message !== PUSH_MARKER) continue;
				if (parsed.atSec < first) {
					old++;
					continue;
				}
				out.push({
					commitSha: parsed.newSha,
					ref,
					remote: redactRemote(url),
					pushedAt: new Date(parsed.atSec * 1000).toISOString(),
				});
			}
			if (old)
				log(
					`pushes to ${ref} in ${repo} from before the run, not reported: ${old}`,
				);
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
	for (const line of await git(repo, signal, "remote", "-v")) {
		const m = line.match(/^([^\t]+)\t(\S+)\s+\(fetch\)$/);
		if (m) out.set(m[1], m[2]);
	}
	return out;
}

/** The remote-tracking refs of one repo (none before the first push), with what tells
 * their reflogs apart. Git says where those are: it may be a worktree. */
async function reflogs(repo: string, signal: AbortSignal) {
	const format = "--format=%(refname)";
	const refs = await git(repo, signal, "for-each-ref", "refs/remotes/", format);
	const [logs] = await git(repo, signal, "rev-parse", "--git-path", "logs");
	const files = refs.map(async (ref) => {
		const file = resolve(repo, logs, ref);
		// Not there e.g. for a clone before the first push.
		const found = await look(file, "ENOENT");
		if (found && !found.isFile()) throw new Error(`${file} is not a file`);
		const { size = 0, ino, birthtimeMs } = found ?? ({} as Partial<Stats>);
		return [ref, { file, size, ino, birthtimeMs }] as const;
	});
	return new Map(await Promise.all(files));
}
