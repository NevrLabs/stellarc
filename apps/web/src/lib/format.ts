/** One for all: making it takes longer than drawing a card. */
const MONTH_DAY = new Intl.DateTimeFormat("en-US", {
	month: "short",
	day: "numeric",
});
/** "2026-11-04" → "Nov 4" (en-US, matching the mockup). */
export const fmtDate = (iso: string) =>
	MONTH_DAY.format(new Date(`${iso}T00:00:00`));

/** "3h": how long ago, in the largest unit that fits. */
export function ago(date: Date): string {
	const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
	if (minutes < 10_080) return `${Math.floor(minutes / 1440)}d`;
	return `${Math.floor(minutes / 10_080)}w`;
}

export function isoOf(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
		date.getDate(),
	).padStart(2, "0")}`;
}
