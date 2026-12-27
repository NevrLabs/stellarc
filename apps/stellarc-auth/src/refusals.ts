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
	/** Whether a row of it is there, and the one under way that others wait for. */
	written: boolean;
	first?: Promise<void>;
	/** How many are being recorded here: it is not forgotten meanwhile. */
	waiting: number;
	/** How many more there were, since when, and when that is written down, by a
	 * clock that nobody sets. */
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
 * the counts that are not written yet, never a first refusal: about a minute of
 * them, or more when writing them is slow or had failed. Two processes write twice
 * as many rows. What stands for all of a kind is not among the `MOST`: there is one
 * at most for each person or app there is, and kind. */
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
		const all = stringify([actor, kind]);
		if (seen.has(all)) return { key: all, vague: true };
		const held = [...seen.values()].filter((one) => !one.vague);
		const theirs = held.filter((one) => one.actor === actor);
		return held.length >= MOST ||
			(actor !== STRANGER && theirs.length >= MOST_OF_ONE)
			? { key: all, vague: true }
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
	 * answer would say that there is no account. `kept` is asked when the row is
	 * there. */
	const tried = (refusal: Refusal, kept: () => boolean) =>
		transaction(
			sql,
			Effect.gen(function* () {
				yield* sql`SAVEPOINT tried`;
				yield* row(refusal);
				yield* kept()
					? sql`RELEASE SAVEPOINT tried`
					: sql`ROLLBACK TO SAVEPOINT tried`;
			}),
		);
	const remember = (key: string, refusal: Refusal, vague: boolean) => {
		const one: Counted = {
			...refusal,
			vague,
			written: false,
			waiting: 0,
			count: 0,
			since: Date.now(),
			until: 0,
		};
		seen.set(key, one);
		return one;
	};
	/** Its first row is there: its minute begins, and the count is of what that row
	 * says. Whoever asked first may have failed, or be written later. */
	const begin = (one: Counted, { subject, reason, org }: Refusal) => {
		if (one.written) return;
		const until = performance.now() + WINDOW;
		Object.assign(one, { written: true, until, subject, reason, org });
	};

	async function record(refusal: Refusal) {
		// The window for passwords holds these back. Any other that names a person
		// may have the name from the path.
		if (refusal.tried && refusal.subject.startsWith("user:")) {
			await tried(refusal, () => true);
			return;
		}
		const { key, vague } = keyOf(refusal);
		const one = seen.get(key) ?? remember(key, refusal, vague);
		one.waiting++;
		try {
			let kept = false;
			if (refusal.tried) {
				// Never by another one's fate: somebody with an account does not wait
				// for it either. So of several at once more than one may be a row.
				await tried(refusal, () => {
					kept = !one.written;
					return kept;
				});
				if (kept) begin(one, refusal);
			} else if (!one.written) {
				kept = !one.first;
				one.first ??= run(row(refusal))
					.then(() => begin(one, refusal))
					.finally(() => {
						one.first = undefined;
					});
				await one.first;
			}
			if (kept) return;
			// Not before: what is not recorded is not counted.
			one.count++;
			if (one.subject !== refusal.subject) one.subject = STRANGER;
			if (one.reason !== refusal.reason) one.reason = "various";
			if (one.org !== refusal.org) one.org = undefined;
		} finally {
			one.waiting--;
			// Whoever fails leaves it to the others that are under way: it keeps its
			// place while any of them may still write it.
			if (!one.written && !one.waiting) seen.delete(key);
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
			if (!one.count && !one.waiting) seen.delete(key);
		}
	}
	let busy = false;
	let sweeping = Promise.resolve();
	/** Writes the counts whose minute is over at `now`. */
	function sweep(now = performance.now()) {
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

	/** Says how many counted ones have no row that is known of. */
	const warn = () => {
		const lost = [...seen.values()].reduce((n, one) => n + one.count, 0);
		if (lost) console.error(`Repeated refusals maybe not recorded: ${lost}`);
	};
	return {
		/** Resolves once it is written, or counted with one that is. */
		record: (refusal: Refusal) =>
			record(refusal).catch(() => {
				throw new Refused(503, "audit_unavailable");
			}),
		sweep,
		warn,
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
			warn();
		},
	};
}
