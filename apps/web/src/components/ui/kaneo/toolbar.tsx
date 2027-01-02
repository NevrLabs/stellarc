/*
 * Copied from the Kaneo fork, https://github.com/IEatCodeDaily/kaneo @ b2d3fe7f:
 *   apps/web/src/components/common/board-layout.tsx
 *   apps/web/src/components/common/layout.tsx
 *   apps/web/src/components/common/view-tabs.tsx
 *   apps/web/src/components/common/toolbar-button.tsx
 *   apps/web/src/components/common/header/board-crumb-select.tsx
 *   apps/web/src/components/board/board-toolbar.tsx
 *   apps/web/src/components/ui/button.tsx
 * MIT License, Copyright (c) 2024 Andrej Acevski. The full text: apps/web/NOTICE.
 * The look only: what it shows and does is Stellarc's. An open menu is
 * `data-popup-open` here, as Base UI has it, and not `data-open`.
 */
import { Button } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { ChevronsUpDown, X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

/** The first row: where this is and its views, then what can be done. */
export function BoardHeader({
	children,
	actions,
}: {
	children: ReactNode;
	actions: ReactNode;
}) {
	return (
		<header
			data-testid="board-header"
			className="sticky top-0 z-10 flex h-11 shrink-0 items-center gap-2 border-b border-border/80 px-2"
		>
			<div className="@container/toolbar flex w-full min-w-0 items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">{children}</div>
				<div className="flex min-w-0 shrink-0 items-center gap-2">
					{actions}
				</div>
			</div>
		</header>
	);
}

/** The second row: filters, then how the tickets are shown. */
export function BoardToolbar({
	children,
	actions,
}: {
	children: ReactNode;
	actions: ReactNode;
}) {
	return (
		<div
			className="@container/toolbar min-w-0 shrink-0"
			data-testid="board-toolbar"
		>
			<div className="flex min-h-10 items-center px-2 py-1.5 md:px-3">
				<div className="flex w-full min-w-0 items-start justify-between gap-2">
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
						{children}
					</div>
					<div className="flex shrink-0 items-center gap-1">{actions}</div>
				</div>
			</div>
		</div>
	);
}

const buttonVariants = cva(
	"relative inline-flex h-7 shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-md border px-2 text-xs font-medium outline-none transition-[box-shadow,scale] duration-150 ease-out active:scale-[0.97] data-popup-open:scale-[0.97] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background data-disabled:cursor-default data-disabled:opacity-64 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg]:pointer-events-none [&_svg]:-mx-0.5 [&_svg]:shrink-0",
	{
		variants: {
			variant: {
				default:
					"gap-1.5 not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)] border-primary bg-primary text-primary-foreground shadow-primary/24 shadow-xs hover:bg-primary/90 active:shadow-none data-disabled:shadow-none",
				ghost:
					"gap-1.5 border-transparent text-muted-foreground hover:bg-accent hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground",
				applied:
					"gap-1.5 border-transparent bg-primary-soft text-primary-soft-foreground hover:bg-primary-soft data-popup-open:bg-primary-soft data-popup-open:ring-1 data-popup-open:ring-input",
				crumb:
					"min-w-0 shrink justify-between gap-2.5 border-transparent text-foreground hover:bg-accent data-popup-open:bg-accent",
			},
		},
	},
);

/** One compact control; the toolbar's available width, not the viewport, hides
 * labels. Its name is then in `title`, which covers nothing in the page. */
export function ToolbarButton({
	icon,
	label,
	variant = "ghost",
	...props
}: Omit<ComponentProps<typeof Button>, "children" | "className"> &
	VariantProps<typeof buttonVariants> & { icon: ReactNode; label: string }) {
	return (
		<Button
			focusableWhenDisabled
			aria-label={label}
			title={label}
			{...props}
			className={buttonVariants({ variant })}
		>
			{icon}
			<span className="hidden max-w-32 truncate @3xl/toolbar:inline">
				{label}
			</span>
		</Button>
	);
}

/** The organization. Its name gives way first, the sidebar has it too. */
export function CrumbLink(props: ComponentProps<"a">) {
	return (
		<>
			<a
				{...props}
				className={cn(
					buttonVariants({ variant: "crumb" }),
					"hidden @3xl/toolbar:inline-flex",
				)}
			>
				<span className="truncate text-left">{props.children}</span>
			</a>
			<span className="hidden text-faint-foreground text-xs @3xl/toolbar:inline">
				/
			</span>
		</>
	);
}

/** The board, which opens the list of all boards. */
export function CrumbButton({
	name,
	...props
}: Omit<ComponentProps<typeof Button>, "children" | "className"> & {
	name: string;
}) {
	return (
		<Button {...props} className={buttonVariants({ variant: "crumb" })}>
			<span className="truncate text-left">{name}</span>
			<ChevronsUpDown className="size-3 text-muted-foreground" />
		</Button>
	);
}

/** A button of only an icon at the end of the first row. */
export function HeaderButton(
	props: Omit<ComponentProps<typeof Button>, "className">,
) {
	return (
		<Button
			{...props}
			className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground [&_svg]:size-3.5"
		/>
	);
}

export function ViewTabs(props: ComponentProps<"div">) {
	return (
		<div
			className="max-w-full shrink-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
			data-testid="view-tabs-scroller"
		>
			<div
				{...props}
				className="inline-flex min-w-0 items-center gap-1"
				role="tablist"
			/>
		</div>
	);
}

/** Where the row is not wide, all but the open one are icons. The fork asks the
 * window for 1536px; the row is 1262px wide there, and is asked here, because the
 * side panel takes its room from the row and not from the window. */
export function ViewTab({
	icon,
	label,
	active,
	...props
}: Omit<ComponentProps<"a">, "children" | "className"> & {
	icon: ReactNode;
	label: string;
	active: boolean;
}) {
	return (
		<a
			aria-label={label}
			title={label}
			{...props}
			aria-selected={active}
			className={cn(
				"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors [&_svg]:size-3.5",
				active
					? "bg-secondary text-secondary-foreground"
					: "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
			)}
			role="tab"
		>
			{icon}
			<span
				className={active ? undefined : "hidden @min-[1262px]/toolbar:inline"}
			>
				{label}
			</span>
		</a>
	);
}

/** A filter that is set. `title` has all its values, also those only counted. */
export function ActiveFilterChip({
	subject,
	operator,
	icons,
	value,
	title,
	disabled,
	onClear,
}: {
	subject: string;
	operator: string;
	icons: { id: string; node: ReactNode }[];
	value: ReactNode;
	title: string;
	disabled: boolean;
	onClear: () => void;
}) {
	return (
		<div
			className="inline-flex h-11 min-w-0 items-center rounded-md bg-accent text-xs sm:h-7"
			data-testid="filter-chip"
			title={title}
		>
			<span className="pl-2 font-medium text-foreground">{subject}</span>
			<span className="shrink-0 px-1.5 text-muted-foreground">{operator}</span>
			<span className="inline-flex min-w-0 items-center gap-1.5 text-foreground">
				{icons.length > 0 && (
					<span className="inline-flex shrink-0 items-center -space-x-1.5">
						{icons.slice(0, 3).map(({ id, node }) => (
							<span
								key={id}
								className="inline-flex size-4 items-center justify-center overflow-hidden rounded-full bg-background [&>*]:max-h-4 [&>*]:max-w-4"
							>
								{node}
							</span>
						))}
					</span>
				)}
				<span className="truncate">{value}</span>
			</span>
			<button
				aria-label={`Clear ${subject}`}
				aria-disabled={disabled}
				className="inline-flex size-11 shrink-0 items-center justify-center rounded-r-md text-muted-foreground hover:text-foreground aria-disabled:opacity-64 sm:size-7"
				onClick={onClear}
				type="button"
			>
				<X className="h-3.5 w-3.5" />
			</button>
		</div>
	);
}
