/// <reference types="bun" />
// Type-checked by apps/web, whose settings the code it imports needs.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import "../helpers/sample-data";
import { APPS, appAt } from "../../apps/web/src/apps";
import { callTool, canManage, setGranted } from "../../apps/web/src/data/apps";
import {
	appsCollection,
	orgsCollection,
	ticketsCollection,
} from "../../apps/web/src/data/collections";
import {
	layout,
	statusOf,
	waitingFirst,
} from "../../apps/web/src/data/workflows";
import { apps, siteOf } from "../../apps/web/src/fixtures/apps";
import { fixtures } from "../../apps/web/src/fixtures/data";
import { agents, sessions } from "../../apps/web/src/fixtures/sessions";
import { runs, workflows } from "../../apps/web/src/fixtures/workflows";
import { ICONS } from "../../apps/web/src/lib/icons";
import { orgStore } from "../../apps/web/src/state/org";
import {
	fitPane,
	moveItem,
	PRESETS,
	ROW_ITEMS,
	readPrefs,
	readRows,
} from "../../apps/web/src/state/prefs";

const ROUTES = join(import.meta.dir, "../../apps/web/src/routes/_app");
const { sections, objects, owners, tickets, inbox } = fixtures;
const items = (view: string) =>
	sections.filter((s) => s.view === view).flatMap((s) => s.items);

test("every rail app has a unique id, a real icon, a route and a first page", () => {
	expect(new Set(APPS.map((a) => a.id)).size).toBe(APPS.length);
	for (const app of APPS) {
		expect(ICONS[app.icon], `${app.id} icon`).toBeDefined();
		const file = app.to === "/" ? "index" : app.to.slice(1);
		expect(existsSync(join(ROUTES, `${file}.tsx`)), `${app.id} route`).toBe(
			true,
		);
		expect(appAt(app.to).id).toBe(app.id);
		expect(
			items(app.id).map((i) => i.id),
			app.id,
		).toContain(app.item);
	}
	expect(appAt("/resources/").id).toBe("resources");
	expect(appAt("/nope").id).toBe("home");
});

test("every sidebar icon exists", () => {
	for (const { icon, id } of sections.flatMap((s) => s.items)) {
		if (icon) expect(ICONS[icon], `${id}: ${icon}`).toBeDefined();
	}
});

test("every object has a listed type and an owner; agents act as an owner", () => {
	const types = [...items("resources"), ...items("environments")].map(
		(i) => i.id,
	);
	const ownerIds = owners.map((o) => o.id);
	for (const o of objects) {
		expect(types, o.id).toContain(o.type);
		expect(ownerIds, o.id).toContain(o.ownerId);
	}
	// Tickets and notifications name who the agent acts as, like sessions do.
	for (const it of [...tickets, ...inbox]) {
		if (it.agent) expect(ownerIds, it.who ?? "").toContain(it.actsAs ?? "");
		else expect(it.actsAs).toBeUndefined();
	}
	for (const { id, agentId, actsAs, ticket } of sessions) {
		const t = tickets.find((x) => x.key === ticket);
		if (t) expect(t.actsAs, id).toBe(actsAs);
		expect(ownerIds, id).toContain(actsAs);
		expect(
			agents.map((a) => a.id),
			id,
		).toContain(agentId);
	}
});

test("ids are unique and every link in the sample data leads somewhere", () => {
	const all = [
		...objects.map((o) => o.id),
		...tickets.map((t) => t.key),
		...sessions.map((s) => s.id),
		...agents.map((a) => a.id),
		...apps.map((a) => a.id),
		...workflows.map((w) => w.id),
		...runs.map((r) => r.id),
	];
	expect(new Set(all).size).toBe(all.length);
	const text = JSON.stringify({ tickets, sessions });
	const refs = [
		...[...text.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]),
		...inbox.map((n) => n.ref),
		...objects.flatMap((o) => o.on ?? []),
		...agents.map((a) => a.modelId),
		...sessions.flatMap((s) => [s.repoId, s.ticket, s.machineId]),
		...apps.flatMap((a) => a.resourceIds),
		...apps.flatMap((a) => ("url" in a.screen ? [] : [a.screen.artifactId])),
	].filter((id) => id !== undefined);
	expect(refs.length).toBeGreaterThan(30);
	for (const id of refs) expect(all).toContain(id);
});

test("apps have an owner, and only name permissions of their own", () => {
	for (const app of apps) {
		expect(owners.map((o) => o.id)).toContain(app.ownerId);
		expect(fixtures.orgs.map((o) => o.id)).toContain(app.orgId);
		expect(ICONS[app.icon]).toBeDefined();
		const own = new RegExp(`^${app.id.replace("app-", "")}:[a-z-]+:[a-z-]+$`);
		// Only an outside app has permissions; one made here borrows yours.
		const site = siteOf(app);
		for (const id of site?.openTo ?? []) {
			expect(owners.map((o) => o.id)).toContain(id);
		}
		for (const p of site?.permissions ?? []) expect(p.id).toMatch(own);
	}
});

test("session rows: every item is placed once, whatever was saved", () => {
	const items = Object.keys(ROW_ITEMS).sort();
	const placed = (rows: object) =>
		Object.values(rows)
			.flat()
			.filter((t) => t !== "space")
			.map((t) => t.split(":")[0])
			.sort();
	for (const view of PRESETS) {
		expect(readRows(view.rows)).toEqual(view.rows);
		expect(placed(view.rows)).toEqual(items);
	}
	for (const { icon } of Object.values(ROW_ITEMS)) {
		expect(ICONS[icon]).toBeDefined();
	}
	for (const saved of [
		null,
		7,
		{ top: "title" },
		{ top: [null, {}, "toString"] },
	]) {
		expect(placed(readRows(saved))).toEqual(items);
	}
	expect(
		readRows({
			top: ["time:alt", "repo:alt", "repo", "nope"],
			hidden: ["title", "space"],
		}),
	).toEqual({
		top: ["title", "time", "repo:alt"],
		middle: [],
		bottom: [],
		hidden: ["agent", "branch", "machine", "ticket", "changes"],
	});
});

test("session rows: moving, hiding and removing items", () => {
	const { rows } = PRESETS[0]; // top: title time, bottom: agent space repo
	const move = (...[a, b]: [[string, number], [string, number]]) =>
		moveItem(
			rows,
			{ line: a[0], index: a[1] } as never,
			{ line: b[0], index: b[1] } as never,
		);
	expect(move(["bottom", 0], ["bottom", 2]).bottom).toEqual([
		"space",
		"repo",
		"agent",
	]);
	expect(move(["bottom", 2], ["top", 1]).top).toEqual([
		"title",
		"repo",
		"time",
	]);
	expect(move(["top", 0], ["hidden", 0])).toBe(rows);
	expect(move(["bottom", 9], ["top", 0])).toBe(rows);
	const spaceless = move(["bottom", 1], ["hidden", 0]);
	expect(spaceless.bottom).toEqual(["agent", "repo"]);
	expect(spaceless.hidden).toEqual(rows.hidden);
});

test("saved preferences: presets always exist, unknown views fall back", () => {
	expect(readPrefs(null)).toEqual({
		rail: 88,
		side: 220,
		viewId: "attention",
		views: [...PRESETS],
	});
	const saved = readPrefs({
		rail: 60,
		side: "wide",
		viewId: "gone",
		views: [
			{ ...PRESETS[1], group: "toString" },
			{ id: "v-1", name: "Mine", group: "agent" },
			{ name: 4 },
			null,
		],
	});
	expect([saved.rail, saved.side]).toEqual([52, 220]);
	expect(saved.viewId).toBe("attention");
	expect(saved.views.map((v) => v.id)).toEqual([
		...PRESETS.map((p) => p.id),
		"v-1",
	]);
	expect(saved.views[1].group).toBe("none");
});

test("the rail has three sizes and nothing between them", () => {
	const at = (w: number) => fitPane("rail", w);
	expect([-5, 52, 69].map(at)).toEqual([52, 52, 52]);
	expect([71, 88, 143].map(at)).toEqual([88, 88, 88]);
	expect([145, 200, 999].map(at)).toEqual([200, 200, 200]);
	expect([10, 251, 999].map((w) => fitPane("side", w))).toEqual([
		200, 251, 360,
	]);
});

test("workflows: steps are drawn after what they wait for, loops included", () => {
	const names = (steps: Parameters<typeof layout>[0]) =>
		layout(steps).columns.map((c) => c.map((s) => s.id));
	expect(names(workflows[0].steps)).toEqual([
		["test", "build", "notes"],
		["approve"],
		["deploy"],
		["announce"],
	]);
	const step = (id: string, ...after: string[]) => ({
		id,
		name: id,
		kind: "code" as const,
		does: "",
		after,
	});
	// Listed out of order.
	expect(names([step("c", "b"), step("b", "a"), step("a")])).toEqual([
		["a"],
		["b"],
		["c"],
	]);
	expect(
		names([step("a", "b"), step("b", "a")])
			.flat()
			.sort(),
	).toEqual(["a", "b"]);
	expect(layout([])).toMatchObject({ columns: [], width: 0 });
	// A line past a step goes below it, not behind it.
	const skip = layout([step("a"), step("b", "a"), step("c", "b", "a")]);
	const path = (from: string, to: string) =>
		skip.lines.find((l) => l.from === from && l.to === to)?.path;
	expect(path("a", "b")).toBe("M168 24C190 24 190 24 212 24");
	expect(path("a", "c")).toBe(
		"M168 24C190 24 190 60 212 60H380C402 60 402 24 424 24",
	);
	expect(skip.height).toBe(60);

	for (const run of runs) {
		const flow = workflows.find((w) => w.id === run.workflowId);
		expect(Object.keys(run.steps)).toEqual(flow?.steps.map((s) => s.id) ?? []);
		expect(owners.map((o) => o.id)).toContain(run.actsAs);
	}
	for (const flow of workflows) {
		expect(owners.map((o) => o.id)).toContain(flow.ownerId);
		for (const { agentId, kind } of flow.steps) {
			expect(agents.some((a) => a.id === agentId)).toBe(kind === "agent");
		}
	}
});

test("an app reaches its own boards, in its own organization, and no further", async () => {
	await Promise.all([
		appsCollection.preload(),
		orgsCollection.preload(),
		ticketsCollection.preload(),
	]);
	const move = (key: string, status: unknown) =>
		callTool("app-standup", "tickets.move", { key, status });
	const statusNow = (key: string) => ticketsCollection.get(key)?.status;
	const mine = tickets.find((t) => t.boardId === "board-eng");
	const other = tickets.find((t) => t.boardId !== "board-eng");
	if (!mine || !other) throw new Error("sample tickets are missing");

	const seen = callTool("app-standup", "tickets.list", {}) as { key: string }[];
	expect(seen.map((t) => t.key).sort()).toEqual(
		tickets
			.filter((t) => t.boardId === "board-eng")
			.map((t) => t.key)
			.sort(),
	);
	expect(() => move(other.key, "done")).toThrow("No such ticket");
	expect(statusNow(other.key)).toBe(other.status);
	// A list with a good status in it is not a status.
	expect(() => move(mine.key, ["done"])).toThrow("No such ticket or status");
	expect(statusNow(mine.key)).toBe(mine.status);
	move(mine.key, "done");
	expect(statusNow(mine.key)).toBe("done");

	orgStore.setState(() => "home");
	expect(() => move(mine.key, "todo")).toThrow("isn't allowed");
	setGranted("app-standup", "tickets.move", false);
	// A member can't change an outside app there either.
	setGranted("app-photos", "chat.post", false);
	const granted = (id: string, tool: string) =>
		appsCollection.get(id)?.uses.find((u) => u.tool === tool)?.granted;
	expect(granted("app-standup", "tickets.move")).toBe(true);
	expect(granted("app-photos", "chat.post")).toBe(true);
	orgStore.setState(() => "nevr");

	const [made] = apps.filter((a) => !siteOf(a));
	const [outside] = apps.filter(siteOf);
	expect(canManage(made, { role: "member" })).toBe(true);
	expect(canManage(outside, { role: "member" })).toBe(false);
});

test("runs waiting for you come first, the rest stay in order", () => {
	const waiting = runs.find((r) => statusOf(r) === "warn");
	const rest = runs.filter((r) => r !== waiting);
	if (!waiting) throw new Error("no sample run is waiting");
	expect(waitingFirst([...rest, waiting])).toEqual([waiting, ...rest]);
});
