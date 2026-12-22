import { useStartDraft } from "@/components/home/Composer";
import { OwnerChip } from "@/components/objects/ObjectList";
import { RefLink } from "@/components/objects/Preview";
import {
	Choice,
	SettingsGroup,
	SettingsRow,
} from "@/components/settings/Settings";
import { useGo, useOpen, useTabId } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Ico } from "@/components/ui/icon";
import { Switch } from "@/components/ui/switch";
import { STEP_ICON, WorkflowGraph } from "@/components/workflows/WorkflowGraph";
import { useOwners, useRuns, useWorkflows } from "@/data/queries";
import {
	answerStep,
	setTriggerOn,
	startRun,
	statusOf,
	waitingFirst,
} from "@/data/workflows";
import { type ItemStatus, me } from "@/fixtures/data";
import type { Run, Step, Workflow } from "@/fixtures/workflows";
import { useKept } from "@/state/tabs";

const STATUS: Record<ItemStatus, string> = {
	ok: "Done",
	err: "Failed",
	warn: "Needs you",
	run: "Running",
	idle: "Queued",
};
const TONE: Partial<Record<ItemStatus, string>> = {
	err: "err",
	warn: "warn",
	run: "live",
};

const STRIP = 8;

/** How the last few runs went, oldest first, so the newest is by the time. */
function RunStrip({ runs }: { runs: Run[] }) {
	const last = runs.slice(0, STRIP).map(statusOf).reverse();
	const failed = last.filter((s) => s === "err").length;
	return (
		<span className="strip">
			{last.map((status, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a fixed-length picture
				<i key={i} className={status} />
			))}
			<span className="sr-only">
				{last.length
					? `${failed} of the last ${last.length} runs failed`
					: "Never run"}
			</span>
		</span>
	);
}

function RunRow({ run, name }: { run: Run; name?: string }) {
	const open = useOpen();
	const status = statusOf(run);
	return (
		<a
			className="runrow"
			data-testid="run-row"
			data-key={run.id}
			{...open({ view: "workflows", item: run.id })}
		>
			<span className={`st ${status}`} />
			<span className="t">
				{name} <span className="dim num">#{run.n}</span>
			</span>
			<span className={TONE[status] ?? "dim"}>{STATUS[status]}</span>
			<span className="t dim">{run.startedBy}</span>
			<span className="faint num">{run.took}</span>
			<span className="faint num">{run.when}</span>
		</a>
	);
}

export function WorkflowList() {
	const workflows = useWorkflows() ?? [];
	const runs = useRuns() ?? [];
	const owners = useOwners() ?? [];
	const open = useOpen();
	const draft = useStartDraft();
	const waiting = runs.filter((r) => statusOf(r) === "warn");
	const nameOf = (run: Run) =>
		workflows.find((w) => w.id === run.workflowId)?.name;
	return (
		<main className="work" data-testid="workflow-list">
			<div className="toolbar">
				<div className="crumbs">
					<b>Workflows</b>
					<span className="k">{workflows.length}</span>
				</div>
				<span className="sp" />
				<Button onClick={() => draft("Make a workflow that ")}>
					<Ico n="plus" sm />
					New workflow
				</Button>
			</div>
			<div className="vp">
				{waiting.length > 0 && (
					<section aria-label="Needs you">
						<div className="lgroup-h">
							Needs you <span className="n">{waiting.length}</span>
						</div>
						{waiting.map((r) => (
							<RunRow key={r.id} run={r} name={nameOf(r)} />
						))}
					</section>
				)}
				<section aria-label="All workflows">
					{waiting.length > 0 && <div className="lgroup-h">All workflows</div>}
					{workflows.map((w) => {
						const own = runs.filter((r) => r.workflowId === w.id);
						const off = w.trigger && !w.on;
						return (
							<a
								className="wfrow"
								key={w.id}
								data-key={w.id}
								{...open({ view: "workflows", item: w.id })}
							>
								<Ico n="workflow" sm />
								<span className="t">{w.name}</span>
								<span className="trig">
									<Ico n={w.trigger?.icon ?? "play"} sm />
									<span className="t">{w.trigger?.label ?? "By hand"}</span>
									{off && <span className="faint">Off</span>}
								</span>
								<RunStrip runs={own} />
								<span className="t dim">
									{owners.find((o) => o.id === w.ownerId)?.name}
								</span>
								<span className="faint num">{own[0]?.when}</span>
							</a>
						);
					})}
				</section>
			</div>
		</main>
	);
}

type RunFilter = "all" | "warn" | "run" | "err";

export function RunList() {
	const runs = useRuns() ?? [];
	const workflows = useWorkflows() ?? [];
	const [filter, setFilter] = useKept<RunFilter>(`${useTabId()}/runs`, "all");
	const shown = waitingFirst(runs).filter(
		(r) => filter === "all" || statusOf(r) === filter,
	);
	return (
		<main className="work">
			<div className="toolbar">
				<div className="crumbs">
					<b>Runs</b>
					<span className="k">{shown.length}</span>
				</div>
				<span className="sp" />
				<Choice
					label="Status"
					options={[
						["all", "All"],
						["warn", STATUS.warn],
						["run", STATUS.run],
						["err", STATUS.err],
					]}
					value={filter}
					onChange={setFilter}
				/>
			</div>
			<div className="vp">
				{shown.map((r) => (
					<RunRow
						key={r.id}
						run={r}
						name={workflows.find((w) => w.id === r.workflowId)?.name}
					/>
				))}
				{!shown.length && <p className="none">No runs here</p>}
			</div>
		</main>
	);
}

function StepRows({ steps, run }: { steps: Step[]; run?: Run }) {
	const failed = run && statusOf(run) === "err";
	return (
		<SettingsGroup title="Steps">
			{steps.map((s) => {
				const at = run?.steps[s.id];
				return (
					<SettingsRow
						key={s.id}
						icon={STEP_ICON[s.kind]}
						title={s.name}
						note={
							<>
								{s.agentId && (
									<>
										<RefLink id={s.agentId} />{" "}
									</>
								)}
								<span
									className={
										s.kind === "tool" || s.kind === "code" ? "mono" : ""
									}
								>
									{s.does}
								</span>
								{s.after.length > 0 && (
									<span className="sr-only">
										. Waits for{" "}
										{steps
											.filter((before) => s.after.includes(before.id))
											.map((before) => before.name)
											.join(", ")}
										.
									</span>
								)}
								{at?.note && (
									<span className={`said ${TONE[at.status] ?? ""}`}>
										{at.note}
									</span>
								)}
							</>
						}
					>
						{at && (
							<>
								<span className="faint num">{at.took}</span>
								<span className={TONE[at.status] ?? "dim"}>
									{failed && at.status === "idle"
										? "Didn't run"
										: STATUS[at.status]}
								</span>
							</>
						)}
					</SettingsRow>
				);
			})}
		</SettingsGroup>
	);
}

export function WorkflowPage({ workflow }: { workflow: Workflow }) {
	const { id, name, about, trigger, on, steps, version } = workflow;
	const owner = useOwners()?.find((o) => o.id === workflow.ownerId);
	const runs = waitingFirst(
		(useRuns() ?? []).filter((r) => r.workflowId === id),
	);
	const open = useOpen();
	const go = useGo();
	const run = () => {
		const item = startRun(id, { id: "raisal", name: me.name });
		if (item) go({ view: "workflows", item });
	};
	return (
		<main className="work" data-testid="workflow-page">
			<div className="toolbar">
				<div className="crumbs">
					<a {...open({ view: "workflows", item: "all" })}>Workflows</a>
					<Ico n="chevron-right" sm />
					<b>{name}</b>
				</div>
				{owner && <OwnerChip owner={owner} />}
				<span className="sp" />
				<Button onClick={run}>
					<Ico n="play" sm />
					Run now
				</Button>
			</div>
			<div className="vp">
				<div className="set wide">
					<header>
						<h1>{name}</h1>
						<p>{about}</p>
					</header>
					<WorkflowGraph steps={steps} />
					<SettingsGroup title="How it runs">
						<SettingsRow
							icon={trigger?.icon ?? "play"}
							title={trigger?.label ?? "Started by hand"}
							note={
								trigger
									? `Runs with ${owner?.name}'s access`
									: "Runs with the access of whoever starts it"
							}
						>
							{trigger && (
								<Switch
									aria-label={trigger.label}
									checked={on}
									onCheckedChange={(next) => setTriggerOn(id, next)}
								/>
							)}
						</SettingsRow>
						<SettingsRow
							icon="history"
							title={`Version ${version}`}
							note="A run keeps the version it started with"
						/>
					</SettingsGroup>
					<SettingsGroup title="Runs">
						{runs.map((r) => (
							<RunRow key={r.id} run={r} />
						))}
						{!runs.length && <SettingsRow title="Never run" />}
					</SettingsGroup>
					<StepRows steps={steps} />
				</div>
			</div>
		</main>
	);
}

function Question({ run, step }: { run: Run; step: Step }) {
	return (
		<section className="approval" aria-label="Approval needed">
			<b>{step.name}?</b>
			<p>
				{step.does}. This is sample data, so nothing will run whichever you
				pick.
			</p>
			<div>
				<Button onClick={() => answerStep(run.id, step.id, true)}>
					Approve
				</Button>
				<Button
					variant="outline"
					onClick={() => answerStep(run.id, step.id, false)}
				>
					Decline
				</Button>
			</div>
		</section>
	);
}

export function RunPage({ run, workflow }: { run: Run; workflow: Workflow }) {
	const owner = useOwners()?.find((o) => o.id === run.actsAs);
	const open = useOpen();
	const status = statusOf(run);
	return (
		<main className="work" data-testid="run-page">
			<div className="toolbar">
				<div className="crumbs">
					<a {...open({ view: "workflows", item: "all" })}>Workflows</a>
					<Ico n="chevron-right" sm />
					<a {...open({ view: "workflows", item: workflow.id })}>
						{workflow.name}
					</a>
					<Ico n="chevron-right" sm />
					<b className="num">#{run.n}</b>
				</div>
			</div>
			<div className="vp">
				<div className="set wide">
					<header>
						<h1>
							{workflow.name} <span className="dim num">#{run.n}</span>
						</h1>
						<p className="runfacts">
							<span className={`st ${status}`} />
							<span className={TONE[status] ?? ""}>{STATUS[status]}</span>
							<span>Started by {run.startedBy}</span>
							<span>With {owner?.name}'s access</span>
							<span>Version {run.version}</span>
							<span className="num">
								{[run.when, run.took && `took ${run.took}`]
									.filter(Boolean)
									.join(", ")}
							</span>
						</p>
					</header>
					{status === "idle" && (
						<p role="status">
							Saved here only. Nothing runs until a workflow engine is
							connected.
						</p>
					)}
					{workflow.steps
						.filter((s) => run.steps[s.id]?.status === "warn")
						.map((s) => (
							<Question key={s.id} run={run} step={s} />
						))}
					<WorkflowGraph steps={workflow.steps} run={run} />
					<StepRows steps={workflow.steps} run={run} />
				</div>
			</div>
		</main>
	);
}
