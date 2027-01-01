// From T3 Code packages/client-runtime/src/state/threadSettled.ts and
// threadInbox.ts @ 54edf6af83e72fefa86c2977afdd762b9075101c, MIT. See CREDITS.md.
import type { Session } from "@/fixtures/sessions";

/*
 * Where a session sits in the list. Working is read from the run; snoozed and
 * settled are choices saved on the session. Everything else is Active: idle, or
 * waiting for you.
 *
 * Changed from T3 Code: one session record with times in milliseconds, fixed
 * snooze choices, and a session that is working or waiting can't be settled.
 * Settling on its own (after 7 quiet days, or when the pull request merges)
 * belongs to the server and comes with it.
 */
export type Section = "Active" | "Working" | "Snoozed" | "Settled";

/** A wake so far out it never comes: snoozed until you wake it. */
export const INDEFINITELY = Date.parse("9999-12-31T23:59:59.000Z");

/** A question or a new failure ends a snooze early. A finished run does not. */
function isSnoozed(s: Session, now: number) {
	if (s.snoozedUntil === undefined || s.snoozedUntil <= now) return false;
	if (s.approval) return false;
	const failedBefore =
		s.failedAt !== undefined &&
		s.snoozedAt !== undefined &&
		s.failedAt <= s.snoozedAt;
	return s.status !== "err" || failedBefore;
}

export function sectionOf(s: Session, now: number): Section {
	if (s.settledAt !== undefined) return "Settled";
	if (isSnoozed(s, now)) return "Snoozed";
	return s.status === "run" && !s.approval ? "Working" : "Active";
}

export const needsYou = (s: Session) =>
	Boolean(s.approval) || s.status === "err";

const HOUR = 60 * 60 * 1000;
// Day and hour go in together: setting them one by one can land in the hour
// that daylight saving skips.
const at = (now: Date, days: number, hour: number) =>
	new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate() + days,
		hour,
	).getTime();

/** Soonest first, one per minute, without times that have passed. */
export function snoozeOptions(now: Date) {
	const minute = (ms: number) => Math.floor(ms / 60_000);
	return [
		{ label: "In 1 hour", until: now.getTime() + HOUR },
		{ label: "In 3 hours", until: now.getTime() + 3 * HOUR },
		{ label: "This evening", until: at(now, 0, 18) },
		{ label: "Tomorrow", until: at(now, 1, 9) },
		{ label: "Next week", until: at(now, (8 - now.getDay()) % 7 || 7, 9) },
		{ label: "Until I wake it", until: INDEFINITELY },
	]
		.filter((o) => o.until > now.getTime())
		.sort((a, b) => minute(a.until) - minute(b.until))
		.filter((o, i, all) => minute(o.until) !== minute(all[i - 1]?.until ?? 0));
}

/** How long until it wakes: "25m", "3h", "2d". */
export function wakeLabel(until: number, now: number) {
	if (until >= INDEFINITELY) return "Until woken";
	const minutes = Math.max(1, Math.ceil((until - now) / 60_000));
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.ceil(minutes / 60);
	return hours < 24 ? `${hours}h` : `${Math.ceil(minutes / (24 * 60))}d`;
}
