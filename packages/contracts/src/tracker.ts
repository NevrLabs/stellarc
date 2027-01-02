import { Context, Schema } from "effect";
import {
	HttpApi,
	HttpApiEndpoint,
	HttpApiGroup,
	HttpApiMiddleware,
	HttpApiSchema,
} from "effect/http-api";
import { CalendarDate, Color, Priority } from "../../domain/src/stellarc";

/** The tracker's data API (ADR 0014 step 3): boards, their saved views, statuses,
 * tickets, labels, comments and files of one org, and who the people in them are.
 * The server and its clients (`HttpApiClient`) share
 * this file, so it imports nothing that a browser cannot load.
 *
 * Every write answers with its `txid`, and one event with the same `txid` is in
 * the org's event log. An id of another org answers as one that does not exist. */

// --- errors ---------------------------------------------------------------------

const message = { message: Schema.String };
export class BadRequest extends Schema.TaggedError<BadRequest>()(
	"BadRequest",
	message,
	{ httpApiStatus: 400 },
) {}
class Unauthenticated extends Schema.TaggedError<Unauthenticated>()(
	"Unauthenticated",
	message,
	{ httpApiStatus: 401 },
) {}
export class Forbidden extends Schema.TaggedError<Forbidden>()(
	"Forbidden",
	message,
	{ httpApiStatus: 403 },
) {}
export class NotFound extends Schema.TaggedError<NotFound>()(
	"NotFound",
	message,
	{ httpApiStatus: 404 },
) {}
export class Conflict extends Schema.TaggedError<Conflict>()(
	"Conflict",
	message,
	{ httpApiStatus: 409 },
) {}
/** It is no longer as it was when the change was made. Nothing was changed. */
export class Changed extends Schema.TaggedError<Changed>()("Changed", message, {
	httpApiStatus: 409,
}) {}
/** `PRINCIPAL_HEADER` names somebody else than the request comes from. */
export class OtherPerson extends Schema.TaggedError<OtherPerson>()(
	"OtherPerson",
	message,
	{ httpApiStatus: 412 },
) {}
export class TooLarge extends Schema.TaggedError<TooLarge>()(
	"TooLarge",
	message,
	{ httpApiStatus: 413 },
) {}
class InternalError extends Schema.TaggedError<InternalError>()(
	"InternalError",
	message,
	{ httpApiStatus: 500 },
) {}
class Unavailable extends Schema.TaggedError<Unavailable>()(
	"Unavailable",
	message,
	{ httpApiStatus: 503 },
) {}

// --- who is asking --------------------------------------------------------------

/** The person the request was admitted for: their `sub` at Stellarc Auth. */
export class Person extends Context.Service<Person, string>()(
	"stellarc/tracker/Person",
) {}

/** Whom a request is meant to come from, if it says so. A browser sends the
 * cookie it has by then, and that may be somebody else's. */
export const PRINCIPAL_HEADER = "x-stellarc-principal";

const error = [
	BadRequest,
	Unauthenticated,
	Forbidden,
	NotFound,
	Conflict,
	Changed,
	OtherPerson,
	TooLarge,
	InternalError,
	Unavailable,
] as const;
/** In front of every endpoint below but `principals`, before anything of the
 * request is read: `tickets:read` for a GET, `tickets:write` for the rest. */
export class TrackerAccess extends HttpApiMiddleware.Service<
	TrackerAccess,
	{ provides: Person }
>()("stellarc/tracker/Access", { error }) {}

/** Asks Stellarc Auth who is in an org, as whoever sends the request. Stellarc Auth
 * decides whether they may know when it is asked, so nobody asks it before that.
 * Throws one of the errors above. */
export class Looker extends Context.Service<
	Looker,
	(
		org: string,
		asked: { readonly ids?: readonly string[]; readonly cursor?: string },
		signal: AbortSignal,
	) => Promise<typeof PrincipalPage.Type>
>()("stellarc/tracker/Looker") {}
/** In front of `principals`: any member of the org may ask, whatever they may do
 * there, and the rest of what `TrackerAccess` checks holds as well. */
export class PrincipalsAccess extends HttpApiMiddleware.Service<
	PrincipalsAccess,
	{ provides: Looker }
>()("stellarc/tracker/PrincipalsAccess", { error }) {}

// --- what a request may hold ----------------------------------------------------

/** Ours are UUIDs; imported rows keep the id they had, if it fits this. */
export const Id = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/)),
);
/** PostgreSQL holds no NUL in a text, and half of a surrogate pair would be
 * stored as another character. */
const text = (max: number) =>
	Schema.String.pipe(
		Schema.check(
			Schema.isMaxLength(max),
			Schema.makeFilter(
				(value: string) =>
					!value.includes("\0") && !/\p{Surrogate}/u.test(value),
				{ message: "Expected no NUL character and no broken one" },
			),
		),
	);
const filled = (max: number) =>
	text(max).pipe(Schema.check(Schema.isPattern(/\S/)));
const Name = filled(100);
const Title = filled(500);
const LONG = 50_000;
/** An index in the list as it is shown. Past the end is the end. */
const Position = Schema.Int.pipe(
	Schema.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
);
/** A day that exists. */
const Day = CalendarDate.pipe(
	Schema.check(
		Schema.makeFilter(
			(value: string) => {
				const day = new Date(`${value}T00:00:00Z`);
				return (
					!value.startsWith("0000") &&
					!Number.isNaN(day.getTime()) &&
					day.toISOString().startsWith(value)
				);
			},
			{ message: "Expected a day that exists" },
		),
	),
);
const some = Schema.makeFilter(
	(fields: object) => Object.keys(fields).some((key) => key !== "ifVersion"),
	{ message: "Expected something to change" },
);
const { optionalKey, NullOr, Struct } = Schema;
/** The `updatedAt` that a change was made from. If there is another by now, the
 * change is refused with `Changed`. */
const ifVersion = optionalKey(Schema.Date);

export const VIEW_KINDS = [
	"board",
	"list",
	"timeline",
	"backlog",
	"calendar",
] as const;
export const FILTER_FIELDS = [
	"status",
	"priority",
	"assignee",
	"label",
	"due",
] as const;
export const ORDERS = ["manual", "priority", "due", "newest"] as const;
/** How many values one filter can have. */
export const MAX_VALUES = 50;
export const FilterValues = Schema.Array(filled(200)).pipe(
	Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_VALUES)),
);
/** A ticket has to fit every filter, by any of its values. Clients do the
 * filtering, and know what the values mean: ids, or words like `@me`. Nobody checks
 * here that there is such a status or person, because there may be none tomorrow.
 * A status or label that is gone fits no ticket then; somebody who left fits the
 * ones that are still theirs. */
const Filters = Schema.Array(
	Struct({
		field: Schema.Literals(FILTER_FIELDS),
		values: FilterValues,
	}),
).pipe(
	Schema.check(
		Schema.makeFilter(
			(filters: readonly { readonly field: string }[]) =>
				new Set(filters.map(({ field }) => field)).size === filters.length,
			{ message: "Expected each field once" },
		),
	),
);
const switches = {
	hideFinished: optionalKey(Schema.Boolean),
	hideEmpty: optionalKey(Schema.Boolean),
};
/** What is not named is as it is without a saved view. */
const Display = Struct({
	order: optionalKey(Schema.Literals(ORDERS)),
	...switches,
});

// --- what an answer holds -------------------------------------------------------

export const Board = Struct({
	id: Schema.String,
	name: Schema.String,
	description: Schema.String,
	/** In front of its tickets' numbers: `NEVR` in NEVR-421. */
	prefix: Schema.String,
	position: Schema.Int,
	createdBy: Schema.String,
	createdAt: Schema.Date,
	updatedAt: Schema.Date,
	archivedAt: NullOr(Schema.Date),
});
export const Status = Struct({
	id: Schema.String,
	boardId: Schema.String,
	name: Schema.String,
	color: NullOr(Schema.String),
	position: Schema.Int,
	/** Its tickets are finished: done, or given up. */
	finished: Schema.Boolean,
});
export const Ticket = Struct({
	id: Schema.String,
	boardId: Schema.String,
	statusId: Schema.String,
	prefix: Schema.String,
	number: Schema.Int,
	title: Schema.String,
	description: Schema.String,
	priority: Priority,
	assigneeId: NullOr(Schema.String),
	startDate: NullOr(Schema.String),
	dueDate: NullOr(Schema.String),
	/** Orders the tickets of one status. May skip numbers. */
	position: Schema.Int,
	labelIds: Schema.Array(Schema.String),
	createdBy: Schema.String,
	createdAt: Schema.Date,
	updatedAt: Schema.Date,
	/** An archived one is in no list, and is still there for whoever has its id. */
	archivedAt: NullOr(Schema.Date),
});
export const Label = Struct({
	id: Schema.String,
	name: Schema.String,
	color: NullOr(Schema.String),
	createdBy: Schema.String,
	createdAt: Schema.Date,
});
export const Comment = Struct({
	id: Schema.String,
	ticketId: Schema.String,
	body: Schema.String,
	createdBy: Schema.String,
	createdAt: Schema.Date,
	updatedAt: Schema.Date,
});
/** Wider than what can be saved, so that a client can still read all of them when
 * one comes from a later version. What it doesn't know fits no ticket. */
export const View = Struct({
	id: Schema.String,
	boardId: Schema.String,
	name: Schema.String,
	kind: Schema.String,
	filters: Schema.Array(
		Struct({ field: Schema.String, values: Schema.Array(Schema.String) }),
	),
	display: Struct({ order: optionalKey(Schema.String), ...switches }),
	createdBy: Schema.String,
	createdAt: Schema.Date,
	updatedAt: Schema.Date,
});

/** Somebody in the org, and no more than this about them: never a role or an
 * address. */
export const Principal = Struct({
	/** As `createdBy` and `assigneeId` have it. An agent's is `agent:<id>`. */
	id: Schema.String,
	name: Schema.String,
	/** An `https` address on any server, which may be no picture at all. */
	picture: NullOr(Schema.String),
	/** False for who was deactivated, and is in the org all the same. */
	active: Schema.Boolean,
});

const txid = Schema.Int;
const Deleted = Struct({ txid, id: Schema.String });
const TicketWritten = Struct({ txid, ticket: Ticket });

/** Tickets and comments come a page at a time, in the order of their ids, so
 * that moving one while the pages are read neither skips nor repeats any. The
 * client sorts what it shows. Ask again with `next` as `cursor` until it is
 * null. */
export const PAGE = 100;
const query = { cursor: optionalKey(Id) };
const next = NullOr(Schema.String);
const PrincipalPage = Struct({ principals: Schema.Array(Principal), next });

// --- the endpoints --------------------------------------------------------------

const org = { org: Id };
const board = { org: Id, board: Id };
const status = { org: Id, status: Id };
const ticket = { org: Id, ticket: Id };
const label = { org: Id, label: Id };
const comment = { org: Id, comment: Id };
const view = { org: Id, view: Id };

const boards = HttpApiGroup.make("boards")
	.add(
		// Archived ones too: they still hold their name.
		HttpApiEndpoint.get("list", "/orgs/:org/v1/boards", {
			params: org,
			success: Struct({ boards: Schema.Array(Board) }),
		}),
	)
	.add(
		HttpApiEndpoint.post("create", "/orgs/:org/v1/boards", {
			params: org,
			payload: Struct({
				name: Name,
				prefix: Schema.String.pipe(
					Schema.check(Schema.isPattern(/^[A-Z][A-Z0-9]{0,9}$/)),
				),
				description: optionalKey(text(LONG)),
			}),
			success: Struct({
				txid,
				board: Board,
				statuses: Schema.Array(Status),
			}),
		}),
	)
	.add(
		HttpApiEndpoint.patch("update", "/orgs/:org/v1/boards/:board", {
			params: board,
			payload: Struct({
				name: optionalKey(Name),
				description: optionalKey(text(LONG)),
				/** Among the boards that are not archived. */
				position: optionalKey(Position),
				archived: optionalKey(Schema.Boolean),
			}).pipe(Schema.check(some)),
			success: Struct({ txid, board: Board }),
		}),
	);

const statuses = HttpApiGroup.make("statuses")
	.add(
		HttpApiEndpoint.get("list", "/orgs/:org/v1/boards/:board/statuses", {
			params: board,
			success: Struct({ statuses: Schema.Array(Status) }),
		}),
	)
	.add(
		HttpApiEndpoint.post("create", "/orgs/:org/v1/boards/:board/statuses", {
			params: board,
			payload: Struct({
				name: Name,
				color: optionalKey(NullOr(Color)),
				finished: optionalKey(Schema.Boolean),
			}),
			success: Struct({ txid, status: Status }),
		}),
	)
	.add(
		HttpApiEndpoint.patch("update", "/orgs/:org/v1/statuses/:status", {
			params: status,
			payload: Struct({
				name: optionalKey(Name),
				color: optionalKey(NullOr(Color)),
				position: optionalKey(Position),
				finished: optionalKey(Schema.Boolean),
			}).pipe(Schema.check(some)),
			success: Struct({ txid, status: Status }),
		}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/orgs/:org/v1/statuses/:status", {
			params: status,
			success: Deleted,
		}),
	);

const details = {
	description: optionalKey(text(LONG)),
	priority: optionalKey(Priority),
	assigneeId: optionalKey(NullOr(Id)),
	startDate: optionalKey(NullOr(Day)),
	dueDate: optionalKey(NullOr(Day)),
};
const tickets = HttpApiGroup.make("tickets")
	.add(
		HttpApiEndpoint.get("list", "/orgs/:org/v1/boards/:board/tickets", {
			params: board,
			query,
			success: Struct({ tickets: Schema.Array(Ticket), next }),
		}),
	)
	.add(
		HttpApiEndpoint.post("create", "/orgs/:org/v1/boards/:board/tickets", {
			params: board,
			payload: Struct({ statusId: Id, title: Title, ...details }),
			success: TicketWritten,
		}),
	)
	.add(
		HttpApiEndpoint.get("get", "/orgs/:org/v1/tickets/:ticket", {
			params: ticket,
			success: Struct({ ticket: Ticket }),
		}),
	)
	.add(
		HttpApiEndpoint.patch("update", "/orgs/:org/v1/tickets/:ticket", {
			params: ticket,
			payload: Struct({
				title: optionalKey(Title),
				...details,
				ifVersion,
			}).pipe(Schema.check(some)),
			success: TicketWritten,
		}),
	)
	.add(
		HttpApiEndpoint.post("move", "/orgs/:org/v1/tickets/:ticket/move", {
			params: ticket,
			payload: Struct({ statusId: Id, position: Position }),
			success: TicketWritten,
		}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/orgs/:org/v1/tickets/:ticket", {
			params: ticket,
			success: Deleted,
		}),
	)
	.add(
		HttpApiEndpoint.put(
			"addLabel",
			"/orgs/:org/v1/tickets/:ticket/labels/:label",
			{ params: { ...ticket, label: Id }, success: TicketWritten },
		),
	)
	.add(
		HttpApiEndpoint.delete(
			"removeLabel",
			"/orgs/:org/v1/tickets/:ticket/labels/:label",
			{ params: { ...ticket, label: Id }, success: TicketWritten },
		),
	);

const labels = HttpApiGroup.make("labels")
	.add(
		HttpApiEndpoint.get("list", "/orgs/:org/v1/labels", {
			params: org,
			success: Struct({ labels: Schema.Array(Label) }),
		}),
	)
	.add(
		HttpApiEndpoint.post("create", "/orgs/:org/v1/labels", {
			params: org,
			payload: Struct({ name: Name, color: optionalKey(NullOr(Color)) }),
			success: Struct({ txid, label: Label }),
		}),
	)
	.add(
		HttpApiEndpoint.patch("update", "/orgs/:org/v1/labels/:label", {
			params: label,
			payload: Struct({
				name: optionalKey(Name),
				color: optionalKey(NullOr(Color)),
			}).pipe(Schema.check(some)),
			success: Struct({ txid, label: Label }),
		}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/orgs/:org/v1/labels/:label", {
			params: label,
			success: Deleted,
		}),
	);

const comments = HttpApiGroup.make("comments")
	.add(
		HttpApiEndpoint.get("list", "/orgs/:org/v1/tickets/:ticket/comments", {
			params: ticket,
			query,
			success: Struct({ comments: Schema.Array(Comment), next }),
		}),
	)
	.add(
		HttpApiEndpoint.post("create", "/orgs/:org/v1/tickets/:ticket/comments", {
			params: ticket,
			payload: Struct({ body: filled(LONG) }),
			success: Struct({ txid, comment: Comment }),
		}),
	)
	.add(
		// This and the next one: only by who wrote it.
		HttpApiEndpoint.patch("update", "/orgs/:org/v1/comments/:comment", {
			params: comment,
			payload: Struct({ body: filled(LONG), ifVersion }),
			success: Struct({ txid, comment: Comment }),
		}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/orgs/:org/v1/comments/:comment", {
			params: comment,
			success: Deleted,
		}),
	);

/** The saved views of boards: everybody's who may read the tickets, and for
 * everybody to change who may write them. */
const views = HttpApiGroup.make("views")
	.add(
		// Of every board of the org, the oldest first.
		HttpApiEndpoint.get("list", "/orgs/:org/v1/views", {
			params: org,
			success: Struct({ views: Schema.Array(View) }),
		}),
	)
	.add(
		HttpApiEndpoint.post("create", "/orgs/:org/v1/boards/:board/views", {
			params: board,
			payload: Struct({
				name: Name,
				kind: Schema.Literals(VIEW_KINDS),
				filters: Filters,
				display: Display,
			}),
			success: Struct({ txid, view: View }),
		}),
	)
	.add(
		HttpApiEndpoint.patch("update", "/orgs/:org/v1/views/:view", {
			params: view,
			payload: Struct({
				name: optionalKey(Name),
				kind: optionalKey(Schema.Literals(VIEW_KINDS)),
				filters: optionalKey(Filters),
				display: optionalKey(Display),
				ifVersion,
			}).pipe(Schema.check(some)),
			success: Struct({ txid, view: View }),
		}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/orgs/:org/v1/views/:view", {
			params: view,
			success: Deleted,
		}),
	);

/** Where the texts of an org lead to one of its files. A picture has its size
 * behind it, `#640x480`, so that its place is known before it is loaded. Anybody
 * can edit that in a text, so it is a hint and no more. */
export const filePath = (
	org: string,
	file: string,
	size?: { width: number; height: number },
) =>
	`/orgs/${org}/v1/files/${file}${size ? `#${size.width}x${size.height}` : ""}`;
const files = HttpApiGroup.make("files").add(
	// For a browser to open or show, so it answers with the bytes themselves.
	HttpApiEndpoint.get("get", "/orgs/:org/v1/files/:file", {
		params: { org: Id, file: Id },
		success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
	}),
);

const principals = HttpApiGroup.make("principals").add(
	// A read, and a POST: a hundred ids are too long for an address.
	HttpApiEndpoint.post("list", "/orgs/:org/v1/principals", {
		params: org,
		payload: Struct({
			/** Only these. Who is not in the org is not in the answer, and neither is
			 * an id that is nobody's, such as an import's `kaneo:unknown`. */
			ids: optionalKey(
				Schema.Array(Schema.String).pipe(
					Schema.check(Schema.isMinLength(1), Schema.isMaxLength(PAGE)),
				),
			),
			/** Without `ids` it is everybody, a page at a time, in no order that
			 * means anything. */
			cursor: optionalKey(
				Schema.String.pipe(
					Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,1024}$/)),
				),
			),
		}).pipe(
			Schema.check(
				Schema.makeFilter(
					(asked: object) => !("ids" in asked && "cursor" in asked),
					{ message: "Expected ids or a cursor, not both" },
				),
			),
		),
		success: PrincipalPage,
	}),
);

export class TrackerApi extends HttpApi.make("tracker")
	.add(boards)
	.add(statuses)
	.add(tickets)
	.add(labels)
	.add(comments)
	.add(views)
	.add(files)
	.middleware(TrackerAccess)
	// After that line, which is for the groups before it.
	.add(principals.middleware(PrincipalsAccess)) {}
