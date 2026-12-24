/** Requests answered at once, by who asks. Fixed shares, not borrowed: strangers
 * must not reach the Apps' places, nor a busy App the way to sign in.
 * ponytail: constants, per process. Each request may want one of eight database
 * connections; measure that before raising them. */
const APP_PLACES = 32;
const CLIENT_PLACES = 24;
const OTHER_PLACES = 24;

/** Takes a place for a client that has proven who it is, or without a name for
 * anyone else, and returns what gives it back; nothing when there is none. Each
 * is one record, so giving it back twice frees one. */
export function places() {
	const held = new Set<{ client?: string }>();
	return (client?: string): (() => void) | undefined => {
		let apps = 0;
		let same = 0;
		for (const place of held) {
			if (place.client !== undefined) apps++;
			if (place.client === client) same++;
		}
		if (
			client === undefined
				? same >= OTHER_PLACES
				: apps >= APP_PLACES || same >= CLIENT_PLACES
		)
			return undefined;
		const place = { client };
		held.add(place);
		return () => void held.delete(place);
	};
}
