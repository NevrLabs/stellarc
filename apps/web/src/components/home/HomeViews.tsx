import { useState } from "react";
import { NewTicket } from "@/components/board/BoardForms";
import { ListGroup } from "@/components/board/BoardWorkspace";
import { RefLink } from "@/components/objects/Preview";
import { Message } from "@/components/shell/Gate";
import { useOpen } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Ico } from "@/components/ui/icon";
import {
	useInbox,
	useMe,
	useObjects,
	useOwners,
	useSidebarItem,
	useTickets,
} from "@/data/queries";
import { byDue } from "@/lib/board-filter";
import { SAMPLE } from "@/lib/sample";

const INBOX_FILTERS = ["All", "Agents", "People"] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

export function InboxView({ filter }: { filter: InboxFilter }) {
	const owners = useOwners() ?? [];
	const inbox = (useInbox() ?? []).filter(
		(n) => filter === "All" || n.agent === (filter === "Agents"),
	);
	return (
		<div className="inbox" data-testid="inbox-view">
			{inbox.map((n) => (
				<div className="it" key={n.id}>
					<span className={`u ${n.unread ? "" : "no"}`} />
					<span className={`mini ${n.agent ? "bot" : ""}`}>
						{n.agent ? <Ico n="bot" sm /> : n.who.slice(0, 2)}
					</span>
					<span className="txt">
						<span className="who">
							{n.who}
							{n.actsAs && ` as ${owners.find((o) => o.id === n.actsAs)?.name}`}
						</span>{" "}
						<span className="what">{n.what}</span> <RefLink id={n.ref} />
					</span>
					<span className="when">{n.when}</span>
				</div>
			))}
		</div>
	);
}

export function MyTicketsView() {
	const me = useMe();
	const open = useOpen();
	const [adding, setAdding] = useState(false);
	const all = useTickets() ?? [];
	const tickets = SAMPLE ? all.filter((t) => t.boardId === "board-eng") : all;
	const mine = tickets.filter((t) => t.who === me.id).sort(byDue);
	return (
		<>
			{SAMPLE || mine.length ? (
				<div className="list" data-testid="my-tickets-view">
					<ListGroup
						id="mine"
						head={<span>Assigned to me</span>}
						cards={mine}
						onAdd={() => setAdding(true)}
					/>
					{SAMPLE && (
						<ListGroup
							id="review"
							head={
								<>
									<Ico n="git-pull-request" sm />
									<span>Waiting for my review</span>
								</>
							}
							cards={tickets.filter((t) => t.status === "review").sort(byDue)}
							onAdd={() => setAdding(true)}
						/>
					)}
				</div>
			) : (
				<Message title="No tickets are assigned to you">
					<a {...open({ view: "resources", item: "boards" })}>
						Go to the boards
					</a>
				</Message>
			)}
			{/* Beside the list, so it stays when the list becomes empty. */}
			{adding && <NewTicket who={me.id} onClose={() => setAdding(false)} />}
		</>
	);
}

export function HomeToolbar({
	activeItem,
	filter,
	onFilter,
}: {
	activeItem: string;
	filter: InboxFilter;
	onFilter: (filter: InboxFilter) => void;
}) {
	const title = useSidebarItem()("home", activeItem)?.label ?? "Inbox";
	const me = useMe();
	const [adding, setAdding] = useState(false);
	const noBoard = !useObjects()?.some(
		(o) => o.type === "boards" && !o.archived,
	);
	return (
		<div className="toolbar">
			<div className="crumbs">
				<b>{title}</b>
			</div>
			<span className="sp" />
			{/* NEVR-505: a labeled fieldset (native group), not `tablist` —
			 * these filter buttons are not tabs (no tab semantics
			 * implemented); a bare tablist with non-tab children misleads
			 * assistive tech. */}
			{title === "Inbox" && (
				<fieldset className="seg" aria-label="Inbox filter">
					{INBOX_FILTERS.map((f) => (
						<button
							key={f}
							type="button"
							className={filter === f ? "on" : ""}
							aria-pressed={filter === f}
							onClick={() => onFilter(f)}
						>
							{f}
						</button>
					))}
				</fieldset>
			)}
			{activeItem === "mine" && (
				<Button
					variant="default"
					data-testid="my-tickets-cta"
					disabled={noBoard}
					onClick={() => setAdding(true)}
				>
					<Ico n="plus" sm />
					New ticket
				</Button>
			)}
			{adding && <NewTicket who={me.id} onClose={() => setAdding(false)} />}
		</div>
	);
}
