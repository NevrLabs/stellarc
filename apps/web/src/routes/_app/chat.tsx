import { createFileRoute } from "@tanstack/react-router";

import { PendingPage } from "@/components/shell/AppShell";

export const Route = createFileRoute("/_app/chat")({
	validateSearch: (search: Record<string, unknown>): { item?: string } => ({
		item: typeof search.item === "string" ? search.item : undefined,
	}),
	component: ChatPage,
});

function ChatPage() {
	const { item = "c-general" } = Route.useSearch();
	return <PendingPage item={item} />;
}
