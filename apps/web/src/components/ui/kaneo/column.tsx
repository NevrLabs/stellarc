/*
 * Copied from the Kaneo fork, https://github.com/IEatCodeDaily/kaneo @ b2d3fe7f:
 *   apps/web/src/components/kanban-board/index.tsx
 *   apps/web/src/components/kanban-board/column/index.tsx
 *   apps/web/src/components/kanban-board/column/column-header.tsx
 *   apps/web/src/components/kanban-board/column/column-dropzone.tsx
 *   apps/web/src/components/ui/button.tsx
 * MIT License, Copyright (c) 2024 Andrej Acevski. The full text: apps/web/NOTICE.
 * The look only: dragging and what a column holds are Stellarc's.
 */
import { Button } from "@base-ui/react/button";
import { cn } from "cn";
import { Plus } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

export function Columns({ children }: { children: ReactNode }) {
	return (
		<div className="min-h-0 flex-1 overflow-x-auto [-webkit-overflow-scrolling:touch]">
			<div className="flex h-full min-w-max gap-3 px-4 pt-1 pb-4">
				{children}
			</div>
		</div>
	);
}

/** A column, whose cards scroll below its header. */
export function Column({
	icon,
	name,
	count,
	onAdd,
	over,
	scrollId,
	children,
	...props
}: Omit<ComponentProps<"section">, "className"> & {
	icon: ReactNode;
	name: string;
	count: number;
	onAdd?: () => void;
	/** A card that is held is above it. */
	over?: boolean;
	/** What its scroll position is kept by. */
	scrollId: string;
}) {
	return (
		<section
			{...props}
			aria-label={name}
			className="h-full w-75 shrink-0 sm:w-68"
		>
			<div className="group relative flex h-full min-h-0 w-full flex-col">
				<div
					className="flex h-9 shrink-0 items-center justify-between gap-2 pl-1"
					data-testid="board-column-header"
				>
					<div className="flex min-w-0 items-center gap-2">
						<span className="text-muted-foreground">{icon}</span>
						<span className="truncate text-ui font-medium text-foreground">
							{name}
						</span>
						<span
							className="text-xs text-muted-foreground tabular-nums"
							data-testid="board-column-count"
						>
							{count}
						</span>
					</div>
					<div className="flex items-center">
						{onAdd && (
							<Button
								aria-label="Add ticket"
								title="Add ticket"
								onClick={onAdd}
								className="relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent text-muted-foreground outline-none transition-[box-shadow,scale] duration-150 ease-out hover:bg-accent active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background sm:size-6 [&_svg]:-mx-0.5 [&_svg]:size-4 [&_svg]:opacity-80 sm:[&_svg]:size-3.5"
							>
								<Plus />
							</Button>
						)}
					</div>
				</div>
				<div
					className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden [-webkit-overflow-scrolling:touch]"
					data-scroll-restoration-id={scrollId}
					data-scroller=""
				>
					<div
						className={cn(
							"min-h-full rounded-lg transition-colors duration-100",
							over && "bg-accent/25",
						)}
					>
						<div className="flex flex-col gap-2 transition-[translate,opacity] duration-150 ease-out starting:-translate-y-1 starting:opacity-0 motion-reduce:starting:translate-y-0">
							{children}
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}

export function EmptyColumn({ children }: { children: ReactNode }) {
	return (
		<div className="px-1 py-2 text-xs text-muted-foreground">{children}</div>
	);
}
