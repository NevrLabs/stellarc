/*
 * Copied from the Kaneo fork, https://github.com/IEatCodeDaily/kaneo @ b2d3fe7f:
 *   apps/web/src/components/kanban-board/task-card.tsx
 *   apps/web/src/components/kanban-board/task-labels.tsx
 *   apps/web/src/components/task/task-due-date-badge.tsx
 *   apps/web/src/components/task/task-assignee-avatar.tsx
 *   apps/web/src/lib/due-date-status.ts
 *   apps/web/src/lib/avatar-tone.ts
 * MIT License, Copyright (c) 2024 Andrej Acevski. The full text: apps/web/NOTICE.
 * The look only: what it shows, its link and its preview are Stellarc's.
 */
import { cn } from "cn";
import {
	Calendar,
	CalendarCheck,
	CalendarClock,
	CalendarX,
	User,
} from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

/** Of what is around a card, and has the focus. Inside the card's edge: the
 * column clips anything drawn outside it. */
export const CARD_FRAME =
	"rounded-lg focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2";

export function TaskCard({
	priority,
	id,
	aside,
	title,
	selected,
	draggable,
	children,
}: {
	priority: ReactNode;
	id: string;
	aside: ReactNode;
	title: string;
	/** It is open in the side panel. */
	selected: boolean;
	draggable: boolean;
	children: ReactNode;
}) {
	return (
		<div
			data-testid="task-card"
			className={cn(
				"group rounded-lg border bg-card p-3 transition-[background-color,scale] duration-150 ease-out active:scale-[0.98] dark:bg-secondary hover:bg-row-hover dark:hover:bg-input/60",
				draggable ? "cursor-move" : "cursor-default",
				selected
					? "border-ring/40 ring-1 ring-inset ring-ring/30"
					: "border-border dark:border-transparent",
			)}
		>
			<div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
				{priority}
				<span className="shrink-0 tabular-nums">{id}</span>
				<span className="ml-auto flex shrink-0 items-center gap-2 empty:hidden">
					{aside}
				</span>
			</div>
			<div
				data-testid="task-card-title"
				className="mt-1 overflow-hidden break-words text-ui font-medium text-foreground"
			>
				{title}
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 empty:hidden">
				{children}
			</div>
		</div>
	);
}

export function TaskCardLabels({
	labels,
}: {
	labels: { id: string; label: string; color?: string }[];
}) {
	if (!labels.length) return null;
	return (
		<div className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
			{labels.map((label) => (
				<span
					className="flex items-center gap-1.5 text-xs text-muted-foreground"
					data-testid="task-card-label"
					key={label.id}
				>
					<span
						className="size-2 shrink-0 rounded-full bg-(--c,var(--label))"
						style={{ "--c": label.color } as CSSProperties}
					/>
					<span className="max-w-32 truncate">{label.label}</span>
				</span>
			))}
		</div>
	);
}

const DUE = {
	overdue: [CalendarX, "text-destructive-foreground"],
	"due-soon": [CalendarClock, "text-warning-foreground"],
	"far-future": [Calendar, "text-muted-foreground"],
	completed: [CalendarCheck, "text-muted-foreground"],
} as const;

const ONE_DAY_MS = 1000 * 60 * 60 * 24;
/** How a finished ticket landed against its due date. As in the fork, `finished`
 * is only when it was changed last, which a later edit moves. */
function outcomeOf(due: string, finished: Date) {
	const diff = finished.getTime() - new Date(due).getTime();
	if (Math.abs(diff) <= ONE_DAY_MS) return "On time";
	return diff < 0 ? "Early" : "Late";
}

export function TaskDueDateBadge({
	due,
	shown,
	state,
	finished,
}: {
	due: string;
	/** The date as people read it. */
	shown: string;
	state: keyof typeof DUE;
	finished: Date;
}) {
	const [Icon, color] = DUE[state];
	return (
		<div
			className={cn(
				"flex items-center gap-1 whitespace-nowrap text-xs tabular-nums",
				color,
			)}
			title={state === "overdue" ? `Late ${shown}` : undefined}
			data-due-state={state}
			data-testid="task-due-date"
		>
			<Icon className="h-3 w-3" />
			<span>{shown}</span>
			{state === "completed" && <span>· {outcomeOf(due, finished)}</span>}
		</div>
	);
}

/** Nobody has to pick up a closed ticket, so it does not warn. */
export function Unassigned({ closed }: { closed: boolean }) {
	return (
		<div
			aria-label="Unassigned"
			className={cn(
				"flex h-5 w-5 items-center justify-center rounded-full border border-current border-dashed",
				closed ? "text-muted-foreground" : "text-warning-foreground",
			)}
			data-testid="task-assignee-unassigned"
			role="img"
			title="Unassigned"
		>
			<User className="size-3" />
		</div>
	);
}

const AVATAR_TONES = [
	"bg-tone-rose/15 text-tone-rose-ink",
	"bg-tone-amber/15 text-tone-amber-ink",
	"bg-tone-sky/15 text-tone-sky-ink",
	"bg-tone-emerald/15 text-tone-emerald-ink",
	"bg-tone-violet/15 text-tone-violet-ink",
	"bg-tone-indigo/15 text-tone-indigo-ink",
] as const;

/** The round picture of a card. By the id, so that somebody keeps their colour
 * under another name. */
export function avatarClass(id: string) {
	let hash = 0;
	for (const unit of id.trim().toLowerCase().split(""))
		hash = ((hash << 5) - hash + unit.charCodeAt(0)) | 0;
	return cn(
		"h-5 w-5 rounded-full border border-border/30 text-xs font-medium",
		AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length],
	);
}
