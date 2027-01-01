import {
	ErrorComponent,
	type ErrorComponentProps,
} from "@tanstack/react-router";
import { ThemeSync } from "@/components/shell/ThemeSync";
import { Button } from "@/components/ui/button";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/ui/empty";
import { isLostScript } from "@/lib/lost-script";
import { THEME_KEY } from "@/state/theme";

/*
 * A file of the app's own code doesn't arrive: the connection was lost, or there
 * is a new version and the old files are gone. Loading the page again helps, and
 * only a person decides that, because something may be typed in.
 */

export function LostScript() {
	return (
		<Empty role="alert">
			<EmptyHeader>
				<EmptyTitle>Part of Stellarc didn't load</EmptyTitle>
				<EmptyDescription>
					The connection was lost, or there is a new version. Trying again loads
					the whole page.
				</EmptyDescription>
			</EmptyHeader>
			<EmptyContent>
				<Button onClick={() => window.location.reload()}>Try again</Button>
			</EmptyContent>
		</Empty>
	);
}

/** Runs in the page itself: without the first script there is no app to say so.
 * `#lost` is in every page, hidden. */
export const WITHOUT_FIRST_SCRIPT = `addEventListener("error", window.noFirstScript = (e) => {
	if (!(e.target instanceof HTMLScriptElement) || e.target.type !== "module") return;
	const lost = document.getElementById("lost");
	lost.querySelector("button").onclick = () => location.reload();
	document.body.replaceChildren(lost);
	lost.hidden = false;
	try {
		if (localStorage.getItem("${THEME_KEY}") === "light")
			document.documentElement.dataset.theme = "light";
	} catch {}
}, true)`;

/** The first script runs, so that listener is done. Left on, any other script that
 * fails, like one of a browser extension, would take the whole page away. */
export const firstScriptRuns = () =>
	window.removeEventListener(
		"error",
		Reflect.get(window, "noFirstScript"),
		true,
	);

/** Names the error when a later script is lost. By its usual message the router
 * would know it, and load the page again by itself. */
export function nameLostScripts() {
	window.addEventListener("vite:preloadError", ({ payload }) => {
		// An error of the script's own comes this way too.
		if (isLostScript(payload?.message)) {
			payload.name = "LostScript";
			payload.message = `Lost: ${payload.message}`;
		}
	});
}

export const PageError = (props: ErrorComponentProps) => (
	<main className="work">
		<ThemeSync />
		{(props.error as Error | null)?.name === "LostScript" ? (
			<LostScript />
		) : (
			<ErrorComponent {...props} />
		)}
	</main>
);
