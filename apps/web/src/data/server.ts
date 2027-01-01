/*
 * Asking the server: the client of the tracker's contract, changes one after
 * the other, and data that is read again and again (ADR 0014 phase A).
 */
import { createTransaction } from "@tanstack/react-db";
import { Store } from "@tanstack/store";
import { Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { SAMPLE } from "@/lib/sample";
import { orgStore } from "@/state/org";
import { checkSession, whoNow } from "@/state/session";
import {
	PRINCIPAL_HEADER,
	TrackerApi,
} from "../../../../packages/contracts/src/tracker";

/** How long an answer may take, and how often a page in view asks again. */
const PATIENCE = "20 seconds";
const EVERY_MS = 60_000;

/** Every request says whom it is from, because the browser sends the cookie it
 * has by then, whoever's that is. The server refuses it if they differ. */
const connect = (person: string) =>
	Effect.runPromise(
		HttpApiClient.make(TrackerApi, {
			baseUrl: location.origin,
			transformClient: HttpClient.mapRequest(
				HttpClientRequest.setHeader(PRINCIPAL_HEADER, person),
			),
		}).pipe(Effect.provide(FetchHttpClient.layer)),
	);
type Client = Awaited<ReturnType<typeof connect>>;
const clients = new Map<string, Promise<Client>>();

/** After these it may have been saved, and the answer was lost. */
export const UNSURE = ["TimeoutError", "HttpClientError", "Unavailable"];
/** Refusals whose text the server wrote for people to read. */
const READABLE = ["BadRequest", "Conflict", "TooLarge"];

export class Refused extends Error {
	readonly tag: string;
	/** The same question may be answered in a while. */
	readonly passing: boolean;
	constructor(tag: string, message: string, passing = false) {
		super(message);
		this.tag = tag;
		this.passing = passing;
	}
}
/** What a busy server answers, or a proxy that can't reach it. */
const BUSY = [429, 502, 503, 504];
const WHY = new Map([
	...UNSURE.map(
		(tag) =>
			[
				tag,
				"The server gave no clear answer, so it is not known whether this was saved.",
			] as const,
	),
	["Forbidden", "You don't have permission to do that."],
	["NotFound", "It is no longer there."],
	[
		"Changed",
		"It was changed meanwhile. Save again to use your changes, or undo them to see it as it is now.",
	],
	// The contract refused it here, before it was sent.
	["SchemaError", "Something in it is missing or can't be saved."],
]);
export const refusal = (error: unknown) => {
	if (error instanceof Refused) return error;
	const {
		_tag: tag = "",
		message = "",
		response,
	} = (error ?? {}) as {
		_tag?: string;
		message?: string;
		/** Of an `HttpClientError`. Without one there was no connection. */
		response?: { status: number };
	};
	return new Refused(
		tag,
		WHY.get(tag) ??
			(READABLE.includes(tag) && message
				? `${message}.`
				: "The server can't be reached or has a problem."),
		// Who was signed out is refused by `ask` itself the next time, for good.
		tag === "Unauthenticated" ||
			(UNSURE.includes(tag) && (!response || BUSY.includes(response.status))),
	);
};

/** What was not saved, and why, as far as that is known. */
const failure = (failed: string, error: unknown) => {
	const { tag, message } = error as Refused;
	return `${UNSURE.includes(tag) ? failed.replace(" not ", " perhaps not ") : failed}. ${message}`;
};

/** In whose name, and in which organization, something is asked or changed. */
export interface Author {
	person: string;
	org: string;
}
/** `ask` in the name of an author who is already given. */
export type Tell = <A>(
	question: (client: Client) => Effect.Effect<A, unknown>,
) => Promise<A>;

/** One question to the server, only while its author is signed in. Rejects with
 * a `Refused` that says why not. */
export async function ask<A>(
	{ person: by }: Author,
	question: (client: Client) => Effect.Effect<A, unknown>,
): Promise<A> {
	if (SAMPLE) throw new Refused("", "This is sample data. Nothing is saved.");
	try {
		if (!clients.has(by)) clients.set(by, connect(by));
		const to = (await clients.get(by)) as Client;
		if (!by || by !== whoNow())
			throw new Refused("", "You are not signed in any more.");
		return await Effect.runPromise(question(to).pipe(Effect.timeout(PATIENCE)));
	} catch (error) {
		const refused = refusal(error);
		const other = refused.tag === "OtherPerson";
		// About somebody who left, it says nothing new.
		if (by === whoNow() && (other || refused.tag === "Unauthenticated"))
			await checkSession(other);
		throw refused;
	}
}

/** Every page of a list. */
export async function pages<P extends { readonly next: string | null }>(
	page: (query: { cursor?: string }) => Promise<P>,
): Promise<P[]> {
	const all = [await page({})];
	for (let next = all[0].next; next; next = all[all.length - 1].next)
		all.push(await page({ cursor: next }));
	return all;
}

/** What to tell the person, until they close it or something newer comes. */
export const noticeStore = new Store("");
export const say = (text: string) => noticeStore.setState(() => text);

// --- changes --------------------------------------------------------------------

/** How many changes were answered, and permissions lost. What was asked before
 * that is out of date. */
let answered = 0;
export const outdateReads = () => {
	answered++;
};
let last: Promise<unknown> = Promise.resolve();
const following = new Set<() => void>();

/** Boards that show an order the server does not have, since a move or a
 * deletion was not saved, and why it was not. Other changes that wait may still
 * hold the old places, so this ends when all are answered. */
const misplaced = new Map<string, string>();
/** Waits for a move or a deletion. */
export async function placing<A>(board: string, answer: Promise<A>) {
	try {
		return await answer;
	} catch (error) {
		misplaced.set(
			board,
			failure("An earlier move or deletion was not saved", error),
		);
		throw error;
	}
}
/** For a move: its index counts on the ones before it. */
export function expectInPlace(board: string) {
	const why = misplaced.get(board);
	if (why) throw new Refused("", why);
}

/** Sends a change when the ones before it were answered, so that they arrive in
 * the order they were made. */
export function inTurn<A>(
	author: Author,
	send: (tell: Tell) => Promise<A>,
): Promise<A> {
	const turn = last
		.then(() => send((question) => ask(author, question)))
		.finally(() => {
			answered++;
			if (last !== settled) return;
			misplaced.clear();
			for (const refresh of following) refresh();
		});
	const settled = turn.catch(() => {});
	last = settled;
	return turn;
}

/** Says that a change was not saved, to who made it and nobody else. */
export function lost({ person, org }: Author, failed: string, error: unknown) {
	if (person !== whoNow()) return;
	say(
		failure(
			org === orgStore.state
				? failed
				: "A change in the organization you left was not saved",
			error,
		),
	);
}

/** Shows a change at once and sends it. If the server refuses, the change goes
 * back and a message says so. Text is not changed like this: it waits in its
 * form until the server took it (useSave). */
export async function change(
	author: Author,
	failed: string,
	show: () => void,
	send: (tell: Tell) => Promise<unknown>,
) {
	if (SAMPLE) return show();
	try {
		await createTransaction({ mutationFn: () => inTurn(author, send) })
			.mutate(show)
			.when("settled");
	} catch (error) {
		lost(author, failed, error);
	}
}

// --- reading again and again ----------------------------------------------------

export interface SourceState {
	loaded: boolean;
	/** Why the last try failed: not allowed any more, or anything else. No
	 * permission stays until everything was read again. */
	failed?: "denied" | "error";
}

/** Something to read from the server now, when the window gets focus, and every
 * minute that the page is in view. `read` returns how to show what it found. */
export function source(read: () => Promise<() => void>) {
	const state = new Store<SourceState>({ loaded: false });
	let running: Promise<void> | undefined;
	/** In how many places it is shown now. */
	let followers = 0;
	const once = async () => {
		try {
			let since: number;
			let show: () => void;
			// A change that was answered meanwhile may be missing from what was
			// read, and showing that would undo it. The same goes for a permission
			// that was lost. So read again.
			do {
				since = answered;
				show = await read();
				if (!followers) return;
			} while (since !== answered);
			show();
			state.setState(() => ({ loaded: true }));
		} catch {
			if (!followers) return;
			state.setState(({ loaded, failed }) => ({
				loaded,
				failed: failed ?? "error",
			}));
		}
	};
	const refresh = () => {
		running ??= once().finally(() => {
			running = undefined;
		});
		return running;
	};
	/** Starts reading. Returns how to stop. */
	const follow = () => {
		followers++;
		const look = () => {
			if (document.visibilityState === "visible") refresh();
		};
		const timer = setInterval(look, EVERY_MS);
		window.addEventListener("focus", look);
		document.addEventListener("visibilitychange", look);
		following.add(refresh);
		refresh();
		return () => {
			followers--;
			clearInterval(timer);
			window.removeEventListener("focus", look);
			document.removeEventListener("visibilitychange", look);
			following.delete(refresh);
		};
	};
	/** Whether it is shown anywhere. If not, it reads nothing new. */
	const open = () => followers > 0;
	return { state, refresh, follow, open };
}
