import { createHash } from "node:crypto";
import { Refused } from "./area";
import type { Sql } from "./db";

// What every route does the same way (README, *Adding a feature*). Called in the
// store's transaction, once it knows that the caller may ask: before that, an
// answer about the input is one for a stranger.

/** The most rows one answer has, and how many without a `limit`. */
const MAX_PAGE = 100;
const PAGE = 50;

/** Refuses a name nobody knows. It is said back to whoever sent it, unless it is
 * long: only there, as JSON, and never in an audit row (a 400 has none). */
const stranger = (reason: string, what: string, name: string) =>
	new Refused(400, reason, name.length <= 64 ? { [what]: name } : {});

/** A JSON body, when it has no field but these. */
export function known(
	body: Record<string, unknown>,
	fields: readonly string[],
): Record<string, unknown> {
	for (const field of Object.keys(body))
		if (!fields.includes(field))
			throw stranger("unknown_field", "field", field);
	return body;
}

/** The query of a read, when it has no parameter but these, each once at most. */
export function parameters<Name extends string>(
	query: URLSearchParams,
	names: readonly Name[],
): Partial<Record<Name, string>> {
	const found: Partial<Record<Name, string>> = {};
	for (const [sent, value] of query) {
		const name = names.find((name) => name === sent);
		if (!name || Object.hasOwn(found, name))
			throw stranger("unknown_parameter", "parameter", sent);
		found[name] = value;
	}
	return found;
}

/** The version of what is answered: another one whenever `value` is another. */
export const etag = (value: unknown) =>
	`"${createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32)}"`;

/** What a change says of the version it was made for, as it was sent. */
export type Preconditions = { match?: string; noneMatch?: string };
export const preconditions = (headers: Headers): Preconditions => ({
	match: headers.get("if-match") ?? undefined,
	noneMatch: headers.get("if-none-match") ?? undefined,
});

/** `If-Match` with a tag or `*` changes what is there, `If-None-Match: *` makes
 * what is not. One of them is needed, so that nobody overwrites what they have
 * not seen. This is input; `compare` it with the tag read after the lock. */
export function precondition({ match, noneMatch }: Preconditions) {
	const creates = noneMatch !== undefined;
	if (!creates && match === undefined)
		throw new Refused(428, "precondition_required");
	if (creates && (match !== undefined || noneMatch !== "*"))
		throw new Refused(400, "invalid_precondition");
	return {
		creates,
		/** Refuses unless this is the tag of what was asked for. It never is for
		 * whoever wants to make it: they sent no tag. */
		compare(tag: string) {
			if (match !== "*" && match !== tag)
				throw new Refused(412, "precondition_failed");
		},
	};
}

/** A cursor is the key of the last row that was answered. It is not signed: it
 * only says where to go on, and whoever makes one up sees what they may see
 * anyway, because every page asks for the caller's authority again. */
const cursorOf = (key: string) => Buffer.from(key).toString("base64url");
function keyOf(cursor: string) {
	const key = Buffer.from(cursor, "base64url").toString("utf8");
	// Exactly what cursorOf() makes, and nothing PostgreSQL takes for an error.
	if (!/^\P{Cc}{1,512}$/u.test(key) || cursorOf(key) !== cursor)
		throw new Refused(400, "invalid_cursor");
	return key;
}

/** One page of a list, from its `limit` and `after`. The list asks for `rows`
 * rows whose key is greater than `after`, in the order of that key. The key is
 * unique and never empty, and the database compares it as it sorts it: one
 * collation for both. `more` are the list's own parameters, handed back in `asked`
 * for it to check. */
export function page<Name extends string = never>(
	query: URLSearchParams,
	more: readonly Name[] = [],
) {
	const asked: Partial<Record<string, string>> = parameters(query, [
		"limit",
		"after",
		...more,
	]);
	const { limit = String(PAGE), after } = asked;
	if (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > MAX_PAGE)
		throw new Refused(400, "invalid_limit", { max: MAX_PAGE });
	const size = Number(limit);
	return {
		asked: asked as Partial<Record<Name, string>>,
		/** Comes before every key when there is no cursor. */
		after: after === undefined ? "" : keyOf(after),
		/** One more than are answered: whether there is a `next`. */
		rows: size + 1,
		/** The rows to answer, and the cursor to the ones after them. */
		cut<Row>(found: readonly Row[], key: (row: Row) => string) {
			const shown = found.slice(0, size);
			const last = shown.at(-1);
			return {
				shown,
				next: last && found.length > size ? cursorOf(key(last)) : null,
			};
		},
	};
}

/** The most characters that people are searched by. */
const MAX_SEARCH = 100;
/** What a list of people is searched for, or a refusal. Nothing finds everybody. */
export function searched(q = ""): string {
	// PostgreSQL takes a NUL for an error, and nobody has the others in a name.
	if ([...q].length > MAX_SEARCH || /\p{Cc}/u.test(q))
		throw new Refused(400, "invalid_search", { max: MAX_SEARCH });
	return q;
}
/** Whether that is part of the name or the address of `u`, a row of `"user"`, in any
 * case. Not LIKE: `%` and `_` stand for themselves. */
export const matches = (sql: Sql, q: string) =>
	q === ""
		? sql`true`
		: sql`(strpos(lower(u.name), lower(${q})) > 0 OR strpos(lower(u.email), lower(${q})) > 0)`;
