import { Ico } from "@/components/ui/icon";
import { layout } from "@/data/workflows";
import type { Run, Step, StepKind } from "@/fixtures/workflows";

export const STEP_ICON: Record<StepKind, string> = {
	tool: "wrench",
	agent: "bot",
	code: "square-terminal",
	approval: "shield",
};

/**
 * The steps, left to right in the order they can run, coloured by how a run went.
 * Hidden from screen readers: the list of steps under it says the same.
 */
export function WorkflowGraph({ steps, run }: { steps: Step[]; run?: Run }) {
	const { columns, lines, width, height } = layout(steps);
	return (
		<div className="graph" aria-hidden="true" data-testid="workflow-graph">
			<div className="graph-in">
				<svg width={width} height={height} aria-hidden="true">
					{lines.map((l) => (
						<path
							key={`${l.from} ${l.to}`}
							d={l.path}
							data-done={run?.steps[l.from]?.status === "ok" || undefined}
						/>
					))}
				</svg>
				<div className="graph-cols">
					{columns.map((column) => (
						<div className="graph-col" key={column[0].id}>
							{column.map((s) => {
								const status = run?.steps[s.id]?.status;
								return (
									<div className="node" data-status={status} key={s.id}>
										<Ico n={STEP_ICON[s.kind]} sm />
										<span>{s.name}</span>
										{status && <span className={`st ${status}`} />}
									</div>
								);
							})}
						</div>
					))}
				</div>
			</div>
		</div>
	);
}
