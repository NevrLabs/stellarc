import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { gate, ME, StandIn, someone } from "./stand-in";

/*
 * People's names in the build that people get, from a stand-in for the server
 * (stand-in.ts), and who a ticket can be given to.
 */

const PICTURES = "https://pictures.example/";
/** One red pixel. */
const PIXEL = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
	"base64",
);
const BOARD = "/resources?item=rock-board";
const AT = "2026-12-01T08:00:00.000Z";
let api: StandIn;

test.beforeEach(async ({ page }) => {
	api = new StandIn();
	api.board("acme", "Rockets", "ROCK", ["To do", "Done"], {
		"To do": ["Build the tank", "Paint the nose", "Fold the parachute"],
	});
	api.board("globex", "Weather", "WEAT", ["To do"], { "To do": ["Make rain"] });
	api.people.acme = [
		someone(ME.id, ME.name),
		someone("ben", "Ben Boyd"),
		someone("cy", "Cyrus Gone", { active: false }),
		someone("zoe", "Zoë Quinn"),
	];
	api.people.globex = [someone(ME.id, ME.name), someone("zoe", "Z. Quinn")];
	await api.serve(page);
});

const open = async (page: Page, url = BOARD) => {
	await page.goto(url);
	await expect(page.locator("html[data-hydrated='1']")).toBeAttached({
		timeout: 15000,
	});
};
const card = (page: Page, key: string) => page.locator(`[data-key="${key}"]`);
const face = (page: Page, key: string) => card(page, key).locator(".av");
const assign = (...people: (string | null)[]) => {
	for (const [i, id] of people.entries())
		api.orgs.acme.tickets[i].assigneeId = id;
};
const comment = (by: string, body: string) =>
	api.orgs.acme.comments.push({
		id: `comment-${api.orgs.acme.comments.length}`,
		ticketId: api.orgs.acme.tickets[0].id,
		body,
		createdBy: by,
		createdAt: AT,
		updatedAt: AT,
	});
const picker = async (page: Page) => {
	await page
		.getByTestId("ticket")
		.getByRole("button", { name: "Assignee" })
		.click();
	const list = page.getByRole("dialog", { name: "Assignee" });
	// The search box takes focus a moment after the list opens; anything typed
	// before that lands nowhere.
	await expect(list.getByRole("combobox")).toBeFocused();
	return list;
};

test("a page asks once for all it shows, and everybody has a name everywhere", async ({
	page,
}) => {
	assign("ben", "zoe", "ben");
	api.orgs.acme.tickets[0].createdBy = "zoe";
	comment("ben", "Tank ordered");
	comment("kaneo:unknown", "From before");
	await open(page);
	await expect(face(page, "ROCK-1")).toHaveText("BB");
	await expect(face(page, "ROCK-1")).toHaveAttribute("title", "Ben Boyd");
	await expect(face(page, "ROCK-2")).toHaveAttribute("title", "Zoë Quinn");
	expect(api.named).toEqual([{ org: "acme", ids: ["ben", "zoe"] }]);

	await card(page, "ROCK-1").hover();
	await expect(page.getByTestId("hover-card")).toContainText("Ben Boyd");
	await card(page, "ROCK-1").click();
	const ticket = page.getByTestId("ticket");
	await expect(ticket.getByRole("button", { name: "Assignee" })).toContainText(
		"Ben Boyd",
	);
	await expect(ticket).toContainText("by Zoë Quinn");
	const comments = page.getByTestId("comment");
	await expect(comments.nth(0)).toContainText("Ben Boyd");
	// An author whom an import didn't know.
	await expect(comments.nth(1)).toContainText("Deleted user");
	// Only who is new on the page.
	expect(api.named.slice(1)).toEqual([{ org: "acme", ids: ["kaneo:unknown"] }]);
});

test("the board doesn't wait for names, and nothing moves when they come", async ({
	page,
}) => {
	assign("ben", "zoe");
	comment("ben", "Tank ordered");
	const names = gate();
	api.beforeNames = async () => {
		await names.opened;
		return undefined;
	};
	await open(page, `${BOARD}&peek=ROCK-1`);
	await expect(page.getByTestId("comment")).toContainText("Tank ordered");
	const places = () =>
		page
			.locator("[data-key], [data-key] .av, .comment, .comment p, .facts > div")
			.evaluateAll((all) =>
				all.map((el) => {
					const { x, y, width, height } = el.getBoundingClientRect();
					return [x, y, width, height].map(Math.round).join();
				}),
			);
	const before = await places();
	expect(before.length).toBeGreaterThan(10);
	// Not known is not the same as unknown.
	await expect(page.locator("body")).not.toContainText("Deleted user");
	names.open();
	await expect(page.getByTestId("comment")).toContainText("Ben Boyd");
	expect(await places()).toEqual(before);
});

test("somebody deactivated keeps their name, with a mark", async ({ page }) => {
	assign("cy");
	comment("cy", "Goodbye");
	await open(page, `${BOARD}&peek=ROCK-1`);
	await expect(face(page, "ROCK-1")).toHaveAttribute(
		"title",
		"Cyrus Gone (deactivated)",
	);
	await expect(page.getByTestId("comment")).toContainText(
		"Cyrus Gone (deactivated)",
	);
});

for (const [what, status] of [
	["a 503", 503],
	["a 429", 429],
	["no connection", 0],
	["a 401 to who is still signed in", 401],
] as const)
	test(`after ${what} it asks again, a little later`, async ({ page }) => {
		assign("ben");
		const at: number[] = [];
		api.beforeNames = () => {
			at.push(Date.now());
			return at.length < 3 ? status : undefined;
		};
		await open(page);
		await expect(face(page, "ROCK-1")).toBeVisible();
		await expect(face(page, "ROCK-1")).toHaveText("BB", { timeout: 12_000 });
		expect(at).toHaveLength(3);
		expect(at[1] - at[0]).toBeGreaterThan(1400);
		expect(at[2] - at[1]).toBeGreaterThan(2900);
		// Once to begin with, and after each 401.
		expect(api.sessions).toBe(status === 401 ? 3 : 1);
		await expect(page.getByTestId("notice")).toHaveCount(0);
	});

test("more than 100 people are asked for one hundred after the other", async ({
	page,
}) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	for (let n = 0; n < 250; n++) {
		api.people.acme.push(someone(`p${n}`, `Person ${n}`));
		api.ticket("acme", board, "rock-status-1", {
			title: `Part ${n}`,
			assigneeId: `p${n}`,
		});
	}
	let [now, most] = [0, 0];
	api.beforeNames = async () => {
		most = Math.max(most, ++now);
		await new Promise((done) => setTimeout(done, 50));
		now--;
		return undefined;
	};
	await open(page);
	await expect(face(page, "ROCK-253")).toHaveAttribute("title", "Person 249");
	expect(api.named.map(({ ids }) => ids?.length)).toEqual([100, 100, 50]);
	expect(new Set(api.named.flatMap(({ ids }) => ids)).size).toBe(250);
	expect(most).toBe(1);
});

test("whoever turns out to be signed out asks for no more names", async ({
	page,
}) => {
	assign("ben");
	api.beforeNames = () => {
		api.me = null;
		return 401;
	};
	await open(page);
	await expect(page.getByText("You're signed out")).toBeVisible();
	// A second try would be within 2.5 seconds.
	await page.waitForTimeout(3000);
	expect(api.named).toHaveLength(1);
});

for (const status of [400, 403])
	test(`a hundred people refused with a ${status} are asked for once, and the next hundred get their names`, async ({
		page,
	}) => {
		const [board] = api.orgs.acme.boards as unknown as [
			{ id: string; prefix: string },
		];
		for (let n = 0; n < 150; n++) {
			api.people.acme.push(someone(`p${n}`, `Person ${n}`));
			api.ticket("acme", board, "rock-status-1", {
				title: `Part ${n}`,
				assigneeId: `p${n}`,
			});
		}
		api.beforeNames = ({ ids }) => (ids?.includes("p0") ? status : undefined);
		await open(page);
		await expect(face(page, "ROCK-153")).toHaveAttribute("title", "Person 149");
		// They are there, and nobody said otherwise.
		await expect(face(page, "ROCK-4")).toBeVisible();
		await expect(face(page, "ROCK-4")).not.toHaveAttribute("title");
		// A second try would be within 2.5 seconds.
		await page.waitForTimeout(3000);
		expect(api.named.map(({ ids }) => ids?.length)).toEqual([100, 50]);
	});

for (const status of [400, 403])
	test(`after a ${status} everybody is called what they were, and nobody new is gone`, async ({
		page,
	}) => {
		await page.clock.install();
		assign("ben", "gone");
		comment("zoe", "Round");
		await open(page);
		const ben = face(page, "ROCK-1");
		const gone = face(page, "ROCK-2");
		const author = page.getByTestId("comment");
		await expect(ben).toHaveAttribute("title", "Ben Boyd");
		// The server answered that nobody has this id.
		await expect(gone).toHaveAttribute("title", "Deleted user");
		api.beforeNames = () => status;
		await card(page, "ROCK-1").click();
		const named = (from = 0) => api.named.slice(from).flatMap(({ ids }) => ids);
		await expect.poll(() => named()).toContain("zoe");
		const before = api.named.length;
		await page.clock.fastForward("06:00");
		// Ben, too, has been asked for again by now, and refused.
		await expect.poll(() => named(before)).toContain("ben");
		const asked = api.named.length;
		await page.waitForTimeout(3000);
		expect(api.named).toHaveLength(asked);
		await expect(ben).toHaveAttribute("title", "Ben Boyd");
		await expect(gone).toHaveAttribute("title", "Deleted user");
		await expect(author).toContainText("Name not loaded yet");
		await expect(author).not.toContainText("Deleted user");
		api.beforeNames = () => undefined;
		await page.clock.fastForward("06:00");
		await expect(author).toContainText("Zoë Quinn");
	});

test("a picture covers the initials once it is there, and tells nobody where it is shown", async ({
	page,
}) => {
	Object.assign(api.people.acme[1], { picture: `${PICTURES}ben.png` });
	Object.assign(api.people.acme[3], { picture: `${PICTURES}broken` });
	assign("ben", "zoe");
	const referrers: (string | null)[] = [];
	await page.route(`${PICTURES}**`, async (route) => {
		referrers.push(await route.request().headerValue("referer"));
		return route.request().url().endsWith(".png")
			? route.fulfill({ contentType: "image/png", body: PIXEL })
			: route.fulfill({ contentType: "text/html", body: "<p>No picture" });
	});
	await open(page);
	const picture = (key: string) => face(page, key).locator("img");
	await expect(picture("ROCK-1")).toHaveCSS("opacity", "1");
	await expect.poll(() => referrers.length).toBe(2);
	await page.waitForTimeout(200);
	await expect(picture("ROCK-2")).toHaveCSS("opacity", "0");
	await expect(face(page, "ROCK-2")).toHaveText("ZQ");
	expect(referrers).toEqual([null, null]);
});

test("a name is text, whatever it holds", async ({ page }) => {
	const evil = '<img src=x onerror="window.hit=1">';
	api.people.acme.push(someone("eve", evil, { picture: "javascript:hit=1" }));
	assign("eve");
	await open(page, `${BOARD}&peek=ROCK-1`);
	await expect(
		page.getByTestId("ticket").getByRole("button", { name: "Assignee" }),
	).toContainText(evil);
	expect(await page.evaluate(() => Reflect.get(window, "hit"))).toBeUndefined();
});

test("no name goes along to another organization", async ({ page }) => {
	assign("ben", "zoe");
	Object.assign(api.orgs.globex.tickets[0], { assigneeId: "zoe" });
	const [board] = api.orgs.globex.boards as unknown as [
		{ id: string; prefix: string },
	];
	api.ticket("globex", board, "weat-status-0", {
		title: "Make snow",
		assigneeId: "ben",
	});
	await open(page);
	await expect(face(page, "ROCK-2")).toHaveAttribute("title", "Zoë Quinn");
	// An answer about the one before is still on its way, and so is the first
	// about the next one.
	const [late, first] = [gate(), gate()];
	api.beforeNames = async ({ org }) => {
		await (org === "acme" ? late : first).opened;
		return undefined;
	};
	comment("cy", "Goodbye");
	await card(page, "ROCK-1").click();
	await expect.poll(() => api.named.length).toBe(2);
	await page.getByRole("button", { name: /^Acme/ }).click();
	await page.getByRole("menuitem", { name: "Globex" }).click();
	await page.getByRole("link", { name: "Resources" }).first().click();
	await page.getByRole("link", { name: "Weather" }).first().click();
	await expect.poll(() => api.named.at(-1)?.org).toBe("globex");
	await expect(face(page, "WEAT-1")).toBeVisible();
	for (const key of ["WEAT-1", "WEAT-2"])
		await expect(face(page, key)).not.toHaveAttribute("title");
	first.open();
	// The same id, and what this organization calls it.
	await expect(face(page, "WEAT-1")).toHaveAttribute("title", "Z. Quinn");
	await expect(face(page, "WEAT-2")).toHaveAttribute("title", "Deleted user");
	late.open();
	await page.waitForTimeout(300);
	await expect(page.locator("body")).not.toContainText(/Ben Boyd|Cyrus|Zoë/);
	expect(api.named.at(-1)).toMatchObject({ org: "globex" });
});

test("the next person sees no name of the one before", async ({ page }) => {
	assign("ben");
	await page.route("**/auth/sign-out", (route) => {
		api.me = null;
		return route.fulfill({ json: { ended: "all" } });
	});
	await open(page);
	await expect(face(page, "ROCK-1")).toHaveAttribute("title", "Ben Boyd");
	await page.getByRole("button", { name: ME.name }).click();
	await page.getByRole("menuitem", { name: "Sign out" }).click();
	await expect(page.getByText("You're signed out")).toBeVisible();
	await expect(page.locator("body")).not.toContainText("Ben Boyd");
	const kept = await page.evaluate(() =>
		JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
	);
	expect(kept).not.toContain("Ben Boyd");
	// Somebody who may see the board, and whom no names are answered.
	api.me = { id: "rea", orgs: [{ id: "acme", name: "Acme" }] };
	Object.assign(api.me, { name: "Rea Reader", email: "rea@example.com" });
	api.beforeNames = () => 503;
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	await expect.poll(() => api.named.length).toBeGreaterThan(1);
	await expect(face(page, "ROCK-1")).not.toHaveAttribute("title");
	await expect(page.locator("body")).not.toContainText("Ben Boyd");
});

test("a ticket is given to anyone in the organization, found by name", async ({
	page,
}) => {
	api.people.acme.unshift(someone("agent:bot", "Zoe Bot"));
	await open(page, `${BOARD}&peek=ROCK-1`);
	const list = await picker(page);
	const options = list.getByRole("option");
	// You and nobody first. No agent, and nobody deactivated.
	await expect(options).toHaveText([
		/Me\s*Ann Archer$/,
		// Said as well as drawn.
		/Nobody\s*Assigned now/,
		/Ben Boyd$/,
		/Zoë Quinn/,
	]);
	await expect(list.getByRole("combobox")).toBeFocused();
	await page.keyboard.type("zoe");
	await expect(options).toHaveText([/Zoë Quinn/]);
	await page.keyboard.press("Enter");
	const assignee = page
		.getByTestId("ticket")
		.getByRole("button", { name: "Assignee" });
	await expect(assignee).toContainText("Zoë Quinn");
	await expect(assignee).toBeFocused();
	const changed = () => api.asked.filter((a) => a.method === "PATCH").at(-1);
	await expect.poll(() => changed()?.body).toMatchObject({ assigneeId: "zoe" });

	// Who has it is listed right after the first two, and is marked.
	await picker(page);
	await expect(options.nth(2)).toContainText("Zoë Quinn");
	await expect(options.nth(2)).toHaveAttribute("data-checked", "true");
	await expect(options).toHaveCount(4);
	const marked = list.getByRole("option", { name: "Assigned now" });
	await expect(marked).toHaveText([/Zoë Quinn/]);
	await page.keyboard.type("nobody by that name");
	await expect(list.getByRole("status")).toHaveText("No matches");
	await page.keyboard.press("Escape");
	await expect(list).toHaveCount(0);
	// The drawer is still open: Escape was the list's.
	await picker(page);
	await options.filter({ hasText: "Nobody" }).click();
	await expect(assignee).toContainText("Nobody");
	await picker(page);
	await page.keyboard.type("archer");
	await expect(options).toHaveText([/Me\s*Ann Archer/]);
	await options.click();
	await expect(assignee).toContainText("Ann Archer");
	await expect.poll(() => changed()?.body).toMatchObject({ assigneeId: ME.id });
	await picker(page);
	await expect(marked).toHaveText([/Me\s*Ann Archer/]);
});

test("whoever is deactivated or leaves while the list is open can't be chosen any more", async ({
	page,
}) => {
	const mia = someone("mia", "Mia Moss");
	api.people.acme.push(mia);
	assign("mia");
	await page.clock.install();
	await open(page, `${BOARD}&peek=ROCK-1`);
	const options = (await picker(page)).getByRole("option");
	await expect(options).toHaveText([
		/Me/,
		/Nobody/,
		/Mia Moss/,
		/Ben Boyd/,
		/Zoë Quinn/,
	]);
	mia.active = false;
	api.people.acme[1].active = false;
	api.people.acme = api.people.acme.filter(({ id }) => id !== "zoe");
	// By then names are asked for again.
	await page.clock.fastForward("06:00");
	// Who has the ticket stays.
	await expect(options).toHaveText([
		/Me/,
		/Nobody/,
		/Mia Moss \(deactivated\)/,
	]);
});

test("a page of people that comes after the list was closed changes nothing", async ({
	page,
}) => {
	assign("ben");
	const late = gate();
	let asked = false;
	await page.route("**/principals", async (route) => {
		if (route.request().postDataJSON().ids) return route.fallback();
		asked = true;
		await late.opened;
		await route.fulfill({
			json: { principals: [someone("ben", "Old Name")], next: null },
		});
	});
	await open(page, `${BOARD}&peek=ROCK-1`);
	await expect(face(page, "ROCK-1")).toHaveAttribute("title", "Ben Boyd");
	const list = await picker(page);
	await expect.poll(() => asked).toBe(true);
	await page.keyboard.press("Escape");
	await expect(list).toHaveCount(0);
	const answer = page.waitForResponse("**/principals");
	late.open();
	await (await answer).finished();
	await page.waitForTimeout(300);
	await expect(face(page, "ROCK-1")).toHaveAttribute("title", "Ben Boyd");
});

test("a new title leaves a ticket with who has it, deactivated or gone", async ({
	page,
}) => {
	assign("cy", "gone");
	for (const [i, key, name] of [
		[0, "ROCK-1", "Cyrus Gone (deactivated)"],
		[1, "ROCK-2", "Deleted user"],
	] as const) {
		await open(page, `${BOARD}&peek=${key}`);
		const ticket = page.getByTestId("ticket");
		await ticket.getByRole("button", { name: "Edit", exact: true }).click();
		await ticket.getByLabel("Title").fill("Another title");
		await ticket.getByRole("button", { name: "Save" }).click();
		await expect(ticket.getByRole("heading", { level: 1 })).toHaveText(
			"Another title",
		);
		await expect(
			ticket.getByRole("button", { name: "Assignee" }),
		).toContainText(name);
		expect(api.asked.filter((a) => a.method === "PATCH").at(-1)?.body).toEqual({
			title: "Another title",
		});
		expect(api.orgs.acme.tickets[i].assigneeId).toBe(["cy", "gone"][i]);
	}
});

test("somebody deactivated stays where they are assigned, and can't be chosen", async ({
	page,
}) => {
	assign("cy", "ben");
	await open(page, `${BOARD}&peek=ROCK-1`);
	const list = await picker(page);
	await expect(list.getByRole("option").nth(2)).toContainText(
		"Cyrus Gone (deactivated)",
	);
	const changes = () => api.asked.filter((a) => a.method === "PATCH").length;
	await list.getByRole("option").nth(2).click();
	await expect(list).toHaveCount(0);
	expect(changes()).toBe(0);
	await open(page, `${BOARD}&peek=ROCK-2`);
	await picker(page);
	await expect(list.getByRole("option")).toHaveCount(4);
	await page.keyboard.type("cyrus");
	await expect(list.getByRole("status")).toHaveText("No matches");
});

test("of a large organization only as many pages are read as it takes", async ({
	page,
}) => {
	api.people.acme = [
		// An organization's agents come first in the server's order.
		...Array.from({ length: 120 }, (_, n) =>
			someone(`agent:a${n}`, `Robot ${n}`),
		),
		...Array.from({ length: 900 }, (_, n) =>
			someone(`p${String(n).padStart(3, "0")}`, `Person ${n}`),
		),
	];
	await open(page, `${BOARD}&peek=ROCK-1`);
	const pages = () => api.named.filter(({ ids }) => !ids).length;
	const list = await picker(page);
	await expect(list.getByRole("option")).toHaveCount(52);
	expect(pages()).toBe(2);
	// On page 6 of 11.
	await page.keyboard.type("person 450");
	await expect(list.getByRole("option")).toHaveText([/Person 450/]);
	await expect(list.getByRole("status")).toHaveText("");
	expect(pages()).toBe(11);
	await page.keyboard.press("Escape");
	await expect(list).toHaveCount(0);

	// Closed, it reads no further.
	const held = gate();
	const before = pages();
	api.beforeNames = async () => {
		await held.opened;
		return undefined;
	};
	await picker(page);
	await expect.poll(pages).toBe(before + 1);
	await page.keyboard.press("Escape");
	await expect(list).toHaveCount(0);
	held.open();
	await page.waitForTimeout(300);
	expect(pages()).toBe(before + 1);
	// At the end of the list there is more: up from the first is the last.
	api.beforeNames = () => undefined;
	await picker(page);
	await expect(list.getByRole("option")).toHaveCount(52);
	await page.keyboard.press("ArrowUp");
	await expect(list.getByRole("option")).toHaveCount(102);
});

test("the list of people says when it can't be read, and goes on by itself", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	let failing = true;
	api.beforeNames = () => (failing ? 503 : undefined);
	const list = await picker(page);
	await expect(list.getByRole("status")).toHaveText(
		"People can't be loaded right now. Trying again.",
	);
	await expect(list.getByRole("option")).toHaveCount(2);
	// Closed, it doesn't try again. The first time would be within 2.5 seconds.
	await page.keyboard.press("Escape");
	await expect(list).toHaveCount(0);
	// The page itself still asks for the names that it shows.
	const pages = () => api.named.filter(({ ids }) => !ids).length;
	const asked = pages();
	await page.waitForTimeout(3000);
	expect(pages()).toBe(asked);
	await picker(page);
	await expect(list.getByRole("status")).toContainText("Trying again");
	failing = false;
	await expect(list.getByRole("option")).toHaveCount(4, { timeout: 12_000 });
	await expect(list.getByRole("status")).toHaveText("");
});

test("a page of people that is refused is not asked for again, and the list says so", async ({
	page,
}) => {
	for (let n = 0; n < 200; n++)
		api.people.acme.push(someone(`p${n}`, `Person ${n}`));
	api.beforeNames = ({ cursor }) => (cursor ? 400 : undefined);
	await open(page, `${BOARD}&peek=ROCK-1`);
	const list = await picker(page);
	await expect(list.getByRole("option")).toHaveCount(52);
	await page.keyboard.type("person 199");
	await expect(list.getByRole("status")).toHaveText(
		"People can't be loaded right now.",
	);
	await page.waitForTimeout(3000);
	expect(api.named.filter(({ cursor }) => cursor)).toHaveLength(1);
	// Whoever was read can still be chosen.
	await list.getByRole("combobox").fill("ben");
	await expect(list.getByRole("option")).toHaveText([/Ben Boyd/]);
});

test("a new ticket can be for somebody else", async ({ page }) => {
	await open(page);
	await page.getByRole("button", { name: "New ticket" }).click();
	const form = page.getByRole("dialog", { name: "New ticket" });
	await form.getByLabel("Title").fill("Light the engine");
	await form.getByRole("button", { name: "Assignee" }).click();
	await expect(
		page.getByRole("dialog", { name: "Assignee" }).getByRole("combobox"),
	).toBeFocused();
	await page.keyboard.type("ben");
	await expect(page.getByRole("option")).toHaveText([/Ben Boyd/]);
	// Enter chooses, and doesn't send the form.
	await page.keyboard.press("Enter");
	await expect(form.getByRole("button", { name: "Assignee" })).toContainText(
		"Ben Boyd",
	);
	expect(api.asked.filter((a) => a.method === "POST")).toEqual([]);
	await form.getByRole("button", { name: "Create ticket" }).click();
	await expect(form).toHaveCount(0);
	expect(api.asked.filter((a) => a.method === "POST")[0].body).toMatchObject({
		title: "Light the engine",
		assigneeId: "ben",
	});
});

for (const colorScheme of ["dark", "light"] as const)
	test(`names and the list of people are accessible, ${colorScheme}`, async ({
		page,
	}) => {
		await page.emulateMedia({ colorScheme });
		assign("cy", "ben", "gone");
		comment("cy", "Goodbye");
		await open(page, `${BOARD}&peek=ROCK-1`);
		await expect(page.getByTestId("comment")).toContainText("Cyrus Gone");
		const check = async (what: string) => {
			await page.evaluate(() =>
				Promise.allSettled(
					document
						.getAnimations()
						.filter(
							(a) =>
								a.effect?.getComputedTiming().endTime !==
								Number.POSITIVE_INFINITY,
						)
						.map((a) => a.finished),
				),
			);
			const { violations } = await new AxeBuilder({ page }).analyze();
			expect(
				violations
					.filter((v) => ["critical", "serious"].includes(v.impact ?? ""))
					.map((v) => `${v.id}: ${v.nodes[0]?.target.join(" ")}`),
				what,
			).toEqual([]);
		};
		await check("a board and an open ticket");
		const list = await picker(page);
		await expect(list.getByRole("option")).toHaveCount(5);
		await check("the list of people");
	});
