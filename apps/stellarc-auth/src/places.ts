/** Requests answered at once, by who asks: together, and for one of them. Fixed
 * shares: strangers must not reach the places of Apps or of people who are signed
 * in, nor a busy App the way to sign in.
 * ponytail: constants, per process. Each request may want one of eight database
 * connections; measure that before raising them. */
const SHARES = {
	/** A client that has proven who it is. */
	app: { all: 44, one: 32 },
	/** The same client asking for names: apart, so that they take no decision's
	 * place. For two servers at once, as the 32 above. */
	names: { all: 12, one: 8 },
	/** A browser with a session cookie this issuer signed. */
	person: { all: 8, one: 4 },
	/** `one` is all requests for people's routes together: the last 8 are for who
	 * signs in, however many managers wait. */
	stranger: { all: 24, one: 16 },
};

/** Takes a place and returns what gives it back; nothing when there is none. `one`
 * counts for who has a name. Each is one record, so giving it back twice frees
 * one. */
export function places() {
	const held = new Set<{ share: string; name: string }>();
	return (share: keyof typeof SHARES, name = ""): (() => void) | undefined => {
		const { all, one } = SHARES[share];
		const taken = [...held].filter((place) => place.share === share);
		if (
			taken.length >= all ||
			(name && taken.filter((place) => place.name === name).length >= one)
		)
			return undefined;
		const place = { share, name };
		held.add(place);
		return () => void held.delete(place);
	};
}
