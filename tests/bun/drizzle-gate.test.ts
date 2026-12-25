import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Drizzle has left this repository (ADR 0022), and no source file imports it
 * again. */

const ROOT = join(import.meta.dir, "..", "..");
const SOURCE = /\.[cm]?[jt]sx?$/;
/** The name of a Drizzle module, however it is loaded. */
const MODULE =
	/(["'`])[^"'`\s]*(?:drizzle-(?:orm|kit|adapter)|adapters\/drizzle)[^"'`\s]*\1/;

test("no source file imports Drizzle", () => {
	const files = spawnSync(
		"git",
		["ls-files", "-z", "-co", "--exclude-standard"],
		{ cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 },
	);
	expect(files.status, files.stderr).toBe(0);
	const sources = files.stdout
		.split("\0")
		.filter((path) => SOURCE.test(path) && existsSync(join(ROOT, path)));
	expect(sources.length).toBeGreaterThan(1000);
	expect(
		sources.filter((path) =>
			MODULE.test(readFileSync(join(ROOT, path), "utf8")),
		),
		"write plain SQL through Effect's client instead (ADR 0022)",
	).toEqual([]);
	const { dependencies, devDependencies } = JSON.parse(
		readFileSync(join(ROOT, "package.json"), "utf8"),
	);
	expect(
		Object.keys({ ...dependencies, ...devDependencies }).filter((name) =>
			name.includes("drizzle"),
		),
	).toEqual([]);
});

test("a new import is caught, however it is written", () => {
	const orm = `${"drizzle"}-orm`;
	for (const text of [
		`import { eq } from "${orm}";`,
		`import { eq } from "${orm}/pg-core";`,
		`import {\n\teq,\n} from '${orm}';`,
		`import "${orm}";`,
		`const orm = await import("${orm}");`,
		`const orm = require("${orm}");`,
		`export * from "${orm}";`,
		`import { x } from "better-auth/adapters/${"drizzle"}";`,
		`import { x } from "@better-auth/${"drizzle"}-adapter";`,
		`const orm = await import(/* later */ "${orm}");`,
		`require.resolve("${orm}");`,
		`mock.module("${orm}", () => ({}));`,
	])
		expect(MODULE.test(text), text).toBe(true);
	// Prose about it is not an import, nor is the folder of the migrations.
	for (const text of ["// was Drizzle", `"packages/kaneo-legacy/drizzle"`])
		expect(MODULE.test(text), text).toBe(false);
});
