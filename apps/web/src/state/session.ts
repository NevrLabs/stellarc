import { Store } from "@tanstack/store";
import { me } from "@/fixtures/data";
import { SAMPLE } from "@/lib/sample";
import { keptStore } from "@/state/tabs";

/*
 * Who is signed in (ADR 0021 §3 and §4). The session is a cookie this code
 * can't read; `/auth/session` says whose it is.
 */

export interface Me {
	id: string;
	name: string;
	email: string;
	orgs: { id: string; name: string }[];
}

export type Session =
	| { is: "loading" }
	| { is: "in"; me: Me }
	| { is: "out"; note?: string }
	/** Signing out: asked, but not answered yet. */
	| { is: "leaving" }
	/** Signing out was not confirmed, so the person may still be signed in. */
	| { is: "unsure"; note: string }
	| { is: "unreachable" };

export const sessionStore = new Store<Session>(
	SAMPLE
		? { is: "in", me: { ...me, id: me.initials, orgs: [] } }
		: { is: "loading" },
);

/** Who is signed in, by id. Nobody while that is not certain. */
export const whoNow = () =>
	sessionStore.state.is === "in" ? sessionStore.state.me.id : "";

/** Other tabs of this browser share the cookie, so they follow. */
let tabs: BroadcastChannel | undefined;
function become(next: Session) {
	const known = next.is === "in" && next.me.id === whoNow();
	sessionStore.setState(() => next);
	if (known) return;
	if (next.is !== "loading" && next.is !== "unreachable")
		tabs?.postMessage(next);
}

const UNSURE =
	"You may still be signed in. Try again, or clear this site's data and Stellarc Auth's on a shared computer.";

let asking = new AbortController();
/** Makes an answer about the session that is on its way out of date. */
function outdate() {
	asking.abort();
	asking = new AbortController();
	return asking.signal;
}
/** Whose drafts are kept. */
let person = "";
/** Whether the session has already been asked because the tracker named
 * somebody else. If it happens again, the two do not agree. */
let doubted = false;

/** Asks who is signed in. It is `otherwise` if there is no answer. */
async function askSession(otherwise: Session, note?: string) {
	const old = outdate();
	try {
		const response = await fetch("/auth/session", {
			signal: AbortSignal.any([old, AbortSignal.timeout(20_000)]),
		});
		if (old.aborted) return;
		if (response.status === 401) return become({ is: "out", note });
		const found = (await response.json()) as Me;
		if (old.aborted) return;
		if (!response.ok || !found.id || !Array.isArray(found.orgs))
			throw new Error("No answer about who is signed in");
		if (person !== found.id) {
			keptStore.setState(() => ({}));
			doubted = false;
		}
		person = found.id;
		become({ is: "in", me: found });
	} catch {
		if (!old.aborted) become(otherwise);
	}
}

export function loadSession() {
	sessionStore.setState(() => ({ is: "loading" }));
	return askSession({ is: "unreachable" });
}

let checking: Promise<void> | undefined;
/** The tracker says that a request came from nobody, or from somebody `else`.
 * That may be an old answer, so only the session itself is believed. */
export function checkSession(other: boolean) {
	const now = sessionStore.state;
	if (now.is !== "in") return;
	if (other) {
		doubted = !doubted;
		// Nothing of this person shows until the session has named them again.
		if (doubted) return loadSession();
		outdate();
		return become({ is: "unreachable" });
	}
	checking ??= askSession(
		now,
		"Your sign-in has ended. Sign in again to go on.",
	).finally(() => {
		checking = undefined;
	});
	return checking;
}

/** Starts following the session. Returns how to stop. */
export function followSession() {
	let waiting: ReturnType<typeof setTimeout> | undefined;
	tabs = new BroadcastChannel("stellarc.session");
	tabs.onmessage = ({ data }: MessageEvent<Session>) => {
		const now = sessionStore.state;
		outdate();
		clearTimeout(waiting);
		if (data.is !== "in") {
			sessionStore.setState(() => data);
			// That tab may be gone before it tells how it went.
			if (data.is === "leaving") waiting = setTimeout(loadSession, 30_000);
		}
		// It answers a question that is still open here, so ask again. A reload
		// would lose the drafts of a person who is the same after all.
		else if (now.is === "loading" || now.is === "unreachable") loadSession();
		// Somebody signed in elsewhere. If it is someone else, nothing of the
		// person before may stay, so the page starts over.
		else if (whoNow() !== data.me.id) {
			sessionStore.setState(() => ({ is: "loading" }));
			location.reload();
		}
	};
	loadSession();
	return () => {
		outdate();
		clearTimeout(waiting);
		tabs?.close();
		tabs = undefined;
	};
}

export async function signOut() {
	outdate();
	become({ is: "leaving" });
	try {
		const response = await fetch("/auth/sign-out", {
			method: "POST",
			signal: AbortSignal.timeout(20_000),
		});
		const said = (await response.json()) as { message?: string };
		become(
			response.ok
				? { is: "out", note: said.message }
				: { is: "unsure", note: said.message ?? UNSURE },
		);
	} catch {
		become({ is: "unsure", note: UNSURE });
	}
}
