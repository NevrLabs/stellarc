import { Effect } from "effect";
import { Refused } from "./area";
import { audit } from "./audit";
import { run, type Sql, transaction } from "./db";

/** How long the same refusal is only counted, after the one that was written. */
const WINDOW = 60_000;
/** How many different ones are remembered, and how many of them one caller may
 * have: whoever names a thousand ids must not make the others' vague. */
const MOST = 1000;
const MOST_OF_ONE = 100;
/** How long a shutdown waits for the counts. */
const STOP_MILLIS = 5000;

/** One refusal, as `audit()` takes it. */
export type Refusal = {
	actor: string;
	kind: string;
	subject: string;
	reason: string;
	/** What was asked for, theirs or not. */
	org?: string;
	/** What it was for, in words that nobody who asks can make up: the route's
	 * pattern, or a client that is registered. */
	at: string;
	/** A password was tried. Then the subject is the account, or the tag of an
	 * address without one, and which of the two must not show. */
	tried?: boolean;
};
type Counted = Refusal & {
	/** Stands for all that this caller was refused of this kind. */
	vague: boolean;
	/** The one that is written before any is answered. */
	first: Promise<void>;
	written: boolean;
	/** How many more there were, since when, and when that is written down. */
	count: number;
	since: number;
	until: number;
};

const STRANGER = "anonymous";

/** The one place that records a 401 or 403. The first of a kind is written before
 * it is answered. The same one again within a minute is counted, and one row says
 * afterwards how many there were: whoever is refused again and again must not be
 * able to fill the table.
 *
 * ponytail: in memory, per process, as the window for passwords. A crash loses
 * the counts that are not written yet, never a first refusal: a minute of them, or
 * more when writing them had failed. Two processes write twice as
 * many rows. */
export function refusals(sql: Sql) {
	const seen = new Map<string, Counted>();
	const { stringify } = JSON;

	/** What makes two refusals the same one. A stranger can make up a new subject
	 * and org each time, so theirs do not count. */
	function keyOf({ actor, kind, subject, reason, org = "", at }: Refusal) {
		const own = stringify(
			actor === STRANGER
				? [actor, kind, at, reason]
				: [actor, kind, subject, reason, org],
		);
		if (seen.has(own)) return { key: own, vague: false };
		const held = [...seen.values()].filter((one) => !one.vague);
		const theirs = held.filter((one) => one.actor === actor);
		// At most one for each person or app there is, and kind.
		return held.length >= MOST ||
			(actor !== STRANGER && theirs.length >= MOST_OF_ONE)
			? { key: stringify([actor, kind]), vague: true }
			: { key: own, vague: false };
	}
	/** `repeated` and `since` for a count. Whose log it is in, `audit()` decides now,
	 * for a count as for any other row: somebody may have joined or left the org
	 * since the first. */
	const row = (
		{ actor, kind, subject, reason, org }: Refusal,
		more: { repeated?: number; since?: string } = {},
	) =>
		audit(sql, actor, kind, subject, { reason, ...(org && { org }), ...more });
	/** A wrong password's: written for an account, and for the first of the
	 * addresses without one. For the others the same is done and taken back, the
	 * wait for the newest number and the commit to disk included, or the time of the
	 * answer would say that there is no account. */
	const tried = (refusal: Refusal, kept: boolean) =>
		transaction(
			sql,
			Effect.gen(function* () {
				yield* sql`SAVEPOINT tried`;
				yield* row(refusal);
				yield* kept
					? sql`RELEASE SAVEPOINT tried`
					: sql`ROLLBACK TO SAVEPOINT tried`;
			}),
		);
	const write = async (refusal: Refusal) => {
		await (refusal.tried ? tried(refusal, true) : run(row(refusal)));
	};

	async function record(refusal: Refusal) {
		// The window for passwords holds these back. Any other that names a person
		// may have the name from the path.
		if (refusal.tried && refusal.subject.startsWith("user:"))
			return write(refusal);
		const { key, vague } = keyOf(refusal);
		const same = seen.get(key);
		if (same) {
			same.count++;
			if (same.subject !== refusal.subject) same.subject = STRANGER;
			if (same.reason !== refusal.reason) same.reason = "various";
			if (same.org !== refusal.org) same.org = undefined;
			// Both at once, as somebody with an account waits for the first one too.
			await Promise.all([same.first, refusal.tried && tried(refusal, false)]);
			return;
		}
		const since = Date.now();
		const one: Counted = {
			...refusal,
			vague,
			first: write(refusal),
			written: false,
			count: 0,
			since,
			until: since + WINDOW,
		};
		seen.set(key, one);
		try {
			await one.first;
			one.written = true;
		} catch (error) {
			// With all that waited for it, which are refused the same way.
			seen.delete(key);
			throw error;
		}
	}

	let stopped = false;
	/** One at a time: never more than one connection, and each lets go of the
	 * newest number before the next. */
	async function writeCounts(now: number) {
		for (const [key, one] of seen) {
			if (stopped) return;
			if (!one.written || one.until > now) continue;
			const { count } = one;
			// What comes while this is written is in the next one, and so is its time.
			const next = Date.now();
			if (count)
				try {
					await run(
						row(one, {
							repeated: count,
							since: new Date(one.since).toISOString(),
						}),
					);
				} catch {
					one.until = now + WINDOW;
					continue;
				}
			one.count -= count;
			one.since = next;
			one.until = now + WINDOW;
			// Unless there were more while it was written.
			if (!one.count) seen.delete(key);
		}
	}
	let busy = false;
	let sweeping = Promise.resolve();
	/** Writes the counts whose minute is over at `now`. */
	function sweep(now = Date.now()) {
		sweeping = sweeping.then(async () => {
			busy = true;
			await writeCounts(now);
			busy = false;
		});
		return sweeping;
	}
	const timer = setInterval(() => {
		if (!busy) void sweep();
	}, 1000);
	timer.unref();

	return {
		/** Resolves once it is written, or counted with one that is. */
		record: (refusal: Refusal) =>
			record(refusal).catch(() => {
				throw new Refused(503, "audit_unavailable");
			}),
		sweep,
		/** Writes what is left, as far as that goes in time. */
		async close() {
			clearInterval(timer);
			let late: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				sweep(Number.POSITIVE_INFINITY),
				new Promise((resolve) => {
					late = setTimeout(resolve, STOP_MILLIS);
				}),
			]);
			clearTimeout(late);
			stopped = true;
			const lost = [...seen.values()].reduce((n, one) => n + one.count, 0);
			if (lost) console.error(`Repeated refusals not recorded: ${lost}`);
		},
	};
}
