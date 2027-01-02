import { expect, test } from "@playwright/test";

/** What the page's content policy (apps/stellarc-api/src/web.ts) refused: the
 * browser says it in the console. */
const refused: string[] = [];
test.beforeEach(({ page }) => {
	refused.length = 0;
	page.on("console", (message) => {
		if (message.text().includes("Content Security Policy"))
			refused.push(message.text());
	});
});
test.afterEach(() => expect(refused).toEqual([]));

/*
 * The whole way, on the real API and a real PostgreSQL (tests/helpers/real-web.ts). Only
 * Stellarc Auth is a stand-in, whose sign-in page asks for no password.
 */
test("sign in, make a board and three tickets, drag one, and it stays", async ({
	page,
}) => {
	await page.goto("/resources");
	await page.getByRole("link", { name: "Sign in" }).click();
	await page.getByRole("link", { name: "Ann Archer" }).click();
	await expect(page).toHaveURL("/resources?org=acme");
	await expect(page.getByText("No boards yet")).toBeVisible();

	await page
		.getByRole("main")
		.getByRole("button", { name: "New board" })
		.last()
		.click();
	const board = page.getByRole("dialog", { name: "New board" });
	await board.getByLabel("Name", { exact: true }).fill("Moon base");
	await expect(board.getByLabel("Ticket prefix")).toHaveValue("MOON");
	await board.getByRole("button", { name: "Create board" }).click();
	const column = (name: string) =>
		page.getByRole("region", { name, exact: true });
	const keys = (name: string) =>
		column(name)
			.locator("[data-key]")
			.evaluateAll((cards) => cards.map((c) => c.getAttribute("data-key")));

	for (const title of ["Dig a hole", "Build a dome", "Plant potatoes"]) {
		await column("To do").getByRole("button", { name: "Add ticket" }).click();
		const form = page.getByRole("dialog", { name: "New ticket" });
		await form.getByLabel("Title").fill(title);
		await form.getByRole("button", { name: "Create ticket" }).click();
		await expect(form).toHaveCount(0);
	}
	await expect
		.poll(() => keys("To do"))
		.toEqual(["MOON-1", "MOON-2", "MOON-3"]);

	const saved = page.waitForResponse((r) => r.url().endsWith("/move"));
	const target = page.locator('[data-key="MOON-1"]');
	await page
		.locator('[data-key="MOON-3"]')
		.dragTo(target, { targetPosition: { x: 20, y: 4 } });
	await expect
		.poll(() => keys("To do"))
		.toEqual(["MOON-3", "MOON-1", "MOON-2"]);
	expect((await saved).status()).toBe(200);
	// The preview of the card under the mouse would cover the next one.
	await page.mouse.move(0, 0);
	const done = page.waitForResponse((r) => r.url().endsWith("/move"));
	await page.locator('[data-key="MOON-1"]').dragTo(column("In progress"));
	expect((await done).status()).toBe(200);

	await page.reload();
	await expect.poll(() => keys("To do")).toEqual(["MOON-3", "MOON-2"]);
	expect(await keys("In progress")).toEqual(["MOON-1"]);

	// Somebody else gets one, and has a name.
	await page.locator('[data-key="MOON-2"]').click();
	const ticket = page.getByTestId("ticket");
	const assignee = ticket.getByRole("button", { name: "Assignee" });
	await assignee.click();
	await page.keyboard.type("zoe");
	await expect(page.getByRole("option")).toHaveText([/Zoë Quinn/]);
	const given = page.waitForResponse((r) => r.request().method() === "PATCH");
	await page.keyboard.press("Enter");
	expect((await given).status()).toBe(200);
	await page.reload();
	await expect(assignee).toContainText("Zoë Quinn");
	await expect(ticket).toContainText("by Ann Archer");
	await expect(page.getByTestId("notice")).toHaveCount(0);
});
