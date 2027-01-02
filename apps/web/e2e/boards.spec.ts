import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { type Asked, changed, gate, ME, StandIn } from "./stand-in";

/*
 * The build that people get: signing in, and boards that come from a server
 * (stand-in.ts). What it must never do is in the names of the tests.
 */

const STATUSES = ["Backlog", "To do", "In progress", "In review", "Done"];
let api: StandIn;

test.beforeEach(async ({ page }) => {
	api = new StandIn();
	api.board("acme", "Rockets", "ROCK", STATUSES, {
		"To do": ["Build the tank", "Paint the nose", "Fold the parachute"],
		Done: ["Buy the fuel"],
	});
	api.board("globex", "Weather", "WEAT", STATUSES, { "To do": ["Make rain"] });
	await api.serve(page);
});

const BOARD = "/resources?item=rock-board";
const open = async (page: Page, url = BOARD) => {
	await page.goto(url);
	await expect(page.locator("html[data-hydrated='1']")).toBeAttached({
		timeout: 15000,
	});
};
const column = (page: Page, name: string) =>
	page.getByRole("region", { name, exact: true });
/** The keys in a column, from the top. */
const keys = (page: Page, name: string) =>
	column(page, name)
		.locator("[data-key]")
		.evaluateAll((cards) => cards.map((c) => c.getAttribute("data-key")));
const card = (page: Page, key: string) => page.locator(`[data-key="${key}"]`);
const focusWindow = (page: Page) =>
	page.evaluate(() => window.dispatchEvent(new Event("focus")));
const reads = () => api.asked.filter((a) => a.method === "GET").length;
const writes = () => api.asked.filter((a) => a.method !== "GET");
/** A text says which version it was made from. Nothing else does. */
const ifVersion = expect.any(String);
const isMove = ({ path }: { path: string }) => path.endsWith("/move");
/** Reads everything again, and waits until it shows. */
const refresh = async (page: Page) => {
	const answered = page.waitForResponse((r) => r.url().includes("/tickets"));
	await focusWindow(page);
	await answered;
	await page.waitForTimeout(200);
};
const BEN = {
	id: "ben",
	name: "Ben Boyd",
	email: "ben@example.com",
	orgs: [{ id: "acme", name: "Acme" }],
};
/** Another tab of the same browser. */
const anotherTab = async (context: BrowserContext) => {
	const tab = await context.newPage();
	await api.serve(tab);
	await tab.route("**/auth/sign-out", (route) => {
		api.me = null;
		return route.fulfill({ json: { ended: "all" } });
	});
	await open(tab);
	await expect(card(tab, "ROCK-1")).toBeVisible();
	return tab;
};
const signOut = async (page: Page) => {
	await page.getByRole("button", { name: ME.name }).click();
	await page.getByRole("menuitem", { name: "Sign out" }).click();
	await expect(page.getByText("You're signed out")).toBeVisible();
};

test("signed out, there is one page with a way to sign in", async ({
	page,
}) => {
	api.me = null;
	await open(page);
	await expect(page.getByText("You're signed out")).toBeVisible();
	await expect(page.getByRole("link")).toHaveCount(1);
	await expect(page.getByRole("link", { name: "Sign in" })).toHaveAttribute(
		"href",
		`/auth/sign-in?return=${encodeURIComponent(BOARD)}`,
	);
	expect(api.asked).toEqual([]);
});

test("a session that ends while working leads to signing in", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	api.me = null;
	await focusWindow(page);
	await expect(page.getByText("Your sign-in has ended")).toBeVisible();
	await expect(page.getByText("Build the tank")).toHaveCount(0);
});

test("a permission taken away takes the boards off the screen", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	api.before = () => 403;
	await focusWindow(page);
	await expect(
		page.getByText("You can't see this organization's boards"),
	).toBeVisible();
	await expect(page.getByText("Rockets")).toHaveCount(0);
});

test("signing out asks the server and shows its answer", async ({ page }) => {
	let status = 503;
	await page.route("**/auth/sign-out", (route) =>
		route.fulfill({
			status,
			json: status === 200 ? { ended: "all" } : { message: "Still signed in." },
		}),
	);
	await open(page);
	await page.getByRole("button", { name: ME.name }).click();
	await page.getByRole("menuitem", { name: "Sign out" }).click();
	await expect(page.getByText("Signing out was not confirmed")).toBeVisible();
	await expect(page.getByText("Still signed in.")).toBeVisible();
	status = 200;
	await page.getByRole("button", { name: "Sign out again" }).click();
	await expect(page.getByText("You're signed out")).toBeVisible();
});

test("a server that can't be reached is not a signed-out person", async ({
	page,
}) => {
	await page.route("**/auth/session", (route) => route.abort());
	await open(page);
	await expect(page.getByText("The server can't be reached")).toBeVisible();
	await page.unroute("**/auth/session");
	await api.serve(page);
	await page.getByRole("button", { name: "Try again" }).click();
	await expect(card(page, "ROCK-1")).toBeVisible();
});

test("a server error is not an empty board", async ({ page }) => {
	api.before = ({ path }) => (path.endsWith("/tickets") ? 500 : undefined);
	await open(page);
	await expect(page.getByText("The boards can't be loaded")).toBeVisible();
	await expect(page.getByTestId("board-body")).toHaveCount(0);
	await expect(page.getByText("No boards yet")).toHaveCount(0);

	api.before = () => undefined;
	await page.getByRole("button", { name: "Try again" }).click();
	await expect(card(page, "ROCK-1")).toBeVisible();
	// Later on, what is there stays, and says that it may be old.
	api.before = () => 503;
	await focusWindow(page);
	await expect(page.getByTestId("stale")).toBeVisible();
	await expect(card(page, "ROCK-1")).toBeVisible();
});

test("a refused move goes back and says so", async ({ page }) => {
	await open(page);
	const answer = gate();
	api.before = async ({ method }) => {
		if (method !== "POST") return undefined;
		await answer.opened;
		return 403;
	};
	await card(page, "ROCK-1").dragTo(column(page, "In progress"));
	// At once, before the server has answered.
	await expect.poll(() => keys(page, "In progress")).toContain("ROCK-1");
	answer.open();
	await expect(page.getByTestId("notice")).toHaveText(
		"ROCK-1 was not moved. You don't have permission to do that.",
	);
	expect(await keys(page, "In progress")).toEqual([]);
	expect(await keys(page, "To do")).toEqual(["ROCK-1", "ROCK-2", "ROCK-3"]);
});

test("nothing of an organization shows after switching to another", async ({
	page,
}) => {
	// Home, where one lands after switching, lists what is assigned to you.
	api.orgs.acme.tickets[0].assigneeId = ME.id;
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	await card(page, "ROCK-1").click();
	await expect(page.getByTestId("ticket")).toBeVisible();
	const late = gate();
	const globex = gate();
	api.after = ({ org }) => (org === "acme" ? late.opened : globex.opened);
	// The old organization is being read again when it is left.
	await focusWindow(page);
	await page.getByRole("button", { name: "Acme" }).click();
	// Whatever is drawn from here on, even for one frame, is looked at.
	await page.evaluate(() => {
		const old = /Rockets|ROCK-|tank|parachute/;
		const seen: string[] = [];
		Object.assign(window, { seen });
		new MutationObserver(() => {
			const now = document.querySelector(".org")?.textContent ?? "";
			const { textContent } = document.body;
			if (now.includes("Globex") && old.test(textContent ?? ""))
				seen.push(textContent ?? "");
		}).observe(document.body, { childList: true, subtree: true });
	});
	await page.getByRole("menuitem", { name: "Globex" }).click();
	await expect(page.locator(".org")).toContainText("Globex");
	await expect(page.locator("body")).not.toContainText(/Rockets|ROCK-|tank/);
	await expect(page.getByTestId("org-state")).toContainText("Loading");
	late.open();
	await page.waitForTimeout(300);
	await expect(page.locator("body")).not.toContainText(/Rockets|ROCK-|tank/);
	globex.open();
	await page.getByTestId("rail-resources").click();
	await expect(page.getByTestId("side-row").last()).toContainText("Weather");
	await expect(page.locator("body")).not.toContainText(/Rockets|ROCK-|tank/);
	expect(await page.evaluate(() => Reflect.get(window, "seen"))).toEqual([]);
});

test("reading again does not undo a change that is on its way", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();

	// Read before the change, and answered after it: old news.
	const old = gate();
	const isList = ({ method, path }: { method: string; path: string }) =>
		method === "GET" && path.endsWith("/tickets");
	api.after = (asked) => (isList(asked) ? old.opened : undefined);
	const lists = api.asked.filter(isList).length;
	await focusWindow(page);
	await expect
		.poll(() => api.asked.filter(isList).length)
		.toBeGreaterThan(lists);
	await card(page, "ROCK-1").dragTo(column(page, "In progress"));
	await expect
		.poll(() => api.asked.some((a) => a.path.endsWith("/move")))
		.toBe(true);
	await page.evaluate(() => {
		const back: boolean[] = [];
		Object.assign(window, { back });
		new MutationObserver(() => {
			if (
				document.querySelector(
					'section[aria-label="To do"] [data-key="ROCK-1"]',
				)
			)
				back.push(true);
		}).observe(document.body, { childList: true, subtree: true });
	});
	api.after = () => undefined;
	old.open();
	await page.waitForTimeout(300);
	expect(await keys(page, "In progress")).toContain("ROCK-1");

	// Read while the server has not taken the change yet.
	const slow = gate();
	api.before = async ({ method }) => {
		if (method === "POST") await slow.opened;
		return undefined;
	};
	await card(page, "ROCK-2").dragTo(column(page, "Backlog"));
	const before = reads();
	await focusWindow(page);
	await expect.poll(reads).toBeGreaterThan(before + 2);
	await page.waitForTimeout(300);
	expect(await keys(page, "Backlog")).toEqual(["ROCK-2"]);
	slow.open();
	await page.waitForTimeout(300);
	expect(await keys(page, "Backlog")).toEqual(["ROCK-2"]);
	expect(await page.evaluate(() => Reflect.get(window, "back"))).toEqual([]);
});

test("quick moves reach the server one by one, in the order made", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	let busy = 0;
	let most = 0;
	api.before = async ({ method }) => {
		if (method !== "POST") return undefined;
		most = Math.max(most, ++busy);
		// The first one is the slowest.
		await new Promise((done) =>
			setTimeout(
				done,
				api.asked.filter((a) => a.method === "POST").length > 1 ? 10 : 250,
			),
		);
		busy--;
		return undefined;
	};
	await card(page, "ROCK-1").focus();
	// Faster than the screen is drawn.
	await page.evaluate(async () => {
		window.requestAnimationFrame = () => 0;
		for (const key of ["ArrowDown", "ArrowDown", "ArrowRight", "ArrowRight"]) {
			document.activeElement?.dispatchEvent(
				new KeyboardEvent("keydown", { key, shiftKey: true, bubbles: true }),
			);
			await new Promise((done) => setTimeout(done));
		}
	});
	expect(await keys(page, "In review")).toEqual(["ROCK-1"]);
	await expect(card(page, "ROCK-1")).toBeFocused();
	const moves = () => api.asked.filter((a) => a.path.endsWith("/move"));
	await expect.poll(() => moves().length).toBe(4);
	await page.waitForTimeout(300);
	expect(most).toBe(1);
	expect(moves().map((m) => m.body)).toEqual([
		{ statusId: "rock-status-1", position: 1 },
		{ statusId: "rock-status-1", position: 2 },
		{ statusId: "rock-status-2", position: 0 },
		{ statusId: "rock-status-3", position: 0 },
	]);
	expect(await keys(page, "In review")).toEqual(["ROCK-1"]);
	expect(await keys(page, "To do")).toEqual(["ROCK-2", "ROCK-3"]);
});

test("a ticket is dropped where the line shows", async ({ page }) => {
	await open(page);
	const box = await card(page, "ROCK-3").boundingBox();
	await card(page, "ROCK-1").dragTo(card(page, "ROCK-3"), {
		targetPosition: { x: 20, y: (box?.height ?? 0) - 4 },
	});
	await expect
		.poll(() => keys(page, "To do"))
		.toEqual(["ROCK-2", "ROCK-3", "ROCK-1"]);
	await page.reload();
	await expect
		.poll(() => keys(page, "To do"))
		.toEqual(["ROCK-2", "ROCK-3", "ROCK-1"]);
});

test("HTML that others wrote stays text", async ({ page }) => {
	const evil = `<img src=x onerror="window.hit=1"> [x](javascript:hit=1)`;
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	const t = api.ticket("acme", board, "rock-status-1", {
		title: evil,
		description: `<script>window.hit=1</script> javascript:hit=1 [[${evil}]]`,
	});
	api.orgs.acme.comments.push({
		id: "comment-1",
		ticketId: t.id,
		body: `<iframe srcdoc="<script>parent.hit=1</script>"></iframe>${evil}`,
		createdBy: "somebody",
		createdAt: "2026-12-01T08:00:00.000Z",
		updatedAt: "2026-12-01T08:00:00.000Z",
	});
	await open(page);
	await expect(card(page, "ROCK-5")).toContainText(evil);
	await card(page, "ROCK-5").click();
	await expect(page.getByTestId("comment")).toContainText(`</iframe>${evil}`);
	await expect(page.getByTestId("comment")).toContainText("Someone else");
	await expect(page.locator("#app :is(img, iframe, script)")).toHaveCount(0);
	await expect(page.locator('a[href^="javascript" i]')).toHaveCount(0);
	expect(await page.evaluate(() => Reflect.get(window, "hit"))).toBeUndefined();
});

/** One pixel. */
const PIXEL = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

test("a picture of this organization shows, and one from elsewhere is not asked for", async ({
	page,
}) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	const here = "/orgs/acme/v1/files";
	const t = api.ticket("acme", board, "rock-status-1", {
		title: "With pictures",
		description: `Look:\n![the tank](${here}/tank)\n![](https://evil.example/spy.png "a spy")\n\n![theirs](/orgs/globex/v1/files/rain) and\n<kaneo-attachment url="${here}/plan" filename="plan.pdf" mime-type="application/pdf" size="12 />`,
	});
	api.orgs.acme.comments.push({
		id: "comment-1",
		ticketId: t.id,
		body: `![a hole](${here}/gone)![never came](/api/asset/abc)\nIs it there?`,
		createdBy: "somebody",
		createdAt: "2026-12-01T08:00:00.000Z",
		updatedAt: "2026-12-01T08:00:00.000Z",
	});
	const asked: string[] = [];
	page.on("request", (r) => asked.push(r.url()));
	const slow = gate();
	await page.route("**/v1/files/**", async (route) => {
		await slow.opened;
		return route.request().url().endsWith("/tank")
			? route.fulfill({ contentType: "image/png", body: PIXEL })
			: route.fulfill({ status: 404, json: { _tag: "NotFound" } });
	});
	await open(page);
	await card(page, "ROCK-5").click();
	const ticket = page.getByTestId("ticket");
	const image = ticket.getByRole("img", { name: "the tank" });
	await expect(image).toBeAttached();
	// Without a size it has a frame, which is there before the picture is.
	const frame = ticket.locator(".pic").first();
	const place = await frame.boundingBox();
	expect((place?.width ?? 0) / (place?.height ?? 1)).toBeCloseTo(1.6, 1);
	slow.open();
	await expect
		.poll(() => image.evaluate((i: HTMLImageElement) => i.naturalWidth))
		.toBe(1);
	expect(await frame.boundingBox()).toEqual(place);
	// One that is missing is a line of the text.
	const comment = page.getByTestId("comment");
	await expect(comment.getByText("a hole is not available")).toBeVisible();
	await expect(comment.locator(".pic")).toHaveCount(0);
	await expect(comment.getByText("never came is not available")).toBeVisible();

	// The address of one is a link: nothing was asked of its server.
	await expect(
		ticket.getByRole("link", { name: "a spy (evil.example)" }),
	).toHaveAttribute("href", "https://evil.example/spy.png");
	// A link keeps the line ends around it, which a picture has no use for.
	expect(await ticket.locator("p").first().textContent()).toBe(
		"Look:a spy (evil.example)\n\n![theirs](/orgs/globex/v1/files/rain) and\nplan.pdf",
	);
	// Two that are missing have a line each.
	expect(await comment.locator("p").innerText()).toBe(
		"a hole is not available\nnever came is not available\nIs it there?",
	);
	expect(asked.filter((url) => /evil|globex/.test(url))).toEqual([]);
	expect(asked.filter((url) => url.endsWith("/plan"))).toEqual([]);
	const file = ticket.getByRole("link", { name: "plan.pdf" });
	await expect(file).toHaveAttribute("href", `${here}/plan`);
	for (const link of await ticket.locator('a[target="_blank"]').all())
		await expect(link).toHaveAttribute("rel", "noreferrer");
	await expect(ticket).not.toContainText("kaneo-attachment");

	const { violations } = await new AxeBuilder({ page })
		.include('[data-testid="ticket"]')
		.analyze();
	expect(violations.map((v) => v.id)).toEqual([]);

	// A card has the names only.
	await page.keyboard.press("Escape");
	await expect(ticket).toHaveCount(0);
	await card(page, "ROCK-4").hover();
	await card(page, "ROCK-5").hover();
	const preview = page.getByTestId("hover-card");
	await expect(preview).toContainText("Look: the tank a spy");
	await expect(preview).toContainText("plan.pdf");
	await expect(preview.locator("img")).toHaveCount(0);
});

test("a file whose name begins with a bracket is no reference", async ({
	page,
}) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	const here = "/orgs/acme/v1/files";
	api.ticket("acme", board, "rock-status-1", {
		title: "With a draft",
		description: `[[Draft] report.pdf](${here}/doc), [[Draft]](${here}/all) and [[ROCK-1]], [[nothing]]`,
	});
	await open(page);
	await card(page, "ROCK-4").hover();
	await card(page, "ROCK-5").hover();
	await expect(page.getByTestId("hover-card").locator("p")).toHaveText(
		"[Draft] report.pdf , [Draft] and ROCK-1, nothing",
	);
	await card(page, "ROCK-5").click();
	const text = page.getByTestId("ticket").locator(".body-text");
	await expect(text).toHaveText(
		"[Draft] report.pdf, [Draft] and ROCK-1, nothing",
	);
	for (const [name, file] of [
		["[Draft] report.pdf", "doc"],
		["[Draft]", "all"],
	])
		await expect(text.getByRole("link", { name, exact: true })).toHaveAttribute(
			"href",
			`${here}/${file}`,
		);
	await expect(text.locator('[data-ref="ROCK-1"]')).toBeVisible();
});

test("where a foreign picture leads is seen in the narrow drawer, however long its name", async ({
	page,
}) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	const long = "a picture of the tank ".repeat(12).trim();
	const server = `${"kaneo.example.".repeat(10)}evil.example`;
	const t = api.ticket("acme", board, "rock-status-1", {
		title: "From elsewhere",
		description: `![${long}](https://evil.example/a.png)\n\n![${long}](https://${server}/b.png)\n\n![short](https://evil.example/c.png)`,
	});
	api.orgs.acme.comments.push({
		id: "comment-1",
		ticketId: t.id,
		body: `![${long}](https://evil.example/d.png)`,
		createdBy: ME.id,
		createdAt: "2026-12-01T08:00:00.000Z",
		updatedAt: "2026-12-01T08:00:00.000Z",
	});
	await open(page, `${BOARD}&peek=ROCK-5`);
	const links = page.getByTestId("ticket").locator('a[target="_blank"]');
	await expect(links).toHaveCount(4);
	// Nothing in the drawer is wider than it is.
	const drawer = await page.getByTestId("peek").boundingBox();
	const right = (drawer?.x ?? 0) + (drawer?.width ?? 0) - 18;
	const hosts = ["evil.example", server, "evil.example", "evil.example"];
	for (const [i, host] of hosts.entries()) {
		const said = links.nth(i).getByText(`(${host})`, { exact: true });
		await expect(said).toBeVisible();
		// All of it: nothing of its text is outside its box, or the box outside.
		const seen = await said.evaluate((e) => {
			const range = document.createRange();
			range.selectNodeContents(e);
			const box = e.getBoundingClientRect();
			const link = (e.parentElement as Element).getBoundingClientRect();
			return [...range.getClientRects()].every(
				(r) =>
					r.right <= Math.min(box.right, link.right) + 0.5 &&
					r.bottom <= Math.max(box.bottom, link.bottom) + 0.5,
			)
				? box.right
				: Number.POSITIVE_INFINITY;
		});
		expect(seen).toBeLessThanOrEqual(right + 0.5);
	}
	// On one line, if there is room for it.
	expect((await links.nth(0).boundingBox())?.height).toBe(
		(await links.nth(2).boundingBox())?.height,
	);
	// It is the name that is cut, and a short one is not.
	const cut = (i: number) =>
		links
			.nth(i)
			.locator("span")
			.first()
			.evaluate((e) => e.scrollWidth > e.clientWidth);
	expect([await cut(0), await cut(2)]).toEqual([true, false]);
});

test("a picture that is refused for want of a sign-in asks who is signed in", async ({
	page,
}) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	const here = "/orgs/acme/v1/files";
	api.ticket("acme", board, "rock-status-1", {
		title: "With pictures",
		description: `![one](${here}/one)![two](${here}/two)`,
	});
	await open(page);
	await expect(card(page, "ROCK-5")).toBeVisible();
	const ticket = page.getByTestId("ticket");
	const visit = async (status: number) => {
		api.before = ({ path }) => (path.startsWith("files/") ? status : undefined);
		await card(page, "ROCK-5").click();
	};
	const lost = ticket.getByText("is not available");
	// Any other refusal says nothing of the sign-in.
	const before = api.sessions;
	await visit(403);
	await expect(lost).toHaveCount(2);
	expect(api.sessions).toBe(before);
	await page.keyboard.press("Escape");
	await expect(ticket).toHaveCount(0);
	// Still signed in, after all.
	await visit(401);
	await expect(lost).toHaveCount(2);
	expect(api.sessions).toBeGreaterThan(before);
	await page.keyboard.press("Escape");
	await expect(ticket).toHaveCount(0);

	await page.route("**/auth/session", (route) =>
		route.fulfill({ status: 401, json: { error: "sign_in_required" } }),
	);
	await visit(401);
	await expect(page.getByText("Your sign-in has ended")).toBeVisible();
});

test("a picture that is refused late says nothing of who has signed in since", async ({
	page,
}) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	api.ticket("acme", board, "rock-status-1", {
		title: "With a picture",
		description: "![one](/orgs/acme/v1/files/one)",
	});
	// The picture is refused, and why that is stays open for a while.
	const held = gate();
	let asked = 0;
	api.before = async ({ path }) => {
		if (!path.startsWith("files/")) return undefined;
		// For Ben it is only missing.
		if (api.me === BEN) return 404;
		if (++asked === 2) await held.opened;
		return 401;
	};
	await open(page, `${BOARD}&peek=ROCK-5`);
	await expect.poll(() => asked).toBe(2);
	api.me = BEN;
	await focusWindow(page);
	await expect(page.getByRole("button", { name: BEN.name })).toBeVisible();
	await expect(page.getByText("one is not available")).toBeVisible();
	const before = api.sessions;
	const late = page.waitForResponse((r) => r.url().endsWith("/files/one"));
	held.open();
	expect((await late).status()).toBe(401);
	await page.waitForTimeout(300);
	expect(api.sessions).toBe(before);
});

test("editing a text with pictures changes nothing in it but what is typed", async ({
	page,
}) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	const here = "/orgs/acme/v1/files";
	const text = `Look:\n\n![a  b](${here}/tank#64x32 'x')\n\n<img\n\tsrc='${here}/tank#64x32' alt="&lt;b&gt; ">\n\n<kaneo-attachment url="${here}/plan" filename="a &amp; b.pdf" mime-type="application/pdf" size="12 />\n\n  ![never](/api/asset/abc) ![](https://evil.example/a.png)  end`;
	const t = api.ticket("acme", board, "rock-status-1", {
		title: "With pictures",
		description: text,
	}) as { id: string; description: string };
	const comment = {
		id: "comment-1",
		ticketId: t.id,
		body: text,
		createdBy: ME.id,
		createdAt: "2026-12-01T08:00:00.000Z",
		updatedAt: "2026-12-01T08:00:00.000Z",
	};
	api.orgs.acme.comments.push(comment);
	api.before = ({ path }) => (path.startsWith("files/") ? 404 : undefined);
	await open(page, `${BOARD}&peek=ROCK-5`);
	const ticket = page.getByTestId("ticket");
	await ticket.getByRole("button", { name: "Edit", exact: true }).click();
	const body = ticket.getByLabel("Description");
	await expect(body).toHaveValue(text);
	await body.press("Control+End");
	await body.pressSequentially("!");
	await ticket.getByRole("button", { name: "Save", exact: true }).click();
	await expect.poll(() => t.description).toBe(`${text}!`);

	const said = page.getByTestId("comment");
	await said.getByRole("button", { name: "Edit comment" }).click();
	const box = said.getByRole("textbox");
	await expect(box).toHaveValue(text);
	await box.press("Control+End");
	await box.pressSequentially("!");
	await said.getByRole("button", { name: "Save comment" }).click();
	await expect.poll(() => comment.body).toBe(`${text}!`);
});

test("a picture has the place that fits it, before it is loaded", async ({
	page,
}) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	// What each is, what its link says, and the place that it gets.
	const given = [
		["icon", [64, 64], "#64x64", [64, 64], [64, 64]],
		["wide", [1280, 800], "#1280x800", [576, 360], [576, 360]],
		["banner", [1200, 300], "#1200x300", [576, 144], [576, 144]],
		["phone", [390, 844], "#390x844", [166.4, 360], [166.4, 360]],
		// Somebody edited these: the picture is right, as soon as it is there.
		["small", [200, 100], "#1x1", [1, 1], [200, 100]],
		["tall", [200, 100], "#1x99999", [0, 0], [200, 100]],
		// No size, so the frame.
		["huge", [200, 100], "#999999x1", [576, 360], [576, 360]],
		["odd", [200, 100], "#2px;x1", [576, 360], [576, 360]],
	] as const;
	api.ticket("acme", board, "rock-status-1", {
		title: "With sizes",
		description: given
			.map(([name, , size]) => `![${name}](/orgs/acme/v1/files/${name}${size})`)
			.join("\n"),
	});
	await page.goto("/");
	const bodies = await page.evaluate(
		(sizes) =>
			sizes.map(([width, height]) => {
				const canvas = document.createElement("canvas");
				Object.assign(canvas, { width, height });
				return canvas.toDataURL().split(",")[1];
			}),
		given.map(([, size]) => size),
	);
	const slow = gate();
	await page.route("**/v1/files/**", async (route) => {
		await slow.opened;
		const name = new URL(route.request().url()).pathname.split("/").pop();
		const body = bodies[given.findIndex(([of]) => of === name)];
		return route.fulfill({
			contentType: "image/png",
			body: Buffer.from(body, "base64"),
		});
	});
	await page.goto("/resources?org=acme&item=ROCK-5");
	const places = page.getByTestId("ticket").locator(".pic");
	await expect(places).toHaveCount(given.length);
	const sizes = () =>
		places.evaluateAll((all) =>
			all.map((e) => {
				const { width, height } = e.getBoundingClientRect();
				return [width, height].map((n) => Math.round(n));
			}),
		);
	const whole = (size: readonly number[]) => size.map((n) => Math.round(n));
	expect(await sizes()).toEqual(given.map(([, , , before]) => whole(before)));
	slow.open();
	await expect
		.poll(sizes)
		.toEqual(given.map(([, , , , after]) => whole(after)));
	// In the drawer there is less room: all of it is still there, and in shape.
	await page.goto(`${BOARD}&org=acme&peek=ROCK-5`);
	await expect(places).toHaveCount(given.length);
	const [icon, wide] = await sizes();
	expect(icon).toEqual([64, 64]);
	expect(wide[0]).toBeLessThan(500);
	expect(wide[0] / wide[1]).toBeCloseTo(1.6, 1);
});

for (const names of [
	["Idea", "Doing it", "Ω"],
	["Constructor", "toString", "__proto__", "hasOwnProperty"],
	["1", "zwei", "Trois?", "4/4", "backlog 2", "六", "Done-ish", "∅", "Z z z"],
]) {
	test(`a board with ${names.length} statuses of any name works`, async ({
		page,
	}) => {
		const errors: string[] = [];
		page.on("pageerror", (e) => errors.push(e.message));
		const [first] = names;
		const end = names[names.length - 1];
		api.board("acme", "Odd", "ODD", names, {
			[first]: ["One", "Two"],
			[end]: ["Three"],
		});
		await open(page, "/resources?item=odd-board");
		await expect(
			page.getByTestId("board-body").getByRole("region"),
		).toHaveCount(names.length);
		await card(page, "ODD-1").focus();
		await page.keyboard.press("Shift+ArrowRight");
		await expect.poll(() => keys(page, names[1])).toEqual(["ODD-1"]);
		for (const view of ["list", "backlog", "timeline", "calendar", "mine"]) {
			await page.getByTestId(`bview-${view}`).click();
			await expect(page.getByTestId(`${view}-body`)).toBeVisible();
		}
		await page.getByTestId("bview-list").click();
		for (const name of names)
			await expect(
				page.locator(".lgroup-h .t").getByText(name, { exact: true }),
			).toBeVisible();
		await page.getByTestId("bview-backlog").click();
		await expect(card(page, "ODD-2")).toBeVisible();
		expect(errors).toEqual([]);
	});
}

test("a finished status looks finished, whatever it is called", async ({
	page,
}) => {
	const { statuses } = api.orgs.acme;
	const mark = (name: string, finished: boolean) =>
		Object.assign(statuses.find((s) => s.name === name) as object, {
			finished,
		});
	api.board("acme", "Ships", "SHIP", ["Open", "Sunk"]);
	mark("Sunk", true);
	mark("In review", true);
	// The name is asked where the mark says nothing.
	mark("Done", false);
	const look = (name: string) => column(page, name).locator(".sti").first();
	await open(page, "/resources?item=ship-board");
	await expect(look("Sunk")).toHaveClass("sti sti-done");
	await expect(look("Open")).toHaveClass("sti sti-other");
	await open(page);
	await expect(look("In review")).toHaveClass("sti sti-done");
	await expect(look("Done")).toHaveClass("sti sti-done");
	await expect(look("To do")).toHaveClass("sti sti-todo");
});

test("a canceled status has a gray cross, and no other finished one", async ({
	page,
}) => {
	const names = ["Canceled", "CANCELLED", "Duplicate", "Not canceled", "Done"];
	api.board("acme", "Ships", "SHIP", names);
	for (const s of api.orgs.acme.statuses) s.finished = true;
	api.board("acme", "Boats", "BOAT", ["Canceled"]);
	const look = (name: string) => column(page, name).locator(".sti").first();
	await open(page, "/resources?item=ship-board");
	for (const name of names) {
		const cross = /^cancel/i.test(name);
		await expect(look(name)).toHaveClass(
			cross ? "sti sti-canceled" : "sti sti-done",
		);
		// Told apart by shape too, and not by colour alone.
		await expect(
			look(name).locator(cross ? ".lucide-circle-x" : ".lucide-circle-check"),
		).toBeVisible();
	}
	const color = (name: string) =>
		look(name).evaluate((e) => getComputedStyle(e).color);
	expect(await color("Canceled")).not.toBe(await color("Done"));
	// It is not finished, so its name says nothing.
	await open(page, "/resources?item=boat-board");
	await expect(look("Canceled")).toHaveClass("sti sti-other");
});

test("a view with a name that every object has is an unknown view", async ({
	page,
}) => {
	await open(page, `${BOARD}&view=constructor`);
	await expect(page.getByText("Unknown board view.")).toBeVisible();
	await expect(page.getByTestId("bview-board")).toBeVisible();
});

test("every page of the tickets is read", async ({ page }) => {
	const [board] = api.orgs.acme.boards as unknown as [
		{ id: string; prefix: string },
	];
	for (let n = 0; n < 230; n++)
		api.ticket("acme", board, "rock-status-2", { title: `More ${n}` });
	await open(page);
	await expect(column(page, "In progress").locator(".col-h .n")).toHaveText(
		"230",
	);
	// The last card is drawn once somebody has scrolled there.
	await card(page, "ROCK-5").hover();
	await expect
		.poll(
			async () => {
				await page.mouse.wheel(0, 800);
				return card(page, "ROCK-234").isVisible();
			},
			{ intervals: [50], timeout: 15000 },
		)
		.toBe(true);
});

test("every page of the comments is read", async ({ page }) => {
	for (let n = 0; n < 130; n++)
		api.orgs.acme.comments.push({
			id: `comment-${String(n).padStart(4, "0")}`,
			ticketId: api.orgs.acme.tickets[0].id,
			body: `Remark ${n}`,
			createdBy: ME.id,
			createdAt: "2026-12-01T08:00:00.000Z",
			updatedAt: "2026-12-01T08:00:00.000Z",
		});
	await open(page, `${BOARD}&peek=ROCK-1`);
	await expect(page.getByTestId("comment")).toHaveCount(130);
});

test("a change that waits is never sent as somebody else", async ({
	page,
	context,
}) => {
	await open(page);
	const held = gate();
	api.before = async (asked) => {
		if (isMove(asked)) await held.opened;
		return undefined;
	};
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await page.keyboard.press("Shift+ArrowRight");
	await expect.poll(() => writes().length).toBe(1);

	const other = await anotherTab(context);
	await signOut(other);
	await expect(page.getByText("You're signed out")).toBeVisible();
	// Ben signs in there: from now on the browser sends his cookie.
	api.me = BEN;
	held.open();
	await page.waitForTimeout(500);
	expect(writes()).toHaveLength(1);

	await other.reload();
	await expect(page.getByRole("button", { name: BEN.name })).toBeVisible();
	await expect(card(page, "ROCK-1")).toBeVisible();
	expect(writes()).toHaveLength(1);
});

test("nor are the labels of a new ticket", async ({ page, context }) => {
	for (const name of ["Fire", "Water"])
		api.orgs.acme.labels.push({
			id: name.toLowerCase(),
			name,
			color: null,
			createdBy: ME.id,
			createdAt: "2026-12-01T08:00:00.000Z",
		});
	await open(page);
	await page.getByRole("button", { name: "New ticket" }).click();
	const form = page.getByRole("dialog", { name: "New ticket" });
	await form.getByLabel("Title").fill("Light the engine");
	for (const name of ["Fire", "Water"]) {
		await form.getByRole("button", { name: "Labels" }).click();
		await page.getByRole("menuitem", { name, exact: true }).click();
	}
	const held = gate();
	api.before = async ({ method }) => {
		if (method === "PUT") await held.opened;
		return undefined;
	};
	await form.getByRole("button", { name: "Create ticket" }).click();
	await expect.poll(() => writes().length).toBe(2);
	await signOut(await anotherTab(context));
	await expect(page.getByText("You're signed out")).toBeVisible();
	api.me = BEN;
	held.open();
	await page.waitForTimeout(500);
	expect(writes().map((a) => a.method)).toEqual(["POST", "PUT"]);
});

test("nor are they when this tab finds out by itself who is signed in now", async ({
	page,
}) => {
	api.orgs.acme.labels.push({
		id: "fire",
		name: "Fire",
		color: null,
		createdBy: ME.id,
		createdAt: "2026-12-01T08:00:00.000Z",
	});
	await open(page);
	await page.getByRole("button", { name: "New ticket" }).click();
	const form = page.getByRole("dialog", { name: "New ticket" });
	await form.getByLabel("Title").fill("Light the engine");
	await form.getByRole("button", { name: "Labels" }).click();
	await page.getByRole("menuitem", { name: "Fire", exact: true }).click();
	// Ann's ticket is made, and the answer is still on its way.
	const held = gate();
	api.after = ({ method }) => (method === "POST" ? held.opened : undefined);
	await form.getByRole("button", { name: "Create ticket" }).click();
	await expect.poll(() => api.orgs.acme.tickets.length).toBe(5);
	api.me = BEN;
	await focusWindow(page);
	await expect(page.getByRole("button", { name: BEN.name })).toBeVisible();
	held.open();
	await page.waitForTimeout(500);
	expect(writes().map((a) => a.method)).toEqual(["POST"]);
});

test("changes that wait are sent after switching, and nothing is read for them", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	const held = gate();
	const read = gate();
	api.before = async (asked) => {
		if (isMove(asked)) await held.opened;
		return undefined;
	};
	const isList = ({ method, path }: { method: string; path: string }) =>
		method === "GET" && path.endsWith("/tickets");
	api.after = (asked) =>
		asked.org === "acme" && isList(asked) ? read.opened : undefined;
	const lists = api.asked.filter(isList).length;
	await focusWindow(page);
	await expect
		.poll(() => api.asked.filter(isList).length)
		.toBeGreaterThan(lists);
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await page.keyboard.press("Shift+ArrowRight");
	await page.getByRole("button", { name: "Acme" }).click();
	await page.getByRole("menuitem", { name: "Globex" }).click();
	await expect(page.locator(".org")).toContainText("Globex");
	const readsOf = () =>
		api.asked.filter((a) => a.method === "GET" && a.org === "acme").length;
	const before = readsOf();
	held.open();
	await expect.poll(() => writes().map((a) => a.org)).toEqual(["acme", "acme"]);
	await page.waitForTimeout(300);
	read.open();
	await page.waitForTimeout(500);
	expect(readsOf()).toBe(before);
});

test("only the newest answer about the session counts", async ({
	page,
	context,
}) => {
	let held = gate();
	let hold = true;
	let asked = 0;
	await page.route("**/auth/session", async (route) => {
		asked++;
		const answer = api.me;
		if (hold) {
			hold = false;
			await held.opened;
		}
		await route
			.fulfill(answer ? { json: answer } : { status: 401, json: {} })
			// It was given up.
			.catch(() => {});
	});
	await open(page);
	await expect(page.getByTestId("gate")).toContainText("Loading");
	// Somebody signs in elsewhere, so it asks again.
	const other = await anotherTab(context);
	await expect(card(page, "ROCK-1")).toBeVisible();
	expect(asked).toBe(2);
	held.open();

	held = gate();
	hold = true;
	await page.reload();
	await expect.poll(() => asked).toBe(3);
	await signOut(other);
	await expect(page.getByText("You're signed out")).toBeVisible();
	const before = reads();
	held.open();
	await page.waitForTimeout(500);
	await expect(page.getByText("You're signed out")).toBeVisible();
	// Not even for a moment: the other tab would put it right again.
	expect(reads()).toBe(before);
	await expect(card(page, "ROCK-1")).toHaveCount(0);
});

test("a draft does not stay for the next person", async ({ page }) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	await page.getByRole("textbox", { name: "Add comment" }).fill("My secret");
	api.before = () => 403;
	await focusWindow(page);
	await expect(page.getByTestId("org-state")).toBeVisible();
	api.before = () => undefined;
	api.me = BEN;
	await page.getByRole("button", { name: "Try again" }).click();
	await expect(page.getByRole("button", { name: BEN.name })).toBeVisible();
	await expect(page.getByRole("textbox", { name: "Add comment" })).toHaveValue(
		"",
	);
});

test("saving a title leaves the rest as it is, and asks before it replaces", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	const title = ticket.getByLabel("Title");
	const save = ticket.getByRole("button", { name: "Save" });
	const [row] = api.orgs.acme.tickets;
	await ticket.getByRole("button", { name: "Edit", exact: true }).click();
	await title.fill("Build two tanks");
	row.description = "Written elsewhere";
	await refresh(page);
	await save.click();
	await expect(ticket.getByRole("heading", { level: 1 })).toHaveText(
		"Build two tanks",
	);
	await expect(ticket.getByText("Written elsewhere")).toBeVisible();
	expect(writes().map((a) => a.body)).toEqual([
		{ title: "Build two tanks", ifVersion },
	]);

	await ticket.getByRole("button", { name: "Edit", exact: true }).click();
	await title.fill("Build three tanks");
	row.title = "Build no tank";
	row.description = "Written elsewhere again";
	await refresh(page);
	await save.click();
	await expect(ticket.getByRole("alert")).toContainText(
		'The title was changed meanwhile. It is now "Build no tank".',
	);
	await expect(title).toHaveValue("Build three tanks");
	expect(writes()).toHaveLength(1);
	await save.click();
	await expect(ticket.getByRole("heading", { level: 1 })).toHaveText(
		"Build three tanks",
	);
	expect(writes().at(-1)?.body).toEqual({
		title: "Build three tanks",
		ifVersion,
	});
	expect(row.description).toBe("Written elsewhere again");
});

test("your own save is not somebody else's change", async ({ page }) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	const edit = ticket.getByRole("button", { name: "Edit", exact: true });
	const heading = ticket.getByRole("heading", { level: 1 });
	const text = gate();
	const pick = gate();
	api.before = async ({ method, body }) => {
		if (method === "PATCH") await (body.title ? text : pick).opened;
		return undefined;
	};
	await edit.click();
	await ticket.getByLabel("Title").fill("One");
	await ticket.getByRole("button", { name: "Save" }).click();
	await expect(ticket.getByRole("button", { name: "Saving" })).toBeDisabled();
	// It waits, and holds back what the server says about tickets.
	await ticket.getByRole("button", { name: "Priority" }).click();
	await page.getByRole("menuitem", { name: "High", exact: true }).click();
	text.open();
	await expect(heading).toHaveText("One");
	await edit.click();
	await ticket.getByLabel("Title").fill("Two");
	await ticket.getByRole("button", { name: "Save" }).click();
	await expect(ticket.getByRole("alert")).toHaveCount(0);
	pick.open();
	await expect(heading).toHaveText("Two");
});

test("what is typed while a comment is saved stays", async ({ page }) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	const box = ticket.getByRole("textbox", { name: "Add comment" });
	const add = ticket.getByRole("button", { name: "Add comment" });
	const saving = ticket.getByRole("button", { name: "Saving" });
	let answer = gate();
	let status: number | undefined = 503;
	api.before = async ({ method }) => {
		if (method !== "POST") return undefined;
		await answer.opened;
		return status;
	};
	await box.fill("First");
	await add.click();
	await expect(saving).toBeDisabled();
	await box.fill("Second");
	answer.open();
	await expect(ticket.getByRole("alert")).toBeVisible();
	await expect(box).toHaveValue("Second");

	answer = gate();
	status = undefined;
	await add.click();
	await expect(saving).toBeDisabled();
	await box.fill("Third");
	answer.open();
	await expect(page.getByTestId("comment")).toHaveText([/Second/]);
	await expect(box).toHaveValue("Third");
	await expect(ticket.getByRole("alert")).toHaveCount(0);
});

test("a refused comment is told even when its ticket is closed", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const box = page.getByRole("textbox", { name: "Add comment" });
	const answer = gate();
	api.before = async ({ method }) => {
		if (method !== "POST") return undefined;
		await answer.opened;
		return 403;
	};
	await box.fill("Is it round?");
	await page.getByRole("button", { name: "Add comment" }).click();
	await page.getByRole("button", { name: "Close preview" }).click();
	answer.open();
	await expect(page.getByTestId("notice")).toHaveText(
		"The comment was not saved. You don't have permission to do that.",
	);
	await card(page, "ROCK-1").click();
	await expect(box).toHaveValue("Is it round?");
});

test("a move that counts on a refused one is not sent", async ({ page }) => {
	await open(page);
	const answer = gate();
	api.before = async (asked) => {
		if (!isMove(asked)) return undefined;
		await answer.opened;
		return writes().length === 1 ? 403 : undefined;
	};
	const [a, b] = [card(page, "ROCK-1"), card(page, "ROCK-2")];
	await a.click();
	const ticket = page.getByTestId("ticket");
	await ticket.getByRole("button", { name: "Place" }).click();
	await page.getByRole("menuitem", { name: "Move to the bottom" }).click();
	await expect
		.poll(() => keys(page, "To do"))
		.toEqual(["ROCK-2", "ROCK-3", "ROCK-1"]);
	await b.focus();
	await page.keyboard.press("Shift+ArrowDown");
	await expect
		.poll(() => keys(page, "To do"))
		.toEqual(["ROCK-3", "ROCK-2", "ROCK-1"]);
	answer.open();
	await expect(page.getByTestId("notice")).toHaveText(
		"ROCK-2 was not moved. An earlier move or deletion was not saved. You don't have permission to do that.",
	);
	expect(await keys(page, "To do")).toEqual(["ROCK-1", "ROCK-2", "ROCK-3"]);
	expect(writes()).toHaveLength(1);
	// The next one counts on what is there now.
	await b.focus();
	await page.keyboard.press("Shift+ArrowDown");
	await expect.poll(() => writes().length).toBe(2);
	await page.waitForTimeout(300);
	expect(await keys(page, "To do")).toEqual(["ROCK-1", "ROCK-3", "ROCK-2"]);
});

test("a ticket that was archived meanwhile leaves the board when it answers", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-2`);
	const ticket = page.getByTestId("ticket");
	await expect(ticket).toBeVisible();
	for (const row of api.orgs.acme.tickets.slice(0, 2))
		row.archivedAt = "2026-12-01T09:00:00.000Z";
	// The list, which leaves them out, does not come: only the answers tell.
	const never = gate();
	api.after = ({ method }) => (method === "GET" ? never.opened : undefined);
	await ticket.getByRole("button", { name: "Priority" }).click();
	await page.getByRole("menuitem", { name: "High", exact: true }).click();
	await expect(card(page, "ROCK-2")).toHaveCount(0);
	await expect(ticket).toHaveCount(0);
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowRight");
	await expect(card(page, "ROCK-1")).toHaveCount(0);
	expect(writes()).toHaveLength(2);
	expect(await keys(page, "To do")).toEqual(["ROCK-3"]);
	never.open();
});

test("a refused rename keeps the name that was typed", async ({ page }) => {
	await open(page);
	await page.getByRole("button", { name: "Board actions" }).click();
	await page.getByRole("menuitem", { name: "Rename" }).click();
	const form = page.getByRole("dialog", { name: "Rename board" });
	const answer = gate();
	api.before = async ({ method }) => {
		if (method !== "PATCH") return undefined;
		await answer.opened;
		return 409;
	};
	await form.getByLabel("Name").fill("Weather");
	await form.getByRole("button", { name: "Rename" }).click();
	await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
	await expect(form.getByLabel("Name")).toBeEditable();
	// Closed now, it could not say how it went.
	await page.keyboard.press("Escape");
	answer.open();
	await expect(form.getByRole("alert")).toHaveText("That name is taken.");
	await expect(form.getByLabel("Name")).toHaveValue("Weather");
	await expect(page.locator('.side [data-item="rock-board"]')).toHaveText(
		"Rockets",
	);
});

test("a permission taken away empties everything, also while a change waits", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-2`);
	await expect(page.getByTestId("peek")).toBeVisible();
	const held = gate();
	api.before = async ({ org, method }) => {
		if (org !== "acme") return undefined;
		if (method === "GET") return 403;
		await held.opened;
		return undefined;
	};
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowRight");
	await focusWindow(page);
	await expect(page.getByTestId("org-state")).toContainText(
		"You can't see this organization's boards",
	);
	await expect(page.getByTestId("peek")).toHaveCount(0);
	await expect(page.getByTestId("notice")).toHaveCount(0);
	const old = /Rockets|ROCK-|tank|parachute/;
	await expect(page.locator("body")).not.toContainText(old);
	await page.keyboard.press("Control+k");
	await page.getByPlaceholder("Search everything").fill("ro");
	await expect(page.getByRole("dialog")).not.toContainText(old);
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Acme" }).click();
	await page.getByRole("menuitem", { name: "Globex" }).click();
	await page.getByTestId("rail-resources").click();
	await expect(page.getByTestId("side-row").last()).toContainText("Weather");
	held.open();
});

test("Enter twice makes one ticket", async ({ page }) => {
	await open(page);
	await page.getByRole("button", { name: "New ticket" }).click();
	const form = page.getByRole("dialog", { name: "New ticket" });
	await form.getByLabel("Title").fill("Light the engine");
	const answer = gate();
	api.before = async ({ method }) => {
		if (method === "POST") await answer.opened;
		return undefined;
	};
	await form.locator("form").evaluate((element: HTMLFormElement) => {
		element.requestSubmit();
		element.requestSubmit();
	});
	await form.getByLabel("Title").press("Enter");
	await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
	answer.open();
	await expect(form).toHaveCount(0);
	await page.waitForTimeout(300);
	expect(writes()).toHaveLength(1);
	expect(await keys(page, "To do")).toHaveLength(3);
	expect(await keys(page, "Backlog")).toEqual(["ROCK-5"]);
});

test("a day long ago is explained when one leaves the field", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	const due = ticket.getByLabel("Due");
	for (const day of ["1899-12-31", "0002-01-15"]) {
		await due.fill(day);
		await expect(ticket.getByRole("alert")).toHaveCount(0);
		await due.blur();
		await expect(ticket.getByRole("alert")).toContainText("1900");
		await due.fill("2027-01-15");
		await expect(ticket.getByRole("alert")).toHaveCount(0);
	}
	await expect
		.poll(() => writes().map((a) => a.body))
		.toEqual([{ dueDate: "2027-01-15" }]);

	// A ticket is not made without the day that was typed.
	await page.goto(BOARD);
	await page.getByRole("button", { name: "New ticket" }).click();
	const form = page.getByRole("dialog", { name: "New ticket" });
	await form.getByLabel("Title").fill("Light the engine");
	await form.getByLabel("Due").fill("1899-12-31");
	await form.getByRole("button", { name: "Create ticket" }).click();
	await page.waitForTimeout(300);
	await expect(
		form.getByRole("button", { name: "Create ticket" }),
	).toBeEnabled();
	expect(writes()).toHaveLength(1);
});

test("a ticket is made, changed and deleted", async ({ page }) => {
	await open(page);
	await page.getByRole("button", { name: "New ticket" }).click();
	const form = page.getByRole("dialog", { name: "New ticket" });
	// The contract refuses this before it is sent, and that is no server fault.
	await form.getByLabel("Title").fill("   ");
	await form.getByRole("button", { name: "Create ticket" }).click();
	await expect(form.getByRole("alert")).toHaveText(
		"Something in it is missing or can't be saved.",
	);
	await form.getByLabel("Title").fill("Light the engine");
	await form.getByLabel("Due").fill("2027-01-15");
	// A refusal keeps the form and what is in it.
	api.before = ({ method }) => (method === "POST" ? 400 : undefined);
	await form.getByRole("button", { name: "Create ticket" }).click();
	await expect(form.getByRole("alert")).toContainText("dueDate is before");
	await expect(form.getByLabel("Title")).toHaveValue("Light the engine");
	api.before = () => undefined;
	await form.getByRole("button", { name: "Create ticket" }).click();
	await expect(form).toHaveCount(0);

	await card(page, "ROCK-5").click();
	const ticket = page.getByTestId("ticket");
	await ticket.getByRole("button", { name: "Edit", exact: true }).click();
	await ticket.getByLabel("Title").fill("Light both engines");
	// Refused, the form stays, with what was typed and why.
	api.before = ({ method }) => (method === "PATCH" ? 503 : undefined);
	await ticket.getByRole("button", { name: "Save" }).click();
	await expect(ticket.getByRole("alert")).toHaveText(
		"The server gave no clear answer, so it is not known whether this was saved.",
	);
	await expect(ticket.getByLabel("Title")).toHaveValue("Light both engines");
	api.before = () => undefined;
	await ticket.getByRole("button", { name: "Save" }).click();
	await expect(ticket.getByRole("heading", { level: 1 })).toHaveText(
		"Light both engines",
	);

	const pick = async (name: string, value: string) => {
		await ticket.getByRole("button", { name }).click();
		await page.getByRole("menuitem", { name: value, exact: true }).click();
	};
	await pick("Priority", "High");
	await ticket.getByRole("button", { name: "Assignee" }).click();
	await page.getByRole("option", { name: "Me" }).click();
	await pick("Status", "In review");
	await pick("Labels", "New label");
	const label = page.getByRole("dialog", { name: "New label" });
	await label.getByLabel("Name").fill("Fire");
	await label.getByRole("button", { name: "Create label" }).click();
	await expect(card(page, "ROCK-5")).toContainText("Fire");
	await expect
		.poll(() => api.orgs.acme.tickets.at(-1))
		.toMatchObject({
			title: "Light both engines",
			priority: "high",
			assigneeId: ME.id,
			statusId: "rock-status-3",
			dueDate: "2027-01-15",
			labelIds: [api.orgs.acme.labels[0].id],
		});

	await ticket.getByRole("button", { name: "Delete ticket" }).click();
	const sure = page.getByRole("dialog", { name: "Delete ROCK-5?" });
	await sure.getByRole("button", { name: "Delete" }).click();
	await expect(card(page, "ROCK-5")).toHaveCount(0);
	await expect(ticket).toHaveCount(0);
	await expect.poll(() => api.orgs.acme.tickets.length).toBe(4);
});

test("comments are written, changed and deleted by who wrote them", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const box = page.getByRole("textbox", { name: "Add comment" });
	const add = page.getByRole("button", { name: "Add comment" });
	const comments = page.getByTestId("comment");
	await box.fill("Is it round?");
	// Refused, it stays in the box.
	api.before = ({ method }) => (method === "POST" ? 503 : undefined);
	await add.click();
	await expect(page.getByTestId("ticket").getByRole("alert")).toHaveText(
		"The server gave no clear answer, so it is not known whether this was saved.",
	);
	await expect(comments).toHaveCount(0);
	await expect(box).toHaveValue("Is it round?");
	api.before = () => undefined;
	await add.click();
	await expect(comments).toHaveText([/Ann Archer.*Is it round\?/s]);
	await comments.getByRole("button", { name: "Edit comment" }).click();
	await comments.getByRole("textbox").fill("It is round.");
	await comments.getByRole("button", { name: "Save comment" }).click();
	await expect(comments).toHaveText([/edited.*It is round\./s]);
	await comments.getByRole("button", { name: "Delete comment" }).click();
	await page
		.getByRole("dialog", { name: "Delete this comment?" })
		.getByRole("button", { name: "Delete" })
		.click();
	await expect(comments).toHaveCount(0);
	await expect.poll(() => api.orgs.acme.comments.length).toBe(0);
});

test("a board is renamed, archived and restored", async ({ page }) => {
	await open(page);
	const act = async (name: string) => {
		await page.getByRole("button", { name: "Board actions" }).click();
		await page.getByRole("menuitem", { name }).click();
	};
	await act("Rename");
	const form = page.getByRole("dialog", { name: "Rename board" });
	await form.getByLabel("Name").fill("Big rockets");
	await form.getByRole("button", { name: "Rename" }).click();
	const listed = page.locator('.side [data-item="rock-board"]');
	await expect(listed).toHaveText("Big rockets");
	await act("Archive");
	await expect(page.getByText("This board is archived")).toBeVisible();
	await expect(listed).toHaveCount(0);
	await page.getByRole("button", { name: "Restore board" }).click();
	await expect(card(page, "ROCK-1")).toBeVisible();
	await expect(listed).toHaveCount(1);
});

test("no sample data, and no page that pretends to have a server", async ({
	page,
}) => {
	for (const url of ["/", "/chat", "/workflows", "/apps", "/environments"]) {
		await open(page, url);
		await expect(page.locator(".work")).toContainText(
			/No tickets are assigned to you|Not connected to live data yet/,
		);
		await expect(page.locator("body")).not.toContainText(
			/Raisal|NEVR-|Nevr Labs|Homelab|Builder/,
		);
	}
	await expect(page.getByTestId("rail-chat")).toHaveCount(0);
	await expect(page.getByTestId("ask")).toHaveCount(0);
});

test("no sample name in the search, the palette or a tab kept from before", async ({
	page,
}) => {
	const sample =
		/Raisal|NEVR-|Nevr Labs|Homelab|Builder|general|s-421|standup/i;
	await open(page, "/?item=search");
	await expect(page.getByTestId("search-view")).toContainText("Rockets");
	await expect(page.getByTestId("search-view")).not.toContainText(sample);
	await page.keyboard.press("Control+k");
	await expect(page.getByRole("dialog")).toContainText("Rockets");
	await expect(page.getByRole("dialog")).not.toContainText(sample);
	// Tabs are the desktop's, which keeps them over a reload.
	await page.addInitScript(() => {
		Object.assign(window, {
			isTauri: true,
			__TAURI_INTERNALS__: {
				metadata: { currentWindow: { label: "main" } },
				invoke: async () => {},
			},
		});
		const urls = ["/chat?item=c-general", "/?item=s-421", "/apps?item=standup"];
		sessionStorage.setItem(
			"stellarc.tabs",
			JSON.stringify({
				activeId: 1,
				tabs: urls.map((url, at) => ({ id: at + 1, url })),
			}),
		);
	});
	await open(page, "/chat?item=c-general");
	await expect(page.getByTestId("tab").first()).toBeVisible();
	await expect(page.locator(".work")).toContainText("Not connected to live");
	await expect(page.locator("body")).not.toContainText(sample);
});

test("a change goes out for who made it, and not for who signed in elsewhere just now", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	// The browser has Ben's cookie, and nobody has told this tab yet.
	api.me = BEN;
	const late = gate();
	api.after = ({ method }) => (method === "GET" ? late.opened : undefined);
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowRight");
	await expect(page.getByRole("button", { name: BEN.name })).toBeVisible();
	// Nothing stays of what Ann had read.
	await expect(page.getByTestId("org-state")).toContainText("Loading");
	await expect(page.locator("body")).not.toContainText(/Rockets|ROCK-/);
	late.open();
	expect(api.orgs.acme.tickets[0].statusId).toBe("rock-status-1");
	await expect
		.poll(() => keys(page, "To do"))
		.toEqual(["ROCK-1", "ROCK-2", "ROCK-3"]);
	// Ben is not told about what Ann did.
	await expect(page.getByTestId("notice")).toHaveCount(0);
});

test("once somebody else is said to be signed in, nothing is sent, not even before the page starts over", async ({
	page,
	context,
}) => {
	await open(page);
	const held = gate();
	api.before = async (asked) => {
		if (isMove(asked)) await held.opened;
		return undefined;
	};
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await page.keyboard.press("Shift+ArrowRight");
	await expect.poll(() => writes().length).toBe(1);
	const other = await anotherTab(context);
	// The page that starts over does not come yet.
	const late = gate();
	let asked = false;
	await page.route("**/resources?*", async (route) => {
		asked = true;
		await late.opened;
		await route.continue();
	});
	// The other tab starts over as well, and tells whom it found.
	api.me = BEN;
	await other.evaluate((me) => {
		new BroadcastChannel("stellarc.session").postMessage({ is: "in", me });
	}, BEN);
	await expect.poll(() => asked).toBe(true);
	await expect(other.getByRole("button", { name: BEN.name })).toBeVisible();
	held.open();
	await page.waitForTimeout(500);
	expect(writes()).toHaveLength(1);
	late.open();
});

test("a 401 signs nobody out while the session is fine, and is not asked about for ever", async ({
	page,
	context,
}) => {
	await open(page);
	const other = await anotherTab(context);
	await expect(card(page, "ROCK-1")).toBeVisible();
	const answer = gate();
	let questions = 0;
	await page.route("**/auth/session", async (route) => {
		questions++;
		await answer.opened;
		await route.fallback();
	});
	api.before = () => 401;
	// The boards and the labels are both refused, and share one question.
	await focusWindow(page);
	await expect.poll(() => questions).toBe(1);
	await page.waitForTimeout(300);
	answer.open();
	await expect(page.getByTestId("stale")).toBeVisible();
	await page.waitForTimeout(500);
	await expect(card(page, "ROCK-1")).toBeVisible();
	await expect(card(other, "ROCK-1")).toBeVisible();
	expect(questions).toBe(1);
});

test("a title that somebody else changed while the save waited is not replaced", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	const title = ticket.getByLabel("Title");
	const [row] = api.orgs.acme.tickets;
	const held = gate();
	api.before = async ({ body }) => {
		if (body.priority) await held.opened;
		return undefined;
	};
	await ticket.getByRole("button", { name: "Priority" }).click();
	await page.getByRole("menuitem", { name: "High", exact: true }).click();
	await ticket.getByRole("button", { name: "Edit", exact: true }).click();
	await title.fill("Build two tanks");
	await ticket.getByRole("button", { name: "Save" }).click();
	await expect(ticket.getByRole("button", { name: "Saving" })).toBeDisabled();
	// The answer about the priority brings it.
	row.title = "Build no tank";
	held.open();
	await expect(ticket.getByRole("alert")).toContainText(
		'The title was changed meanwhile. It is now "Build no tank".',
	);
	await expect(title).toHaveValue("Build two tanks");
	expect(writes()).toHaveLength(1);
	await ticket.getByRole("button", { name: "Save" }).click();
	await expect(ticket.getByRole("heading", { level: 1 })).toHaveText(
		"Build two tanks",
	);
});

for (const theirs of ["B", " B "])
	test(`a title that somebody else saved, too ("${theirs}"), is still theirs after a warning about the description`, async ({
		page,
	}) => {
		const { row, form, box, save } = await editing(page, "title");
		const body = page.getByLabel("Description");
		const alert = form.getByRole("alert");
		await box.fill("B");
		await body.fill("Mine");
		changed(row, { title: theirs, description: "Theirs" });
		await save.click();
		await expect(alert).toContainText("The description was changed meanwhile.");
		await expect(alert).not.toContainText("The title");
		await expect(alert).not.toContainText("earlier save");
		await box.fill("C");
		await save.click();
		await expect(alert).toContainText(
			`The title was changed meanwhile. It is now "${theirs}".`,
		);
		await expect(alert).not.toContainText("The description");
		await expect(box).toHaveValue("C");
		await expect(body).toHaveValue("Mine");
		expect([row.title, row.description]).toEqual([theirs, "Theirs"]);
		await save.click();
		await expect(box).toHaveCount(0);
		expect([row.title, row.description]).toEqual(["C", "Mine"]);
	});

for (const theirs of ["B", " B "])
	test(`a title that the server has already ("${theirs}") is not sent with the description`, async ({
		page,
	}) => {
		const { row, form, box, save } = await editing(page, "title");
		await box.fill("B");
		await page.getByLabel("Description").fill("Mine");
		changed(row, { title: theirs, description: "Theirs" });
		const { updatedAt } = row;
		await save.click();
		await expect(form.getByRole("alert")).toContainText("The description was");
		await save.click();
		await expect(box).toHaveCount(0);
		expect(writes().at(-1)?.body).toEqual({
			description: "Mine",
			ifVersion: updatedAt,
		});
		expect([row.title, row.description]).toEqual([theirs, "Mine"]);
	});

for (const since of [false, true])
	test(`a title that this page has read already ${since ? "and that was changed since is not taken for saved" : "is not sent"}`, async ({
		page,
	}) => {
		const { row, form, box, save } = await editing(page, "title");
		await box.fill("B");
		changed(row, { title: "B" });
		await refresh(page);
		if (since) changed(row, { title: "C" });
		await save.click();
		if (since) {
			await expect(form.getByRole("alert")).toContainText('It is now "C".');
			await expect(box).toHaveValue("B");
			await save.click();
		}
		await expect(box).toHaveCount(0);
		expect(row.title).toBe("B");
		expect(texts()).toBe(since ? 1 : 0);
	});

test("a title that is as it was again replaces nobody else's after a warning about the description", async ({
	page,
}) => {
	const { row, form, box, save } = await editing(page, "title");
	const before = await box.inputValue();
	await box.fill("B");
	await page.getByLabel("Description").fill("Mine");
	changed(row, { title: "B", description: "Theirs" });
	await save.click();
	await expect(form.getByRole("alert")).toContainText("The description was");
	await box.fill(before);
	await save.click();
	await expect(box).toHaveCount(0);
	expect([row.title, row.description]).toEqual(["B", "Mine"]);
});

test("a space at the end of a title is no change", async ({ page }) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	await ticket.getByRole("button", { name: "Edit", exact: true }).click();
	await ticket.getByLabel("Title").fill("Build the tank ");
	await ticket.getByRole("button", { name: "Save" }).click();
	await expect(ticket.getByRole("heading", { level: 1 })).toBeVisible();
	await page.waitForTimeout(300);
	expect(writes()).toEqual([]);
});

test("a long text in a clash leaves the form usable", async ({ page }) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	await ticket.getByRole("button", { name: "Edit", exact: true }).click();
	await ticket.getByLabel("Description").fill("Short");
	api.orgs.acme.tickets[0].description = "A line of many\n".repeat(2000);
	await refresh(page);
	await ticket.getByRole("button", { name: "Save" }).click();
	const alert = ticket.getByRole("alert");
	await expect(alert).toContainText("The description was changed meanwhile");
	await expect(alert.getByText("Save again to replace this")).toBeInViewport();
	expect((await alert.boundingBox())?.height).toBeLessThan(250);
	await alert.focus();
	await expect(alert).toBeFocused();
});

test("what is being created can't be edited until the server has answered", async ({
	page,
}) => {
	await open(page);
	let answer = gate();
	api.before = async ({ method }) => {
		if (method !== "POST") return undefined;
		await answer.opened;
		return 409;
	};
	await page.getByRole("button", { name: "New ticket" }).click();
	let form = page.getByRole("dialog", { name: "New ticket" });
	const title = form.getByLabel("Title");
	await title.fill("Light the engine");
	await title.press("Enter");
	await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
	for (const name of ["Title", "Description", "Start", "Due"])
		await expect(form.getByLabel(name)).toBeDisabled();
	for (const name of ["Status", "Priority", "Assignee", "Labels"]) {
		const menu = form.getByRole("button", { name });
		await expect(menu).toBeDisabled();
		await menu.click({ force: true });
		await expect(page.getByRole("menu")).toHaveCount(0);
	}
	answer.open();
	await expect(form.getByRole("alert")).toBeVisible();
	await expect(title).toHaveValue("Light the engine");
	await expect(title).toBeFocused();
	await page.keyboard.press("Escape");

	answer = gate();
	await page.goto("/resources?item=boards");
	await page
		.getByRole("main")
		.getByRole("button", { name: "New board" })
		.first()
		.click();
	form = page.getByRole("dialog", { name: "New board" });
	await form.getByLabel("Name", { exact: true }).fill("Boats");
	await form.getByRole("button", { name: "Create board" }).click();
	await expect(form.getByLabel("Name", { exact: true })).toBeDisabled();
	await expect(form.getByLabel("Ticket prefix")).toBeDisabled();
	answer.open();
	await expect(form.getByRole("alert")).toBeVisible();
});

test("a move made on a board that a refused one left wrong is not sent", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const move = gate();
	const priority = gate();
	api.before = async (asked) => {
		if (asked.body.priority) await priority.opened;
		if (!isMove(asked)) return undefined;
		await move.opened;
		return api.asked.filter(isMove).length === 1 ? 403 : undefined;
	};
	const ticket = page.getByTestId("ticket");
	await ticket.getByRole("button", { name: "Place" }).click();
	await page.getByRole("menuitem", { name: "Move to the bottom" }).click();
	await ticket.getByRole("button", { name: "Priority" }).click();
	await page.getByRole("menuitem", { name: "High", exact: true }).click();
	move.open();
	await expect(page.getByTestId("notice")).toContainText(
		"ROCK-1 was not moved",
	);
	await expect.poll(() => writes().length).toBe(2);
	await card(page, "ROCK-2").focus();
	await page.keyboard.press("Shift+ArrowDown");
	priority.open();
	await expect(page.getByTestId("notice")).toContainText(
		"ROCK-2 was not moved. An earlier move or deletion was not saved.",
	);
	expect(api.asked.filter(isMove)).toHaveLength(1);
	await expect
		.poll(() => keys(page, "To do"))
		.toEqual(["ROCK-1", "ROCK-2", "ROCK-3"]);
	// All is answered: the board is right again.
	await card(page, "ROCK-2").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await expect.poll(() => api.asked.filter(isMove).length).toBe(2);
	await page.waitForTimeout(300);
	expect(await keys(page, "To do")).toEqual(["ROCK-1", "ROCK-3", "ROCK-2"]);
});

test("a refused move stops no move on another board", async ({ page }) => {
	api.board("acme", "Boats", "BOAT", STATUSES, { "To do": ["Row", "Sail"] });
	await open(page);
	const answer = gate();
	api.before = async (asked) => {
		if (!isMove(asked)) return undefined;
		await answer.opened;
		return api.asked.filter(isMove).length === 1 ? 403 : undefined;
	};
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await page.locator('.side [data-item="boat-board"]').click();
	await card(page, "BOAT-1").focus();
	await page.keyboard.press("Shift+ArrowDown");
	answer.open();
	await expect.poll(() => api.asked.filter(isMove).length).toBe(2);
	await page.waitForTimeout(300);
	expect(await keys(page, "To do")).toEqual(["BOAT-2", "BOAT-1"]);
	await expect(page.getByTestId("notice")).toContainText(
		"ROCK-1 was not moved",
	);
});

test("no permission stays no permission until everything was read again", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	const denied = page.getByText("You can't see this organization's boards");
	const held = gate();
	// It hides the rows, and TanStack DB still holds them.
	api.before = async ({ method }) => {
		if (method === "GET") return 403;
		await held.opened;
		return undefined;
	};
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowRight");
	await focusWindow(page);
	await expect(denied).toBeVisible();
	api.before = async ({ method }) => {
		if (method === "GET") return 503;
		await held.opened;
		return undefined;
	};
	const before = reads();
	await focusWindow(page);
	await expect.poll(reads).toBeGreaterThan(before);
	await page.waitForTimeout(300);
	await expect(denied).toBeVisible();
	await expect(page.locator("body")).not.toContainText(/Rockets|ROCK-/);
	api.before = () => undefined;
	held.open();
	await focusWindow(page);
	await expect(card(page, "ROCK-2")).toBeVisible();
});

test("a 403 to any read is one to all", async ({ page }) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	const denied = page.getByText("You can't see this organization's boards");
	// Another request has failed before it.
	const late = gate();
	api.before = async ({ path }) => {
		if (path === "labels") return 500;
		if (path !== "boards") return undefined;
		await late.opened;
		return 403;
	};
	await focusWindow(page);
	await expect(page.getByTestId("stale")).toBeVisible();
	late.open();
	await expect(denied).toBeVisible();

	api.before = () => undefined;
	await focusWindow(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	api.before = ({ path }) => (path.endsWith("/comments") ? 403 : undefined);
	await card(page, "ROCK-1").click();
	await expect(denied).toBeVisible();
	await expect(page.getByTestId("peek")).toHaveCount(0);
});

test("the address says which organization it is about", async ({
	page,
	context,
}) => {
	// The same key in both.
	api.board("globex", "Rain", "ROCK", STATUSES, { "To do": ["Collect rain"] });
	const heading = page.getByRole("heading", { level: 1 });
	await open(page, "/resources?item=ROCK-1");
	await expect(heading).toHaveText("Build the tank");
	await expect(page).toHaveURL(/[?&]org=acme(&|$)/);
	const link = page.url();
	const go = async (tab: Page, from: string, to: string) => {
		await tab.getByRole("button", { name: from }).click();
		await tab.getByRole("menuitem", { name: to }).click();
		await expect(tab.locator(".org")).toContainText(to);
	};
	const comment = page.getByRole("textbox", { name: "Add comment" });
	await comment.fill("Half a thought");
	await go(page, "Acme", "Globex");
	await expect(page).toHaveURL(/[?&]org=globex(&|$)/);
	await page.goBack();
	await expect(heading).toHaveText("Build the tank");
	await expect(comment).toHaveValue("Half a thought");
	await expect(page.locator(".org")).toContainText("Acme");

	// Another tab goes elsewhere: this one stays where it is.
	const other = await context.newPage();
	await api.serve(other);
	await open(other);
	await go(other, "Globex", "Acme");
	await go(other, "Acme", "Globex");
	await page.reload();
	await expect(heading).toHaveText("Build the tank");
	// An address that names none is about the last one.
	await open(other, "/resources?item=ROCK-1");
	await expect(other.getByRole("heading", { level: 1 })).toHaveText(
		"Collect rain",
	);
	await open(other, link);
	await expect(other.getByRole("heading", { level: 1 })).toHaveText(
		"Build the tank",
	);
	// Every link on the page, and the way back from signing in.
	for (const href of await page
		.locator("#app a[href^='/']")
		.evaluateAll((links) => links.map((a) => a.getAttribute("href"))))
		expect(href).toMatch(/[?&]org=acme(&|$)/);
	api.me = null;
	await focusWindow(page);
	const back = await page
		.getByRole("link", { name: "Sign in" })
		.getAttribute("href");
	expect(decodeURIComponent(back ?? "")).toContain("org=acme");
	expect(decodeURIComponent(back ?? "")).toContain("item=ROCK-1");
});

for (const org of ["initech", "123", "__proto__", ".."])
	test(`an organization that one is not in is not replaced by another: ${org}`, async ({
		page,
	}) => {
		await open(page, `/resources?org=${org}&item=ROCK-1`);
		await expect(page.getByTestId("org-state")).toContainText(
			"You're not in this organization",
		);
		await expect(page.locator("body")).not.toContainText(/Build the tank/);
		expect(api.asked.filter((a) => a.org !== org)).toEqual([]);
		await page.locator("button.org").click();
		await page.getByRole("menuitem", { name: "Acme" }).click();
		await page.getByTestId("rail-resources").click();
		await expect(page.getByTestId("side-row").last()).toContainText("Rockets");
	});

test("a saved tab belongs to its organization", async ({ page }) => {
	api.board("globex", "Rain", "ROCK", STATUSES, { "To do": ["Collect rain"] });
	await page.addInitScript(() => {
		Object.assign(window, {
			isTauri: true,
			__TAURI_INTERNALS__: {
				metadata: { currentWindow: { label: "main" } },
				invoke: async () => {},
			},
		});
		const urls = [
			"/resources?org=acme&item=ROCK-1",
			"/resources?org=globex&item=ROCK-1",
		];
		sessionStorage.setItem(
			"stellarc.tabs",
			JSON.stringify({
				activeId: 1,
				tabs: urls.map((url, at) => ({ id: at + 1, url })),
			}),
		);
	});
	await open(page, "/resources?org=acme&item=ROCK-1");
	const tabs = page.getByTestId("tab");
	await expect(tabs).toHaveCount(2);
	await expect(tabs.first()).toContainText("Build the tank");
	await expect(tabs.last()).not.toContainText("Build the tank");
	await expect(tabs.last()).toContainText("Globex");
	await tabs.last().locator(".tab-btn").click();
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"Collect rain",
	);
});

test("without an answer nobody knows whether it was saved", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	api.before = ({ method }) => (method === "GET" ? undefined : 0);
	await card(page, "ROCK-2").focus();
	await page.keyboard.press("Shift+ArrowRight");
	await expect(page.getByTestId("notice")).toHaveText(
		"ROCK-2 was perhaps not moved. The server gave no clear answer, so it is not known whether this was saved.",
	);
	await page.getByRole("textbox", { name: "Add comment" }).fill("Hello");
	await page.getByRole("button", { name: "Add comment" }).click();
	await expect(page.getByTestId("ticket").getByRole("alert")).toHaveText(
		"The server gave no clear answer, so it is not known whether this was saved.",
	);
});

test("labels that a new ticket did not get are said to be missing", async ({
	page,
}) => {
	api.orgs.acme.labels.push({
		id: "fire",
		name: "Fire",
		color: null,
		createdBy: ME.id,
		createdAt: "2026-12-01T08:00:00.000Z",
	});
	await open(page);
	await page.getByRole("button", { name: "New ticket" }).click();
	const form = page.getByRole("dialog", { name: "New ticket" });
	await form.getByLabel("Title").fill("Light the engine");
	await form.getByRole("button", { name: "Labels" }).click();
	await page.getByRole("menuitem", { name: "Fire", exact: true }).click();
	api.before = ({ method }) => (method === "PUT" ? 403 : undefined);
	await form.getByRole("button", { name: "Create ticket" }).click();
	await expect(page.getByTestId("notice")).toHaveText(
		"Some labels were not saved. You don't have permission to do that.",
	);
	await expect(form).toHaveCount(0);
});

test("a new label is not attached to a ticket as somebody else", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	await ticket.getByRole("button", { name: "Labels" }).click();
	await page.getByRole("menuitem", { name: "New label" }).click();
	const form = page.getByRole("dialog", { name: "New label" });
	await form.getByLabel("Name").fill("Fire");
	// Ann's label is made, and the answer is still on its way.
	const held = gate();
	api.after = ({ method }) => (method === "POST" ? held.opened : undefined);
	await form.getByRole("button", { name: "Create label" }).click();
	await expect.poll(() => api.orgs.acme.labels.length).toBe(1);
	api.me = BEN;
	await focusWindow(page);
	await expect(page.getByRole("button", { name: BEN.name })).toBeVisible();
	await expect(card(page, "ROCK-1")).toBeVisible();
	held.open();
	await page.waitForTimeout(500);
	expect(writes().map((a) => a.method)).toEqual(["POST"]);
});

test("when somebody else is signed in, the old page goes at once and does not come back by itself", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const box = page.getByRole("textbox", { name: "Add comment" });
	await box.fill("Half a thought");
	const answer = gate();
	let down = true;
	await page.route("**/auth/session", async (route) => {
		await answer.opened;
		await (down ? route.abort() : route.fallback());
	});
	api.me = BEN;
	await focusWindow(page);
	const old = /Rockets|ROCK-|tank|Half a thought/;
	await expect(page.getByTestId("gate")).toContainText("Loading");
	await expect(page.locator("body")).not.toContainText(old);
	const before = api.asked.length;
	answer.open();
	await expect(page.getByText("The server can't be reached")).toBeVisible();
	await page.waitForTimeout(300);
	await expect(page.locator("body")).not.toContainText(old);
	expect(api.asked).toHaveLength(before);
	// It was Ann all along, and what she typed is still there.
	down = false;
	api.me = { ...ME, orgs: [{ id: "acme", name: "Acme" }] };
	await page.getByRole("button", { name: "Try again" }).click();
	await expect(box).toHaveValue("Half a thought");
});

test("a change that was refused as somebody else's is told once the page is back", async ({
	page,
}) => {
	await open(page);
	api.before = (asked) => (isMove(asked) ? 412 : undefined);
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowRight");
	await expect(page.getByTestId("notice")).toContainText(
		"ROCK-1 was not moved",
	);
	await expect(card(page, "ROCK-1")).toBeVisible();
	await page.waitForTimeout(300);
	await expect(page.getByTestId("notice")).toBeVisible();
	expect(await keys(page, "To do")).toEqual(["ROCK-1", "ROCK-2", "ROCK-3"]);
});

test("a session and boards that name different people are not asked for ever", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	const before = api.sessions;
	api.before = () => 412;
	await focusWindow(page);
	await expect(page.getByTestId("gate")).toContainText(
		"The server can't be reached",
	);
	const asked = api.asked.length;
	await page.waitForTimeout(500);
	expect(api.sessions - before).toBe(1);
	expect(api.asked).toHaveLength(asked);
});

test("a draft stays when the same person turns up in another tab", async ({
	page,
	context,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const box = page.getByRole("textbox", { name: "Add comment" });
	await box.fill("Half a thought");
	let down = true;
	await page.route("**/auth/session", (route) =>
		down ? route.abort() : route.fallback(),
	);
	const { me } = api;
	api.me = BEN;
	await focusWindow(page);
	await expect(page.getByText("The server can't be reached")).toBeVisible();
	down = false;
	api.me = me;
	await anotherTab(context);
	await expect(box).toHaveValue("Half a thought");
});

test("what was read before a permission was lost is not shown after it", async ({
	page,
}) => {
	await open(page);
	await expect(card(page, "ROCK-1")).toBeVisible();
	const denied = page.getByText("You can't see this organization's boards");
	// The boards are read while that is still allowed. The answer is late.
	const late = gate();
	api.after = ({ path }) =>
		path === "boards/rock-board/tickets" ? late.opened : undefined;
	const isList = ({ path }: { path: string }) => path === "boards";
	await focusWindow(page);
	await expect
		.poll(() => api.asked.filter((a) => a.path.endsWith("/tickets")).length)
		.toBe(2);
	api.before = ({ path }) => (path.endsWith("/comments") ? 403 : undefined);
	await card(page, "ROCK-1").click();
	await expect(denied).toBeVisible();
	const lists = api.asked.filter(isList).length;
	api.before = () => 403;
	late.open();
	await expect.poll(() => api.asked.filter(isList).length).toBe(lists + 1);
	await page.waitForTimeout(300);
	await expect(denied).toBeVisible();
	await expect(page.locator("body")).not.toContainText(/Rockets|ROCK-/);
});

test("a form on My tickets stays when the last ticket is given to somebody else", async ({
	page,
}) => {
	const [row] = api.orgs.acme.tickets;
	row.assigneeId = ME.id;
	await open(page, "/?item=mine");
	await page
		.getByTestId("my-tickets-view")
		.getByRole("button", { name: "Add ticket" })
		.click();
	const title = page
		.getByRole("dialog", { name: "New ticket" })
		.getByLabel("Title");
	await title.fill("Light the engine");
	row.assigneeId = null;
	await refresh(page);
	await expect(page.getByText("No tickets are assigned to you")).toBeVisible();
	await expect(title).toHaveValue("Light the engine");
});

test("a ticket or a comment that goes away while one writes in it says so", async ({
	page,
}) => {
	const notice = page.getByTestId("notice");
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	await ticket.getByRole("textbox", { name: "Add comment" }).fill("Round");
	await ticket.getByRole("button", { name: "Add comment" }).click();
	const comment = page.getByTestId("comment");
	await comment.getByRole("button", { name: "Edit comment" }).click();
	await comment.getByRole("textbox").fill("Square");
	api.orgs.acme.comments = [];
	await focusWindow(page);
	await expect(comment).toHaveCount(0);
	await expect(notice).toHaveText(
		"The comment is no longer there, so nothing more can be saved in it.",
	);
	await notice.getByRole("button", { name: "Close message" }).click();

	await ticket.getByRole("button", { name: "Labels" }).click();
	await page.getByRole("menuitem", { name: "New label" }).click();
	await page.getByRole("dialog").getByLabel("Name").fill("Fire");
	api.orgs.acme.tickets.shift();
	await refresh(page);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(notice).toHaveText(
		"ROCK-1 is no longer there, so nothing more can be saved in it.",
	);
	await notice.getByRole("button", { name: "Close message" }).click();

	// Whoever deletes it knows.
	await card(page, "ROCK-2").click();
	await ticket.getByRole("button", { name: "Delete ticket" }).click();
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Delete" })
		.click();
	await expect(card(page, "ROCK-2")).toHaveCount(0);
	await refresh(page);
	await expect(notice).toHaveCount(0);
});

test("a board's name that this page has read already is sent, because it may have changed since", async ({
	page,
}) => {
	await open(page);
	const [board] = api.orgs.acme.boards;
	const form = page.getByRole("dialog", { name: "Rename board" });
	await page.getByRole("button", { name: "Board actions" }).click();
	await page.getByRole("menuitem", { name: "Rename" }).click();
	await form.getByLabel("Name").fill("Small rockets");
	board.name = "Small rockets";
	await refresh(page);
	board.name = "Big rockets";
	await form.getByRole("button", { name: "Rename" }).click();
	await expect(form).toHaveCount(0);
	expect(board.name).toBe("Small rockets");
});

test("a board's name that somebody else changed is not replaced unasked", async ({
	page,
}) => {
	await open(page);
	const [board] = api.orgs.acme.boards;
	const form = page.getByRole("dialog", { name: "Rename board" });
	const rename = async () => {
		await page.getByRole("button", { name: "Board actions" }).click();
		await page.getByRole("menuitem", { name: "Rename" }).click();
	};
	const save = form.getByRole("button", { name: "Rename" });
	const listed = page.locator('.side [data-item="rock-board"]');
	// Nothing was changed here, so nothing is sent.
	await rename();
	board.name = "Big rockets";
	await refresh(page);
	await save.click();
	await expect(form).toHaveCount(0);
	await expect(listed).toHaveText("Big rockets");
	expect(writes()).toEqual([]);

	// Somebody changes it while the new name waits for its turn.
	const held = gate();
	api.before = async (asked) => {
		if (isMove(asked)) await held.opened;
		return undefined;
	};
	await card(page, "ROCK-1").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await rename();
	await form.getByLabel("Name").fill("Small rockets");
	await save.click();
	await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
	board.name = "Huge rockets";
	await refresh(page);
	held.open();
	await expect(form.getByRole("alert")).toContainText(
		'The name was changed meanwhile. It is now "Huge rockets".',
	);
	await expect(form.getByLabel("Name")).toHaveValue("Small rockets");
	expect(writes()).toHaveLength(1);
	await save.click();
	await expect(form).toHaveCount(0);
	await expect(listed).toHaveText("Small rockets");
	expect(writes().at(-1)?.body).toEqual({ name: "Small rockets" });
});

test("a comment that was changed elsewhere is not replaced unasked", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	await page.getByRole("textbox", { name: "Add comment" }).fill("Round");
	await page.getByRole("button", { name: "Add comment" }).click();
	const comment = page.getByTestId("comment");
	const edit = comment.getByRole("button", { name: "Edit comment" });
	const save = comment.getByRole("button", { name: "Save comment" });
	const box = comment.getByRole("textbox");
	await expect(comment).toHaveCount(1);
	const [row] = api.orgs.acme.comments;
	const elsewhere = async (body: string) => {
		row.body = body;
		const answered = page.waitForResponse((r) => r.url().includes("/comments"));
		await focusWindow(page);
		await answered;
		await page.waitForTimeout(200);
	};
	await edit.click();
	await elsewhere("Rounder");
	await save.click();
	await expect(comment).toContainText("Rounder");
	await expect(box).toHaveCount(0);
	expect(writes()).toHaveLength(1);

	const held = gate();
	api.before = async (asked) => {
		if (isMove(asked)) await held.opened;
		return undefined;
	};
	await card(page, "ROCK-2").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await edit.click();
	await box.fill("Square");
	await comment.getByRole("button", { name: "Save comment" }).click();
	await elsewhere("Oval");
	held.open();
	await expect(comment.getByRole("alert")).toContainText(
		'The comment was changed meanwhile. It is now "Oval".',
	);
	await expect(box).toHaveValue("Square");
	expect(writes()).toHaveLength(2);
	await save.click();
	await expect(box).toHaveCount(0);
	await expect(comment).toContainText("Square");
	expect(writes().at(-1)?.body).toEqual({ body: "Square", ifVersion });
});

test("nor is it when its ticket was closed and opened again meanwhile", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	await page.getByRole("textbox", { name: "Add comment" }).fill("Round");
	await page.getByRole("button", { name: "Add comment" }).click();
	const comment = page.getByTestId("comment");
	await expect(comment).toHaveCount(1);
	const held = gate();
	api.before = async (asked) => {
		if (isMove(asked)) await held.opened;
		return undefined;
	};
	await card(page, "ROCK-2").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await comment.getByRole("button", { name: "Edit comment" }).click();
	await comment.getByRole("textbox").fill("Square");
	await comment.getByRole("button", { name: "Save comment" }).click();
	await page.getByRole("button", { name: "Close preview" }).click();
	await expect(comment).toHaveCount(0);
	api.orgs.acme.comments[0].body = "Oval";
	const answered = page.waitForResponse((r) => r.url().includes("/comments"));
	await card(page, "ROCK-1").click();
	await answered;
	await page.waitForTimeout(200);
	held.open();
	await expect(comment.getByRole("alert")).toContainText(
		'The comment was changed meanwhile. It is now "Oval".',
	);
	await expect(comment.getByRole("textbox")).toHaveValue("Square");
	expect(api.orgs.acme.comments[0].body).toBe("Oval");
	expect(writes()).toHaveLength(2);
});

test("a draft belongs to one organization, also when a ticket has the same id in another", async ({
	page,
}) => {
	api.board("globex", "Rain", "ROCK", STATUSES, { "To do": ["Collect rain"] });
	const [there] = api.orgs.globex.tickets.slice(-1);
	there.id = api.orgs.acme.tickets[0].id;
	await open(page, `${BOARD}&peek=ROCK-1`);
	const box = page.getByRole("textbox", { name: "Add comment" });
	await box.fill("Only for Acme");
	await page.getByRole("button", { name: "Acme" }).click();
	await page.getByRole("menuitem", { name: "Globex" }).click();
	await page.getByTestId("rail-resources").click();
	await page.locator('.side [data-item="rock-board"]').click();
	await card(page, "ROCK-1").click();
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"Collect rain",
	);
	await expect(box).toHaveValue("");
});

for (const theme of ["dark", "light"]) {
	test(`the new pages have no serious accessibility faults, ${theme}`, async ({
		page,
	}) => {
		await page.addInitScript(
			(value) => localStorage.setItem("stellarc.theme", value),
			theme,
		);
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
		await open(page, `${BOARD}&peek=ROCK-1`);
		await page.getByRole("textbox", { name: "Add comment" }).fill("Hello");
		await page.getByRole("button", { name: "Add comment" }).click();
		await expect(page.getByTestId("comment")).toBeVisible();
		await check("a board and an open ticket");
		await page.getByRole("button", { name: "Delete ticket" }).click();
		await expect(page.getByRole("dialog")).toBeVisible();
		await check("asking before deleting");
		await page.getByRole("button", { name: "Cancel" }).click();
		await page.getByRole("button", { name: "New ticket" }).click();
		await expect(page.getByLabel("Title")).toBeVisible();
		await check("the form for a ticket");
		await open(page, "/resources");
		await expect(page.getByTestId("object-row")).toBeVisible();
		await check("the list of boards");
		api.me = null;
		await open(page);
		await expect(page.getByText("You're signed out")).toBeVisible();
		await check("signed out");
	});
}

/** Opens a text of ROCK-1 for editing: its title, its description, or a comment.
 * Somebody else changes things with `changed`, and this page hasn't read it. */
const editing = async (
	page: Page,
	what: "title" | "description" | "comment",
) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	const [row] = api.orgs.acme.tickets;
	if (what !== "comment") {
		await ticket.getByRole("button", { name: "Edit", exact: true }).click();
		return {
			row,
			field: what,
			form: ticket.locator("form").first(),
			box: ticket.getByLabel(what === "title" ? "Title" : "Description"),
			save: ticket.getByRole("button", { name: "Save", exact: true }),
		};
	}
	await ticket.getByRole("textbox", { name: "Add comment" }).fill("Round");
	await ticket.getByRole("button", { name: "Add comment" }).click();
	const form = page.getByTestId("comment");
	await expect(form).toHaveCount(1);
	// The page reads everything again after that.
	await page.waitForTimeout(500);
	await form.getByRole("button", { name: "Edit comment" }).click();
	return {
		row: api.orgs.acme.comments[0],
		field: "body",
		form,
		box: form.getByRole("textbox"),
		save: form.getByRole("button", { name: "Save comment" }),
	};
};
const texts = () =>
	writes().filter((a) => a.method === "PATCH" && !isMove(a)).length;
/** Answers the one question that follows a refusal, and holds all others. */
const onlyNext = (path: RegExp, then = () => {}) => {
	const rest = gate();
	let first = true;
	api.before = async (asked) => {
		if (asked.method !== "GET") return undefined;
		if (first && path.test(asked.path)) {
			first = false;
			then();
		} else await rest.opened;
		return undefined;
	};
	return rest;
};

for (const what of ["title", "description", "comment"] as const) {
	test(`a ${what} that somebody changed, which this page hasn't read, is not replaced unasked`, async ({
		page,
	}) => {
		const { row, field, form, box, save } = await editing(page, what);
		await box.fill("Mine");
		// Told once, the next press is meant, but for a change that came since.
		for (const theirs of ["Theirs", "Theirs again"]) {
			changed(row, { [field]: theirs });
			await save.click();
			await expect(form.getByRole("alert")).toContainText(
				`The ${what} was changed meanwhile. It is now "${theirs}".`,
			);
			await expect(box).toHaveValue("Mine");
			expect(row[field]).toBe(theirs);
			await page.waitForTimeout(300);
		}
		await save.click();
		await expect(box).toHaveCount(0);
		expect(row[field]).toBe("Mine");
	});

	test(`a ${what} whose answer was lost is not saved again over somebody else's`, async ({
		page,
	}) => {
		const { row, field, form, box, save } = await editing(page, what);
		const offline = () => {
			api.after = ({ method }) => (method === "PATCH" ? 0 : undefined);
			api.before = ({ method }) => (method === "GET" ? 0 : undefined);
		};
		const online = () => {
			api.after = () => undefined;
			api.before = () => undefined;
		};
		await box.fill("Mine");
		offline();
		await save.click();
		await expect(form.getByRole("alert")).toContainText("it is not known");
		expect(row[field]).toBe("Mine");
		await expect(box).toHaveValue("Mine");
		changed(row, { [field]: "Theirs" });
		online();
		await save.click();
		await expect(form.getByRole("alert")).toContainText('It is now "Theirs".');
		expect(row[field]).toBe("Theirs");
		await page.waitForTimeout(300);
		// Lost again, and this time nobody else writes.
		offline();
		await save.click();
		await expect(form.getByRole("alert")).toContainText("it is not known");
		online();
		await save.click();
		await expect(box).toHaveCount(0);
		expect(row[field]).toBe("Mine");
	});

	for (const status of [0, 500, 503])
		test(`a ${what} that can't be compared (${status}) is not saved, and says so`, async ({
			page,
		}) => {
			const { row, field, form, box, save } = await editing(page, what);
			await box.fill("Mine");
			changed(row, { [field]: "Theirs" });
			api.before = ({ method }) => (method === "GET" ? status : undefined);
			await save.click();
			await expect(form.getByRole("alert")).toHaveText(
				"Not saved yet, because it could not be compared with what is there now. Save again.",
			);
			await expect(box).toHaveValue("Mine");
			api.before = () => undefined;
			await save.click();
			await expect(form.getByRole("alert")).toContainText(
				'It is now "Theirs".',
			);
			await expect(box).toHaveValue("Mine");
			expect(row[field]).toBe("Theirs");
		});

	const itself = what === "comment" ? /comments$/ : /^tickets\/[^/]+$/;

	test(`a ${what} can be saved again right after the warning`, async ({
		page,
	}) => {
		const { row, field, form, box, save } = await editing(page, what);
		await box.fill("Mine");
		changed(row, { [field]: "Theirs" });
		const rest = onlyNext(itself);
		await save.click();
		await expect(form.getByRole("alert")).toContainText('It is now "Theirs".');
		await save.click();
		await expect(box).toHaveCount(0);
		expect(row[field]).toBe("Mine");
		rest.open();
	});

	for (const late of [false, true])
		test(`a ${what} is kept when what it is of was deleted${late ? " just after it was changed" : ""}`, async ({
			page,
		}) => {
			const { row, form, box, save } = await editing(page, what);
			const { tickets, comments } = api.orgs.acme;
			const remove = () => {
				if (what === "comment") api.orgs.acme.comments = [];
				else api.orgs.acme.tickets = tickets.filter((t) => t !== row);
			};
			await box.fill("Mine");
			if (late) changed(row);
			else remove();
			const rest = onlyNext(late ? itself : /^nothing$/, remove);
			await save.click();
			await expect(form.getByRole("alert")).toHaveText(
				"It is no longer there.",
			);
			await expect(box).toHaveValue("Mine");
			rest.open();
			await expect(page.getByTestId("notice")).toContainText("no longer there");
			// If it comes back, so does what was written.
			Object.assign(api.orgs.acme, { tickets, comments });
			await refresh(page);
			await expect(box).toHaveValue("Mine");
		});
}

for (const what of ["title", "description", "comment"] as const) {
	test(`a ${what} can't be typed in while it is saved and compared, and keeps the focus`, async ({
		page,
	}) => {
		const { row, field, form, box, save } = await editing(page, what);
		const before = await box.inputValue();
		await box.fill("Mine");
		changed(row, { [field]: "Theirs" });
		const [sent, read] = [gate(), gate()];
		api.before = async ({ method }) => {
			await (method === "PATCH" ? sent : read).opened;
			return undefined;
		};
		await box.evaluate((e: HTMLInputElement) => e.form?.requestSubmit());
		const locked = async () => {
			await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
			await expect(box).toBeFocused();
			// The old text again, which would be no change.
			await page.keyboard.press("Control+a");
			await page.keyboard.type(before || "Else");
			await expect(box).toHaveValue("Mine");
			await expect(box).toBeDisabled();
		};
		await locked();
		const refused = page.waitForResponse((r) => r.status() === 409);
		sent.open();
		await refused;
		await locked();
		read.open();
		await expect(form.getByRole("alert")).toContainText('It is now "Theirs".');
		await expect(box).toHaveValue("Mine");
		await expect(box).toBeFocused();
		await expect(box).toBeEnabled();
		expect(row[field]).toBe("Theirs");
		await box.press("End");
		await box.pressSequentially("!");
		await save.click();
		await expect(box).toHaveCount(0);
		expect(row[field]).toBe("Mine!");
	});

	for (const read of [true, false]) {
		const then = read ? "read since" : "not read since";
		/** Saves "Mine", which the server takes, and the answer is lost. */
		const lose = async (page: Page) => {
			const all = await editing(page, what);
			const before = await all.box.inputValue();
			await all.box.fill("Mine");
			api.after = ({ method }) => (method === "PATCH" ? 0 : undefined);
			api.before = ({ method }) => (method === "GET" ? 0 : undefined);
			await all.save.click();
			await expect(all.form.getByRole("alert")).toContainText(
				"it is not known",
			);
			expect(all.row[all.field]).toBe("Mine");
			api.after = () => undefined;
			api.before = () => undefined;
			return { ...all, before };
		};

		test(`a ${what} that is typed back after a lost answer (${then}) is saved after a warning`, async ({
			page,
		}) => {
			const { row, field, form, box, save, before } = await lose(page);
			if (read) await refresh(page);
			await box.fill(before);
			await save.click();
			// Nobody can know whose that is.
			await expect(form.getByRole("alert")).toContainText('It is now "Mine".');
			await expect(box).toHaveValue(before);
			expect(row[field]).toBe("Mine");
			await save.click();
			await expect(box).toHaveCount(0);
			expect(row[field]).toBe(before);
			await refresh(page);
			await expect(page.getByTestId("ticket")).toContainText(before);
			await expect(page.getByTestId("ticket")).not.toContainText("Mine");
		});

		test(`a ${what} that is typed back after a lost answer (${then}) replaces nobody else's unasked`, async ({
			page,
		}) => {
			const { row, field, form, box, save, before } = await lose(page);
			changed(row, { [field]: "Theirs" });
			if (read) await refresh(page);
			await box.fill(before);
			await save.click();
			await expect(form.getByRole("alert")).toContainText(
				'It is now "Theirs".',
			);
			await expect(box).toHaveValue(before);
			expect(row[field]).toBe("Theirs");
			await save.click();
			await expect(box).toHaveCount(0);
			expect(row[field]).toBe(before);
		});

		test(`a ${what} that the server has after a lost answer (${then}) is not sent again`, async ({
			page,
		}) => {
			const { row, field, box, save } = await lose(page);
			if (read) await refresh(page);
			const { updatedAt } = row;
			await save.click();
			await expect(box).toHaveCount(0);
			expect([texts(), row[field], row.updatedAt]).toEqual([
				1,
				"Mine",
				updatedAt,
			]);
		});
	}
}

test("a save that arrives late doesn't undo what was typed back meanwhile", async ({
	page,
}) => {
	const { row, box, save } = await editing(page, "title");
	const before = await box.inputValue();
	const { updatedAt } = row;
	await box.fill("Mine");
	// Cut before the server has it. It may still be on its way.
	api.before = ({ method }) => (method === "PATCH" ? 0 : undefined);
	await save.click();
	await expect(page.getByTestId("ticket").getByRole("alert")).toContainText(
		"it is not known",
	);
	api.before = () => undefined;
	await box.fill(before);
	await save.click();
	await expect(box).toHaveCount(0);
	expect(row.title).toBe(before);
	// Another version by now, so the server refuses the late one.
	expect(row.updatedAt).not.toBe(updatedAt);
});

test("a lost answer that can't be looked up is still one that nobody knows", async ({
	page,
}) => {
	const { row, form, box, save } = await editing(page, "title");
	await box.fill("Mine");
	api.after = ({ method }) => (method === "PATCH" ? 0 : undefined);
	api.before = ({ method }) => (method === "GET" ? 0 : undefined);
	for (const why of [
		"The server gave no clear answer, so it is not known whether this was saved.",
		"Perhaps not saved, because it could not be compared",
	]) {
		await save.click();
		const alert = form.getByRole("alert");
		await expect(alert).toContainText(why);
		await expect(box).toHaveValue("Mine");
	}
	expect([texts(), row.title]).toEqual([1, "Mine"]);
});

/** Holds the first text that is sent. This page gives up on it after 20 seconds,
 * and it reaches the server when told to. That tells what the server did. */
const delayed = () => {
	const late = gate();
	let first: Asked | undefined;
	const decided = new Promise<number>((done) => {
		api.decided = (asked, status) => {
			if (asked === first) done(status);
		};
	});
	api.before = async (asked) => {
		if (asked.method !== "PATCH" || first) return undefined;
		first = asked;
		await late.opened;
		return undefined;
	};
	return {
		arrives() {
			late.open();
			return decided;
		},
	};
};
const UNKNOWN = { timeout: 25_000 };
const edit = (page: Page) =>
	page
		.getByTestId("ticket")
		.getByRole("button", { name: "Edit", exact: true })
		.click();

for (const saving of [false, true])
	test(`an answer for who was here before changes nothing in a text of who is here now${saving ? ", while it is saved" : ""}`, async ({
		page,
	}) => {
		const { row, form, box, save } = await editing(page, "title");
		await box.fill("Ann's");
		const [hers, his] = [gate(), gate()];
		api.before = async ({ method, body }) => {
			if (method === "PATCH")
				await (body.title === "Ann's" ? hers : his).opened;
			return undefined;
		};
		api.after = ({ body }) => (body.title === "Ann's" ? 0 : undefined);
		await save.click();
		await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
		api.me = BEN;
		await focusWindow(page);
		await expect(page.getByRole("button", { name: BEN.name })).toBeVisible();
		await edit(page);
		await box.fill("Ben's");
		if (saving) await save.click();
		hers.open();
		await expect.poll(() => row.title).toBe("Ann's");
		await page.waitForTimeout(500);
		await expect(box).toHaveValue("Ben's");
		await expect(page.getByTestId("ticket").getByRole("alert")).toHaveCount(0);
		await expect(page.getByTestId("notice")).toHaveCount(0);
		if (saving)
			await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
		else await save.click();
		his.open();
		// It is another text than the one he began with.
		await expect(form.getByRole("alert")).toContainText('It is now "Ann\'s".');
		await expect(box).toHaveValue("Ben's");
		await save.click();
		await expect(box).toHaveCount(0);
		expect(row.title).toBe("Ben's");
	});

test("a comment of who was here before doesn't take the same one of who is here now", async ({
	page,
}) => {
	await open(page, `${BOARD}&peek=ROCK-1`);
	const box = page.getByRole("textbox", { name: "Add comment" });
	const held = gate();
	api.before = async ({ method }) => {
		if (method === "POST") await held.opened;
		return undefined;
	};
	await box.fill("Yes");
	await page.getByRole("button", { name: "Add comment" }).click();
	api.me = BEN;
	await focusWindow(page);
	await expect(page.getByRole("button", { name: BEN.name })).toBeVisible();
	await expect(box).toHaveValue("");
	await box.fill("Yes");
	held.open();
	await expect.poll(() => api.orgs.acme.comments.length).toBe(1);
	await page.waitForTimeout(500);
	await expect(box).toHaveValue("Yes");
});

test("a save that arrives after two lost answers doesn't undo what was typed back", async ({
	page,
}) => {
	test.setTimeout(60_000);
	const { row, form, box, save } = await editing(page, "title");
	const before = await box.inputValue();
	const { updatedAt } = row;
	const first = delayed();
	await box.fill("Mine");
	await save.click();
	await expect(form.getByRole("alert")).toContainText(
		"it is not known",
		UNKNOWN,
	);
	// The second one never gets there.
	const { before: held } = api;
	api.before = ({ method }) => (method === "PATCH" ? 0 : undefined);
	await box.fill(before);
	await save.click();
	await expect.poll(texts).toBe(2);
	await expect(form.getByRole("alert")).toContainText("it is not known");
	api.before = held;
	await save.click();
	await expect(box).toHaveCount(0);
	expect(texts()).toBe(3);
	const { updatedAt: then } = row;
	expect(then).not.toBe(updatedAt);
	expect(await first.arrives()).toBe(409);
	expect([row.title, row.updatedAt]).toEqual([before, then]);
});

test("a title that may still arrive is remembered when the description is warned about", async ({
	page,
}) => {
	test.setTimeout(60_000);
	const { row, form, box, save } = await editing(page, "title");
	const body = page.getByLabel("Description");
	const before = await box.inputValue();
	// This page knows of that, so the title is sent with its version.
	await form.getByRole("button", { name: "Cancel" }).click();
	changed(row, {});
	await refresh(page);
	await edit(page);
	const first = delayed();
	await box.fill("Mine");
	// Somebody else was quicker with the description, so it is sent twice.
	const { before: held } = api;
	let refusals = 0;
	api.before = (asked) =>
		asked.method === "PATCH" && !refusals++ ? undefined : held(asked);
	changed(row, { description: "Theirs" });
	await save.click();
	await expect(form.getByRole("alert")).toContainText(
		"it is not known",
		UNKNOWN,
	);
	await box.fill(before);
	await body.fill("Mine, too");
	await save.click();
	const alert = form.getByRole("alert");
	await expect(alert).toHaveText(
		'It is not known whether the earlier save arrived. Not saved yet. Save again to replace this.\nThe description was changed meanwhile. It is now "Theirs".',
	);
	expect(await first.arrives()).toBe(200);
	expect(row.title).toBe("Mine");
	await save.click();
	await expect(alert).toContainText(
		'The title was changed meanwhile. It is now "Mine".',
	);
	expect([row.title, row.description]).toEqual(["Mine", "Theirs"]);
	await expect(box).toHaveValue(before);
	await expect(body).toHaveValue("Mine, too");
	await save.click();
	await expect(box).toHaveCount(0);
	expect([row.title, row.description]).toEqual([before, "Mine, too"]);
});

for (const also of [false, true])
	test(`my text that never arrived, and that somebody else saved${also ? " with another description" : ""}, is not replaced unasked`, async ({
		page,
	}) => {
		const { row, form, box, save } = await editing(page, "title");
		const body = page.getByLabel("Description");
		const alert = form.getByRole("alert");
		await box.fill("The same");
		api.before = ({ method }) => (method === "PATCH" ? 0 : undefined);
		await save.click();
		await expect(alert).toContainText("it is not known");
		api.before = () => undefined;
		changed(row, {
			title: "The same",
			...(also && { description: "Theirs" }),
		});
		if (also) {
			await body.fill("Mine");
			await save.click();
			await expect(alert).toContainText("The description was changed");
			await expect(alert).not.toContainText("The title");
		}
		await box.fill("Another");
		await save.click();
		await expect(alert).toContainText('It is now "The same".');
		// Whatever became of the earlier save, this is what is there.
		await expect(alert).not.toContainText("earlier save");
		await expect(box).toHaveValue("Another");
		expect(row.title).toBe("The same");
		await save.click();
		await expect(box).toHaveCount(0);
		expect(row.title).toBe("Another");
		if (also) expect(row.description).toBe("Mine");
	});

test("a space at the end of a title is no change, whoever wrote it", async ({
	page,
}) => {
	const { row, form, box, save } = await editing(page, "title");
	changed(row, { title: `${row.title} ` });
	await box.fill("Mine");
	await save.click();
	await expect(box).toHaveCount(0);
	expect(row.title).toBe("Mine");
	// What is there is shown as it is, and what I typed stays as I typed it.
	await page.waitForTimeout(300);
	await edit(page);
	await box.fill(" Mine, too ");
	changed(row, { title: " Theirs " });
	await save.click();
	await expect(form.getByRole("alert")).toContainText('It is now " Theirs ".');
	await expect(box).toHaveValue(" Mine, too ");
	await save.click();
	await expect(box).toHaveCount(0);
	expect(row.title).toBe("Mine, too");
});

test("only the description is sent when only that was changed", async ({
	page,
}) => {
	const { row, box, save } = await editing(page, "description");
	const { updatedAt } = row;
	await box.fill("Mine");
	await save.click();
	await expect(box).toHaveCount(0);
	expect(writes().map((a) => a.body)).toEqual([
		{ description: "Mine", ifVersion: updatedAt },
	]);
});

for (const status of [500, 403])
	test(`a save that perhaps arrived is told like that when its form is gone (${status})`, async ({
		page,
	}) => {
		const { form, box, save } = await editing(page, "title");
		await box.fill("Mine");
		api.after = ({ method }) => (method === "PATCH" ? 0 : undefined);
		await save.click();
		await expect(form.getByRole("alert")).toContainText("it is not known");
		const held = gate();
		api.before = async ({ method, path }) => {
			if (method !== "GET" || !/^tickets\/[^/]+$/.test(path)) return undefined;
			await held.opened;
			return status;
		};
		await save.click();
		await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
		await page.getByRole("button", { name: "Close preview" }).click();
		held.open();
		await expect(page.getByTestId("notice")).toContainText(
			`The ticket was perhaps not changed. ${status === 500 ? "Perhaps not saved, because it could not be compared" : "It is not known whether the earlier save arrived. You don't have permission"}`,
		);
	});

test("a description that somebody wrote while my title was saved is not replaced unseen", async ({
	page,
}) => {
	const { row, form, box, save } = await editing(page, "title");
	const body = page.getByLabel("Description");
	await box.fill("Mine");
	changed(row, { title: "Theirs", description: "Theirs, too" });
	const sent = gate();
	api.before = async ({ method }) => {
		if (method === "PATCH") await sent.opened;
		return undefined;
	};
	await save.click();
	const before = await body.inputValue();
	await body.focus();
	await page.keyboard.type("Typed meanwhile");
	await expect(body).toHaveValue(before);
	await expect(body).toBeDisabled();
	sent.open();
	await expect(form.getByRole("alert")).toContainText('It is now "Theirs".');
	await expect(box).toHaveValue("Mine");
	await expect(body).toHaveValue("Theirs, too");
	await save.click();
	await expect(box).toHaveCount(0);
	expect([row.title, row.description]).toEqual(["Mine", "Theirs, too"]);
});

test("a permission that is gone when a text is compared is told as such", async ({
	page,
}) => {
	const { row, box, save } = await editing(page, "title");
	await box.fill("Mine");
	changed(row, { title: "Theirs" });
	api.before = ({ method }) => (method === "GET" ? 403 : undefined);
	await save.click();
	await expect(page.getByTestId("notice")).toContainText(
		"You don't have permission to do that.",
	);
	expect(row.title).toBe("Theirs");
});

test("only texts are sent with a version", async ({ page }) => {
	api.orgs.acme.labels.push({
		id: "label-hull",
		name: "Hull",
		color: null,
		createdBy: ME.id,
		createdAt: "2026-12-01T08:00:00.000Z",
	});
	await open(page, `${BOARD}&peek=ROCK-1`);
	const ticket = page.getByTestId("ticket");
	const pick = async (what: string, name: string) => {
		await ticket.getByRole("button", { name: what }).click();
		await page.getByRole("menuitem", { name, exact: true }).click();
		// Or the hint of what is under it now covers the next one.
		await page.mouse.move(0, 0);
	};
	const sent = async (...all: object[]) => {
		await expect
			.poll(() => writes().map(({ method, body }) => ({ method, body })))
			.toEqual(all);
	};
	const priority = { method: "PATCH", body: { priority: "high" } };
	const status = {
		method: "POST",
		body: { statusId: "rock-status-2", position: 0 },
	};
	const move = {
		method: "POST",
		body: { statusId: "rock-status-1", position: 1 },
	};
	await pick("Priority", "High");
	await sent(priority);
	await pick("Status", "In progress");
	await sent(priority, status);
	await card(page, "ROCK-2").focus();
	await page.keyboard.press("Shift+ArrowDown");
	await sent(priority, status, move);
	await pick("Labels", "Hull");
	await sent(priority, status, move, { method: "PUT", body: {} });
});

test("a ticket that is dragged or labelled meanwhile disturbs nobody who writes in it", async ({
	page,
}) => {
	const { row, form, box, save } = await editing(page, "description");
	await box.fill("Mine");
	changed(row, { statusId: "rock-status-2", labelIds: [], priority: "high" });
	const told: string[] = [];
	await page.exposeFunction("told", (text: string) => told.push(text));
	await page.evaluate(() =>
		new MutationObserver(() => {
			const alert = document.querySelector("[role=alert]")?.textContent;
			if (alert) (window as unknown as { told(t: string): void }).told(alert);
		}).observe(document.body, { childList: true, subtree: true }),
	);
	await save.click();
	await expect(box).toHaveCount(0);
	await expect(form).not.toContainText("meanwhile");
	expect([row.description, row.statusId, row.priority, told]).toEqual([
		"Mine",
		"rock-status-2",
		"high",
		[],
	]);
	// Refused once, and sent again.
	expect(texts()).toBe(2);
	await expect(page.getByTestId("notice")).toHaveCount(0);
});

test("a title by me and a description by somebody else both stay, read or not", async ({
	page,
}) => {
	const { row, box, save } = await editing(page, "title");
	await box.fill("Mine");
	changed(row, { description: "Theirs" });
	await save.click();
	await expect(box).toHaveCount(0);
	expect([row.title, row.description]).toEqual(["Mine", "Theirs"]);
	await expect(page.getByTestId("ticket")).toContainText("Theirs");
});

test("a text that perhaps arrived is told like that after a few tries", async ({
	page,
}) => {
	const { row, form, box, save } = await editing(page, "title");
	await box.fill("Mine");
	api.before = ({ method }) => (method === "PATCH" ? 0 : undefined);
	await save.click();
	await expect(form.getByRole("alert")).toContainText("it is not known");
	api.before = ({ method }) => {
		if (method === "PATCH") changed(row);
		return undefined;
	};
	await save.click();
	await expect(form.getByRole("alert")).toContainText("Perhaps not saved");
	expect(texts()).toBe(4);
	await expect(box).toHaveValue("Mine");
});

test("an earlier save that is settled is not told as perhaps when the form is gone", async ({
	page,
}) => {
	const { row, form, box, save } = await editing(page, "title");
	await box.fill("Mine");
	api.after = ({ method }) => (method === "PATCH" ? 0 : undefined);
	await save.click();
	await expect(form.getByRole("alert")).toContainText("it is not known");
	changed(row, { title: "Theirs" });
	await box.fill("Mine, too");
	const held = gate();
	api.before = async ({ method }) => {
		if (method === "GET") await held.opened;
		return undefined;
	};
	await save.click();
	await expect(form.getByRole("button", { name: "Saving" })).toBeDisabled();
	await page.getByRole("button", { name: "Close preview" }).click();
	held.open();
	await expect(page.getByTestId("notice")).toHaveText(
		'The ticket was not changed. Not saved yet. Save again to replace this.\nThe title was changed meanwhile. It is now "Theirs".',
	);
	expect(row.title).toBe("Theirs");
});

test("a ticket that changes all the time is tried a few times, and the text stays", async ({
	page,
}) => {
	const { row, form, box, save } = await editing(page, "title");
	await box.fill("Mine");
	api.before = ({ method }) => {
		if (method === "PATCH") changed(row);
		return undefined;
	};
	await save.click();
	await expect(form.getByRole("alert")).toHaveText(
		"Not saved yet, because it could not be compared with what is there now. Save again.",
	);
	await expect(box).toHaveValue("Mine");
	expect(texts()).toBe(3);
	api.before = () => undefined;
	await save.click();
	await expect(box).toHaveCount(0);
	expect(row.title).toBe("Mine");
});
