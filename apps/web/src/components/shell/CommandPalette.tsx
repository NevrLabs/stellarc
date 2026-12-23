import { useHotkeys } from "@tanstack/react-hotkeys";
import { type ComponentProps, type MouseEvent, useState } from "react";
import { APPS } from "@/apps";
import { type Target, useOpen } from "@/components/shell/nav";
import { Tip } from "@/components/shell/Tip";
import {
	Command,
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/components/ui/command";
import { Ico } from "@/components/ui/icon";
import { useEntities } from "@/data/entities";
import { useOwners, useSections } from "@/data/queries";

interface Hit {
	id: string;
	label: string;
	icon: string;
	meta?: string;
	target: Target;
}

/** Every app, sidebar item and entity, grouped by app. */
function useSearchGroups() {
	const entities = [...useEntities().values()];
	const owners = useOwners() ?? [];
	const sections = useSections() ?? [];

	const apps: Hit[] = APPS.map((a) => ({
		id: `app:${a.id}`,
		label: a.label,
		icon: a.icon,
		target: { view: a.id, item: a.item },
	}));
	const itemsOf = (app: (typeof APPS)[number]): Hit[] => [
		...sections
			.filter((s) => s.view === app.id)
			.flatMap((s) => s.items)
			// Favorites point at items already listed under their own app.
			.filter((it) => !it.ref)
			.map((it) => ({
				id: `${app.id}:${it.id}`,
				label: it.label,
				icon: it.icon ?? app.icon,
				target: { view: app.id, item: it.id },
			})),
		...entities
			.filter((e) => e.target.view === app.id)
			.map((e) => ({
				id: `${app.id}:${e.id}`,
				label: e.short ? `${e.short} ${e.label}` : e.label,
				icon: e.icon,
				meta: [e.kind, owners.find((o) => o.id === e.owner)?.name]
					.filter(Boolean)
					.join(", "),
				target: e.target,
			})),
	];
	return [
		{ label: "Apps", hits: apps },
		...APPS.map((a) => ({ label: a.label, hits: itemsOf(a) })),
	];
}

/** Search box and results; shared by the Ctrl+K dialog and Home › Search. */
export function SearchCommand({
	onPick,
	listClassName,
	...query
}: {
	onPick?: () => void;
	listClassName?: ComponentProps<typeof CommandList>["className"];
} & Pick<ComponentProps<typeof Command>, "query" | "onQueryChange">) {
	const open = useOpen();
	const groups = useSearchGroups();
	return (
		<Command {...query}>
			<CommandInput placeholder="Search everything" autoFocus />
			<CommandEmpty>No matches</CommandEmpty>
			<CommandList className={listClassName}>
				{groups.map((g) => (
					<CommandGroup key={g.label} heading={g.label}>
						{g.hits.map((h) => {
							const link = open(h.target);
							// Enter clicks the highlighted result, so the link does it all.
							const props = {
								...link,
								tabIndex: -1,
								onClick: (e: MouseEvent) => {
									link.onClick(e);
									if (e.defaultPrevented) onPick?.();
								},
							};
							return (
								<CommandItem
									key={h.id}
									value={h.id}
									label={h.label}
									render={<a {...props} />}
								>
									<Ico n={h.icon} sm />
									<span className="min-w-0 flex-1 truncate">{h.label}</span>
									{h.meta && <span className="text-dim">{h.meta}</span>}
								</CommandItem>
							);
						})}
					</CommandGroup>
				))}
			</CommandList>
		</Command>
	);
}

/** The rail's search button and Ctrl/Cmd+K. */
export function CommandPalette() {
	const [open, setOpen] = useState(false);
	useHotkeys([{ hotkey: "Mod+K", callback: () => setOpen((o) => !o) }]);
	return (
		<>
			<Tip label="Search (Ctrl K)" side="right">
				<button
					type="button"
					className="v"
					data-testid="search"
					onClick={() => setOpen(true)}
				>
					<Ico n="search" />
					<span className="lb">Search</span>
				</button>
			</Tip>
			<CommandDialog
				open={open}
				onOpenChange={setOpen}
				title="Search"
				description="Jump to an app or item"
				className="sm:max-w-lg"
			>
				<SearchCommand onPick={() => setOpen(false)} />
			</CommandDialog>
		</>
	);
}
