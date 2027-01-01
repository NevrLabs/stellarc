import { createHash } from "node:crypto";
import { ByteSize, Cause, Effect, Layer } from "effect";
import {
	HttpRouter,
	HttpServerError,
	HttpServerRequest,
	HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import type postgres from "postgres";
import type { Fragment, Sql, TransactionSql } from "postgres";
import { appendEvents, runTxn } from "../../../packages/agents/src/store";
import {
	BadRequest,
	type Board,
	Changed,
	type Comment,
	Conflict,
	Forbidden,
	type Label,
	Looker,
	NotFound,
	OtherPerson,
	PAGE,
	Person,
	PRINCIPAL_HEADER,
	PrincipalsAccess,
	type Status,
	type Ticket,
	TooLarge,
	TrackerAccess,
	TrackerApi,
	type View,
} from "../../../packages/contracts/src/tracker";
import { parseActorRef } from "../../../packages/core-auth/src/identity";
import type { Authorize, Principals } from "../../../packages/domain/src/authz";
import { safeTxid } from "../../../packages/domain/src/index";
import { errorResponse, refusal, refused } from "./errors";

/** The handlers of the tracker's data API (`packages/contracts/src/tracker.ts`).
 *
 * Who may do what is the org's to say, not a board's: `tickets:read` and
 * `tickets:write` hold for every board of the org. The `grant` table of 0008 is
 * not asked. Who the people are is Stellarc Auth's to say, and is not stored. */

/** Of its events: `tracker:ticket-moved`. */
const NAMESPACE = "tracker";
/** Room for the longest text in any script, and its JSON. */
const MAX_BODY = ByteSize.kibibytes(512);
/** What a new board starts with. */
const STATUSES = ["Backlog", "To do", "In progress", "In review", "Done"];

/** What went wrong, as one of the errors a client may see. */
const reason = (error: unknown) => {
	if (HttpApiError.HttpApiSchemaError.is(error))
		return ["Params", "Query", "Payload"].includes(error.kind)
			? new BadRequest({ message: error.cause.message.slice(0, 500) })
			: error;
	if (
		HttpServerError.isHttpServerError(error) &&
		error.reason._tag === "RequestParseError"
	)
		return error.reason.reason === "BodyTooLarge"
			? new TooLarge({ message: "Request body too large" })
			: new BadRequest({ message: "Unreadable request body" });
	const { code, constraint_name: constraint } = (error ??
		{}) as Partial<postgres.PostgresError>;
	return code === "23505" && constraint?.endsWith("_name_key")
		? new Conflict({ message: "That name is taken" })
		: error;
};

type Named = { readonly name: string; readonly path: string };
/** Around every endpoint: what goes wrong in it becomes one of our errors. */
const guarded = <E, R>(
	{ name: endpoint, path }: Named,
	work: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
	Effect.annotateCurrentSpan("http.route", path).pipe(
		Effect.andThen(work),
		Effect.catchCause((cause) => {
			const error = Cause.squash(cause);
			const response = errorResponse(reason(error));
			if (response.status !== 500) return Effect.succeed(response);
			// Not its message: a driver's may quote what somebody wrote.
			const { name, code } = (error ?? {}) as {
				name?: string;
				code?: string;
			};
			return Effect.as(
				Effect.logError("tracker request failed", { endpoint, name, code }),
				response,
			);
		}),
	);
/** Refuses a request that is meant to come from somebody else than it does. */
const mistaken = (
	headers: Readonly<Record<string, string | undefined>>,
	person: string,
) => {
	const meant = headers[PRINCIPAL_HEADER];
	return meant !== undefined && meant !== person
		? errorResponse(new OtherPerson({ message: "Somebody else is signed in" }))
		: undefined;
};
/** An answer as it goes to this person. */
const answerTo = (
	person: string,
	response: HttpServerResponse.HttpServerResponse,
) =>
	response.status === 415
		? errorResponse(new BadRequest({ message: "Expected JSON" }))
		: HttpServerResponse.setHeaders(response, {
				// Only a file says otherwise.
				"cache-control": response.headers["cache-control"] ?? "no-store",
				[PRINCIPAL_HEADER]: person,
			});

const access = (authorize: Authorize) =>
	Layer.succeed(TrackerAccess, (answer, { endpoint }) =>
		guarded(
			endpoint,
			Effect.gen(function* () {
				const { headers } = yield* HttpServerRequest.HttpServerRequest;
				const { params } = yield* HttpRouter.RouteContext;
				const decision = yield* Effect.promise(async (signal) =>
					authorize(
						params.org ?? "",
						headers,
						endpoint.method === "GET" ? "tickets:read" : "tickets:write",
						signal,
					),
				);
				// "ok" names nobody, and every row here is somebody's.
				if (typeof decision === "string")
					return refused(decision === "ok" ? "forbidden" : decision);
				const { principal } = decision;
				return (
					mistaken(headers, principal) ??
					answerTo(
						principal,
						yield* answer.pipe(
							Effect.provideService(Person, principal),
							Effect.provideService(HttpServerRequest.MaxBodySize, MAX_BODY),
						),
					)
				);
			}),
		),
	);

/** Boards, tickets and comments hold a person's id as a sign-in gives it, without
 * a kind: `created_by` and `assignee_principal_id`, and what an import found on its
 * map. Stellarc Auth names them by ref, `user:<id>`, and agents, whom a ticket
 * can't hold, `agent:<id>`. These two lines are where one becomes the other. What
 * else an import left, such as `kaneo:unknown`, is no ref and nobody's. */
const AGENT = "agent:";
const toRef = (id: string) => (id.startsWith(AGENT) ? id : `user:${id}`);
const fromRef = (ref: string) => ref.replace(/^user:/, "");
/** A ref of nobody, for when none of the ids is one: whether they may ask at all
 * is Stellarc Auth's to say, so it is asked all the same. */
const NOBODY = "node:none";

const principalsAccess = (principals: Principals) =>
	Layer.succeed(PrincipalsAccess, (answer, { endpoint }) =>
		guarded(
			endpoint,
			Effect.gen(function* () {
				const { headers } = yield* HttpServerRequest.HttpServerRequest;
				const by = principals(headers);
				if (typeof by === "string") return refused(by);
				const other = mistaken(headers, by.principal);
				if (other) return other;
				const ask: typeof Looker.Service = async (
					org,
					{ ids, cursor },
					signal,
				) => {
					const refs = ids?.map(toRef).filter((ref) => parseActorRef(ref));
					const found = await by.ask(
						org,
						refs ? { ids: refs.length ? refs : [NOBODY] } : { after: cursor },
						signal,
					);
					if (found === "invalid_cursor")
						throw new BadRequest({
							message: "That cursor is no good any more",
						});
					if (typeof found === "string") throw refusal(found);
					return {
						principals: found.principals.map(({ id, name, image, active }) => ({
							id: fromRef(id),
							name,
							picture: image,
							active,
						})),
						next: found.next,
					};
				};
				return answerTo(
					by.principal,
					yield* answer.pipe(
						Effect.provideService(Looker, ask),
						Effect.provideService(HttpServerRequest.MaxBodySize, MAX_BODY),
					),
				);
			}),
		),
	);

type Db = postgres.ISql;
type Row = Record<string, string | null>;

/** The one look at an id that somebody sent: it counts only in the org that the
 * request was admitted to, and any other is not found. A read that goes on from
 * there asks for the org again: an import may move the id to another meanwhile. */
const find = async (
	db: Db,
	table: "board" | "status" | "ticket" | "label" | "comment" | "board_view",
	org: string,
	id: string,
): Promise<Row> => {
	const [row] = await db<
		Row[]
	>`SELECT * FROM ${db(table)} WHERE org_id = ${org} AND id = ${id}`;
	if (!row) throw new NotFound({ message: "Not found" });
	return row;
};

const boards = (db: Db, where: Fragment) => db<(typeof Board.Type)[]>`
	SELECT id, name, description, ticket_key AS prefix, position,
		created_by AS "createdBy", created_at AS "createdAt",
		updated_at AS "updatedAt", archived_at AS "archivedAt"
	FROM board WHERE ${where} ORDER BY position, id`;
const statuses = (db: Db, where: Fragment) => db<(typeof Status.Type)[]>`
	SELECT id, board_id AS "boardId", name, color, position, finished
	FROM status WHERE ${where} ORDER BY position, id`;
const tickets = (db: Db, where: Fragment, limit = 1) => db<
	(typeof Ticket.Type)[]
>`
	SELECT id, board_id AS "boardId", status_id AS "statusId", key AS prefix,
		number, title, description, priority,
		assignee_principal_id AS "assigneeId", start_date::text AS "startDate",
		due_date::text AS "dueDate", position,
		ARRAY(SELECT label_id FROM ticket_label WHERE ticket_id = ticket.id
			ORDER BY label_id) AS "labelIds",
		created_by AS "createdBy", created_at AS "createdAt",
		updated_at AS "updatedAt", archived_at AS "archivedAt"
	FROM ticket WHERE ${where} ORDER BY id LIMIT ${limit}`;
const labels = (db: Db, where: Fragment) => db<(typeof Label.Type)[]>`
	SELECT id, name, color, created_by AS "createdBy", created_at AS "createdAt"
	FROM label WHERE ${where} ORDER BY name, id`;
const comments = (db: Db, where: Fragment, limit = 1) => db<
	(typeof Comment.Type)[]
>`
	SELECT id, ticket_id AS "ticketId", body, created_by AS "createdBy",
		created_at AS "createdAt", updated_at AS "updatedAt"
	FROM comment WHERE ${where} ORDER BY id LIMIT ${limit}`;
const views = (db: Db, where: Fragment) => db<(typeof View.Type)[]>`
	SELECT id, board_id AS "boardId", name, kind, filters, display,
		created_by AS "createdBy", created_at AS "createdAt",
		updated_at AS "updatedAt"
	FROM board_view WHERE ${where} ORDER BY created_at, id`;

/** Up to a page of rows, from one more than that. */
const paged = <A extends { readonly id: string }>(rows: readonly A[]) => ({
	page: rows.slice(0, PAGE),
	next: rows.length > PAGE ? rows[PAGE - 1].id : null,
});

/** Sets the fields that were given; `undefined` was not. */
const update = async (
	db: Db,
	table: string,
	id: string,
	fields: Record<string, unknown>,
) => {
	const given = Object.fromEntries(
		Object.entries(fields).filter(([, value]) => value !== undefined),
	);
	if (Object.keys(given).length)
		await db`UPDATE ${db(table)} SET ${db(given as Row)} WHERE id = ${id}`;
};
/** After every change. `updated_at` is the version, too: never the same twice,
 * even in one millisecond, which is all that a client gets to see. */
const touch = (
	db: Db,
	table: "board" | "ticket" | "comment" | "board_view",
	id: string,
) =>
	db`UPDATE ${db(table)} SET updated_at =
		greatest(now(), updated_at + interval '1 millisecond') WHERE id = ${id}`;
/** Refuses a change that was made from another version than the row's. */
const expect = ({ updated_at: at }: Row, version?: Date) => {
	if (version && version.getTime() !== new Date(at ?? 0).getTime())
		throw new Changed({ message: "It was changed meanwhile" });
};

/** Puts `id` at an index among its siblings, which come in their order.
 * ponytail: numbers the whole list again, so a move costs what its column
 * holds. Leave gaps between the numbers when a column has tens of thousands. */
const place = async (
	db: Db,
	table: string,
	siblings: readonly { readonly id: string }[],
	id: string,
	index: number,
) => {
	const order = siblings.map((row) => row.id).filter((other) => other !== id);
	order.splice(index, 0, id);
	await db`
		UPDATE ${db(table)} AS t SET position = o.place - 1
		FROM unnest(${order}::text[]) WITH ORDINALITY AS o(id, place)
		WHERE t.id = o.id AND t.position <> o.place - 1`;
};

const statusOf = async (tx: Db, org: string, board: string, id: string) => {
	const status = await find(tx, "status", org, id);
	if (status.board_id !== board)
		throw new BadRequest({ message: "That status is of another board" });
};
/** Days as `yyyy-mm-dd` compare as text. */
const inOrder = (start: string | null, due: string | null) => {
	if (start && due && due < start)
		throw new BadRequest({ message: "dueDate is before startDate" });
};

/** The pictures that a browser may show by itself, and how their bytes begin, in
 * hex. What the file is called, and what it is said to be, count for nothing. */
const PICTURES = Object.entries({
	"image/png": /^89504e470d0a1a0a/,
	"image/jpeg": /^ffd8ff/,
	"image/gif": /^474946383[79]61/,
	"image/webp": /^52494646.{8}57454250/,
	"image/avif": /^.{8}6674797061766966/,
});
/** With a name that somebody typed: neither may it end the header or a part of
 * it, nor make a file look like another kind (by turning the direction of the
 * writing), nor name a directory. The end of a long one stays, for its kind. */
const disposition = (how: "inline" | "attachment", typed: string) => {
	// Through bytes, which half of a character does not survive.
	const name = Buffer.from(typed.slice(-200))
		.toString()
		.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069/\\]/gu, "_")
		.trim();
	const plain = name.replace(/[^ -~]|["%]/g, "_") || "file";
	const coded = encodeURIComponent(name || "file").replace(
		/['()*]/g,
		(sign) => `%${sign.charCodeAt(0).toString(16)}`,
	);
	return `${how}; filename="${plain}"; filename*=UTF-8''${coded}`;
};
/** A file of somebody's, so that nothing in it can run here. Everything that is
 * no picture is a download. */
const fileResponse = (name: string, bytes: Buffer, known = "") => {
	const start = bytes.subarray(0, 16).toString("hex");
	const picture = PICTURES.find(([, begins]) => begins.test(start))?.[0];
	const etag = `"${createHash("sha256").update(bytes).digest("base64url")}"`;
	const headers = {
		// A browser may keep it, and asks each time whether it still may show it.
		"cache-control": "private, no-cache",
		etag,
		"content-disposition": disposition(picture ? "inline" : "attachment", name),
		"x-content-type-options": "nosniff",
		"content-security-policy":
			"default-src 'none'; frame-ancestors 'none'; sandbox",
	};
	return known === "*" || known.includes(etag)
		? HttpServerResponse.empty({ status: 304, headers })
		: HttpServerResponse.uint8Array(bytes, {
				contentType: picture ?? "application/octet-stream",
				headers,
			});
};

export const trackerRoutes = (
	sql: Sql,
	authorize: Authorize,
	principals: Principals,
) => {
	const read = <A>(work: () => Promise<A>) => Effect.promise(work);
	/** One write: one transaction, with its event in it.
	 *
	 * It takes the org's event counter first, which every write needs in the
	 * end. So the writes of one org go one after the other, and none sees
	 * another's half-made order or waits for it in a ring.
	 * ponytail: one lock per org. Lock the board instead if an org's writes ever
	 * wait for each other noticeably. */
	const change = <A extends Record<string, unknown>>(
		org: string,
		type: string,
		work: (tx: TransactionSql, person: string) => Promise<A>,
	) =>
		Effect.flatMap(Person, (person) =>
			Effect.promise(() =>
				runTxn(sql, `tracker.${type}`, async (tx) => {
					await tx`INSERT INTO org_event_counter(org) VALUES (${org}) ON CONFLICT DO NOTHING`;
					await tx`SELECT 1 FROM org_event_counter WHERE org = ${org} FOR UPDATE`;
					const result = await work(tx, person);
					await appendEvents(
						tx,
						org,
						person,
						[{ type, payload: { ...result } }],
						NAMESPACE,
					);
					const [{ txid }] =
						await tx`SELECT pg_current_xact_id()::text AS txid`;
					return { ...result, txid: safeTxid(txid) };
				}),
			),
		);

	const board = async (db: Db, id: string) => {
		const [row] = await boards(db, db`id = ${id}`);
		return { board: row };
	};
	const status = async (db: Db, id: string) => {
		const [row] = await statuses(db, db`id = ${id}`);
		return { status: row };
	};
	const ticket = async (db: Db, id: string) => {
		const [row] = await tickets(db, db`id = ${id}`);
		return { ticket: row };
	};
	const label = async (db: Db, id: string) => {
		const [row] = await labels(db, db`id = ${id}`);
		return { label: row };
	};
	const comment = async (db: Db, id: string) => {
		const [row] = await comments(db, db`id = ${id}`);
		return { comment: row };
	};
	const view = async (db: Db, id: string) => {
		const [row] = await views(db, db`id = ${id}`);
		return { view: row };
	};
	/** A comment, for the one who wrote it. */
	const own = async (tx: Db, org: string, id: string, person: string) => {
		const row = await find(tx, "comment", org, id);
		if (row.created_by !== person)
			throw new Forbidden({ message: "Access denied" });
		return row;
	};

	const Boards = HttpApiBuilder.group(TrackerApi, "boards", (handlers) =>
		handlers
			.handle("list", ({ params: { org } }) =>
				read(async () => ({
					boards: await boards(sql, sql`org_id = ${org}`),
				})),
			)
			.handle("create", ({ params: { org }, payload }) =>
				change(org, "board-created", async (tx, person) => {
					const id = crypto.randomUUID();
					await tx`
						INSERT INTO board(id, org_id, name, description, ticket_key, position, created_by)
						SELECT ${id}, ${org}, ${payload.name}, ${payload.description ?? ""},
							${payload.prefix}, coalesce(max(position) + 1, 0), ${person}
						FROM board WHERE org_id = ${org}`;
					await tx`INSERT INTO status ${tx(
						STATUSES.map((name, position) => ({
							id: crypto.randomUUID(),
							org_id: org,
							board_id: id,
							name,
							position,
							finished: name === "Done",
						})),
					)}`;
					return {
						...(await board(tx, id)),
						statuses: await statuses(tx, tx`board_id = ${id}`),
					};
				}),
			)
			.handle("update", ({ params: { org, board: id }, payload }) =>
				change(org, "board-updated", async (tx) => {
					const before = await find(tx, "board", org, id);
					const { name, description, archived } = payload;
					// Back from the archive, others may have its place by now.
					const position =
						payload.position ??
						(before.archived_at && archived === false
							? Number(before.position)
							: undefined);
					await update(tx, "board", id, { name, description });
					if (archived !== undefined)
						await tx`
							UPDATE board SET archived_at = ${archived ? tx`coalesce(archived_at, now())` : null}
							WHERE id = ${id}`;
					if (position !== undefined)
						await place(
							tx,
							"board",
							await boards(tx, tx`org_id = ${org} AND archived_at IS NULL`),
							id,
							position,
						);
					await touch(tx, "board", id);
					return board(tx, id);
				}),
			),
	);

	const Statuses = HttpApiBuilder.group(TrackerApi, "statuses", (handlers) =>
		handlers
			.handle("list", ({ params: { org, board: of } }) =>
				read(async () => {
					await find(sql, "board", org, of);
					return {
						statuses: await statuses(
							sql,
							sql`org_id = ${org} AND board_id = ${of}`,
						),
					};
				}),
			)
			.handle("create", ({ params: { org, board: of }, payload }) =>
				change(org, "status-created", async (tx) => {
					await find(tx, "board", org, of);
					const id = crypto.randomUUID();
					await tx`
						INSERT INTO status(id, org_id, board_id, name, color, finished, position)
						SELECT ${id}, ${org}, ${of}, ${payload.name}, ${payload.color ?? null},
							${payload.finished ?? false}, coalesce(max(position) + 1, 0)
						FROM status WHERE board_id = ${of}`;
					return status(tx, id);
				}),
			)
			.handle("update", ({ params: { org, status: id }, payload }) =>
				change(org, "status-updated", async (tx) => {
					const { board_id: of } = await find(tx, "status", org, id);
					const { name, color, position, finished } = payload;
					await update(tx, "status", id, { name, color, finished });
					if (position !== undefined)
						await place(
							tx,
							"status",
							await statuses(tx, tx`board_id = ${of}`),
							id,
							position,
						);
					return status(tx, id);
				}),
			)
			.handle("delete", ({ params: { org, status: id } }) =>
				change(org, "status-deleted", async (tx) => {
					await find(tx, "status", org, id);
					// True when it has archived ones only, null when it has none.
					const [{ archived }] = await tx`
						SELECT bool_and(archived_at IS NOT NULL) AS archived
						FROM ticket WHERE status_id = ${id}`;
					if (archived !== null)
						throw new Conflict({
							message: archived
								? "Archived tickets are in that status"
								: "Tickets are in that status",
						});
					await tx`DELETE FROM status WHERE id = ${id}`;
					return { id };
				}),
			),
	);

	const Tickets = HttpApiBuilder.group(TrackerApi, "tickets", (handlers) =>
		handlers
			.handle("list", ({ params: { org, board: of }, query }) =>
				read(async () => {
					await find(sql, "board", org, of);
					const { page, next } = paged(
						await tickets(
							sql,
							sql`org_id = ${org} AND board_id = ${of} AND archived_at IS NULL AND id > ${query.cursor ?? ""}`,
							PAGE + 1,
						),
					);
					return { tickets: page, next };
				}),
			)
			.handle("get", ({ params: { org, ticket: id } }) =>
				read(async () => {
					const [row] = await tickets(sql, sql`org_id = ${org} AND id = ${id}`);
					if (!row) throw new NotFound({ message: "Not found" });
					return { ticket: row };
				}),
			)
			.handle("create", ({ params: { org, board: of }, payload }) =>
				change(org, "ticket-created", async (tx, person) => {
					const { ticket_key: key } = await find(tx, "board", org, of);
					await statusOf(tx, org, of, payload.statusId);
					const { startDate = null, dueDate = null } = payload;
					inOrder(startDate, dueDate);
					// Past what an import brought, too.
					const [{ last: number }] = await tx`
						INSERT INTO ticket_number AS n (org_id, key, last)
						SELECT ${org}, ${key}, coalesce(max(number), 0) + 1
						FROM ticket WHERE org_id = ${org} AND key = ${key}
						ON CONFLICT (org_id, key)
							DO UPDATE SET last = greatest(n.last + 1, excluded.last)
						RETURNING last`;
					const [{ position }] = await tx`
						SELECT coalesce(max(position) + 1, 0) AS position
						FROM ticket
						WHERE status_id = ${payload.statusId} AND archived_at IS NULL`;
					const id = crypto.randomUUID();
					await tx`INSERT INTO ticket ${tx({
						id,
						org_id: org,
						board_id: of,
						status_id: payload.statusId,
						key,
						number,
						title: payload.title,
						description: payload.description ?? "",
						priority: payload.priority ?? "none",
						assignee_principal_id: payload.assigneeId ?? null,
						start_date: startDate,
						due_date: dueDate,
						position,
						created_by: person,
					})}`;
					return ticket(tx, id);
				}),
			)
			.handle("update", ({ params: { org, ticket: id }, payload }) =>
				change(org, "ticket-updated", async (tx) => {
					expect(await find(tx, "ticket", org, id), payload.ifVersion);
					const { ticket: before } = await ticket(tx, id);
					const { startDate, dueDate } = { ...before, ...payload };
					inOrder(startDate, dueDate);
					await update(tx, "ticket", id, {
						title: payload.title,
						description: payload.description,
						priority: payload.priority,
						assignee_principal_id: payload.assigneeId,
						start_date: payload.startDate,
						due_date: payload.dueDate,
					});
					await touch(tx, "ticket", id);
					return ticket(tx, id);
				}),
			)
			.handle("move", ({ params: { org, ticket: id }, payload }) =>
				change(org, "ticket-moved", async (tx) => {
					const { board_id: of, archived_at: archived } = await find(
						tx,
						"ticket",
						org,
						id,
					);
					await statusOf(tx, org, of ?? "", payload.statusId);
					await update(tx, "ticket", id, { status_id: payload.statusId });
					// An archived one gets the status, and has no place in its order.
					if (!archived)
						await place(
							tx,
							"ticket",
							await tx<{ id: string }[]>`
								SELECT id FROM ticket
								WHERE status_id = ${payload.statusId} AND archived_at IS NULL
								ORDER BY position, id`,
							id,
							payload.position,
						);
					await touch(tx, "ticket", id);
					return ticket(tx, id);
				}),
			)
			.handle("delete", ({ params: { org, ticket: id } }) =>
				change(org, "ticket-deleted", async (tx) => {
					await find(tx, "ticket", org, id);
					// An import does not count its numbers, so this may be the highest.
					await tx`
						INSERT INTO ticket_number AS n (org_id, key, last)
						SELECT org_id, key, number FROM ticket WHERE id = ${id}
						ON CONFLICT (org_id, key)
							DO UPDATE SET last = greatest(n.last, excluded.last)`;
					await tx`DELETE FROM ticket WHERE id = ${id}`;
					return { id };
				}),
			)
			.handle("addLabel", ({ params: { org, ticket: id, label: put } }) =>
				change(org, "ticket-label-added", async (tx) => {
					await find(tx, "ticket", org, id);
					await find(tx, "label", org, put);
					await tx`
						INSERT INTO ticket_label(org_id, ticket_id, label_id)
						VALUES (${org}, ${id}, ${put}) ON CONFLICT DO NOTHING`;
					await touch(tx, "ticket", id);
					return ticket(tx, id);
				}),
			)
			.handle("removeLabel", ({ params: { org, ticket: id, label: put } }) =>
				change(org, "ticket-label-removed", async (tx) => {
					await find(tx, "ticket", org, id);
					await find(tx, "label", org, put);
					await tx`DELETE FROM ticket_label WHERE ticket_id = ${id} AND label_id = ${put}`;
					await touch(tx, "ticket", id);
					return ticket(tx, id);
				}),
			),
	);

	const Labels = HttpApiBuilder.group(TrackerApi, "labels", (handlers) =>
		handlers
			.handle("list", ({ params: { org } }) =>
				read(async () => ({
					labels: await labels(sql, sql`org_id = ${org}`),
				})),
			)
			.handle("create", ({ params: { org }, payload }) =>
				change(org, "label-created", async (tx, person) => {
					const id = crypto.randomUUID();
					await tx`
						INSERT INTO label(id, org_id, name, color, created_by)
						VALUES (${id}, ${org}, ${payload.name}, ${payload.color ?? null}, ${person})`;
					return label(tx, id);
				}),
			)
			.handle("update", ({ params: { org, label: id }, payload }) =>
				change(org, "label-updated", async (tx) => {
					await find(tx, "label", org, id);
					const { name, color } = payload;
					await update(tx, "label", id, { name, color });
					return label(tx, id);
				}),
			)
			.handle("delete", ({ params: { org, label: id } }) =>
				change(org, "label-deleted", async (tx) => {
					await find(tx, "label", org, id);
					await tx`DELETE FROM label WHERE id = ${id}`;
					return { id };
				}),
			),
	);

	const Comments = HttpApiBuilder.group(TrackerApi, "comments", (handlers) =>
		handlers
			.handle("list", ({ params: { org, ticket: of }, query }) =>
				read(async () => {
					await find(sql, "ticket", org, of);
					const { page, next } = paged(
						await comments(
							sql,
							sql`org_id = ${org} AND ticket_id = ${of} AND id > ${query.cursor ?? ""}`,
							PAGE + 1,
						),
					);
					return { comments: page, next };
				}),
			)
			.handle("create", ({ params: { org, ticket: of }, payload }) =>
				change(org, "comment-created", async (tx, person) => {
					await find(tx, "ticket", org, of);
					const id = crypto.randomUUID();
					await tx`
						INSERT INTO comment(id, org_id, ticket_id, body, created_by)
						VALUES (${id}, ${org}, ${of}, ${payload.body}, ${person})`;
					return comment(tx, id);
				}),
			)
			.handle("update", ({ params: { org, comment: id }, payload }) =>
				change(org, "comment-updated", async (tx, person) => {
					expect(await own(tx, org, id, person), payload.ifVersion);
					await update(tx, "comment", id, { body: payload.body });
					await touch(tx, "comment", id);
					return comment(tx, id);
				}),
			)
			.handle("delete", ({ params: { org, comment: id } }) =>
				change(org, "comment-deleted", async (tx, person) => {
					await own(tx, org, id, person);
					await tx`DELETE FROM comment WHERE id = ${id}`;
					return { id };
				}),
			),
	);

	const Views = HttpApiBuilder.group(TrackerApi, "views", (handlers) =>
		handlers
			.handle("list", ({ params: { org } }) =>
				read(async () => ({
					views: await views(sql, sql`org_id = ${org}`),
				})),
			)
			.handle("create", ({ params: { org, board: of }, payload }) =>
				change(org, "view-created", async (tx, person) => {
					await find(tx, "board", org, of);
					const id = crypto.randomUUID();
					await tx`
						INSERT INTO board_view(id, org_id, board_id, name, kind, filters, display, created_by)
						VALUES (${id}, ${org}, ${of}, ${payload.name}, ${payload.kind},
							${tx.json(payload.filters as never)}, ${tx.json(payload.display)}, ${person})`;
					return view(tx, id);
				}),
			)
			.handle("update", ({ params: { org, view: id }, payload }) =>
				change(org, "view-updated", async (tx) => {
					expect(await find(tx, "board_view", org, id), payload.ifVersion);
					const { name, kind, filters, display } = payload;
					await update(tx, "board_view", id, {
						name,
						kind,
						filters: filters && tx.json(filters as never),
						display: display && tx.json(display),
					});
					await touch(tx, "board_view", id);
					return view(tx, id);
				}),
			)
			.handle("delete", ({ params: { org, view: id } }) =>
				change(org, "view-deleted", async (tx) => {
					await find(tx, "board_view", org, id);
					await tx`DELETE FROM board_view WHERE id = ${id}`;
					return { id };
				}),
			),
	);

	const Files = HttpApiBuilder.group(TrackerApi, "files", (handlers) =>
		handlers.handleRaw("get", ({ params: { org, file: id }, request }) =>
			read(async () => {
				const [file] = await sql<{ name: string; bytes: Buffer }[]>`
					SELECT name, bytes FROM file WHERE org_id = ${org} AND id = ${id}`;
				if (!file) throw new NotFound({ message: "Not found" });
				return fileResponse(
					file.name,
					file.bytes,
					request.headers["if-none-match"],
				);
			}),
		),
	);

	const People = HttpApiBuilder.group(TrackerApi, "principals", (handlers) =>
		handlers.handle("list", ({ params: { org }, payload }) =>
			Effect.flatMap(Looker, (ask) =>
				Effect.promise((signal) => ask(org, payload, signal)),
			),
		),
	);

	return HttpApiBuilder.layer(TrackerApi).pipe(
		Layer.provide(
			Layer.mergeAll(
				Boards,
				Statuses,
				Tickets,
				Labels,
				Comments,
				Views,
				Files,
				People,
			),
		),
		Layer.provide(
			Layer.mergeAll(access(authorize), principalsAccess(principals)),
		),
	);
};
