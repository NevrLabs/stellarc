/*
 * Who people are. Boards hold only their ids; the names are Stellarc Auth's, and
 * the server passes them on. A page asks for the ids that it shows.
 */
import { Store } from "@tanstack/store";
import { type Author, ask, type Refused } from "@/data/server";
import {
	PAGE,
	type Principal,
} from "../../../../packages/contracts/src/tracker";

export type Person = typeof Principal.Type;

/** How long a name counts before one that is still shown is asked for again. */
const FRESH_MS = 5 * 60_000;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Asks until there is an answer, while somebody `waits` for it: again after 2
 * seconds, then 4, up to a minute. Never quite so, or everyone whom a busy
 * server sent away would come back at the same moment. It is null if asking
 * again won't help. */
async function insist<A>(
	waits: () => boolean,
	question: () => Promise<A>,
	onRetry?: () => void,
): Promise<A | null | undefined> {
	for (let wait = 2000; waits(); wait = Math.min(wait * 2, 60_000)) {
		try {
			return await question();
		} catch (error) {
			if (!(error as Refused).passing) return null;
			onRetry?.();
			await pause(wait * (0.75 + Math.random() / 2));
		}
	}
}

/** The people of one organization, as one person may see them. It goes away with
 * the boards (components/shell/Gate.tsx), and nothing of it is stored. */
export function openPeople(author: Author, sample: boolean) {
	const params = { org: author.org };
	/** By id, and null for who isn't in the organization. */
	const known = new Store<ReadonlyMap<string, Person | null>>(new Map());
	const answered = new Map<string, number>();
	/** In how many places each of them is shown now. */
	const shown = new Map<string, number>();
	let asking = false;

	/** ponytail: of two questions at once, the older answer may come last and
	 * count until the next refresh. Number the questions if that ever matters. */
	const learn = (ids: string[], found: readonly Person[]) => {
		const now = Date.now();
		for (const id of ids) answered.set(id, now);
		for (const { id } of found) answered.set(id, now);
		known.setState(
			(all) =>
				new Map([
					...all,
					...ids.map((id) => [id, null] as const),
					...found.map((one) => [one.id, one] as const),
				]),
		);
	};
	const due = () =>
		[...shown.keys()]
			.filter((id) => Date.now() - (answered.get(id) ?? 0) > FRESH_MS)
			.slice(0, PAGE);
	/** Asks for whoever is shown and not known, one question after the other. */
	const refresh = async () => {
		if (asking || sample) return;
		asking = true;
		// What a page shows at once is asked at once.
		await pause(20);
		for (let ids = due(); ids.length; ids = due()) {
			const answer = await insist(
				() => {
					ids = due();
					return ids.length > 0;
				},
				() =>
					ask(author, (c) => c.principals.list({ params, payload: { ids } })),
			);
			if (answer) learn(ids, answer.principals);
			// Refused, they stay as they were, known or not. Like after an answer, it
			// is a while until they are asked for again, and the next ones get a turn.
			else if (answer === null)
				for (const id of ids) answered.set(id, Date.now());
		}
		asking = false;
	};

	return {
		known,
		refresh,
		/** Says that somebody is shown. Returns how to say that they no longer are. */
		show(id: string) {
			shown.set(id, (shown.get(id) ?? 0) + 1);
			refresh();
			return () => {
				const left = (shown.get(id) ?? 1) - 1;
				if (left) shown.set(id, left);
				else shown.delete(id);
			};
		},
		/** One page of everybody, while somebody `waits` for it. */
		page: (
			cursor: string | undefined,
			waits: () => boolean,
			onRetry: () => void,
		) =>
			insist(
				waits,
				async () => {
					if (sample) return { principals: [], next: null };
					const answer = await ask(author, (c) =>
						c.principals.list({ params, payload: cursor ? { cursor } : {} }),
					);
					// Too late, it may be older than what was learned meanwhile.
					if (waits()) learn([], answer.principals);
					return answer;
				},
				onRetry,
			),
	};
}
