import { createContext, type ReactNode, use, useMemo } from "react";
import type { Target } from "@/components/shell/nav";
import {
	useApps,
	useLabels,
	useObjects,
	useOwners,
	useRuns,
	useSections,
	useSessions,
	useStatuses,
	useTickets,
	useWorkflows,
} from "@/data/queries";
import { statusOf } from "@/data/workflows";
import type { ItemStatus, Label, Status } from "@/fixtures/data";
import { agents as sampleAgents } from "@/fixtures/sessions";
import { fmtDate } from "@/lib/format";
import { PRIORITY_LABELS } from "@/lib/icons";
import { SAMPLE } from "@/lib/sample";

/*
 * Everything with an id, in one index: objects, tickets, sessions, agents, apps,
 * workflows and their runs.
 * Links, hover cards, the preview drawer, full pages, tabs and search all read
 * it, so a new kind of thing gets all of them by being added here.
 */
interface Fact {
	label: string;
	value: string;
	/** Id of the entity the value names. */
	ref?: string;
	/** Somebody's id, to show their name instead of the value. */
	who?: string;
}

export interface Entity {
	id: string;
	kind: string;
	label: string;
	/** What an inline link shows when the full label is too long. */
	short?: string;
	icon: string;
	status?: ItemStatus;
	/** Its own page. */
	target: Target;
	/** Sidebar item it is listed under. */
	parent?: string;
	owner?: string;
	/** The agent on it and who it acts as: "Builder as Engineering". */
	by?: string;
	updated?: string;
	body?: string;
	facts: Fact[];
	/** Ids of everything it mentions. */
	refs: string[];
}

const KINDS: Record<string, string> = {
	boards: "Board",
	repos: "Repo",
	buckets: "Bucket",
	databases: "Database",
	docs: "Doc",
	artifacts: "Artifact",
	drive: "Drive",
	tools: "Tool server",
	models: "Model",
	machines: "Machine",
	storage: "Storage backend",
	"db-servers": "Database backend",
	deployments: "Deployment",
};

const agents = SAMPLE ? sampleAgents : [];

const refsIn = (text = "") =>
	[...text.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);

/** Keeps facts that have a value. */
const facts = (
	...rows: [
		label: string,
		value: string | undefined,
		ref?: string,
		who?: string,
	][]
): Fact[] =>
	rows.flatMap(([label, value, ref, who]) =>
		value ? [{ label, value, ref, who }] : [],
	);

const EntitiesContext = createContext({
	entities: new Map<string, Entity>(),
	statuses: new Map<string, Status>(),
	labels: new Map<string, Label>(),
});
export const useEntities = () => use(EntitiesContext).entities;
/** Statuses and labels by id, for drawing a ticket. */
export const useTicketNames = () => use(EntitiesContext);

export function EntitiesProvider({ children }: { children: ReactNode }) {
	const objects = useObjects();
	const owners = useOwners();
	const tickets = useTickets();
	const sessions = useSessions();
	const statuses = useStatuses();
	const labels = useLabels();
	const sections = useSections();
	const apps = useApps();
	const workflows = useWorkflows();
	const runs = useRuns();

	const entities = useMemo(() => {
		const ownerName = (id?: string) => owners?.find((o) => o.id === id)?.name;
		const objectName = (id?: string) =>
			objects?.find((o) => o.id === id)?.label;
		const agentName = (id?: string) => agents.find((a) => a.id === id)?.name;
		const agentAs = (agent?: string, actsAs?: string) =>
			`${agent} as ${ownerName(actsAs)}`;
		const all: Entity[] = [];
		// Facts and body can mention things; `said` is any other text that does.
		const add = (e: Omit<Entity, "refs">, said: string[] = []) =>
			all.push({
				...e,
				refs: [
					...e.facts.flatMap((f) => f.ref ?? []),
					...[e.body, ...said].flatMap(refsIn),
				],
			});

		for (const s of sessions ?? []) {
			const last = s.messages.filter((m) => m.from === "agent").at(-1);
			add(
				{
					id: s.id,
					kind: "Session",
					label: s.title,
					icon: "message-square-text",
					status: s.status,
					target: { view: "home", item: s.id },
					by: agentAs(agentName(s.agentId), s.actsAs),
					updated: s.when,
					body: last && "text" in last ? last.text : undefined,
					facts: facts(
						["Agent", agentName(s.agentId), s.agentId],
						["Acting as", ownerName(s.actsAs)],
						["Ticket", s.ticket, s.ticket],
						["Repo", objectName(s.repoId), s.repoId],
						["Branch", s.branch],
						["Machine", objectName(s.machineId), s.machineId],
						["Started from", s.about?.label, s.about?.ref],
					),
				},
				s.messages.flatMap((m) => ("text" in m ? m.text : [])),
			);
		}
		for (const a of agents) {
			add({
				id: a.id,
				kind: "Agent",
				label: a.name,
				icon: "bot",
				target: { view: "home", item: a.id },
				body: a.about,
				facts: facts(
					["Harness", a.harness],
					["Model", objectName(a.modelId), a.modelId],
				),
			});
		}
		for (const t of tickets ?? []) {
			const agent = agents.find((a) => t.agent && a.name === t.who);
			const by = agent && agentAs(agent.name, t.actsAs);
			add({
				id: t.key,
				kind: "Ticket",
				label: t.title,
				short: t.key,
				icon: "circle-dot",
				target: { view: "resources", item: t.key },
				parent: "boards",
				by,
				body: t.body,
				facts: facts(
					["Status", statuses?.find((s) => s.id === t.status)?.label],
					["Priority", PRIORITY_LABELS[t.pri]],
					[
						"Assignee",
						by ?? t.who ?? "Nobody",
						agent?.id,
						by ? undefined : (t.who ?? undefined),
					],
					...t.labels.map((id): [string, string | undefined] => [
						"Label",
						labels?.find((l) => l.id === id)?.label,
					]),
					["Board", objectName(t.boardId), t.boardId],
					["Due", t.due && fmtDate(t.due)],
				),
			});
		}
		for (const o of objects ?? []) {
			const section = sections?.find((s) =>
				s.items.some((it) => it.id === o.type),
			);
			if (!section) continue;
			add({
				id: o.id,
				kind: KINDS[o.type] ?? o.type,
				label: o.label,
				icon: section.items.find((it) => it.id === o.type)?.icon ?? "layers",
				status: o.status,
				target: { view: section.view, item: o.id },
				parent: o.type,
				owner: o.ownerId,
				updated: o.updated,
				facts: facts(
					["Details", o.sub],
					["Owner", ownerName(o.ownerId)],
					["Runs on", objectName(o.on), o.on],
					["Updated", o.updated],
				),
			});
		}
		for (const a of apps ?? []) {
			const site = "url" in a.screen ? a.screen : undefined;
			const made = "url" in a.screen ? undefined : a.screen;
			add({
				id: a.id,
				kind: "App",
				label: a.name,
				icon: a.icon,
				target: { view: "apps", item: a.id },
				owner: a.ownerId,
				updated: a.updated,
				body: a.about,
				facts: facts(
					["Owner", ownerName(a.ownerId)],
					["Site", site && new URL(site.url).host],
					["Version", made && String(made.version)],
					["Screen", made && objectName(made.artifactId), made?.artifactId],
					...a.resourceIds.map((id): [string, string | undefined, string] => [
						"Works on",
						objectName(id),
						id,
					]),
				),
			});
		}
		for (const w of workflows ?? []) {
			add({
				id: w.id,
				kind: "Workflow",
				label: w.name,
				icon: "workflow",
				target: { view: "workflows", item: w.id },
				parent: "all",
				owner: w.ownerId,
				body: w.about,
				facts: facts(
					["Starts", w.trigger?.label ?? "By hand"],
					["Owner", ownerName(w.ownerId)],
					["Version", String(w.version)],
				),
			});
		}
		for (const r of runs ?? []) {
			const flow = workflows?.find((w) => w.id === r.workflowId);
			add({
				id: r.id,
				kind: "Run",
				label: `${flow?.name} #${r.n}`,
				icon: "history",
				status: statusOf(r),
				target: { view: "workflows", item: r.id },
				parent: "runs",
				updated: r.when,
				facts: facts(
					["Workflow", flow?.name, r.workflowId],
					["Started by", r.startedBy],
					["Acting as", ownerName(r.actsAs)],
				),
			});
		}
		return {
			entities: new Map(all.map((e) => [e.id, e])),
			statuses: new Map((statuses ?? []).map((s) => [s.id, s])),
			labels: new Map((labels ?? []).map((l) => [l.id, l])),
		};
	}, [
		objects,
		owners,
		tickets,
		sessions,
		statuses,
		labels,
		sections,
		apps,
		workflows,
		runs,
	]);

	return <EntitiesContext value={entities}>{children}</EntitiesContext>;
}
