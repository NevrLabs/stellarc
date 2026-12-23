import { HoverPreview, usePeek } from "@/components/objects/Preview";
import { useTabId } from "@/components/shell/nav";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/ui/empty";
import { Ico } from "@/components/ui/icon";
import { useObjects, useOwners, useSidebarSections } from "@/data/queries";
import type { Owner, OwnerKind, ViewId } from "@/fixtures/data";
import { useKept } from "@/state/tabs";

const KIND_ICON: Record<OwnerKind, string> = {
	individual: "user",
	team: "users",
	org: "building",
};

/** Also the order owners are listed in. */
const FILTERS: [OwnerKind | "all", string][] = [
	["all", "All"],
	["individual", "Individual"],
	["team", "Team"],
	["org", "Org"],
];

function OwnerLabel({ owner }: { owner: Owner }) {
	return (
		<span className="owner">
			<Ico n={KIND_ICON[owner.kind]} sm />
			{owner.name}
		</span>
	);
}

/** The owner, next to a page title. */
export function OwnerChip({ owner }: { owner: Owner }) {
	return (
		<span className="chip" title={`Owned by ${owner.name}`}>
			<Ico n={KIND_ICON[owner.kind]} sm />
			{owner.name}
		</span>
	);
}

const MINUTES: Record<string, number> = { m: 1, h: 60, d: 1440, w: 10080 };
/** "3h" in minutes; "now" is 0. */
const age = (when: string) =>
	Number.parseInt(when, 10) * MINUTES[when.at(-1) ?? ""] || 0;

const OVERVIEW_ROWS = 12;

/**
 * What an app holds, filtered by who owns it. One type is grouped by owner;
 * the overview is one short list of what changed last, across every type.
 */
export function ObjectList({ view, type }: { view: ViewId; type: string }) {
	const [kind, setKind] = useKept<OwnerKind | "all">(
		`${useTabId()}/owner/${view}/${type}`,
		"all",
	);
	const peek = usePeek();
	const allOwners = useOwners();
	const items = (useSidebarSections(view) ?? []).flatMap((s) => s.items);
	const owners = FILTERS.flatMap(([id]) =>
		(allOwners ?? []).filter(
			(o) => o.kind === id && (kind === "all" || kind === id),
		),
	);
	const ownerOf = new Map(owners.map((o) => [o.id, o]));
	const overview = type === "overview";
	const title = overview
		? "Recently updated"
		: (items.find((it) => it.id === type)?.label ?? type);
	const owned = (useObjects() ?? []).filter(
		(o) =>
			ownerOf.has(o.ownerId) &&
			(overview ? items.some((it) => it.id === o.type) : o.type === type),
	);
	const objects = overview
		? [...owned]
				.sort((a, b) => age(a.updated) - age(b.updated))
				.slice(0, OVERVIEW_ROWS)
		: owned;

	const groups = overview
		? [{ id: "recent", head: null, rows: objects }]
		: owners.map((o) => ({
				id: o.id,
				head: <OwnerLabel owner={o} />,
				rows: objects.filter((x) => x.ownerId === o.id),
			}));

	return (
		<main className="work">
			<div className="toolbar">
				<div className="crumbs">
					<b>{title}</b>
					{!overview && <span className="k">{objects.length}</span>}
				</div>
				<span className="sp" />
				<fieldset className="seg" aria-label="Owner">
					{FILTERS.map(([id, label]) => (
						<button
							key={id}
							type="button"
							className={kind === id ? "on" : ""}
							aria-pressed={kind === id}
							onClick={() => setKind(id)}
						>
							{label}
						</button>
					))}
				</fieldset>
			</div>
			<div className="vp" data-testid="object-list">
				{groups
					.filter((g) => g.rows.length)
					.map((g) => (
						<section key={g.id}>
							{g.head && (
								<div className="lgroup-h">
									{g.head}
									<span className="n">{g.rows.length}</span>
								</div>
							)}
							{g.rows.map((o) => {
								const owner = ownerOf.get(o.ownerId);
								return (
									<HoverPreview key={o.id} id={o.id}>
										<a
											className={`orow ${overview ? "" : "grouped"}`}
											data-testid="object-row"
											data-key={o.id}
											{...peek(o.id)}
										>
											{o.status ? (
												<span className={`st ${o.status}`} />
											) : (
												<Ico
													n={items.find((it) => it.id === o.type)?.icon ?? ""}
													sm
												/>
											)}
											<span className="t">{o.label}</span>
											<span className="sub-t">{o.sub}</span>
											{overview && owner && <OwnerLabel owner={owner} />}
											<span className="due">{o.updated}</span>
										</a>
									</HoverPreview>
								);
							})}
						</section>
					))}
				{objects.length === 0 && (
					<Empty>
						<EmptyHeader>
							<EmptyTitle>No {title.toLowerCase()} here</EmptyTitle>
							<EmptyDescription>
								Nothing of this type has that kind of owner.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				)}
			</div>
		</main>
	);
}
