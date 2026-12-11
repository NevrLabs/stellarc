import { expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * NEVR-1068 — forge root debris gate.
 *
 * Rule: forge protocol files never land in the main checkout root. The
 * protocol (tools/forge/forge.py, SPEC GAP / QUESTION / PRE-AUTHORISED
 * clauses) directs agents to write `.forge-blocker.md`, `.forge-question.md`,
 * `.forge-deps-added.md` and `.forge-answer-*.md` at the root of THEIR
 * WORKTREE — never the main checkout. Two of those files accumulated at the
 * repo root anyway (a superseded STL-18 cycle-1 blocker and a no-op
 * deps-added record), and an STL-25 review once had to restore a deleted
 * one because nobody could tell debris from bookkeeping. The gate makes the
 * distinction mechanical: anything matching `.forge-…` at the repo root is
 * debris by the protocol's own definition; the driver's real state lives
 * under `.forge/` and is untouched by this rule.
 */

const ROOT = join(import.meta.dir, "..", "..");

/** Root-level files that match the forge worktree-protocol pattern. */
function rootDebris(dir: string): string[] {
	return readdirSync(dir)
		.filter((name) => /^\.forge[-.]/.test(name))
		.sort();
}

test("NEVR-1068 wiring: the law source exists (the forge protocol is real)", () => {
	expect(
		existsSync(join(ROOT, "tools", "forge", "forge.py")),
		"tools/forge/forge.py carries the protocol this gate enforces",
	).toBe(true);
	const protocol = readFileSync(
		join(ROOT, "tools", "forge", "forge.py"),
		"utf8",
	);
	expect(protocol).toContain("ROOT OF YOUR WORKTREE");
	expect(protocol).toContain(".forge-blocker.md");
});

test("NEVR-1068 baseline: the repo root carries no forge protocol debris", () => {
	expect(rootDebris(ROOT), "no .forge-* files at the repo root").toEqual([]);
	// The driver's state directory is not debris and stays untouched.
	expect(existsSync(join(ROOT, ".forge", "config.json"))).toBe(true);
	expect(existsSync(join(ROOT, ".forge", "driver.log"))).toBe(true);
});

test("NEVR-1068 catch behaviour: protocol debris in a root is flagged", () => {
	const scratch = mkdtempSync(join(tmpdir(), "nevr-1068-debris-"));
	try {
		writeFileSync(join(scratch, ".forge-blocker.md"), "# seeded debris\n");
		writeFileSync(join(scratch, ".forge-question.md"), "# seeded debris\n");
		writeFileSync(join(scratch, "README.md"), "# not debris\n");
		expect(rootDebris(scratch)).toEqual([
			".forge-blocker.md",
			".forge-question.md",
		]);
	} finally {
		rmSync(scratch, { force: true, recursive: true });
	}
});
