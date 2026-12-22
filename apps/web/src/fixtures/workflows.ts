/*
 * Workflows and their runs. A workflow is data: steps, and which steps each one
 * waits for. Every change makes a new version, and a run keeps the version it
 * started with. Sample data; NEVR-434 swaps the source.
 */
import type { ItemStatus } from "./data";

export type StepKind = "tool" | "agent" | "code" | "approval";

export interface Step {
	id: string;
	name: string;
	kind: StepKind;
	/** A tool id, a command, what the agent is asked, or who approves. */
	does: string;
	/** Set on an agent step. */
	agentId?: string;
	/** Steps that must finish first. */
	after: string[];
}

export interface Workflow {
	id: string;
	name: string;
	about: string;
	ownerId: string;
	version: number;
	/** What starts it, or nothing if people start it by hand. */
	trigger?: { icon: string; label: string };
	/** Whether the trigger is switched on. */
	on: boolean;
	steps: Step[];
}

interface StepRun {
	/** `warn` waits for a person; `idle` has not started. */
	status: ItemStatus;
	took?: string;
	/** What it said, or why it failed. */
	note?: string;
}

export interface Run {
	id: string;
	workflowId: string;
	n: number;
	version: number;
	startedBy: string;
	/**
	 * Whose access it has. A trigger runs as the workflow's owner; a run started
	 * by hand has the access of whoever started it.
	 */
	actsAs: string;
	/** Sort position, newest first. */
	at: number;
	when: string;
	took?: string;
	steps: Record<string, StepRun>;
}

export const workflows: Workflow[] = [
	{
		id: "wf-release",
		name: "Release stellarc",
		about: "Tests, builds and ships the main branch after a person says yes.",
		ownerId: "team-eng",
		version: 7,
		on: true,
		steps: [
			{ id: "test", name: "Test", kind: "code", does: "bun test", after: [] },
			{
				id: "build",
				name: "Build",
				kind: "code",
				does: "bun run build",
				after: [],
			},
			{
				id: "notes",
				name: "Write the notes",
				kind: "agent",
				agentId: "a-builder",
				does: "Summarize what changed since the last release",
				after: [],
			},
			{
				id: "approve",
				name: "Approve release",
				kind: "approval",
				does: "Anyone in Engineering can answer, except whoever started it",
				after: ["test", "build", "notes"],
			},
			{
				id: "deploy",
				name: "Deploy",
				kind: "tool",
				does: "deployments.create",
				after: ["approve"],
			},
			{
				id: "announce",
				name: "Announce",
				kind: "tool",
				does: "chat.post",
				after: ["deploy"],
			},
		],
	},
	{
		id: "wf-review",
		name: "Review a pull request",
		about: "Gives every ticket that reaches review a first look.",
		ownerId: "team-eng",
		version: 4,
		trigger: { icon: "circle-dot", label: "When a ticket moves to review" },
		on: true,
		steps: [
			{
				id: "diff",
				name: "Get the changes",
				kind: "tool",
				does: "repos.diff",
				after: [],
			},
			{
				id: "checks",
				name: "Run the checks",
				kind: "code",
				does: "bun run check",
				after: ["diff"],
			},
			{
				id: "review",
				name: "Review",
				kind: "agent",
				agentId: "a-reviewer",
				does: "Review the changes against the contracts",
				after: ["diff"],
			},
			{
				id: "comment",
				name: "Comment",
				kind: "tool",
				does: "tickets.comment",
				after: ["checks", "review"],
			},
		],
	},
	{
		id: "wf-digest",
		name: "Morning digest",
		about: "What moved yesterday and what needs you today.",
		ownerId: "raisal",
		version: 2,
		trigger: { icon: "clock", label: "Weekdays at 09:00" },
		on: true,
		steps: [
			{
				id: "tickets",
				name: "Get tickets",
				kind: "tool",
				does: "tickets.list",
				after: [],
			},
			{
				id: "write",
				name: "Write the digest",
				kind: "agent",
				agentId: "a-scout",
				does: "Five lines at most, blockers first",
				after: ["tickets"],
			},
			{
				id: "send",
				name: "Send it",
				kind: "tool",
				does: "chat.post",
				after: ["write"],
			},
		],
	},
	{
		id: "wf-restore",
		name: "Restore test",
		about: "Proves the latest backup can really be restored.",
		ownerId: "nevr",
		version: 1,
		trigger: { icon: "clock", label: "Sundays at 03:00" },
		on: false,
		steps: [
			{
				id: "copy",
				name: "Copy the backup",
				kind: "tool",
				does: "buckets.copy",
				after: [],
			},
			{
				id: "restore",
				name: "Restore",
				kind: "code",
				does: "pg_restore --create latest.dump",
				after: ["copy"],
			},
			{
				id: "verify",
				name: "Compare row counts",
				kind: "code",
				does: "bun run verify-restore",
				after: ["restore"],
			},
		],
	},
];

/** A finished run; `failed` names the step that broke it and why. */
function past(
	workflowId: string,
	n: number,
	run: Pick<Run, "at" | "when" | "took" | "startedBy" | "actsAs">,
	failed?: [step: string, why: string],
): Run {
	const flow = workflows.find((w) => w.id === workflowId);
	const steps: Run["steps"] = {};
	for (const { id, after } of flow?.steps ?? []) {
		if (id === failed?.[0]) steps[id] = { status: "err", note: failed[1] };
		else {
			const ready = after.every((before) => steps[before]?.status === "ok");
			steps[id] = { status: ready ? "ok" : "idle" };
		}
	}
	return {
		id: `run-${workflowId.slice(3)}-${n}`,
		workflowId,
		n,
		version: flow?.version ?? 1,
		...run,
		steps,
	};
}

const byTicket = (key: string) => ({
	startedBy: `${key} moving to review`,
	actsAs: "team-eng",
});
const onSchedule = (actsAs: string) => ({ startedBy: "the schedule", actsAs });
const byRaisal = { startedBy: "Raisal W", actsAs: "raisal" };

export const runs: Run[] = [
	{
		id: "run-release-42",
		workflowId: "wf-release",
		n: 42,
		version: 7,
		startedBy: "Builder as Engineering",
		actsAs: "team-eng",
		at: 100,
		when: "4m",
		steps: {
			test: { status: "ok", took: "1m 48s", note: "212 passed" },
			build: { status: "ok", took: "52s" },
			notes: { status: "ok", took: "31s", note: "9 changes, 1 breaking" },
			approve: { status: "warn" },
			deploy: { status: "idle" },
			announce: { status: "idle" },
		},
	},
	{
		id: "run-review-118",
		workflowId: "wf-review",
		n: 118,
		version: 4,
		...byTicket("NEVR-223"),
		at: 99,
		when: "6m",
		steps: {
			diff: { status: "ok", took: "2s", note: "9 files" },
			checks: { status: "ok", took: "1m 12s" },
			review: { status: "run" },
			comment: { status: "idle" },
		},
	},
	past("wf-digest", 63, {
		...onSchedule("raisal"),
		at: 90,
		when: "7h",
		took: "24s",
	}),
	past("wf-review", 117, {
		...byTicket("NEVR-419"),
		at: 89,
		when: "9h",
		took: "3m 05s",
	}),
	past(
		"wf-review",
		116,
		{ ...byTicket("NEVR-417"), at: 80, when: "1d", took: "1m 20s" },
		["checks", "bun run check: 2 type errors in src/router.ts"],
	),
	past("wf-digest", 62, {
		...onSchedule("raisal"),
		at: 79,
		when: "1d",
		took: "22s",
	}),
	past("wf-release", 41, {
		...byRaisal,
		at: 70,
		when: "2d",
		took: "9m 14s",
	}),
	past(
		"wf-restore",
		12,
		{ ...onSchedule("nevr"), at: 69, when: "2d", took: "18m" },
		["verify", "events: 48,201 rows restored, 48,377 expected"],
	),
	past("wf-release", 40, { ...byRaisal, at: 60, when: "5d", took: "2m 02s" }, [
		"test",
		"3 failed in tests/runner-interrupt.test.ts",
	]),
	past("wf-release", 39, { ...byRaisal, at: 50, when: "1w", took: "8m 51s" }),
	past("wf-restore", 11, {
		...onSchedule("nevr"),
		at: 49,
		when: "1w",
		took: "21m",
	}),
];
