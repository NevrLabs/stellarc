import { createFileRoute } from "@tanstack/react-router";

import { AppGallery, AppPage } from "@/components/apps/AppPages";
import { NotFound } from "@/components/shell/AppShell";
import { useApps } from "@/data/queries";

type AppsSearch = { item?: string; view?: string };

export const Route = createFileRoute("/_app/apps")({
	validateSearch: (search: Record<string, unknown>): AppsSearch => ({
		item: typeof search.item === "string" ? search.item : undefined,
		view: typeof search.view === "string" ? search.view : undefined,
	}),
	component: AppsPage,
});

function AppsPage() {
	const { item, view } = Route.useSearch();
	const app = useApps()?.find((a) => a.id === item);
	if (app) return <AppPage app={app} settings={view === "settings"} />;
	return !item || item === "all" ? <AppGallery /> : <NotFound what="App" />;
}
