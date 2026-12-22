/*
 * Workflow actions and how a workflow is drawn. Actions change the local
 * collections only: nothing runs until NEVR-434 connects the workflow engine.
 */
import { runsCollection, workflowsCollection } from "@/data/collections";
import type { ItemStatus } from "@/fixtures/data";
import type { Run, Step } from "@/fixtures/workflows";

/** Worst news first: one failed step fails the run, one question holds it. */
export function statusOf(run: Run): ItemStatus {
	const all = Object.values(run.steps).map((s) => s.status);
	const order = ["err", "warn", "run", "idle"] as const;
	return order.find((status) => all.includes(status)) ?? "ok";
}

/** Queues a run by hand. It has your access, not the workflow owner's. */
export function startRun(
	workflowId: string,
	you: { id: string; name: string },
): string | undefined {
	const flow = workflowsCollection.get(workflowId);
	if (!flow) return;
	const before = runsCollection.toArray.filter(
		(r) => r.workflowId === workflowId,
	);
	const n = Math.max(0, ...before.map((r) => r.n)) + 1;
	const id = `run-${workflowId.slice(3)}-${n}`;
	runsCollection.insert({
		id,
		workflowId,
		n,
		version: flow.version,
		startedBy: you.name,
		actsAs: you.id,
		at: Date.now(),
		when: "now",
		steps: Object.fromEntries(
			flow.steps.map((s) => [s.id, { status: "idle" }]),
		),
	});
	return id;
}

export function answerStep(runId: string, stepId: string, yes: boolean) {
	runsCollection.update(runId, (run) => {
		const step = run.steps[stepId];
		// The first answer stands; a second click changes nothing.
		if (step?.status !== "warn") return;
		step.status = yes ? "ok" : "err";
		step.note = yes ? "You approved it" : "You declined it";
	});
}

export function setTriggerOn(workflowId: string, on: boolean) {
	workflowsCollection.update(workflowId, (w) => {
		w.on = on;
	});
}

/** Sizes in the graph, in px. The same numbers are in app.css under .graph. */
const NODE = { w: 168, h: 48, gapX: 44, gapY: 12 };

/**
 * Where each step is drawn. A step's column is one past the last step it waits
 * for, and columns are centred, so lines only need the counts.
 */
export function layout(steps: Step[]) {
	const depth = new Map(steps.map((s) => [s.id, 0]));
	// One pass per step settles any order, and ends even if steps form a loop.
	for (const _ of steps) {
		for (const s of steps) {
			const before = s.after.map((id) => depth.get(id) ?? -1);
			depth.set(s.id, Math.min(steps.length, Math.max(-1, ...before) + 1));
		}
	}
	const columns: Step[][] = [];
	for (const d of [...new Set(depth.values())].sort((a, b) => a - b)) {
		columns.push(steps.filter((s) => depth.get(s.id) === d));
	}
	const tall = (count: number) => count * (NODE.h + NODE.gapY) - NODE.gapY;
	const height = tall(Math.max(1, ...columns.map((c) => c.length)));
	const at = new Map(
		columns.flatMap((column, i) =>
			column.map((s, j) => {
				const top = (height - tall(column.length)) / 2;
				const y = top + j * (NODE.h + NODE.gapY) + NODE.h / 2;
				return [s.id, { x: i * (NODE.w + NODE.gapX), y }] as const;
			}),
		),
	);
	const lines = steps.flatMap((s) =>
		s.after.flatMap((from) => {
			const [a, b] = [at.get(from), at.get(s.id)];
			if (!a || !b) return [];
			const [x1, mid] = [a.x + NODE.w, b.x - NODE.gapX / 2];
			const path = `M${x1} ${a.y}H${mid - NODE.gapX / 2}C${mid} ${a.y} ${mid} ${b.y} ${b.x} ${b.y}`;
			return [{ from, to: s.id, path }];
		}),
	);
	const width = columns.length * (NODE.w + NODE.gapX) - NODE.gapX;
	return { columns, lines, width, height };
}
