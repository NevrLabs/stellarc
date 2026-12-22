import { ListGroup } from "@/components/board/BoardWorkspace";
import { RefLink } from "@/components/objects/Preview";
import { Button } from "@/components/ui/button";
import { Ico } from "@/components/ui/icon";
import {
	useBoardTickets,
	useInbox,
	useOwners,
	useSidebarItem,
} from "@/data/queries";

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

export function MyTicketsView({ boardId }: { boardId: string }) {
	const tickets = useBoardTickets(boardId) ?? [];
	const mine = tickets.filter((t) => t.who === "RW");
	const review = tickets.filter((t) => t.status === "review");
	return (
		<div className="list" data-testid="my-tickets-view">
			<ListGroup head={<span>Assigned to me</span>} cards={mine} />
			<ListGroup
				head={
					<>
						<Ico n="git-pull-request" sm />
						<span>Waiting for my review</span>
					</>
				}
				cards={review}
			/>
		</div>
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
				<Button variant="default" data-testid="my-tickets-cta">
					<Ico n="plus" sm />
					New ticket
				</Button>
			)}
		</div>
	);
}
