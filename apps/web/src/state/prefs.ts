import { Store } from "@tanstack/store";

/*
 * What you set up for yourself: the apps rail and how Home lists sessions.
 * Saved on this device.
 */

/**
 * What a session row can show. `forms` are its two looks, default first; a
 * layout stores the second as "repo:alt". Saved on devices, so never rename an
 * id. "space" is free space and may repeat; everything else appears once.
 */
export const ROW_ITEMS = {
	title: { label: "Title", icon: "type", forms: ["One line", "Two lines"] },
	time: { label: "Time and status", icon: "clock" },
	agent: { label: "Agent", icon: "bot", forms: ["Name", "Icon only"] },
	repo: { label: "Repo", icon: "book", forms: ["Name", "Icon only"] },
	branch: { label: "Branch", icon: "git-branch", forms: ["Name", "Icon only"] },
	machine: { label: "Machine", icon: "server", forms: ["Name", "Icon only"] },
	ticket: { label: "Ticket", icon: "circle-dot" },
	changes: { label: "Changed lines", icon: "file-diff" },
} as const satisfies Record<
	string,
	{ label: string; icon: string; forms?: readonly [string, string] }
>;
export type RowItem = keyof typeof ROW_ITEMS;

export const ROW_LINES = ["top", "middle", "bottom", "hidden"] as const;
export type RowLine = (typeof ROW_LINES)[number];
export type Rows = Record<RowLine, string[]>;
/** A place in a layout. */
export interface Spot {
	line: RowLine;
	index: number;
}

export const GROUPS = {
	status: "Status",
	repo: "Project",
	machine: "Machine",
	agent: "Agent",
	none: "None",
} as const;
export type Grouping = keyof typeof GROUPS;

export interface SessionView {
	id: string;
	name: string;
	group: Grouping;
	rows: Rows;
	/** Every row the same height, even when a line has nothing to show. */
	even: boolean;
}

export const PRESETS: readonly SessionView[] = [
	{
		id: "attention",
		name: "Needs you first",
		group: "status",
		rows: {
			top: ["title", "time"],
			middle: [],
			bottom: ["agent", "space", "repo"],
			hidden: ["branch", "machine", "ticket", "changes"],
		},
		even: false,
	},
	{
		id: "projects",
		name: "Projects",
		group: "repo",
		rows: {
			top: ["title", "time"],
			middle: [],
			bottom: ["branch", "space", "changes", "agent:alt"],
			hidden: ["repo", "machine", "ticket"],
		},
		even: false,
	},
	{
		id: "detailed",
		name: "Detailed",
		group: "none",
		rows: {
			top: ["repo", "space", "time"],
			middle: ["title"],
			bottom: ["branch", "space", "ticket", "agent:alt"],
			hidden: ["machine", "changes"],
		},
		even: false,
	},
	{
		id: "compact",
		name: "Compact",
		group: "none",
		rows: {
			top: ["agent:alt", "title", "time"],
			middle: [],
			bottom: [],
			hidden: ["repo", "branch", "machine", "ticket", "changes"],
		},
		even: false,
	},
];

export const itemOf = (token: string) => token.split(":")[0] as RowItem;

/**
 * A usable layout from anything that was saved: unknown and repeated items are
 * dropped, the title is always shown, and items it never mentions are hidden.
 */
export function readRows(saved: unknown): Rows {
	const from = (saved ?? {}) as Partial<Record<RowLine, unknown>>;
	const placed = new Set<string>();
	const rows: Rows = { top: [], middle: [], bottom: [], hidden: [] };
	for (const line of ROW_LINES) {
		const tokens = from[line];
		for (const token of Array.isArray(tokens) ? tokens : []) {
			if (token === "space") {
				if (line !== "hidden") rows[line].push(token);
				continue;
			}
			const [id, form] = String(token).split(":");
			if (!Object.hasOwn(ROW_ITEMS, id) || placed.has(id)) continue;
			if (id === "title" && line === "hidden") continue;
			placed.add(id);
			const alt = form === "alt" && "forms" in ROW_ITEMS[id as RowItem];
			rows[line].push(alt ? `${id}:alt` : id);
		}
	}
	if (!placed.has("title")) rows.top.unshift("title");
	for (const id of Object.keys(ROW_ITEMS)) {
		if (id !== "title" && !placed.has(id)) rows.hidden.push(id);
	}
	return rows;
}

/**
 * Moves an item; `to.index` counts without the moved item, and past the end
 * means last. The title can't be hidden, and hiding a space removes it.
 */
export function moveItem(rows: Rows, from: Spot, to: Spot): Rows {
	const token = rows[from.line][from.index];
	if (!token || (to.line === "hidden" && itemOf(token) === "title")) {
		return rows;
	}
	const next = {
		...rows,
		[from.line]: rows[from.line].toSpliced(from.index, 1),
	};
	if (token === "space" && to.line === "hidden") return next;
	next[to.line] = next[to.line].toSpliced(to.index, 0, token);
	return next;
}

/** The three sizes of the apps rail, in px: icons, names below, names beside. */
export const RAIL = { icons: 52, labels: 88, sidebar: 200 } as const;

/** Edges you can drag, in px. */
export const PANES = {
	rail: {
		label: "apps rail",
		min: RAIL.icons,
		max: RAIL.sidebar,
		start: RAIL.labels,
	},
	side: { label: "sidebar", min: 200, max: 360, start: 240 },
} as const;
export type Pane = keyof typeof PANES;

/** The closest width a pane can have. The rail only has its three sizes. */
export function fitPane(pane: Pane, width: number): number {
	const { min, max } = PANES[pane];
	if (pane === "side") return Math.round(Math.min(max, Math.max(min, width)));
	return Object.values(RAIL).reduce((best, size) =>
		Math.abs(size - width) < Math.abs(best - width) ? size : best,
	);
}

interface Prefs extends Record<Pane, number> {
	viewId: string;
	/** The presets, as you left them, then your own views. */
	views: SessionView[];
}

const KEY = "stellarc.prefs";
const defaults: Prefs = {
	rail: PANES.rail.start,
	side: PANES.side.start,
	viewId: PRESETS[0].id,
	views: [...PRESETS],
};

export function readPrefs(saved: unknown): Prefs {
	const from = (saved ?? {}) as Partial<Record<keyof Prefs, unknown>>;
	const views = (Array.isArray(from.views) ? from.views : []).flatMap(
		(v): SessionView[] =>
			typeof v?.id === "string" && typeof v.name === "string"
				? [
						{
							id: v.id,
							name: v.name,
							group: Object.hasOwn(GROUPS, v.group) ? v.group : "none",
							rows: readRows(v.rows),
							even: v.even === true,
						},
					]
				: [],
	);
	const byId = new Map([...PRESETS, ...views].map((v) => [v.id, v]));
	const width = (pane: Pane) =>
		Number.isFinite(from[pane])
			? fitPane(pane, from[pane] as number)
			: PANES[pane].start;
	return {
		rail: width("rail"),
		side: width("side"),
		viewId: byId.has(String(from.viewId)) ? String(from.viewId) : PRESETS[0].id,
		views: [...byId.values()],
	};
}

// Starts on the defaults, matching the prerendered page; see ThemeSync.
export const prefsStore = new Store<Prefs>(defaults);

export function loadPrefs() {
	try {
		prefsStore.setState(() =>
			readPrefs(JSON.parse(localStorage.getItem(KEY) ?? "null")),
		);
	} catch {
		// Storage unavailable or unreadable: stay on the defaults.
	}
}

export function setPrefs(change: Partial<Prefs>) {
	prefsStore.setState((s) => ({ ...s, ...change }));
	try {
		localStorage.setItem(KEY, JSON.stringify(prefsStore.state));
	} catch {
		// Not saved, but it still applies until the page is closed.
	}
}

export const saveView = (view: SessionView) =>
	setPrefs({
		views: prefsStore.state.views.map((v) => (v.id === view.id ? view : v)),
	});

/** A copy to change freely, shown right away. */
export function copyView(view: SessionView) {
	const id = `v-${Date.now()}`;
	setPrefs({
		views: [
			...prefsStore.state.views,
			{ ...view, id, name: `${view.name} copy` },
		],
		viewId: id,
	});
}

export const presetOf = (id: string) => PRESETS.find((p) => p.id === id);

/** Puts a preset back as it came; removes a view you made. */
export function resetView(id: string) {
	const preset = presetOf(id);
	if (preset) saveView(preset);
	else {
		setPrefs({
			views: prefsStore.state.views.filter((v) => v.id !== id),
			viewId: PRESETS[0].id,
		});
	}
}
