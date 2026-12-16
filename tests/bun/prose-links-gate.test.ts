import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * NEVR-1068 — prose link and citation integrity gate.
 *
 * Rule: every relative markdown link and every repo-root-relative path
 * citation in agent-facing prose must resolve to a real file in the tree.
 * Stale citations are the drift class this gate exists to prevent: before
 * NEVR-1068 the sweep counted 48 broken links in docs/effect-v4 alone
 * (EFFECT-AGENTS.md pointed at `ai-docs/src/**` which never existed on this
 * branch; MIGRATION.md pointed at a `migration/` subdirectory that is flat
 * here), and docs/design/DESIGN_SYSTEM.md cited the v1 `ui/src/**` tree.
 *
 * The surfaces are exactly the sweep's inventory: README.md, docs/adrs/**,
 * docs/design/*.md (top level; shell/ is the mockup, not prose), and
 * docs/effect-v4/**. docs/scout/** is deliberately excluded — dated reports,
 * not rule-bearing prose — and so is everything else under docs/ that the
 * sweep did not name.
 *
 * Citations in code spans are checked only when they are unambiguous
 * repo-root-relative paths: leading root directory known, no placeholders
 * (`<T>`), no glob characters, and not inside a generated output directory
 * (dist/gen/target/…). Anything else is prose, not a path, and stays free.
 */

const ROOT = join(import.meta.dir, "..", "..");

const MD_LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const CODE_SPAN = /`([^`\n]+)`/g;
const ROOT_PREFIXES = [
	"docs/",
	"apps/",
	"packages/",
	"tests/",
	"tools/",
	"desktop/",
	"i18n/",
	".forge/",
];
const GENERATED_SEGMENTS = new Set([
	"dist",
	"gen",
	"target",
	"node_modules",
	".turbo",
	"coverage",
	"out",
	".next",
	"test-results",
	"__screenshots__",
	"__pycache__",
]);

/** The agent-facing prose surfaces the NEVR-1068 sweep inventories. */
function collectSurfaces(): string[] {
	const surfaces: string[] = ["README.md"];
	const walk = (dir: string) => {
		for (const entry of readdirSync(join(ROOT, dir), {
			withFileTypes: true,
		})) {
			const rel = `${dir}/${entry.name}`;
			if (entry.isDirectory()) walk(rel);
			else if (entry.name.endsWith(".md")) surfaces.push(rel);
		}
	};
	walk("docs/adrs");
	// docs/design: top-level docs only — shell/ is the HTML/CSS mockup.
	for (const entry of readdirSync(join(ROOT, "docs/design"), {
		withFileTypes: true,
	})) {
		if (entry.isFile() && entry.name.endsWith(".md")) {
			surfaces.push(`docs/design/${entry.name}`);
		}
	}
	walk("docs/effect-v4");
	return surfaces.sort();
}

/** A code-span string is a checkable citation only when it is an
 * unambiguous repo-root-relative path to source, not a template, glob, or
 * build output. */
function isCheckableCitation(raw: string): boolean {
	const s = raw.trim();
	if (s.includes(" ") || s.startsWith("/") || s.endsWith("/")) return false;
	if (/[<>*?]/.test(s)) return false;
	if (!ROOT_PREFIXES.some((p) => s.startsWith(p))) return false;
	const segments = s.split("/");
	if (segments.some((seg) => GENERATED_SEGMENTS.has(seg))) return false;
	return true;
}

/** Broken relative links and broken root-relative citations in one doc.
 * `fromDir` is the doc's directory relative to the repo root. */
function brokenCitations(text: string, fromDir: string): string[] {
	const bad: string[] = [];
	for (const m of text.matchAll(MD_LINK)) {
		const target = m[1];
		if (/^(https?:|mailto:|data:|#)/.test(target)) continue;
		const path = target.split("#")[0];
		if (!path) continue;
		if (!existsSync(join(ROOT, fromDir, path))) bad.push(`link ${target}`);
	}
	for (const m of text.matchAll(CODE_SPAN)) {
		const s = m[1].trim();
		if (!isCheckableCitation(s)) continue;
		if (!existsSync(join(ROOT, s))) bad.push(`citation ${s}`);
	}
	return bad;
}

test("NEVR-1068 surfaces: the sweep's inventory is what gets checked", () => {
	const surfaces = collectSurfaces();
	expect(surfaces.length).toBeGreaterThan(60);
	for (const must of [
		"README.md",
		"docs/adrs/0007-embedded-sync-engine.md",
		"docs/adrs/0018-stellarc-identity-provider.md",
		"docs/design/DESIGN_SYSTEM.md",
		"docs/design/VISION.md",
		"docs/design/agent-view-contracts.md",
		"docs/design/scope-roots.md",
		"docs/effect-v4/EFFECT-AGENTS.md",
		"docs/effect-v4/MIGRATION.md",
		"docs/effect-v4/ai-docs/index.md",
	]) {
		expect(surfaces, `${must} must be an audited surface`).toContain(must);
	}
	// The scout reports and the shell mockup are never surfaces.
	for (const never of surfaces) {
		expect(never.startsWith("docs/scout/")).toBe(false);
		expect(never.startsWith("docs/design/shell/")).toBe(false);
	}
});

test("NEVR-1068 baseline: every link and citation in agent-facing prose resolves", () => {
	for (const surface of collectSurfaces()) {
		const text = readFileSync(join(ROOT, surface), "utf8");
		const fromDir = surface.includes("/")
			? surface.slice(0, surface.lastIndexOf("/"))
			: ".";
		const bad = brokenCitations(text, fromDir);
		expect(
			bad,
			`${surface} must carry only resolving links and citations`,
		).toEqual([]);
	}
});

test("NEVR-1068 catch behaviour: a seeded broken link or citation reddens the checker", () => {
	const seeded = [
		"See [the spec](./nope-never-existed.md) for details.",
		"The tokens live in `apps/nope-never-existed/src/styles/app.css`.",
		"Valid: [EFFECT-AGENTS](./EFFECT-AGENTS.md), `docs/effect-v4/MIGRATION.md`,",
		"`apps/web/src/styles/app.css`, [external](https://example.com/x.md),",
		"`docs/adrs/<T>.spec.md`, `packages/kaneo*`, `apps/web/dist/client`.",
	].join("\n");
	const bad = brokenCitations(seeded, "docs/effect-v4");
	expect(bad, "the broken link is flagged").toContain(
		"link ./nope-never-existed.md",
	);
	expect(bad, "the broken citation is flagged").toContain(
		"citation apps/nope-never-existed/src/styles/app.css",
	);
	expect(bad, "exactly the two seeded breakages, nothing else").toHaveLength(2);
});
