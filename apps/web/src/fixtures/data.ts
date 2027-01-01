/*
 * Sample data ported from docs/design/shell/data.js (2026-11-02 mockup), and the
 * shapes that components read. In a real build data/boards.ts fills the shapes of
 * boards and tickets from the server.
 */
import type { AppId } from "../apps";

export type ViewId = AppId;
export type Priority = "urgent" | "high" | "medium" | "low" | "none";
export type BoardViewId =
	"board" | "list" | "timeline" | "backlog" | "calendar" | "agentwork" | "mine";

/** You sign in to a server with an account; the account belongs to orgs. */
export interface Org {
	id: string;
	name: string;
	initials: string;
	server: string;
	account: string;
	/** What the account is in this organization. */
	role: "admin" | "member";
}

interface Ref {
	view: ViewId;
	item: string;
	bview?: BoardViewId;
}

/**
 * Everything is owned by a person, a team or the organization. Agents never
 * own anything: an agent acts as one of these, and what it makes belongs to
 * that owner.
 */
export type OwnerKind = "individual" | "team" | "org";

export interface Owner {
	id: string;
	kind: OwnerKind;
	name: string;
}

/** One board, repo, machine, … `type` is the sidebar item that lists it. */
export interface OwnedObject {
	id: string;
	type: string;
	label: string;
	ownerId: string;
	sub: string;
	updated: string;
	status?: ItemStatus;
	/** The environment it runs on or is stored in. */
	on?: string;
	/** Boards: put away, its place among the others, and what its tickets' keys
	 * start with. */
	archived?: boolean;
	position?: number;
	prefix?: string;
}

export type ItemStatus = "ok" | "warn" | "err" | "run" | "idle";

export interface SidebarItem {
	id: string;
	label: string;
	icon?: string;
	count?: number;
	ref?: Ref;
	/** Has a page, but is reached from somewhere other than the list. */
	unlisted?: boolean;
}

export interface SidebarSection {
	id: string;
	view: ViewId;
	label: string | null;
	order: number;
	items: SidebarItem[];
}

interface RecentItem {
	id: string;
	label: string;
	kind: string;
	icon: string;
	when: string;
	ref: Ref;
}

interface InboxItem {
	id: string;
	who: string;
	agent: boolean;
	/** Who an agent acted as. */
	actsAs?: string;
	what: string;
	/** Id of the thing it is about. */
	ref: string;
	when: string;
	unread: boolean;
}

export interface Ticket {
	/** Its name for people and in addresses: NEVR-421. */
	key: string;
	/** Its name at the server. */
	id: string;
	title: string;
	status: string;
	/** Orders the tickets of one status. */
	position: number;
	pri: Priority;
	/** Who it is assigned to. */
	who: string | null;
	agent: boolean;
	/** Who the assigned agent acts as. */
	actsAs?: string;
	live?: string;
	/** Ids of its labels. */
	labels: string[];
	start?: string;
	due?: string;
	boardId: string;
	/** `[[id]]` links to anything in the app. */
	body?: string;
	/** Who wrote it, and when. */
	by?: string;
	at?: Date;
	/** Another one after every change, by anybody. */
	version?: number;
}

export interface Status {
	id: string;
	label: string;
	order: number;
	/** The board it belongs to. The sample ones are every board's. */
	boardId?: string;
	color?: string;
	/** Not a column of the board: the Backlog view lists it. */
	offBoard?: boolean;
	/** Its tickets are finished, whatever it is called. */
	finished?: boolean;
}

export interface Comment {
	id: string;
	body: string;
	by: string;
	at: Date;
	edited: boolean;
	version: number;
}

export interface Label {
	id: string;
	label: string;
	color?: string;
}

export interface BoardView {
	id: BoardViewId;
	label: string;
	icon: string;
	custom: boolean;
	desc?: string;
}

export const me = {
	name: "Raisal W",
	initials: "RW",
	email: "raisal@nevrlabs.dev",
};

export const fixtures = {
	orgs: [
		{
			id: "nevr",
			name: "Nevr Labs",
			initials: "NL",
			server: "stellarc.app",
			account: "raisal@nevrlabs.dev",
			role: "admin",
		},
		{
			id: "home",
			name: "Homelab",
			initials: "HL",
			server: "stellarc.app",
			account: "raisal@nevrlabs.dev",
			role: "member",
		},
		{
			id: "noov",
			name: "Noovoleum",
			initials: "NV",
			server: "stellarc.noovoleum.example",
			account: "raisal@noovoleum.example",
			role: "member",
		},
	] as Org[],

	recent: [
		{
			id: "r1",
			label: "Preserve partial transcript",
			kind: "session",
			icon: "square-terminal",
			when: "now",
			ref: { view: "home", item: "s-229" },
		},
		{
			id: "r2",
			label: "Engineering, timeline",
			kind: "board",
			icon: "kanban-square",
			when: "4m",
			ref: { view: "resources", item: "board-eng", bview: "timeline" },
		},
		{
			id: "r3",
			label: "talos-tower",
			kind: "machine",
			icon: "server",
			when: "12m",
			ref: { view: "environments", item: "m-talos" },
		},
		{
			id: "r4",
			label: "Deps to latest",
			kind: "session",
			icon: "square-terminal",
			when: "1h",
			ref: { view: "home", item: "s-419" },
		},
		{
			id: "r5",
			label: "Design",
			kind: "board",
			icon: "kanban-square",
			when: "3h",
			ref: { view: "resources", item: "board-design" },
		},
	] as RecentItem[],

	inbox: [
		{
			id: "i1",
			who: "Reviewer",
			agent: true,
			actsAs: "team-design",
			what: "couldn't finish",
			ref: "s-12",
			when: "12m",
			unread: true,
		},
		{
			id: "i2",
			who: "Builder",
			agent: true,
			actsAs: "team-eng",
			what: "opened PR #163 for",
			ref: "NEVR-229",
			when: "40m",
			unread: true,
		},
		{
			id: "i3",
			who: "Talos",
			agent: true,
			actsAs: "nevr",
			what: "triaged",
			ref: "s-scout",
			when: "2h",
			unread: true,
		},
		{
			id: "i4",
			who: "Faris",
			agent: false,
			what: "commented on",
			ref: "NEVR-150",
			when: "yesterday",
			unread: false,
		},
		{
			id: "i5",
			who: "Scout",
			agent: true,
			actsAs: "nevr",
			what: "filed",
			ref: "art-report",
			when: "yesterday",
			unread: false,
		},
	] as InboxItem[],

	owners: [
		{ id: "raisal", kind: "individual", name: "Raisal W" },
		{ id: "team-eng", kind: "team", name: "Engineering" },
		{ id: "team-design", kind: "team", name: "Design" },
		{ id: "nevr", kind: "org", name: "Nevr Labs" },
	] as Owner[],

	objects: [
		{
			id: "board-eng",
			type: "boards",
			label: "Engineering",
			ownerId: "team-eng",
			sub: "13 tickets",
			updated: "2m",
		},
		{
			id: "board-design",
			type: "boards",
			label: "Design",
			ownerId: "team-design",
			sub: "2 tickets",
			updated: "3h",
		},
		{
			id: "board-triage",
			type: "boards",
			label: "Triage",
			ownerId: "nevr",
			sub: "1 ticket",
			updated: "1d",
		},
		{
			id: "board-raisal",
			type: "boards",
			label: "Personal",
			ownerId: "raisal",
			sub: "No tickets",
			updated: "4d",
		},
		{
			id: "repo-stellarc",
			type: "repos",
			label: "stellarc",
			ownerId: "team-eng",
			sub: "GitHub, private",
			updated: "8m",
		},
		{
			id: "repo-arclet",
			type: "repos",
			label: "arclet",
			ownerId: "team-eng",
			sub: "GitHub, private",
			updated: "1h",
		},
		{
			id: "repo-brand",
			type: "repos",
			label: "brand-assets",
			ownerId: "team-design",
			sub: "GitHub, private",
			updated: "6d",
		},
		{
			id: "repo-dotfiles",
			type: "repos",
			label: "dotfiles",
			ownerId: "raisal",
			sub: "GitHub, private",
			updated: "2w",
		},
		{
			id: "bucket-runs",
			type: "buckets",
			label: "run-artifacts",
			ownerId: "team-eng",
			sub: "18.2 GB",
			updated: "1m",
			on: "st-r2",
		},
		{
			id: "bucket-design",
			type: "buckets",
			label: "design-exports",
			ownerId: "team-design",
			sub: "3.1 GB",
			updated: "2d",
			on: "st-r2",
		},
		{
			id: "bucket-backups",
			type: "buckets",
			label: "backups",
			ownerId: "nevr",
			sub: "412 GB",
			updated: "5h",
			on: "st-r2",
		},
		{
			id: "db-stellarc",
			type: "databases",
			label: "stellarc",
			ownerId: "team-eng",
			sub: "PostgreSQL 18",
			updated: "1m",
			on: "dbh-pg",
		},
		{
			id: "db-analytics",
			type: "databases",
			label: "analytics",
			ownerId: "nevr",
			sub: "ClickHouse",
			updated: "12m",
			on: "dbh-ch",
		},
		{
			id: "db-scratch",
			type: "databases",
			label: "scratch",
			ownerId: "raisal",
			sub: "PostgreSQL 18",
			updated: "3d",
			on: "dbh-pg",
		},
		{
			id: "doc-contracts",
			type: "docs",
			label: "Agent view contracts",
			ownerId: "team-eng",
			sub: "14 links",
			updated: "2h",
		},
		{
			id: "doc-release",
			type: "docs",
			label: "Release checklist",
			ownerId: "team-eng",
			sub: "6 links",
			updated: "1d",
		},
		{
			id: "doc-onboarding",
			type: "docs",
			label: "Onboarding",
			ownerId: "nevr",
			sub: "22 links",
			updated: "5d",
		},
		{
			id: "doc-daily",
			type: "docs",
			label: "Daily notes",
			ownerId: "raisal",
			sub: "3 links",
			updated: "30m",
		},
		{
			id: "art-roadmap",
			type: "artifacts",
			label: "2027 roadmap.xlsx",
			ownerId: "nevr",
			sub: "84 KB",
			updated: "1d",
		},
		{
			id: "art-shell",
			type: "artifacts",
			label: "Shell layout.excalidraw",
			ownerId: "team-design",
			sub: "212 KB",
			updated: "4h",
		},
		{
			id: "art-report",
			type: "artifacts",
			label: "Run report.html",
			ownerId: "team-eng",
			sub: "46 KB",
			updated: "18m",
		},
		{
			id: "art-standup",
			type: "artifacts",
			label: "standup.html",
			ownerId: "team-eng",
			sub: "3 KB",
			updated: "1d",
		},
		{
			id: "art-vendor",
			type: "artifacts",
			label: "Vendor agreement.docx",
			ownerId: "nevr",
			sub: "128 KB",
			updated: "1w",
		},
		{
			id: "drive-company",
			type: "drive",
			label: "Company files",
			ownerId: "nevr",
			sub: "Google Drive, synced",
			updated: "6m",
		},
		{
			id: "drive-lab",
			type: "drive",
			label: "Lab NAS",
			ownerId: "team-eng",
			sub: "SMB, synced",
			updated: "20m",
			on: "st-nas",
		},
		{
			id: "drive-raisal",
			type: "drive",
			label: "My OneDrive",
			ownerId: "raisal",
			sub: "OneDrive, paused",
			updated: "2d",
		},
		{
			id: "tool-github",
			type: "tools",
			label: "GitHub",
			ownerId: "nevr",
			sub: "38 tools",
			updated: "1h",
		},
		{
			id: "tool-kaneo",
			type: "tools",
			label: "Kaneo",
			ownerId: "team-eng",
			sub: "45 tools",
			updated: "1d",
		},
		{
			id: "tool-calendar",
			type: "tools",
			label: "Calendar",
			ownerId: "raisal",
			sub: "9 tools",
			updated: "3d",
		},
		{
			id: "model-opus",
			type: "models",
			label: "Claude Opus",
			ownerId: "nevr",
			sub: "Anthropic",
			updated: "1h",
		},
		{
			id: "model-glm",
			type: "models",
			label: "GLM 5.3",
			ownerId: "team-eng",
			sub: "OpenAI-compatible",
			updated: "2d",
		},
		{
			id: "model-deepseek",
			type: "models",
			label: "DeepSeek v4",
			ownerId: "team-eng",
			sub: "OpenAI-compatible",
			updated: "2d",
		},
		{
			id: "m-talos",
			type: "machines",
			label: "talos-tower",
			ownerId: "nevr",
			sub: "Linux, online",
			updated: "now",
			status: "ok",
		},
		{
			id: "m-farm",
			type: "machines",
			label: "build-farm-01",
			ownerId: "team-eng",
			sub: "Linux, degraded",
			updated: "now",
			status: "warn",
		},
		{
			id: "m-zephyr",
			type: "machines",
			label: "zephyr-m16",
			ownerId: "raisal",
			sub: "Linux, online",
			updated: "now",
			status: "ok",
		},
		{
			id: "st-r2",
			type: "storage",
			label: "Cloudflare R2",
			ownerId: "nevr",
			sub: "3 buckets, healthy",
			updated: "5m",
			status: "ok",
		},
		{
			id: "st-nas",
			type: "storage",
			label: "Lab NAS",
			ownerId: "team-eng",
			sub: "1 drive, healthy",
			updated: "20m",
			status: "ok",
			on: "m-talos",
		},
		{
			id: "dbh-pg",
			type: "db-servers",
			label: "PostgreSQL primary",
			ownerId: "nevr",
			sub: "2 databases, healthy",
			updated: "1m",
			status: "ok",
			on: "m-talos",
		},
		{
			id: "dbh-ch",
			type: "db-servers",
			label: "ClickHouse",
			ownerId: "team-eng",
			sub: "1 database, healthy",
			updated: "12m",
			status: "ok",
			on: "m-farm",
		},
		{
			id: "dep-web",
			type: "deployments",
			label: "stellarc-web",
			ownerId: "team-eng",
			sub: "Production, live",
			updated: "2d",
			status: "ok",
		},
		{
			id: "dep-gateway",
			type: "deployments",
			label: "stellarc-gateway",
			ownerId: "team-eng",
			sub: "Production, live",
			updated: "5d",
			status: "ok",
		},
		{
			id: "dep-docs",
			type: "deployments",
			label: "docs-site",
			ownerId: "team-design",
			sub: "Preview, failed",
			updated: "3h",
			status: "err",
			on: "m-farm",
		},
	] as OwnedObject[],

	statuses: [
		{ id: "backlog", label: "Backlog", order: 0, offBoard: true },
		{ id: "todo", label: "To do", order: 1 },
		{ id: "progress", label: "In progress", order: 2 },
		{ id: "review", label: "In review", order: 3 },
		{ id: "done", label: "Done", order: 4, finished: true },
	] as Status[],

	tickets: [
		{
			key: "NEVR-421",
			title: "Merge dev into effect/v4 and port agent features",
			status: "progress",
			pri: "urgent",
			who: "Builder",
			agent: true,
			actsAs: "team-eng",
			labels: ["Effect"],
			start: "2026-11-02",
			due: "2026-11-06",
			boardId: "board-eng",
			body: "Bring the agent features from dev onto effect/v4 in [[repo-stellarc]]. Needs one migration on [[db-stellarc]].",
		},
		{
			key: "NEVR-229",
			title: "Preserve partial transcript on interrupt",
			status: "progress",
			pri: "high",
			who: "Builder",
			agent: true,
			actsAs: "team-eng",
			live: "18m, step 6",
			labels: ["Runner"],
			start: "2026-10-30",
			due: "2026-11-04",
			boardId: "board-eng",
			body: "When a run is interrupted (stopped, cancelled or out of budget), the runner must write the buffered transcript before it reports the attempt as cancelled. The rules are in [[doc-contracts]]. Runs are stored in [[db-stellarc]].",
		},
		{
			key: "NEVR-223",
			title: "Agent transcript surface on shadcn AI elements",
			status: "review",
			pri: "high",
			who: "Reviewer",
			agent: true,
			actsAs: "team-design",
			labels: ["UI"],
			start: "2026-10-27",
			due: "2026-11-03",
			boardId: "board-eng",
			body: "Show a session's transcript with our own components, following [[doc-contracts]]. Layout sketch: [[art-shell]].",
		},
		{
			key: "NEVR-179",
			title: "Agent memory from event-log artifacts",
			status: "review",
			pri: "medium",
			who: "Reviewer",
			agent: true,
			actsAs: "team-eng",
			labels: ["Agents"],
			start: "2026-10-26",
			due: "2026-11-05",
			boardId: "board-eng",
		},
		{
			key: "NEVR-430",
			title: "Shell: views rail, tabs and recent footer",
			status: "todo",
			pri: "high",
			who: "RW",
			agent: false,
			labels: ["UI"],
			start: "2026-11-03",
			due: "2026-11-13",
			boardId: "board-eng",
			body: "The apps rail, the desktop tabs and the Recent list. Sketch: [[art-shell]].",
		},
		{
			key: "NEVR-150",
			title: "A11y floor in the Playwright viewport suite",
			status: "todo",
			pri: "medium",
			who: "FA",
			agent: false,
			labels: ["UI"],
			start: "2026-11-05",
			due: "2026-11-12",
			boardId: "board-design",
		},
		{
			key: "NEVR-55",
			title: "React Compiler, MCP and editor updates",
			status: "todo",
			pri: "medium",
			who: null,
			agent: false,
			labels: ["Deps"],
			start: "2026-11-09",
			due: "2026-11-18",
			boardId: "board-eng",
		},
		{
			key: "NEVR-72",
			title: "Tauri 2.12 verification pass",
			status: "todo",
			pri: "low",
			who: "RW",
			agent: false,
			labels: ["Desktop"],
			start: "2026-11-10",
			due: "2026-11-13",
			boardId: "board-eng",
			body: "Check the desktop build from [[repo-stellarc]] against Tauri 2.12 on [[m-zephyr]].",
		},
		{
			key: "NEVR-415",
			title: "Attempt continuity across retries",
			status: "done",
			pri: "high",
			who: "FA",
			agent: false,
			labels: ["Agents"],
			start: "2026-10-20",
			due: "2026-10-30",
			boardId: "board-eng",
		},
		{
			key: "NEVR-243",
			title: "Per-attempt usage on the task API",
			status: "done",
			pri: "medium",
			who: "FA",
			agent: false,
			labels: ["Agents"],
			start: "2026-10-22",
			due: "2026-10-29",
			boardId: "board-eng",
		},
		{
			key: "NEVR-196",
			title: "Org-level spend caps for agent runs",
			status: "backlog",
			pri: "urgent",
			who: null,
			agent: false,
			labels: ["Agents"],
			boardId: "board-eng",
		},
		{
			key: "NEVR-190",
			title: "Expo build of the mobile shell",
			status: "backlog",
			pri: "high",
			who: null,
			agent: false,
			labels: ["Mobile"],
			boardId: "board-eng",
		},
		{
			key: "NEVR-180",
			title: "Squads: group agents and route by skill",
			status: "backlog",
			pri: "medium",
			who: null,
			agent: false,
			labels: ["Agents"],
			boardId: "board-eng",
		},
		{
			key: "NEVR-181",
			title: "Autopilot schedules per project",
			status: "backlog",
			pri: "low",
			who: null,
			agent: false,
			labels: ["Agents"],
			boardId: "board-eng",
		},
		{
			key: "NEVR-205",
			title: "Calendar sync for due dates",
			status: "backlog",
			pri: "low",
			who: null,
			agent: false,
			labels: ["Integrations"],
			boardId: "board-design",
		},
		{
			key: "NEVR-201",
			title: "Import boards from Linear",
			status: "backlog",
			pri: "none",
			who: null,
			agent: false,
			labels: ["Integrations"],
			boardId: "board-triage",
		},
	] as Omit<Ticket, "id" | "position">[],

	sections: [
		// Home
		{
			id: "h-main",
			view: "home",
			label: null,
			order: 0,
			items: [
				{ id: "new", label: "New session", icon: "square-pen", unlisted: true },
				{ id: "inbox", label: "Inbox", icon: "inbox", count: 3 },
				{ id: "search", label: "Search", icon: "search", unlisted: true },
				{ id: "mine", label: "My tickets", icon: "circle-dot", unlisted: true },
			],
		},
		{
			id: "r-favs",
			view: "resources",
			label: "Favorites",
			order: 1,
			items: [
				{
					id: "fav-agentwork",
					label: "Agent work",
					icon: "bot",
					ref: { view: "resources", item: "board-eng", bview: "agentwork" },
				},
				{
					id: "fav-contracts",
					label: "Agent view contracts",
					icon: "file-text",
					ref: { view: "resources", item: "doc-contracts" },
				},
			],
		},
		// Resources and Environments: each item lists the objects of that type.
		{
			id: "r-main",
			view: "resources",
			label: null,
			order: 0,
			items: [
				{ id: "overview", label: "Overview", icon: "layout-grid" },
				{ id: "boards", label: "Boards", icon: "kanban-square" },
				{ id: "repos", label: "Repos", icon: "book" },
				{ id: "buckets", label: "Buckets", icon: "package" },
				{ id: "databases", label: "Databases", icon: "database" },
				{ id: "docs", label: "Docs", icon: "file-text" },
				{ id: "artifacts", label: "Artifacts", icon: "files" },
				{ id: "drive", label: "Drive", icon: "cloud" },
			],
		},
		{
			id: "w-main",
			view: "workflows",
			label: null,
			order: 0,
			items: [
				{ id: "all", label: "All workflows", icon: "workflow" },
				{ id: "runs", label: "Runs", icon: "history" },
			],
		},
		{
			id: "e-gateways",
			view: "environments",
			label: "Gateways",
			order: 0,
			items: [
				{ id: "tools", label: "Tools", icon: "wrench" },
				{ id: "models", label: "Models", icon: "sparkles" },
			],
		},
		{
			id: "e-infra",
			view: "environments",
			label: "Infrastructure",
			order: 1,
			items: [
				{ id: "machines", label: "Machines", icon: "server" },
				{ id: "storage", label: "Storage backends", icon: "hard-drive" },
				{ id: "db-servers", label: "Database backends", icon: "database-zap" },
			],
		},
		{
			id: "e-delivery",
			view: "environments",
			label: "Delivery",
			order: 2,
			items: [{ id: "deployments", label: "Deployments", icon: "rocket" }],
		},
		// Apps: no sidebar, so an app gets the whole page.
		{
			id: "a-main",
			view: "apps",
			label: null,
			order: 0,
			items: [{ id: "all", label: "Apps", icon: "blocks" }],
		},
		// Chat
		{
			id: "c-channels",
			view: "chat",
			label: "Channels",
			order: 0,
			items: [
				{ id: "c-general", label: "general", icon: "hash" },
				{ id: "c-engineering", label: "engineering", icon: "hash" },
				{ id: "c-design", label: "design", icon: "hash" },
			],
		},
		{
			id: "c-direct",
			view: "chat",
			label: "Direct messages",
			order: 1,
			items: [
				{ id: "c-faris", label: "Faris", icon: "user" },
				{ id: "c-builder", label: "Builder", icon: "bot" },
			],
		},
		// Settings
		{
			id: "set-account",
			view: "settings",
			label: "Account",
			order: 0,
			items: [{ id: "profile", label: "Profile", icon: "user" }],
		},
		{
			id: "set-org",
			view: "settings",
			label: "Organization",
			order: 1,
			items: [
				{ id: "organization", label: "General", icon: "building" },
				{ id: "agents", label: "Agents", icon: "bot" },
				{ id: "members", label: "Members", icon: "users" },
				{ id: "teams", label: "Teams", icon: "users-round" },
			],
		},
		{
			id: "set-auth",
			view: "settings",
			label: "Auth",
			order: 2,
			items: [
				{ id: "sign-in", label: "Sign-in", icon: "shield" },
				{
					id: "auth-apps",
					label: "Apps",
					icon: "blocks",
					ref: { view: "apps", item: "all" },
				},
				{ id: "credentials", label: "Credentials", icon: "key-round" },
				{ id: "delegations", label: "Delegations", icon: "git-branch" },
			],
		},
	] as SidebarSection[],
};
