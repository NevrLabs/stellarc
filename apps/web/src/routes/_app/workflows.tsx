import { createFileRoute } from "@tanstack/react-router";
import {
	RunList,
	RunPage,
	WorkflowList,
	WorkflowPage,
} from "@/components/workflows/WorkflowPages";
import { useRuns, useWorkflows } from "@/data/queries";

export const Route = createFileRoute("/_app/workflows")({
	validateSearch: (search: Record<string, unknown>): { item?: string } => ({
		item: typeof search.item === "string" ? search.item : undefined,
	}),
	component: WorkflowsPage,
});

function WorkflowsPage() {
	const { item } = Route.useSearch();
	const run = useRuns()?.find((r) => r.id === item);
	const workflow = useWorkflows()?.find(
		(w) => w.id === (run?.workflowId ?? item),
	);
	if (item === "runs") return <RunList />;
	if (!workflow) return <WorkflowList />;
	return run ? (
		<RunPage run={run} workflow={workflow} />
	) : (
		<WorkflowPage workflow={workflow} />
	);
}
