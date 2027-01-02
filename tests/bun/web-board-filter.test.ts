/// <reference types="bun" />
// Type-checked by apps/web, whose settings the code it imports needs.
import { expect, test } from "bun:test";
import type { Ticket } from "../../apps/web/src/fixtures/data";
import {
	fits,
	readDisplay,
	readFilters,
	sameFilters,
	sorting,
} from "../../apps/web/src/lib/board-filter";

// A Wednesday.
const now = { me: "ann", today: "2026-12-30", finished: new Set(["done"]) };
const ticket = (more: Partial<Ticket> = {}): Ticket => ({
	key: "ROCK-1",
	id: "t1",
	title: "",
	status: "todo",
	position: 0,
	pri: "none",
	who: null,
	agent: false,
	labels: [],
	boardId: "rock",
	...more,
});
const shows = (more: Partial<Ticket>, filters: Record<string, string[]>) =>
	fits(ticket(more), filters, now);

test("a ticket fits every field, by any of its values", () => {
	const both = { status: ["todo", "done"], priority: ["high"] };
	expect(shows({ pri: "high" }, both)).toBe(true);
	expect(shows({ pri: "low" }, both)).toBe(false);
	expect(shows({ pri: "high", status: "doing" }, both)).toBe(false);
	expect(shows({}, {})).toBe(true);
	expect(shows({ labels: ["a", "b"] }, { label: ["b"] })).toBe(true);
	expect(shows({}, { label: ["@none"] })).toBe(true);
	expect(shows({ labels: ["a"] }, { label: ["@none"] })).toBe(false);
});

test("@me is who looks, and @none is nobody", () => {
	expect(shows({ who: "ann" }, { assignee: ["@me"] })).toBe(true);
	expect(shows({ who: "ann" }, { assignee: ["ann"] })).toBe(true);
	expect(shows({ who: "ben" }, { assignee: ["@me"] })).toBe(false);
	expect(shows({}, { assignee: ["@me"] })).toBe(false);
	expect(shows({}, { assignee: ["@none"] })).toBe(true);
});

test("due words go by the day, and a week is Monday to Sunday", () => {
	const words = (due?: string, status = "todo") =>
		["overdue", "today", "week", "@none"].filter((word) =>
			shows({ due, status }, { due: [word] }),
		);
	expect(words()).toEqual(["@none"]);
	expect(words("2026-12-30")).toEqual(["today", "week"]);
	expect(words("2026-12-28")).toEqual(["overdue", "week"]);
	expect(words("2026-12-27")).toEqual(["overdue"]);
	expect(words("2027-01-03")).toEqual(["week"]);
	expect(words("2027-01-04")).toEqual([]);
	expect(words("2026-12-28", "done")).toEqual(["week"]);
});

test("what is gone or unknown fits nothing, and the rest still counts", () => {
	expect(shows({}, { status: ["gone"] })).toBe(false);
	expect(shows({}, { status: ["gone", "todo"] })).toBe(true);
	expect(shows({}, { mood: ["good"] })).toBe(false);
	expect(shows({}, { constructor: ["todo"] })).toBe(false);
	expect(shows({}, { due: ["someday"] })).toBe(false);
});

test("an address counts only if all of its filter can be read", () => {
	const none = [undefined, null, 7, "status", ["status"], [], { status: 3 }];
	for (const bad of [
		...none,
		{ status: ["a"], label: [] },
		{ status: ["a"], priority: [1] },
		{ status: [" "] },
		{ status: ["x".repeat(201)] },
		{ status: Array(51).fill("x") },
	])
		expect(readFilters(bad), JSON.stringify(bad)).toBeUndefined();
	// An empty one is a choice: a saved view without its filters.
	expect(readFilters({})).toEqual({});
	const most = { status: Array(50).fill("x".repeat(200)) };
	expect(readFilters(most)).toEqual(most);
	// A later version's. It fits nothing, and can be taken out.
	expect(readFilters({ mood: ["good"] })).toEqual({ mood: ["good"] });
});

test("of display options the readable ones count, if there is any", () => {
	for (const bad of [undefined, null, 7, [], { order: "mood" }, { x: true }])
		expect(readDisplay(bad), JSON.stringify(bad)).toBeUndefined();
	expect(readDisplay({})).toEqual({});
	expect(
		readDisplay({ order: "mood", hideFinished: false, hideEmpty: "yes" }),
	).toEqual({ hideFinished: false });
});

test("the same filters are the same in any order", () => {
	const a = { status: ["x", "y"], due: ["week"] };
	expect(sameFilters(a, { due: ["week"], status: ["y", "x"] })).toBe(true);
	expect(sameFilters(a, { status: ["x", "y"] })).toBe(false);
	expect(sameFilters({ a: ["b,c"] }, { a: ["b", "c"] })).toBe(false);
});

test("orders keep the board's own where they say nothing", () => {
	const all = [
		ticket({ id: "1", pri: "low", at: new Date(1) }),
		ticket({ id: "2", pri: "urgent", at: new Date(3), due: "2026-12-31" }),
		ticket({ id: "3", pri: "low", at: new Date(2), due: "2026-12-30" }),
	];
	const ids = (order: string) =>
		all.toSorted(sorting.get(order) as never).map((t) => t.id);
	expect(ids("priority")).toEqual(["2", "1", "3"]);
	expect(ids("due")).toEqual(["3", "2", "1"]);
	expect(ids("newest")).toEqual(["2", "3", "1"]);
	expect(sorting.get("mood")).toBeUndefined();
});
