import { createFileRoute } from "@tanstack/react-router";

import { appById } from "@/apps";
import { BoardWorkspace } from "@/components/board/BoardWorkspace";
import { ObjectPage } from "@/components/shell/AppShell";
import { useEntities } from "@/data/entities";
import {
	type Display,
	type Filters,
	readDisplay,
	readFilters,
} from "@/lib/board-filter";

interface ResourcesSearch {
	item?: string;
	view?: string;
	filter?: Filters;
	display?: Display;
	from?: number;
}

export const Route = createFileRoute("/_app/resources")({
	validateSearch: (search: Record<string, unknown>): ResourcesSearch => ({
		item: typeof search.item === "string" ? search.item : undefined,
		view: typeof search.view === "string" ? search.view : undefined,
		filter: readFilters(search.filter),
		display: readDisplay(search.display),
		from: typeof search.from === "number" ? search.from : undefined,
	}),
	component: ResourcesPage,
});

function ResourcesPage() {
	const {
		item = appById("resources").item,
		view = "board",
		filter,
		display,
		from,
	} = Route.useSearch();
	return useEntities().get(item)?.kind === "Board" ? (
		<BoardWorkspace
			key={item}
			from={from}
			boardId={item}
			bview={view}
			filter={filter}
			display={display}
		/>
	) : (
		<ObjectPage view="resources" item={item} />
	);
}
