import { useStore } from "@tanstack/react-store";
import {
	type ComponentProps,
	type DragEvent,
	Fragment,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import {
	DisplayPick,
	differs,
	FilterPick,
	FilterRow,
	NewView,
	useSetShows,
	ViewMenu,
} from "@/components/board/BoardFilter";
import { BoardMenu, NewTicket } from "@/components/board/BoardForms";
import { OwnerChip } from "@/components/objects/ObjectList";
import { Avatar } from "@/components/objects/Person";
import { HoverPreview, usePeek } from "@/components/objects/Preview";
import { Message } from "@/components/shell/Gate";
import { useOpen, useTabId } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Ico } from "@/components/ui/icon";
import { Menu, MenuItem } from "@/components/ui/menu";
import { BOARD_VIEWS, shapeOf } from "@/data/board-views";
import { type Shows, useTracker } from "@/data/boards";
import { useEntities, useTicketNames } from "@/data/entities";
import {
	useBoardStatuses,
	useBoardTickets,
	useMe,
	useObjects,
	useOwners,
	useSavedViews,
} from "@/data/queries";
import type { BoardViewId, Priority, Status, Ticket } from "@/fixtures/data";
import {
	byDue,
	type Display,
	type Filters,
	fits,
	ME,
	sorting,
} from "@/lib/board-filter";
import { fmtDate, isoOf } from "@/lib/format";
import {
	CANCELED,
	CANCELED_LOOK,
	PRIORITY_ICONS,
	PRIORITY_LABELS,
	STATUS_LOOKS,
} from "@/lib/icons";
import { SAMPLE } from "@/lib/sample";
import { useKept } from "@/state/tabs";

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
	return <Avatar id={t.who} />;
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

const TAGS = 3;
/** The first labels, each with its colour, and how many more there are. */
function Tags({ t }: { t: Ticket }) {
	const { labels } = useTicketNames();
	const all = t.labels.flatMap((id) => labels.get(id) ?? []);
	return (
		<span
			className="tags"
			title={all.map((l) => l.label).join(", ") || undefined}
		>
			{all.slice(0, TAGS).map((l) => (
				<span
					className="tag"
					key={l.id}
					style={{ "--c": l.color } as React.CSSProperties}
				>
					{l.label}
				</span>
			))}
			{all.length > TAGS && <span>+{all.length - TAGS}</span>}
		</span>
	);
}

/** When it is due, and that this has passed, unless it is finished. */
function Due({ t }: { t: Ticket }) {
	const { statuses } = useTicketNames();
	if (!t.due) return <span className="due" />;
	const late = t.due < todayIso() && !statuses.get(t.status)?.finished;
	return (
		<span className={`due ${late ? "late" : ""}`}>
			{late && "Late "}
			{fmtDate(t.due)}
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
				<Prio pri={t.pri} />
				<span className="k">{t.key}</span>
				{t.live ? (
					<span className="live">
						<span className="st run" />
						{t.live}
					</span>
				) : (
					<Due t={t} />
				)}
				<Who t={t} />
			</div>
			<span className="ti">{t.title}</span>
			<Tags t={t} />
			{t.live && <span className="runbar" />}
		</TicketLink>
	);
}

/** How many tickets of a list are drawn at first, and how many more when their
 * end comes near. */
const ROWS = 30;
/** Drawing a ticket costs about a millisecond, so a long list is drawn as far as
 * somebody has looked. Returns how much that is, and what keeps the place of the
 * rest, which are about `height` high, with a button for who doesn't scroll. It
 * is named after the list, `of`. `keep` is drawn in any case. */
function useDrawn(count: number, height: number, of: ReactNode, keep = -1) {
	const [limit, setLimit] = useState(ROWS);
	const end = useRef<HTMLDivElement>(null);
	const drawn = Math.min(count, Math.max(limit, keep + 1));
	const more = drawn < count;
	useEffect(() => {
		const at = end.current;
		if (!more || !at) return;
		const near = new IntersectionObserver(
			(seen) => seen.some((e) => e.isIntersecting) && setLimit(drawn + ROWS),
			{ root: at.closest(".vp"), rootMargin: "800px" },
		);
		near.observe(at);
		return () => near.disconnect();
	}, [drawn, more]);
	const rest = more && (
		<div
			ref={end}
			className="undrawn"
			style={{ "--h": `${(count - drawn) * height}px` } as React.CSSProperties}
		>
			<Button
				variant="ghost"
				size="sm"
				onClick={() => {
					const list = end.current?.parentElement;
					flushSync(() => setLimit(drawn + ROWS));
					// The first new one: the button may be gone, and the focus with it.
					list?.querySelectorAll<HTMLElement>("[data-key]")[drawn]?.focus();
				}}
			>
				Show {Math.min(ROWS, count - drawn)} more
				<span className="sr-only"> in {of}</span>
			</Button>
		</div>
	);
	return [drawn, rest] as const;
}

export function ListGroup({
	id,
	head,
	cards,
	onAdd,
}: {
	/** Names it among all groups, to remember that it is folded. */
	id: string;
	head: React.ReactNode;
	cards: Ticket[];
	onAdd: () => void;
}) {
	const entities = useEntities();
	const [folded, setFolded] = useKept(`${useTabId()}/folded/${id}`, false);
	const [drawn, rest] = useDrawn(folded ? 0 : cards.length, 32, head);
	return (
		<div>
			<div className="lgroup-h">
				<button
					type="button"
					className="fold"
					aria-expanded={!folded}
					onClick={(e) => {
						flushSync(() => setFolded(!folded));
						// Without its tickets, a long group ends above what is in view.
						e.currentTarget.scrollIntoView({ block: "nearest" });
					}}
				>
					<Ico n={folded ? "chevron-right" : "chevron-down"} sm />
					{head} <span className="n">{cards.length}</span>
				</button>
				<button
					type="button"
					className="ib"
					aria-label="Add ticket"
					onClick={onAdd}
				>
					<Ico n="plus" sm />
				</button>
			</div>
			{cards.slice(0, drawn).map((t) => (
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
					<Due t={t} />
					<Who t={t} />
				</TicketLink>
			))}
			{rest}
		</div>
	);
}

/* ---------------- view projections ---------------- */

interface ViewProps {
	board: string;
	/** The ones to show, in the order to show them in. */
	tickets: Ticket[];
	/** Every one of the board, in its own order. */
	all: Ticket[];
	/** Every status of the board, in order. */
	statuses: Status[];
	/** The ones to show as columns or groups. */
	columns: Status[];
	/** Of tickets, if it is not their own. */
	order?: (a: Ticket, b: Ticket) => number;
	/** Opens the form for a new ticket in that status. */
	onAdd: (status?: string) => void;
}

const ARROWS: Record<string, [column: number, row: number]> = {
	ArrowLeft: [-1, 0],
	ArrowRight: [1, 0],
	ArrowUp: [0, -1],
	ArrowDown: [0, 1],
};

/** The cards of a column. `keep` has the focus, or had it last. */
function Cards({
	name,
	cards,
	keep,
	before,
	children,
}: {
	name: string;
	cards: Ticket[];
	keep?: string;
	/** What is above a card, also above the first that is not drawn yet. */
	before: (t: Ticket) => ReactNode;
	children: (t: Ticket) => ReactNode;
}) {
	const [drawn, rest] = useDrawn(
		cards.length,
		90,
		name,
		cards.findIndex((t) => t.key === keep),
	);
	return (
		<>
			{cards.slice(0, drawn).map((t) => (
				<Fragment key={t.key}>
					{before(t)}
					{children(t)}
				</Fragment>
			))}
			{rest && before(cards[drawn])}
			{rest}
		</>
	);
}

function BoardBoard({ tickets, all, columns, order, onAdd }: ViewProps) {
	const tracker = useTracker();
	const ref = useRef<HTMLDivElement>(null);
	/** The ticket being dragged, and where it would go. */
	const [held, setHeld] = useState<Ticket>();
	const [over, setOver] = useState<{ status: string; index: number }>();
	const [said, setSaid] = useState("");
	/** The ticket that was moved last. */
	const [moved, setMoved] = useState<string>();
	const inColumn = (status: string) =>
		tickets.filter((t) => t.status === status);

	/** To a place among the cards that are shown. */
	const move = (t: Ticket, status: Status, index: number) => {
		const from = inColumn(t.status).findIndex((c) => c.key === t.key);
		if (t.status === status.id && (order || from === index)) {
			if (order)
				setSaid(`${t.key} stays. The tickets of a status are sorted here.`);
			return;
		}
		const others = inColumn(status.id).filter((c) => c.key !== t.key);
		setMoved(t.key);
		setSaid(
			`${t.key} moved to ${status.label}, ${index + 1} of ${others.length + 1}`,
		);
		// Its place among all, where some may be hidden: before the card below it,
		// or else after the one above. Sorted, its place says nothing: the end.
		const column = all.filter((c) => c.status === status.id && c.key !== t.key);
		const below = order ? undefined : others[index];
		const above = order ? undefined : others.at(-1);
		tracker.moveTicket(
			t,
			status.id,
			below
				? column.indexOf(below)
				: above
					? column.indexOf(above) + 1
					: column.length,
		);
	};
	const letGo = () => {
		setHeld(undefined);
		setOver(undefined);
	};

	/** Where a dragged ticket would go: after the cards whose middle is above, or
	 * where it is sorted. Nowhere from where the cards are not drawn yet. */
	const indexAt = (e: DragEvent<HTMLElement>, status: string) => {
		const rest = e.currentTarget.querySelector(".undrawn");
		if (rest && rest.getBoundingClientRect().top <= e.clientY) return;
		if (order && held) {
			const others = inColumn(status).filter((c) => c.key !== held.key);
			return [...others, held].sort(order).indexOf(held);
		}
		return [...e.currentTarget.querySelectorAll("[data-key]")].filter(
			(card) => {
				const { top, height } = card.getBoundingClientRect();
				return (
					card.getAttribute("data-key") !== held?.key &&
					top + height / 2 < e.clientY
				);
			},
		).length;
	};
	const dragOver = (e: DragEvent<HTMLElement>, status: string) => {
		if (!held) return;
		const index = indexAt(e, status);
		if (index === undefined) return setOver(undefined);
		e.preventDefault();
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
		const end = [...inColumn(status?.id ?? ""), t];
		const index = dx ? end.sort(order ?? (() => 0)).indexOf(t) : from + dy;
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
							const index = indexAt(e, s.id);
							if (index !== undefined) move(held, s, index);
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
						<Cards
							name={s.label}
							cards={cs}
							keep={moved}
							before={(t) => line && others[over.index] === t && line}
						>
							{(t) => (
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
							)}
						</Cards>
						{line && over.index >= others.length && line}
					</section>
				);
			})}
		</div>
	);
}

function BoardList({ board, tickets, columns, onAdd }: ViewProps) {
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
			{columns.map((s) => (
				<ListGroup
					key={s.id}
					id={`${board}/${s.id}`}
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
function BoardBacklog({ board, tickets, statuses, onAdd }: ViewProps) {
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
						id={`${board}/${p}`}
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
	const [drawn, rest] = useDrawn(rows.length, 40, "the timeline");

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
				{rows.slice(0, drawn).map((t) => (
					<TicketLink t={t} className="tl-name" key={t.key}>
						<Sti s={t.status} />
						<span className="k">{t.key}</span>
						<span className="t">{t.title}</span>
					</TicketLink>
				))}
				{rest}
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
					{rows.slice(0, drawn).map((t, r) => {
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

function BoardMine({ board, tickets, onAdd }: ViewProps) {
	const { id } = useMe();
	const mine = tickets.filter((t) => t.who === id);
	return (
		<div className="list" data-testid="mine-body">
			<ListGroup
				id={`${board}/mine`}
				head={<span>Assigned to me</span>}
				cards={mine}
				onAdd={() => onAdd()}
			/>
		</div>
	);
}

/* ---------------- workspace: one row of name, views and actions + body ---------------- */

const FILTER_CHIPS: Partial<Record<BoardViewId, [string, string][]>> = {
	agentwork: [["bot", "Assignee is any agent"]],
	mine: [["user", "Assignee is me"]],
};

/** What a view shows that nobody set anything on. */
const PLAIN: Shows = { filter: {}, display: {} };
const MINE: Shows = { filter: {}, display: { order: "due" } };
/** How many saved views get a tab, if there is room. The rest is in a menu. */
const SAVED_TABS = 2;

/** Whether a name in the board's bar is cut, or of a saved view only its icon is
 * left. Cut where every long name is doesn't count. */
const isCut = (bar: HTMLElement) =>
	[...bar.querySelectorAll(".vtabs")].some(
		(tabs) => tabs.scrollWidth > tabs.clientWidth,
	) ||
	[...bar.querySelectorAll(".crumbs > b, .vtab > span")].some((name) => {
		if (name.clientWidth <= 1)
			return name.parentElement?.matches(".kept:not(.on)");
		// A fraction of a pixel counts, and scrollWidth has none.
		const text = document.createRange();
		text.selectNodeContents(name);
		const longest = Number.parseFloat(getComputedStyle(name).maxWidth);
		return (
			Math.min(text.getBoundingClientRect().width, longest || 9999) >
			name.getBoundingClientRect().width + 0.01
		);
	});

/** Whether the bar has no room for saved views as tabs. Without them nothing is
 * cut, which says nothing about them: that stays until the bar is wider than it
 * was then, or `holds` something else. */
function useCrowded(holds: string) {
	const bar = useRef<HTMLDivElement>(null);
	const [seen, setSeen] = useState({ holds, width: 0, cutAt: -1 });
	const crowded = seen.holds === holds && seen.width <= seen.cutAt;
	useLayoutEffect(() => {
		const at = bar.current;
		if (!at) return;
		const measure = () => {
			const width = at.clientWidth;
			const cut = !crowded && isCut(at);
			setSeen((was) => {
				const known = was.holds === holds ? was.cutAt : -1;
				return { holds, width, cutAt: cut ? width : known };
			});
		};
		measure();
		const resized = new ResizeObserver(measure);
		resized.observe(at);
		return () => resized.disconnect();
	}, [holds, crowded]);
	return [bar, crowded] as const;
}

export function BoardWorkspace({
	boardId,
	bview,
	filter: setFilter,
	display: setDisplay,
}: {
	boardId: string;
	/** One of BOARD_VIEWS, or the id of a saved one. */
	bview: string;
	/** What is set and not saved. */
	filter?: Filters;
	display?: Display;
}) {
	const board = useEntities().get(boardId);
	const archived = useObjects()?.find((o) => o.id === boardId)?.archived;
	const tracker = useTracker();
	const owner = useOwners()?.find((o) => o.id === board?.owner);
	const all = useBoardTickets(boardId) ?? [];
	const statuses = useBoardStatuses(boardId) ?? [];
	/** The form for a new ticket: open, and in which status it starts. */
	const [adding, setAdding] = useState<{ status?: string }>();

	const defaults = BOARD_VIEWS.filter((v) => !v.custom);
	const customs = BOARD_VIEWS.filter((v) => v.custom);
	const views = useSavedViews().filter((v) => v.boardId === boardId);
	const saved = views.find((v) => v.id === bview);
	const current = saved
		? shapeOf(saved.kind)
		: BOARD_VIEWS.find((v) => v.id === bview);
	const chips = (current && FILTER_CHIPS[current.id]) ?? [];
	const open = useOpen();
	const me = useMe();
	const tabs = useRef<HTMLDivElement>(null);
	const isSaved = Boolean(saved);
	// Where even the icons don't fit, some are out of sight. Not this one.
	// biome-ignore lint/correctness/useExhaustiveDependencies: when it is another
	useEffect(() => {
		tabs.current
			?.querySelector("[aria-selected=true]")
			?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [bview, isSaved]);
	/** The form for a new view is open. */
	const [keeping, setKeeping] = useState(false);

	const mine = current?.id === "mine";
	const own: Shows = saved ?? (mine ? MINE : PLAIN);
	/** It is being saved. Until then, nothing else is set on it. */
	const locked = useStore(tracker.saving, (ids) => ids.has(bview));
	const setShows = useSetShows(own);
	const show: typeof setShows = async (to) => {
		if (!locked) await setShows(to);
	};
	const filter = setFilter ?? own.filter;
	const display = setDisplay ?? own.display;
	const changed = differs({ filter, display }, own);
	const filtered = Object.keys(filter).length > 0;

	const now = {
		me: me.id,
		today: todayIso(),
		finished: new Set(statuses.flatMap((s) => (s.finished ? s.id : []))),
	};
	const order = sorting.get(display.order);
	const tickets = all.filter(
		(t) =>
			fits(t, filter, now) &&
			!(display.hideFinished && now.finished.has(t.status)),
	);
	if (order) tickets.sort(order);
	const columns = statuses.filter(
		(s) =>
			!s.offBoard &&
			!(display.hideFinished && s.finished) &&
			!(filter.status && !filter.status.includes(s.id)) &&
			!(display.hideEmpty && !tickets.some((t) => t.status === s.id)),
	);

	const view: ViewProps = {
		board: boardId,
		tickets,
		all,
		statuses,
		columns,
		order,
		onAdd: (status) => setAdding({ status }),
	};
	/** What is set stays when somebody looks at it in another way. What is set on
	 * a saved view belongs to that one. */
	const tab = (id: string, kept?: boolean) => ({
		className: `vtab ${kept ? "kept" : ""} ${id === bview ? "on" : ""}`,
		role: "tab",
		"aria-selected": id === bview,
		"data-testid": `bview-${id}`,
		...open({
			view: "resources",
			item: boardId,
			bview: id,
			...(!kept && !saved && { filter: setFilter, display: setDisplay }),
		}),
	});
	const [bar, crowded] = useCrowded(
		JSON.stringify([bview, board?.label, views.map((v) => v.label)]),
	);
	const tabbed = views.filter(
		(v, i) => v === saved || (i < SAVED_TABS && !crowded),
	);
	const others = views.filter((v) => !tabbed.includes(v));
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
		if (!tickets.length && (filtered || !columns.length))
			return (
				<Message
					title="Nothing to show"
					action={
						<Button
							variant="outline"
							disabled={locked}
							focusableWhenDisabled
							onClick={() =>
								show({ filter: {}, display: { order: display.order } })
							}
						>
							Show all tickets
						</Button>
					}
				>
					{filtered
						? "No ticket of this board fits the filters."
						: "Finished tickets or empty columns are hidden."}
				</Message>
			);
		switch (current?.id) {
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
			<div className="toolbar viewbar" ref={bar}>
				<div className="crumbs">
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
				<span className="vsep" />
				<div
					className="vtabs"
					role="tablist"
					aria-label="Board views"
					ref={tabs}
				>
					{defaults.map((v) => (
						<a key={v.id} title={v.label} {...tab(v.id)}>
							<Ico n={v.icon} sm />
							<span>{v.label}</span>
						</a>
					))}
					<span className="vsep" />
					{customs.map((v) => (
						<a key={v.id} title={v.desc ?? v.label} {...tab(v.id)}>
							<Ico n={v.icon} sm />
							<span>{v.label}</span>
						</a>
					))}
					{tabbed.map((v) => (
						<a key={v.id} title={v.label} {...tab(v.id, true)}>
							<Ico n={shapeOf(v.kind).icon} sm />
							<span>{v.label}</span>
						</a>
					))}
				</div>
				{/* NEVR-505: these are not tabs, so they must live outside the
				    tablist, as plain button siblings. */}
				{others.length > 0 && (
					<Menu variant="pick" trigger={`${others.length} more`}>
						{others.map((v) => (
							<MenuItem
								key={v.id}
								link={open({ view: "resources", item: boardId, bview: v.id })}
							>
								<Ico n={shapeOf(v.kind).icon} sm />
								{v.label}
							</MenuItem>
						))}
					</Menu>
				)}
				{saved && <ViewMenu key={saved.id} view={saved} changed={changed} />}
				{current && !archived && (
					<button
						type="button"
						className="vtab add"
						title="Save what is shown as a view"
						onClick={() => setKeeping(true)}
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
					{current && !archived && (
						<>
							<FilterPick
								boardId={boardId}
								tickets={all}
								filter={filter}
								locked={locked}
								onPick={(filter) => show({ filter })}
							/>
							<DisplayPick
								display={display}
								ordered={current.id !== "timeline"}
								columns={
									current.id === "board"
										? "columns"
										: current.id === "list"
											? "groups"
											: undefined
								}
								locked={locked}
								onPick={(display) => show({ display })}
							/>
						</>
					)}
				</div>
				<Button
					variant="default"
					aria-label="New ticket"
					title="New ticket"
					disabled={archived || !statuses.length}
					onClick={() => setAdding({})}
				>
					<Ico n="plus" sm />
					<span className="roomy">New ticket</span>
				</Button>
			</div>
			{adding && (
				<NewTicket
					board={boardId}
					status={adding.status}
					who={mine ? me.id : null}
					onClose={() => setAdding(undefined)}
				/>
			)}
			{current && !archived && (filtered || (saved && changed)) && (
				<FilterRow
					boardId={boardId}
					tickets={all}
					key={saved?.id}
					filter={filter}
					saved={saved}
					changed={changed}
					locked={locked}
					onPick={show}
				/>
			)}
			{keeping && (
				<NewView
					boardId={boardId}
					// "Mine" is a list with a filter.
					kind={mine ? "list" : (current?.id ?? "board")}
					shows={{
						filter: mine ? { ...filter, assignee: [ME] } : filter,
						display,
					}}
					onClose={() => setKeeping(false)}
				/>
			)}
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
