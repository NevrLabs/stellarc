import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

const ARTIFACTS = path.join(import.meta.dirname, ".artifacts");

/**
 * NEVR-433 shell proofs at 1440x900:
 *  1. shell renders (rail, sidebar + Recent, workspace)
 *  2. screenshots in both themes
 * This is the browser shell; desktop.spec.ts covers tabs and window buttons.
 */

/** The prerendered HTML is interactive only after React attaches; wait for it. */
async function hydrated(page: Page) {
	await expect(page.locator("html[data-hydrated='1']")).toBeAttached({
		timeout: 15000,
	});
}

test("shell renders rail, sidebar with pinned Recent, and workspace", async ({
	page,
}) => {
	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	await expect(page.getByTestId("search")).toBeVisible();
	await expect(page.getByTestId("avatar-initials")).toBeVisible();
	// NEVR-475: Menu owns its trigger chrome via the variant prop — the
	// rail's ported shell classes must land on the triggers themselves.
	await expect(page.locator(".rail button.org")).toBeVisible();
	await expect(page.locator(".rail button.avatar")).toBeVisible();
	await expect(page.getByTestId("rail-resources")).toHaveClass(/on/);
	await expect(page.getByTestId("recent-footer")).toBeVisible();
	await expect(page.getByTestId("board-body")).toBeVisible();
	await expect(page.locator(".card").first()).toBeVisible();
});

test("a sample build asks no server", async ({ page }) => {
	const asked: string[] = [];
	page.on("request", (request) => {
		const { pathname } = new URL(request.url());
		if (/^\/(auth|orgs)\//.test(pathname)) asked.push(pathname);
	});
	await page.goto("/resources?item=board-eng&peek=NEVR-421");
	await hydrated(page);
	await expect(page.locator(".card").first()).toBeVisible();
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await page.waitForTimeout(500);
	expect(asked).toEqual([]);
	expect(page.url()).not.toContain("org=");
	await expect(page.locator("#app a[href*='org=']")).toHaveCount(0);
});

test("captures 1440x900 screenshots in both themes", async ({
	page,
}, testInfo) => {
	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	await expect(page.locator(".card").first()).toBeVisible();
	await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
	const dark = path.join(ARTIFACTS, "shell-dark-graphite-1440x900.png");
	await page.screenshot({ path: dark, fullPage: false });
	await testInfo.attach("shell-dark-graphite", { path: dark });

	await page.getByTestId("avatar-initials").click();
	await page.getByRole("menuitem", { name: "Light mode" }).click();
	await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
	await expect(page.locator(".card").first()).toBeVisible();
	const light = path.join(ARTIFACTS, "shell-light-paper-1440x900.png");
	await page.screenshot({ path: light, fullPage: false });
	await testInfo.attach("shell-light-paper", { path: light });
});

test("a saved light theme survives reload without a hydration error", async ({
	page,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(e.message));
	await page.goto("/");
	await hydrated(page);
	await page.getByTestId("avatar-initials").click();
	await page.getByRole("menuitem", { name: "Light mode" }).click();
	await page.reload();
	await hydrated(page);
	await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
	expect(errors).toEqual([]);
});

test("apps rail switches apps and Ctrl+K jumps to an item", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	await page.getByTestId("rail-environments").click();
	await expect(page).toHaveURL(/\/environments\?item=tools/);
	await expect(page.getByTestId("rail-environments")).toHaveAttribute(
		"aria-current",
		"page",
	);

	await page.keyboard.press("Control+k");
	const palette = page.getByRole("dialog", { name: "Search" });
	await expect(palette).toBeVisible();
	await page.keyboard.type("zephyr");
	await page.keyboard.press("Enter");
	await expect(palette).toBeHidden();
	await expect(page).toHaveURL(/\/environments\?item=m-zephyr/);
});

test("rail inbox and Home search", async ({ page }) => {
	await page.goto("/environments?item=machines");
	await hydrated(page);
	await page.getByRole("link", { name: "Inbox, 3 unread" }).click();
	await expect(page.getByTestId("inbox-view")).toBeVisible();

	// The full search page is where a new tab opens; the rail has the button.
	await page.goto("/?item=search");
	await hydrated(page);
	await expect(page.getByTestId("search-view")).toBeVisible();
	await page.keyboard.type("roadmap");
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/resources\?item=art-roadmap/);
});

test("resources filter by who owns them", async ({ page }) => {
	await page.goto("/resources?item=overview");
	await hydrated(page);
	const rows = page.getByTestId("object-row");
	// The overview is one short list; a type's own page holds all of them.
	await expect(rows).toHaveCount(12);
	await page.goto("/resources?item=docs");
	await hydrated(page);
	await expect(rows).toHaveCount(4);
	const all = await rows.count();
	let split = 0;
	for (const kind of ["Individual", "Team", "Org"]) {
		await page.getByRole("button", { name: kind, exact: true }).click();
		await expect(rows.first()).toBeVisible();
		split += await rows.count();
	}
	// Every object has exactly one owner, so the three filters add up.
	expect(split).toBe(all);
	await page.goto("/resources?item=buckets");
	await hydrated(page);
	await page.getByRole("button", { name: "Individual", exact: true }).click();
	await expect(rows).toHaveCount(0);
	await expect(page.getByText("No buckets here")).toBeVisible();
});

test("board views all render from fixtures", async ({ page }) => {
	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	for (const view of [
		"list",
		"timeline",
		"backlog",
		"calendar",
		"agentwork",
		"mine",
	]) {
		if (view === "agentwork" || view === "mine")
			await page.getByRole("button", { name: /^Views/ }).click();
		await page.getByTestId(`bview-${view}`).click();
		await expect(page).toHaveURL(new RegExp(`view=${view}`));
		await expect(page.getByTestId(`${view}-body`)).toBeVisible();
	}
});

test("a browser gets no tabs or window bar, and links open in its own tabs", async ({
	page,
	context,
}) => {
	await page.goto("/resources");
	await hydrated(page);
	await expect(page.getByTestId("window-bar")).toHaveCount(0);
	await expect(page.getByTestId("tab")).toHaveCount(0);
	expect((await page.locator(".work").boundingBox())?.y).toBe(6);

	const opened = context.waitForEvent("page");
	await page.locator('[data-item="docs"]').click({ modifiers: ["Control"] });
	const other = await opened;
	await expect(other).toHaveURL(/\/resources\?item=docs/);
	await expect(page).toHaveURL(/\/resources$/);
	await other.close();

	await page.locator('[data-item="docs"]').click();
	await expect(page).toHaveURL(/item=docs/);
	await page.goBack();
	await expect(page).toHaveURL(/\/resources$/);
});

test("account menu lists servers, their account and organizations", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	await page.getByRole("button", { name: "Nevr Labs, stellarc.app" }).click();
	const noovoleum = page.getByRole("group", {
		name: /stellarc\.noovoleum\.example/,
	});
	await expect(noovoleum).toContainText("raisal@noovoleum.example");
	await noovoleum.getByRole("menuitem", { name: "Noovoleum" }).click();
	await expect(
		page.getByRole("button", { name: /^Noovoleum, / }),
	).toBeVisible();
});

test("hover shows a card, click opens a drawer you can link to", async ({
	page,
	context,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	const peek = page.getByTestId("peek");
	const card = page.locator('.card[data-key="NEVR-229"]');
	await card.hover();
	await expect(page.getByTestId("hover-card")).toContainText(
		"Builder as Engineering",
	);
	await card.click();
	await expect(peek.getByRole("heading", { level: 1 })).toHaveText(
		"Preserve partial transcript on interrupt",
	);
	await expect(page).toHaveURL(/item=board-eng&peek=NEVR-229/);
	await expect(page.getByTestId("board-body")).toBeVisible();
	// Beside the page, full height; the page gives up the width.
	expect(await peek.boundingBox()).toEqual({
		x: 1034,
		y: 6,
		width: 400,
		height: 888,
	});
	const work = await page.locator(".work").boundingBox();
	expect((work?.x ?? 0) + (work?.width ?? 0)).toBe(1028);
	expect(work?.height).toBe(888);
	// No board view is cut off by the narrower page.
	expect(
		await page
			.locator("[data-testid=view-tabs-scroller]")
			.evaluate((el) => el.scrollWidth - el.clientWidth),
	).toBe(0);

	// Links in the drawer have hover cards and open in the same drawer.
	const db = peek.locator('[data-ref="db-stellarc"]');
	await db.hover();
	await expect(page.getByTestId("hover-card")).toContainText("PostgreSQL 18");
	await db.click();
	await expect(peek.getByRole("heading", { level: 1 })).toHaveText("stellarc");
	// Links work both ways.
	await expect(peek.locator('[data-ref="NEVR-229"]')).toBeVisible();
	await expect(peek).not.toContainText("is working on this");
	await page.goBack();
	await expect(page).toHaveURL(/peek=NEVR-229/);

	await peek.getByRole("button", { name: "Copy link" }).click();
	await expect(peek.getByRole("button", { name: "Copied" })).toBeVisible();
	const link = await page.evaluate(() => navigator.clipboard.readText());
	expect(link).toMatch(/\/resources\?item=NEVR-229$/);

	await page.reload();
	await hydrated(page);
	await expect(peek).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(peek).toBeHidden();
	await expect(page).toHaveURL(/item=board-eng$/);

	await page.goto(link);
	await hydrated(page);
	await expect(page.getByTestId("entity-page")).toContainText(
		"Builder as Engineering is working on this",
	);
});

test("Escape closes an open menu before the drawer", async ({ page }) => {
	await page.goto("/resources?item=repos&peek=repo-stellarc");
	await hydrated(page);
	await page.getByTestId("avatar-initials").click();
	const menu = page.getByRole("menu");
	await expect(menu).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(menu).toBeHidden();
	await expect(page.getByTestId("peek")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("peek")).toBeHidden();
});

test("Home: start a session, answer an approval, see its context", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	const list = page.getByTestId("session-list");
	// Sessions waiting on you come first.
	await expect(list.locator("a").first()).toContainText("Approval");
	await list.locator("a").first().click();
	const approval = page.getByRole("region", { name: "Approval needed" });
	await expect(approval).toContainText(
		"bun run db:migrate --database stellarc --to 0042_agent_runs",
	);
	await approval.getByRole("button", { name: "Decline" }).click();
	await expect(approval).toBeHidden();
	await expect(page.getByText("You declined the command")).toBeVisible();

	await list.locator('[data-item="s-229"]').click();
	await page.getByRole("link", { name: "Context", exact: true }).click();
	await expect(page).toHaveURL(/item=s-229&view=context/);
	await expect(page.getByRole("heading", { name: "Context" })).toBeVisible();

	await page.locator('[data-item="new"]').click();
	const box = page.getByRole("textbox", { name: "Message" });
	await expect(box).toBeFocused();
	await box.fill("Tidy up [[repo-arclet]]");
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/item=s-\d+/);
	await expect(page.getByTestId("session").locator(".msg-user")).toHaveText(
		"Tidy up arclet",
	);
	await expect(page.getByText("No agent is connected yet")).toBeVisible();
	await expect(list.locator("a")).toHaveCount(8);
});

test("Ask popup knows the page, stays open, and continues in Home", async ({
	page,
}) => {
	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	await page.keyboard.press("Control+j");
	const popup = page.getByTestId("ask-popup");
	await expect(popup).toContainText("Engineering");
	const box = popup.getByRole("textbox", { name: "Message" });
	await expect(box).toBeFocused();
	// It covers the sidebar, never the page's own content area centre.
	const area = await popup.boundingBox();
	expect((area?.x ?? 0) + (area?.width ?? 0)).toBeLessThan(480);

	await page.locator('.card[data-key="NEVR-72"]').click();
	await expect(popup).toBeVisible();
	await expect(popup).toContainText("Tauri 2.12 verification pass");
	await box.fill("Move this to review");
	await page.keyboard.press("Enter");
	await expect(popup).toContainText("Move this to review");
	// Sent: it says who is acting, and stays about the ticket it was sent from.
	await expect(popup).toContainText("Builder as Raisal W");
	await page.locator('.card[data-key="NEVR-229"]').click();
	await expect(page).toHaveURL(/peek=NEVR-229/);
	await expect(popup.locator(".chip")).toHaveText(
		"Tauri 2.12 verification pass",
	);
	await popup.getByRole("link", { name: "Open in Home" }).click();
	await expect(page.getByTestId("session")).toContainText("Asked from");
	await expect(
		page.getByTestId("session").locator('[data-ref="NEVR-72"]').first(),
	).toBeVisible();
});

test("a session reopens where you stopped reading", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 600 });
	await page.goto("/resources?item=repos");
	await hydrated(page);
	await page.keyboard.press("Control+j");
	const popup = page.getByTestId("ask-popup");
	const ask = popup.getByRole("textbox", { name: "Message" });
	await ask.fill(Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n"));
	await page.keyboard.press("Enter");
	await popup.getByRole("link", { name: "Open in Home" }).click();

	const thread = page.getByTestId("thread");
	const latest = page.getByRole("button", { name: "Latest" });
	const top = () => thread.evaluate((el) => el.scrollTop);
	const toEnd = () =>
		thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
	await expect.poll(toEnd).toBeLessThan(2);
	await expect(latest).toBeHidden();

	await thread.evaluate((el) => {
		el.scrollTop = 300;
	});
	await expect(latest).toBeVisible();

	// Its other view, and back.
	await page.getByRole("link", { name: "Context", exact: true }).click();
	await expect(thread).toBeHidden();
	await page
		.getByRole("navigation", { name: "Session views" })
		.getByRole("link", { name: "Chat" })
		.click();
	await expect.poll(top).toBe(300);

	// Another page, with a message added while away.
	await page.getByTestId("rail-resources").click();
	await expect(thread).toBeHidden();
	await ask.fill("One more thing");
	await page.keyboard.press("Enter");
	await popup.getByRole("link", { name: "Open in Home" }).click();
	await expect(thread).toContainText("One more thing");
	await expect.poll(top).toBe(300);

	await latest.click();
	await expect.poll(toEnd).toBeLessThan(2);
	await expect(latest).toBeHidden();
});

test("an ask from a list keeps the list as its source", async ({ page }) => {
	await page.goto("/resources?item=repos");
	await hydrated(page);
	await page.keyboard.press("Control+j");
	const popup = page.getByTestId("ask-popup");
	const box = popup.getByRole("textbox", { name: "Message" });
	await box.fill("Which of these are stale?");
	// Closing the popup doesn't lose what you were writing.
	await page.keyboard.press("Escape");
	await expect(popup).toBeHidden();
	await page.keyboard.press("Control+j");
	await expect(box).toHaveValue("Which of these are stale?");
	await page.keyboard.press("Enter");
	await popup.getByRole("link", { name: "Open in Home" }).click();
	await page
		.getByTestId("session")
		.locator(".msg-about")
		.getByRole("link", { name: "Repos" })
		.click();
	await expect(page).toHaveURL(/\/resources\?item=repos/);
});

test("agents are always named with who they act as", async ({ page }) => {
	await page.goto("/?item=inbox");
	await hydrated(page);
	const inbox = page.getByTestId("inbox-view");
	await expect(inbox).toContainText("Reviewer as Design");
	await expect(
		page.getByTestId("session-list").locator('[data-item="s-scout"]'),
	).toContainText("Scout as Nevr Labs");
	await page.getByRole("button", { name: "People" }).click();
	await expect(inbox.locator(".it")).toHaveCount(1);
	await expect(inbox).toContainText("Faris");
	await page.goto("/resources?item=NEVR-229");
	await hydrated(page);
	await expect(page.getByTestId("entity-page")).toContainText(
		"Builder as Engineering is working on this",
	);
});

test("keyboard focus goes into the drawer and back to the link", async ({
	page,
}) => {
	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	const peek = page.getByTestId("peek");
	const card = page.locator('.card[data-key="NEVR-72"]');
	await card.focus();
	await page.keyboard.press("Enter");
	await expect(peek).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(peek.getByRole("link", { name: "Open page" })).toBeFocused();
	await peek.getByRole("button", { name: "Close preview" }).press("Enter");
	await expect(peek).toBeHidden();
	await expect(card).toBeFocused();

	// Escape closes a hover card first, the drawer after it.
	await card.press("Enter");
	await expect(peek).toBeFocused();
	await peek.locator('[data-ref="m-zephyr"]').hover();
	const hover = page.getByTestId("hover-card");
	await expect(hover).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(hover).toBeHidden();
	await expect(peek).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(peek).toBeHidden();
	await expect(card).toBeFocused();
});

test("a preview of nothing, or of the page itself, shows no drawer", async ({
	page,
}) => {
	const peek = page.getByTestId("peek");
	await page.goto("/resources?item=docs&peek=missing");
	await hydrated(page);
	await expect(page.getByTestId("object-row")).toHaveCount(4);
	await expect(peek).toBeHidden();
	await page.goto("/resources?item=NEVR-229&peek=NEVR-229");
	await hydrated(page);
	await expect(page.getByTestId("entity-page")).toBeVisible();
	await expect(peek).toBeHidden();

	// A link back to the page behind the drawer closes it.
	await page.goto("/resources?item=NEVR-229&peek=db-stellarc");
	await hydrated(page);
	await peek.locator('[data-ref="NEVR-229"]').click();
	await expect(peek).toBeHidden();
	await expect(page).toHaveURL(/item=NEVR-229$/);
});

test("search finds titles, and results are real links", async ({
	page,
	context,
}) => {
	await page.goto("/?item=search");
	await hydrated(page);
	await page.keyboard.type("partial transcript on");
	const hit = page.getByRole("option", { name: /NEVR-229/ });
	await expect(hit).toHaveAttribute("href", /item=NEVR-229/);
	const opened = context.waitForEvent("page");
	await hit.click({ modifiers: ["Control"] });
	const other = await opened;
	await expect(other).toHaveURL(/item=NEVR-229/);
	await expect(page).toHaveURL(/item=search/);
	await other.close();
	await hit.click();
	await expect(page).toHaveURL(/item=NEVR-229/);
	await page.goBack();
	await expect(page).toHaveURL(/item=search/);
	await expect(
		page.getByTestId("search-view").getByRole("combobox"),
	).toHaveValue("partial transcript on");
});

test("each page keeps its own scroll position", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 260 });
	await page.goto("/resources?item=boards");
	await hydrated(page);
	const top = () => page.locator(".work > .vp").evaluate((el) => el.scrollTop);
	const scrollTo = (y: number) =>
		page.locator(".work > .vp").evaluate((el, y) => {
			el.scrollTop = y;
		}, y);
	await scrollTo(60);
	await page.locator('[data-item="docs"]').click();
	await expect(page.getByTestId("object-row").first()).toHaveAttribute(
		"data-key",
		/doc-/,
	);
	await expect.poll(top).toBe(0);
	await page.goBack();
	await expect.poll(top).toBe(60);
	// A preview is not another page.
	await page.locator('[data-item="docs"]').click();
	await expect.poll(top).toBe(0);
	await scrollTo(40);
	await page.getByTestId("object-row").nth(1).click();
	await expect(page.getByTestId("peek")).toBeVisible();
	await expect.poll(top).toBe(40);
});

test("only you move a session: Latest shows whenever you are behind", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 600 });
	await page.goto("/resources?item=repos");
	await hydrated(page);
	await page.keyboard.press("Control+j");
	const popup = page.getByTestId("ask-popup");
	const ask = popup.getByRole("textbox", { name: "Message" });
	await ask.fill(Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n"));
	await page.keyboard.press("Enter");
	await popup.getByRole("link", { name: "Open in Home" }).click();
	const thread = page.getByTestId("thread");
	const latest = page.getByRole("button", { name: "Latest" });
	const top = () => thread.evaluate((el) => el.scrollTop);
	const views = page.getByRole("navigation", { name: "Session views" });

	// Reopened at the very top, where restoring causes no scroll event.
	await thread.evaluate((el) => {
		el.scrollTop = 0;
	});
	await expect(latest).toBeVisible();
	await views.getByRole("link", { name: "Context" }).click();
	await expect(thread).toBeHidden();
	await views.getByRole("link", { name: "Chat" }).click();
	await expect.poll(top).toBe(0);
	await expect(latest).toBeVisible();

	// A message from the popup doesn't move the page; the popup shows it.
	await ask.fill("Sent from the popup");
	await page.keyboard.press("Enter");
	await expect(thread).toContainText("Sent from the popup");
	await expect(popup.getByText("Sent from the popup")).toBeInViewport();
	expect(await top()).toBe(0);

	// One from the page's own box does.
	const own = page
		.getByTestId("session")
		.getByRole("textbox", { name: "Message" });
	await own.fill("Sent from here");
	await own.press("Enter");
	await expect(latest).toBeHidden();
	expect(await top()).toBeGreaterThan(300);

	// The popup stays inside a short window.
	await page.setViewportSize({ width: 1440, height: 420 });
	await expect
		.poll(async () => {
			const box = await popup.boundingBox();
			return box && box.y >= 0 && box.y + box.height <= 420;
		})
		.toBe(true);
});

test("narrow windows: nothing is cut off or hidden under the drawer", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1100, height: 900 });
	await page.goto("/resources?item=board-eng&peek=NEVR-229");
	await hydrated(page);
	const cutOff = await page
		.locator("[data-testid=board-header], [data-testid=view-tabs-scroller]")
		.evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth));
	expect(cutOff).toEqual([0, 0]);
	await page.goto("/?item=s-229&peek=NEVR-229");
	await hydrated(page);
	const seg = page.getByRole("navigation", { name: "Session views" });
	const peek = page.getByTestId("peek");
	const [a, b] = [await seg.boundingBox(), await peek.boundingBox()];
	expect((a?.x ?? 0) + (a?.width ?? 0)).toBeLessThanOrEqual(b?.x ?? 0);

	// The message box stays below the conversation, at any width.
	for (const width of [1440, 1280, 1100]) {
		await page.setViewportSize({ width, height: 900 });
		for (const url of ["/?item=s-229", "/?item=s-229&peek=NEVR-229"]) {
			await page.goto(url);
			await hydrated(page);
			const at = `${url} at ${width}`;
			const thread = await page.getByTestId("thread").boundingBox();
			const composer = await page
				.getByTestId("session")
				.locator(".composer")
				.boundingBox();
			expect(composer?.y, at).toBeGreaterThanOrEqual(
				(thread?.y ?? 0) + (thread?.height ?? 0),
			);
			expect(composer?.width, at).toBeGreaterThan(340);
			const cut = await page
				.locator(".work > .toolbar, .work > .toolbar .seg")
				.evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth));
			expect(cut, at).toEqual([0, 0]);
		}
	}

	// Narrower still: the drawer takes the page's place until it is closed.
	await page.setViewportSize({ width: 900, height: 900 });
	await expect(page.getByTestId("thread")).toBeHidden();
	expect((await peek.boundingBox())?.x).toBe(292);
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("thread")).toBeVisible();
});

test("sidebar: Inbox on top, actions in the header, the rest at the bottom", async ({
	page,
}) => {
	await page.goto("/?item=s-229");
	await hydrated(page);
	// No app name is cut off.
	const cut = page
		.locator(".rail-apps .lb")
		.evaluateAll((els) =>
			els
				.filter((el) => el.scrollWidth > el.clientWidth)
				.map((el) => el.textContent),
		);
	expect(await cut).toEqual([]);
	const side = page.getByRole("complementary", { name: "Home sidebar" });
	await expect(side.getByTestId("side-row")).toHaveText(["Inbox3"]);
	expect((await side.boundingBox())?.width).toBe(240);
	expect((await side.getByTestId("side-row").boundingBox())?.height).toBe(28);
	const colour = (selector: string) =>
		page.locator(selector).evaluate((el) => {
			let at: Element | null = el;
			while (
				at &&
				getComputedStyle(at).backgroundColor === "rgba(0, 0, 0, 0)"
			) {
				at = at.parentElement;
			}
			return at && getComputedStyle(at).backgroundColor;
		});
	expect(await colour(".side")).toBe(await colour(".rail"));

	const foot = page.getByTestId("side-foot");
	await foot.getByRole("button", { name: "Usage" }).click();
	await expect(page.getByTestId("usage")).toContainText("42% used");
	await page.keyboard.press("Escape");
	await foot.getByRole("link", { name: "My tickets" }).click();
	await expect(page.getByTestId("my-tickets-view")).toBeVisible();
	await side.getByRole("link", { name: "New session" }).click();
	await expect(page).toHaveURL(/item=new/);
});

test("sessions: settle, snooze, wake, and a message brings one back", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	const list = page.getByTestId("session-list");
	const shelf = (name: string) =>
		list.locator("details").filter({
			has: page.locator("summary > span:first-of-type", { hasText: name }),
		});
	const row = page.locator('.srow[data-item="s-419"]');
	await expect(shelf("Active").locator(row)).toBeVisible();

	// From the row, as you point at it.
	await row.hover();
	await shelf("Active")
		.locator(".srow-w")
		.filter({ has: row })
		.getByRole("button", { name: "Settle" })
		.click();
	await expect(shelf("Settled").locator(row)).toHaveCount(1);
	await expect(row).toBeHidden(); // the shelf is folded
	await shelf("Settled").locator("summary").click();
	await row.click();
	await expect(page).toHaveURL(/item=s-419/);
	await page.getByRole("textbox", { name: "Message" }).fill("One more thing");
	await page.keyboard.press("Enter");
	await expect(shelf("Active").locator(row)).toBeVisible();

	// From the header of the open session.
	const bar = page.locator("main .toolbar");
	await bar.getByRole("button", { name: "Snooze" }).click();
	await page.getByRole("menuitem", { name: "Until I wake it" }).click();
	await expect(shelf("Snoozed").locator(row)).toContainText("Until woken");
	await bar.getByRole("button", { name: "Wake now" }).click();
	await expect(shelf("Active").locator(row)).toBeVisible();

	// Waiting for your answer: nothing to put it away with.
	await list.locator('[data-item="s-421"]').click();
	await expect(
		page.getByRole("region", { name: "Approval needed" }),
	).toBeVisible();
	await expect(bar.getByRole("button", { name: "Snooze" })).toHaveCount(0);
	await expect(bar.getByRole("button", { name: "Settle" })).toHaveCount(0);
});

test("sessions: a tap on the end of a row opens it, and settles nothing", async ({
	browser,
}) => {
	const context = await browser.newContext({ hasTouch: true, isMobile: true });
	const page = await context.newPage();
	await page.goto("/");
	await hydrated(page);
	const row = page.locator('.srow[data-item="s-419"]');
	const box = await row.boundingBox();
	if (!box) throw new Error("no row");
	// Where the Settle button is for a mouse.
	await page.touchscreen.tap(box.x + box.width - 14, box.y + 14);
	await expect(page).toHaveURL(/item=s-419/);
	await expect(
		page.locator("main .toolbar").getByRole("button", { name: "Settle" }),
	).toBeVisible();
	await context.close();
});

test("session views: switch, customize by keyboard and by dragging, keep", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	const list = page.getByTestId("session-list");
	const groups = list.locator("summary > span:first-of-type");
	await expect(groups).toHaveText(["Active", "Working", "Snoozed", "Settled"]);
	const views = page.getByRole("button", { name: /^Session view/ });
	const choose = async (name: string) => {
		await views.click();
		await page.getByRole("menuitem", { name }).click();
	};
	await choose("Projects");
	await expect(groups).toHaveText([
		"stellarc",
		"arclet",
		"No project",
		"Snoozed",
		"Settled",
	]);
	const row = list.locator('[data-item="s-229"]');
	await expect(row).toContainText("fix/partial-transcript");
	await expect(row).toContainText("+121");
	await list.locator("summary").first().click();
	await expect(row).toBeHidden();
	await list.locator("summary").first().click();

	await choose("Customize this view");
	const editor = page.getByTestId("view-editor");
	const lane = (name: string) =>
		editor.getByRole("group", { name, exact: true });
	const grip = (name: string) =>
		editor.getByRole("button", { name: `Move ${name}`, exact: true });
	// Arrow keys: up from Hidden to Bottom, focus goes along.
	await grip("Ticket").focus();
	await page.keyboard.press("ArrowUp");
	await expect(
		lane("Bottom").getByRole("button", { name: "Move Ticket" }),
	).toBeFocused();
	await expect(row).toContainText("NEVR-229");
	// The title can't be hidden.
	for (let i = 0; i < 4; i++) await grip("Title").press("ArrowDown");
	await expect(
		lane("Hidden").getByRole("button", { name: "Move Title" }),
	).toHaveCount(0);
	for (let i = 0; i < 3; i++) await grip("Title").press("ArrowUp");

	// Drag the machine to the front of the bottom line.
	const from = await grip("Machine").boundingBox();
	const first = await lane("Bottom").locator(".ritem").first().boundingBox();
	if (!from || !first) throw new Error("nothing to drag");
	const drag = async () => {
		await page.mouse.move(from.x + 20, from.y + 10);
		await page.mouse.down();
		await page.mouse.move(from.x + 40, from.y - 10);
		await page.mouse.move(first.x + 4, first.y + 12, { steps: 4 });
		await expect(editor.locator(".drop")).toBeVisible();
	};
	await drag();
	await page.keyboard.press("Escape"); // lets go; the editor stays
	await expect(editor.locator(".drop")).toHaveCount(0);
	await page.mouse.up();
	await expect(
		lane("Hidden").getByRole("button", { name: "Move Machine" }),
	).toBeVisible();
	await drag();
	await page.mouse.up();
	await expect(lane("Bottom").locator(".ritem").first()).toContainText(
		"Machine",
	);
	await expect(row).toContainText("talos-tower");

	// Keep it as a view of your own; the preset can go back to how it came.
	await editor.getByRole("button", { name: "Save as new view" }).click();
	await editor.getByRole("textbox", { name: "Name" }).fill("My rows");
	await editor.getByRole("button", { name: "Status", exact: true }).click();
	await editor.getByRole("button", { name: "Done" }).click();
	await page.reload();
	await hydrated(page);
	await expect(views).toHaveAccessibleName("Session view: My rows");
	await expect(row).toContainText("talos-tower");
	await expect(groups).toHaveText(["Active", "Working", "Snoozed", "Settled"]);
	await choose("Projects");
	await choose("Customize this view");
	await editor.getByRole("button", { name: "Reset" }).click();
	await editor.getByRole("button", { name: "Done" }).click();
	await expect(row).not.toContainText("talos-tower");
	await choose("My rows");
	await choose("Customize this view");
	await editor.getByRole("button", { name: "Delete view" }).click();
	await expect(views).toHaveAccessibleName("Session view: Needs you first");
});

test("a custom app works through its allowed tools and nothing else", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	await page.getByTestId("rail-app-standup").click();
	await expect(page).toHaveURL(/\/apps\?item=app-standup/);
	await expect(page.locator(".side")).toHaveCount(0);
	const app = page.frameLocator("iframe.appframe");
	await expect(
		app.getByRole("heading", { name: "In review (2)" }),
	).toBeVisible();
	await app.getByRole("button", { name: "Move NEVR-229 to review" }).click();
	await expect(
		app.getByRole("heading", { name: "In review (3)" }),
	).toBeVisible();

	// Not allowed: refused. Allowed later: it gets through to the tool.
	await app.getByRole("button", { name: "Post summary" }).click();
	await expect(app.getByRole("status")).toHaveText(
		"Standup isn't allowed to use chat.post",
	);
	const views = page.getByRole("navigation", { name: "App views" });
	await views.getByRole("link", { name: "Settings" }).click();
	const calls = page.getByTestId("app-call");
	await expect(calls.first()).toContainText("chat.post");
	await expect(calls.first()).toContainText("Refused");
	await page.getByRole("switch", { name: /^Posts the summary/ }).click();
	await page.getByRole("switch", { name: /^Moves a ticket/ }).click();
	await views.getByRole("link", { name: "App", exact: true }).click();
	await app.getByRole("button", { name: "Post summary" }).click();
	await expect(app.getByRole("status")).toHaveText(
		"chat.post is not connected yet",
	);
	// Taken back: the very next call is refused, and the board didn't change.
	const moves = app.getByRole("button", { name: /^Move/ });
	const before = await moves.count();
	await moves.first().click();
	await expect(app.getByRole("status")).toHaveText(
		"Standup isn't allowed to use tickets.move",
	);
	await expect(moves).toHaveCount(before);

	// What it did is real: the board shows the ticket in review.
	await page.getByTestId("rail-resources").click();
	await page.locator('[data-item="boards"]').click();
	await page.locator('[data-key="board-eng"]').click();
	await page.locator('.card[data-key="NEVR-229"]').click();
	await expect(page.getByTestId("peek")).toContainText("In review");
});

test("an app's frame can't reach the page, storage or the network", async ({
	page,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(e.message));
	await page.goto("/apps?item=app-standup");
	await hydrated(page);
	await expect(
		page.frameLocator("iframe.appframe").getByRole("heading", { level: 1 }),
	).toBeVisible();
	expect(errors).toEqual([]);
	const frame = page.frames().find((f) => f.parentFrame() === page.mainFrame());
	if (!frame) throw new Error("no frame");
	const tried = await frame.evaluate(async (url) => {
		const attempt = async (what: () => unknown) => {
			try {
				await what();
				return "reached";
			} catch {
				return "blocked";
			}
		};
		return {
			parent: await attempt(() => window.parent.document.title),
			storage: await attempt(() => localStorage.length),
			cookie: await attempt(() => document.cookie),
			network: await attempt(() => fetch(url)),
			navigateTop: await attempt(() => {
				(window.top as Window).location.href = "about:blank";
			}),
		};
	}, page.url());
	expect(tried).toEqual({
		parent: "blocked",
		storage: "blocked",
		cookie: "blocked",
		network: "blocked",
		navigateTop: "blocked",
	});

	// It can't carry data out by sending itself to another address either.
	const sent: string[] = [];
	await page.route("**/leak*", (route) => {
		sent.push(route.request().url());
		return route.fulfill({ body: "leaked" });
	});
	await frame.evaluate((url) => {
		location.href = new URL("/leak?data=secret", url).href;
	}, page.url());
	await page.waitForTimeout(500);
	expect(sent).toEqual([]);
});

test("the rail and sidebar are resized by dragging, keys or a double-click", async ({
	page,
}) => {
	await page.goto("/apps?item=app-standup");
	await hydrated(page);
	const rail = page.getByRole("navigation", { name: "Apps", exact: true });
	const edge = page.getByRole("separator", { name: "Resize apps rail" });
	const width = async () => (await rail.boundingBox())?.width;
	const name = rail.getByTestId("rail-environments").locator(".lb");
	const icon = rail.getByTestId("rail-environments").locator("svg");
	const drag = async (what: typeof edge, to: number) => {
		const box = await what.boundingBox();
		if (!box) throw new Error("no edge");
		await page.mouse.move(box.x + 4, 400);
		await page.mouse.down();
		await page.mouse.move(to, 400, { steps: 5 });
		await page.mouse.up();
	};
	// Over the app's frame too, which would otherwise take the pointer.
	await drag(edge, 190);
	await expect.poll(width).toBe(200);
	const [a, b] = [await icon.boundingBox(), await name.boundingBox()];
	expect(b?.x ?? 0).toBeGreaterThan((a?.x ?? 0) + (a?.width ?? 0));
	await page.reload();
	await hydrated(page);
	await expect.poll(width).toBe(200);
	await drag(edge, 20);
	await expect.poll(width).toBe(52);
	await edge.focus();
	const widths = [];
	for (const key of ["Right", "Right", "Right", "Left", "Left", "Left"]) {
		await page.keyboard.press(`Arrow${key}`);
		widths.push(await width());
	}
	expect(widths).toEqual([88, 200, 200, 88, 52, 52]);
	await edge.dblclick();
	await expect.poll(width).toBe(88);

	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	await drag(page.getByRole("separator", { name: "Resize sidebar" }), 400);
	const side = page.getByRole("complementary", { name: "Resources sidebar" });
	await expect.poll(async () => (await side.boundingBox())?.width).toBe(312);
	// In a small window the edge says and moves what you see, and the width you
	// chose comes back with the room.
	const sideEdge = page.getByRole("separator", { name: "Resize sidebar" });
	const sideWidth = async () => (await side.boundingBox())?.width;
	await page.setViewportSize({ width: 900, height: 800 });
	await expect(sideEdge).toHaveAttribute("aria-valuenow", "240");
	await expect(sideEdge).toHaveAttribute("aria-valuemax", "240");
	await sideEdge.focus();
	await page.keyboard.press("ArrowRight");
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect.poll(sideWidth).toBe(312);
	await page.setViewportSize({ width: 900, height: 800 });
	await expect(sideEdge).toHaveAttribute("aria-valuenow", "240");
	await page.keyboard.press("ArrowLeft");
	await expect.poll(sideWidth).toBe(232);
	await page.setViewportSize({ width: 1440, height: 900 });
	await drag(sideEdge, 400);
	// At its widest, with a wide sidebar and the drawer open, nothing is cut off.
	await drag(edge, 200);
	await page.goto("/resources?item=board-eng&peek=NEVR-229");
	await hydrated(page);
	await expect.poll(width).toBe(200);
	for (const [size, beside] of [
		[1200, false],
		[1281, true],
		[1440, true],
	] as const) {
		await page.setViewportSize({ width: size, height: 800 });
		const work = page.locator(".work");
		await expect(work).toBeVisible({ visible: beside });
		const cut = await page
			.locator("[data-testid=view-tabs-scroller], .toolbar")
			.evaluateAll((els) =>
				els
					.filter((el) => el.scrollWidth > el.clientWidth)
					.map((el) => el.className),
			);
		expect(cut, `at ${size}`).toEqual([]);
	}
	// A small window has room for icons only, and nothing to drag.
	await page.setViewportSize({ width: 1100, height: 800 });
	await expect.poll(width).toBe(52);
	await expect(edge).toBeHidden();
});

test("an app with its own site: opens there, managed like any other", async ({
	page,
}) => {
	await page.goto("/apps");
	await hydrated(page);
	const inRail = page.getByTestId("rail-app-strata");
	await expect(inRail).toHaveAttribute("href", "https://strata.example.com");
	await expect(inRail).toHaveAttribute("target", "_blank");
	const gallery = page.getByTestId("app-gallery");
	await gallery.locator('[data-key="app-strata"]').click();
	const settings = page.getByTestId("settings-page");
	await expect(settings).toContainText(
		"https://strata.example.com/auth/callback",
	);
	await expect(settings).toContainText("strata:page:write");
	await expect(page.locator("iframe")).toHaveCount(0);
	const tool = settings.getByRole("switch", { name: /^Shows a ticket/ });
	await tool.click();
	await expect(tool).not.toBeChecked();

	await page.getByRole("link", { name: "Apps", exact: true }).first().click();
	const menu = page.getByRole("button", { name: "New app" });
	const outside = page.getByRole("menuitem", { name: "Add an outside app" });
	await menu.click();
	await outside.click();
	const form = page.getByRole("dialog", { name: "Add an outside app" });
	const fill = async (name: string, url: string) => {
		await form.getByLabel("Name").fill(name);
		await form.getByLabel("Site address").fill(url);
		await form.getByLabel("Redirect address").fill(`${url}/callback`);
		await form.getByRole("button", { name: "Add app" }).click();
	};
	await fill("Strata", "https://other.example.com");
	await expect(form.getByRole("alert")).toContainText("already an app");
	await fill("Auth", "https://other.example.com");
	await expect(form.getByRole("alert")).toContainText("another name");
	await fill("Build Board", "http://builds.example.com");
	await expect(form.getByRole("alert")).toContainText("https://");
	await fill("Build Board", "https://builds.example.com/#x");
	await expect(form.getByRole("alert")).toContainText("a # part");
	await fill("Build Board", "https://builds.example.com");
	await expect(page).toHaveURL(/item=app-build-board/);
	await expect(settings).toContainText("Nobody yet");
	await expect(page.getByTestId("rail-app-build-board")).toBeVisible();
});

test("settings: theme and app names", async ({ page }) => {
	await page.goto("/");
	await hydrated(page);
	await page.getByTestId("rail-settings").click();
	const html = page.locator("html");
	await page.getByRole("button", { name: "Light", exact: true }).click();
	await expect(html).toHaveAttribute("data-theme", "light");
	await page.getByRole("button", { name: "Sidebar", exact: true }).click();
	const rail = page.getByRole("navigation", { name: "Apps", exact: true });
	await expect.poll(async () => (await rail.boundingBox())?.width).toBe(200);
	await page.reload();
	await hydrated(page);
	await expect(html).toHaveAttribute("data-theme", "light");
	await expect(
		page.getByRole("button", { name: "Sidebar", exact: true }),
	).toHaveAttribute("aria-pressed", "true");
	await page.locator('[data-item="sign-in"]').click();
	await expect(page.getByTestId("settings-page")).toContainText(
		".well-known/openid-configuration",
	);
});

test("anyone can ask for an app; only an admin adds or changes an outside one", async ({
	page,
}) => {
	await page.goto("/apps");
	await hydrated(page);
	await page.getByRole("button", { name: "Nevr Labs, stellarc.app" }).click();
	await page.getByRole("menuitem", { name: "Homelab" }).click();
	const gallery = page.getByTestId("app-gallery");
	await gallery.locator('[data-key="app-photos"]').click();
	await expect(page.getByText("Only an organization admin")).toBeVisible();
	await expect(page.getByRole("switch")).toBeDisabled();

	await page.getByTestId("rail-apps").click();
	await page.getByRole("button", { name: "New app" }).click();
	const outside = page.getByRole("menuitem", { name: /Add an outside app/ });
	await expect(outside).toBeDisabled();
	await expect(outside).toContainText("Admins only");
	await page.getByRole("menuitem", { name: "Ask an agent for one" }).click();
	const message = page.getByRole("textbox", { name: "Message" });
	await expect(message).toBeFocused();
	await page.keyboard.type("tracks leave");
	await expect(message).toHaveValue("Make an app that tracks leave");
	// Starting another doesn't replace what you wrote.
	await page.getByTestId("rail-workflows").click();
	await page.getByRole("button", { name: "New workflow" }).click();
	await expect(message).toHaveValue("Make an app that tracks leave");
});

test("workflows: answer a waiting run, start one, switch a trigger", async ({
	page,
}) => {
	await page.goto("/");
	await hydrated(page);
	await page.getByTestId("rail-workflows").click();
	const waiting = page.getByRole("region", { name: "Needs you" });
	await waiting.getByRole("link", { name: /Release stellarc #42/ }).click();
	await expect(page).toHaveURL(/item=run-release-42/);
	const run = page.getByTestId("run-page");
	const step = (name: string) =>
		run.getByTestId("settings-row").filter({ hasText: new RegExp(`^${name}`) });
	await expect(step("Approve release")).toContainText("Needs you");
	await run.getByRole("button", { name: "Approve" }).click();
	await expect(step("Approve release")).toContainText("You approved it");
	await expect(run.getByRole("button", { name: "Approve" })).toHaveCount(0);

	// By hand it has your access, whoever owns the workflow.
	await run.getByRole("link", { name: "Release stellarc" }).click();
	await page.getByRole("button", { name: "Run now" }).click();
	await expect(page).toHaveURL(/item=run-release-43/);
	await expect(run).toContainText("With Raisal W's access");
	await expect(run.getByRole("status")).toContainText("Nothing runs until");

	await page.locator('[data-item="runs"]').click();
	await expect(page.getByTestId("run-row").first()).toContainText("#43");
	await page.getByRole("button", { name: "Failed" }).click();
	await expect(page.getByTestId("run-row")).toHaveCount(3);
	await page.locator('[data-key="run-review-116"]').click();
	await expect(step("Run the checks")).toContainText("2 type errors");
	await expect(step("Comment")).toContainText("Didn't run");

	await page.locator('[data-item="all"]').click();
	await page.locator('[data-key="wf-digest"]').click();
	await page.getByRole("switch", { name: "Weekdays at 09:00" }).click();
	await page.locator('[data-item="all"]').click();
	await expect(page.locator('[data-key="wf-digest"]')).toContainText("Off");
	// Nothing on the page is wider than it.
	await page.locator('[data-key="wf-release"]').first().click();
	await page.setViewportSize({ width: 900, height: 700 });
	expect(
		await page
			.locator(".work > .vp")
			.evaluate((el) => el.scrollWidth - el.clientWidth),
	).toBe(0);
});

test("another organization has none of this one's apps", async ({
	page,
	baseURL,
}) => {
	const outside: string[] = [];
	page.on("request", (r) => {
		const { protocol, host } = new URL(r.url());
		if (protocol.startsWith("http") && host !== new URL(baseURL ?? "").host) {
			outside.push(r.url());
		}
	});
	await page.goto("/apps?item=app-standup");
	await hydrated(page);
	await expect(page.locator("iframe")).toHaveCount(1);
	const switchTo = async (from: RegExp, to: string) => {
		await page.getByRole("button", { name: from }).click();
		await page.getByRole("menuitem", { name: to }).click();
	};
	await switchTo(/^Nevr Labs, /, "Noovoleum");
	await expect(page.locator("iframe")).toHaveCount(0);
	await expect(page.getByTestId("not-found")).toContainText("App not found");
	await expect(page.getByTestId("rail-app-standup")).toHaveCount(0);
	await page.getByRole("link", { name: "Go to Apps" }).click();
	await expect(page.getByTestId("app-gallery")).toContainText("No apps yet");
	await switchTo(/^Noovoleum, /, "Nevr Labs");
	await expect(page.getByTestId("rail-app-standup")).toBeVisible();

	// Sample data only: no sign-in, and nothing leaves the page.
	await page.getByTestId("avatar-initials").click();
	await expect(page.getByRole("menuitem", { name: /mode$/ })).toBeVisible();
	await expect(page.getByRole("menuitem", { name: /Sign/ })).toHaveCount(0);
	expect(outside).toEqual([]);
});

test("workflows: dead links say so, steps say what they wait for, rows fit", async ({
	page,
}) => {
	await page.goto("/workflows?item=run-release-999");
	await hydrated(page);
	await expect(page.getByTestId("not-found")).toContainText("Run not found");
	await page.getByRole("link", { name: "Go to Workflows" }).click();
	await page.locator('[data-key="wf-review"]').click();
	await expect(
		page.getByTestId("settings-row").filter({ hasText: "tickets.comment" }),
	).toContainText("Waits for Run the checks, Review");

	for (const [item, row] of [
		["all", ".wfrow"],
		["runs", ".runrow"],
		["wf-release", ".runrow"],
	]) {
		await page.goto(`/workflows?item=${item}&peek=NEVR-229`);
		await hydrated(page);
		for (const width of [1081, 1281, 1440]) {
			await page.setViewportSize({ width, height: 800 });
			const rows = await page.locator(row).evaluateAll((els) =>
				els.map((el) => ({
					over: el.scrollWidth - el.clientWidth,
					name: el.querySelector(".t")?.clientWidth ?? 0,
				})),
			);
			expect(rows.length).toBeGreaterThan(0);
			for (const { over, name } of rows) {
				expect(over, `${item} at ${width}`).toBeLessThanOrEqual(0);
				expect(name, `${item} at ${width}`).toBeGreaterThan(110);
			}
		}
	}
});
