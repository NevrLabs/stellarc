/*
 * TanStack DB collections of everything the server has no API for yet: sample
 * rows in a sample build, nothing at all in a real one. Boards and tickets are in
 * boards.ts, which reads them from the server. Components see only the hooks in
 * queries.ts.
 */
import {
	createCollection,
	localOnlyCollectionOptions,
} from "@tanstack/react-db";

import { apps } from "@/fixtures/apps";
import {
	fixtures,
	type Label,
	type SidebarSection,
	type Ticket,
} from "@/fixtures/data";
import { sessions } from "@/fixtures/sessions";
import { runs, workflows } from "@/fixtures/workflows";
import { SAMPLE } from "@/lib/sample";

/** The pages that work with a real server. */
const SECTIONS: SidebarSection[] = [
	{
		id: "h-main",
		view: "home",
		label: null,
		order: 0,
		items: [
			{ id: "mine", label: "My tickets", icon: "circle-dot" },
			{ id: "search", label: "Search", icon: "search" },
		],
	},
	{
		id: "r-main",
		view: "resources",
		label: null,
		order: 0,
		items: [{ id: "boards", label: "All boards", icon: "kanban-square" }],
	},
	{
		id: "set-account",
		view: "settings",
		label: "Account",
		order: 0,
		items: [{ id: "profile", label: "Profile", icon: "user" }],
	},
];

export const orgsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (org) => org.id,
		initialData: SAMPLE ? fixtures.orgs : [],
	}),
);

export const sectionsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (section) => section.id,
		initialData: SAMPLE ? fixtures.sections : SECTIONS,
	}),
);

export const recentCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (item) => item.id,
		initialData: SAMPLE ? fixtures.recent : [],
	}),
);

export const inboxCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (item) => item.id,
		initialData: SAMPLE ? fixtures.inbox : [],
	}),
);

export const ownersCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (owner) => owner.id,
		initialData: SAMPLE ? fixtures.owners : [],
	}),
);

export const objectsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (object) => object.id,
		initialData: SAMPLE ? fixtures.objects : [],
	}),
);

export const statusesCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (status) => status.id,
		initialData: SAMPLE ? fixtures.statuses : [],
	}),
);

export const ticketsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (ticket) => ticket.key,
		initialData: SAMPLE
			? fixtures.tickets.map(
					(ticket, position): Ticket => ({
						...ticket,
						id: ticket.key,
						position,
					}),
				)
			: [],
	}),
);

export const labelsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (label) => label.id,
		initialData: SAMPLE
			? [...new Set(fixtures.tickets.flatMap((t) => t.labels))].map(
					(label): Label => ({ id: label, label }),
				)
			: [],
	}),
);

export const sessionsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (session) => session.id,
		initialData: SAMPLE ? sessions : [],
	}),
);

export const appsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (app) => app.id,
		initialData: SAMPLE ? apps : [],
	}),
);

export const workflowsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (workflow) => workflow.id,
		initialData: SAMPLE ? workflows : [],
	}),
);

export const runsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (run) => run.id,
		initialData: SAMPLE ? runs : [],
	}),
);
