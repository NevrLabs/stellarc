import { Effect } from "effect";
import type { Area, Job } from "./area";
import { run, type Sql, transaction } from "./db";
import { instanceId } from "./instance";
import { bare } from "./rights";

/** How often it is looked which jobs are due. */
const ROUND = 60_000;
/** The most rows of one transaction.
 *
 * ponytail: 1,000 rows of the table, not those that go with them. A very heavy batch can outrun the
 * 3 s statement limit and is tried again at the same size; halve it after a 57014 if that is ever seen. */
const MOST = 1000;
/** Seconds. What is over is gone a day later, give or take this. */
const HOUR = 60 * 60;

/** Deletes the rows of a table a day after their time: until then a late request is told
 * that it is over, not that there never was one. A row that somebody holds is left for
 * the next time, not waited for. */
const expired = (
	table: string,
	[ends, ...others]: readonly [string, ...string[]],
): Job => ({
	every: HOUR,
	run: (sql, most) => {
		// 24 hours, not `1 day`: on a timestamptz that is a calendar day in the connection's
		// zone, 23 hours at a spring-forward.
		const over = (column: string) =>
			sql`${sql(column)} < now() - interval '24 hours'`;
		const all = [
			over(ends),
			...others.map(
				(column) => sql`(${sql(column)} IS NULL OR ${over(column)})`,
			),
		];
		return Effect.map(
			sql`
				DELETE FROM ${sql(table)} WHERE ctid = ANY(ARRAY(
					SELECT ctid FROM ${sql(table)} WHERE ${sql.and(all)}
					LIMIT ${most} FOR UPDATE SKIP LOCKED))
				RETURNING 1`,
			(gone) => gone.length,
		);
	},
});

/** Every job of the areas, by name. Refuses two of one name: the lock is by name, so
 * they would keep each other out, and the log could not tell them apart. */
export function jobsOf(areas: readonly Area[]) {
	const jobs = new Map<string, Job>();
	const add = (name: string, job: Job) => {
		if (jobs.has(name)) throw new Error(`two_jobs: ${name}`);
		jobs.set(name, job);
	};
	for (const area of areas) {
		for (const [table, columns] of Object.entries(area.expires ?? {}))
			if (columns !== "keep")
				add(`expired:${bare(table)}`, expired(bare(table), columns));
		for (const [name, job] of Object.entries(area.jobs ?? {})) add(name, job);
	}
	return jobs;
}

/** Refuses a table with an expiry that no area speaks for: its rows would stay for ever
 * and nobody would have said so. And a declaration of a column that is not there, whose
 * job would fail every time. */
export async function assertExpiries(sql: Sql, areas: readonly Area[]) {
	const said = areas
		.flatMap((area) => Object.entries(area.expires ?? {}))
		.map(([table, columns]) => [bare(table), columns] as const);
	const declared = new Map(said);
	// One area's `keep` must not be undone by another one.
	const twice = said.filter(([table], i) =>
		said.slice(0, i).some(([other]) => other === table),
	);
	if (twice.length)
		throw new Error(
			`two_expiries: ${twice.map(([table]) => table).join(", ")}`,
		);
	// An extension's tables are its own. Every other one is in some `restore` (`rights.ts`).
	const tables = areas.flatMap((area) => Object.keys(area.restore)).map(bare);
	const found = await run(sql<{ table: string; column: string }>`
		SELECT c.relname::text AS "table", a.attname::text AS "column"
		FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
		WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(${tables}::text[])
		ORDER BY 1, 2`);
	const undeclared = found.filter(({ table, column }) => {
		const columns = declared.get(table);
		return (
			/expir/i.test(column) && columns !== "keep" && !columns?.includes(column)
		);
	});
	if (undeclared.length)
		throw new Error(
			`undeclared_expiry: ${undeclared.map(({ table, column }) => `${table}.${column}`).join(", ")}. Say in an area's \`expires\` whether its rows go`,
		);
	for (const [table, columns] of declared)
		for (const column of columns === "keep" ? [] : columns)
			if (!found.some((one) => one.table === table && one.column === column))
				throw new Error(`unknown_expiry: ${table}.${column}`);
}

/** Runs the jobs of one started issuer, one after the other, so that it never takes more
 * than one of the connections that decisions need.
 *
 * ponytail: a timer in the process. A host without long-lived processes calls `runOnce`
 * from its own schedule, and `every` counts for nothing there. */
export function jobRunner(sql: Sql, jobs: ReadonlyMap<string, Job>) {
	/** By a clock that nobody sets. Per process: two of them do an hourly job twice an
	 * hour, and the second finds nothing left. */
	const next = new Map<string, number>();
	let stopped = false;

	/** One transaction. How many rows, or none when another process is at it. */
	const piece = (name: string, job: Job) =>
		transaction(
			sql,
			Effect.gen(function* () {
				// Well under the second after which PostgreSQL looks for a deadlock: of a job
				// and a request that wait for each other, the job gives way.
				yield* sql`SET LOCAL lock_timeout = '200ms'`;
				// Nothing of a database that was restored under this service is touched.
				yield* instanceId(sql);
				const [lock] = yield* sql<{ mine: boolean }>`
					SELECT pg_try_advisory_xact_lock(hashtextextended(${`stellarc-auth:job:${name}`}, 0)) AS mine`;
				return lock.mine ? yield* job.run(sql, MOST) : 0;
			}),
		);

	async function round(isDue: (name: string) => boolean) {
		const done: Record<string, number> = {};
		for (const [name, job] of jobs) {
			if (stopped) break;
			if (!isDue(name)) continue;
			const began = performance.now();
			let rows = 0;
			try {
				let some: number;
				do {
					some = await piece(name, job);
					rows += some;
				} while (some >= MOST && !stopped);
				next.set(name, began + job.every * 1000);
			} catch (error) {
				// Due at once, so the next round tries again, also when it was asked for before
				// its time.
				next.delete(name);
				// A SQLSTATE or the kind of error, never the error's own words: they may hold
				// what is in the rows. Whatever it was, the next job goes on.
				const { code } = (error ?? {}) as { code?: unknown };
				const what =
					typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
						? code
						: error instanceof Error
							? error.name
							: "unknown";
				console.error(`Job ${name} failed: ${what}`);
			}
			if (rows) done[name] = rows;
		}
		const counts = Object.entries(done).map(([name, n]) => `${name} ${n}`);
		if (counts.length) console.log(`Jobs, rows done: ${counts.join(", ")}`);
		return done;
	}

	let waiting = 0;
	let last: Promise<unknown> = Promise.resolve();
	/** One round at a time. It never rejects. */
	function begin(isDue: (name: string) => boolean) {
		waiting++;
		const mine = last
			// A round that rejected for a reason nobody thought of poisons no later one.
			.catch(() => undefined)
			.then(() => round(isDue))
			.catch((): Record<string, number> => {
				console.error("Job round failed: unknown");
				return {};
			})
			.finally(() => {
				waiting--;
			});
		last = mine;
		return mine;
	}
	const timer = setInterval(() => {
		// A timer may be a little early.
		const now = performance.now() + 1000;
		// Nobody but a check waits for it.
		return waiting ? undefined : begin((name) => (next.get(name) ?? 0) <= now);
	}, ROUND);
	timer.unref();

	return {
		/** Every job now, due or not: how many rows each did, without those that did none. */
		runOnce: () => begin(() => true),
		/** Resolves when the transaction under way is over. No other begins. */
		async stop() {
			stopped = true;
			clearInterval(timer);
			await last;
		},
	};
}
