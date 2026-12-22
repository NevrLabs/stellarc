import { useEffect } from "react";

import { loadPrefs } from "@/state/prefs";
import { loadSavedTheme } from "@/state/theme";

/**
 * Loads the saved theme and preferences after mount. Runs post-hydration on purpose: mutating
 * <html data-theme> before hydrateRoot mismatches the prerendered document and
 * aborts hydration (React #418).
 */
export function ThemeSync() {
	useEffect(() => {
		loadSavedTheme();
		loadPrefs();
		// Signals Playwright (and humans' tooling) that listeners are attached.
		document.documentElement.dataset.hydrated = "1";
	}, []);
	return null;
}
