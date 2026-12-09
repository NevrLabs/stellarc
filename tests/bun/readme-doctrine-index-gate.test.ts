import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * NEVR-1068 — README doctrine index gate.
 *
 * Rule: the README's "Doctrine that governs this branch" index names every
 * file in docs/adrs/, and every name it cites exists. The README is the
 * agent's entry point ("Read in order"); before NEVR-1068 the index stopped
 * at ADR 0010 while the tree had already grown through 0018, so six
 * load-bearing decision records (BYO agents 0011, the strangler 0012, the
 * own-app pivot 0014, apps/arclet 0015, Drizzle 0016, the identity provider
 * 0018) were invisible to any agent that trusted the README. ADR citations
 * must be full filenames (`docs/adrs/0007-embedded-sync-engine.md`), not
 * stems or ranges — a stem or range cannot be resolved mechanically, which
 * is exactly how the index rotted silently.
 *
 * The ADRs themselves are decision records — class (b) law, never rewritten
 * by this gate. The gate only locks the index that points at them.
 */

const ROOT = join(import.meta.dir, "..", "..");
const ADR_DIR = join(ROOT, "docs", "adrs");
const ADR_CITATION = /docs\/adrs\/[A-Za-z0-9-]+\.md/g;

/** The ADR files that exist in the tree, repo-relative, sorted. */
function adrFiles(): string[] {
	return readdirSync(ADR_DIR)
		.filter((name) => name.endsWith(".md"))
		.map((name) => `docs/adrs/${name}`)
		.sort();
}

/** Drift between a README text and the real ADR set: ADRs the index
 * forgot (`missing`) and names the index invented (`phantom`). */
function doctrineIndexDiff(
	readmeText: string,
	files: string[],
): { missing: string[]; phantom: string[] } {
	const cited = [...new Set(readmeText.match(ADR_CITATION) ?? [])].sort();
	const real = new Set(files);
	return {
		missing: files.filter((f) => !cited.includes(f)),
		phantom: cited.filter((c) => !real.has(c)),
	};
}

test("NEVR-1068 baseline: the README doctrine index names every ADR, and only real ADRs", () => {
	const readme = readFileSync(join(ROOT, "README.md"), "utf8");
	const diff = doctrineIndexDiff(readme, adrFiles());
	expect(diff.missing, "every ADR file is indexed in the README").toEqual([]);
	expect(diff.phantom, "the README cites no ADR that does not exist").toEqual(
		[],
	);
	// The index must live in the doctrine section, not just anywhere.
	expect(readme.includes("## Doctrine that governs this branch")).toBe(true);
});

test("NEVR-1068 catch behaviour: a forgotten ADR and a phantom ADR both redden the diff", () => {
	const files = [
		"docs/adrs/0001-rewrite-charter-doctrine.md",
		"docs/adrs/0002-topology-and-stack.md",
	];
	const stale =
		"Read: `docs/adrs/0001-rewrite-charter-doctrine.md` and `docs/adrs/0099-never-existed.md`.";
	const diff = doctrineIndexDiff(stale, files);
	expect(diff.missing, "the un-indexed ADR is reported missing").toEqual([
		"docs/adrs/0002-topology-and-stack.md",
	]);
	expect(diff.phantom, "the invented ADR is reported phantom").toEqual([
		"docs/adrs/0099-never-existed.md",
	]);
	// The healthy text has no drift.
	const healthy = doctrineIndexDiff(
		"`docs/adrs/0001-rewrite-charter-doctrine.md`, `docs/adrs/0002-topology-and-stack.md`.",
		files,
	);
	expect(healthy).toEqual({ missing: [], phantom: [] });
});
