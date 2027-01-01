import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { gate, ME, StandIn, someone } from "./stand-in";

/*
 * What a board shows: its views, filters, order, and the views that people save.
 */

const STATUSES = ["Backlog", "To do", "In progress", "In review", "Done"];
const TODAY = "2026-12-30T09:00:00";
let api: StandIn;
let board: { id: string; prefix: string };

/** ROCK-1 to ROCK-6, from the top of each column. */
test.beforeEach(async ({ page }) => {
	// Only the date: a clock that stands still would stop the page.
	await page.clock.install({ time: new Date(TODAY) });
	api = new StandIn();
	api.board("acme", "Rockets", "ROCK", STATUSES);
	api.board("globex", "Weather", "WEAT", STATUSES, { "To do": ["Make rain"] });
	[board] = api.orgs.acme.boards as unknown as [typeof board];
	api.people.acme = [someone("ben", "Ben Boyd"), someone("cleo", "Cleo Cruz")];
	for (const name of ["Hull", "Fuel"])
		api.orgs.acme.labels.push({
			id: `label-${name.toLowerCase()}`,
			name,
			color: null,
			createdBy: ME.id,
			createdAt: "2026-12-01T08:00:00.000Z",
		});
	const add = (status: number, title: string, fields: object = {}) =>
		api.ticket("acme", board, `rock-status-${status}`, { title, ...fields });
	add(1, "Build the tank", {
		priority: "low",
		assigneeId: ME.id,
		startDate: "2026-12-21",
		dueDate: "2026-12-29",
	}).labelIds.push("label-hull");
	add(1, "Paint the nose", { priority: "urgent", dueDate: "2027-01-02" });
	add(1, "Fold the parachute", { priority: "high", assigneeId: "ben" });
	add(2, "Mix the fuel", {
		priority: "high",
		startDate: "2026-12-28",
		dueDate: "2026-12-30",
	}).labelIds.push("label-fuel");
	add(4, "Buy the fuel", { dueDate: "2026-12-28" });
	add(0, "Learn to land", { priority: "medium" });
	await api.serve(page);
});

const BOARD = "/resources?org=acme&item=rock-board";
/** An address with a filter, as the app writes it. */
const having = (filter?: object, display?: object, view?: string) =>
	BOARD +
	(view ? `&view=${view}` : "") +
	(filter ? `&filter=${encodeURIComponent(JSON.stringify(filter))}` : "") +
	(display ? `&display=${encodeURIComponent(JSON.stringify(display))}` : "");
const open = async (page: Page, url = BOARD) => {
	await page.goto(url);
	await expect(page.locator("html[data-hydrated='1']")).toBeAttached({
		timeout: 15000,
	});
	await expect(page.getByTestId("bview-board")).toBeVisible();
};
const card = (page: Page, key: string) => page.locator(`[data-key="${key}"]`);
const column = (page: Page, name: string) =>
	page.getByRole("region", { name, exact: true });
const all = (page: Page) =>
	page
		.locator(".work > .vp [data-key]")
		.evaluateAll((cards) => cards.map((c) => c.getAttribute("data-key")));
const shown = (page: Page, keys: string[]) =>
	expect.poll(async () => all(page)).toEqual(keys);
const inColumn = (page: Page, name: string, keys: string[]) =>
	expect
		.poll(() =>
			column(page, name)
				.locator("[data-key]")
				.evaluateAll((cards) => cards.map((c) => c.getAttribute("data-key"))),
		)
		.toEqual(keys);
const ALL = ["ROCK-6", "ROCK-1", "ROCK-2", "ROCK-3", "ROCK-4", "ROCK-5"];
const search = (page: Page) => {
	const { searchParams } = new URL(page.url());
	const read = (name: string) =>
		JSON.parse(searchParams.get(name) ?? "null") as unknown;
	return { filter: read("filter"), display: read("display") };
};
/** Chooses or takes out values in the Filter list, which stays open. */
const filterBy = async (page: Page, ...names: string[]) => {
	await page.getByRole("button", { name: "Filter", exact: true }).click();
	for (const name of names)
		await page.getByRole("option", { name, exact: true }).click();
};
const displayBy = async (page: Page, name: string) => {
	await page.getByRole("button", { name: "Display", exact: true }).click();
	await page.getByRole("menuitem", { name, exact: true }).click();
};
const chips = (page: Page) =>
	page.getByRole("region", { name: "Filters" }).locator(".fchip .t");
const saved = (fields: object) => {
	const view = {
		id: `view-${api.orgs.acme.views.length + 1}`,
		boardId: board.id,
		name: "Mine",
		kind: "list",
		filters: [],
		display: {},
		createdBy: "ben",
		createdAt: "2026-12-01T08:00:00.000Z",
		updatedAt: "2026-12-01T08:00:00.000Z",
		...fields,
	};
	api.orgs.acme.views.push(view);
	return view;
};
const saveAs = async (page: Page, name: string) => {
	await page.getByRole("button", { name: "View", exact: true }).click();
	await page.getByRole("textbox", { name: "Name" }).fill(name);
	await page.getByRole("button", { name: "Save view" }).click();
};
const focusWindow = (page: Page) =>
	page.evaluate(() => window.dispatchEvent(new Event("focus")));
/** Reads everything again, and waits until it shows. */
const refreshed = async (page: Page) => {
	const answered = page.waitForResponse((r) => r.url().includes("/tickets"));
	await focusWindow(page);
	await answered;
	await page.waitForTimeout(200);
};

test("every view shows the tickets that fit, and a filter stays between views", async ({
	page,
}) => {
	await open(page);
	await shown(page, ALL);
	await filterBy(page, "High", "Low");
	await shown(page, ["ROCK-1", "ROCK-3", "ROCK-4"]);
	await page.keyboard.press("Escape");
	for (const [view, keys] of [
		["list", ["ROCK-1", "ROCK-3", "ROCK-4"]],
		// Each of them has a name and a bar.
		["timeline", ["ROCK-1", "ROCK-4", "ROCK-1", "ROCK-4"]],
		["backlog", []],
		["calendar", ["ROCK-1", "ROCK-4"]],
		["mine", ["ROCK-1"]],
	] as const) {
		await page.getByTestId(`bview-${view}`).click();
		await expect(page.getByTestId(`${view}-body`)).toBeVisible();
		await shown(page, [...keys]);
		await expect(chips(page)).toHaveText(["Priority: High, Low"]);
	}
});

test("fields are combined, and each can be taken out again", async ({
	page,
}) => {
	await open(page);
	await filterBy(page, "To do", "Hull", "No label", "Me", "Ben Boyd");
	await shown(page, ["ROCK-1", "ROCK-3"]);
	// A status that is not asked for is no column.
	await expect(column(page, "Done")).toHaveCount(0);
	// Once more takes a value out.
	await page.getByRole("option", { name: "Ben Boyd", exact: true }).click();
	await shown(page, ["ROCK-1"]);
	await page.keyboard.press("Escape");
	await expect(chips(page)).toHaveText([
		"Status: To do",
		"Label: Hull, No label",
		"Assignee: Me",
	]);
	await page.getByRole("button", { name: "Remove filter: Status" }).click();
	await shown(page, ["ROCK-1"]);
	await page.getByRole("button", { name: "Clear filters" }).click();
	await shown(page, ALL);
	expect(page.url()).not.toContain("filter");
});

test("the filter list can be used with the keyboard alone", async ({
	page,
}) => {
	await open(page);
	await page.getByRole("button", { name: "Filter", exact: true }).focus();
	await page.keyboard.press("Enter");
	await page.keyboard.type("urg");
	await expect(page.getByRole("option")).toHaveCount(1);
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await shown(page, ["ROCK-2"]);
	await page.keyboard.press("Escape");
	await expect(
		page.getByRole("button", { name: "Filter", exact: true }),
	).toBeFocused();
});

test("due dates are filtered by today", async ({ page }) => {
	await open(page);
	// A finished ticket is not overdue.
	await filterBy(page, "Overdue");
	await shown(page, ["ROCK-1"]);
	await page.getByRole("option", { name: "Overdue" }).click();
	await page.getByRole("option", { name: "This week" }).click();
	await shown(page, ["ROCK-1", "ROCK-2", "ROCK-4", "ROCK-5"]);
});

test("a filter is in the address: a link shows the same, and Back works", async ({
	page,
	context,
}) => {
	await open(page);
	await filterBy(page, "High");
	await shown(page, ["ROCK-3", "ROCK-4"]);
	await page.getByRole("option", { name: "Urgent" }).click();
	await shown(page, ["ROCK-2", "ROCK-3", "ROCK-4"]);
	await page.keyboard.press("Escape");
	await displayBy(page, "Priority");
	expect(search(page)).toEqual({
		filter: { priority: ["high", "urgent"] },
		display: { order: "priority" },
	});
	const link = page.url();
	await page.goBack();
	expect(search(page).display).toBeNull();
	await page.goBack();
	await shown(page, ["ROCK-3", "ROCK-4"]);
	await page.goBack();
	await shown(page, ALL);
	await page.goForward();
	await shown(page, ["ROCK-3", "ROCK-4"]);

	const other = await context.newPage();
	await api.serve(other);
	await open(other, link);
	await shown(other, ["ROCK-2", "ROCK-3", "ROCK-4"]);
	await expect(chips(other)).toHaveText(["Priority: High, Urgent"]);
});

test("an address with nonsense in it still shows the board", async ({
	page,
}) => {
	for (const bad of [
		"&filter=7&display=x",
		"&filter=%5B%5D",
		"&filter=%7B%22status%22%3A3%7D&display=%7B%22order%22%3A%22mood%22%7D",
	]) {
		await open(page, BOARD + bad);
		await shown(page, ALL);
	}
	await open(page, having({ constructor: ["x"] }));
	await expect(page.getByText("Nothing to show")).toBeVisible();
	await expect(chips(page)).toHaveText(["Unknown filter: Unknown: x"]);
});

test("a filter that fits nothing says so, and leads back", async ({ page }) => {
	await open(page, having({ priority: ["none"], assignee: ["@me"] }));
	await expect(
		page.getByText("No ticket of this board fits the filters."),
	).toBeVisible();
	await page.getByRole("button", { name: "Show all tickets" }).click();
	await shown(page, ALL);
});

test("display sorts, and hides finished tickets and empty columns", async ({
	page,
}) => {
	await open(page);
	await displayBy(page, "Priority");
	await inColumn(page, "To do", ["ROCK-2", "ROCK-3", "ROCK-1"]);
	await displayBy(page, "Due date");
	await inColumn(page, "To do", ["ROCK-1", "ROCK-2", "ROCK-3"]);
	await displayBy(page, "Hide finished tickets");
	await expect(column(page, "Done")).toHaveCount(0);
	await expect(column(page, "In review")).toBeVisible();
	await displayBy(page, "Hide empty columns");
	await expect(column(page, "In review")).toHaveCount(0);
	await expect(column(page, "Backlog")).toBeVisible();
	await displayBy(page, "Manual");
	expect(search(page).display).toEqual({
		order: "manual",
		hideFinished: true,
		hideEmpty: true,
	});
	// A timeline goes by the dates, whatever the order.
	await page.getByTestId("bview-timeline").click();
	await page.getByRole("button", { name: "Display", exact: true }).click();
	await expect(page.getByRole("menuitem")).toHaveText([
		"Hide finished tickets",
	]);
});

test("Mine is sorted by due date until somebody wants it otherwise, and can be saved", async ({
	page,
}) => {
	for (const n of [3, 4, 5]) api.orgs.acme.tickets[n].assigneeId = ME.id;
	await open(page, having(undefined, undefined, "mine"));
	const byDue = ["ROCK-5", "ROCK-1", "ROCK-4", "ROCK-6"];
	await shown(page, byDue);
	await page.getByRole("button", { name: "Display", exact: true }).click();
	await expect(
		page.getByRole("menuitem", { name: "Due date" }),
	).toHaveAttribute("aria-current", "true");
	await page.getByRole("menuitem", { name: "Manual" }).click();
	await expect.poll(() => all(page)).not.toEqual(byDue);
	await page.goBack();
	await shown(page, byDue);
	await saveAs(page, "Ann's or whose");
	await expect(
		page.getByRole("tab", { name: "Ann's or whose" }),
	).toHaveAttribute("aria-selected", "true");
	expect(api.orgs.acme.views[0]).toMatchObject({
		kind: "list",
		filters: [{ field: "assignee", values: ["@me"] }],
		display: { order: "due" },
	});
});

test("a ticket moved on a filtered board lands beside what was seen", async ({
	page,
}) => {
	// ROCK-1, the first one, is hidden.
	await open(page, having({ priority: ["urgent", "high"] }));
	await shown(page, ["ROCK-2", "ROCK-3", "ROCK-4"]);
	await card(page, "ROCK-3").focus();
	await page.keyboard.press("Shift+ArrowUp");
	await inColumn(page, "To do", ["ROCK-3", "ROCK-2"]);
	const moves = () =>
		api.asked
			.filter((a) => a.path.endsWith("/move"))
			.map((a) => [a.body.statusId, a.body.position]);
	await expect.poll(moves).toEqual([["rock-status-1", 1]]);
	await card(page, "ROCK-4").focus();
	await page.keyboard.press("Shift+ArrowLeft");
	await inColumn(page, "To do", ["ROCK-3", "ROCK-2", "ROCK-4"]);
	await expect(card(page, "ROCK-4")).toBeFocused();
	await expect.poll(moves).toContainEqual(["rock-status-1", 3]);
	await page.getByRole("button", { name: "Clear filters" }).click();
	await inColumn(page, "To do", ["ROCK-1", "ROCK-3", "ROCK-2", "ROCK-4"]);
});

test("on a sorted board a ticket changes its status, not its place", async ({
	page,
}) => {
	await open(page, having(undefined, { order: "priority" }));
	await inColumn(page, "To do", ["ROCK-2", "ROCK-3", "ROCK-1"]);
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowUp");
	await expect(page.getByTestId("board-body").getByRole("status")).toHaveText(
		"ROCK-1 stays. The tickets of a status are sorted here.",
	);
	await inColumn(page, "To do", ["ROCK-2", "ROCK-3", "ROCK-1"]);
	await card(page, "ROCK-4").dragTo(column(page, "To do"));
	await inColumn(page, "To do", ["ROCK-2", "ROCK-3", "ROCK-4", "ROCK-1"]);
	const moves = api.asked.filter((a) => a.path.endsWith("/move"));
	// At the end of the status's own order.
	expect(moves.map((a) => a.body.position)).toEqual([3]);
});

test("a drag on a filtered board that the server refuses goes back", async ({
	page,
}) => {
	await open(page, having({ priority: ["low", "high"] }));
	const held = gate();
	api.before = async ({ path }) => {
		if (!path.endsWith("/move")) return undefined;
		await held.opened;
		return 403;
	};
	await card(page, "ROCK-1").dragTo(column(page, "In progress"));
	// At once, before the server said anything.
	await expect(column(page, "In progress").locator("[data-key]")).toHaveCount(
		2,
	);
	held.open();
	await inColumn(page, "To do", ["ROCK-1", "ROCK-3"]);
	await inColumn(page, "In progress", ["ROCK-4"]);
	await expect(page.getByText(/ROCK-1 was not moved/)).toBeVisible();
});

test("a view is saved, and is there after a reload", async ({ page }) => {
	await open(page);
	await page.getByTestId("bview-list").click();
	await filterBy(page, "High", "Urgent");
	await page.keyboard.press("Escape");
	await displayBy(page, "Priority");
	await saveAs(page, "  Important  ");
	const tab = page.getByRole("tab", { name: "Important" });
	await expect(tab).toHaveAttribute("aria-selected", "true");
	expect(api.orgs.acme.views).toHaveLength(1);
	const asked = api.asked.find((a) => a.method === "POST");
	expect(asked?.path).toBe("boards/rock-board/views");
	expect(asked?.body).toEqual({
		name: "Important",
		kind: "list",
		filters: [{ field: "priority", values: ["high", "urgent"] }],
		display: { order: "priority" },
	});
	// The view knows it, so the address doesn't say it.
	expect(search(page)).toEqual({ filter: null, display: null });
	await page.reload();
	await expect(tab).toHaveAttribute("aria-selected", "true");
	await expect(page.getByTestId("list-body")).toBeVisible();
	await shown(page, ["ROCK-2", "ROCK-3", "ROCK-4"]);
	// Another way of looking starts with everything.
	await page.getByTestId("bview-board").click();
	await shown(page, ALL);
});

test("a view that is refused keeps its form, and says why", async ({
	page,
}) => {
	await open(page, having({ priority: ["high"] }));
	api.before = ({ method }) => (method === "POST" ? 409 : undefined);
	await saveAs(page, "Taken");
	await expect(page.getByRole("alert")).toHaveText("That name is taken.");
	await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue(
		"Taken",
	);
	api.before = ({ method }) => (method === "POST" ? 403 : undefined);
	await page.getByRole("button", { name: "Save view" }).click();
	await expect(page.getByRole("alert")).toHaveText(
		"You don't have permission to do that.",
	);
	await page.keyboard.press("Escape");
	await shown(page, ["ROCK-3", "ROCK-4"]);
});

test("what is changed on a saved view is only yours until it is saved", async ({
	page,
}) => {
	const view = saved({
		name: "Hot",
		kind: "board",
		filters: [{ field: "priority", values: ["high"] }],
	});
	await open(page, `${BOARD}&view=${view.id}`);
	await shown(page, ["ROCK-3", "ROCK-4"]);
	await expect(page.getByText("Not saved")).toHaveCount(0);
	await filterBy(page, "Urgent");
	await page.keyboard.press("Escape");
	await shown(page, ["ROCK-2", "ROCK-3", "ROCK-4"]);
	await expect(page.getByText("Not saved")).toBeVisible();
	// What is set here does not go along to the other views.
	await expect(page.getByTestId("bview-list")).toHaveAttribute(
		"href",
		/view=list$/,
	);
	expect(view.filters).toEqual([{ field: "priority", values: ["high"] }]);
	await page.getByRole("button", { name: "Undo changes" }).click();
	await shown(page, ["ROCK-3", "ROCK-4"]);
	expect(search(page).filter).toBeNull();

	// Without any filter is a change as well.
	await page.getByRole("button", { name: "Remove filter: Priority" }).click();
	await shown(page, ALL);
	expect(search(page).filter).toEqual({});
	// Refused, it stays set and not saved.
	api.before = ({ method }) => (method === "PATCH" ? 403 : undefined);
	await page.getByRole("button", { name: "Save to view" }).click();
	await expect(page.getByText(/"Hot" was not changed/)).toBeVisible();
	await shown(page, ALL);
	await expect(page.getByText("Not saved")).toBeVisible();
	api.before = () => undefined;
	await page.getByRole("button", { name: "Save to view" }).click();
	await expect(page.getByText("Not saved")).toHaveCount(0);
	await shown(page, ALL);
	expect(view.filters).toEqual([]);
	expect(search(page).filter).toBeNull();
});

/** What was sent to change views. */
const patches = () =>
	api.asked.filter((a) => a.method === "PATCH").map((a) => a.body);
const saveToView = (page: Page) =>
	page.getByRole("button", { name: "Save to view" }).click();

test("saving sends only what was changed here, so nothing of somebody else's is undone", async ({
	page,
}) => {
	const view = saved({
		name: "Hot",
		filters: [{ field: "priority", values: ["high"] }],
	});
	const theirs = (values: string[]) =>
		Object.assign(view, { filters: [{ field: "priority", values }] });
	await open(page, `${BOARD}&view=${view.id}`);
	await displayBy(page, "Priority");
	// This page hasn't heard of it yet.
	theirs(["urgent"]);
	await saveToView(page);
	await expect(page.getByText("Not saved")).toHaveCount(0);
	expect(patches()).toEqual([{ display: { order: "priority" } }]);
	await shown(page, ["ROCK-2"]);
	// Heard of, another part is still no reason to ask.
	await displayBy(page, "Due date");
	theirs(["low"]);
	await focusWindow(page);
	await shown(page, ["ROCK-1"]);
	await saveToView(page);
	await expect(page.getByText("Not saved")).toHaveCount(0);
	expect(patches()[1]).toEqual({ display: { order: "due" } });
	await expect(page.getByTestId("notice")).toHaveCount(0);
	expect(view.filters).toEqual([{ field: "priority", values: ["low"] }]);
});

test("what somebody else changed meanwhile is replaced only by a second press", async ({
	page,
}) => {
	const view = saved({
		name: "Hot",
		filters: [{ field: "priority", values: ["high"] }],
	});
	const mine = [{ field: "priority", values: ["high", "low"] }];
	const theirs = [{ field: "priority", values: ["urgent"] }];
	await open(page, `${BOARD}&view=${view.id}`);
	await filterBy(page, "Low");
	await page.keyboard.press("Escape");
	await shown(page, ["ROCK-1", "ROCK-3", "ROCK-4"]);
	view.filters = theirs as never;
	await refreshed(page);
	// Looking at something else in between does not make it forgotten.
	await page.getByTestId("bview-list").click();
	await page.goBack();
	await saveToView(page);
	const notice = page.getByTestId("notice");
	await expect(notice).toContainText(
		'The view "Hot" was not changed. Somebody else changed its filters meanwhile.',
	);
	expect([patches(), view.filters]).toEqual([[], theirs]);
	await shown(page, ["ROCK-1", "ROCK-3", "ROCK-4"]);
	await saveToView(page);
	await expect(page.getByText("Not saved")).toHaveCount(0);
	await expect(notice).toHaveCount(0);
	expect(view.filters).toEqual(mine);

	// To take theirs instead.
	await filterBy(page, "Urgent");
	await page.keyboard.press("Escape");
	view.filters = theirs as never;
	await refreshed(page);
	await page.getByRole("button", { name: "Undo changes" }).click();
	await shown(page, ["ROCK-2"]);
	expect(patches()).toHaveLength(1);
});

test("one's own saves are no change by somebody else", async ({ page }) => {
	const view = saved({ name: "Hot", filters: [] });
	await open(page, `${BOARD}&view=${view.id}`);
	const first = gate();
	api.before = async ({ method }) => {
		if (method === "PATCH") await first.opened;
		return undefined;
	};
	await filterBy(page, "High");
	await page.keyboard.press("Escape");
	await saveToView(page);
	await filterBy(page, "Low");
	await page.keyboard.press("Escape");
	first.open();
	await expect.poll(() => patches().length).toBe(1);
	// The newer change was not saved with it, and is still here.
	await expect(page.getByText("Not saved")).toBeVisible();
	await shown(page, ["ROCK-1", "ROCK-3", "ROCK-4"]);
	await saveToView(page);
	await expect(page.getByText("Not saved")).toHaveCount(0);
	expect(view.filters).toEqual([
		{ field: "priority", values: ["high", "low"] },
	]);
	await expect(page.getByTestId("notice")).toHaveCount(0);
});

test("a broken filter in the address is none, and takes nothing away", async ({
	page,
}) => {
	const view = saved({
		name: "Hot",
		filters: [{ field: "priority", values: ["high", "low"] }],
		display: { order: "priority" },
	});
	for (const filter of [
		{ status: 3 },
		["status"],
		{ status: [] },
		{ priority: ["low"], status: 3 },
		{ priority: [""] },
		{ priority: ["x".repeat(201)] },
		{ priority: Array(51).fill("low") },
	]) {
		await open(page, having(filter, { order: "mood" }, view.id));
		await shown(page, ["ROCK-3", "ROCK-1", "ROCK-4"]);
		await expect(page.getByText("Not saved")).toHaveCount(0);
	}
	await open(page, having({}, undefined, view.id));
	await expect(chips(page)).toHaveCount(0);
	await expect.poll(async () => (await all(page)).length).toBe(6);
});

test("a filter for somebody who left finds what is still theirs", async ({
	page,
}) => {
	api.people.acme.push(someone("dan", "Dan Dole", { active: false }));
	// Ben is not in the organization any more, and Dan can't sign in.
	api.people.acme = api.people.acme.filter((one) => one.id !== "ben");
	api.orgs.acme.tickets[3].assigneeId = "dan";
	const view = saved({
		name: "To hand over",
		filters: [{ field: "assignee", values: ["ben", "dan"] }],
	});
	await open(page, `${BOARD}&view=${view.id}`);
	await shown(page, ["ROCK-3", "ROCK-4"]);
	await expect(chips(page)).toHaveText([
		"Assignee: Someone else, Dan Dole (deactivated)",
	]);
});

/** Nothing is ever near: what isn't drawn stays so until it is asked for. */
const neverNear = (page: Page) =>
	page.addInitScript(() => {
		window.IntersectionObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		} as never;
	});

test("where cards are not drawn yet, none can be dropped", async ({ page }) => {
	for (let n = 0; n < 50; n++)
		api.ticket("acme", board, "rock-status-3", { title: `More ${n}` });
	await neverNear(page);
	await open(page);
	const long = column(page, "In review");
	const drawn = long.locator("[data-key]");
	await expect(drawn).toHaveCount(30);
	const rest = long.locator(".undrawn");
	const moves = () =>
		api.asked
			.filter((a) => a.path.endsWith("/move"))
			.map((a) => a.body.position);
	/** Drags ROCK-5 by way of a place where it may go, to `y` below the last card
	 * that is drawn. */
	const dragTo = async (y: number, lines: number) => {
		await card(page, "ROCK-5").hover();
		await page.mouse.down();
		const over = async (x: number, y: number, lines: number) => {
			// Only the second move over the same thing counts as being over it.
			await page.mouse.move(x, y);
			await page.mouse.move(x + 1, y + 1, { steps: 3 });
			await expect(page.locator(".dropline")).toHaveCount(lines);
		};
		const first = await drawn.nth(1).boundingBox();
		if (!first) throw new Error("no card");
		await over(first.x + 20, first.y + 60, 1);
		const end = await rest.evaluate((e, y) => {
			const view = e.closest(".vp") as HTMLElement;
			view.scrollBy(0, e.getBoundingClientRect().top + y - 500);
			const { x, top } = e.getBoundingClientRect();
			return { x, top };
		}, y);
		await over(end.x + 20, end.top + y, lines);
		await page.mouse.up();
	};
	await dragTo(40, 0);
	await dragTo(1500, 0);
	await page.waitForTimeout(300);
	expect(moves()).toEqual([]);
	await inColumn(page, "Done", ["ROCK-5"]);
	// On the lower half of the last card it is between that and the next.
	await dragTo(-30, 1);
	await expect.poll(moves).toEqual([30]);
});

test("more of a long list can be asked for with the keyboard", async ({
	page,
}) => {
	for (let n = 0; n < 50; n++)
		api.ticket("acme", board, "rock-status-3", { title: `More ${n}` });
	await neverNear(page);
	for (const [view, rows] of [
		["board", "section[aria-label='In review'] [data-key]"],
		["list", ".lrow"],
	]) {
		await open(page, `${BOARD}&view=${view}`);
		const all = page.locator(rows);
		const before = await all.count();
		await page.getByRole("button", { name: "Show 20 more" }).focus();
		await page.keyboard.press("Enter");
		await expect(all).toHaveCount(before + 20);
		await expect(page.getByRole("button", { name: /^Show \d/ })).toHaveCount(0);
		// The first new one has the focus, and not the page's beginning.
		await expect(page.locator("[data-key]:focus")).toContainText("More 30");
	}
});

test("a saved view is renamed and deleted, and a refusal brings it back", async ({
	page,
}) => {
	const view = saved({ name: "Old name" });
	await open(page, `${BOARD}&view=${view.id}`);
	const act = async (name: string) => {
		await page.getByRole("button", { name: "View actions" }).click();
		await page.getByRole("menuitem", { name }).click();
	};
	await act("Rename");
	await page.getByRole("textbox", { name: "Name" }).fill("New name");
	await page.getByRole("button", { name: "Rename", exact: true }).click();
	await expect(page.getByRole("tab", { name: "New name" })).toBeVisible();
	await expect(page.getByRole("dialog")).toHaveCount(0);

	api.before = ({ method }) => (method === "DELETE" ? 403 : undefined);
	await act("Delete");
	await page.getByRole("button", { name: "Delete", exact: true }).click();
	await expect(page.getByText(/"New name" was not deleted/)).toBeVisible();
	await expect(page.getByRole("tab", { name: "New name" })).toBeVisible();
	api.before = () => undefined;
	await page.getByRole("tab", { name: "New name" }).click();
	await act("Delete");
	await page.getByRole("button", { name: "Delete", exact: true }).click();
	await expect(page.getByRole("tab", { name: "New name" })).toHaveCount(0);
	await expect(page.getByTestId("bview-board")).toHaveAttribute(
		"aria-selected",
		"true",
	);
	expect(api.orgs.acme.views).toEqual([]);
	// A link to it says that it is not there, and the rest can be used.
	await open(page, `${BOARD}&view=${view.id}`);
	await expect(page.getByText("Unknown board view.")).toBeVisible();
});

test("a saved view outlives a deleted status, and can be cleaned up", async ({
	page,
}) => {
	const view = saved({
		name: "Doing",
		kind: "board",
		filters: [
			{ field: "status", values: ["rock-status-2", "rock-status-gone"] },
			{ field: "assignee", values: ["@none", "gone"] },
		],
	});
	await open(page, `${BOARD}&view=${view.id}`);
	await shown(page, ["ROCK-4"]);
	await expect(chips(page)).toHaveText([
		"Status: In progress, Deleted status",
		"Assignee: Nobody, Someone else",
	]);
	await filterBy(page, "Deleted status", "Someone else");
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Save to view" }).click();
	await expect
		.poll(() => view.filters)
		.toEqual([
			{ field: "status", values: ["rock-status-2"] },
			{ field: "assignee", values: ["@none"] },
		]);

	await expect(page.getByText("Not saved")).toHaveCount(0);

	// With nothing but what is gone, it shows nothing rather than everything.
	view.filters = [{ field: "status", values: ["rock-status-gone"] }] as never;
	await page.reload();
	await expect(page.getByText("Nothing to show")).toBeVisible();
	await shown(page, []);
});

test("what a later version saved is no trouble", async ({ page }) => {
	const view = saved({
		name: "Galaxy",
		kind: "galaxy",
		filters: [{ field: "mood", values: ["good"] }],
		display: { order: "mood" },
	});
	await open(page, `${BOARD}&view=${view.id}`);
	await expect(page.getByText("Nothing to show")).toBeVisible();
	await page.getByRole("button", { name: /^Remove filter/ }).click();
	await shown(page, ALL);
	await expect(page.getByTestId("board-body")).toBeVisible();
});

test("views are of one board, and none goes along to another organization", async ({
	page,
}) => {
	api.board("acme", "Ships", "SHIP", STATUSES, { "To do": ["Float"] });
	saved({ name: "Rocket view" });
	saved({ name: "Ship view", boardId: "ship-board" });
	await open(page, having({ priority: ["high"] }));
	await expect(page.getByRole("tab", { name: "Rocket view" })).toBeVisible();
	await expect(page.getByRole("tab", { name: "Ship view" })).toHaveCount(0);
	await page.getByRole("link", { name: "Ships" }).first().click();
	await shown(page, ["SHIP-1"]);
	expect(page.url()).not.toContain("filter");
	await expect(page.getByRole("tab", { name: "Ship view" })).toBeVisible();

	await page.goBack();
	await shown(page, ["ROCK-3", "ROCK-4"]);
	await page.getByRole("button", { name: /Acme/ }).first().click();
	await page.getByRole("menuitem", { name: /Globex/ }).click();
	await page.goto("/resources?org=globex&item=weat-board");
	await shown(page, ["WEAT-1"]);
	await expect(page.getByRole("tab", { name: /view$/ })).toHaveCount(0);
	expect(
		api.asked.filter((a) => a.org === "globex" && a.method !== "GET"),
	).toEqual([]);
});

test("many saved views leave room, and every one can be reached", async ({
	page,
}) => {
	for (let n = 1; n <= 6; n++)
		saved({
			name: `View number ${n} with quite a long name`,
			kind: "calendar",
		});
	await open(page);
	await expect(page.getByRole("tab", { name: /^View number/ })).toHaveCount(2);
	await page.getByRole("button", { name: "4 more" }).click();
	await page.getByRole("menuitem", { name: /^View number 5/ }).click();
	await expect(
		page.getByRole("tab", { name: /^View number 5/ }),
	).toHaveAttribute("aria-selected", "true");
	await expect(page.getByRole("button", { name: "3 more" })).toBeVisible();
	await expect(
		page.getByRole("tab", { name: /^View number 5/ }),
	).toBeInViewport({ ratio: 1 });
	await expect(
		page.getByRole("button", { name: "Filter", exact: true }),
	).toBeInViewport({ ratio: 1 });
});

for (const [where, width, peek] of [
	["at 1440 pixels", 1440, ""],
	["at 1280 pixels", 1280, ""],
	["beside the side panel", 1440, "&peek=ROCK-1"],
] as const)
	test(`no tab is cut ${where}, and the open one keeps its name`, async ({
		page,
	}) => {
		for (const name of ["Bugs", "Mine this week", "Before the release", "Four"])
			saved({ name });
		await page.setViewportSize({ width, height: 900 });
		for (const view of ["board", "calendar", "view-2", "view-3"]) {
			await open(page, `${BOARD}&view=${view}${peek}`);
			const row = page.getByRole("tablist", { name: "Board views" });
			await expect(row.getByRole("tab", { selected: true })).toBeVisible();
			const { cut, named, from, dotted } = await row.evaluate((e) => {
				const box = e.getBoundingClientRect();
				const on = e.querySelector("[aria-selected=true] > span");
				return {
					dotted: [...e.querySelectorAll(".vtab > span")]
						.filter((name) => {
							// A fraction of a pixel counts, and scrollWidth has none.
							const text = document.createRange();
							text.selectNodeContents(name);
							const { width } = name.getBoundingClientRect();
							return text.getBoundingClientRect().width > width + 0.001;
						})
						.map((name) => name.textContent),
					from: e.scrollLeft,
					cut: [...e.children].filter((tab) => {
						const { left, right } = tab.getBoundingClientRect();
						return left < box.left - 1 || right > box.right + 1;
					}).length,
					named: on?.clientWidth ?? 0,
				};
			});
			expect([view, from, cut]).toEqual([view, 0, 0]);
			expect(named).toBeGreaterThan(25);
			// The names of the saved views that are not open give way first.
			if (width === 1440 && !peek)
				expect(dotted).toEqual(
					view === "view-3" ? ["Bugs", "Mine this week"] : [],
				);
		}
	});

for (const [where, width, peek] of [
	["in a window of 900 pixels", 900, ""],
	["in a window of 700 pixels", 700, ""],
	["beside the side panel at 1281 pixels", 1281, "&peek=ROCK-1"],
	["beside the side panel where it is narrowest", 1081, "&peek=ROCK-1"],
] as const)
	test(`Filter and Display are there ${where}, by their icons`, async ({
		page,
	}) => {
		for (const name of ["Bugs", "Mine this week", "Before the release", "Four"])
			saved({ name });
		await page.setViewportSize({ width, height: 800 });
		await open(page, `${BOARD}&view=view-3${peek}`);
		const bar = await page.locator(".viewbar").boundingBox();
		for (const name of ["Filter", "Display"]) {
			const button = page.getByRole("button", { name, exact: true });
			await expect(button).toBeInViewport({ ratio: 1 });
			const box = await button.boundingBox();
			expect(box?.width).toBeLessThan(40);
			expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
				(bar?.x ?? 0) + (bar?.width ?? 0),
			);
			// The tabs scroll, and these don't.
			await expect(page.locator(".vtabs").getByRole("button")).toHaveCount(0);
			await button.hover();
			await expect(
				page.locator("[data-slot=tooltip-content]", { hasText: name }),
			).toBeVisible();
			await page.mouse.move(0, 0);
		}
		// A filter can be set, and changed again.
		await filterBy(page, "High");
		await page.keyboard.press("Escape");
		await shown(page, ["ROCK-3", "ROCK-4"]);
		await filterBy(page, "High");
		await page.keyboard.press("Escape");
		await shown(page, ALL);
		await displayBy(page, "Newest first");
		expect(search(page).display).toEqual({ order: "newest" });
	});

test("a group of the list folds, with its number, until the page is loaded again", async ({
	page,
}) => {
	await open(page, `${BOARD}&view=list`);
	const group = page.getByRole("button", { name: "To do 3" });
	await expect(group).toHaveAttribute("aria-expanded", "true");
	await group.focus();
	await page.keyboard.press("Enter");
	await expect(group).toHaveAttribute("aria-expanded", "false");
	await expect(group).toBeFocused();
	await shown(page, ["ROCK-6", "ROCK-4", "ROCK-5"]);
	// Each on its own, and by another view or ticket it is not forgotten.
	await page.getByTestId("bview-backlog").click();
	await shown(page, ["ROCK-6"]);
	await page.getByRole("button", { name: "Medium 1" }).click();
	await shown(page, []);
	await page.getByTestId("bview-list").click();
	await shown(page, ["ROCK-6", "ROCK-4", "ROCK-5"]);
	// It is nobody else's: no address, and nothing for a saved view.
	expect(page.url()).toMatch(/view=list$/);
	expect(api.asked.filter((a) => a.method !== "GET")).toEqual([]);
	await group.click();
	await shown(page, ALL);
	await group.click();
	await page.reload();
	await shown(page, ALL);
});

test("a long group that is folded from its middle stays in sight, and opens again", async ({
	page,
}) => {
	for (let n = 0; n < 200; n++)
		api.ticket("acme", board, "rock-status-1", { title: `More ${n}` });
	for (let n = 0; n < 60; n++)
		api.ticket("acme", board, "rock-status-3", { title: `Late ${n}` });
	await open(page, `${BOARD}&view=list`);
	const group = page.getByRole("button", { name: "To do 203" });
	await page.locator(".work > .vp").evaluate((e) => e.scrollTo(0, 4000));
	await expect(group).toBeInViewport();
	await group.click();
	await expect(group).toBeInViewport({ ratio: 1 });
	await group.click();
	await expect(card(page, "ROCK-1")).toBeInViewport();
	// The rest still comes when somebody scrolls there.
	await expect
		.poll(
			async () => {
				await page
					.locator(".work > .vp")
					.evaluate((e) => e.scrollBy(0, e.clientHeight));
				return page.locator(".lrow").count();
			},
			{ intervals: [50] },
		)
		.toBe(266);
});

test("somebody else's view comes and goes without a reload", async ({
	page,
}) => {
	await open(page);
	const view = saved({ name: "From Ben" });
	await focusWindow(page);
	await expect(page.getByRole("tab", { name: "From Ben" })).toBeVisible();
	await page.getByRole("tab", { name: "From Ben" }).click();
	api.orgs.acme.views = [];
	await focusWindow(page);
	await expect(page.getByText("Unknown board view.")).toBeVisible();
	expect(view.name).toBe("From Ben");
});

test("the side panel keeps the filter, and Esc closes one thing at a time", async ({
	page,
}) => {
	await open(page, having({ priority: ["high"] }, undefined, "list"));
	await card(page, "ROCK-3").click();
	await expect(page.getByTestId("peek")).toBeVisible();
	expect(search(page).filter).toEqual({ priority: ["high"] });
	await shown(page, ["ROCK-3", "ROCK-4"]);
	await page.getByRole("button", { name: "Filter", exact: true }).click();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog", { name: "Filter" })).toHaveCount(0);
	await expect(page.getByTestId("peek")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("peek")).toHaveCount(0);
	await shown(page, ["ROCK-3", "ROCK-4"]);
	// Its own page, in a tab of the browser.
	const [other] = await Promise.all([
		page.context().waitForEvent("page"),
		card(page, "ROCK-3").click({ modifiers: ["ControlOrMeta"] }),
	]);
	expect(other.url()).toContain("item=ROCK-3");
});

test("a long list is drawn as far as it is looked at, and nothing is lost", async ({
	page,
}) => {
	for (let n = 0; n < 400; n++)
		api.ticket("acme", board, "rock-status-2", { title: `More ${n}` });
	await open(page);
	const many = column(page, "In progress");
	await expect(many.locator(".col-h .n")).toHaveText("401");
	await expect.poll(() => many.locator("[data-key]").count()).toBeLessThan(100);
	// A ticket moved to the end of it is drawn there, and keeps the focus.
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowRight");
	await expect(card(page, "ROCK-1")).toBeFocused();
	await expect(many.locator("[data-key]").last()).toHaveAttribute(
		"data-key",
		"ROCK-1",
	);
	await page.getByTestId("bview-list").click();
	const body = page.locator(".work > .vp");
	await expect.poll(() => page.locator(".lrow").count()).toBeLessThan(150);
	await expect
		.poll(async () => {
			await body.evaluate((e) => e.scrollTo(0, e.scrollHeight));
			return page.locator(".lrow").count();
		})
		.toBe(406);
	// Back to the same place.
	const at = await body.evaluate((e) => e.scrollTop);
	await page.getByTestId("bview-calendar").click();
	await page.goBack();
	await expect.poll(() => body.evaluate((e) => e.scrollTop)).toBe(at);
	await expect(card(page, "ROCK-5")).toBeInViewport();
});

for (const theme of ["dark", "light"])
	test(`filters and saved views are accessible in ${theme}`, async ({
		page,
	}) => {
		await page.addInitScript(
			(value) => localStorage.setItem("stellarc.theme", value),
			theme,
		);
		const view = saved({
			name: "Hot",
			filters: [{ field: "status", values: ["rock-status-1", "gone"] }],
		});
		await open(
			page,
			having({ priority: ["high", "low"] }, { order: "due" }, view.id),
		);
		await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
		const check = async (what: string) => {
			// Popups fade in, and half of a colour is another colour.
			await page.waitForTimeout(300);
			const { violations } = await new AxeBuilder({ page }).analyze();
			expect(
				violations
					.filter((v) => ["critical", "serious"].includes(v.impact ?? ""))
					.map((v) => `${v.id}: ${v.nodes[0]?.target.join(" ")}`),
				what,
			).toEqual([]);
		};
		await check("a changed view");
		await page.getByRole("button", { name: "Filter", exact: true }).click();
		await expect(
			page.getByRole("option", { name: "High", checked: true }),
		).toBeVisible();
		await check("the filter list");
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "Display", exact: true }).click();
		await check("the display menu");
		await page.keyboard.press("Escape");
		await page.goto(having({ due: ["today"], priority: ["low"] }));
		await expect(page.getByText("Nothing to show")).toBeVisible();
		await check("an empty result");
	});
