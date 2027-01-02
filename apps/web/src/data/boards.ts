/*
 * The boards, statuses, tickets and labels of one organization, from the server
 * (packages/contracts/src/tracker.ts), and every change to them. In a sample
 * build the same functions work on the sample rows.
 */
import { type Collection, createCollection } from "@tanstack/react-db";
import { Store } from "@tanstack/store";
import { createContext, use } from "react";
import {
	labelsCollection,
	objectsCollection,
	statusesCollection,
	ticketsCollection,
} from "@/data/collections";
import { openPeople } from "@/data/people";
import {
	type Author,
	ask,
	change,
	expectInPlace,
	inTurn,
	lost,
	outdateReads,
	pages,
	placing,
	Refused,
	refusal,
	type SourceState,
	source,
	type Tell,
	UNSURE,
} from "@/data/server";
import type {
	Comment,
	Label,
	OwnedObject,
	Status,
	Ticket,
} from "@/fixtures/data";
import type { Display, Filters } from "@/lib/board-filter";
import { ago } from "@/lib/format";
import type * as Api from "../../../../packages/contracts/src/tracker";

/** Rows as the server has them. Changes on their way lie over them, in the
 * collection, until the server has answered. */
function table<T extends object>(collection?: Collection<T, string>) {
	const rows = new Map<string, T>();
	if (collection) return { collection, rows, put() {}, replace() {} };
	const keyOf = (row: T) =>
		"key" in row ? String(row.key) : (row as { id: string }).id;
	let write: (puts: T[], gone: string[]) => void = () => {};
	const made = createCollection<T, string>({
		getKey: keyOf,
		startSync: true,
		gcTime: 0,
		sync: {
			rowUpdateMode: "full",
			sync: (to) => {
				write = (puts, gone) => {
					to.begin();
					for (const key of gone)
						if (rows.delete(key)) to.write({ type: "delete", key });
					for (const value of puts) {
						const type = rows.has(keyOf(value)) ? "update" : "insert";
						rows.set(keyOf(value), value);
						to.write({ type, value });
					}
					to.commit();
				};
				to.markReady();
			},
		},
	});
	const put = (puts: T[], gone: string[] = []) => write(puts, gone);
	return {
		collection: made as Collection<T, string>,
		rows,
		put,
		replace(all: T[]) {
			const here = new Set(all.map(keyOf));
			put(
				all,
				[...rows.keys()].filter((key) => !here.has(key)),
			);
		},
	};
}

const toBoard =
	(org: string) =>
	(b: typeof Api.Board.Type): OwnedObject => ({
		id: b.id,
		type: "boards",
		label: b.name,
		ownerId: org,
		sub: b.prefix,
		updated: ago(b.updatedAt),
		archived: b.archivedAt !== null,
		position: b.position,
		prefix: b.prefix,
	});
const toStatus = (s: typeof Api.Status.Type): Status => ({
	id: s.id,
	label: s.name,
	order: s.position,
	boardId: s.boardId,
	color: s.color ?? undefined,
	finished: s.finished,
});
const toLabel = (l: typeof Api.Label.Type): Label => ({
	id: l.id,
	label: l.name,
	color: l.color ?? undefined,
});
const toTicket = (t: typeof Api.Ticket.Type): Ticket => ({
	key: `${t.prefix}-${t.number}`,
	id: t.id,
	title: t.title,
	status: t.statusId,
	position: t.position,
	pri: t.priority,
	who: t.assigneeId,
	agent: false,
	labels: [...t.labelIds],
	start: t.startDate ?? undefined,
	due: t.dueDate ?? undefined,
	boardId: t.boardId,
	body: t.description,
	by: t.createdBy,
	at: t.createdAt,
	version: t.updatedAt.getTime(),
});
const toComment = (c: typeof Api.Comment.Type): Comment => ({
	id: c.id,
	body: c.body,
	by: c.createdBy,
	at: c.createdAt,
	edited: c.updatedAt.getTime() !== c.createdAt.getTime(),
	version: c.updatedAt.getTime(),
});

/** A view of a board that somebody saved, for everybody. */
export interface SavedView {
	id: string;
	boardId: string;
	label: string;
	/** One of VIEW_KINDS, or what a later version saved. */
	kind: string;
	filter: Filters;
	display: Display;
	at: Date;
	/** Another one after every change, by anybody. */
	version: number;
}
const toView = (v: typeof Api.View.Type): SavedView => ({
	id: v.id,
	boardId: v.boardId,
	label: v.name,
	kind: v.kind,
	filter: Object.fromEntries(v.filters.map((f) => [f.field, [...f.values]])),
	display: v.display,
	at: v.createdAt,
	version: v.updatedAt.getTime(),
});
/** What a view shows. */
export type Shows = Pick<SavedView, "filter" | "display">;
/** As the contract has them. Before they are sent, it refuses what it doesn't
 * know, so the types don't have to. */
const fromShows = ({ filter, display }: Partial<Shows>): object => ({
	...(filter && {
		filters: Object.entries(filter).map(([field, values]) => ({
			field,
			values,
		})),
	}),
	...(display && { display }),
});

/** The order of the tickets in one status, as the server has it. */
export const byPlace = (a: Ticket, b: Ticket) =>
	a.position - b.position || (a.id < b.id ? -1 : 1);

/** A position that sorts at `index` in a column.
 * ponytail: between two equal positions, which only an import can leave, it
 * shows beside its place until the server has answered. */
function placeAt(column: Ticket[], index: number) {
	const before = column[index - 1]?.position;
	const after = column[index]?.position;
	if (before === undefined) return after === undefined ? 0 : after - 1;
	return after === undefined ? before + 1 : (before + after) / 2;
}

/** A board's name is a title, too, and a comment is a body. */
export interface TicketText {
	title: string;
	body: string;
}
/** A text in a form. */
export type Draft = TicketText & {
	/** As it was when the form opened, or when a warning told what is there. */
	from: TicketText;
	/** The parts that were sent without an answer, and with which version. The
	 * server may have them, and as long as it has that version they may arrive. */
	unsure?: Partial<Record<keyof TicketText, number>>;
};
/** A text as the server has it, and which version that is. */
type Written = Partial<TicketText> & { version?: number };
/** For comparing. A space at the end of a title is no change. */
const plain = ({ title, body }: TicketText): TicketText => ({
	title: title.trim(),
	body,
});
/** Only these parts. */
const only = <T extends object>(all: T, parts: (keyof T)[]) =>
	Object.fromEntries(parts.map((part) => [part, all[part]])) as Partial<T>;
const PARTS = { title: "title", body: "description" } as const;
/** It was changed meanwhile, and nobody knows whether that is about the text. */
class Uncompared extends Refused {
	constructor(unsure = false) {
		super(
			unsure ? "Unavailable" : "Changed",
			`${unsure ? "Perhaps not saved" : "Not saved yet"}, because it could not be compared with what is there now. Save again.`,
		);
	}
}
/** Somebody else changed the same text meanwhile. */
export class Clash extends Error {
	readonly now: TicketText;
	constructor(now: TicketText, parts: (keyof TicketText)[], name?: string) {
		const said = parts.map((part) =>
			now[part]
				? `The ${name ?? PARTS[part]} was changed meanwhile. It is now "${now[part]}".`
				: `The ${name ?? PARTS[part]} was removed meanwhile.`,
		);
		// First, because what others wrote can be long.
		super(["Not saved yet. Save again to replace this.", ...said].join("\n"));
		this.now = now;
	}
}
/** What can be changed of a ticket besides its place and labels. */
export type TicketFields = Partial<
	Pick<Ticket, "title" | "body" | "pri" | "who"> & {
		start: string | null;
		due: string | null;
	}
>;
const toFields = ({ title, body, pri, who, start, due }: TicketFields) => ({
	...(title !== undefined && { title }),
	...(body !== undefined && { description: body }),
	...(pri !== undefined && { priority: pri }),
	...(who !== undefined && { assigneeId: who }),
	...(start !== undefined && { startDate: start }),
	...(due !== undefined && { dueDate: due }),
});

/** The tracker of one organization, as one person sees and changes it. */
export function openTracker(author: Author, sample = false) {
	const { org } = author;
	const boards = table<OwnedObject>(sample ? objectsCollection : undefined);
	const statuses = table<Status>(sample ? statusesCollection : undefined);
	const tickets = table<Ticket>(sample ? ticketsCollection : undefined);
	const labels = table<Label>(sample ? labelsCollection : undefined);
	const views = table<SavedView>();
	const people = openPeople(author, sample);

	/* ponytail: reads every ticket of every board, so search, links and "My
	 * tickets" work everywhere. Read a board when it is opened, once an
	 * organization has tens of thousands. */
	const { state, refresh, follow, open } = source(async () => {
		// Beside it: the boards don't wait for names.
		people.refresh();
		const [found, tags, kept] = await Promise.all([
			read((c) => c.boards.list({ params: { org } })),
			read((c) => c.labels.list({ params: { org } })),
			read((c) => c.views.list({ params: { org } })),
		]);
		const parts = await Promise.all(
			found.boards
				.filter((b) => !b.archivedAt)
				.map(async (b) => {
					const params = { org, board: b.id };
					const [columns, list] = await Promise.all([
						read((c) => c.statuses.list({ params })),
						pages((query) => read((c) => c.tickets.list({ params, query }))),
					]);
					return {
						statuses: columns.statuses,
						tickets: list.flatMap((page) => page.tickets),
					};
				}),
		);
		return () => {
			boards.replace(found.boards.map(toBoard(org)));
			labels.replace(tags.labels.map(toLabel));
			views.replace(kept.views.map(toView));
			statuses.replace(parts.flatMap((p) => p.statuses.map(toStatus)));
			tickets.replace(parts.flatMap((p) => p.tickets.map(toTicket)));
		};
	});
	const deny = () => {
		outdateReads();
		for (const each of [boards, labels, views, statuses, tickets])
			each.replace([]);
		state.setState(({ loaded }) => ({ loaded, failed: "denied" }));
	};
	/** Who may not read one thing may read none of it. */
	const read: Tell = async (question) => {
		try {
			return await ask(author, question);
		} catch (error) {
			if ((error as Refused).tag === "Forbidden") deny();
			throw error;
		}
	};

	/** An archived ticket still answers, and is on no board. */
	const ticketAnswer = ({ ticket }: { ticket: typeof Api.Ticket.Type }) => {
		const row = toTicket(ticket);
		if (ticket.archivedAt) tickets.put([], [row.key]);
		else tickets.put([row]);
	};

	/** Saves what differs from `from`, the text as it was when its form opened.
	 * It is compared with what is `there` when its turn comes. If the server has
	 * another version by then, that is read `again` and compared in the same way:
	 * somebody may have written, or only moved the ticket. A refusal may carry the
	 * `draft` to go on with.
	 * ponytail: the names of boards and views are sent without a version, so a
	 * change that came after the last refresh is replaced unseen. */
	const rewrite = (
		there: () => Written | undefined,
		draft: Draft,
		send: (
			tell: Tell,
			changed: Partial<TicketText>,
			ifVersion: Date,
		) => Promise<unknown>,
		name?: string,
		again?: () => Promise<Written>,
	) =>
		inTurn(author, async (tell) => {
			const { from, unsure = {} } = draft;
			const [mine, was] = [plain(draft), plain(from)];
			const parts = (["title", "body"] as const).filter(
				(part) => mine[part] !== was[part] || unsure[part] !== undefined,
			);
			if (!parts.length) return;
			// After a lost answer this page may be wrong about what is there.
			let known = draft.unsure ? undefined : there();
			for (let tries = 3; tries; tries--) {
				const read = !known && again;
				if (read)
					known = await read().catch((error: Refused) => {
						// Without a tag it is not about the server.
						throw ["", "Forbidden", "NotFound"].includes(error.tag)
							? error
							: new Uncompared(Boolean(draft.unsure));
					});
				const row: Written = known ?? from;
				const { title = "", body = "", version = Number.NaN } = row;
				const now = { title, body };
				const is = plain(now);
				// What is there already is not sent, unless an older text may still
				// arrive: only a newer version stops that.
				const left = parts.filter(
					(part) => mine[part] !== is[part] || unsure[part] === version,
				);
				if (!left.length) {
					if (read) return;
					// This page may be behind, so it asks before it counts as saved. A
					// name can't be read again, and is sent.
					known = undefined;
					continue;
				}
				const clash = left.filter(
					(part) => is[part] !== was[part] && is[part] !== mine[part],
				);
				if (clash.length) {
					// Only what the person was told about is known to them.
					const untold = parts.filter((part) => !clash.includes(part));
					const still = untold.filter((part) => unsure[part] !== undefined);
					const next: Draft = {
						...now,
						...only(draft, parts),
						from: { ...now, ...only(from, untold) },
						unsure: still.length ? only(unsure, still) : undefined,
					};
					throw Object.assign(new Clash(now, clash, name), { draft: next });
				}
				try {
					return await send(tell, only(mine, left), new Date(version));
				} catch (error) {
					const { tag } = error as Refused;
					if (UNSURE.includes(tag)) {
						const sent = Object.fromEntries(left.map((p) => [p, version]));
						const next: Draft = { ...draft, unsure: { ...unsure, ...sent } };
						throw Object.assign(error as Refused, { draft: next });
					}
					if (tag !== "Changed") throw error;
					known = undefined;
				}
			}
			throw new Uncompared(Boolean(draft.unsure));
		});

	const openComments = (ticket: string) => {
		const comments = table<Comment>();
		const params = { org, ticket };
		const list = async () => {
			const all = await pages((query) =>
				read((c) => c.comments.list({ params, query })),
			);
			return all.flatMap((p) => p.comments.map(toComment));
		};
		const { state, refresh, follow } = source(async () => {
			const all = await list();
			return () => comments.replace(all);
		});
		return {
			all: comments.collection,
			state,
			refresh,
			follow,
			add: (body: string) =>
				inTurn(author, async (tell) => {
					const { comment } = await tell((c) =>
						c.comments.create({ params, payload: { body } }),
					);
					comments.put([toComment(comment)]);
				}),
			gone: (id: string) => !comments.rows.has(id),
			edit: (id: string, draft: Draft) =>
				rewrite(
					() => comments.rows.get(id),
					draft,
					async (tell, _, ifVersion) => {
						const { comment } = await tell((c) =>
							c.comments.update({
								params: { org, comment: id },
								payload: { body: draft.body, ifVersion },
							}),
						);
						comments.put([toComment(comment)]);
					},
					"comment",
					async () => {
						const now = (await list()).find((c) => c.id === id);
						if (!now) throw refusal({ _tag: "NotFound" });
						comments.put([now]);
						return now;
					},
				),
			remove: (id: string) =>
				change(
					author,
					"The comment was not deleted",
					() => comments.collection.delete(id),
					async (tell) => {
						await tell((c) =>
							c.comments.delete({ params: { org, comment: id } }),
						);
						comments.put([], [id]);
					},
				),
		};
	};
	const opened = new Map<string, ReturnType<typeof openComments>>();

	return {
		org,
		people,
		/** Says to who works here that something was not saved. */
		lost: (failed: string, error: unknown) => lost(author, failed, error),
		boards: boards.collection,
		statuses: statuses.collection,
		tickets: tickets.collection,
		labels: labels.collection,
		views: views.collection,
		/** The ids of the views that are being saved. Here, because a page that is
		 * left and opened again has to know it too. */
		saving: new Store<ReadonlySet<string>>(new Set<string>()),
		state: sample ? new Store<SourceState>({ loaded: true }) : state,
		refresh,
		follow: sample ? () => () => {} : follow,
		open,

		// Creating waits for the server: only it can give an id and a number, and
		// the form keeps what was typed if it refuses.
		createBoard: (payload: { name: string; prefix: string }) =>
			inTurn(author, async (tell) => {
				const made = await tell((c) =>
					c.boards.create({ params: { org }, payload }),
				);
				boards.put([toBoard(org)(made.board)]);
				statuses.put(made.statuses.map(toStatus));
				return made.board.id;
			}),
		createTicket: (
			board: string,
			statusId: string,
			fields: TicketFields & { title: string },
			labelIds: string[],
		) =>
			inTurn(author, async (tell) => {
				const made = await tell((c) =>
					c.tickets.create({
						params: { org, board },
						payload: { ...toFields(fields), title: fields.title, statusId },
					}),
				);
				ticketAnswer(made);
				// The ticket is there now, so this must not fail the form: sending it
				// again would make a second one.
				try {
					for (const label of labelIds)
						ticketAnswer(
							await tell((c) =>
								c.tickets.addLabel({
									params: { org, ticket: made.ticket.id, label },
								}),
							),
						);
				} catch (error) {
					lost(author, "Some labels were not saved", error);
				}
			}),

		renameBoard: (board: string, name: string, from: string) =>
			rewrite(
				() => ({ title: boards.rows.get(board)?.label ?? from }),
				{ title: name, body: "", from: { title: from, body: "" } },
				async (tell) => {
					const answer = await tell((c) =>
						c.boards.update({ params: { org, board }, payload: { name } }),
					);
					boards.put([toBoard(org)(answer.board)]);
				},
				"name",
			),
		archiveBoard: (board: string, archived: boolean) =>
			change(
				author,
				"The board was not changed",
				() =>
					boards.collection.update(board, (b) => {
						b.archived = archived;
					}),
				async (tell) => {
					const answer = await tell((c) =>
						c.boards.update({ params: { org, board }, payload: { archived } }),
					);
					boards.put([toBoard(org)(answer.board)]);
				},
			),
		/** The title and description that the server has. They are never shown
		 * before it took them, and while another change is on its way the
		 * collection may still hold older ones. */
		savedText({ key, title, body = "" }: Ticket): TicketText {
			const row = tickets.rows.get(key);
			return row ? { title: row.title, body: row.body ?? "" } : { title, body };
		},
		/** Whether the server has it no more, as far as this person may know. */
		gone: (key: string) =>
			!tickets.rows.has(key) && state.state.failed !== "denied",
		rewriteTicket: ({ key, id }: Ticket, draft: Draft) =>
			rewrite(
				() => tickets.rows.get(key),
				draft,
				async (tell, changed, ifVersion) =>
					ticketAnswer(
						await tell((c) =>
							c.tickets.update({
								params: { org, ticket: id },
								payload: { ...toFields(changed), ifVersion },
							}),
						),
					),
				undefined,
				async () => {
					const now = await read((c) =>
						c.tickets.get({ params: { org, ticket: id } }),
					);
					ticketAnswer(now);
					return toTicket(now.ticket);
				},
			),
		updateTicket: (
			{ key, id }: Ticket,
			fields: Omit<TicketFields, "title" | "body">,
		) =>
			change(
				author,
				`${key} was not changed`,
				() =>
					tickets.collection.update(key, (t) => {
						const { start, due, ...rest } = fields;
						Object.assign(t, rest);
						if (start !== undefined) t.start = start ?? undefined;
						if (due !== undefined) t.due = due ?? undefined;
					}),
				async (tell) =>
					ticketAnswer(
						await tell((c) =>
							c.tickets.update({
								params: { org, ticket: id },
								payload: toFields(fields),
							}),
						),
					),
			),
		/** To an index among the other tickets of a status. The index counts on
		 * the moves and deletions before it, also those not answered yet. */
		moveTicket: (
			{ key, id, boardId }: Ticket,
			statusId: string,
			index: number,
		) => {
			const column = (rows: Iterable<Ticket>) =>
				[...rows]
					.filter((t) => t.status === statusId && t.key !== key)
					.sort(byPlace);
			return change(
				author,
				`${key} was not moved`,
				() =>
					tickets.collection.update(key, (t) => {
						t.position = placeAt(column(tickets.collection.values()), index);
						t.status = statusId;
					}),
				async (tell) => {
					expectInPlace(boardId);
					const { ticket } = await placing(
						boardId,
						tell((c) =>
							c.tickets.move({
								params: { org, ticket: id },
								payload: { statusId, position: index },
							}),
						),
					);
					if (ticket.archivedAt) return ticketAnswer({ ticket });
					// The server numbered the others of the column again, too.
					const order = column(tickets.rows.values());
					order.splice(index, 0, toTicket(ticket));
					tickets.put(order.map((t, position) => ({ ...t, position })));
				},
			);
		},
		deleteTicket: ({ key, id, boardId }: Ticket) =>
			change(
				author,
				`${key} was not deleted`,
				() => tickets.collection.delete(key),
				async (tell) => {
					await placing(
						boardId,
						tell((c) => c.tickets.delete({ params: { org, ticket: id } })),
					);
					tickets.put([], [key]);
				},
			),
		setLabel: ({ key, id }: Ticket, label: string, on: boolean) =>
			change(
				author,
				`${key} was not changed`,
				() =>
					tickets.collection.update(key, (t) => {
						t.labels = t.labels.filter((l) => l !== label);
						if (on) t.labels.push(label);
					}),
				async (tell) => {
					const params = { org, ticket: id, label };
					ticketAnswer(
						await tell((c) =>
							on
								? c.tickets.addLabel({ params })
								: c.tickets.removeLabel({ params }),
						),
					);
				},
			),
		createLabel: (name: string) =>
			inTurn(author, async (tell) => {
				const { label } = await tell((c) =>
					c.labels.create({ params: { org }, payload: { name } }),
				);
				labels.put([toLabel(label)]);
				return label.id;
			}),

		createView: (
			board: string,
			{ label, kind, ...shows }: Pick<SavedView, "label" | "kind"> & Shows,
		) =>
			inTurn(author, async (tell) => {
				const { view } = await tell((c) =>
					c.views.create({
						params: { org, board },
						payload: { ...fromShows(shows), name: label, kind } as never,
					}),
				);
				views.put([toView(view)]);
				return view.id;
			}),
		/** The parts of it that were changed; the address keeps them until the
		 * server took them. `from` is the version they were set on. If it is another
		 * one by now, or none was given, nothing is saved. */
		changeView: (id: string, set: Partial<Shows>, from = Number.NaN) =>
			inTurn(author, async (tell) => {
				const ifVersion = new Date(from);
				if (Number.isNaN(ifVersion.getTime()))
					throw refusal({ _tag: "Changed" });
				const { view } = await tell((c) =>
					c.views.update({
						params: { org, view: id },
						payload: { ...fromShows(set), ifVersion } as never,
					}),
				);
				views.put([toView(view)]);
			}),
		renameView: (id: string, name: string, from: string) =>
			rewrite(
				() => ({ title: views.rows.get(id)?.label ?? from }),
				{ title: name, body: "", from: { title: from, body: "" } },
				async (tell) => {
					const { view } = await tell((c) =>
						c.views.update({ params: { org, view: id }, payload: { name } }),
					);
					views.put([toView(view)]);
				},
				"name",
			),
		deleteView: ({ id, label }: SavedView) =>
			change(
				author,
				`The view "${label}" was not deleted`,
				() => views.collection.delete(id),
				async (tell) => {
					await tell((c) => c.views.delete({ params: { org, view: id } }));
					views.put([], [id]);
				},
			),

		/** The comments of one ticket, read while it is open. They are the same
		 * ones when it is opened again: a change that still waits is compared with
		 * what was read last. */
		comments(ticket: string) {
			const comments = opened.get(ticket) ?? openComments(ticket);
			opened.set(ticket, comments);
			return comments;
		},
	};
}

export type Tracker = ReturnType<typeof openTracker>;

/** The boards of the organization you are in (components/shell/Gate.tsx). */
export const TrackerContext = createContext<Tracker | undefined>(undefined);
export function useTracker() {
	const tracker = use(TrackerContext);
	if (!tracker) throw new Error("No organization is open");
	return tracker;
}
