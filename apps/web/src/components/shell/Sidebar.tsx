import { useLiveQuery } from "@tanstack/react-db";
import { useState } from "react";
import { appById } from "@/apps";
import { NewBoard } from "@/components/board/BoardForms";
import { SessionList, ViewMenu } from "@/components/home/SessionList";
import { useOpen } from "@/components/shell/nav";
import { Tip } from "@/components/shell/Tip";
import { Usage } from "@/components/shell/Usage";
import { Ico } from "@/components/ui/icon";
import { recentCollection } from "@/data/collections";
import { useEntities } from "@/data/entities";
import { useObjects, useSidebarSections } from "@/data/queries";
import type { SidebarItem, ViewId } from "@/fixtures/data";
import { SAMPLE } from "@/lib/sample";

function SidebarRow({
	view,
	item,
	active,
}: {
	view: ViewId;
	item: SidebarItem;
	active: boolean;
}) {
	const open = useOpen();
	return (
		<a
			className={`row top ${active ? "on" : ""}`}
			data-testid="side-row"
			data-item={item.id}
			aria-current={active ? "page" : undefined}
			{...open(item.ref ?? { view, item: item.id })}
		>
			{item.icon && <Ico n={item.icon} sm />}
			<span className="t">{item.label}</span>
			{item.count ? <span className="n">{item.count}</span> : null}
		</a>
	);
}

function RecentFooter() {
	const recent = useLiveQuery({
		query: (q) =>
			q.from({ item: recentCollection }).orderBy(({ item }) => item.id, "asc"),
	}).data;
	const open = useOpen();
	return (
		<div className="recent" data-testid="recent-footer">
			<div className="recent-h">
				<span>Recent</span>
			</div>
			{(recent ?? []).map((r) => (
				<a
					key={r.id}
					className="row rrow"
					data-testid="recent-row"
					{...open(r.ref)}
				>
					<Ico n={r.icon} sm />
					<span className="t">{r.label}</span>
					<span className="when">{r.when}</span>
				</a>
			))}
		</div>
	);
}

/** Home's less used pages, as icons at the bottom. */
function HomeFooter({ activeItem }: { activeItem?: string }) {
	const open = useOpen();
	return (
		<div className="side-foot" data-testid="side-foot">
			<Tip label="My tickets" side="top">
				<a
					className={`ib ${activeItem === "mine" ? "on" : ""}`}
					data-item="mine"
					aria-current={activeItem === "mine" ? "page" : undefined}
					{...open({ view: "home", item: "mine" })}
				>
					<Ico n="circle-dot" sm />
					<span className="sr-only">My tickets</span>
				</a>
			</Tip>
			<Usage />
		</div>
	);
}

/** Next to Home's title: how sessions are listed, and a new one. */
function HomeActions({ activeItem }: { activeItem?: string }) {
	const open = useOpen();
	return (
		<span className="acts">
			<ViewMenu />
			<Tip label="New session" side="bottom">
				<a
					className={`ib ${activeItem === "new" ? "on" : ""}`}
					data-item="new"
					aria-current={activeItem === "new" ? "page" : undefined}
					{...open({ view: "home", item: "new" })}
				>
					<Ico n="square-pen" sm />
					<span className="sr-only">New session</span>
				</a>
			</Tip>
		</span>
	);
}

export function Sidebar({
	view,
	activeItem,
}: {
	view: ViewId;
	activeItem?: string;
}) {
	const sections = useSidebarSections(view);
	const objects = useObjects() ?? [];
	// On an object's own page, the type it belongs to is marked.
	const [adding, setAdding] = useState(false);
	const entity = useEntities().get(activeItem ?? "");
	const listed = sections?.some((s) =>
		s.items.some((i) => i.id === entity?.id),
	);
	const parent = (!listed && entity?.parent) || activeItem;
	const { label: viewLabel, pinned } = appById(view);

	return (
		<aside className="side" aria-label={`${viewLabel} sidebar`}>
			<div className="side-h">
				{viewLabel}
				{SAMPLE && view === "home" && <HomeActions activeItem={activeItem} />}
				{SAMPLE && !pinned && view !== "home" && view !== "workflows" && (
					<span className="acts">
						<button type="button" className="ib" aria-label="New">
							<Ico n="plus" sm />
						</button>
					</span>
				)}
			</div>
			<div className="side-scroll">
				{(sections ?? []).map((s) => (
					<div className="grp" key={s.id}>
						{s.label && (
							<div className="grp-h">
								<span>{s.label}</span>
								{!pinned && (
									<button
										type="button"
										className="ib add"
										aria-label={SAMPLE ? `Add to ${s.label}` : "New board"}
										onClick={SAMPLE ? undefined : () => setAdding(true)}
									>
										<Ico n="plus" sm />
									</button>
								)}
							</div>
						)}
						{s.items
							.filter((it) => !it.unlisted)
							.map((it) => (
								<SidebarRow
									key={it.id}
									view={view}
									item={{
										count: objects.filter(
											(o) => o.type === it.id && !o.archived,
										).length,
										...it,
									}}
									active={parent === it.id && !it.ref}
								/>
							))}
					</div>
				))}
				{SAMPLE && view === "home" && <SessionList activeItem={activeItem} />}
			</div>
			{SAMPLE &&
				(view === "home" ? (
					<HomeFooter activeItem={activeItem} />
				) : (
					<RecentFooter />
				))}
			{adding && <NewBoard onClose={() => setAdding(false)} />}
		</aside>
	);
}
