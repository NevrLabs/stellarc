/*
 * The calls apps make. This stands in for the tool gateway: every call is
 * checked against the app's switches right now, then recorded, allowed or not.
 * NEVR-434 moves both to the server, which also checks that the person using
 * the app may use the tool themselves; an app never gets to skip any of it.
 */
import { Store } from "@tanstack/store";
import {
	appsCollection,
	orgsCollection,
	ticketsCollection,
} from "@/data/collections";
import { type App, siteOf } from "@/fixtures/apps";
import standup from "@/fixtures/artifacts/standup.html?raw";
import type { StatusId } from "@/fixtures/data";
import { orgStore } from "@/state/org";

/** Screens by artifact id, until artifacts are stored for real. */
export const SCREENS: Record<string, string> = { "art-standup": standup };

type Args = Record<string, unknown>;
const TOOLS = new Map<string, (args: Args) => unknown>([
	[
		"tickets.list",
		() =>
			ticketsCollection.toArray
				.filter((t) => t.boardId === "board-eng")
				.map(({ key, title, status, who }) => ({ key, title, status, who })),
	],
	[
		"tickets.move",
		({ key, status }) => {
			const ticket =
				typeof key === "string" ? ticketsCollection.get(key) : undefined;
			const known = ["backlog", "todo", "progress", "review", "done"];
			if (!ticket || !known.includes(String(status))) {
				throw new Error("No such ticket or status");
			}
			ticketsCollection.update(ticket.key, (t) => {
				t.status = status as StatusId;
			});
		},
	],
]);

interface Call {
	id: number;
	appId: string;
	tool: string;
	outcome: "Allowed" | "Refused" | "Failed";
	at: string;
}
/** Newest first. */
export const callsStore = new Store<Call[]>([]);

export function callTool(appId: string, tool: string, args: Args) {
	const app = appsCollection.get(appId);
	const granted = app?.uses.some((u) => u.tool === tool && u.granted) === true;
	const record = (outcome: Call["outcome"]) =>
		callsStore.setState((calls) =>
			[
				{
					id: (calls[0]?.id ?? 0) + 1,
					appId,
					tool,
					outcome,
					at: new Date().toLocaleTimeString(),
				},
				...calls,
			].slice(0, 50),
		);
	if (!granted) {
		record("Refused");
		throw new Error(`${app?.name ?? "This app"} isn't allowed to use ${tool}`);
	}
	try {
		const run = TOOLS.get(tool);
		if (!run) throw new Error(`${tool} is not connected yet`);
		const result = run(args);
		record("Allowed");
		return result;
	} catch (e) {
		record("Failed");
		throw e;
	}
}

/** Whether you may change an app. Apps with their own site are for admins. */
export const canManage = (app: App, org?: { role: string }) =>
	!siteOf(app) || org?.role === "admin";

const currentOrg = () => orgsCollection.get(orgStore.state);

export function setGranted(appId: string, tool: string, granted: boolean) {
	const target = appsCollection.get(appId);
	if (!target || !canManage(target, currentOrg())) return;
	appsCollection.update(appId, (app) => {
		for (const use of app.uses) if (use.tool === tool) use.granted = granted;
	});
}

/** The id Auth will know an app by: its name in lowercase, with dashes. */
const slug = (name: string) =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^[^a-z]+|-+$/g, "");

/** Adds an app that has its own site. Returns its id, or says what is wrong. */
export function registerApp(input: {
	name: string;
	url: string;
	redirect: string;
}): { id: string } | { error: string } {
	const org = currentOrg();
	if (org?.role !== "admin") {
		return { error: "Only an organization admin can add this kind of app" };
	}
	const id = slug(input.name);
	// Auth keeps these for itself.
	if (!id || ["auth", "platform", "system"].includes(id)) {
		return { error: "Choose another name" };
	}
	if (appsCollection.has(`app-${id}`)) {
		return { error: "There is already an app with this name" };
	}
	for (const address of [input.url, input.redirect]) {
		if (!URL.canParse(address) || new URL(address).protocol !== "https:") {
			return { error: "Addresses must start with https://" };
		}
	}
	const app: App = {
		id: `app-${id}`,
		name: input.name.trim(),
		icon: "globe",
		about: new URL(input.url).host,
		ownerId: org.id,
		updated: "now",
		screen: {
			url: input.url,
			redirects: [input.redirect],
			openTo: [],
			permissions: [],
		},
		resourceIds: [],
		uses: [],
	};
	appsCollection.insert(app);
	return { id: app.id };
}
