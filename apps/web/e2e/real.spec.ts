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

	// A view with a filter, kept by the server, renamed and deleted.
	await page.keyboard.press("Escape");
	await expect(ticket).toHaveCount(0);
	await page.getByTestId("bview-list").click();
	await page.getByRole("button", { name: "Filter", exact: true }).click();
	await page.getByRole("option", { name: "To do" }).click();
	await page.getByRole("option", { name: "Zoë Quinn" }).click();
	await page.keyboard.press("Escape");
	const rows = () =>
		page
			.locator(".lrow")
			.evaluateAll((all) => all.map((row) => row.getAttribute("data-key")));
	await expect.poll(rows).toEqual(["MOON-2"]);
	const views = page.getByRole("button", { name: /^Views(:|$)/ });
	await views.click();
	await page.getByRole("menuitem", { name: "Save current view" }).click();
	await page.getByRole("textbox", { name: "Name" }).fill("For Zoë");
	await page.getByRole("button", { name: "Save view" }).click();
	await expect(views).toHaveAccessibleName("Views: For Zoë");
	await page.reload();
	await expect(views).toHaveAccessibleName("Views: For Zoë");
	await expect.poll(rows).toEqual(["MOON-2"]);
	await page.getByRole("button", { name: "Clear Assignee" }).click();
	await expect.poll(rows).toEqual(["MOON-3", "MOON-2"]);
	await page.getByRole("button", { name: "Save to view" }).click();
	const draft = page.getByText("Not saved", { exact: true });
	await expect(draft).toHaveCount(0);

	// Somebody else changes it, and this page hasn't heard of it.
	const status = async (name: string) => {
		await page.getByRole("button", { name: "Filter", exact: true }).click();
		await page.getByRole("option", { name, exact: true }).click();
		await page.keyboard.press("Escape");
	};
	await status("In progress");
	const view = `/orgs/acme/v1/views/${new URL(page.url()).searchParams.get("view")}`;
	const theirs = await page.evaluate(async (path) => {
		const changed = await fetch(path, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ filters: [] }),
		});
		return [changed.status, (await changed.json()).view.filters];
	}, view);
	expect(theirs).toEqual([200, []]);
	const filters = () =>
		page.evaluate(async () => {
			const { views } = await (await fetch("/orgs/acme/v1/views")).json();
			return views[0].filters.length;
		});
	await page.getByRole("button", { name: "Save to view" }).click();
	await expect(page.getByTestId("notice")).toContainText("changed meanwhile");
	await expect(draft).toBeVisible();
	expect(await filters()).toBe(0);
	await page.getByRole("button", { name: "Save to view" }).click();
	await expect(draft).toHaveCount(0);
	expect(await filters()).toBe(1);
	await expect.poll(rows).toHaveLength(3);
	await status("In progress");
	await page.getByRole("button", { name: "Save to view" }).click();
	await expect(draft).toHaveCount(0);

	const act = async (name: string) => {
		await views.click();
		await page.getByRole("menuitem", { name }).click();
	};
	await act("Rename");
	await page.getByRole("textbox", { name: "Name" }).fill("To do next");
	await page.getByRole("button", { name: "Rename", exact: true }).click();
	const renamed = page.getByRole("button", { name: "Views: To do next" });
	await expect(renamed).toBeVisible();
	await page.reload();
	await expect(renamed).toBeVisible();
	await expect.poll(rows).toEqual(["MOON-3", "MOON-2"]);
	await act("Delete");
	await page.getByRole("button", { name: "Delete", exact: true }).click();
	await expect(renamed).toHaveCount(0);
	await views.click();
	await expect(page.getByRole("menuitem", { name: "To do next" })).toHaveCount(
		0,
	);
	await page.keyboard.press("Escape");
	await page.reload();
	await expect(page.getByTestId("bview-board")).toBeVisible();
	await expect(renamed).toHaveCount(0);
	await views.click();
	await expect(page.getByRole("menuitem", { name: "To do next" })).toHaveCount(
		0,
	);
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("notice")).toHaveCount(0);
});

test("a picture and a file of a ticket come from the real API, with the cookie", async ({
	page,
}) => {
	await page.goto("/resources");
	await page.getByRole("link", { name: "Sign in" }).click();
	await page.getByRole("link", { name: "Ann Archer" }).click();
	await expect(page).toHaveURL("/resources?org=acme");
	await page.evaluate(async () => {
		const call = async (path: string, method: string, body: unknown) => {
			const r = await fetch(`/orgs/acme/v1/${path}`, {
				method,
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			return r.json();
		};
		const { board, statuses } = await call("boards", "POST", {
			name: "Gallery",
			prefix: "PIC",
		});
		const { ticket } = await call(`boards/${board.id}/tickets`, "POST", {
			statusId: statuses[0].id,
			title: "A picture",
		});
		const canvas = document.createElement("canvas");
		const png = await new Promise<Blob | null>((done) => canvas.toBlob(done));
		const put = async (name: string, body: BodyInit | null) => {
			const r = await fetch(
				`/test/file?org=acme&ticket=${ticket.id}&name=${encodeURIComponent(name)}`,
				{ method: "POST", body },
			);
			return `/orgs/acme/v1/files/${await r.text()}`;
		};
		const page = "<script>document.title = 'ran'</script>";
		await call(`tickets/${ticket.id}`, "PATCH", {
			description: `![a canvas](${await put("canvas.png", png)})
![a page](${await put("page.png", page)})
[notes "1".html](${await put('notes "1".html', page)})`,
		});
	});
	await page.goto("/resources?org=acme&item=PIC-1");
	const image = page.getByRole("img", { name: "a canvas" });
	await expect
		.poll(() => image.evaluate((i: HTMLImageElement) => i.naturalWidth))
		.toBe(300);
	// It is called a picture, and is none: a download.
	await expect(page.locator("a.ref", { hasText: "a page" })).toBeVisible();

	const shown = page.waitForEvent("popup");
	await page.getByRole("link", { name: "a canvas" }).click();
	const tab = await shown;
	await expect(tab.locator("img")).toBeAttached();
	await tab.close();
	const saved = page.context().waitForEvent("download");
	await page.getByRole("link", { name: 'notes "1".html' }).click();
	expect((await saved).suggestedFilename()).toMatch(/^notes .1.\.html$/);
});
