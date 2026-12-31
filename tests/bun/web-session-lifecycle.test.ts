/// <reference types="bun" />
// Type-checked by apps/web, whose settings the code it imports needs.
import { expect, test } from "bun:test";
import "../helpers/sample-data";
import { sessionsCollection } from "../../apps/web/src/data/collections";
import {
	reply,
	settleSession,
	snoozeSession,
} from "../../apps/web/src/data/sessions";
import type { Session } from "../../apps/web/src/fixtures/sessions";
import {
	INDEFINITELY,
	sectionOf,
	snoozeOptions,
	wakeLabel,
} from "../../apps/web/src/lib/session-lifecycle";

const NOW = 1_000_000;
const section = (over: Partial<Session>) =>
	sectionOf({ status: "ok", ...over } as Session, NOW);
const snoozed = { snoozedAt: NOW - 10, snoozedUntil: NOW + 10 };

test("a session is working only while its run needs nothing from you", () => {
	expect(section({ status: "run" })).toBe("Working");
	expect(section({ status: "run", approval: "rm -r x" })).toBe("Active");
	expect(section({ status: "idle" })).toBe("Active");
	expect(section({ status: "run", settledAt: 1 })).toBe("Settled");
});

test("a snooze ends on time, on a question and on a new failure only", () => {
	expect(section(snoozed)).toBe("Snoozed");
	expect(section({ ...snoozed, status: "run" })).toBe("Snoozed");
	expect(section({ ...snoozed, snoozedUntil: NOW })).toBe("Active");
	expect(section({ ...snoozed, approval: "ls" })).toBe("Active");
	const err = { ...snoozed, status: "err" } as const;
	expect(section({ ...err, failedAt: NOW - 20 })).toBe("Snoozed");
	expect(section({ ...err, failedAt: NOW - 5 })).toBe("Active");
	expect(section(err)).toBe("Active");
});

test("snooze choices are ahead, in order and never the same minute twice", () => {
	const labels = (d: Date) => snoozeOptions(d).map((o) => o.label);
	// Wednesday morning, then after 18:00, then a Sunday: tomorrow is Monday.
	expect(labels(new Date(2026, 11, 30, 10))).toEqual([
		"In 1 hour",
		"In 3 hours",
		"This evening",
		"Tomorrow",
		"Next week",
		"Until I wake it",
	]);
	expect(labels(new Date(2026, 11, 30, 19))).not.toContain("This evening");
	expect(labels(new Date(2027, 0, 3, 10))).not.toContain("Next week");
	// On a Monday, next week is the Monday after.
	const monday = new Date(2027, 0, 4, 8);
	const next = snoozeOptions(monday).find((o) => o.label === "Next week");
	expect(next?.until).toBe(new Date(2027, 0, 11, 9).getTime());
});

test("the wake label rounds up", () => {
	expect(wakeLabel(NOW + 1, NOW)).toBe("1m");
	expect(wakeLabel(NOW + 61 * 60_000, NOW)).toBe("2h");
	expect(wakeLabel(NOW + 25 * 60 * 60_000, NOW)).toBe("2d");
	expect(wakeLabel(INDEFINITELY, NOW)).toBe("Until woken");
});

test("a new message brings back a session you put away", () => {
	const at = () => {
		const s = sessionsCollection.get("s-419");
		if (!s) throw new Error("no such session");
		return sectionOf(s, Date.now());
	};
	settleSession("s-419");
	expect(at()).toBe("Settled");
	reply("s-419", "One more thing");
	expect(at()).toBe("Active");
	snoozeSession("s-419", INDEFINITELY);
	expect(at()).toBe("Snoozed");
	reply("s-419", "Never mind, now");
	expect(at()).toBe("Active");
});
