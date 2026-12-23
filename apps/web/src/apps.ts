interface AppDef {
	id: string;
	label: string;
	/** Name in lib/icons.ts. */
	icon: string;
	to: string;
	/** Sidebar item opened when the app is picked from the rail. */
	item: string;
	/** Sits at the bottom of the rail, apart from the scrolling apps. */
	pinned?: boolean;
}

/*
 * Built-in apps. Adding one takes one entry here and one file in routes/_app/;
 * the rail, sidebar title, tabs and command palette read this. Apps people make
 * are data (fixtures/apps.ts), listed in the rail above "Apps".
 *
 * Home is where you work with agents. Resources are things people make and own.
 * Workflows are steps that run without anyone watching.
 * Environments are where those things run: a database is a resource, the server
 * hosting it an environment.
 */
const defs = [
	{ id: "home", label: "Home", icon: "house", to: "/", item: "new" },
	{
		id: "chat",
		label: "Chat",
		icon: "messages-square",
		to: "/chat",
		item: "c-general",
	},
	{
		id: "resources",
		label: "Resources",
		icon: "layers",
		to: "/resources",
		item: "overview",
	},
	{
		id: "workflows",
		label: "Workflows",
		icon: "workflow",
		to: "/workflows",
		item: "all",
	},
	{
		id: "environments",
		label: "Environments",
		icon: "boxes",
		to: "/environments",
		item: "tools",
	},
	{ id: "apps", label: "Apps", icon: "blocks", to: "/apps", item: "all" },
	{
		id: "settings",
		label: "Settings",
		icon: "settings",
		to: "/settings",
		item: "profile",
		pinned: true,
	},
] as const satisfies readonly AppDef[];

export type AppId = (typeof defs)[number]["id"];

type App = Omit<AppDef, "id" | "to"> & {
	id: AppId;
	to: (typeof defs)[number]["to"];
};

export const APPS: readonly App[] = defs;

export const appById = (id: AppId): App =>
	APPS.find((a) => a.id === id) ?? APPS[0];

/** The app that owns a pathname; anything unknown belongs to Home. */
export const appAt = (pathname: string): App =>
	APPS.find((a) => a.to === (pathname.replace(/\/+$/, "") || "/")) ?? APPS[0];
