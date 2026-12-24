import { Cause, Context, Effect, Exit, Metric } from "effect";

const liveConnections = Metric.gauge("stellarc_shape_live_connections");
const tailWait = Metric.histogram("stellarc_shape_tail_wait_seconds", {
	boundaries: Metric.exponentialBoundaries({
		start: 0.01,
		factor: 2,
		count: 13,
	}),
});
let activeLiveConnections = 0;

async function runEffect<A>(
	services: Context.Context<never>,
	effect: Effect.Effect<A, unknown>,
): Promise<A> {
	const exit = await Effect.runPromiseExitWith(services)(effect);
	if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
	return exit.value;
}

import type { Sql } from "postgres";
import { electricSchema, key, type ProbeRow } from "../../contracts/src/shape";
import { type ProbePayload, UpcasterRegistry } from "./upcasters";

/** Who is reading: the person, for the limits, and their sign-in, to which a
 * handle belongs. */
export type Reader = { readonly principal: string; readonly signIn: string };

// ADR 0021 §5.
const MAX_READS = 6;
/** More than the reads that can wait, so that waiting tabs never push each
 * other out in turns. */
const MAX_SNAPSHOTS = 8;
const MAX_BYTES = 64 * 1024 * 1024;
// What Bun 1.5 was measured to hold beside the text itself, rounded up.
const ROW_BYTES = 128;
const KNOWN_BYTES = 64;
const CURSOR_BYTES = 192;
// ponytail: an estimate. Text outside Latin-1 can take twice this; rows still
// being read from the database, and answers being sent, are not counted.
const text = (value: string | null | undefined) =>
	Buffer.byteLength(value ?? "");

export class ShapeEngine {
	afterProjectionRead?: () => Promise<void>;
	/** Reads under way per person, live ones counted apart: tabs that wait must
	 * not keep the next one from loading. */
	private reads = new Map<string, number>();
	/** Least recently used first. */
	private snapshots = new Map<
		string,
		{
			org: string;
			reader: Reader | undefined;
			bytes: number;
			rows: ProbeRow[];
			boundary: string;
			expires: number;
			cursors: Map<string, string>;
			/** Row ids known to exist at each issued tail cursor (internal form). */
			known: Map<string, Set<string>>;
		}
	>();
	constructor(
		private sql: Sql,
		private upcasters = new UpcasterRegistry(),
		private telemetry?: (entry: { org: string; log: string }) => void,
		private maxBytes = MAX_BYTES,
	) {}
	/** Makes room, and never at the cost of someone who holds less: whoever
	 * holds the most loses the one they used least recently. That client starts over. */
	private shed(reader: Reader | undefined) {
		// An expired one is never served again, so it goes first.
		for (const [handle, { expires }] of this.snapshots)
			if (expires < Date.now()) this.snapshots.delete(handle);
		const own = [...this.snapshots].filter(
			([, held]) => reader && held.reader?.principal === reader.principal,
		);
		for (const [handle] of own.slice(0, -MAX_SNAPSHOTS))
			this.snapshots.delete(handle);
		for (;;) {
			let total = 0;
			let most = 0;
			const people = new Map<string | undefined, number>();
			for (const { bytes, reader } of this.snapshots.values()) {
				total += bytes;
				const held = (people.get(reader?.principal) ?? 0) + bytes;
				people.set(reader?.principal, held);
				most = Math.max(most, held);
			}
			if (total <= this.maxBytes) return;
			for (const [handle, { reader }] of this.snapshots)
				if (people.get(reader?.principal) === most) {
					this.snapshots.delete(handle);
					break;
				}
		}
	}
	/** Live reads waiting per org, and the org's last event each was told of.
	 * One query asks for all of them. */
	private waiting = new Map<
		string,
		/** What wakes each read, and the handle it reads with. */
		{ seq?: string; wake: Map<() => void, string> }
	>();
	private watching = false;
	private async watch() {
		if (this.watching) return;
		this.watching = true;
		while (this.waiting.size) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			const orgs = [...this.waiting.keys()];
			if (!orgs.length) break;
			const seqs = await this
				.sql`SELECT org,seq::text FROM org_event_counter WHERE org = ANY(${orgs})`.then(
				(rows) => new Map(rows.map(({ org, seq }) => [org, seq])),
				() => undefined,
			);
			for (const [org, entry] of this.waiting) {
				// If the look failed, each read looks for itself: one org's
				// failure is not another's, and a lasting one is reported.
				const news = !seqs || (seqs.has(org) && seqs.get(org) !== entry.seq);
				if (seqs?.has(org)) entry.seq = seqs.get(org);
				for (const [wake, handle] of [...entry.wake])
					if (news || (this.snapshots.get(handle)?.expires ?? 0) < Date.now())
						wake();
			}
		}
		this.watching = false;
	}

	shapeEffect = Effect.fn("Sync.shape")(
		(org: string, url: URL, signal?: AbortSignal, reader?: Reader) => {
			const self = this;
			return Effect.gen(function* () {
				const log = url.searchParams.get("log");
				if (log === "full" || log === "changes_only") {
					yield* Effect.logInfo("shape request").pipe(
						Effect.annotateLogs("stellarc.shape.log", log),
					);
					self.telemetry?.({ org, log });
				}
				const services = yield* Effect.context<never>();
				const live = url.searchParams.get("live") === "true";
				const began = performance.now();
				const request = Effect.tryPromise({
					try: (fiberSignal) =>
						self.runShape(
							org,
							url,
							signal ? AbortSignal.any([signal, fiberSignal]) : fiberSignal,
							(pageUrl) =>
								runEffect(services, self.pageEffect(org, pageUrl, reader)),
							reader,
						),
					catch: (cause) => cause,
				});
				if (!live) return yield* request;
				return yield* Effect.acquireUseRelease(
					Effect.sync(() => ++activeLiveConnections).pipe(
						Effect.tap((count) => Metric.update(liveConnections, count)),
					),
					() => request,
					() =>
						Effect.gen(function* () {
							yield* Metric.update(liveConnections, --activeLiveConnections);
							yield* Metric.update(
								tailWait,
								(performance.now() - began) / 1000,
							);
						}),
				);
			});
		},
	);
	shape(
		org: string,
		url: URL,
		signal?: AbortSignal,
		reader?: Reader,
	): Promise<Response> {
		return runEffect(
			Context.empty(),
			this.shapeEffect(org, url, signal, reader),
		);
	}
	private pageEffect(org: string, url: URL, reader?: Reader) {
		const offset = url.searchParams.get("offset") ?? "-1";
		const held = this.snapshots.get(url.searchParams.get("handle") ?? "");
		// Another's handle is refused below; its position stays out of this
		// trace too.
		const snapshot =
			held?.org === org && held.reader?.signIn === reader?.signIn
				? held
				: undefined;
		const decoded = snapshot?.cursors.get(offset) ?? offset;
		const initial = decoded === "-1" || decoded.startsWith("s:");
		return Effect.fn(
			initial ? "stellarc.shape.snapshot" : "stellarc.shape.tail",
		)(() =>
			Effect.tryPromise({
				try: () => this.page(org, url, reader),
				catch: (cause) => cause,
			}).pipe(
				Effect.tap((response) =>
					Effect.gen(function* () {
						const messages =
							response.status === 200
								? yield* Effect.promise(() => response.clone().json())
								: [];
						yield* Effect.annotateCurrentSpan({
							"stellarc.shape.table": "sync_probe",
							"stellarc.shape.offset_from": initial
								? decoded
								: decoded.split("_")[0],
							"stellarc.shape.events_sent": (
								messages as Array<{ headers: { operation?: string } }>
							).filter((message) => message.headers.operation).length,
						});
					}),
				),
			),
		)();
	}
	private async runShape(
		org: string,
		url: URL,
		signal: AbortSignal | undefined,
		page: (pageUrl: URL) => Promise<Response>,
		reader: Reader | undefined,
	): Promise<Response> {
		if (!reader) return this.readShape(org, url, signal, page);
		const person = `${url.searchParams.get("live") === "true" ? "live" : "load"} ${reader.principal}`;
		const reads = this.reads.get(person) ?? 0;
		if (reads >= MAX_READS)
			return new Response(null, {
				status: 429,
				headers: { "retry-after": "1", "cache-control": "no-store" },
			});
		this.reads.set(person, reads + 1);
		try {
			return await this.readShape(org, url, signal, page);
		} finally {
			const left = (this.reads.get(person) ?? 1) - 1;
			if (left) this.reads.set(person, left);
			else this.reads.delete(person);
		}
	}
	private async readShape(
		org: string,
		url: URL,
		signal: AbortSignal | undefined,
		page: (pageUrl: URL) => Promise<Response>,
	): Promise<Response> {
		const q = url.searchParams;
		if (q.has("live") && !["true", "false"].includes(q.get("live") ?? ""))
			return new Response(null, { status: 400 });
		if (q.get("live") !== "true") return page(url);
		if (!q.get("handle") || !q.get("offset") || q.get("offset") === "-1")
			return new Response(null, { status: 400 });
		const deadline = Date.now() + 20000;
		const entry = this.waiting.get(org) ?? { wake: new Map() };
		this.waiting.set(org, entry);
		// Counted as waiting from before the first look, so that nothing
		// committed after it goes unnoticed.
		let news = false;
		let resume = () => {};
		const wake = () => {
			news = true;
			resume();
		};
		entry.wake.set(wake, q.get("handle") ?? "");
		void this.watch();
		try {
			while (true) {
				signal?.throwIfAborted();
				news = false;
				const response = await page(url);
				response.headers.set("electric-cursor", crypto.randomUUID());
				if (response.status !== 200) return response;
				const messages = (await response.clone().json()) as Array<{
					headers: { operation?: string };
				}>;
				if (
					messages.some((message) => message.headers.operation) ||
					response.headers.get("electric-offset") !== q.get("offset")
				)
					return response;
				if (!news)
					await new Promise<void>((resolve, reject) => {
						const finish = (settle: () => void) => () => {
							clearTimeout(timer);
							signal?.removeEventListener("abort", abort);
							settle();
						};
						const abort = finish(() =>
							reject(
								signal?.reason ?? new DOMException("Aborted", "AbortError"),
							),
						);
						resume = finish(resolve);
						const timer = setTimeout(resume, deadline - Date.now());
						signal?.addEventListener("abort", abort, { once: true });
						if (signal?.aborted) abort();
					});
				if (!news && Date.now() >= deadline)
					return new Response(null, { status: 204, headers: response.headers });
			}
		} finally {
			entry.wake.delete(wake);
			if (!entry.wake.size) this.waiting.delete(org);
		}
	}

	private async page(
		org: string,
		url: URL,
		reader?: Reader,
	): Promise<Response> {
		const q = url.searchParams;
		const allowed = new Set([
			"table",
			"offset",
			"handle",
			"live",
			"log",
			"cursor",
			"expired_handle",
			"cache-buster",
		]);
		if ([...q.keys()].some((k) => !allowed.has(k)))
			return new Response(null, { status: 400 });
		if (q.get("table") !== "sync_probe")
			return new Response(null, { status: 404 });
		if (q.has("log") && !["full", "changes_only"].includes(q.get("log") ?? ""))
			return new Response(null, { status: 400 });
		let offset = q.get("offset");
		if (!offset || (offset !== "-1" && !/^\d+_0$/.test(offset)))
			return new Response(null, { status: 400 });
		if (offset !== "-1" && !q.get("handle"))
			return new Response(null, { status: 400 });
		let handle = q.get("handle") ?? "";
		if (offset === "-1") {
			const snapshot = await this.sql.begin(
				"isolation level repeatable read",
				async (tx) => {
					const rows = await tx<
						ProbeRow[]
					>`SELECT org,id,value,last_seq::text FROM sync_probe WHERE org=${org} ORDER BY id`;
					await this.afterProjectionRead?.();
					const [counter] =
						await tx`SELECT seq::text FROM org_event_counter WHERE org=${org}`;
					return {
						org,
						reader,
						// With what following it takes at the least: a cursor per
						// page, and the ids for the first look at the tail. So one
						// that is let in never starts over for its size alone.
						bytes: rows.reduce(
							(sum, row) =>
								sum +
								ROW_BYTES +
								KNOWN_BYTES +
								text(row.org) +
								text(row.id) * 2 +
								text(row.value) +
								text(row.last_seq),
							CURSOR_BYTES * Math.max(1, Math.ceil(rows.length / 100)),
						),
						rows: [...rows],
						boundary: counter?.seq ?? "0",
						expires: Date.now() + 300000,
						cursors: new Map<string, string>(),
						known: new Map<string, Set<string>>(),
					};
				},
			);
			handle = crypto.randomUUID();
			this.snapshots.set(handle, snapshot);
		}
		const snapshot = this.snapshots.get(handle);
		const headers = new Headers({
			"content-type": "application/json",
			"electric-schema": JSON.stringify(electricSchema),
			"cache-control": "no-store",
			"electric-handle": handle,
		});
		const startOver = () =>
			Response.json([{ headers: { control: "must-refetch" } }], {
				status: 409,
				headers,
			});
		if (
			!snapshot ||
			snapshot.org !== org ||
			snapshot.reader?.signIn !== reader?.signIn ||
			snapshot.expires < Date.now()
		)
			return startOver();
		this.snapshots.delete(handle);
		this.snapshots.set(handle, snapshot);
		if (offset !== "-1") {
			const decoded = snapshot.cursors.get(offset);
			if (!decoded) return startOver();
			offset = decoded;
		}
		const messages: unknown[] = [];
		let next: string;
		let caughtUp = true;
		if (offset === "-1" || offset.startsWith("s:")) {
			const index = offset === "-1" ? 0 : Number(offset.slice(2));
			const rows = snapshot.rows.slice(index, index + 100);
			for (const row of rows)
				messages.push({
					key: key(org, row.id),
					value: row,
					headers: { operation: "insert", relation: ["public", "sync_probe"] },
				});
			next =
				index + 100 < snapshot.rows.length
					? `s:${index + 100}`
					: `${snapshot.boundary}_0`;
		} else {
			if (!/^\d+_0$/.test(offset)) return new Response(null, { status: 400 });
			const cursorSeq = offset.split("_")[0] ?? "0";
			// Row ids a client resuming at this cursor already holds: the
			// snapshot's rows for the boundary cursor, or the accumulated
			// post-page state recorded under a cursor an earlier tail page
			// issued. Cloned so a page is a pure function of its cursor —
			// replays stay byte-identical.
			// TODO(ADR 0007): this probe-fixture scheme stores one row-id
			// Set per issued tail cursor — O(rows × cursors) per snapshot,
			// bounded by the expiry and MAX_BYTES. Fine for the fixture;
			// the real engine needs a compact representation (e.g. one
			// shared set plus per-cursor deltas, or deriving known-ness
			// from the snapshot boundary instead of accumulating it).
			const known = new Set(
				snapshot.known.get(offset) ??
					Array.from(snapshot.rows, (row) => row.id),
			);
			const events = await this
				.sql`SELECT seq::text,txid::text,plugin_type,payload,schema_version FROM event WHERE org=${org} AND seq>${cursorSeq} ORDER BY seq LIMIT 101`;
			caughtUp = events.length <= 100;
			next = offset;
			for (const event of events.slice(0, 100)) {
				next = `${event.seq}_0`;
				if (
					!["foundation:probe-upserted", "foundation:probe-deleted"].includes(
						event.plugin_type,
					)
				)
					continue;
				let payload: ProbePayload;
				try {
					payload = this.upcasters.decode(
						event.plugin_type,
						event.schema_version,
						event.payload,
					);
				} catch {
					return Response.json(
						{ _tag: "Unavailable", message: "Unsupported event schema" },
						{ status: 503, headers: { "cache-control": "no-store" } },
					);
				}
				const deleted = event.plugin_type === "foundation:probe-deleted";
				// Electric-protocol clients (electric-db-collection >= 0.6)
				// drop `update` messages for rows they hold no baseline for,
				// so a first-appearance row must arrive as `insert`.
				const firstAppearance = !deleted && !known.has(payload.id);
				if (deleted) known.delete(payload.id);
				else known.add(payload.id);
				messages.push({
					key: key(org, payload.id),
					value: deleted
						? { org, id: payload.id }
						: { org, ...payload, last_seq: event.seq },
					headers: {
						operation: deleted
							? "delete"
							: firstAppearance
								? "insert"
								: "update",
						relation: ["public", "sync_probe"],
						txids: [Number(event.txid)],
					},
				});
			}
			// The issued cursor for this page carries the row set a client
			// holds after applying it, so the next tail page labels correctly.
			if (!snapshot.known.has(next) && next !== `${snapshot.boundary}_0`)
				for (const id of known) snapshot.bytes += KNOWN_BYTES + text(id);
			snapshot.known.set(next, known);
		}
		if (!next.startsWith("s:") && caughtUp) {
			messages.push({ headers: { control: "up-to-date" } });
			headers.set("electric-up-to-date", "true");
		}
		// Keep the client-compatible numeric wire syntax without exposing a sequence.
		// The immutable snapshot owns the issued token and its exact internal cursor.
		let token = [...snapshot.cursors].find(([, value]) => value === next)?.[0];
		if (!token) {
			token = `${BigInt(`0x${crypto.randomUUID().replaceAll("-", "")}`)}_0`;
			snapshot.cursors.set(token, next);
			if (!next.startsWith("s:") && next !== `${snapshot.boundary}_0`)
				snapshot.bytes += CURSOR_BYTES;
		}
		this.shed(reader);
		if (!this.snapshots.has(handle))
			return q.get("offset") !== "-1"
				? startOver()
				: // Told to start over, this one would do so forever. One that
					// can never fit must not be tried again at all.
					Response.json(
						{ _tag: "Unavailable", message: "Service unavailable" },
						{
							status: snapshot.bytes > this.maxBytes ? 413 : 503,
							headers: { "cache-control": "no-store" },
						},
					);
		headers.set("electric-offset", token);
		return Response.json(messages, { headers });
	}
}
