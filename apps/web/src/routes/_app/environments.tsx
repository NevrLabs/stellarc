import { createFileRoute } from "@tanstack/react-router";

import { ObjectPage } from "@/components/shell/AppShell";

export const Route = createFileRoute("/_app/environments")({
	validateSearch: (search: Record<string, unknown>): { item?: string } => ({
		item: typeof search.item === "string" ? search.item : undefined,
	}),
	component: EnvironmentsPage,
});

function EnvironmentsPage() {
	const { item = "tools" } = Route.useSearch();
	return <ObjectPage view="environments" item={item} />;
}
