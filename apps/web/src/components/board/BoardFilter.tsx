import { useRouter } from "@tanstack/react-router";
import { useStore } from "@tanstack/react-store";
import { ArrowDownAZ, ArrowUpAZ, Eye, Filter, Layers } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";
import { BoardSti, Prio, Sti } from "@/components/board/BoardWorkspace";
import { Confirm } from "@/components/board/TicketBody";
import { FormDialog } from "@/components/board/TicketPicks";
import { Avatar, PersonName } from "@/components/objects/Person";
import { parseUrl, type Target, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/components/ui/command";
import { Ico } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { PriorityIcon } from "@/components/ui/kaneo/icons";
import { avatarClass } from "@/components/ui/kaneo/task-card";
import { ActiveFilterChip, ToolbarButton } from "@/components/ui/kaneo/toolbar";
import { Menu, MenuGroup, MenuItem, MenuSeparator } from "@/components/ui/menu";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { shapeOf } from "@/data/board-views";
import { Clash, type SavedView, type Shows, useTracker } from "@/data/boards";
import { useBoardStatuses, useLabels, useMe } from "@/data/queries";
import { type Refused, say } from "@/data/server";
import type { BoardView, Priority, Ticket } from "@/fixtures/data";
import {
	type Display,
	DUE,
	type Filters,
	ME,
	NONE,
	ORDERS,
	sameDisplay,
	sameFilters,
} from "@/lib/board-filter";
import { PRIORITY_LABELS } from "@/lib/icons";
import { MAX_VALUES } from "../../../../../packages/contracts/src/tracker";

/*
 * What a board shows: filters, order, and the views that people save of them.
 * What is set is in the address until it is saved.
 */

/** Whether what is set shows something else than the view itself. */
export const differs = (set: Partial<Shows>, own: Shows) =>
	!sameFilters(set.filter ?? own.filter, own.filter) ||
	!sameDisplay(set.display ?? own.display, own.display);

/** Shows the board that is open in another way, which the address then says. On a
 * saved view it also says what looks like the view itself: the view may be another
 * one by now, and then that is a change. `from` is the version it began from. */
export function useSetShows(own: Shows & { version?: number }) {
	const router = useRouter();
	const go = useGo();
	return ({ filter, display }: Partial<Shows>) => {
		const { href, state } = router.state.location;
		const at = parseUrl(href);
		const next = { filter: at.filter, display: at.display };
		const keep = own.version !== undefined;
		if (filter)
			next.filter =
				keep || !sameFilters(filter, own.filter) ? filter : undefined;
		if (display)
			next.display =
				keep || !sameDisplay(display, own.display) ? display : undefined;
		const from = differs(at, own) ? at.from : own.version;
		return go({ ...at, ...next, from }, { tab: state.tab });
	};
}

/** The view as it was saved. */
const UNSET = { filter: undefined, display: undefined, from: undefined };

const FIELDS = new Map([
	["status", "Status"],
	["priority", "Priority"],
	["assignee", "Assignee"],
	["label", "Labels"],
	["due", "Due date"],
]);
const fieldOf = (field: string) => FIELDS.get(field) ?? "Unknown filter";

interface Option {
	value: string;
	/** What it is found by. */
	name: string;
	icon?: ReactNode;
	shown?: ReactNode;
}

/** What can be chosen on a board, by field. */
function useOptions(boardId: string, tickets: Ticket[]) {
	const me = useMe();
	const statuses = useBoardStatuses(boardId) ?? [];
	const labels = useLabels() ?? [];
	const { people } = useTracker();
	const known = useStore(people.known, (all) => all);
	const named = (id: string): Option => ({
		value: id,
		name: known.has(id)
			? `${known.get(id)?.name ?? "Deleted user"}${known.get(id)?.active === false ? " (deactivated)" : ""}`
			: id,
		icon: <Avatar id={id} beside />,
		shown: <PersonName id={id} />,
	});
	const assigned = new Set(tickets.flatMap((t) => t.who ?? []));
	assigned.delete(me.id);
	const options = new Map<string, Option[]>([
		[
			"status",
			statuses.map((s) => ({
				value: s.id,
				name: s.label,
				icon: <Sti s={s.id} />,
			})),
		],
		[
			"priority",
			Object.entries(PRIORITY_LABELS).map(([value, name]) => ({
				value,
				name,
				icon: <Prio pri={value as Priority} />,
			})),
		],
		[
			"assignee",
			[
				{ value: ME, name: "Me", icon: <Avatar id={me.id} beside /> },
				{
					value: NONE,
					name: "Nobody",
					icon: <span className="av empty" />,
				},
				...[...assigned]
					.map(named)
					.sort((a, b) => a.name.localeCompare(b.name)),
			],
		],
		[
			"label",
			[
				...labels.map((l) => ({ value: l.id, name: l.label })),
				{ value: NONE, name: "No label" },
			],
		],
		["due", [...DUE].map(([value, name]) => ({ value, name }))],
	]);
	/** Also for what is gone, or was never there. */
	const optionOf = (field: string, value: string): Option => {
		const found = options.get(field)?.find((o) => o.value === value);
		if (found) return found;
		// Somebody without a ticket here, or who is not in the organization.
		if (field === "assignee") return named(value);
		const gone =
			field === "status" || field === "label"
				? `Deleted ${field}`
				: `Unknown: ${value}`;
		return { value, name: gone, shown: <i className="faint">{gone}</i> };
	};
	return { options, optionOf };
}

const toggled = (filter: Filters, field: string, value: string): Filters => {
	const { [field]: values = [], ...others } = filter;
	const next = values.includes(value)
		? values.filter((v) => v !== value)
		: [...values, value];
	return next.length ? { ...filter, [field]: next } : others;
};

export function FilterPick({
	boardId,
	tickets,
	filter,
	locked,
	onPick,
}: {
	boardId: string;
	tickets: Ticket[];
	filter: Filters;
	locked: boolean;
	onPick: (filter: Filters) => void;
}) {
	const set = Object.keys(filter).length > 0;
	return (
		<Popover>
			<PopoverTrigger
				disabled={locked}
				render={
					<ToolbarButton
						icon={<Filter className="size-3.5" />}
						label="Filter"
						variant={set ? "applied" : "ghost"}
					/>
				}
			/>
			<PopoverContent align="start" className="w-64" aria-label="Filter">
				{/* The list has its own space around it. */}
				<div className="-m-2">
					<FilterList
						boardId={boardId}
						tickets={tickets}
						filter={filter}
						onPick={onPick}
					/>
				</div>
				{set && (
					<Button variant="ghost" size="sm" onClick={() => onPick({})}>
						Clear all filters
					</Button>
				)}
			</PopoverContent>
		</Popover>
	);
}

/** Every value of every field: choosing one sets it, or takes it out. */
function FilterList({
	boardId,
	tickets,
	filter,
	onPick,
}: Omit<ComponentProps<typeof FilterPick>, "locked">) {
	const { options, optionOf } = useOptions(boardId, tickets);
	const fields = new Set([...options.keys(), ...Object.keys(filter)]);
	return (
		<Command>
			<CommandInput placeholder="Filter by" autoFocus />
			<CommandEmpty>No matches</CommandEmpty>
			<CommandList className="max-h-100">
				{[...fields].map((field) => {
					const set = Object.hasOwn(filter, field) ? filter[field] : [];
					const full = set.length >= MAX_VALUES;
					const all = options.get(field) ?? [];
					const gone = set
						.filter((value) => !all.some((o) => o.value === value))
						.map((value) => optionOf(field, value));
					return (
						<CommandGroup
							key={field}
							heading={`${fieldOf(field)}${full ? `: no more than ${MAX_VALUES}` : ""}`}
						>
							{[...all, ...gone].map(({ value, name, icon, shown }) => (
								<CommandItem
									key={value}
									value={`${field}:${value}`}
									label={name}
									keywords={[fieldOf(field)]}
									disabled={full && !set.includes(value)}
									data-checked={set.includes(value)}
									aria-checked={set.includes(value)}
									onSelect={() => onPick(toggled(filter, field, value))}
								>
									{icon}
									<span className="min-w-0 truncate">{shown ?? name}</span>
								</CommandItem>
							))}
						</CommandGroup>
					);
				})}
			</CommandList>
		</Command>
	);
}

/** In which order the tickets are. */
export function SortPick({
	display,
	locked,
	onPick,
}: {
	display: Display;
	locked: boolean;
	onPick: (display: Display) => void;
}) {
	const order = display.order ?? "manual";
	const name = order === "manual" ? undefined : ORDERS.get(order);
	// The most urgent and the newest first, as the fork draws "descending".
	const Icon =
		order === "priority" || order === "newest" ? ArrowDownAZ : ArrowUpAZ;
	return (
		<Menu
			disabled={locked}
			button={
				<ToolbarButton
					icon={<Icon className="size-3.5" />}
					label={name ?? "Sort"}
					aria-label={name ? `Sort: ${name}` : "Sort"}
					variant={name ? "applied" : "ghost"}
				/>
			}
		>
			<MenuGroup label="Sort by">
				{[...ORDERS].map(([value, name]) => (
					<MenuItem
						key={value}
						selected={value === order}
						onClick={() => onPick({ ...display, order: value })}
					>
						{name}
					</MenuItem>
				))}
			</MenuGroup>
		</Menu>
	);
}

export function DisplayPick({
	display,
	columns,
	locked,
	onPick,
}: {
	display: Display;
	/** What of it can be empty, if anything. */
	columns?: "columns" | "groups";
	locked: boolean;
	onPick: (display: Display) => void;
}) {
	return (
		<Menu
			align="end"
			disabled={locked}
			button={
				<ToolbarButton icon={<Eye className="size-3.5" />} label="Display" />
			}
		>
			<MenuItem
				selected={display.hideFinished}
				onClick={() =>
					onPick({ ...display, hideFinished: !display.hideFinished })
				}
			>
				Hide finished tickets
			</MenuItem>
			{columns && (
				<MenuItem
					selected={display.hideEmpty}
					onClick={() => onPick({ ...display, hideEmpty: !display.hideEmpty })}
				>
					Hide empty {columns}
				</MenuItem>
			)}
		</Menu>
	);
}

/** What a chip of the board page shows beside a name. */
const markOf = (field: string, value: string, me: string) => {
	if (field === "status") return <BoardSti s={value} />;
	if (field === "priority")
		return (
			<PriorityIcon priority={value} label={PRIORITY_LABELS[value] ?? value} />
		);
	const id = value === ME ? me : value;
	return field === "assignee" && value !== NONE ? (
		<Avatar id={id} className={avatarClass(id)} beside />
	) : undefined;
};

/** The filters that are set, and what can be done with them. */
export function ActiveFilters({
	boardId,
	tickets,
	filter,
	saved,
	changed,
	locked,
	onPick,
}: {
	boardId: string;
	tickets: Ticket[];
	filter: Filters;
	/** The view that is open, if somebody saved it. */
	saved?: SavedView;
	/** It is not shown as it was saved. */
	changed: boolean;
	/** It is being saved. */
	locked: boolean;
	onPick: (shows: Partial<Shows>) => void;
}) {
	const tracker = useTracker();
	const router = useRouter();
	const go = useGo();
	const me = useMe();
	const { optionOf } = useOptions(boardId, tickets);
	const undo = () => {
		const { href, state } = router.state.location;
		go({ ...parseUrl(href), ...UNSET }, { tab: state.tab });
	};
	const save = async (view: SavedView) => {
		const { filter, display, from } = parseUrl(router.state.location.href);
		/** Puts the address right, unless it is another one by now. After a look at
		 * another organization it can be the same and set anew. */
		const settle = async (next: Partial<Target>) => {
			if (!tracker.open()) return;
			const { href, state } = router.state.location;
			const at = parseUrl(href);
			const now = [at.bview, at.filter, at.display, at.from];
			if (
				JSON.stringify(now) === JSON.stringify([view.id, filter, display, from])
			)
				await go({ ...at, ...next }, { tab: state.tab, replace: true });
		};
		// What went wrong the last time is being done again.
		say("");
		tracker.saving.setState((ids) => new Set(ids).add(view.id));
		try {
			await tracker.changeView(view.id, { filter, display }, from);
			await settle(UNSET);
		} catch (error) {
			// What is there now is shown, and this is told, so the next press is meant.
			if ((error as Refused).tag === "Changed") {
				await tracker.refresh();
				const now = tracker.views.get(view.id);
				if (tracker.open() && !tracker.state.state.failed) {
					// As wanted already, as after a save whose answer was lost.
					if (now && !differs({ filter, display }, now))
						return await settle(UNSET);
					await settle({ from: now?.version });
				}
			}
			tracker.lost(
				`Your changes were not saved to the view "${view.label}"`,
				error,
			);
		} finally {
			tracker.saving.setState(
				(ids) => new Set([...ids].filter((id) => id !== view.id)),
			);
		}
	};
	return (
		<section className="contents" aria-label="Filters">
			{Object.entries(filter).map(([field, values]) => {
				const { [field]: _, ...others } = filter;
				const all = values.map((value) => optionOf(field, value));
				return (
					<ActiveFilterChip
						key={field}
						subject={fieldOf(field)}
						operator={field === "label" ? "include any of" : "is any of"}
						icons={values.flatMap((value) => {
							const node = markOf(field, value, me.id);
							return node ? { id: value, node } : [];
						})}
						value={
							all.length === 1 && field !== "label"
								? (all[0].shown ?? all[0].name)
								: `${all.length} selected`
						}
						title={`${fieldOf(field)}: ${all.map((o) => o.name).join(", ")}`}
						disabled={locked}
						onClear={() => onPick({ filter: others })}
					/>
				);
			})}
			{saved && changed && (
				<>
					<span className="text-xs text-muted-foreground">Not saved</span>
					<Button
						variant="ghost"
						disabled={locked}
						focusableWhenDisabled
						onClick={undo}
					>
						Undo changes
					</Button>
					<Button
						variant="outline"
						disabled={locked}
						focusableWhenDisabled
						onClick={() => save(saved)}
					>
						{locked ? "Saving" : "Save to view"}
					</Button>
				</>
			)}
		</section>
	);
}

const NameInput = ({ from }: { from?: string }) => (
	<label htmlFor="view-name">
		Name
		<Input
			id="view-name"
			name="name"
			required
			maxLength={100}
			autoComplete="off"
			defaultValue={from}
		/>
	</label>
);

/** Keeps what is shown now as a view of the board. */
export function NewView({
	boardId,
	kind,
	shows,
	onClose,
}: {
	boardId: string;
	kind: string;
	shows: Shows;
	onClose: () => void;
}) {
	const tracker = useTracker();
	const router = useRouter();
	const go = useGo();
	return (
		<FormDialog
			title="New view"
			action="Save view"
			onClose={onClose}
			onSubmit={async (text) => {
				const { href } = router.state.location;
				const bview = await tracker.createView(boardId, {
					...shows,
					label: text("name"),
					kind,
				});
				// Whoever went somewhere else meanwhile stays there.
				if (tracker.open() && router.state.location.href === href)
					go({ view: "resources", item: boardId, bview });
			}}
		>
			<NameInput />
			<small>
				Keeps this view with its filters and display options. Everybody who can
				see the tickets of this board can use it.
			</small>
		</FormDialog>
	);
}

/** Every view that is not one of the tabs: those that people saved, and what is
 * shown now can become one. The fork has none of them, so this is our own. */
export function ViewsPick({
	customs,
	views,
	current,
	linkTo,
	onSave,
}: {
	customs: BoardView[];
	views: SavedView[];
	/** The id of the one that is open. */
	current: string;
	linkTo: (id: string, kept?: boolean) => ComponentProps<"a">;
	/** Keeps what is shown now, if that can be. */
	onSave?: () => void;
}) {
	const tracker = useTracker();
	const go = useGo();
	const router = useRouter();
	/** The name as it was when Rename was pressed, while the form is open. */
	const [rename, setRename] = useState<{ id: string; name: string }>();
	const from = rename?.id === current ? rename.name : undefined;
	const setFrom = (name?: string) =>
		setRename(name ? { id: current, name } : undefined);
	const [deleting, setDeleting] = useState<string>();
	const view = views.find((v) => v.id === current);
	const name = view?.label ?? customs.find((v) => v.id === current)?.label;
	return (
		<>
			<Menu
				align="end"
				button={
					<ToolbarButton
						icon={<Layers className="size-3.5" />}
						label={name ?? "Views"}
						aria-label={name ? `Views: ${name}` : "Views"}
						variant={name ? "applied" : "ghost"}
					/>
				}
			>
				{customs.map((v) => (
					<MenuItem key={v.id} selected={v.id === current} link={linkTo(v.id)}>
						<Ico n={v.icon} sm />
						{v.label}
					</MenuItem>
				))}
				{views.length > 0 && (
					<MenuGroup label="Saved views">
						{views.map((v) => (
							<MenuItem
								key={v.id}
								selected={v.id === current}
								link={linkTo(v.id, true)}
							>
								<Ico n={shapeOf(v.kind).icon} sm />
								<span className="max-w-60 truncate">{v.label}</span>
							</MenuItem>
						))}
					</MenuGroup>
				)}
				{(onSave || view) && <MenuSeparator />}
				{onSave && (
					<MenuItem onClick={onSave}>
						<Ico n="plus" sm />
						Save current view
					</MenuItem>
				)}
				{view && (
					<>
						<MenuItem onClick={() => setFrom(view.label)}>
							<Ico n="square-pen" sm />
							Rename view
						</MenuItem>
						<MenuItem onClick={() => setDeleting(view.id)}>
							<Ico n="trash" sm />
							Delete view
						</MenuItem>
					</>
				)}
			</Menu>
			{view && from !== undefined && (
				<FormDialog
					title="Rename view"
					action="Rename"
					again
					onClose={() => setFrom(undefined)}
					onSubmit={async (text) => {
						try {
							const { href, state } = router.state.location;
							const at = parseUrl(href);
							const rename = await tracker.renameView(
								view.id,
								text("name"),
								from,
							);
							// Never endorse changes the draft hadn't seen before this rename.
							if (
								rename &&
								at.from === rename.before &&
								tracker.open() &&
								router.state.location.href === href
							)
								await go(
									{ ...at, from: rename.after },
									{ tab: state.tab, replace: true },
								);
							setFrom(text("name"));
						} catch (error) {
							if (error instanceof Clash) setFrom(error.now.title);
							throw error;
						}
					}}
				>
					<NameInput from={from} />
				</FormDialog>
			)}
			{view && deleting === current && (
				<Confirm
					title={`Delete the view "${view.label}"?`}
					onYes={() => {
						tracker.deleteView(view);
						go({ view: "resources", item: view.boardId });
					}}
					onClose={() => setDeleting(undefined)}
				>
					It is gone for everybody. The tickets stay as they are.
				</Confirm>
			)}
		</>
	);
}
