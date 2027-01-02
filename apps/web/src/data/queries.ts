/*
 * Data hooks: useLiveQuery over the collections in boards.ts, which come from
 * the server, and in collections.ts, which hold sample data. Components read
 * data only through these hooks, never from the fixtures.
 */
import { eq, useLiveQuery } from "@tanstack/react-db";
import { useStore } from "@tanstack/react-store";
import type { Store } from "@tanstack/store";
import { useEffect } from "react";

import { byPlace, type Tracker, useTracker } from "@/data/boards";
import {
	appsCollection,
	inboxCollection,
	orgsCollection,
	ownersCollection,
	runsCollection,
	sectionsCollection,
	sessionsCollection,
	workflowsCollection,
} from "@/data/collections";
import type { SourceState } from "@/data/server";
import type { Org, Owner, SidebarSection, ViewId } from "@/fixtures/data";
import { SAMPLE } from "@/lib/sample";
import { orgStore } from "@/state/org";
import { type Me, sessionStore } from "@/state/session";

const NOBODY: Me = { id: "", name: "", email: "", orgs: [] };
/** You. */
export const useMe = () =>
	useStore(sessionStore, (s) => (s.is === "in" ? s.me : NOBODY));

/** "Raisal W" is RW. */
export const initialsOf = (name: string) =>
	name
		.split(/\s+/)
		.slice(0, 2)
		.map((word) => [...word][0] ?? "")
		.join("")
		.toUpperCase();

interface Called {
	/** Nothing until it is known. */
	name?: string;
	initials?: string;
	picture?: string;
	deactivated?: boolean;
}
/** What to call somebody: decided here, and nowhere else. Whoever isn't in the
 * organization has no name here, like an author from before an import. */
export function usePerson(id: string | null): Called {
	const me = useMe();
	const { people } = useTracker();
	const found = useStore(people.known, (all) => all.get(id ?? ""));
	useEffect(() => (id ? people.show(id) : undefined), [people, id]);
	if (!id) return { name: "Nobody" };
	if (SAMPLE && id !== me.id) return { name: id, initials: id };
	const name = id === me.id ? me.name : found?.name;
	if (!name) return found === undefined ? {} : { name: "Deleted user" };
	return {
		name,
		initials: initialsOf(name),
		picture: found?.picture ?? undefined,
		deactivated: found?.active === false,
	};
}

export function useOrgs(): Org[] | undefined {
	const sample = useLiveQuery({
		query: (q) => q.from({ org: orgsCollection }),
	}).data;
	const { orgs, email } = useMe();
	if (SAMPLE) return sample;
	return orgs.map(({ id, name }) => ({
		id,
		name,
		initials: initialsOf(name),
		server: location.host,
		account: email,
		role: "member",
	}));
}

export function useCurrentOrg() {
	const id = useStore(orgStore);
	return useOrgs()?.find((o) => o.id === id);
}

/** What an app that supports OpenID Connect needs to find this server. */
export const useSetupAddress = () =>
	`https://${useCurrentOrg()?.server}/.well-known/openid-configuration`;

export function useSidebarSections(view: ViewId): SidebarSection[] | undefined {
	const boards = useObjects() ?? [];
	const tickets = useTickets() ?? [];
	const finished = new Set(
		useStatuses()?.flatMap((s) => (s.finished ? s.id : [])),
	);
	const sections: SidebarSection[] | undefined = useLiveQuery({
		query: (q) =>
			q
				.from({ section: sectionsCollection })
				.where(({ section }) => eq(section.view, view))
				.orderBy(({ section }) => section.order, "asc"),
	}).data;
	if (SAMPLE || view !== "resources") return sections;
	return [
		...(sections ?? []),
		{
			id: "r-boards",
			view,
			label: "Boards",
			order: 1,
			items: boards
				.filter((b) => !b.archived)
				.map((b) => ({
					id: b.id,
					label: b.label,
					icon: "kanban-square",
					/** What is still to do. */
					count: tickets.filter(
						(t) => t.boardId === b.id && !finished.has(t.status),
					).length,
				})),
		},
	];
}

export function useInbox() {
	return useLiveQuery({
		query: (q) =>
			q.from({ item: inboxCollection }).orderBy(({ item }) => item.id, "asc"),
	}).data;
}

export function useOwners(): Owner[] | undefined {
	const sample = useLiveQuery({
		query: (q) => q.from({ owner: ownersCollection }),
	}).data;
	const org = useCurrentOrg();
	if (SAMPLE) return sample;
	return org && [{ id: org.id, kind: "org", name: org.name }];
}

const NONE: never[] = [];
/** Nothing at all, once the server says that you may not see it any more. The
 * rows may still be there: TanStack DB removes none while a change to any of
 * them is on its way. */
function useAllowed<T>(
	from: { state: Store<SourceState> },
	rows: T[] | undefined,
): T[] | undefined {
	const denied = useStore(from.state, (s) => s.failed === "denied");
	return denied ? NONE : rows;
}

/** Boards, and in sample data everything else that people make and own. */
export function useObjects() {
	const tracker = useTracker();
	const { boards } = tracker;
	const rows = useLiveQuery({
		query: (q) => {
			const all = q.from({ object: boards });
			return SAMPLE
				? all
				: all
						.orderBy(({ object }) => object.position, "asc")
						.orderBy(({ object }) => object.id, "asc");
		},
	}).data;
	return useAllowed(tracker, rows);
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
	const tracker = useTracker();
	const { tickets } = tracker;
	const rows = useLiveQuery({
		query: (q) => q.from({ ticket: tickets }),
	}).data;
	return useAllowed(tracker, rows);
}

/** The statuses of every board, each board's in its own order. */
export function useStatuses() {
	const tracker = useTracker();
	const { statuses } = tracker;
	const rows = useLiveQuery({
		query: (q) =>
			q
				.from({ status: statuses })
				.orderBy(({ status }) => status.order, "asc")
				.orderBy(({ status }) => status.id, "asc"),
	}).data;
	return useAllowed(tracker, rows);
}

/** The columns of one board. */
export const useBoardStatuses = (boardId: string | undefined) =>
	useStatuses()?.filter((s) => !s.boardId || s.boardId === boardId);

export function useLabels() {
	const tracker = useTracker();
	const { labels } = tracker;
	const rows = useLiveQuery({
		query: (q) =>
			q.from({ label: labels }).orderBy(({ label }) => label.label, "asc"),
	}).data;
	return useAllowed(tracker, rows);
}

/** The saved views of every board, the oldest first. */
export function useSavedViews() {
	const tracker = useTracker();
	const { views } = tracker;
	const rows = useLiveQuery({
		query: (q) =>
			q
				.from({ view: views })
				.orderBy(({ view }) => view.at, "asc")
				.orderBy(({ view }) => view.id, "asc"),
	}).data;
	return useAllowed(tracker, rows) ?? NONE;
}

/** The comments of an open ticket, oldest first. */
export function useComments(comments: ReturnType<Tracker["comments"]>) {
	const { all } = comments;
	const rows = useLiveQuery({
		query: (q) =>
			q
				.from({ comment: all })
				.orderBy(({ comment }) => comment.at, "asc")
				.orderBy(({ comment }) => comment.id, "asc"),
	}).data;
	return useAllowed(comments, rows) ?? NONE;
}

/** Tickets of one board (all statuses, backlog included), in their order. */
export const useBoardTickets = (boardId: string) =>
	useTickets()
		?.filter((t) => t.boardId === boardId)
		.sort(byPlace);
