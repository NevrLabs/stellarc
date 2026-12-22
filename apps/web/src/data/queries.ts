/*
 * Data hooks: useLiveQuery over the collections in collections.ts. Components
 * consume only these hooks (plus the bare collections for mutations), never
 * the fixtures — that is the seam NEVR-434 re-points at the real API.
 */
import { eq, useLiveQuery } from "@tanstack/react-db";
import { useStore } from "@tanstack/react-store";

import {
	appsCollection,
	boardViewsCollection,
	inboxCollection,
	objectsCollection,
	orgsCollection,
	ownersCollection,
	runsCollection,
	sectionsCollection,
	sessionsCollection,
	statusesCollection,
	ticketsCollection,
	workflowsCollection,
} from "@/data/collections";
import type { ViewId } from "@/fixtures/data";
import { orgStore } from "@/state/org";

export function useOrgs() {
	return useLiveQuery({
		query: (q) => q.from({ org: orgsCollection }),
	}).data;
}

export function useCurrentOrg() {
	const id = useStore(orgStore);
	return useOrgs()?.find((o) => o.id === id);
}

/** What an app that supports OpenID Connect needs to find this server. */
export const useSetupAddress = () =>
	`https://${useCurrentOrg()?.server}/.well-known/openid-configuration`;

export function useSidebarSections(view: ViewId) {
	return useLiveQuery({
		query: (q) =>
			q
				.from({ section: sectionsCollection })
				.where(({ section }) => eq(section.view, view))
				.orderBy(({ section }) => section.order, "asc"),
	}).data;
}

export function useInbox() {
	return useLiveQuery({
		query: (q) =>
			q.from({ item: inboxCollection }).orderBy(({ item }) => item.id, "asc"),
	}).data;
}

export function useOwners() {
	return useLiveQuery({
		query: (q) => q.from({ owner: ownersCollection }),
	}).data;
}

export function useObjects() {
	return useLiveQuery({
		query: (q) => q.from({ object: objectsCollection }),
	}).data;
}

export function useSections() {
	return useLiveQuery({
		query: (q) => q.from({ section: sectionsCollection }),
	}).data;
}

/** The sidebar item behind an `?item=` id, if it is one. */
export function useSidebarItem() {
	const sections = useSections();
	return (view: ViewId, id: string) =>
		sections
			?.filter((s) => s.view === view)
			.flatMap((s) => s.items)
			.find((it) => it.id === id);
}

/** Newest first. */
export function useSessions() {
	return useLiveQuery({
		query: (q) =>
			q
				.from({ session: sessionsCollection })
				.orderBy(({ session }) => session.at, "desc"),
	}).data;
}

/** The apps of the organization you are in. */
export function useApps() {
	const orgId = useStore(orgStore);
	return useLiveQuery({
		query: (q) =>
			q.from({ app: appsCollection }).where(({ app }) => eq(app.orgId, orgId)),
	}).data;
}

export function useWorkflows() {
	return useLiveQuery({
		query: (q) => q.from({ workflow: workflowsCollection }),
	}).data;
}

/** Newest first. */
export function useRuns() {
	return useLiveQuery({
		query: (q) =>
			q.from({ run: runsCollection }).orderBy(({ run }) => run.at, "desc"),
	}).data;
}

export function useTickets() {
	return useLiveQuery({
		query: (q) => q.from({ ticket: ticketsCollection }),
	}).data;
}

export function useStatuses() {
	return useLiveQuery({
		query: (q) =>
			q
				.from({ status: statusesCollection })
				.orderBy(({ status }) => status.order, "asc"),
	}).data;
}

export function useBoardViews() {
	return useLiveQuery({
		query: (q) =>
			q
				.from({ view: boardViewsCollection })
				.orderBy(({ view }) => (view.custom ? 1 : 0), "asc"),
	}).data;
}

/** Tickets of one board (all statuses, backlog included). */
export function useBoardTickets(boardId: string | undefined) {
	return useLiveQuery({
		query: (q) => {
			if (!boardId) return undefined;
			return q
				.from({ ticket: ticketsCollection })
				.where(({ ticket }) => eq(ticket.boardId, boardId));
		},
	}).data;
}
