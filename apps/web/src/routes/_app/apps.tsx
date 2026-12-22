import { createFileRoute } from "@tanstack/react-router";

import { AppGallery, AppPage } from "@/components/apps/AppPages";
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
	return app ? (
		<AppPage app={app} settings={view === "settings"} />
	) : (
		<AppGallery />
	);
}
