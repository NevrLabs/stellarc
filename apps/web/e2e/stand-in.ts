import type { Page, Route } from "@playwright/test";

/*
 * A stand-in for the API, inside the browser's network: it keeps what it is
 * told, and a test can make it slow, refuse or fail. real.spec.ts asks the real
 * one.
 */

type Row = Record<string, unknown> & { id: string };
interface Org {
	boards: Row[];
	statuses: Row[];
	tickets: Row[];
	labels: Row[];
	comments: Row[];
}
interface Asked {
	method: string;
	/** Without `/orgs/<org>/v1/`. */
	path: string;
	org: string;
	body: Record<string, unknown>;
}

const AT = "2026-12-01T08:00:00.000Z";
const ERRORS: Record<number, [tag: string, message: string]> = {
	412: ["OtherPerson", "Somebody else is signed in"],
	404: ["NotFound", "Not found"],
	400: ["BadRequest", "dueDate is before startDate"],
	401: ["Unauthenticated", "Authentication required"],
	403: ["Forbidden", "Access denied"],
	409: ["Conflict", "That name is taken"],
	500: ["InternalError", "Internal server error"],
	503: ["Unavailable", "Service unavailable"],
};

export const ME = { id: "ann", name: "Ann Archer", email: "ann@example.com" };

export class StandIn {
	me: { id: string; orgs: { id: string; name: string }[] } | null = {
		...ME,
		orgs: [
			{ id: "acme", name: "Acme" },
			{ id: "globex", name: "Globex" },
		],
	};
	orgs: Record<string, Org> = {};
	/** Everything it was asked, in order. */
	asked: Asked[] = [];
	/** How often it was asked who is signed in. */
	sessions = 0;
	/** Decides about a request before it counts: a status refuses it, and 0 cuts
	 * the connection. */
	before: (asked: Asked) => number | undefined | Promise<number | undefined> =
		() => undefined;
	/** Waits after a request counted and before it is answered. */
	after: (asked: Asked) => unknown = () => undefined;
	private ids = 0;

	/** A board with these statuses; a ticket for each title, by status. */
	board(
		org: string,
		name: string,
		prefix: string,
		statuses: string[],
		titles: Record<string, string[]> = {},
	) {
		this.orgs[org] ??= {
			boards: [],
			statuses: [],
			tickets: [],
			labels: [],
			comments: [],
		};
		const at = this.orgs[org];
		const board = {
			id: `${prefix.toLowerCase()}-board`,
			name,
			description: "",
			prefix,
			position: at.boards.length,
			createdBy: ME.id,
			createdAt: AT,
			updatedAt: AT,
			archivedAt: null,
		};
		at.boards.push(board);
		for (const [position, status] of statuses.entries()) {
			const id = `${prefix.toLowerCase()}-status-${position}`;
			at.statuses.push({
				id,
				boardId: board.id,
				name: status,
				color: null,
				position,
				finished: status === "Done",
			});
			for (const title of Object.hasOwn(titles, status) ? titles[status] : [])
				this.ticket(org, board, id, { title });
		}
		return board.id;
	}
	ticket(
		org: string,
		board: { id: string; prefix: string },
		statusId: string,
		fields: Record<string, unknown>,
	) {
		const { tickets } = this.orgs[org];
		const ticket = {
			description: "",
			priority: "none",
			assigneeId: null,
			startDate: null,
			dueDate: null,
			...fields,
			id: `ticket-${String(++this.ids).padStart(4, "0")}`,
			boardId: board.id,
			statusId,
			prefix: board.prefix,
			number: tickets.filter((t) => t.prefix === board.prefix).length + 1,
			position: tickets.filter((t) => t.statusId === statusId).length,
			labelIds: [] as string[],
			createdBy: ME.id,
			createdAt: AT,
			updatedAt: AT,
			archivedAt: null,
		};
		tickets.push(ticket);
		return ticket;
	}

	async serve(page: Page) {
		await page.route("**/auth/session", (route) => {
			this.sessions++;
			return this.me
				? route.fulfill({ json: this.me })
				: route.fulfill({ status: 401, json: { error: "sign_in_required" } });
		});
		await page.route("**/orgs/**", (route) => this.answer(route));
	}

	private async answer(route: Route) {
		const request = route.request();
		const url = new URL(request.url());
		const [, , org, , ...rest] = url.pathname.split("/");
		const asked = {
			method: request.method(),
			path: rest.join("/"),
			org,
			body: request.postDataJSON() ?? {},
		};
		this.asked.push(asked);
		// Whose cookie the browser sent, as it was then.
		const { me } = this;
		let status = await this.before(asked);
		if (status === 0) return route.abort();
		const as = await request.headerValue("x-stellarc-principal");
		if (!me) status ??= 401;
		else if (as !== null && as !== me.id) status ??= 412;
		else if (!me.orgs.some((o) => o.id === org)) status ??= 403;
		if (status) {
			const [_tag, message] = ERRORS[status];
			return route.fulfill({ status, json: { _tag, message } });
		}
		// As text: a later change must not show in an answer already given.
		const body = JSON.stringify(
			this.act(asked, url.searchParams.get("cursor") ?? ""),
		);
		await this.after(asked);
		await route
			.fulfill({ contentType: "application/json", body })
			// The page may be gone by now.
			.catch(() => {});
	}

	private act({ method, path, org, body }: Asked, cursor: string): unknown {
		const at = this.orgs[org];
		const [kind, id, part, label] = path.split("/");
		const row = (rows: Row[]) => rows.find((r) => r.id === id) as Row;
		const page = (rows: Row[]) => {
			const rest = rows
				.filter((r) => r.id > cursor)
				.sort((a, b) => (a.id < b.id ? -1 : 1));
			return {
				rows: rest.slice(0, 100),
				next: rest.length > 100 ? rest[99].id : null,
			};
		};
		const made = { createdBy: ME.id, createdAt: AT, updatedAt: AT };
		switch (`${method} ${kind}${part ? ` ${part}` : ""}`) {
			case "GET boards":
				return { boards: at.boards };
			case "PATCH boards": {
				const { archived, ...fields } = body;
				Object.assign(row(at.boards), fields);
				if (archived !== undefined)
					row(at.boards).archivedAt = archived ? AT : null;
				return { txid: 1, board: row(at.boards) };
			}
			case "GET boards statuses":
				return { statuses: at.statuses.filter((s) => s.boardId === id) };
			case "GET boards tickets": {
				const { rows, next } = page(
					at.tickets.filter((t) => t.boardId === id && !t.archivedAt),
				);
				return { tickets: rows, next };
			}
			case "POST boards tickets": {
				const { statusId, ...fields } = body;
				const board = row(at.boards) as Row & { prefix: string };
				return {
					txid: 1,
					ticket: this.ticket(org, board, String(statusId), fields),
				};
			}
			case "PATCH tickets":
				return { txid: 1, ticket: Object.assign(row(at.tickets), body) };
			case "POST tickets move": {
				const ticket = row(at.tickets);
				const others = at.tickets
					.filter((t) => t.statusId === body.statusId && t !== ticket)
					.sort((a, b) => Number(a.position) - Number(b.position));
				others.splice(Number(body.position), 0, ticket);
				ticket.statusId = body.statusId;
				for (const [position, t] of others.entries()) t.position = position;
				return { txid: 1, ticket };
			}
			case "PUT tickets labels":
			case "DELETE tickets labels": {
				const ticket = row(at.tickets) as Row & { labelIds: string[] };
				ticket.labelIds = ticket.labelIds.filter((l) => l !== label);
				if (method === "PUT") ticket.labelIds.push(label);
				return { txid: 1, ticket };
			}
			case "DELETE tickets":
				at.tickets = at.tickets.filter((t) => t.id !== id);
				return { txid: 1, id };
			case "GET labels":
				return { labels: at.labels };
			case "POST labels": {
				const made = {
					id: `label-${++this.ids}`,
					name: body.name,
					color: null,
					createdBy: ME.id,
					createdAt: AT,
				};
				at.labels.push(made);
				return { txid: 1, label: made };
			}
			case "GET tickets comments": {
				const { rows, next } = page(
					at.comments.filter((c) => c.ticketId === id),
				);
				return { comments: rows, next };
			}
			case "POST tickets comments": {
				const comment = {
					id: `comment-${++this.ids}`,
					ticketId: id,
					body: body.body,
					...made,
				};
				at.comments.push(comment);
				return { txid: 1, comment };
			}
			case "PATCH comments":
				return {
					txid: 1,
					comment: Object.assign(row(at.comments), body, {
						updatedAt: "2026-12-01T09:00:00.000Z",
					}),
				};
			case "DELETE comments":
				at.comments = at.comments.filter((c) => c.id !== id);
				return { txid: 1, id };
		}
		throw new Error(`The stand-in has no ${method} ${path}`);
	}
}

/** Something a test lets go when it is time. */
export function gate() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}
