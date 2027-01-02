import { useRouter } from "@tanstack/react-router";
import { useStore } from "@tanstack/react-store";
import { type ComponentProps, type ReactNode, useState } from "react";
import { Prio, Sti } from "@/components/board/BoardWorkspace";
import { Confirm } from "@/components/board/TicketBody";
import { FormDialog } from "@/components/board/TicketPicks";
import { Avatar, PersonName } from "@/components/objects/Person";
import { parseUrl, type Target, useGo } from "@/components/shell/nav";
import { Tip } from "@/components/shell/Tip";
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
import { Menu, MenuGroup, MenuItem, MenuSeparator } from "@/components/ui/menu";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Clash, type SavedView, type Shows, useTracker } from "@/data/boards";
import { useBoardStatuses, useLabels, useMe } from "@/data/queries";
import { type Refused, say } from "@/data/server";
import type { Priority, Ticket } from "@/fixtures/data";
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
	["status", { label: "Status", icon: "circle-dot" }],
	["priority", { label: "Priority", icon: "signal-high" }],
	["assignee", { label: "Assignee", icon: "user" }],
	["label", { label: "Label", icon: "hash" }],
	["due", { label: "Due", icon: "calendar" }],
]);
const fieldOf = (field: string) =>
	FIELDS.get(field) ?? { label: "Unknown filter", icon: "filter" };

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
		name: known.get(id)?.name ?? id,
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
	return (
		<Popover>
			<Tip label="Filter" side="bottom">
				<PopoverTrigger
					disabled={locked}
					render={
						<Button
							variant="ghost"
							size="sm"
							aria-label="Filter"
							focusableWhenDisabled
						>
							<Ico n="filter" sm />
							<span className="roomy">Filter</span>
						</Button>
					}
				/>
			</Tip>
			<PopoverContent align="end" className="w-64" aria-label="Filter">
				{/* The list has its own space around it. */}
				<div className="-m-2">
					<FilterList
						boardId={boardId}
						tickets={tickets}
						filter={filter}
						onPick={onPick}
					/>
				</div>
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
							heading={`${fieldOf(field).label}${full ? `: no more than ${MAX_VALUES}` : ""}`}
						>
							{[...all, ...gone].map(({ value, name, icon, shown }) => (
								<CommandItem
									key={value}
									value={`${field}:${value}`}
									label={name}
									keywords={[fieldOf(field).label]}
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

export function DisplayPick({
	display,
	ordered,
	columns,
	locked,
	onPick,
}: {
	display: Display;
	/** Its tickets can be sorted. A timeline goes by the dates. */
	ordered: boolean;
	/** What of it can be empty, if anything. */
	columns?: "columns" | "groups";
	locked: boolean;
	onPick: (display: Display) => void;
}) {
	const order = display.order ?? "manual";
	return (
		<Menu
			variant="quiet"
			align="end"
			label="Display"
			disabled={locked}
			trigger={
				<>
					<Ico n="sliders-horizontal" sm />
					<span className="roomy" aria-hidden>
						Display
					</span>
				</>
			}
		>
			{ordered && (
				<>
					<MenuGroup label="Order">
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
					<MenuSeparator />
				</>
			)}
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

/** How many values of a field are named before the rest is counted. */
const NAMED = 3;

/** The filters that are set, and what can be done with them. */
export function FilterRow({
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
		<section className="filters" aria-label="Filters">
			{Object.entries(filter).map(([field, values]) => {
				const { label, icon } = fieldOf(field);
				const { [field]: _, ...others } = filter;
				return (
					<span className="fchip" key={field}>
						<Ico n={icon} sm />
						<span className="t">
							{label}:{" "}
							{values.slice(0, NAMED).map((value, i) => {
								const { name, shown } = optionOf(field, value);
								return (
									<span key={value}>
										{i > 0 && ", "}
										{shown ?? name}
									</span>
								);
							})}
							{values.length > NAMED && ` and ${values.length - NAMED} more`}
						</span>
						<button
							type="button"
							className="x"
							aria-label={`Remove filter: ${label}`}
							aria-disabled={locked}
							onClick={() => onPick({ filter: others })}
						>
							<Ico n="x" sm />
						</button>
					</span>
				);
			})}
			{!saved && (
				<Button
					variant="ghost"
					size="sm"
					onClick={() => onPick({ filter: {} })}
				>
					Clear filters
				</Button>
			)}
			{saved && changed && (
				<span className="unsaved">
					<span className="faint">Not saved</span>
					<Button
						variant="ghost"
						size="sm"
						disabled={locked}
						focusableWhenDisabled
						onClick={undo}
					>
						Undo changes
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={locked}
						focusableWhenDisabled
						onClick={() => save(saved)}
					>
						{locked ? "Saving" : "Save to view"}
					</Button>
				</span>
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
	const go = useGo();
	return (
		<FormDialog
			title="New view"
			action="Save view"
			onClose={onClose}
			onSubmit={async (text) => {
				const bview = await tracker.createView(boardId, {
					...shows,
					label: text("name"),
					kind,
				});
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

/** Rename and delete, beside the tabs of a board's views. */
export function ViewMenu({
	view,
	changed,
}: {
	view: SavedView;
	/** That it is not saved is said right below. */
	changed: boolean;
}) {
	const tracker = useTracker();
	const go = useGo();
	/** The name as it was when Rename was pressed, while the form is open. */
	const [from, setFrom] = useState<string>();
	const [deleting, setDeleting] = useState(false);
	return (
		<>
			<Menu
				variant="icon"
				label="View actions"
				tip={!changed}
				trigger={<Ico n="more-horizontal" sm />}
			>
				<MenuItem onClick={() => setFrom(view.label)}>
					<Ico n="square-pen" sm />
					Rename
				</MenuItem>
				<MenuItem onClick={() => setDeleting(true)}>
					<Ico n="trash" sm />
					Delete
				</MenuItem>
			</Menu>
			{from !== undefined && (
				<FormDialog
					title="Rename view"
					action="Rename"
					again
					onClose={() => setFrom(undefined)}
					onSubmit={async (text) => {
						try {
							await tracker.renameView(view.id, text("name"), from);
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
			{deleting && (
				<Confirm
					title={`Delete the view "${view.label}"?`}
					onYes={() => {
						tracker.deleteView(view);
						go({ view: "resources", item: view.boardId });
					}}
					onClose={() => setDeleting(false)}
				>
					It is gone for everybody. The tickets stay as they are.
				</Confirm>
			)}
		</>
	);
}
