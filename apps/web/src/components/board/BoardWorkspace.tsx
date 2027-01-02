import {
	type ComponentProps,
	type DragEvent,
	Fragment,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import { BoardMenu, NewTicket } from "@/components/board/BoardForms";
import { OwnerChip } from "@/components/objects/ObjectList";
import { HoverPreview, usePeek } from "@/components/objects/Preview";
import { Message } from "@/components/shell/Gate";
import { useOpen } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Ico } from "@/components/ui/icon";
import { BOARD_VIEWS } from "@/data/board-views";
import { useTracker } from "@/data/boards";
import { useEntities, useTicketNames } from "@/data/entities";
import {
	useBoardStatuses,
	useBoardTickets,
	useMe,
	useObjects,
	useOwners,
	usePerson,
} from "@/data/queries";
import type { BoardViewId, Priority, Status, Ticket } from "@/fixtures/data";
import { fmtDate, isoOf } from "@/lib/format";
import {
	CANCELED,
	CANCELED_LOOK,
	PRIORITY_ICONS,
	PRIORITY_LABELS,
	STATUS_LOOKS,
} from "@/lib/icons";
import { SAMPLE } from "@/lib/sample";

/* ---------------- shared ticket atoms (mockup class-for-class) ---------------- */

export function Prio({ pri }: { pri: Priority }) {
	return (
		<span className={`prio prio-${pri}`} title={PRIORITY_LABELS[pri]}>
			{/* The bars that are not lit. Without them, "low" is only a speck. */}
			{(pri === "low" || pri === "medium") && <Ico n="signal-high" sm />}
			<Ico n={PRIORITY_ICONS[pri]} sm />
		</span>
	);
}

function Who({ t }: { t: Ticket }) {
	const by = useEntities().get(t.key)?.by;
	const person = usePerson();
	if (!t.who) {
		return (
			<span className="av empty" title="Unassigned">
				<Ico n="user" sm />
			</span>
		);
	}
	if (t.agent) {
		return (
			<span className="av bot" title={`${by} (agent)`}>
				{t.who[0]}
			</span>
		);
	}
	const { name, initials } = person(t.who);
	return (
		<span className="av" title={name}>
			{initials ?? <Ico n="user" sm />}
		</span>
	);
}

/** A status by its id. */
export function Sti({ s: id }: { s: string }) {
	const status = useTicketNames().statuses.get(id);
	const name = status?.finished ? "done" : status?.label.toLowerCase();
	const [icon, look] =
		status?.finished && CANCELED.test(status.label)
			? CANCELED_LOOK
			: (STATUS_LOOKS.get(name ?? "") ?? ["circle-dot", "other"]);
	return (
		<span
			className={`sti sti-${look}`}
			style={{ "--c": status?.color } as React.CSSProperties}
		>
			<Ico n={icon} sm />
		</span>
	);
}

/** The first label, and how many more there are. */
function Tags({ t }: { t: Ticket }) {
	const { labels } = useTicketNames();
	const names = t.labels.flatMap((id) => labels.get(id)?.label ?? []);
	return (
		<span className="tags" title={names.join(", ") || undefined}>
			{names.length > 0 && <span className="chip">{names[0]}</span>}
			{names.length > 1 && <span className="chip">+{names.length - 1}</span>}
		</span>
	);
}

/** Any drawing of a ticket: hover for a card, click for the drawer. */
function TicketLink({ t, ...props }: { t: Ticket } & ComponentProps<"a">) {
	const peek = usePeek();
	return (
		<HoverPreview id={t.key}>
			<a {...props} data-key={t.key} {...peek(t.key)} />
		</HoverPreview>
	);
}

function Card({ t, ...props }: { t: Ticket } & ComponentProps<"a">) {
	return (
		<TicketLink t={t} className={`card ${t.live ? "is-live" : ""}`} {...props}>
			<div className="c1">
				<span className="k">{t.key}</span>
				<Who t={t} />
			</div>
			<span className="ti">{t.title}</span>
			<div className="f">
				<Prio pri={t.pri} />
				<Tags t={t} />
				{t.live ? (
					<span className="live">
						<span className="st run" />
						{t.live}
					</span>
				) : t.due ? (
					<span className="due">{fmtDate(t.due)}</span>
				) : null}
			</div>
			{t.live && <span className="runbar" />}
		</TicketLink>
	);
}

export function byDue(a: Ticket, b: Ticket) {
	return (a.due ?? "9999").localeCompare(b.due ?? "9999");
}

export function ListGroup({
	head,
	cards,
	onAdd,
}: {
	head: React.ReactNode;
	cards: Ticket[];
	onAdd: () => void;
}) {
	const entities = useEntities();
	return (
		<div>
			<div className="lgroup-h">
				<Ico n="chevron-down" sm />
				{head}
				<span className="n">{cards.length}</span>
				<button
					type="button"
					className="ib"
					aria-label="Add ticket"
					onClick={onAdd}
				>
					<Ico n="plus" sm />
				</button>
			</div>
			{cards.map((t) => (
				<TicketLink t={t} className="lrow" key={t.key}>
					<Prio pri={t.pri} />
					<span className="k">{t.key}</span>
					<Sti s={t.status} />
					<span className="ti">{t.title}</span>
					{t.live ? (
						<span className="live">
							<span className="st run" />
							{entities.get(t.key)?.by}, {t.live}
						</span>
					) : null}
					<Tags t={t} />
					<span className="due">{t.due ? fmtDate(t.due) : ""}</span>
					<Who t={t} />
				</TicketLink>
			))}
		</div>
	);
}

/* ---------------- view projections ---------------- */

interface ViewProps {
	tickets: Ticket[];
	/** Every status of the board, in order. */
	statuses: Status[];
	/** Opens the form for a new ticket in that status. */
	onAdd: (status?: string) => void;
}

const ARROWS: Record<string, [column: number, row: number]> = {
	ArrowLeft: [-1, 0],
	ArrowRight: [1, 0],
	ArrowUp: [0, -1],
	ArrowDown: [0, 1],
};

function BoardBoard({ tickets, statuses, onAdd }: ViewProps) {
	const tracker = useTracker();
	const ref = useRef<HTMLDivElement>(null);
	/** The ticket being dragged, and where it would go. */
	const [held, setHeld] = useState<Ticket>();
	const [over, setOver] = useState<{ status: string; index: number }>();
	const [said, setSaid] = useState("");
	const columns = statuses.filter((s) => !s.offBoard);
	const inColumn = (status: string) =>
		tickets.filter((t) => t.status === status);

	const move = (t: Ticket, status: Status, index: number) => {
		const from = inColumn(t.status).findIndex((c) => c.key === t.key);
		if (t.status === status.id && from === index) return;
		const others = inColumn(status.id).filter((c) => c.key !== t.key);
		setSaid(
			`${t.key} moved to ${status.label}, ${index + 1} of ${others.length + 1}`,
		);
		tracker.moveTicket(t, status.id, index);
	};
	const letGo = () => {
		setHeld(undefined);
		setOver(undefined);
	};

	/** Where a dragged ticket would go: after the cards whose middle is above. */
	const indexAt = (e: DragEvent<HTMLElement>) =>
		[...e.currentTarget.querySelectorAll("[data-key]")].filter((card) => {
			const { top, height } = card.getBoundingClientRect();
			return (
				card.getAttribute("data-key") !== held?.key &&
				top + height / 2 < e.clientY
			);
		}).length;
	const dragOver = (e: DragEvent<HTMLElement>, status: string) => {
		if (!held) return;
		e.preventDefault();
		const index = indexAt(e);
		if (over?.status !== status || over.index !== index)
			setOver({ status, index });
	};

	/** Shift and an arrow move the ticket that has focus, which keeps it. */
	const onKeyDown = (e: React.KeyboardEvent) => {
		const step = e.shiftKey && ARROWS[e.key];
		const key = (e.target as HTMLElement)
			.closest("[data-key]")
			?.getAttribute("data-key");
		const t = tickets.find((c) => c.key === key);
		if (!step || !t) return;
		e.preventDefault();
		const [dx, dy] = step;
		const status = columns[columns.findIndex((s) => s.id === t.status) + dx];
		const from = inColumn(t.status).findIndex((c) => c.key === t.key);
		const index = dx ? inColumn(status?.id ?? "").length : from + dy;
		if (
			!status ||
			index < 0 ||
			index > inColumn(status.id).length - (dx ? 0 : 1)
		)
			return;
		// In another column the card is a new element. It has the focus before the
		// next key comes, or that key would be lost.
		flushSync(() => move(t, status, index));
		ref.current
			?.querySelector<HTMLElement>(`[data-key="${CSS.escape(t.key)}"]`)
			?.focus();
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the cards in it have the focus
		<div
			className="board"
			data-testid="board-body"
			ref={ref}
			onKeyDown={onKeyDown}
		>
			<p className="sr-only" role="status">
				{said}
			</p>
			{columns.map((s) => {
				const cs = inColumn(s.id);
				const others = cs.filter((t) => t !== held);
				const line = over?.status === s.id && <span className="dropline" />;
				return (
					<section
						key={s.id}
						aria-label={s.label}
						onDragOver={(e) => dragOver(e, s.id)}
						onDrop={(e) => {
							if (!held) return;
							e.preventDefault();
							move(held, s, indexAt(e));
							letGo();
						}}
					>
						<div className="col-h">
							<Sti s={s.id} />
							<span className="t">{s.label}</span>
							<span className="n">{cs.length}</span>
							<button
								type="button"
								className="ib"
								aria-label="Add ticket"
								onClick={() => onAdd(s.id)}
							>
								<Ico n="plus" sm />
							</button>
						</div>
						{cs.map((t) => (
							<Fragment key={t.key}>
								{line && others[over.index] === t && line}
								<Card
									t={t}
									draggable
									aria-keyshortcuts="Shift+ArrowUp Shift+ArrowDown Shift+ArrowLeft Shift+ArrowRight"
									onDragStart={(e) => {
										e.dataTransfer.effectAllowed = "move";
										e.dataTransfer.setData("text/plain", t.key);
										setHeld(t);
									}}
									onDragEnd={letGo}
								/>
							</Fragment>
						))}
						{line && over.index >= others.length && line}
					</section>
				);
			})}
		</div>
	);
}

function BoardList({ tickets, statuses, onAdd }: ViewProps) {
	return (
		<div className="list" data-testid="list-body">
			<div className="lhead">
				<span />
				<span>ID</span>
				<span />
				<span>Title</span>
				<span>Label</span>
				<span>Due</span>
				<span />
			</div>
			{statuses
				.filter((s) => !s.offBoard)
				.map((s) => (
					<ListGroup
						key={s.id}
						head={
							<>
								<Sti s={s.id} />
								<span className="t">{s.label}</span>
							</>
						}
						cards={tickets.filter((t) => t.status === s.id)}
						onAdd={() => onAdd(s.id)}
					/>
				))}
		</div>
	);
}

/** What waits to be started, by priority: the statuses that are kept off the
 * board, or else the board's first one. */
function BoardBacklog({ tickets, statuses, onAdd }: ViewProps) {
	const off = statuses.filter((s) => s.offBoard);
	const waiting = off.length ? off : statuses.slice(0, 1);
	const b = tickets.filter((t) => waiting.some((s) => s.id === t.status));
	const order: Priority[] = ["urgent", "high", "medium", "low", "none"];
	return (
		<div className="list" data-testid="backlog-body">
			<div className="bl-note">
				<Ico n="archive" sm />
				{SAMPLE ? (
					<>
						<span>
							{b.length} tickets not scheduled. Move one to To do to start it,
							or let an agent triage the list.
						</span>
						<span className="sp" />
						<Button variant="outline" size="sm">
							<Ico n="bot" sm />
							Triage with agent
						</Button>
					</>
				) : (
					<span>
						{b.length === 1 ? "1 ticket" : `${b.length} tickets`} in{" "}
						{waiting[0]?.label}, the first status of this board, by priority.
					</span>
				)}
			</div>
			{order.map((p) => {
				const cs = b.filter((t) => t.pri === p);
				return cs.length ? (
					<ListGroup
						key={p}
						head={
							<>
								<Prio pri={p} />
								<span>{PRIORITY_LABELS[p]}</span>
							</>
						}
						cards={cs}
						onAdd={() => onAdd(waiting[0]?.id)}
					/>
				) : null;
			})}
		</div>
	);
}

/** The sample tickets are dated around their own today. */
const todayIso = () => (SAMPLE ? "2026-11-02" : isoOf(new Date()));
const plusDays = (d: Date, n: number) =>
	new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** The Monday on or before a day. */
const monday = (d: Date) => plusDays(d, -((d.getDay() + 6) % 7));

/** Timeline: one column per day, 35 days, from two weeks before this one. */
function BoardTimeline({ tickets, statuses }: ViewProps) {
	const days = 35;
	const [weeks, setWeeks] = useState(0);
	const start = plusDays(
		monday(new Date(`${todayIso()}T00:00:00`)),
		-14 + weeks * 7,
	);
	const dayIdx = (d: string) =>
		Math.round(
			(new Date(`${d}T00:00:00`).getTime() - start.getTime()) / 86400000,
		);
	const today = dayIdx(todayIso());
	const day = (i: number) => plusDays(start, i);
	const wk = (d: Date) => d.getDay() === 0 || d.getDay() === 6;
	// Rows without both dates cannot render on the timeline.
	const off = new Set(statuses.filter((s) => s.offBoard).map((s) => s.id));
	const dated: (Ticket & { start: string; due: string })[] = tickets.flatMap(
		(t) =>
			!off.has(t.status) && t.start && t.due
				? [{ ...t, start: t.start, due: t.due }]
				: [],
	);
	dated.sort((a, b) => a.start.localeCompare(b.start) || byDue(a, b));
	const rows = dated.filter(
		(t) => dayIdx(t.due) >= 0 && dayIdx(t.start) < days,
	);

	const monthLabel = (i: number) =>
		day(i).getDate() === 1
			? day(i).toLocaleDateString("en-US", { month: "long" })
			: null;
	// Static 35-day grid: the date itself is the element identity.
	const dayKey = (i: number) => isoOf(day(i));

	return (
		<div
			className="timeline"
			style={{ "--days": days } as React.CSSProperties}
			data-testid="timeline-body"
		>
			<div className="tl-side">
				<div className="tl-sh">
					<span>{dated.length} tickets with dates</span>
					{(weeks !== 0 || rows.length < dated.length) && (
						<>
							<span className="sp" />
							<button
								type="button"
								className="ib"
								aria-label="Earlier"
								onClick={() => setWeeks(weeks - 4)}
							>
								<Ico n="chevron-right" sm flip />
							</button>
							<button
								type="button"
								className="ib"
								aria-label="Later"
								onClick={() => setWeeks(weeks + 4)}
							>
								<Ico n="chevron-right" sm />
							</button>
						</>
					)}
				</div>
				{rows.map((t) => (
					<TicketLink t={t} className="tl-name" key={t.key}>
						<Sti s={t.status} />
						<span className="k">{t.key}</span>
						<span className="t">{t.title}</span>
					</TicketLink>
				))}
			</div>
			<div className="tl-grid">
				<div className="tl-head">
					{Array.from({ length: days }, (_, i) => {
						const d = day(i);
						return (
							<div
								key={dayKey(i)}
								className={`tl-d ${wk(d) ? "wk" : ""} ${i === today ? "today" : ""}`}
							>
								<small>{"SMTWTFS"[d.getDay()]}</small>
								<span>{d.getDate()}</span>
							</div>
						);
					})}
					{Array.from({ length: days }, (_, i) => {
						const label = monthLabel(i);
						return label ? (
							<span
								key={`mlabel-${dayKey(i)}`}
								className="tl-mlabel"
								style={{ "--i": i } as React.CSSProperties}
							>
								{label}
							</span>
						) : null;
					})}
				</div>
				<div
					className="tl-body"
					style={
						{ "--rows": rows.length, "--days": days } as React.CSSProperties
					}
				>
					{Array.from({ length: days }, (_, i) =>
						wk(day(i)) ? (
							<div
								key={`wk-${dayKey(i)}`}
								className="tl-wk"
								style={{ "--i": i } as React.CSSProperties}
							/>
						) : null,
					)}
					{Array.from({ length: days }, (_, i) =>
						day(i).getDate() === 1 ? (
							<div
								key={`mline-${dayKey(i)}`}
								className="tl-month"
								style={{ "--i": i } as React.CSSProperties}
							/>
						) : null,
					)}
					{today >= 0 && today < days && (
						<div
							className="tl-today"
							style={{ "--i": today } as React.CSSProperties}
						/>
					)}
					{rows.map((t, r) => {
						const a = dayIdx(t.start);
						const b = Math.min(dayIdx(t.due), days - 1);
						const a2 = Math.max(a, 0);
						return (
							<TicketLink
								t={t}
								key={t.key}
								className={`tl-bar ${t.live ? "is-live" : ""} ${a < 0 ? "cut" : ""}`}
								style={
									{ "--r": r, "--a": a2, "--b": b + 1 } as React.CSSProperties
								}
							>
								<Sti s={t.status} />
								<span className="bt">
									{t.live
										? `${t.who}, ${t.live}`
										: `${fmtDate(t.start)} to ${fmtDate(t.due)}`}
								</span>
								<Who t={t} />
							</TicketLink>
						);
					})}
				</div>
			</div>
		</div>
	);
}

/** Calendar: the six weeks around a month, by due date. */
function BoardCalendar({ tickets }: ViewProps) {
	const today = todayIso();
	const [months, setMonths] = useState(0);
	const now = new Date(`${today}T00:00:00`);
	const month = new Date(now.getFullYear(), now.getMonth() + months, 1);
	const start = monday(month);
	const cells = Array.from({ length: 42 }, (_, i) => plusDays(start, i));
	const dueMap = new Map<string, Ticket[]>();
	for (const t of tickets) {
		if (!t.due) continue;
		dueMap.set(t.due, [...(dueMap.get(t.due) ?? []), t]);
	}
	return (
		<div className="cal" data-testid="calendar-body">
			<div className="cal-top">
				<b>
					{month.toLocaleDateString("en-US", {
						month: "long",
						year: "numeric",
					})}
				</b>
				<span className="sp" />
				<button
					type="button"
					className="ib"
					aria-label="Previous month"
					onClick={() => setMonths(months - 1)}
				>
					<Ico n="chevron-right" sm flip />
				</button>
				<Button variant="outline" size="sm" onClick={() => setMonths(0)}>
					Today
				</Button>
				<button
					type="button"
					className="ib"
					aria-label="Next month"
					onClick={() => setMonths(months + 1)}
				>
					<Ico n="chevron-right" sm />
				</button>
			</div>
			<div className="cal-grid">
				{["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
					<div className="cal-dow" key={d}>
						{d}
					</div>
				))}
				{cells.map((d) => {
					const iso = isoOf(d);
					const due = dueMap.get(iso) ?? [];
					const out = d.getMonth() !== month.getMonth();
					return (
						<div
							key={iso}
							className={`cal-c ${out ? "out" : ""} ${iso === today ? "today" : ""}`}
						>
							<span className="cal-n">{d.getDate()}</span>
							{due.map((t) => (
								<TicketLink
									t={t}
									key={t.key}
									className={`cal-ev ${t.live ? "is-live" : ""}`}
									title={t.key}
								>
									<Sti s={t.status} />
									<span className="t">{t.title}</span>
								</TicketLink>
							))}
						</div>
					);
				})}
			</div>
		</div>
	);
}

function BoardAgentWork({ tickets }: ViewProps) {
	const agents = [
		...new Set(tickets.filter((t) => t.agent).map((t) => t.who)),
	].filter((a): a is string => !!a);
	return (
		<div className="board" data-testid="agentwork-body">
			{agents.map((a) => {
				const cs = tickets.filter((t) => t.agent && t.who === a);
				return (
					<section key={a}>
						<div className="col-h">
							<span className="av bot">
								<Ico n="bot" />
							</span>
							<span>{a}</span>
							<span className="n">{cs.length}</span>
						</div>
						{cs.map((t) => (
							<Card key={t.key} t={t} />
						))}
					</section>
				);
			})}
			<section>
				<div className="col-h">
					<span className="av bot">
						<Ico n="bot" />
					</span>
					<span>Scout</span>
					<span className="n">0</span>
				</div>
				<div className="empty-col">
					No tickets assigned. Scout files its own reports.
				</div>
			</section>
		</div>
	);
}

function BoardMine({ tickets, onAdd }: ViewProps) {
	const { id } = useMe();
	const mine = tickets.filter((t) => t.who === id).sort(byDue);
	return (
		<div className="list" data-testid="mine-body">
			<ListGroup
				head={<span>Assigned to me</span>}
				cards={mine}
				onAdd={() => onAdd()}
			/>
		</div>
	);
}

/* ---------------- workspace: crumbs + toolbar + viewbar + body ---------------- */

const FILTER_CHIPS: Partial<Record<BoardViewId, [string, string][]>> = {
	agentwork: [["bot", "Assignee is any agent"]],
	mine: [["user", "Assignee is me"]],
};

export function BoardWorkspace({
	boardId,
	bview,
}: {
	boardId: string;
	bview: BoardViewId;
}) {
	const board = useEntities().get(boardId);
	const archived = useObjects()?.find((o) => o.id === boardId)?.archived;
	const tracker = useTracker();
	const owner = useOwners()?.find((o) => o.id === board?.owner);
	const tickets = useBoardTickets(boardId) ?? [];
	const statuses = useBoardStatuses(boardId) ?? [];
	/** The form for a new ticket: open, and in which status it starts. */
	const [adding, setAdding] = useState<{ status?: string }>();

	const defaults = BOARD_VIEWS.filter((v) => !v.custom);
	const customs = BOARD_VIEWS.filter((v) => v.custom);
	const current = BOARD_VIEWS.find((v) => v.id === bview);
	const chips = (current && FILTER_CHIPS[current.id]) ?? [];
	const open = useOpen();
	const me = useMe();

	const view: ViewProps = {
		tickets,
		statuses,
		onAdd: (status) => setAdding({ status }),
	};
	const body = () => {
		if (archived)
			return (
				<Message
					title="This board is archived"
					action={
						<Button
							variant="outline"
							onClick={() => tracker.archiveBoard(boardId, false)}
						>
							Restore board
						</Button>
					}
				>
					Its tickets are kept. Restore it to see them again.
				</Message>
			);
		if (!statuses.length)
			return (
				<Message title="This board has no statuses">
					Tickets need at least one to be in.
				</Message>
			);
		switch (bview) {
			case "board":
				return <BoardBoard {...view} />;
			case "list":
				return <BoardList {...view} />;
			case "timeline":
				return <BoardTimeline {...view} />;
			case "backlog":
				return <BoardBacklog {...view} />;
			case "calendar":
				return <BoardCalendar {...view} />;
			case "agentwork":
				return <BoardAgentWork {...view} />;
			case "mine":
				return <BoardMine {...view} />;
		}
	};

	return (
		<main className="work board-work">
			<div className="toolbar">
				<div className="crumbs">
					<span>Boards</span>
					<Ico n="chevron-right" sm />
					<b>{board?.label ?? boardId}</b>
					{SAMPLE ? (
						<button type="button" className="ib star" aria-label="Favorite">
							<Ico n="star" sm />
						</button>
					) : (
						<BoardMenu id={boardId} archived={archived} />
					)}
				</div>
				{owner && <OwnerChip owner={owner} />}
				<span className="sp" />
				<Button
					variant="default"
					disabled={archived || !statuses.length}
					onClick={() => setAdding({})}
				>
					<Ico n="plus" sm />
					New ticket
				</Button>
			</div>
			{adding && (
				<NewTicket
					board={boardId}
					status={adding.status}
					who={bview === "mine" ? me.id : null}
					onClose={() => setAdding(undefined)}
				/>
			)}
			<div className="viewbar">
				<div className="vtabs" role="tablist" aria-label="Board views">
					{defaults.map((v) => (
						<a
							key={v.id}
							className={`vtab ${v.id === bview ? "on" : ""}`}
							role="tab"
							aria-selected={v.id === bview}
							title={v.label}
							data-testid={`bview-${v.id}`}
							{...open({ view: "resources", item: boardId, bview: v.id })}
						>
							<Ico n={v.icon} sm />
							<span>{v.label}</span>
						</a>
					))}
					<span className="vsep" />
					{customs.map((v) => (
						<a
							key={v.id}
							className={`vtab ${v.id === bview ? "on" : ""}`}
							role="tab"
							aria-selected={v.id === bview}
							data-testid={`bview-${v.id}`}
							{...open({ view: "resources", item: boardId, bview: v.id })}
							title={v.desc ?? v.label}
						>
							<Ico n={v.icon} sm />
							<span>{v.label}</span>
						</a>
					))}
				</div>
				{SAMPLE && (
					// NEVR-505: the add-view action is not a tab, so it must live
					// outside the tablist — it stays a plain button sibling.
					<button
						type="button"
						className="vtab add"
						title="Save the current filters as a view"
					>
						<Ico n="plus" sm />
						<span>View</span>
					</button>
				)}
				<span className="sp" />
				<div className="filterbar">
					{chips.map(([icon, label]) => (
						<span className="fchip" key={label}>
							<Ico n={icon} sm />
							<span>{label}</span>
						</span>
					))}
					{SAMPLE && (
						<>
							<Button variant="ghost" size="sm">
								<Ico n="filter" sm />
								Filter
							</Button>
							<Button variant="ghost" size="sm">
								<Ico n="sliders-horizontal" sm />
								Display
							</Button>
						</>
					)}
				</div>
			</div>
			<div className="vp">
				{current ? (
					body()
				) : (
					<div className="pad">
						<h1 className="pg">{board?.label ?? boardId}</h1>
						<p className="sub">Unknown board view.</p>
					</div>
				)}
			</div>
		</main>
	);
}
