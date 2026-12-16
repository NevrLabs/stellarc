import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * NEVR-1068 — README app inventory gate.
 *
 * Rule: the apps the README claims match the apps/ directory exactly — every
 * app tree in apps/ is mentioned in the README, and the README mentions no
 * app that does not exist. Before NEVR-1068 the README said "Three
 * deployables, nothing else yet" while apps/ had grown to nine trees (web,
 * gateway, node, auth, llmgw, toolgw on top of the original three); an agent
 * trusting the README would have missed the entire v2 expansion. The rule is
 * set-equality in both directions, so a new app cannot land without its
 * README row, and a removed app cannot leave a ghost row behind.
 */

const ROOT = join(import.meta.dir, "..", "..");
const APPS_DIR = join(ROOT, "apps");
const APP_CITATION = /apps\/[a-z0-9-]+/g;

/** The app trees that exist, sorted. */
function appDirs(): string[] {
	return readdirSync(APPS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
}

/** Drift between a README text and the real app set: apps the README
 * forgot (`missing`) and apps the README invented (`phantom`). */
function appInventoryDiff(
	readmeText: string,
	dirs: string[],
): { missing: string[]; phantom: string[] } {
	const cited = [...new Set(readmeText.match(APP_CITATION) ?? [])]
		.map((c) => c.slice("apps/".length))
		.sort();
	const real = new Set(dirs);
	return {
		missing: dirs.filter((d) => !cited.includes(d)).sort(),
		phantom: cited.filter((c) => !real.has(c)),
	};
}

test("NEVR-1068 baseline: the README app inventory matches apps/ exactly", () => {
	const readme = readFileSync(join(ROOT, "README.md"), "utf8");
	const diff = appInventoryDiff(readme, appDirs());
	expect(diff.missing, "every app tree is inventoried in the README").toEqual(
		[],
	);
	expect(diff.phantom, "the README invents no app").toEqual([]);
	// The known expansion is really there — the gate guards a live surface.
	expect(appDirs().length).toBeGreaterThanOrEqual(9);
});

test("NEVR-1068 catch behaviour: a forgotten app and a ghost app both redden the diff", () => {
	const dirs = ["web", "stellarc-api", "stellarc-ui"];
	const stale =
		"The deployables are `apps/stellarc-api` and `apps/stellarc-ghost`.";
	const diff = appInventoryDiff(stale, dirs);
	expect(diff.missing, "the un-inventoried app is reported missing").toEqual([
		"stellarc-ui",
		"web",
	]);
	expect(diff.phantom, "the ghost app is reported phantom").toEqual([
		"stellarc-ghost",
	]);
	const healthy = appInventoryDiff(
		"`apps/stellarc-api`, `apps/stellarc-ui`, `apps/web`.",
		dirs,
	);
	expect(healthy).toEqual({ missing: [], phantom: [] });
});
