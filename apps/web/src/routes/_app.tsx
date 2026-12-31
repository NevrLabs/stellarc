import { createFileRoute, Outlet } from "@tanstack/react-router";

import { AppShell } from "@/components/shell/AppShell";
import { SignedIn } from "@/components/shell/Gate";
import { orgIn } from "@/components/shell/nav";

/** Shell shared by every app; it stays mounted while apps switch. */
export const Route = createFileRoute("/_app")({
	validateSearch: (
		search: Record<string, unknown>,
	): { org?: string; peek?: string } => ({
		org: orgIn(search.org),
		peek: typeof search.peek === "string" ? search.peek : undefined,
	}),
	component: () => (
		<SignedIn>
			<AppShell>
				<Outlet />
			</AppShell>
		</SignedIn>
	),
});
