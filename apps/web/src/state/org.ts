import { Store } from "@tanstack/store";
import { SAMPLE } from "@/lib/sample";
import { keptStore } from "@/state/tabs";

const KEY = "stellarc.org";

/** The organization you are working in. Empty until you are signed in. The
 * address says which (components/shell/Gate.tsx), except in a sample build. */
export const orgStore = new Store(SAMPLE ? "nevr" : "");

/** Remembers where you went, for an address that names no organization. In a
 * sample build it goes there. */
export function switchOrg(id: string) {
	if (SAMPLE && id !== orgStore.state) {
		keptStore.setState(() => ({}));
		orgStore.setState(() => id);
	}
	try {
		localStorage.setItem(KEY, id);
	} catch {
		// Not saved: the next visit starts in the first organization.
	}
}

/** The one you went to last, or the first. */
export function lastOrg(orgs: { id: string }[]) {
	let last: string | null = null;
	try {
		last = localStorage.getItem(KEY);
	} catch {
		// No storage: the first one.
	}
	return (orgs.find((o) => o.id === last) ?? orgs[0])?.id;
}
