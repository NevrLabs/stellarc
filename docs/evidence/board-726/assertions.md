# Board #726: test changes against `3fd39200`

Each block starts at the old and new line numbers shown. Minus and plus lines are the exact test changes, including selectors and new checks. No screenshot thresholds or axe exceptions were added.

## `apps/web/e2e/boards.spec.ts`

Mine is a preset in Views.

```diff
@@ -920,0 +921,2 @@
+			if (view === "mine")
+				await page.getByRole("button", { name: /^Views/ }).click();
```

Locate the fork’s done glyph and measure the SVG itself. Canceled must still be the gray cross.

```diff
@@ -974 +976,3 @@
-			look(name).locator(cross ? ".lucide-circle-x" : ".lucide-circle-check"),
+			look(name).locator(
+				cross ? ".lucide-circle-x" : "[data-testid=column-done-icon]",
+			),
```

```diff
@@ -978 +982,3 @@
-		look(name).evaluate((e) => getComputedStyle(e).color);
+		look(name)
+			.locator("svg")
+			.evaluate((e) => getComputedStyle(e).color);
```

The header count has its own element. Still require all 230 tickets.

```diff
@@ -1000,3 +1006,3 @@
-	await expect(column(page, "In progress").locator(".col-h .n")).toHaveText(
-		"230",
-	);
+	await expect(
+		column(page, "In progress").getByTestId("board-column-count"),
+	).toHaveText("230");
```

Use the fork’s Create ticket action; creation and validation expectations stay the same.

```diff
@@ -1070 +1076 @@
-	await page.getByRole("button", { name: "New ticket" }).click();
+	await page.getByRole("button", { name: "Create ticket" }).click();
```

```diff
@@ -1103 +1109 @@
-	await page.getByRole("button", { name: "New ticket" }).click();
+	await page.getByRole("button", { name: "Create ticket" }).click();
```

The board name no longer has a concatenated total; the column count assertions check counts separately.

```diff
@@ -1414 +1420 @@
-		"Rockets3",
+		"Rockets",
```

Use the fork’s Create ticket action; creation and validation expectations stay the same.

```diff
@@ -1453 +1459 @@
-	await page.getByRole("button", { name: "New ticket" }).click();
+	await page.getByRole("button", { name: "Create ticket" }).click();
```

```diff
@@ -1495 +1501 @@
-	await page.getByRole("button", { name: "New ticket" }).click();
+	await page.getByRole("button", { name: "Create ticket" }).click();
```

```diff
@@ -1509 +1515 @@
-	await page.getByRole("button", { name: "New ticket" }).click();
+	await page.getByRole("button", { name: "Create ticket" }).click();
```

The board name no longer has a concatenated total; the column count assertions check counts separately.

```diff
@@ -1620 +1626 @@
-	await expect(listed).toHaveText("Big rockets3");
+	await expect(listed).toHaveText("Big rockets");
```

Use the fork’s Create ticket action; creation and validation expectations stay the same.

```diff
@@ -1836 +1842 @@
-	await page.getByRole("button", { name: "New ticket" }).click();
+	await page.getByRole("button", { name: "Create ticket" }).click();
```

```diff
@@ -2129 +2135 @@
-	await page.getByRole("button", { name: "New ticket" }).click();
+	await page.getByRole("button", { name: "Create ticket" }).click();
```

The board name no longer has a concatenated total; the column count assertions check counts separately.

```diff
@@ -2356 +2362 @@
-	await expect(listed).toHaveText("Big rockets3");
+	await expect(listed).toHaveText("Big rockets");
```

```diff
@@ -2381 +2387 @@
-	await expect(listed).toHaveText("Small rockets3");
+	await expect(listed).toHaveText("Small rockets");
```

Use the fork’s Create ticket action; creation and validation expectations stay the same.

```diff
@@ -2526 +2532 @@
-		await page.getByRole("button", { name: "New ticket" }).click();
+		await page.getByRole("button", { name: "Create ticket" }).click();
```

## `apps/web/e2e/people.spec.ts`

Use the fork’s Create ticket action; keep the assignee check.

```diff
@@ -609 +609 @@
-	await page.getByRole("button", { name: "New ticket" }).click();
+	await page.getByRole("button", { name: "Create ticket" }).click();
```

## `apps/web/e2e/real.spec.ts`

Save current view now lives under Views.

```diff
@@ -102 +102,3 @@
-	await page.getByRole("button", { name: "View", exact: true }).click();
+	const views = page.getByRole("button", { name: /^Views(:|$)/ });
+	await views.click();
+	await page.getByRole("menuitem", { name: "Save current view" }).click();
```

The selected name is on the Views trigger, including after reload.

```diff
@@ -105,2 +107 @@
-	const tab = page.getByRole("tab", { name: "For Zoë" });
-	await expect(tab).toHaveAttribute("aria-selected", "true");
+	await expect(views).toHaveAccessibleName("Views: For Zoë");
```

```diff
@@ -108 +109 @@
-	await expect(tab).toHaveAttribute("aria-selected", "true");
+	await expect(views).toHaveAccessibleName("Views: For Zoë");
```

Clear Assignee is the chip removal action.

```diff
@@ -110 +111 @@
-	await page.getByRole("button", { name: "Remove filter: Assignee" }).click();
+	await page.getByRole("button", { name: "Clear Assignee" }).click();
```

Rename lives under Views.

```diff
@@ -151 +152 @@
-		await page.getByRole("button", { name: "View actions" }).click();
+		await views.click();
```

The renamed selection is on the trigger.

```diff
@@ -157 +158 @@
-	const renamed = page.getByRole("tab", { name: "To do next" });
+	const renamed = page.getByRole("button", { name: "Views: To do next" });
```

Verify removal from the open menu as well as the trigger, immediately and after reload.

```diff
@@ -164,0 +166,5 @@
+	await views.click();
+	await expect(page.getByRole("menuitem", { name: "To do next" })).toHaveCount(
+		0,
+	);
+	await page.keyboard.press("Escape");
```

```diff
@@ -167,0 +174,5 @@
+	await views.click();
+	await expect(page.getByRole("menuitem", { name: "To do next" })).toHaveCount(
+		0,
+	);
+	await page.keyboard.press("Escape");
```

## `apps/web/e2e/shell.spec.ts`

Open Views for presets, not layout tabs.

```diff
@@ -159,0 +160,2 @@
+		if (view === "agentwork" || view === "mine")
+			await page.getByRole("button", { name: /^Views/ }).click();
```

Measure the new header and scroll region rather than removed CSS hooks.

```diff
@@ -237 +239 @@
-			.locator(".vtabs")
+			.locator("[data-testid=view-tabs-scroller]")
```

```diff
@@ -604 +606 @@
-		.locator(".viewbar, .vtabs")
+		.locator("[data-testid=board-header], [data-testid=view-tabs-scroller]")
```

Restore the main sidebar to 240px and the drawer origin to 292px including the 52px rail.

```diff
@@ -640 +642 @@
-	expect((await peek.boundingBox())?.x).toBe(272);
+	expect((await peek.boundingBox())?.x).toBe(292);
```

```diff
@@ -661 +663 @@
-	expect((await side.boundingBox())?.width).toBe(220);
+	expect((await side.boundingBox())?.width).toBe(240);
```

Measure the actual tab scroller beside the resized shell.

```diff
@@ -1023 +1025 @@
-			.locator(".vtabs, .toolbar")
+			.locator("[data-testid=view-tabs-scroller], .toolbar")
```

## `apps/web/e2e/views.spec.ts`

Read complete chip titles in order, even on compact controls. Sort owns order; Display owns visibility. Saved and preset actions use Views.

```diff
@@ -98,0 +99,5 @@
+const views = (page: Page) => page.getByRole("button", { name: /^Views(:|$)/ });
+const pickView = async (page: Page, name: string) => {
+	await views(page).click();
+	await page.getByRole("menuitem", { name, exact: true }).click();
+};
```

```diff
@@ -100 +105,5 @@
-	await page.getByRole("button", { name: "Display", exact: true }).click();
+	await page
+		.getByRole("button", {
+			name: name.startsWith("Hide") ? "Display" : /^Sort/,
+		})
+		.click();
```

```diff
@@ -103,2 +112,7 @@
-const chips = (page: Page) =>
-	page.getByRole("region", { name: "Filters" }).locator(".fchip .t");
+const chips = (page: Page) => page.getByTestId("filter-chip");
+const chipNames = (page: Page) =>
+	expect.poll(() =>
+		chips(page).evaluateAll((all) =>
+			all.map((chip) => chip.getAttribute("title")),
+		),
+	);
```

Open Views to create or select non-layout views.

```diff
@@ -122 +136 @@
-	await page.getByRole("button", { name: "View", exact: true }).click();
+	await pickView(page, "Save current view");
```

```diff
@@ -151,0 +166 @@
+		if (view === "mine") await views(page).click();
```

Assert the complete ordered chip values, using the fork’s plural Labels.

```diff
@@ -155 +170 @@
-		await expect(chips(page)).toHaveText(["Priority: High, Low"]);
+		await chipNames(page).toEqual(["Priority: High, Low"]);
```

```diff
@@ -171 +186 @@
-	await expect(chips(page)).toHaveText([
+	await chipNames(page).toEqual([
```

```diff
@@ -173 +188 @@
-		"Label: Hull, No label",
+		"Labels: Hull, No label",
```

Clear Status removes one field. Clear all filters lives in Filter.

```diff
@@ -176 +191 @@
-	await page.getByRole("button", { name: "Remove filter: Status" }).click();
+	await page.getByRole("button", { name: "Clear Status" }).click();
```

```diff
@@ -178 +193,3 @@
-	await page.getByRole("button", { name: "Clear filters" }).click();
+	await page.getByRole("button", { name: "Filter", exact: true }).click();
+	await page.getByRole("button", { name: "Clear all filters" }).click();
+	await page.keyboard.press("Escape");
```

Check full chip titles after following the link and for unknown input.

```diff
@@ -240 +257 @@
-	await expect(chips(other)).toHaveText(["Priority: High, Urgent"]);
+	await chipNames(other).toEqual(["Priority: High, Urgent"]);
```

```diff
@@ -256 +273 @@
-	await expect(chips(page)).toHaveText(["Unknown filter: Unknown: x"]);
+	await chipNames(page).toEqual(["Unknown filter: Unknown: x"]);
```

Due order is indicated by Sort, not Display.

```diff
@@ -303 +320 @@
-	await page.getByRole("button", { name: "Display", exact: true }).click();
+	await page.getByRole("button", { name: "Sort: Due date" }).click();
```

The selected saved name belongs to the Views trigger.

```diff
@@ -312,3 +329 @@
-	await expect(
-		page.getByRole("tab", { name: "Ann's or whose" }),
-	).toHaveAttribute("aria-selected", "true");
+	await expect(views(page)).toHaveAccessibleName("Views: Ann's or whose");
```

Clear all filters now lives in Filter.

```diff
@@ -341 +356,3 @@
-	await page.getByRole("button", { name: "Clear filters" }).click();
+	await page.getByRole("button", { name: "Filter", exact: true }).click();
+	await page.getByRole("button", { name: "Clear all filters" }).click();
+	await page.keyboard.press("Escape");
```

Check selected name on the trigger before and after reload.

```diff
@@ -391,2 +408,2 @@
-	const tab = page.getByRole("tab", { name: "Important" });
-	await expect(tab).toHaveAttribute("aria-selected", "true");
+	const tab = views(page);
+	await expect(tab).toHaveAccessibleName("Views: Important");
```

```diff
@@ -405 +422 @@
-	await expect(tab).toHaveAttribute("aria-selected", "true");
+	await expect(tab).toHaveAccessibleName("Views: Important");
```

Use the named clear button on the priority chip.

```diff
@@ -458 +475 @@
-	await page.getByRole("button", { name: "Remove filter: Priority" }).click();
+	await page.getByRole("button", { name: "Clear Priority" }).click();
```

Switch between simultaneous saves via Views rather than tabs. Returning to Hot must keep the pending Low filter (ROCK-1), not fall back to just the two High tickets before the first save returns.

```diff
@@ -958 +975 @@
-	await page.getByRole("tab", { name: "Other" }).click();
+	await pickView(page, "Other");
```

```diff
@@ -963,2 +980,2 @@
-	await page.getByRole("tab", { name: "Hot" }).click();
-	await shown(page, ["ROCK-3", "ROCK-4"]);
+	await pickView(page, "Hot");
+	await shown(page, ["ROCK-1", "ROCK-3", "ROCK-4"]);
```

```diff
@@ -972 +989 @@
-	await page.getByRole("tab", { name: "Other" }).click();
+	await pickView(page, "Other");
```

Check Sort as well as Display and the renamed clear action while saving.

```diff
@@ -1162,0 +1180 @@
+		"Sort",
```

```diff
@@ -1164 +1182 @@
-		"Remove filter: Priority",
+		"Clear Priority",
```

The plural field label changes, not the limit of 50.

```diff
@@ -1277 +1295 @@
-	await expect(page.getByText("Label: no more than 50")).toBeVisible();
+	await expect(page.getByText("Labels: no more than 50")).toBeVisible();
```

The title includes the full deleted-user value.

```diff
@@ -1331 +1349 @@
-	await expect(chips(page)).toHaveText([
+	await chipNames(page).toEqual([
```

Reset and measure the column’s own scroller for the undrawn drop boundary.

```diff
@@ -1361,0 +1380 @@
+		await long.locator("[data-scroller]").evaluate((e) => (e.scrollTop = 0));
```

```diff
@@ -1374 +1393 @@
-			const view = e.closest(".vp") as HTMLElement;
+			const view = e.closest("[data-scroller]") as HTMLElement;
```

New race coverage: Back survives a pending POST; stale version cannot overwrite Ben; reselect/return keep the draft, and own rename advances its save version.

```diff
@@ -1415,0 +1435,69 @@
+test("Back during creation saves the view without opening it", async ({
+	page,
+}) => {
+	await open(page);
+	const before = page.url();
+	await page.getByTestId("bview-list").click();
+	const pending = gate();
+	api.before = async ({ method }) => {
+		if (method === "POST") await pending.opened;
+		return undefined;
+	};
+	await saveAs(page, "Later");
+	await expect
+		.poll(() => api.asked.some((a) => a.method === "POST"))
+		.toBe(true);
+	await page.goBack();
+	await expect(page).toHaveURL(before);
+	pending.open();
+	await expect(page.getByRole("dialog")).toHaveCount(0);
+	await views(page).click();
+	await expect(page.getByRole("menuitem", { name: "Later" })).toBeVisible();
+	await expect(page).toHaveURL(before);
+});
+
+test("a rename Ben made since the last read is not overwritten", async ({
+	page,
+}) => {
+	const view = hot();
+	await open(page, `${BOARD}&view=${view.id}`);
+	await pickView(page, "Rename view");
+	await page.getByLabel("Name", { exact: true }).fill("Ann's list");
+	const version = view.updatedAt;
+	changed(view, { name: "Ben's list" });
+	await page.getByRole("button", { name: "Rename", exact: true }).click();
+	await expect(page.getByRole("alert")).toContainText(
+		`The name was changed meanwhile. It is now "Ben's list".`,
+	);
+	expect(view.name).toBe("Ben's list");
+	expect(api.asked.find((a) => a.method === "PATCH")?.body).toEqual({
+		name: "Ann's list",
+		ifVersion: version,
+	});
+});
+
+test("picking the current view and returning keep the draft; one's own rename advances it", async ({
+	page,
+}) => {
+	const view = hot();
+	await open(page, `${BOARD}&view=${view.id}`);
+	await addLow(page);
+	await displayBy(page, "Priority");
+	const draft = search(page);
+	for (const leave of [false, true]) {
+		if (leave) await page.getByTestId("bview-board").click();
+		await pickView(page, "Hot");
+		await expect(views(page)).toBeFocused();
+		await expect(page.getByText("Not saved", { exact: true })).toBeVisible();
+		expect(search(page)).toEqual(draft);
+	}
+	await pickView(page, "Rename view");
+	await page.getByRole("textbox", { name: "Name" }).fill("New name");
+	await page.getByRole("button", { name: "Rename", exact: true }).click();
+	await expect(views(page)).toHaveAccessibleName("Views: New name");
+	await expect.poll(() => search(page).from).toBe(Date.parse(view.updatedAt));
+	await saveToView(page);
+	await isSaved(page);
+	expect(view.filters).toEqual(values("high", "low"));
+});
+
```

Rename, refused delete and successful delete must be reflected in the opened menu.

```diff
@@ -1422 +1510 @@
-		await page.getByRole("button", { name: "View actions" }).click();
+		await views(page).click();
```

```diff
@@ -1428 +1516,3 @@
-	await expect(page.getByRole("tab", { name: "New name" })).toBeVisible();
+	await views(page).click();
+	await expect(page.getByRole("menuitem", { name: "New name" })).toBeVisible();
+	await page.keyboard.press("Escape");
```

```diff
@@ -1435 +1525,3 @@
-	await expect(page.getByRole("tab", { name: "New name" })).toBeVisible();
+	await views(page).click();
+	await expect(page.getByRole("menuitem", { name: "New name" })).toBeVisible();
+	await page.keyboard.press("Escape");
```

```diff
@@ -1437 +1529 @@
-	await page.getByRole("tab", { name: "New name" }).click();
+	await pickView(page, "New name");
```

```diff
@@ -1440 +1532,3 @@
-	await expect(page.getByRole("tab", { name: "New name" })).toHaveCount(0);
+	await views(page).click();
+	await expect(page.getByRole("menuitem", { name: "New name" })).toHaveCount(0);
+	await page.keyboard.press("Escape");
```

Check the full title for a deleted status.

```diff
@@ -1464 +1558 @@
-	await expect(chips(page)).toHaveText([
+	await chipNames(page).toEqual([
```

Target the explicit clear action for an unknown filter.

```diff
@@ -1496 +1590 @@
-	await page.getByRole("button", { name: /^Remove filter/ }).click();
+	await page.getByRole("button", { name: "Clear Unknown filter" }).click();
```

Check inclusion and exclusion in the opened menu per board and organization, excluding the create action.

```diff
@@ -1508,2 +1602,8 @@
-	await expect(page.getByRole("tab", { name: "Rocket view" })).toBeVisible();
-	await expect(page.getByRole("tab", { name: "Ship view" })).toHaveCount(0);
+	await views(page).click();
+	await expect(
+		page.getByRole("menuitem", { name: "Rocket view" }),
+	).toBeVisible();
+	await expect(page.getByRole("menuitem", { name: "Ship view" })).toHaveCount(
+		0,
+	);
+	await page.keyboard.press("Escape");
```

```diff
@@ -1513 +1613,3 @@
-	await expect(page.getByRole("tab", { name: "Ship view" })).toBeVisible();
+	await views(page).click();
+	await expect(page.getByRole("menuitem", { name: "Ship view" })).toBeVisible();
+	await page.keyboard.press("Escape");
```

```diff
@@ -1521 +1623,6 @@
-	await expect(page.getByRole("tab", { name: /view$/ })).toHaveCount(0);
+	await views(page).click();
+	await expect(
+		page
+			.getByRole("menuitem", { name: / view$/i, exact: false })
+			.filter({ hasNotText: "Save current view" }),
+	).toHaveCount(0);
```

All six entries are now in one menu. Require chosen name, focus, full trigger visibility and aria-current instead of counting overflow tabs.

```diff
@@ -1535 +1641,0 @@
-	// At 1440 pixels two names this long have no room.
```

```diff
@@ -1538,3 +1644 @@
-	await expect(page.getByRole("tab", { name: /^View number/ })).toHaveCount(2);
-	await page.getByRole("button", { name: "4 more" }).click();
-	await page.getByRole("menuitem", { name: /^View number 5/ }).click();
+	await views(page).click();
```

```diff
@@ -1542,3 +1646,7 @@
-		page.getByRole("tab", { name: /^View number 5/ }),
-	).toHaveAttribute("aria-selected", "true");
-	await expect(page.getByRole("button", { name: "3 more" })).toBeVisible();
+		page.getByRole("menuitem", { name: /^View number/ }),
+	).toHaveCount(6);
+	await page.getByRole("menuitem", { name: /^View number 5/ }).click();
+	await expect(views(page)).toHaveAccessibleName(/^Views: View number 5/);
+	await expect(views(page)).toBeFocused();
+	await expect(views(page)).toBeInViewport({ ratio: 1 });
+	await views(page).click();
```

```diff
@@ -1546,2 +1654,3 @@
-		page.getByRole("tab", { name: /^View number 5/ }),
-	).toBeInViewport({ ratio: 1 });
+		page.getByRole("menuitem", { name: /^View number 5/ }),
+	).toHaveAttribute("aria-current", "true");
+	await page.keyboard.press("Escape");
```

Require visible, exact active layout text and selected saved name, no clipping or truncation and five layout tabs even beside the panel. No saved tabs remain to measure.

```diff
@@ -1568,3 +1677,13 @@
-			const { cut, named, from, dotted } = await row.evaluate((e) => {
-				const box = e.getBoundingClientRect();
-				const on = e.querySelector("[aria-selected=true] > span");
+			const active = row.getByRole("tab", { selected: true }).locator("span");
+			await expect(active).toBeVisible();
+			await expect(active).toHaveText(
+				view === "board" ? "Board" : view === "calendar" ? "Calendar" : "List",
+			);
+			if (view.startsWith("view-"))
+				await expect(views(page)).toHaveAccessibleName(
+					view === "view-2"
+						? "Views: Mine this week"
+						: "Views: Before the release",
+				);
+			const { cut, from, dotted } = await row.evaluate((e) => {
+				const box = (e.parentElement ?? e).getBoundingClientRect();
```

```diff
@@ -1572 +1691 @@
-					dotted: [...e.querySelectorAll(".vtab > span")]
+					dotted: [...e.querySelectorAll("[role=tab] > span")]
```

```diff
@@ -1582 +1701 @@
-					from: e.scrollLeft,
+					from: e.parentElement?.scrollLeft,
```

```diff
@@ -1587 +1705,0 @@
-					named: on?.clientWidth ?? 0,
```

```diff
@@ -1591 +1708,0 @@
-			expect(named).toBeGreaterThan(25);
```

```diff
@@ -1593,2 +1710,2 @@
-			if (!peek) expect(dotted).toEqual([]);
-			if (peek) await expect(row.locator(".kept:not(.on)")).toHaveCount(0);
+			expect(dotted).toEqual([]);
+			await expect(row.getByRole("tab")).toHaveCount(5);
```

Choose through Views and verify the selected name.

```diff
@@ -1604,5 +1721,2 @@
-			await page.getByRole("button", { name: / more$/ }).click();
-			await page.getByRole("menuitem", { name, exact: true }).click();
-			await expect(
-				page.getByRole("tab", { name, exact: true }),
-			).toHaveAttribute("aria-selected", "true");
+			await pickView(page, name);
+			await expect(views(page)).toHaveAccessibleName(`Views: ${name}`);
```

The trigger stays mounted and focused during resizing. Five labels collapse to one, not two saved tabs to zero. Both saved items remain reachable; repeat measurements must agree.

```diff
@@ -1614 +1728 @@
-test("saved views leave for the menu before a view is cut, and come back", async ({
+test("views keep focus and no tab is cut when the labels give way", async ({
```

```diff
@@ -1621,2 +1735,2 @@
-	const kept = page.locator(".vtabs .kept");
-	await expect(kept).toHaveCount(2);
+	const kept = page.getByRole("tablist").getByRole("tab");
+	await views(page).focus();
```

```diff
@@ -1627,7 +1741,20 @@
-		const [now, later] = await page.locator(".vtabs").evaluate(async (e) => {
-			const look = () => ({
-				kept: e.querySelectorAll(".kept").length,
-				cut: e.scrollWidth - e.clientWidth,
-				dotted: [...e.querySelectorAll(".vtab > span")]
-					.filter((n) => n.clientWidth > 1 && n.scrollWidth > n.clientWidth)
-					.map((n) => n.textContent),
+		const [now, later] = await page
+			.getByTestId("view-tabs-scroller")
+			.evaluate(async (e) => {
+				const look = () => ({
+					kept: [...e.querySelectorAll("[role=tab] > span")].filter(
+						(el) => el.clientWidth > 0,
+					).length,
+					cut: e.scrollWidth - e.clientWidth,
+					dotted: [...e.querySelectorAll("[role=tab] > span")]
+						.filter((n) => n.clientWidth > 1 && n.scrollWidth > n.clientWidth)
+						.map((n) => n.textContent),
+				});
+				const frames = async (n: number) => {
+					for (let i = 0; i < n; i++)
+						await new Promise((done) => requestAnimationFrame(done));
+				};
+				await frames(4);
+				const first = look();
+				await frames(4);
+				return [first, look()];
```

```diff
@@ -1635,9 +1761,0 @@
-			const frames = async (n: number) => {
-				for (let i = 0; i < n; i++)
-					await new Promise((done) => requestAnimationFrame(done));
-			};
-			await frames(4);
-			const first = look();
-			await frames(4);
-			return [first, look()];
-		});
```

```diff
@@ -1646,0 +1765 @@
+		await expect(views(page)).toBeFocused();
```

```diff
@@ -1648 +1767 @@
-	expect([...seen]).toEqual([2, 0]);
+	expect([...seen]).toEqual([5, 1]);
```

```diff
@@ -1650 +1769,5 @@
-	await expect(kept).toHaveCount(2);
+	await expect(kept).toHaveCount(5);
+	await views(page).click();
+	await expect(
+		page.getByRole("menuitem", { name: /Bugs|Mine this week/ }),
+	).toHaveCount(2);
```

Native titles replace floating tooltips. Check exact hints, no duplicate overlay, and no overlap with the unsaved actions.

```diff
@@ -1682,2 +1805,3 @@
-			await expect(tip.filter({ hasText: name })).toBeVisible();
-			// Until it is where it stays, and the one before is gone.
+			await expect(
+				page.getByRole("button", { name, exact: true }),
+			).toHaveAttribute("title", name);
```

```diff
@@ -1685,3 +1809,5 @@
-			await expect(tip).toHaveCount(1);
-			const over = await tip.boundingBox();
-			if (!over) throw new Error("no tooltip");
+			await expect(tip).toHaveCount(0);
+			const over = await page
+				.getByRole("button", { name, exact: true })
+				.boundingBox();
+			if (!over) throw new Error("no button");
```

```diff
@@ -1703 +1829 @@
-		await page.getByRole("button", { name: "View actions" }).hover();
+		await views(page).hover();
```

```diff
@@ -1708,2 +1834,2 @@
-		await page.getByRole("button", { name: "View actions" }).hover();
-		await expect(tip).toHaveText("View actions");
+		await views(page).hover();
+		await expect(views(page)).toHaveAttribute("title", "Urgent");
```

Verify date state, late icon/title and completion outcome, all four labels instead of a +1, per-column counts, and the fork’s exact header, padding, radius, card height and line height.

```diff
@@ -1712 +1838 @@
-test("a card says what is late, and shows three labels; the board counts what is not finished", async ({
+test("cards show due states and all labels; the board counts each column", async ({
```

```diff
@@ -1723,8 +1849,33 @@
-	await expect(card(page, "ROCK-1").locator(".due")).toHaveText("Late Dec 29");
-	// Due today, and finished.
-	await expect(card(page, "ROCK-4").locator(".due")).toHaveText("Dec 30");
-	await expect(card(page, "ROCK-5").locator(".due")).toHaveText("Dec 28");
-	await expect(card(page, "ROCK-2").locator(".tag")).toHaveCount(3);
-	await expect(card(page, "ROCK-2").locator(".tags")).toContainText("+1");
-	await expect(page.locator('.side [data-item="rock-board"] .n')).toHaveText(
-		"5",
+	const due = (n: number) =>
+		card(page, `ROCK-${n}`).getByTestId("task-due-date");
+	await expect(due(1)).toHaveAttribute("title", "Late Dec 29");
+	await expect(due(1).locator(".lucide-calendar-x")).toBeVisible();
+	await expect(due(4)).toHaveText("Dec 30");
+	await expect(due(4)).toHaveAttribute("data-due-state", "due-soon");
+	await expect(due(5)).toHaveText(/Dec 28· (Early|Late|On time)/);
+	await expect(due(5)).toHaveAttribute("data-due-state", "completed");
+	await expect(card(page, "ROCK-2").getByTestId("task-card-label")).toHaveText([
+		"Hull",
+		"Fuel",
+		"Nose",
+		"Fins",
+	]);
+	await expect(page.getByTestId("board-column-count")).toHaveText([
+		"1",
+		"3",
+		"1",
+		"0",
+		"1",
+	]);
+	await expect(page.getByTestId("board-header")).toHaveCSS("height", "44px");
+	await expect(page.getByTestId("board-column-header").first()).toHaveCSS(
+		"height",
+		"36px",
+	);
+	const first = card(page, "ROCK-1").getByTestId("task-card");
+	await expect(first).toHaveCSS("padding", "12px");
+	await expect(first).toHaveCSS("border-radius", "10px");
+	await expect(first).toHaveCSS("height", "92px");
+	await expect(first.getByTestId("task-card-title")).toHaveCSS(
+		"line-height",
+		"18px",
```

Use actual toolbar and tab scroller for compact sizing and containment. Buttons stay outside scrolling tabs and expose native titles.

```diff
@@ -1747 +1898 @@
-		const bar = await page.locator(".viewbar").boundingBox();
+		const bar = await page.getByTestId("board-toolbar").boundingBox();
```

```diff
@@ -1757,2 +1907,0 @@
-			await expect(page.locator(".vtabs").getByRole("button")).toHaveCount(0);
-			await button.hover();
```

```diff
@@ -1760,2 +1909,4 @@
-				page.locator("[data-slot=tooltip-content]", { hasText: name }),
-			).toBeVisible();
+				page.getByTestId("view-tabs-scroller").getByRole("button"),
+			).toHaveCount(0);
+			await button.hover();
+			await expect(button).toHaveAttribute("title", name);
```

A newly shared view must appear and be selectable in Views without reload.

```diff
@@ -1838,2 +1989,3 @@
-	await expect(page.getByRole("tab", { name: "From Ben" })).toBeVisible();
-	await page.getByRole("tab", { name: "From Ben" }).click();
+	await views(page).click();
+	await expect(page.getByRole("menuitem", { name: "From Ben" })).toBeVisible();
+	await page.getByRole("menuitem", { name: "From Ben" }).click();
```

The new count element must still report all 401 tickets.

```diff
@@ -1876 +2028 @@
-	await expect(many.locator(".col-h .n")).toHaveText("401");
+	await expect(many.getByTestId("board-column-count")).toHaveText("401");
```

## `tests/bun/web-apps.test.ts`

Restore the 240px default and fallback from main; leave the rail at 52px.

```diff
@@ -192 +192 @@
-		side: 220,
+		side: 240,
```

```diff
@@ -207 +207 @@
-	expect([saved.rail, saved.side]).toEqual([52, 220]);
+	expect([saved.rail, saved.side]).toEqual([52, 240]);
```
