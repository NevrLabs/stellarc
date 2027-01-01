/*
 * Agent sessions and the agents that run them. Sample data in the shape the
 * Home app reads; NEVR-434 swaps the source, not the components.
 * `[[id]]` in any text links to that object, ticket, session or agent.
 */
import type { Target } from "../components/shell/nav";
import type { ItemStatus } from "./data";

export interface Agent {
	id: string;
	name: string;
	harness: string;
	modelId: string;
	about: string;
}

/** `id` marks your place when you come back to a session. */
export type Message = { id: string } & (
	| { from: "user" | "agent"; text: string }
	| { from: "work"; label: string; steps: string[] }
	| {
			from: "changes";
			files: { path: string; add: number; del: number }[];
	  }
);

export interface Session {
	id: string;
	title: string;
	agentId: string;
	/** The person, team or org the agent acts as. Both are always recorded. */
	actsAs: string;
	status: ItemStatus;
	/** Sort position, newest first. */
	at: number;
	when: string;
	repoId?: string;
	branch?: string;
	ticket?: string;
	machineId?: string;
	/** The page it was started from; `ref` if that page is one entity's. */
	about?: { label: string; icon: string; target: Target; ref?: string };
	/** When a session with status "err" failed. */
	failedAt?: number;
	/** Hidden until then. See lib/session-lifecycle.ts. */
	snoozedUntil?: number;
	snoozedAt?: number;
	/** Done for now. */
	settledAt?: number;
	/** A command waiting for a yes or no. Shown in full, never shortened. */
	approval?: string;
	messages: Message[];
}

export const agents: Agent[] = [
	{
		id: "a-builder",
		name: "Builder",
		harness: "hermes",
		modelId: "model-glm",
		about: "Takes a ticket to a pull request.",
	},
	{
		id: "a-reviewer",
		name: "Reviewer",
		harness: "hermes",
		modelId: "model-deepseek",
		about: "Reviews pull requests and asks for changes.",
	},
	{
		id: "a-scout",
		name: "Scout",
		harness: "hermes",
		modelId: "model-glm",
		about: "Watches releases and competitors, then files reports.",
	},
	{
		id: "a-talos",
		name: "Talos",
		harness: "hermes",
		modelId: "model-opus",
		about: "Runs the homelab and triages incoming work.",
	},
];

export const sessions: Session[] = [
	{
		id: "s-421",
		title: "Port agent features to v4",
		agentId: "a-builder",
		actsAs: "team-eng",
		status: "warn",
		at: 6,
		when: "6m",
		repoId: "repo-stellarc",
		branch: "feat/agent-port",
		ticket: "NEVR-421",
		machineId: "m-farm",
		approval: "bun run db:migrate --database stellarc --to 0042_agent_runs",
		messages: [
			{
				id: "s-421-1",
				from: "user",
				text: "Merge dev into effect/v4 and bring the agent features across. Ticket is [[NEVR-421]].",
			},
			{
				id: "s-421-2",
				from: "work",
				label: "Worked for 6m 02s",
				steps: [
					"Read 14 files in apps/stellarc-api",
					"Merged dev, resolved 3 conflicts",
					"Ran bun test: 212 passed",
				],
			},
			{
				id: "s-421-3",
				from: "agent",
				text: "The merge is clean. The agent runs table needs a new migration on [[db-stellarc]] before the last tests can run.",
			},
		],
	},
	{
		id: "s-229",
		title: "Preserve partial transcript",
		agentId: "a-builder",
		actsAs: "team-eng",
		status: "run",
		at: 5,
		when: "18m",
		repoId: "repo-stellarc",
		branch: "fix/partial-transcript",
		ticket: "NEVR-229",
		machineId: "m-talos",
		messages: [
			{
				id: "s-229-1",
				from: "user",
				text: "When a run is interrupted we lose the end of the transcript. Fix [[NEVR-229]] and follow the rules in [[doc-contracts]].",
			},
			{
				id: "s-229-2",
				from: "work",
				label: "Worked for 12m 40s",
				steps: [
					"Read src/runner.ts and 5 related files",
					"Reproduced the loss with a test that stops a run mid-reply",
					"Ran bun test runner: 1 failed, as expected",
				],
			},
			{
				id: "s-229-3",
				from: "agent",
				text: "Found it. The runner marks the attempt as cancelled before it writes the buffered items, so the last few never reach [[db-stellarc]]. I'm moving the write ahead of the status change.",
			},
			{
				id: "s-229-4",
				from: "changes",
				files: [
					{ path: "src/runner.ts", add: 48, del: 11 },
					{ path: "src/transcript.ts", add: 9, del: 2 },
					{ path: "tests/runner-interrupt.test.ts", add: 64, del: 0 },
				],
			},
			{
				id: "s-229-5",
				from: "user",
				text: "Good. Check it on [[m-farm]] as well, that machine is slower.",
			},
			{
				id: "s-229-6",
				from: "work",
				label: "Working for 3m 10s",
				steps: [
					"Synced the branch to build-farm-01",
					"Running bun test runner",
				],
			},
		],
	},
	{
		id: "s-12",
		title: "Review the agents directory",
		agentId: "a-reviewer",
		actsAs: "team-design",
		status: "err",
		failedAt: Date.now() - 12 * 60_000,
		at: 4,
		when: "12m",
		repoId: "repo-stellarc",
		branch: "feat/agents-directory",
		ticket: "NEVR-223",
		machineId: "m-talos",
		messages: [
			{
				id: "s-12-1",
				from: "user",
				text: "Review the pull request for [[NEVR-223]].",
			},
			{
				id: "s-12-2",
				from: "work",
				label: "Worked for 4m 31s",
				steps: [
					"Read 9 changed files",
					"Opened the preview: 502 from docs-site",
				],
			},
			{
				id: "s-12-3",
				from: "agent",
				text: "I couldn't finish. The preview at [[dep-docs]] failed to deploy, so I can only review the code, not the page. Fix the deployment, then ask me to try again.",
			},
		],
	},
	{
		id: "s-419",
		title: "Deps to latest",
		agentId: "a-builder",
		actsAs: "raisal",
		status: "ok",
		at: 3,
		when: "1h",
		repoId: "repo-arclet",
		branch: "chore/deps",
		machineId: "m-zephyr",
		messages: [
			{
				id: "s-419-1",
				from: "user",
				text: "Update every dependency in [[repo-arclet]].",
			},
			{
				id: "s-419-2",
				from: "work",
				label: "Worked for 41m",
				steps: ["Updated 38 packages", "Ran cargo test: 604 passed"],
			},
			{
				id: "s-419-3",
				from: "agent",
				text: "All 38 packages are current and the tests pass. Nothing needed a code change.",
			},
			{
				id: "s-419-4",
				from: "changes",
				files: [
					{ path: "Cargo.lock", add: 412, del: 398 },
					{ path: "Cargo.toml", add: 21, del: 21 },
				],
			},
		],
	},
	{
		id: "s-scout",
		title: "Competitor radar",
		agentId: "a-scout",
		actsAs: "nevr",
		status: "ok",
		at: 2,
		when: "2h",
		machineId: "m-talos",
		messages: [
			{
				id: "s-scout-1",
				from: "user",
				text: "Weekly competitor report, please.",
			},
			{
				id: "s-scout-2",
				from: "work",
				label: "Worked for 22m",
				steps: ["Read 31 release notes", "Compared them with the roadmap"],
			},
			{
				id: "s-scout-3",
				from: "agent",
				text: "Three releases matter this week. The write-up is in [[art-report]], and I added two ideas to [[art-roadmap]].",
			},
		],
	},
	{
		id: "s-disks",
		title: "Rotate the backup disks",
		agentId: "a-talos",
		actsAs: "nevr",
		status: "ok",
		at: 1,
		when: "5h",
		snoozedUntil: Date.now() + 3 * 60 * 60_000,
		snoozedAt: Date.now(),
		machineId: "m-talos",
		messages: [
			{
				id: "s-disks-1",
				from: "user",
				text: "Tell me when the new disks are in and ready to swap.",
			},
			{
				id: "s-disks-2",
				from: "agent",
				text: "Both disks passed their long test. Swap the old pair on [[m-talos]] when you are next to it, then tell me and I'll start the copy.",
			},
		],
	},
	{
		id: "s-links",
		title: "Fix broken links in the docs",
		agentId: "a-builder",
		actsAs: "team-eng",
		status: "ok",
		at: 0,
		when: "2d",
		settledAt: Date.now() - 24 * 60 * 60_000,
		repoId: "repo-stellarc",
		branch: "fix/docs-links",
		machineId: "m-farm",
		messages: [
			{
				id: "s-links-1",
				from: "user",
				text: "Find and fix the broken links in the docs.",
			},
			{
				id: "s-links-2",
				from: "agent",
				text: "Fixed 9 links. The pull request is merged.",
			},
		],
	},
];

/** How much of each provider's limits is used. */
export const usage = [
	{
		name: "Claude",
		limits: [
			{ label: "5 hours", used: 42, resets: "2h 10m" },
			{ label: "Week", used: 61, resets: "3d" },
		],
	},
	{
		name: "GLM",
		limits: [{ label: "Month", used: 18, resets: "9d" }],
	},
];
