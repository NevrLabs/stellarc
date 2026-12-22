import { createFileRoute } from "@tanstack/react-router";

import { SETTINGS_PAGES } from "@/components/settings/SettingsPages";
import { PendingPage } from "@/components/shell/AppShell";

export const Route = createFileRoute("/_app/settings")({
	validateSearch: (search: Record<string, unknown>): { item?: string } => ({
		item: typeof search.item === "string" ? search.item : undefined,
	}),
	component: SettingsPage,
});

function SettingsPage() {
	const { item = "profile" } = Route.useSearch();
	const Page = SETTINGS_PAGES.get(item);
	return Page ? (
		<main className="work">
			<Page />
		</main>
	) : (
		<PendingPage item={item} />
	);
}
