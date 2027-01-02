import { Store } from "@tanstack/store";

export type Theme = "dark" | "light";

export const THEME_KEY = "stellarc.theme";

// Always starts dark, matching the prerendered document; the saved choice is
// loaded after hydration (ThemeSync), or React would reject the markup (#418).
export const themeStore = new Store<{ theme: Theme }>({ theme: "dark" });

export function setTheme(theme: Theme) {
	themeStore.setState((s) => ({ ...s, theme }));
	applyTheme(theme);
}

export function loadSavedTheme() {
	try {
		const saved = globalThis.localStorage?.getItem(THEME_KEY);
		if (saved === "dark" || saved === "light") setTheme(saved);
	} catch {
		// localStorage unavailable — stay on the default.
	}
}

/** Apply the current theme to <html data-theme> and persist it. */
function applyTheme(theme: Theme) {
	const root = globalThis.document?.documentElement;
	if (root) root.dataset.theme = theme;
	try {
		globalThis.localStorage?.setItem(THEME_KEY, theme);
	} catch {
		// Non-persistent context — the in-memory store still flips the UI.
	}
}

export function toggleTheme() {
	setTheme(themeStore.state.theme === "dark" ? "light" : "dark");
}
