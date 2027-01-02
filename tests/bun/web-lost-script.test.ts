import { expect, test } from "bun:test";
import { isLostScript } from "../../apps/web/src/lib/lost-script";

test("a lost script is known by what each browser says, and nothing else is one", () => {
	const url = "https://stellarc.test/assets/settings-x.js";
	for (const message of [
		`Failed to fetch dynamically imported module: ${url}`,
		`error loading dynamically imported module: ${url}`,
		"Importing a module script failed.",
		"'text/html' is not a valid JavaScript MIME type.",
	])
		expect([message, isLostScript(message)]).toEqual([message, true]);
	for (const message of [
		"This tool can't be dynamically imported here",
		"Unable to preload CSS for /assets/index-x.css",
		undefined as never,
	])
		expect([message, isLostScript(message)]).toEqual([message, false]);
});
