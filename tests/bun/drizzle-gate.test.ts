import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Drizzle leaves this repository (ADR 0022). `drizzle-files.txt` names the
 * files that still import it, or Kaneo's client made with it. No other file may, and the list only shrinks:
 * a converted or deleted file leaves it, and nothing is ever added, measured
 * against the commit this branch shares with its base.
 */

const ROOT = join(import.meta.dir, "..", "..");
const LIST = "tests/bun/drizzle-files.txt";
const SOURCE = /\.[cm]?[jt]sx?$/;
/** The name of a Drizzle module, however it is loaded. */
const MODULE =
	/(["'`])[^"'`\s]*(?:drizzle-(?:orm|kit|adapter)|adapters\/drizzle)[^"'`\s]*\1/;
/** Kaneo's Drizzle client and tables: `db.query` needs no import of its own. */
const CLIENT =
	/(["'`])(?:(?:\.{1,2}\/)+(?:[\w-]+\/)*|[^"'`\s]*kaneo-legacy\/src\/)database(?:\/(?:index|schema|relations))?(?:\.ts)?\1/;
const usesDrizzle = (path: string, text: string) =>
	MODULE.test(text) || (path.startsWith("packages/kaneo") && CLIENT.test(text));

const lines = (text: string) => text.split("\n").filter(Boolean);

const git = (...args: string[]) => {
	const run = spawnSync("git", args, {
		cwd: ROOT,
		encoding: "utf8",
		maxBuffer: 1 << 26,
	});
	return { ok: run.status === 0, out: run.stdout ?? "", err: run.stderr };
};

/** `base` is null when the base has no list yet. */
function violations(
	sources: ReadonlyMap<string, string>,
	listed: string[],
	base: string[] | null,
) {
	const importing = [...sources]
		.filter(([path, text]) => usesDrizzle(path, text))
		.map(([path]) => path);
	return {
		unlisted: importing.filter((path) => !listed.includes(path)),
		stale: listed.filter((path) => !importing.includes(path)),
		added: base ? listed.filter((path) => !base.includes(path)) : [],
	};
}

/** The list at the commit this branch shares with its base. */
function listAtBase(): string[] | null {
	const branch =
		process.env.GITHUB_BASE_REF?.trim() ||
		process.env.GITHUB_REF_NAME?.trim() ||
		"main";
	const base = git("merge-base", `origin/${branch}`, "HEAD");
	expect(base.ok, `no common commit with origin/${branch}: ${base.err}`).toBe(
		true,
	);
	const at = `${base.out.trim()}:${LIST}`;
	if (!git("cat-file", "-e", at).ok) return null;
	const shown = git("show", at);
	expect(shown.ok, shown.err).toBe(true);
	return lines(shown.out);
}

test("only the listed files import Drizzle, and the list only shrinks", () => {
	const files = git("ls-files", "-z", "-co", "--exclude-standard");
	expect(files.ok, files.err).toBe(true);
	const sources = new Map(
		files.out
			.split("\0")
			.filter((path) => SOURCE.test(path) && existsSync(join(ROOT, path)))
			.map((path) => [path, readFileSync(join(ROOT, path), "utf8")]),
	);
	const found = violations(
		sources,
		lines(readFileSync(join(ROOT, LIST), "utf8")),
		listAtBase(),
	);
	expect(
		found.unlisted,
		"write plain SQL through Effect's client instead (ADR 0022)",
	).toEqual([]);
	expect(found.stale, `no longer imports Drizzle: remove from ${LIST}`).toEqual(
		[],
	);
	expect(found.added, `${LIST} may only shrink`).toEqual([]);
});

test("a new file, a converted file and a longer list are each caught", () => {
	const orm = `${"drizzle"}-orm`;
	const old = `import { eq } from "${orm}";`;
	const check = (files: Record<string, string>, listed: string[]) =>
		violations(new Map(Object.entries(files)), listed, ["old.ts"]);
	const nothing = { unlisted: [], stale: [], added: [] };
	expect(check({ "old.ts": old }, ["old.ts"])).toEqual(nothing);
	for (const text of [
		`import { eq } from "${orm}/pg-core";`,
		`import {\n\teq,\n} from '${orm}';`,
		`import "${orm}";`,
		`const orm = await import("${orm}");`,
		`const orm = require("${orm}");`,
		`export * from "${orm}";`,
		`import { x } from "better-auth/adapters/${"drizzle"}";`,
		`const orm = await import(/* later */ "${orm}");`,
		`require.resolve("${orm}");`,
		`mock.module("${orm}", () => ({}));`,
	])
		expect(check({ "old.ts": old, "new.ts": text }, ["old.ts"]), text).toEqual({
			...nothing,
			unlisted: ["new.ts"],
		});
	expect(check({ "old.ts": old, "new.ts": old }, ["old.ts", "new.ts"])).toEqual(
		{ ...nothing, added: ["new.ts"] },
	);
	expect(check({ "old.ts": "// SQL now" }, ["old.ts"])).toEqual({
		...nothing,
		stale: ["old.ts"],
	});
	expect(check({}, ["old.ts"])).toEqual({ ...nothing, stale: ["old.ts"] });
	// Kaneo's client counts too: it is Drizzle without the word.
	const kaneo = "packages/kaneo-legacy/src/new.ts";
	for (const from of [
		"./database",
		"../../database/schema",
		"../database/index",
	])
		expect(
			check({ "old.ts": old, [kaneo]: `import db from "${from}";` }, [
				"old.ts",
			]),
			from,
		).toEqual({ ...nothing, unlisted: [kaneo] });
	expect(
		check(
			{
				"old.ts": old,
				[kaneo]: `import { runSql } from "./database/effect-sql";`,
			},
			["old.ts"],
		),
	).toEqual(nothing);
	// Prose about it is not an import.
	expect(
		check({ "old.ts": old, "a.ts": "// was Drizzle" }, ["old.ts"]),
	).toEqual(nothing);
});
