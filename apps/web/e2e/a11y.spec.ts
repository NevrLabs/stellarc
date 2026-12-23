import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

/**
 * NEVR-150 a11y floor at 1440x900 (the existing `desktop` project):
 * axe must find ZERO serious/critical violations on the routes the shell
 * suite already drives — `/` (home / first-run) and `/resources?item=board-eng`
 * (the board surface). Moderate/minor findings are logged to the console but
 * do not fail; the full rule set is deferred (11-03 descope steer).
 *
 * If this floor goes red, the violation gets fixed in app source or filed as
 * its own follow-up issue — never baselined here, never weakened.
 */

/** The prerendered HTML is interactive only after React attaches; wait for it. */
async function hydrated(page: Page) {
	await expect(page.locator("html[data-hydrated='1']")).toBeAttached({
		timeout: 15000,
	});
}

const FLOOR = new Set(["critical", "serious"]);

/**
 * Run the full axe analysis, log everything below the floor, and return
 * only the violations the floor gates on.
 */
async function analyzeAtFloor(page: Page) {
	// A popup fading in is briefly fainter than it will be, and axe would measure
	// that. Endless animations (a pulsing dot) never finish, so they don't count.
	await page.evaluate(() =>
		Promise.allSettled(
			document
				.getAnimations()
				.filter(
					(a) =>
						a.effect?.getComputedTiming().endTime !== Number.POSITIVE_INFINITY,
				)
				.map((a) => a.finished),
		),
	);
	const { violations } = await new AxeBuilder({ page }).analyze();
	const gated: string[] = [];
	for (const v of violations) {
		const line = `${v.impact} ${v.id}: ${v.help} (${v.nodes.length} nodes, e.g. ${v.nodes[0]?.target.join(" ")})`;
		if (v.impact && FLOOR.has(v.impact)) {
			gated.push(line);
		} else {
			console.log(`[a11y:below-floor] ${line}`);
		}
	}
	return gated;
}

test("home / first-run has zero serious/critical axe violations", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	const gated = await analyzeAtFloor(page);
	expect(gated, "serious/critical axe violations on /").toEqual([]);
});

test("command palette has zero serious/critical axe violations", async ({
	page,
}) => {
	await page.goto("/environments?item=tools");
	await hydrated(page);
	await page.getByTestId("search").click();
	await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
	const gated = await analyzeAtFloor(page);
	expect(gated, "serious/critical axe violations in the palette").toEqual([]);
});

test("board surface has zero serious/critical axe violations", async ({
	page,
}) => {
	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	const gated = await analyzeAtFloor(page);
	expect(
		gated,
		"serious/critical axe violations on /resources?item=board-eng",
	).toEqual([]);
});

for (const url of [
	"/?item=search",
	"/?item=s-229",
	"/?item=s-421&peek=NEVR-421",
	"/resources?item=board-eng&peek=NEVR-229",
	"/resources?item=overview",
	"/environments?item=machines",
	"/apps",
	"/workflows",
	"/workflows?item=runs",
	"/workflows?item=wf-release",
	"/workflows?item=run-release-42",
	"/apps?item=app-standup",
	"/apps?item=app-standup&view=settings",
	"/apps?item=app-strata",
	"/settings",
	"/settings?item=sign-in",
]) {
	test(`${url} has zero serious/critical axe violations`, async ({ page }) => {
		await page.goto(url);
		await hydrated(page);
		expect(await analyzeAtFloor(page)).toEqual([]);
	});
}

test("the session view editor has zero serious/critical axe violations", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	await page.getByRole("button", { name: /^Session view/ }).click();
	await page.getByRole("menuitem", { name: "Customize this view" }).click();
	await expect(page.getByTestId("view-editor")).toBeVisible();
	expect(await analyzeAtFloor(page)).toEqual([]);
});
