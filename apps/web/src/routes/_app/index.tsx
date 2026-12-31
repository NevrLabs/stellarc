import { createFileRoute } from "@tanstack/react-router";
import { useStore } from "@tanstack/react-store";
import {
	HomeToolbar,
	type InboxFilter,
	InboxView,
	MyTicketsView,
} from "@/components/home/HomeViews";
import { NewSession, SessionView } from "@/components/home/SessionView";
import { EntityPage } from "@/components/objects/Preview";
import { SearchCommand } from "@/components/shell/CommandPalette";
import { useTabId } from "@/components/shell/nav";
import { useEntities } from "@/data/entities";
import { SAMPLE } from "@/lib/sample";
import { orgStore } from "@/state/org";
import { useKept } from "@/state/tabs";

type HomeSearch = { item?: string; view?: string };

export const Route = createFileRoute("/_app/")({
	validateSearch: (search: Record<string, unknown>): HomeSearch => ({
		item: typeof search.item === "string" ? search.item : undefined,
		view: typeof search.view === "string" ? search.view : undefined,
	}),
	component: HomePage,
});

function HomePage() {
	const { item: asked = "new", view } = Route.useSearch();
	// Sessions, agents and the inbox have no server yet.
	const item = SAMPLE || asked === "search" ? asked : "mine";
	const agent = useEntities().get(item);
	const tab = useTabId();
	const [query, setQuery] = useKept(`${tab}/search/${useStore(orgStore)}`, "");
	const [filter, setFilter] = useKept<InboxFilter>(`${tab}/inbox`, "All");

	if (SAMPLE && item === "new") return <NewSession />;
	if (SAMPLE && item.startsWith("s-")) {
		return <SessionView key={item} id={item} context={view === "context"} />;
	}
	if (agent?.kind === "Agent") return <EntityPage entity={agent} />;
	return (
		<main className="work">
			<HomeToolbar activeItem={item} filter={filter} onFilter={setFilter} />
			{item === "search" ? (
				<div className="searchpage" data-testid="search-view">
					<SearchCommand
						listClassName="max-h-none flex-1"
						query={query}
						onQueryChange={(q) => setQuery(q)}
					/>
				</div>
			) : (
				<div className="vp">
					{item === "mine" ? <MyTicketsView /> : <InboxView filter={filter} />}
				</div>
			)}
		</main>
	);
}
