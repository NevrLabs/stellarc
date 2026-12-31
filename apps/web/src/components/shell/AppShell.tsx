import { useRouterState } from "@tanstack/react-router";
import { Fragment, useEffect, useSyncExternalStore } from "react";
import { APPS, appAt } from "@/apps";
import { ObjectList } from "@/components/objects/ObjectList";
import { EntityPage, PeekDrawer } from "@/components/objects/Preview";
import { AppsRail } from "@/components/shell/AppsRail";
import { Loaded, Notices } from "@/components/shell/Gate";
import { parseUrl, urlOf, useGo, useOpen } from "@/components/shell/nav";
import { Resizer } from "@/components/shell/Resizer";
import { Sidebar } from "@/components/shell/Sidebar";
import { WindowBar } from "@/components/shell/WindowBar";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import { Ico } from "@/components/ui/icon";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EntitiesProvider, useEntities } from "@/data/entities";
import { useSidebarItem } from "@/data/queries";
import type { ViewId } from "@/fixtures/data";
import { isDesktop } from "@/lib/desktop";
import { restoreTabs, showInTab, tabFor, tabsStore } from "@/state/tabs";

const noChanges = () => () => {};

export function AppShell({ children }: { children: React.ReactNode }) {
	const location = useRouterState({ select: (s) => s.location });
	const go = useGo();
	const desktop = useSyncExternalStore(
		noChanges,
		() => isDesktop,
		() => false,
	);
	const { href } = location;
	const { tab } = location.state;
	const at = parseUrl(href);

	// The strip follows the location: Back, Forward, reload, typed addresses.
	// An entry the shell didn't write yet is stamped with its tab and full URL.
	useEffect(() => {
		if (!isDesktop) return;
		if (!tabsStore.state.tabs.length) restoreTabs();
		const target = parseUrl(href);
		const url = urlOf(target);
		const id = tab ?? tabFor(url).id;
		if (id === tab && url === href) showInTab(id, url);
		else go(target, { tab: id, replace: true });
	}, [href, tab, go]);

	return (
		<TooltipProvider>
			<EntitiesProvider>
				<div id="app">
					{desktop && <WindowBar />}
					<div className="body">
						<AppsRail at={at} />
						<Resizer pane="rail" />
						{at.view !== "apps" && (
							<>
								<Sidebar view={at.view} activeItem={at.item} />
								<Resizer pane="side" />
							</>
						)}
						{/* Each tab gets its own page; what it should remember is in useKept. */}
						<Fragment key={tab}>
							<Loaded>
								{APPS.some((a) => a.id === at.view) ? (
									children
								) : (
									<PendingPage item={at.item} />
								)}
							</Loaded>
						</Fragment>
						<PeekDrawer />
					</div>
					<Notices />
				</div>
			</EntitiesProvider>
		</TooltipProvider>
	);
}

/** Page for an item whose data source is not wired up yet. */
export function PendingPage({ item: id }: { item: string }) {
	const app = appAt(useRouterState({ select: (s) => s.location }).pathname);
	const item = useSidebarItem()(app.id, id);
	const title = item?.label ?? app.label;
	return (
		<main className="work">
			<div className="toolbar">
				<div className="crumbs">
					{item && (
						<>
							<span>{app.label}</span>
							<Ico n="chevron-right" sm />
						</>
					)}
					<b>{title}</b>
				</div>
			</div>
			<Empty>
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<Ico n={item?.icon ?? app.icon} />
					</EmptyMedia>
					<EmptyTitle>{title}</EmptyTitle>
					<EmptyDescription>Not connected to live data yet.</EmptyDescription>
				</EmptyHeader>
			</Empty>
		</main>
	);
}

/** For an address that leads to nothing, like a deleted app. */
export function NotFound({ what }: { what: string }) {
	const app = appAt(useRouterState({ select: (s) => s.location }).pathname);
	const open = useOpen();
	return (
		<main className="work" data-testid="not-found">
			<div className="toolbar">
				<div className="crumbs">
					<b>{app.label}</b>
				</div>
			</div>
			<Empty>
				<EmptyHeader>
					<EmptyTitle>{what} not found</EmptyTitle>
					<EmptyDescription>
						It may be gone, or belong to another organization.{" "}
						<a {...open({ view: app.id })}>Go to {app.label}</a>
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		</main>
	);
}

/** A type lists its objects; anything with an id has its own page. */
export function ObjectPage({ view, item }: { view: ViewId; item: string }) {
	const entity = useEntities().get(item);
	const listed = useSidebarItem()(view, item);
	if (entity) return <EntityPage entity={entity} />;
	return listed ? (
		<ObjectList key={item} view={view} type={item} />
	) : (
		<NotFound what="Page" />
	);
}
