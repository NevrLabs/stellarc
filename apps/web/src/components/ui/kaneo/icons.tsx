/*
 * Copied from the Kaneo fork, https://github.com/IEatCodeDaily/kaneo @ b2d3fe7f:
 *   apps/web/src/lib/priority.tsx
 *   apps/web/src/lib/column.tsx
 *   apps/web/src/constants/column-icons.ts
 * MIT License, Copyright (c) 2024 Andrej Acevski. The full text: apps/web/NOTICE.
 */
import { cn } from "cn";
import { Circle, CircleDot, CircleX, Search } from "lucide-react";

/** Bars lit per level; urgent has a shape of its own. */
const LIT: Record<string, number> = { low: 1, medium: 2, high: 3 };

export function PriorityIcon({
	priority,
	label,
}: {
	priority: string;
	label: string;
}) {
	const lit = LIT[priority] ?? 0;
	return (
		<span aria-label={label} className="shrink-0" role="img" title={label}>
			{priority === "urgent" ? (
				<svg
					aria-hidden="true"
					className="size-3.5 text-priority-urgent"
					viewBox="0 0 16 16"
				>
					<rect fill="currentColor" height="14" rx="3" width="14" x="1" y="1" />
					<path
						d="M8 4.5v4M8 11.4v.1"
						stroke="var(--view)"
						strokeLinecap="round"
						strokeWidth="2"
					/>
				</svg>
			) : (
				<svg
					aria-hidden="true"
					className="size-3.5 text-muted-foreground"
					fill="currentColor"
					viewBox="0 0 16 16"
				>
					{[1, 2, 3].map((bar) => (
						<rect
							height={lit ? bar * 4 : 2}
							key={bar}
							opacity={bar > lit ? 0.35 : undefined}
							rx="1"
							width="3.4"
							x={bar * 5 - 4}
							y={lit ? 14 - bar * 4 : 8}
						/>
					))}
				</svg>
			)}
		</span>
	);
}

function DoneIcon({ className }: { className?: string }) {
	return (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={2}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
			aria-hidden="true"
			data-testid="column-done-icon"
		>
			<circle cx="12" cy="12" r="10" />
			{/* r=7 against the r=10 ring keeps a visible ring of background. */}
			<circle cx="12" cy="12" r="7" fill="currentColor" stroke="none" />
		</svg>
	);
}

/** By Stellarc's word for how a status looks. Its cross for what was canceled is
 * not the fork's, which draws that as a red ban sign. */
const COLUMN_ICONS = new Map<
	string,
	readonly [typeof Circle | typeof DoneIcon, string]
>([
	["todo", [Circle, "text-column-todo"]],
	["progress", [CircleDot, "text-column-progress"]],
	["review", [Search, "text-column-review"]],
	["done", [DoneIcon, "text-column-done"]],
	["canceled", [CircleX, "text-muted-foreground"]],
] as const);

export function ColumnIcon({ look, color }: { look: string; color?: string }) {
	const [Icon, hue] = COLUMN_ICONS.get(look) ?? [
		Circle,
		"text-muted-foreground",
	];
	return (
		<span
			className={`sti sti-${look}`}
			style={{ "--c": color } as React.CSSProperties}
		>
			<Icon className={cn("h-4 w-4", color ? "text-(--c)" : hue)} />
		</span>
	);
}
