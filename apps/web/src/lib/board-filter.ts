/*
 * Which tickets of a board a view shows, and in which order. The server keeps
 * filters (packages/contracts/src/tracker.ts) and does not know what they mean.
 */
import type { Ticket } from "@/fixtures/data";
import { isoOf } from "@/lib/format";
import { PRIORITY_LABELS } from "@/lib/icons";

/** By field, its values: a ticket has to fit every field, by any value. */
export type Filters = Record<string, string[]>;
export interface Display {
	order?: string;
	hideFinished?: boolean;
	hideEmpty?: boolean;
}

/** The value for who looks, and the one for none at all. No id is like them. */
export const ME = "@me";
export const NONE = "@none";

export const DUE = new Map([
	["overdue", "Overdue"],
	["today", "Today"],
	["week", "This week"],
	[NONE, "No due date"],
]);
export const ORDERS = new Map([
	["manual", "Manual"],
	["priority", "Priority"],
	["due", "Due date"],
	["newest", "Newest first"],
]);

interface Now {
	me: string;
	today: string;
	/** Ids of the statuses whose tickets are finished. */
	finished: ReadonlySet<string>;
}

const plusDays = (iso: string, n: number) => {
	const [y, m, d] = iso.split("-").map(Number);
	return isoOf(new Date(y, m - 1, d + n));
};
function dueWords({ due, status }: Ticket, { today, finished }: Now) {
	if (!due) return [NONE];
	const sinceMonday = (new Date(`${today}T00:00:00`).getDay() + 6) % 7;
	const words = due === today ? ["today"] : [];
	if (due < today && !finished.has(status)) words.push("overdue");
	if (
		due >= plusDays(today, -sinceMonday) &&
		due <= plusDays(today, 6 - sinceMonday)
	)
		words.push("week");
	return words;
}
/** The values of a field that a ticket fits. */
const WORDS = new Map<string, (t: Ticket, now: Now) => string[]>([
	["status", (t) => [t.status]],
	["priority", (t) => [t.pri]],
	["assignee", (t, { me }) => (t.who === me ? [ME, me] : [t.who ?? NONE])],
	["label", (t) => (t.labels.length ? t.labels : [NONE])],
	["due", dueWords],
]);
/** What is not known, or is gone, fits no ticket. */
export const fits = (t: Ticket, filters: Filters, now: Now) =>
	Object.entries(filters).every(([field, values]) =>
		WORDS.get(field)?.(t, now).some((word) => values.includes(word)),
	);

const RANKS = Object.keys(PRIORITY_LABELS);
export const byDue = (a: Ticket, b: Ticket) =>
	(a.due ?? "9999").localeCompare(b.due ?? "9999");
/** How to sort tickets that are in their own order already. Nothing for that
 * order itself, and for one that is not known. */
export const sorting = new Map<
	string | undefined,
	(a: Ticket, b: Ticket) => number
>([
	["priority", (a, b) => RANKS.indexOf(a.pri) - RANKS.indexOf(b.pri)],
	["due", byDue],
	["newest", (a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0)],
]);

// --- in an address, where anybody can write anything ------------------------------

const entriesOf = (value: unknown) =>
	typeof value === "object" && value !== null ? Object.entries(value) : [];

export function readFilters(value: unknown): Filters | undefined {
	if (typeof value !== "object" || value === null) return;
	return Object.fromEntries(
		entriesOf(value).filter(
			([, values]) =>
				Array.isArray(values) &&
				values.length > 0 &&
				values.every((v) => typeof v === "string"),
		),
	);
}
export function readDisplay(value: unknown): Display | undefined {
	if (typeof value !== "object" || value === null) return;
	return Object.fromEntries(
		entriesOf(value).filter(([key, v]) =>
			key === "order"
				? ORDERS.has(v)
				: ["hideFinished", "hideEmpty"].includes(key) && v === true,
		),
	);
}

const flat = (filters: Filters) =>
	Object.entries(filters)
		.flatMap(([field, values]) => values.map((v) => JSON.stringify([field, v])))
		.sort()
		.join();
/** Whether both show the same, in whatever order they were chosen. */
export const sameFilters = (a: Filters, b: Filters) => flat(a) === flat(b);
export const sameDisplay = (a: Display, b: Display) =>
	(a.order ?? "manual") === (b.order ?? "manual") &&
	!a.hideFinished === !b.hideFinished &&
	!a.hideEmpty === !b.hideEmpty;
