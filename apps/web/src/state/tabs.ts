/*
 * Header tabs — local UI state in a TanStack Store (ADR 0014: no zustand).
 * A tab is an id and the URL it shows. Each browser history entry records its
 * tab (components/shell/nav.ts), so Back and Forward know which tab to return
 * to. Titles and icons are derived at render time.
 */
import { useStore } from "@tanstack/react-store";
import { Store } from "@tanstack/store";

export interface Tab {
	id: number;
	url: string;
}

export interface TabsState {
	tabs: Tab[];
	activeId: number;
}

const KEY = "stellarc.tabs";

// Time-based, so an old history entry never matches a newer tab after a reload.
let nextId = Date.now();
export const newTabId = () => nextId++;

// Empty until the first sync, so the prerendered page and hydration agree.
export const tabsStore = new Store<TabsState>({ tabs: [], activeId: 0 });

function isTabsState(v: TabsState | null): v is TabsState {
	return (
		Array.isArray(v?.tabs) &&
		v.tabs.every(
			(t) =>
				Number.isSafeInteger(t?.id) &&
				t.id > 0 &&
				typeof t.url === "string" &&
				t.url.startsWith("/"),
		) &&
		new Set(v.tabs.map((t) => t.id)).size === v.tabs.length &&
		v.tabs.some((t) => t.id === v.activeId)
	);
}

/** Reload keeps the tabs; each browser window has its own set. */
export function restoreTabs() {
	try {
		const saved = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
		if (isTabsState(saved)) tabsStore.setState(() => saved);
	} catch {
		// Storage blocked or unreadable — start with the current page only.
	}
	tabsStore.subscribe(() => {
		try {
			sessionStorage.setItem(KEY, JSON.stringify(tabsStore.state));
		} catch {
			// Tabs still work, they just won't survive a reload.
		}
	});
}

const withoutPeek = (url: string) => url.replace(/&peek=[^&]*$/, "");

/**
 * Where a page opens by default: the active tab, unless another tab already
 * shows it. That one comes forward as it is, preview drawer included.
 */
export function tabFor(url: string): Tab {
	const { tabs, activeId } = tabsStore.state;
	const showing = tabs.filter((t) => withoutPeek(t.url) === withoutPeek(url));
	if (showing.length && !showing.some((t) => t.id === activeId)) {
		return showing[0];
	}
	return { id: activeId || newTabId(), url };
}

export const keptStore = new Store<Record<string, unknown>>({});

/**
 * State that outlives its component: drafts, searches, filters. Start the key
 * with `<tab id>/` for state that belongs to one tab and goes when it closes.
 */
export function useKept<T>(key: string, initial: T) {
	const value = useStore(keptStore, (s) => s[key]) as T | undefined;
	const set = (next: T) => keptStore.setState((s) => ({ ...s, [key]: next }));
	return [value ?? initial, set] as const;
}

/** Bring a tab forward on a page; an id that isn't open is added. */
export function showInTab(id: number, url: string) {
	tabsStore.setState(({ tabs }) => ({
		activeId: id,
		tabs: tabs.some((t) => t.id === id)
			? tabs.map((t) => (t.id === id ? { id, url } : t))
			: [...tabs, { id, url }],
	}));
}

/** Returns the neighbour to show when the active tab was the one closed. */
export function closeTab(id: number): Tab | undefined {
	const { tabs, activeId } = tabsStore.state;
	const idx = tabs.findIndex((t) => t.id === id);
	if (idx === -1 || tabs.length === 1) return;
	const rest = tabs.filter((t) => t.id !== id);
	const next = rest[Math.min(idx, rest.length - 1)];
	tabsStore.setState(() => ({
		tabs: rest,
		activeId: id === activeId ? next.id : activeId,
	}));
	keptStore.setState((s) =>
		Object.fromEntries(
			Object.entries(s).filter(([key]) => !key.startsWith(`${id}/`)),
		),
	);
	return id === activeId ? next : undefined;
}
