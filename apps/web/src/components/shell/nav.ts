import {
	defaultParseSearch,
	defaultStringifySearch,
	useNavigate,
	useRouterState,
} from "@tanstack/react-router";
import { type MouseEvent, useCallback } from "react";

import { appAt, appById } from "@/apps";
import type { ViewId } from "@/fixtures/data";
import {
	type Display,
	type Filters,
	readDisplay,
	readFilters,
} from "@/lib/board-filter";
import { isDesktop } from "@/lib/desktop";
import { SAMPLE } from "@/lib/sample";
import { orgStore } from "@/state/org";
import {
	closeTab,
	newTabId,
	showInTab,
	type Tab,
	tabFor,
	tabsStore,
} from "@/state/tabs";

declare module "@tanstack/react-router" {
	interface HistoryState {
		/** The shell tab a history entry belongs to. */
		tab?: number;
	}
}

export interface Target {
	/** Defaults to the organization you are in. */
	org?: string;
	view: ViewId;
	/** Defaults to the app's first page. */
	item?: string;
	/** Of a board, the id of one of its views. */
	bview?: string;
	/** What is set on a board and not saved. Without them, the view's own. */
	filter?: Filters;
	display?: Display;
	/** The version of a saved view that these were set on. */
	from?: number;
	/** Entity previewed beside the page. Part of the address, so it can be shared. */
	peek?: string;
}

const searchOf = ({
	view,
	item,
	bview,
	filter,
	display,
	from,
	peek,
	org = orgStore.state,
}: Target) => ({
	// The same ticket number is in many organizations.
	...(!SAMPLE && { org }),
	item: item ?? appById(view).item,
	...(bview && bview !== "board" && { view: bview }),
	...(filter && { filter }),
	...(display && { display }),
	...(from && { from }),
	...(peek && { peek }),
});

/** One address per page, so tabs can be compared by URL. */
export const urlOf = (target: Target) =>
	appById(target.view).to + defaultStringifySearch(searchOf(target));

/** The organization an address names: "123" is one, too, and not a number. */
export const orgIn = (org: unknown) =>
	org === undefined ? undefined : String(org);

export function parseUrl(url: string) {
	const { pathname, search } = new URL(url, "http://shell");
	const app = appAt(pathname);
	const { item, view, filter, display, from, peek, org } = defaultParseSearch(
		search,
	) as Record<string, unknown>;
	return {
		org: SAMPLE ? undefined : orgIn(org) || undefined,
		view: app.id,
		item: typeof item === "string" ? item : app.item,
		bview: typeof view === "string" ? view : "board",
		filter: readFilters(filter),
		display: readDisplay(display),
		from: typeof from === "number" ? from : undefined,
		peek: typeof peek === "string" ? peek : undefined,
	} satisfies Target;
}

/** Open a page; on desktop in the given tab, or wherever tabFor puts it. */
export function useGo() {
	const navigate = useNavigate();
	return useCallback(
		(target: Target, opts: { tab?: number; replace?: boolean } = {}) => {
			let { tab } = opts;
			let page = target;
			if (isDesktop) {
				const at = tab
					? { id: tab, url: urlOf(target) }
					: tabFor(urlOf(target));
				showInTab(at.id, at.url);
				tab = at.id;
				page = parseUrl(at.url);
			}
			return navigate({
				to: appById(page.view).to,
				search: searchOf(page),
				state: tab ? { tab } : {},
				replace: opts.replace,
			});
		},
		[navigate],
	);
}

/**
 * Props for an <a> that opens a target. A plain click navigates in place. On
 * desktop, Ctrl/Cmd+click or middle click opens a shell tab; in a browser those
 * are left alone, so the browser's own tabs, windows and menus work.
 */
export function useOpen() {
	const go = useGo();
	return (target: Target) => ({
		href: urlOf(target),
		onClick: (e: MouseEvent) => {
			const newTab = e.ctrlKey || e.metaKey;
			if (!isDesktop && (newTab || e.shiftKey || e.altKey)) return;
			e.preventDefault();
			go(target, newTab ? { tab: newTabId() } : {});
		},
		onAuxClick: (e: MouseEvent) => {
			if (!isDesktop || e.button !== 1) return;
			e.preventDefault();
			go(target, { tab: newTabId() });
		},
	});
}

/** The shell tab being shown; always 0 in a browser. */
export const useTabId = () =>
	useRouterState({ select: (s) => s.location.state.tab ?? 0 });

export function useTabActions() {
	const go = useGo();
	const show = (tab: Tab, replace?: boolean) =>
		go(parseUrl(tab.url), { tab: tab.id, replace });
	return {
		show,
		/** A new tab opens on search, ready to type. */
		open: () => go({ view: "home", item: "search" }, { tab: newTabId() }),
		/** Replaces the closed page in history, so Back doesn't reopen it. */
		close: (id = tabsStore.state.activeId) => {
			const next = closeTab(id);
			if (next) show(next, true);
		},
		cycle: (delta: 1 | -1) => {
			const { tabs, activeId } = tabsStore.state;
			const idx = tabs.findIndex((t) => t.id === activeId);
			show(tabs[(idx + delta + tabs.length) % tabs.length]);
		},
	};
}
