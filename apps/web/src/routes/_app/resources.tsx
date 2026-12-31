import { createFileRoute } from "@tanstack/react-router";

import { appById } from "@/apps";
import { BoardWorkspace } from "@/components/board/BoardWorkspace";
import { ObjectPage } from "@/components/shell/AppShell";
import { useEntities } from "@/data/entities";
import type { BoardViewId } from "@/fixtures/data";

interface ResourcesSearch {
	item?: string;
	view?: BoardViewId;
}

export const Route = createFileRoute("/_app/resources")({
	validateSearch: (search: Record<string, unknown>): ResourcesSearch => ({
		item: typeof search.item === "string" ? search.item : undefined,
		view:
			typeof search.view === "string"
				? (search.view as BoardViewId)
				: undefined,
	}),
	component: ResourcesPage,
});

function ResourcesPage() {
	const { item = appById("resources").item, view = "board" } =
		Route.useSearch();
	return useEntities().get(item)?.kind === "Board" ? (
		<BoardWorkspace boardId={item} bview={view} />
	) : (
		<ObjectPage view="resources" item={item} />
	);
}
