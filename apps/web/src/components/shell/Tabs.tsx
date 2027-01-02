import { useStore } from "@tanstack/react-store";
import { useLayoutEffect, useRef, useState } from "react";
import { appById } from "@/apps";
import { parseUrl, useTabActions } from "@/components/shell/nav";
import { Tip } from "@/components/shell/Tip";
import { Ico } from "@/components/ui/icon";
import { Menu, MenuItem } from "@/components/ui/menu";
import { BOARD_VIEWS, shapeOf } from "@/data/board-views";
import { useEntities } from "@/data/entities";
import { useOrgs, useSavedViews, useSidebarItem } from "@/data/queries";
import { orgStore } from "@/state/org";
import { tabsStore } from "@/state/tabs";

/** A tab's title and icon come from the page its URL points at. */
function useTabMeta() {
	const entities = useEntities();
	const itemAt = useSidebarItem();
	const orgs = useOrgs();
	const here = useStore(orgStore);
	const saved = useSavedViews();
	return (url: string) => {
		const { view, item: id, bview, org = here } = parseUrl(url);
		const app = appById(view);
		// Only the data of the organization you are in is here.
		if (org !== here) {
			const name = orgs?.find((o) => o.id === org)?.name;
			return {
				title: name ? `${app.label}, ${name}` : app.label,
				icon: app.icon,
			};
		}
		const { label, icon } = entities.get(id) ?? itemAt(view, id) ?? {};
		const title = label ?? app.label;
		const own = saved.find((v) => v.id === bview && v.boardId === id);
		const boardView = own
			? { label: own.label, icon: shapeOf(own.kind).icon }
			: bview !== "board"
				? BOARD_VIEWS.find((v) => v.id === bview)
				: undefined;
		return boardView
			? { title: `${title}, ${boardView.label}`, icon: boardView.icon }
			: { title, icon: icon ?? app.icon };
	};
}

const TAB_MIN = 120; // .tab min-width
const GAP = 2; // .tabs gap
const NEW_TAB = 40; // new-tab button and the strip's end padding
const MORE = 92; // "12 more" menu button

/**
 * Tabs shrink to their minimum; past that only whole tabs are shown, always
 * including the active one, and a menu lists them all.
 */
function useVisibleTabs(count: number, active: number) {
	const navRef = useRef<HTMLElement>(null);
	const [range, setRange] = useState({ start: 0, end: count });

	useLayoutEffect(() => {
		const nav = navRef.current;
		if (!nav) return;
		const fit = (room: number) => Math.floor((room + GAP) / (TAB_MIN + GAP));
		const measure = () => {
			const room = nav.clientWidth - NEW_TAB;
			const size = fit(room) >= count ? count : Math.max(1, fit(room - MORE));
			setRange((r) => {
				// Move only as far as needed to keep the active tab in view.
				const start = Math.max(
					0,
					active - size + 1,
					Math.min(r.start, active, count - size),
				);
				const end = start + size;
				return r.start === start && r.end === end ? r : { start, end };
			});
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(nav);
		return () => ro.disconnect();
	}, [count, active]);

	return { navRef, ...range };
}

export function Tabs() {
	const { tabs, activeId } = useStore(tabsStore);
	const metaOf = useTabMeta();
	const actions = useTabActions();
	const { navRef, start, end } = useVisibleTabs(
		tabs.length,
		tabs.findIndex((t) => t.id === activeId),
	);
	const hidden = tabs.length - (end - start);
	// Tabs on the same page are numbered so they can be told apart.
	const seen = new Map<string, number>();
	const entries = tabs.map((tab) => {
		const { title, icon } = metaOf(tab.url);
		const n = (seen.get(title) ?? 0) + 1;
		seen.set(title, n);
		return { tab, icon, title: n > 1 ? `${title} ${n}` : title };
	});

	return (
		<nav
			className="tabs"
			aria-label="Open tabs"
			ref={navRef}
			data-tauri-drag-region
		>
			{/* NEVR-505: the strip is navigation, not an ARIA tabs widget — a
			 * tab's children are presentational by spec, so a close control
			 * can never live inside one. Each tab is a listitem holding the
			 * activate button and its close button as siblings. */}
			<ul className="tabs-track">
				{entries.map(({ tab, title, icon }, i) => {
					return (
						<li
							key={tab.id}
							className={`tab ${tab.id === activeId ? "on" : ""}`}
							data-testid="tab"
							title={title}
							hidden={i < start || i >= end}
						>
							<button
								type="button"
								className="tab-btn"
								aria-current={tab.id === activeId ? "page" : undefined}
								onClick={() => actions.show(tab)}
								onAuxClick={(e) => {
									if (e.button === 1) actions.close(tab.id);
								}}
							>
								<Ico n={icon} sm />
								<span className="t">{title}</span>
							</button>
							{tabs.length > 1 && (
								<button
									type="button"
									className="x"
									data-testid="tab-close"
									aria-label={`Close ${title}`}
									onClick={() => actions.close(tab.id)}
								>
									<Ico n="x" sm />
								</button>
							)}
						</li>
					);
				})}
			</ul>
			{hidden > 0 && (
				<Menu
					variant="tabs"
					align="end"
					trigger={
						<>
							<span data-testid="tabs-more">{hidden} more</span>
							<Ico n="chevron-down" sm />
						</>
					}
				>
					{entries.map(({ tab, title, icon }) => {
						return (
							<MenuItem
								key={tab.id}
								selected={tab.id === activeId}
								onClick={() => actions.show(tab)}
							>
								<Ico n={icon} sm />
								{title}
							</MenuItem>
						);
					})}
				</Menu>
			)}
			<Tip label="New tab" side="bottom">
				<button
					type="button"
					className="hb"
					data-testid="newtab"
					aria-label="New tab"
					onClick={actions.open}
				>
					<Ico n="plus" />
				</button>
			</Tip>
		</nav>
	);
}
