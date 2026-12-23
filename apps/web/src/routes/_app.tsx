import { createFileRoute, Outlet } from "@tanstack/react-router";

import { AppShell } from "@/components/shell/AppShell";

/** Shell shared by every app; it stays mounted while apps switch. */
export const Route = createFileRoute("/_app")({
	validateSearch: (search: Record<string, unknown>): { peek?: string } => ({
		peek: typeof search.peek === "string" ? search.peek : undefined,
	}),
	component: () => (
		<AppShell>
			<Outlet />
		</AppShell>
	),
});
