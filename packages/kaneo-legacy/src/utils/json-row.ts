import type { Context } from "hono";

/**
 * hono 4 serialized `c.json(undefined)` to a 200 with an empty
 * `application/json` body (`JSON.stringify(undefined)` is `undefined`, which
 * the Response constructor treats as "no body"); hono 5 throws
 * "Value is not JSON serializable" instead. The legacy wire contract — an
 * update or delete that touches no row answers 200 with an empty body, not
 * 404 or 500 — is pinned by kaneo-sql-3 (S15) and kaneo-sql-4 (P5), so the
 * hono 5 migration keeps it explicitly.
 */
export const jsonRow = <T>(c: Context, row: T | undefined): Response =>
	row === undefined
		? c.body("", 200, { "content-type": "application/json" })
		: c.json(row);
