import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

/** The desktop shell, with Tauri's bridge faked and its calls recorded. */
type Bridge = Window & { calls: string[] };

test.beforeEach(async ({ page }) => {
	await page.addInitScript(() => {
		const calls: string[] = [];
		Object.assign(window, {
			isTauri: true,
			calls,
			__TAURI_INTERNALS__: {
				metadata: { currentWindow: { label: "main" } },
				invoke: async (cmd: string) => void calls.push(cmd),
			},
		});
	});
});

/** The prerendered HTML is interactive only after React attaches; wait for it. */
async function hydrated(page: Page) {
	await expect(page.locator("html[data-hydrated='1']")).toBeAttached({
		timeout: 15000,
	});
}

const height = async (page: Page) =>
	(await page.getByTestId("window-bar").boundingBox())?.height;

test("window buttons work and keep their place with 20 tabs open", async ({
	page,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(e.message));
	await page.goto("/resources?item=board-eng");
	await hydrated(page);
	const buttons = page.getByTestId("window-buttons");
	const before = await buttons.boundingBox();
	expect((before?.x ?? 0) + (before?.width ?? 0)).toBe(1440);
	for (let i = 2; i <= 20; i++) {
		await page.getByTestId("newtab").click();
		await expect(page.getByTestId("tab")).toHaveCount(i);
	}
	expect(await buttons.boundingBox()).toEqual(before);
	const last = await page
		.getByRole("button", { name: "Hide tabs" })
		.boundingBox();
	expect((last?.x ?? 0) + (last?.width ?? 0)).toBeLessThan(before?.x ?? 0);

	for (const name of ["Minimize", "Maximize", "Close window"]) {
		await page.getByRole("button", { name }).click();
	}
	const calls = await page.evaluate(() => (window as unknown as Bridge).calls);
	expect(calls).toEqual([
		"plugin:window|minimize",
		"plugin:window|toggle_maximize",
		"plugin:window|close",
	]);
	expect(errors).toEqual([]);
});

test("hidden tabs are thin lines that open on hover, and stay hidden", async ({
	page,
}) => {
	await page.goto("/resources?item=overview");
	await hydrated(page);
	await page.locator('[data-item="docs"]').click({ modifiers: ["Control"] });
	const tabs = page.getByTestId("tab");
	const away = () => page.mouse.move(700, 600);
	await page.getByRole("button", { name: "Hide tabs" }).click();
	await away();
	const lines = async () => (await tabs.first().boundingBox())?.height;
	await expect.poll(lines).toBe(3);
	const { violations } = await new AxeBuilder({ page }).analyze();
	expect(
		violations
			.filter((v) => v.impact === "serious" || v.impact === "critical")
			.map((v) => v.id),
	).toEqual([]);

	// The window buttons stay in the window bar, above the page.
	const buttons = await page.getByTestId("window-buttons").boundingBox();
	const work = await page.locator(".work").boundingBox();
	expect(buttons?.y).toBe(0);
	expect(buttons?.height).toBe(30);
	expect(work?.y).toBe(30);

	// Hover grows the lines up into tabs inside the bar. Nothing else moves.
	const line = await tabs.first().boundingBox();
	const bottom = (line?.y ?? 0) + (line?.height ?? 0);
	await page.mouse.move((line?.x ?? 0) + 20, 5);
	await expect.poll(lines).toBe(26);
	const grown = await tabs.first().boundingBox();
	expect((grown?.y ?? 0) + (grown?.height ?? 0)).toBe(bottom);
	expect(grown?.x).toBe(line?.x);
	expect(await height(page)).toBe(30);
	expect(await page.locator(".work").boundingBox()).toEqual(work);
	expect(await page.getByTestId("window-buttons").boundingBox()).toEqual(
		buttons,
	);
	await page.mouse.click((line?.x ?? 0) + 20, 15);
	await expect(page).toHaveURL(/item=overview/);
	await away();
	await expect.poll(lines).toBe(3);

	await page.reload();
	await hydrated(page);
	await away();
	await expect.poll(lines).toBe(3);
	await page.mouse.move(700, 5);
	await page.getByRole("button", { name: "Keep tabs open" }).click();
	await away();
	await expect.poll(() => height(page)).toBe(42);
});

test("tabs: links stay in the tab, Ctrl+click adds one, reload keeps them", async ({
	page,
}) => {
	const tabs = page.getByTestId("tab");
	const active = page.locator("[data-testid=tab].on");
	const row = (id: string) => page.locator(`[data-item="${id}"]`);
	await page.goto("/resources?item=boards");
	await hydrated(page);
	await expect(tabs).toHaveCount(1);

	await row("repos").click();
	await expect(active).toHaveText("Repos");
	await expect(tabs).toHaveCount(1);

	await row("docs").click({ modifiers: ["Control"] });
	await expect(tabs).toHaveCount(2);
	await expect(active).toHaveText("Docs");
	await expect(page.getByTestId("object-list")).toBeVisible();

	// A page that is already open comes forward instead of opening twice.
	await row("boards").click();
	await row("repos").click();
	await expect(tabs).toHaveCount(2);
	await expect(tabs.first()).toHaveClass(/on/);

	await page.reload();
	await hydrated(page);
	await expect(tabs).toHaveCount(2);
	await expect(active).toHaveText("Repos");

	await active.getByRole("button", { name: "Repos", exact: true }).click({
		button: "middle",
	});
	await expect(tabs).toHaveCount(1);
	await expect(page).toHaveURL(/item=boards/);
	await expect(page.getByTestId("tab-close")).toHaveCount(0);
});

test("Back returns to the previous page in the same tab", async ({ page }) => {
	await page.goto("/resources?item=boards");
	await hydrated(page);
	await page.locator('[data-item="docs"]').click();
	await expect(page).toHaveURL(/item=docs/);
	await page.goBack();
	await expect(page).toHaveURL(/item=boards/);
	await expect(page.getByTestId("tab")).toHaveText(["Boards"]);
});

test("Back after closing a tab leaves the other tabs alone", async ({
	page,
}) => {
	const tabs = page.getByTestId("tab");
	const row = (id: string) => page.locator(`[data-item="${id}"]`);
	await page.goto("/resources?item=boards");
	await hydrated(page);
	await row("docs").click({ modifiers: ["Control"] });
	await expect(tabs).toHaveText(["Boards", "Docs"]);
	await page.getByRole("button", { name: "Close Docs" }).click();
	await expect(tabs).toHaveText(["Boards"]);
	await page.goBack();
	await expect(page).toHaveURL(/item=boards/);
	await expect(tabs).toHaveText(["Boards"]);

	// Further back than the close: the closed tab returns, nothing is replaced.
	await row("docs").click({ modifiers: ["Control"] });
	await row("repos").click();
	await expect(tabs).toHaveText(["Boards", "Repos"]);
	await page.getByRole("button", { name: "Close Repos" }).click();
	await expect(tabs).toHaveText(["Boards"]);
	await page.goBack();
	await expect(page).toHaveURL(/item=docs/);
	await expect(tabs).toHaveText(["Boards", "Docs"]);
	await page.goForward();
	await expect(tabs.first()).toHaveClass(/on/);
	await expect(tabs).toHaveText(["Boards", "Docs"]);
});

test("Back stays in its own tab when two tabs show the same page", async ({
	page,
}) => {
	const tabs = page.getByTestId("tab");
	const row = (id: string) => page.locator(`[data-item="${id}"]`);
	await page.goto("/resources?item=docs");
	await hydrated(page);
	await row("docs").click({ modifiers: ["Control"] });
	await expect(tabs).toHaveText(["Docs", "Docs 2"]);
	await row("repos").click();
	await expect(tabs).toHaveText(["Docs", "Repos"]);
	await page.goBack();
	await expect(tabs).toHaveText(["Docs", "Docs 2"]);
	await expect(tabs.nth(1)).toHaveClass(/on/);
});

test("damaged saved tabs are dropped", async ({ page }) => {
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(e.message));
	await page.goto("/resources?item=docs");
	await hydrated(page);
	const docs = { id: 1, url: "/resources?item=docs" };
	const repos = { id: 1, url: "/resources?item=repos" };
	for (const saved of [
		{ tabs: [docs, repos], activeId: 1 },
		{ tabs: [docs], activeId: 9 },
		{ tabs: [], activeId: 0 },
		{ tabs: [{ id: 1, url: 5 }], activeId: 1 },
		{ tabs: "x", activeId: 1 },
	]) {
		await page.evaluate((s) => {
			history.replaceState(null, "");
			sessionStorage.setItem("stellarc.tabs", s);
		}, JSON.stringify(saved));
		await page.reload();
		await hydrated(page);
		await expect(page.getByTestId("tab")).toHaveText(["Docs"]);
	}
	expect(errors).toEqual([]);
});

test("each tab keeps its own search, filter and draft", async ({ page }) => {
	const tabs = page.getByTestId("tab");
	const show = (n: number) => tabs.nth(n).locator(".tab-btn").click();
	await page.goto("/?item=search");
	await hydrated(page);
	const box = page.getByTestId("search-view").getByRole("combobox");
	await box.fill("roadmap");
	await page.getByTestId("newtab").click();
	await expect(tabs).toHaveText(["Search", "Search 2"]);
	await expect(box).toHaveValue("");
	await expect(box).toBeFocused();
	await show(0);
	await expect(box).toHaveValue("roadmap");

	await page.goto("/resources?item=repos");
	await hydrated(page);
	const individual = page.getByRole("button", { name: "Individual" });
	await individual.click();
	await page.locator('[data-item="buckets"]').click({ modifiers: ["Control"] });
	await expect(individual).toHaveAttribute("aria-pressed", "false");
	await page.getByRole("button", { name: "Repos", exact: true }).click();
	await expect(individual).toHaveAttribute("aria-pressed", "true");

	await page.goto("/?item=s-229");
	await hydrated(page);
	const draft = page.getByRole("textbox", { name: "Message" });
	await draft.fill("Not sent yet");
	await page.getByTestId("newtab").click();
	await expect(draft).toBeHidden();
	await page
		.getByRole("button", { name: "Preserve partial transcript", exact: true })
		.click();
	await expect(draft).toHaveValue("Not sent yet");
});

test("a preview opens and closes in its own tab", async ({ page }) => {
	const tabs = page.getByTestId("tab");
	const peek = page.getByTestId("peek");
	const doc = page.locator('[data-key="doc-contracts"]');
	const docs = page.locator('[data-item="docs"]');
	await page.goto("/resources?item=docs");
	await hydrated(page);
	await docs.click({ modifiers: ["Control"] });
	await expect(tabs).toHaveCount(2);

	// Both tabs show Docs; the preview belongs to the second.
	await doc.click();
	await expect(peek).toBeVisible();
	await page.getByRole("button", { name: "Close preview" }).click();
	await expect(peek).toBeHidden();
	await expect(tabs.nth(1)).toHaveClass(/on/);

	// Previewing the same thing in the other tab stays there too.
	await doc.click();
	await expect(peek).toBeVisible();
	await tabs.first().locator(".tab-btn").click();
	await expect(peek).toBeHidden();
	await doc.click();
	await expect(peek).toBeVisible();
	await expect(tabs.first()).toHaveClass(/on/);
	await page.keyboard.press("Escape");
	await expect(peek).toBeHidden();

	// A page that is open with a preview comes forward with it.
	await page.locator('[data-item="repos"]').click();
	await expect(tabs).toHaveText(["Repos", "Docs"]);
	await docs.click();
	await expect(tabs.nth(1)).toHaveClass(/on/);
	await expect(peek).toBeVisible();
});

test("an app's bare address is its first page", async ({ page }) => {
	await page.goto("/resources");
	await hydrated(page);
	const overview = page.locator('[data-item="overview"]');
	await expect(overview).toHaveAttribute("aria-current", "page");
	await expect(page.getByTestId("tab")).toHaveText(["Overview"]);
	await page.locator('[data-item="docs"]').click({ modifiers: ["Control"] });
	await overview.click();
	await expect(page.getByTestId("tab")).toHaveText(["Overview", "Docs"]);
});

test("Ctrl+click on the apps rail opens a tab in the shell", async ({
	page,
	context,
}) => {
	await page.goto("/");
	await hydrated(page);
	await page.getByTestId("rail-environments").click({ modifiers: ["Control"] });
	await expect(page.getByTestId("tab")).toHaveCount(2);
	await page.getByTestId("rail-chat").click({ button: "middle" });
	await expect(page.getByTestId("tab")).toHaveCount(3);
	expect(context.pages()).toHaveLength(1);
});

test("crowded tabs are never cut and the menu marks the current one", async ({
	page,
}) => {
	await page.goto("/?item=search");
	await hydrated(page);
	const tabs = page.getByTestId("tab");
	for (let i = 2; i <= 14; i++) {
		await page.getByTestId("newtab").click();
		await expect(tabs).toHaveCount(i);
	}
	const cut = () =>
		page.locator(".tabs-track").evaluate((track) => {
			const box = track.getBoundingClientRect();
			return [...track.children].filter((el) => {
				const b = el.getBoundingClientRect();
				return b.width && (b.left < box.left - 1 || b.right > box.right + 1);
			}).length;
		});
	const active = page.locator("[data-testid=tab].on");
	for (const width of [1440, 1100, 800]) {
		await page.setViewportSize({ width, height: 900 });
		await expect(active).toBeVisible();
		await expect.poll(cut, { message: `cut tabs at ${width}` }).toBe(0);
	}
	await page.getByTestId("tabs-more").click();
	await expect(page.locator('[role=menuitem][aria-current="true"]')).toHaveText(
		"Search 14",
	);
	await page.getByRole("menuitem", { name: "Search", exact: true }).click();
	await expect(tabs.first()).toBeVisible();
	await expect(tabs.first()).toHaveClass(/on/);
});
