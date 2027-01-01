/** Whether an import failed because its file didn't arrive, by how Chrome, Firefox
 * and Safari begin to say so. The last one is Safari's for a server that answers
 * with a page instead. Tests run in Chromium only. Tried by hand: Firefox 151, and
 * WebKitGTK 2.50 for Safari, which was not tried itself. */
export const isLostScript = (message: string) =>
	/^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|'\S*' is not a valid JavaScript MIME type)/.test(
		message,
	);
