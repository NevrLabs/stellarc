/*
 * The single data-access module for apps/web (orchestrator note on NEVR-433):
 * TanStack DB collections over local-only fixtures. These ARE real TanStack DB
 * collections, so optimistic mutation paths already work; NEVR-434 swaps each
 * `localOnlyCollectionOptions` for a synced adapter (query-db-collection first)
 * without touching any component — components only see the hooks in queries.ts.
 */
import {
	createCollection,
	localOnlyCollectionOptions,
} from "@tanstack/react-db";

import { apps } from "@/fixtures/apps";
import { fixtures } from "@/fixtures/data";
import { sessions } from "@/fixtures/sessions";
import { runs, workflows } from "@/fixtures/workflows";

export const orgsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (org) => org.id,
		initialData: fixtures.orgs,
	}),
);

export const sectionsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (section) => section.id,
		initialData: fixtures.sections,
	}),
);

export const recentCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (item) => item.id,
		initialData: fixtures.recent,
	}),
);

export const inboxCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (item) => item.id,
		initialData: fixtures.inbox,
	}),
);

export const ownersCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (owner) => owner.id,
		initialData: fixtures.owners,
	}),
);

export const objectsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (object) => object.id,
		initialData: fixtures.objects,
	}),
);

export const statusesCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (status) => status.id,
		initialData: fixtures.statuses,
	}),
);

export const boardViewsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (view) => view.id,
		initialData: fixtures.boardViews,
	}),
);

export const ticketsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (ticket) => ticket.key,
		initialData: fixtures.tickets,
	}),
);

export const sessionsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (session) => session.id,
		initialData: sessions,
	}),
);

export const appsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (app) => app.id,
		initialData: apps,
	}),
);

export const workflowsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (workflow) => workflow.id,
		initialData: workflows,
	}),
);

export const runsCollection = createCollection(
	localOnlyCollectionOptions({
		getKey: (run) => run.id,
		initialData: runs,
	}),
);
