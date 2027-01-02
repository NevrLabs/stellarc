import { createRouter } from "@tanstack/react-router";

import { nameLostScripts, PageError } from "@/components/shell/LostScript";
import { parseUrl, urlOf } from "@/components/shell/nav";
import { routeTree } from "./routeTree.gen";

if (typeof window !== "undefined") nameLostScripts();

export function getRouter() {
	const router = createRouter({
		routeTree,
		defaultErrorComponent: PageError,
		// Each page keeps its own scroll position, per tab. Opening a preview is
		// not another page. Sessions reopen by message instead (SessionView).
		scrollRestoration: ({ location }) => {
			const { view, item } = parseUrl(location.href);
			return !(view === "home" && item.startsWith("s-"));
		},
		getScrollRestorationKey: ({ href, state }) =>
			`${state.tab ?? 0} ${urlOf({ ...parseUrl(href), from: undefined, peek: undefined })}`,
		scrollToTopSelectors: [".work > .vp"],
	});
	return router;
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
