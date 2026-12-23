/*
 * Apps an organization uses. Two kinds, one list:
 *
 * - Anyone can make an app from an artifact. Stellarc runs its screen. It has no
 *   access of its own: who can open it is who can open the artifact, and a tool
 *   or resource works in it only for people who can already use that.
 * - An organization admin can add an app with its own site. It is a client of
 *   Stellarc Auth, so it does have roles, permissions and a list of who may
 *   open it.
 *
 * Sample data; NEVR-434 swaps the source.
 */
interface ToolUse {
	/** Tool id at the tool gateway. */
	tool: string;
	why: string;
	/** Switched on. Can be taken back at any time. */
	granted: boolean;
}

/** Its own site. Stellarc Auth signs people in to it. */
export interface Site {
	url: string;
	/** Where Auth may send people back to, matched exactly. */
	redirects: string[];
	/** Made by the server, so an app added to the sample data has none. */
	clientId?: string;
	/** Owners whose people can open it. */
	openTo: string[];
	/** `<app>:<resource>:<action>`, the form Auth registers. */
	permissions: { id: string; label: string; roles: string[] }[];
}
interface Artifact {
	artifactId: string;
	version: number;
}

export interface App {
	id: string;
	/** The organization that uses it. Nothing of it exists in any other. */
	orgId: string;
	name: string;
	icon: string;
	about: string;
	ownerId: string;
	updated: string;
	screen: Artifact | Site;
	/** Resources it works on. */
	resourceIds: string[];
	uses: ToolUse[];
}

/** The app's site, if it has one of its own. */
export const siteOf = (app: App): Site | undefined =>
	"url" in app.screen ? app.screen : undefined;

export const apps: App[] = [
	{
		id: "app-standup",
		orgId: "nevr",
		name: "Standup",
		icon: "users",
		about: "What Engineering is working on, for the daily call.",
		ownerId: "team-eng",
		updated: "1d",
		screen: { artifactId: "art-standup", version: 3 },
		resourceIds: ["board-eng"],
		uses: [
			{
				tool: "tickets.list",
				why: "Shows the tickets on the Engineering board",
				granted: true,
			},
			{
				tool: "tickets.move",
				why: "Moves a ticket to review",
				granted: true,
			},
			{
				tool: "chat.post",
				why: "Posts the summary to #engineering",
				granted: false,
			},
		],
	},
	{
		id: "app-strata",
		orgId: "nevr",
		name: "Strata",
		icon: "book",
		about: "The company wiki.",
		ownerId: "nevr",
		updated: "4d",
		screen: {
			url: "https://strata.example.com",
			redirects: ["https://strata.example.com/auth/callback"],
			clientId: "0b7e6c1f4a9d4d2f8c35e1a7",
			openTo: ["nevr"],
			permissions: [
				{ id: "strata:page:read", label: "Read pages", roles: ["Members"] },
				{ id: "strata:page:write", label: "Write pages", roles: ["Members"] },
				{
					id: "strata:space:manage",
					label: "Manage spaces",
					roles: ["Admins"],
				},
			],
		},
		resourceIds: [],
		uses: [
			{
				tool: "tickets.list",
				why: "Shows a ticket's title where a page mentions it",
				granted: true,
			},
		],
	},
	{
		id: "app-grafana",
		orgId: "nevr",
		name: "Grafana",
		icon: "bar-chart-3",
		about: "Dashboards and logs for what we run.",
		ownerId: "team-eng",
		updated: "2w",
		screen: {
			url: "https://grafana.example.com",
			redirects: ["https://grafana.example.com/login/generic_oauth"],
			clientId: "5d21f0c8b6e74e0a9f4417bc",
			openTo: ["team-eng", "team-design"],
			permissions: [
				{
					id: "grafana:dashboard:view",
					label: "View dashboards",
					roles: ["Members"],
				},
				{
					id: "grafana:dashboard:edit",
					label: "Edit dashboards",
					roles: ["Team admins"],
				},
			],
		},
		resourceIds: [],
		uses: [],
	},
	{
		id: "app-photos",
		orgId: "home",
		name: "Photos",
		icon: "layers",
		about: "Family albums.",
		ownerId: "raisal",
		updated: "3w",
		screen: {
			url: "https://photos.example.com",
			redirects: ["https://photos.example.com/auth/login"],
			clientId: "9e47a2d05b8c4f1fa6d0337e",
			openTo: ["raisal"],
			permissions: [
				{ id: "photos:album:view", label: "View albums", roles: ["Members"] },
			],
		},
		resourceIds: [],
		uses: [
			{
				tool: "chat.post",
				why: "Says when an album is shared",
				granted: true,
			},
		],
	},
];
