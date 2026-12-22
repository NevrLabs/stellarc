import { isTauri } from "@tauri-apps/api/core";

/**
 * The desktop app has its own tabs and window buttons. A browser already has
 * both, so there the shell shows neither. Components read this through
 * AppShell, which waits for hydration: the prerendered page is the browser one.
 */
export const isDesktop = isTauri();
