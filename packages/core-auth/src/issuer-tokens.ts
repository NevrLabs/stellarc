import { Effect } from "effect";
import {
	createRemoteJWKSet,
	customFetch,
	decodeJwt,
	decodeProtectedHeader,
	type JWTPayload,
	jwtVerify,
} from "jose";
import { ORG_ID, parseActorRef } from "./identity";
import { Denied, type VerifiedIdentity } from "./store";

type Fetch = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;
export type IssuerTokenConfig = {
	/** This App's id at the issuer: only its `<app>:` permissions count. */
	app: string;
	origin: string;
	audience: string;
	clientId: string;
	clientSecret: string;
	/** Which Stellarc Auth: the only one that is believed at that address. */
	instance: string;
};
type IssuerTokenOptions = {
	/** How many questions may be with the issuer at once, how many more may
	 * wait their turn, and how many of both one person may have. Unset: four,
	 * none, and no limit per person. */
	limits?: { atOnce: number; queued: number; perPerson: number };
	/** How long a decision is reused, and so how long one that was replaced
	 * meanwhile still counts: a minute at most, and unset. */
	decisionTtlMs?: number;
	verifyDate?: () => Date | undefined;
	/** Gets the line that another installation answers. Unset: the log. */
	warn?: (line: string) => void;
};

type Decision = {
	subject: string;
	permissions: string[];
	expiresAtMs: number;
	/** Of a question about who is in the org, which says nothing of permissions. */
	page?: PrincipalPage;
};
/** A member or an agent of an org, by the ref that stores write down (`actorRef`).
 * `active` is false for whoever was deactivated or disabled, and is still in it. */
export type Principal = {
	readonly id: string;
	readonly name: string;
	readonly image: string | null;
	readonly active: boolean;
};
/** Read only: everybody who asks gets the one that is kept. */
export type PrincipalPage = {
	readonly principals: readonly Principal[];
	readonly next: string | null;
};
/** Names for these refs, or who is in the org: the first page, or the one after. */
export type PrincipalQuestion = { ids: readonly string[] } | { after?: string };
type Refusal = { refused: true };
type Credential = { token: string } | { session: string };
/** What a browser's cookie holds: the key, and whose it is. */
export type BrowserSession = { key: string; subject: string };

class IssuerFetchError extends Error {
	constructor(
		message: string,
		options?: ErrorOptions,
		readonly pending?: Promise<void>,
	) {
		super(message, options);
	}
	/** At the breaker. Everybody who waited for the keys gets this same one. */
	counted = false;
}

/** Another Stellarc Auth answered at this address. Already counted. */
class OtherInstance extends Denied {
	constructor() {
		super(503, "issuer_unavailable");
	}
}

const invalid = () => new Denied(401, "issuer_token_invalid");
const decisionDenied = () => new Denied(403, "issuer_decision_denied");
const unavailable = () => new Denied(503, "issuer_unavailable");

/** One budget for a whole admission: keys, machine token, decision and the
 * retries together, with every call bounded on its own as well. */
const BUDGET_MS = 4000;
const CALL_MS = 3000;
/** Sign-ins completed at once. */
const MAX_OPENING = 4;
/** The issuer's own limit on a user token: it refuses a longer one. */
const TOKEN_LIMIT = 4096;
/** A larger reply is the issuer failing, not an answer to parse. */
const BODY_LIMIT = 64 * 1024;
const MAX_DECISION_TTL_MS = 60_000;
/** The issuer's own limit on the ids of one question, and on a page. */
const MAX_PRINCIPALS = 100;
/** A page can be as large as a reply, so fewer of them are kept. */
const MAX_PAGES = 128;
const CURSOR = /^[A-Za-z0-9_-]{1,1024}$/;
/** An installation's id, as Stellarc Auth makes it. */
const INSTANCE = /^inst_[0-9a-f]{32}$/;
/** The issuer's reasons that are about the user's token. Any other refusal is
 * not known to be the user's, so it is never remembered as one. `app_off` is not
 * here on purpose: this whole App is switched off there, for everybody and until it
 * is on again, which is a 503. */
const USER_REASONS = new Set([
	"invalid_token",
	"token_client_mismatch",
	"user_token_required",
	"session_not_live",
	"user_banned",
	"not_a_member",
]);
/** And those about a session key, or about opening one. */
const SESSION_REASONS = new Set([
	...USER_REASONS,
	"invalid_session",
	"session_client_mismatch",
	"session_limit",
	"token_already_used",
]);

/** The one question that has a cursor. */
const PRINCIPALS = "/v1/decisions/principals";

/** What a token says. Nobody has checked it: never authority. */
const unverified = (token: string): JWTPayload => {
	try {
		return decodeJwt(token);
	} catch {
		return {};
	}
};
/** Who a token says it is for, as unchecked. */
export const claimedSubject = (token: string): string | undefined => {
	const { sub } = unverified(token);
	return typeof sub === "string" ? sub : undefined;
};

const isStrings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

/** A question as it is sent and kept, so that the same ids in another order are the
 * same one. Refused here if the issuer would, which is then not asked. */
function questionOf(question: PrincipalQuestion) {
	if ("ids" in question) {
		const { ids } = question;
		if (
			ids.length < 1 ||
			ids.length > MAX_PRINCIPALS ||
			!ids.every((ref) => parseActorRef(ref))
		)
			throw new Denied(400, "invalid_ids");
		return { ids: [...new Set(ids)].sort() };
	}
	const { after } = question;
	if (after !== undefined && !CURSOR.test(after))
		throw new Denied(400, "invalid_cursor");
	return { limit: MAX_PRINCIPALS, ...(after === undefined ? {} : { after }) };
}
type Question = ReturnType<typeof questionOf>;
/** What the issuer answers to one, or nothing when that is no answer to it. */
function pageOf(
	{ principals, next }: Record<string, unknown>,
	{ ids }: { ids?: string[] },
): PrincipalPage | undefined {
	if (
		!Array.isArray(principals) ||
		principals.length > MAX_PRINCIPALS ||
		!(next === null || (typeof next === "string" && CURSOR.test(next)))
	)
		return undefined;
	const found = new Map<string, Principal>();
	for (const one of principals) {
		const { id, name, image, active } = (one ?? {}) as Record<string, unknown>;
		if (
			typeof id !== "string" ||
			!parseActorRef(id) ||
			found.has(id) ||
			(ids && !ids.includes(id)) ||
			typeof name !== "string" ||
			!(image === null || typeof image === "string") ||
			typeof active !== "boolean"
		)
			return undefined;
		found.set(id, { id, name, image, active });
	}
	return { principals: [...found.values()], next };
}

/** The five `<prefix>_*` variables, all or none. None set is `undefined`: the
 * App takes no issuer token. A partial or malformed set refuses startup. */
export function issuerConfig(
	env: Record<string, string | undefined>,
	prefix: string,
	app: string,
): IssuerTokenConfig | undefined {
	const set = [
		env[`${prefix}_ORIGIN`],
		env[`${prefix}_AUDIENCE`],
		env[`${prefix}_CLIENT_ID`],
		env[`${prefix}_CLIENT_SECRET`],
		env[`${prefix}_INSTANCE`],
	];
	if (set.every((value) => value === undefined)) return undefined;
	const [origin, audience, clientId, clientSecret, instance] = set;
	const malformed = () =>
		new Error("Invalid stellarc-auth issuer configuration");
	if (!origin || !audience || !clientId || !clientSecret || !instance)
		throw malformed();
	if (!URL.canParse(origin)) throw malformed();
	const url = new URL(origin);
	const loopback =
		url.protocol === "http:" &&
		env[`${prefix}_LOOPBACK_DEV`] === "1" &&
		["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (
		(url.protocol !== "https:" && !loopback) ||
		url.origin !== origin ||
		url.username ||
		url.password ||
		/[\r\n]/.test(clientSecret) ||
		!INSTANCE.test(instance)
	)
		throw malformed();
	return { app, origin, audience, clientId, clientSecret, instance };
}

/** Verify an issuer bearer and take its live authorization decision before
 * admission. This module never throws to its caller: every refusal is carried
 * on the returned identity and is denied inside the store's usual anonymous
 * credential path, so no network I/O happens under the admission lock. The
 * caller's abort signal ends any issuer call that is still waiting. */
export function issuerTokens(
	config: IssuerTokenConfig,
	fetchImpl: Fetch = fetch,
	options: IssuerTokenOptions = {},
) {
	const decisionTtlMs = options.decisionTtlMs ?? MAX_DECISION_TTL_MS;
	if (!(decisionTtlMs <= MAX_DECISION_TTL_MS))
		throw new Error(`decisionTtlMs must be at most ${MAX_DECISION_TTL_MS}`);
	const warn =
		options.warn ?? ((line) => void Effect.runFork(Effect.logWarning(line)));
	const origin = new URL(config.origin).origin;
	const basic = Buffer.from(
		`${config.clientId}:${config.clientSecret}`,
	).toString("base64");
	// ponytail: three strikes open the breaker for 5 s, then one request is
	// let through to probe. Tune from measured issuer latency before adding
	// a knob for either number.
	let failures = 0;
	let openUntil = 0;
	let probing = false;
	/** One verdict per issuer wait, never per leg: an admission that got a
	 * decision (a grant or the user's own refusal) starts the count again;
	 * one that ended without a decision for an issuer-side reason is one
	 * failure. Keys alone are no decision, so a JWKS reply never resets. */
	const settled = (decided: boolean) => {
		if (decided) {
			failures = 0;
			openUntil = 0;
			return;
		}
		if (++failures < 3) return;
		openUntil = Date.now() + 5000;
		// Nobody waits for an issuer that is down.
		for (const { line } of [forDecisions, forNames])
			for (const waiter of line) waiter.refuse();
	};
	/** Set by the call a budget or bound cut, so that a verdict can tell the
	 * issuer failing from the gateway's own caller leaving. */
	type Spent = {
		timedOut: boolean;
		pending?: Promise<void>;
		/** The shared fetch that this one is waiting for, or failed with. */
		shared?: Shared;
	};
	/** A fetch of the machine token, for everybody who needs it meanwhile. Nobody
	 * joins it after `until`: a runtime can stop it for good, timer and all. */
	type Shared = { until: number; counted: boolean };
	/** A failure. One fetch is one, however many waited for it. */
	const strike = (shared?: Shared) => {
		if (shared?.counted) return;
		if (shared) shared.counted = true;
		settled(false);
	};
	const withinBudget = (deadline: number, signal?: AbortSignal) => {
		signal?.throwIfAborted();
		if (Date.now() >= deadline) throw unavailable();
	};
	const untilAborted = async <T>(work: Promise<T>, signal: AbortSignal) => {
		const cut = Promise.withResolvers<never>();
		const abort = () => cut.reject(signal.reason);
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
		try {
			return await Promise.race([work, cut.promise]);
		} finally {
			signal.removeEventListener("abort", abort);
		}
	};
	// At most BODY_LIMIT bytes, counted as they arrive: a declared length
	// proves nothing. More than that is the issuer failing, not an answer.
	const readBounded = async (
		response: Response,
		signal: AbortSignal,
		discardBody: (cancel: () => Promise<void>) => void,
	) => {
		const reader = response.body?.getReader();
		if (!reader) return new Uint8Array();
		const discard = () => discardBody(() => reader.cancel());
		signal.addEventListener("abort", discard, { once: true });
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > BODY_LIMIT) {
					discard();
					throw new Error("issuer_body_limit");
				}
				chunks.push(value);
			}
			const body = new Uint8Array(size);
			let offset = 0;
			for (const chunk of chunks) {
				body.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return body;
		} finally {
			signal.removeEventListener("abort", discard);
			reader.releaseLock();
		}
	};
	// One bound per issuer call from the request to the last byte of the
	// body, never past the admission's deadline: a response that sent headers
	// and then stalled is consumed here, inside the abort window, or nowhere.
	// Redirects are never followed.
	const timedFetch = async (
		input: RequestInfo | URL,
		init: RequestInit | undefined,
		deadline: number,
		spent: Spent,
	): Promise<Response> => {
		// Nothing is sent once the admission's budget is spent. A call cut
		// at once would still carry the user's token, or the client's.
		const caller = init?.signal;
		const cutAt = Math.min(Date.now() + CALL_MS, deadline);
		withinBudget(cutAt, caller ?? undefined);
		const controller = new AbortController();
		const propagate = () => controller.abort(caller?.reason);
		caller?.addEventListener("abort", propagate, { once: true });
		const timer = setTimeout(() => {
			spent.timedOut = true;
			controller.abort(new Error("issuer_timeout"));
		}, cutAt - Date.now());
		let cleanup: Promise<void> | undefined;
		const discardBody = (cancel: () => Promise<void>) => {
			cleanup ??= cancel().catch(() => {});
		};
		const work = (async () => {
			const response = await fetchImpl(input, {
				...init,
				redirect: "error",
				signal: controller.signal,
			});
			if (controller.signal.aborted || Date.now() >= cutAt) {
				const body = response.body;
				if (body) discardBody(() => body.cancel());
				withinBudget(cutAt, controller.signal);
			}
			const body = await readBounded(response, controller.signal, discardBody);
			const headers = new Headers(response.headers);
			// The body is complete and already decoded; its transport
			// description no longer applies.
			for (const header of ["content-encoding", "content-length"])
				headers.delete(header);
			return new Response(body, {
				status: response.status,
				statusText: response.statusText,
				headers,
			});
		})();
		// Waiters can leave before the transport does. Read settlement alone
		// does not mean the body source has finished cancelling.
		const drained = () => cleanup;
		spent.pending = work.then(drained, drained);
		try {
			const response = await untilAborted(work, controller.signal);
			withinBudget(cutAt, controller.signal);
			return response;
		} finally {
			clearTimeout(timer);
			caller?.removeEventListener("abort", propagate);
		}
	};
	// A JWKS fetch failure is issuer unavailability, not a bad token. Mark it
	// here because jose otherwise surfaces key lookup and verification failures
	// through the same rejection path. Left to jose, a 200 it cannot read is
	// one of those: the caller's 401 for the issuer's fault.
	const jwksFetch: Fetch = async (input, init) => {
		const spent: Spent = { timedOut: false };
		try {
			const response = await timedFetch(
				input,
				init,
				Date.now() + CALL_MS,
				spent,
			);
			if (response.status !== 200)
				throw new IssuerFetchError("jwks unavailable");
			// What jose accepts as a key set. jose reads the original.
			const document = (await response
				.clone()
				.json()
				.catch(() => undefined)) as { keys?: unknown } | undefined;
			if (
				!Array.isArray(document?.keys) ||
				!document.keys.every(
					(key) => !!key && typeof key === "object" && !Array.isArray(key),
				)
			)
				throw new IssuerFetchError("jwks unreadable");
			return response;
		} catch (error) {
			if (error instanceof IssuerFetchError) throw error;
			throw new IssuerFetchError(
				"jwks unavailable",
				{ cause: error },
				spent.pending,
			);
		}
	};
	const keys = createRemoteJWKSet(new URL(`${origin}/api/auth/jwks`), {
		[customFetch]: jwksFetch,
	});
	// The machine token. Another is fetched from 30 s before its exp, and it is
	// used meanwhile until 5 s before: a call takes 3 s at most.
	let machineCache: { token: string; expiresAt: number } | undefined;
	let machineFetch: (Shared & { token: Promise<string> }) | undefined;
	/** No other fetch before then, unless somebody has to wait for it. */
	let renewAt = 0;
	// ponytail: 1024 grants and 1024 refusals, oldest evicted; the TTLs are
	// the primary bound. Apart, so one person trying many orgs evicts nobody's
	// grant. A refused decision is remembered 10 s, so a valid token that may
	// not act costs one issuer round trip per window, not one per request.
	const decisions = new Map<string, Decision & { cacheUntil: number }>();
	const refusals = new Map<string, number>();
	/** Who is in an org, apart as well: one person can ask that in many ways. */
	const pages: typeof decisions = new Map();
	const remember = <V>(
		cache: Map<string, V>,
		key: string,
		value: V,
		most = 1024,
	) => {
		cache.delete(key);
		if (cache.size >= most) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
		cache.set(key, value);
	};
	const forgetAll = () => {
		machineCache = undefined;
		machineFetch = undefined;
		decisions.clear();
		pages.clear();
		refusals.clear();
	};
	/** How often another installation answered. What was asked before the last
	 * time is not used after it. */
	let changes = 0;
	const seen = new Map<string, true>();
	/** For every id that comes straight from the issuer's address. Another one,
	 * or none, means that another Stellarc Auth answers there: what the pinned
	 * one said no longer counts for anybody. Nothing of this lasts: once the
	 * pinned one answers again, so does this. */
	const fromPinned = (instance: unknown, shared?: Shared) => {
		if (instance === config.instance) return;
		changes++;
		forgetAll();
		strike(shared);
		// Only what looks like an id: anything can come from there.
		const id =
			typeof instance === "string" && INSTANCE.test(instance) ? instance : "";
		if (!seen.has(id))
			warn(
				id
					? `issuer instance changed: pinned ${config.instance}, answering ${id}`
					: `issuer instance missing: pinned ${config.instance}, answered without an id`,
			);
		remember(seen, id, true);
		throw new OtherInstance();
	};
	const refusedNow = (key: string) => (refusals.get(key) ?? 0) > Date.now();
	/** Session keys signed out here, until no earlier answer can be on its way:
	 * after that the issuer itself refuses them. */
	const ended = new Map<string, number>();
	/** Aborted when the key is signed out, for reads that are waiting. An
	 * evicted one only waits longer: every read asks again before it answers. */
	const endings = new Map<string, AbortController>();
	/** Forgets every grant and page whose key is these parts, or starts with them. */
	const dropGrants = (...parts: string[]) => {
		const whole = JSON.stringify(parts);
		const prefix = `${whole.slice(0, -1)},`;
		for (const cache of [decisions, pages])
			for (const key of cache.keys())
				if (key === whole || key.startsWith(prefix)) cache.delete(key);
	};
	/** Nothing answered before stays usable for this key. */
	const drop = (session: string) => {
		dropGrants("session", session);
		endings.get(session)?.abort(new Error("signed_out"));
		endings.delete(session);
	};

	/** Nobody's own: it goes on when whoever waits for it leaves, or the issuer
	 * would be at work on one for each of them. */
	async function fetchMachineToken(shared: Shared): Promise<string> {
		let response: Response;
		try {
			response = await timedFetch(
				`${origin}/api/auth/oauth2/token`,
				{
					method: "POST",
					headers: {
						authorization: `Basic ${basic}`,
						"content-type": "application/x-www-form-urlencoded",
					},
					body: new URLSearchParams({
						grant_type: "client_credentials",
						resource: config.audience,
						scope: "apps:register",
					}).toString(),
				},
				Date.now() + CALL_MS,
				{ timedOut: false },
			);
		} catch {
			throw unavailable();
		}
		// A failure of the gateway's own client is never the caller's denial.
		const body = response.ok
			? ((await response.json().catch(() => undefined)) as
					| { access_token?: unknown; expires_in?: unknown }
					| undefined)
			: undefined;
		if (typeof body?.access_token !== "string") throw unavailable();
		const token = body.access_token;
		const { exp, instance } = unverified(token);
		// Before anything of a person's is sent with it. Its signature proves
		// nothing more: the keys would come from the same address.
		fromPinned(instance, shared);
		// Not once another one took its place, or everything was forgotten.
		if (typeof exp === "number" && machineFetch === shared) {
			const expiresAt = exp * 1000;
			if (expiresAt - 30_000 > Date.now()) machineCache = { token, expiresAt };
		}
		return token;
	}

	async function machineToken(
		signal: AbortSignal | undefined,
		deadline: number,
		spent: Spent,
	) {
		const kept = machineCache;
		const left = (kept?.expiresAt ?? 0) - Date.now();
		if (kept && left > (Date.now() < renewAt ? 5_000 : 30_000))
			return kept.token;
		if (!machineFetch || Date.now() >= machineFetch.until) {
			withinBudget(deadline, signal);
			const shared = { until: Date.now() + CALL_MS, counted: false };
			const token = fetchMachineToken(shared).finally(() => {
				if (machineFetch === shared) machineFetch = undefined;
			});
			// Perhaps nobody waits for it.
			token.catch(() => {});
			machineFetch = Object.assign(shared, { token });
			renewAt = shared.until;
		}
		if (kept && left > 5_000) return kept.token;
		spent.shared = machineFetch;
		const late = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
		try {
			const token = await untilAborted(
				machineFetch.token,
				signal ? AbortSignal.any([signal, late]) : late,
			);
			spent.shared = undefined;
			return token;
		} catch (error) {
			throw error instanceof Denied ? error : unavailable();
		}
	}

	/** One question to the issuer as this App. Resolves with its answer or the
	 * user's own refusal; rejects only when the issuer failed this caller. */
	async function ask(
		path: string,
		payload: Record<string, unknown>,
		signal: AbortSignal | undefined,
		deadline: number,
		spent: Spent,
	): Promise<{ body: Record<string, unknown> } | { reason: string }> {
		const reasons =
			path === "/v1/sessions" || "session" in payload
				? SESSION_REASONS
				: USER_REASONS;
		for (let attempt = 0; ; attempt++) {
			let machine: string;
			let asOf: number;
			// One from before another installation answered is not used. Asked here,
			// right before it goes out: that answer can come while this one is
			// handed over.
			do {
				asOf = changes;
				machine = await machineToken(signal, deadline, spent);
			} while (asOf !== changes);
			let response: Response;
			try {
				response = await timedFetch(
					`${origin}${path}`,
					{
						method: "POST",
						headers: {
							authorization: `Bearer ${machine}`,
							"content-type": "application/json",
						},
						body: JSON.stringify(payload),
						signal,
					},
					deadline,
					spent,
				);
			} catch {
				throw unavailable();
			}
			const body = (await response.json().catch(() => undefined)) as
				| Record<string, unknown>
				| null
				| undefined;
			if (response.ok) {
				// Signing out has to work whoever answers, and lets nobody in.
				if (path !== "/v1/sessions/end") fromPinned(body?.instance);
				return { body: body ?? {} };
			}
			// The reason says whose refusal it is. Only the user's own
			// reasons are the user's denial, and only those are remembered.
			if (
				(response.status === 401 || response.status === 403) &&
				typeof body?.error === "string" &&
				reasons.has(body.error)
			)
				return { reason: body.error };
			// Whoever asked made that cursor up, or kept it too long.
			if (
				path === PRINCIPALS &&
				response.status === 400 &&
				body?.error === "invalid_cursor"
			)
				return { reason: body.error };
			// A 401 for any other reason is about the gateway's own machine
			// token (revoked or re-keyed): drop it and ask with a fresh one. Twice
			// at most: when a key is replaced at once, the next token may have been
			// signed with it as well.
			const refused = response.status === 401;
			if (refused && machineCache?.token === machine) machineCache = undefined;
			withinBudget(deadline, signal);
			if (refused && attempt < 2) continue;
			// Nothing else is known to be the user's, so nothing else is
			// remembered: the issuer failed this caller.
			throw unavailable();
		}
	}

	/** The live decision: the issuer's answer, the user's refusal included. Or, by the
	 * same rules, who is in the org. */
	async function liveDecision(
		credential: Credential,
		org: string,
		subject: string,
		question: Question | undefined,
		signal: AbortSignal | undefined,
		deadline: number,
		spent: Spent,
	): Promise<Outcome> {
		const answer = await ask(
			question ? PRINCIPALS : "/v1/decisions/authorization",
			{ ...credential, org, ...question },
			signal,
			deadline,
			spent,
		);
		if ("reason" in answer && answer.reason === "invalid_cursor")
			return { refused: true, cursor: true };
		// Only membership is about the org; the rest hold in every org.
		if ("reason" in answer)
			return {
				refused: true,
				remember: answer.reason === "not_a_member" ? "org" : "token",
			};
		const { body } = answer;
		// The answer must be about this person in this org, or it is no
		// answer: an issuer that cannot say so is unavailable.
		const page = question && pageOf(body, question);
		const held = question ? [] : body.permissions;
		if (
			body.subject !== subject ||
			body.org !== org ||
			(question && !page) ||
			!isStrings(held) ||
			typeof body.expires_at !== "number"
		)
			throw unavailable();
		const permissions = held
			.filter((permission) => permission.startsWith(`${config.app}:`))
			.map((permission) => permission.slice(config.app.length + 1))
			.filter(
				(permission) =>
					permission !== "manage" && permission !== "approvals:accept",
			);
		const expiresAtMs = body.expires_at * 1000;
		if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now())
			return { refused: true };
		return { decision: { subject, permissions, expiresAtMs, page } };
	}

	// ponytail: by default at most 4 admissions wait on the issuer at once,
	// half the Gateway's 8 request slots, so a stalled issuer always leaves room
	// for static credentials. Names would take 2 more. Derive it from the slot
	// cap if that is ever configured.
	const limits = options.limits ?? {
		atOnce: 4,
		queued: 0,
		perPerson: Number.POSITIVE_INFINITY,
	};
	const room = (places: number) => ({
		places,
		taken: 0,
		/** In order of arrival. */
		line: new Set<{ go: () => void; refuse: () => void }>(),
		/** Places and turns held per person. */
		people: new Map<string, number>(),
		keyWaits: 0,
	});
	const forDecisions = room(limits.atOnce);
	/** Names (`principals`) never stop a decision. So the two share no places and no
	 * turns, and names never probe. At the breaker nothing about them counts but an
	 * answer from another installation. The keys, the App's own token, the pinned
	 * installation and what was refused are for both. */
	const forNames = room(Math.floor(limits.atOnce / 2));
	/** Taken only where a request would wait on the issuer, so a request
	 * answered from a fresh cache entry is served with the breaker open.
	 * While the breaker is open nothing reaches the issuer; once its window
	 * has passed, exactly one request is let through to probe. What comes
	 * back gives the place up. With a `turn`, wait for it before asking: it
	 * rejects when the wait is too long, which is not the issuer failing. */
	const enter = (
		room: typeof forDecisions,
		person?: string,
		signal?: AbortSignal,
	): { turn?: Promise<void>; release: () => void } => {
		if (probing || Date.now() < openUntil) throw unavailable();
		const probe = openUntil !== 0;
		if (probe && room === forNames) throw unavailable();
		const { line, people } = room;
		const full = room.taken >= room.places;
		if (full && (probe || line.size >= limits.queued)) throw unavailable();
		if (person !== undefined) {
			const held = people.get(person) ?? 0;
			if (held >= limits.perPerson) throw unavailable();
			people.set(person, held + 1);
		}
		const leave = () => {
			if (person === undefined) return;
			const held = (people.get(person) ?? 1) - 1;
			if (held) people.set(person, held);
			else people.delete(person);
		};
		/** The place goes to the next in line, or is free. */
		const pass = () => {
			const [next] = line;
			if (next) next.go();
			else room.taken--;
		};
		if (!full) {
			room.taken++;
			if (probe) probing = true;
			return {
				release: () => {
					if (probe) probing = false;
					leave();
					pass();
				},
			};
		}
		const turn = Promise.withResolvers<void>();
		let placed = false;
		const waiter = {
			go: () => {
				placed = true;
				done();
				turn.resolve();
			},
			refuse: () => {
				done();
				turn.reject(unavailable());
			},
		};
		const timer = setTimeout(waiter.refuse, BUDGET_MS);
		const done = () => {
			line.delete(waiter);
			clearTimeout(timer);
			signal?.removeEventListener("abort", waiter.refuse);
		};
		line.add(waiter);
		signal?.addEventListener("abort", waiter.refuse, { once: true });
		return {
			turn: turn.promise,
			release: () => {
				leave();
				if (placed) pass();
			},
		};
	};
	/** Sign-ins being completed, counted apart: anyone can start one. */
	let opening = 0;
	/** Sign-outs on their way, one call per key however often it is asked. */
	const endingNow = new Map<string, Promise<"all" | "app" | "already">>();
	/** Each person's last one. A cookie outlives its session, so without this
	 * one person's old cookies could keep the issuer busy. */
	const lastEnding = new Map<string, Promise<unknown>>();
	/** A place while the keys are fetched. That is one call, shared by everyone
	 * waiting on it, and nobody knows yet who sent the token. So where people
	 * queue, these wait apart: a flood of made-up tokens takes no one's turn.
	 * Elsewhere each counts for the name it gives, so that one person's tokens
	 * leave room for another's, and apart from that person: a made-up token must
	 * not refuse their questions. It can refuse their wait here, for as long as
	 * the one call takes. */
	const enterForKeys = (
		room: typeof forDecisions,
		claimed: string | undefined,
	): (() => void) => {
		if (!limits.queued) {
			if (claimed === undefined) return enter(room).release;
			const name = `claimed:${claimed}`;
			// That person's questions count here, so that the two together leave
			// room for others; this wait does not count against theirs.
			const held =
				(room.people.get(claimed) ?? 0) + (room.people.get(name) ?? 0);
			if (held >= limits.perPerson) throw unavailable();
			return enter(room, name).release;
		}
		if (
			probing ||
			Date.now() < openUntil ||
			(openUntil && room === forNames) ||
			room.keyWaits >= limits.queued
		)
			throw unavailable();
		room.keyWaits++;
		return () => {
			room.keyWaits--;
		};
	};
	/** The answer one decision call settles with. */
	type Refused = Refusal & { remember?: "org" | "token"; cursor?: true };
	type Outcome = { decision: Decision } | Refused;
	type Flight<T> = {
		/** `askAgain` is until when whoever waited may go on waiting. */
		outcome: Promise<T | Refused | { askAgain: number }>;
		join: (limit: number) => () => void;
		subject: string;
		outdated?: true;
	};
	type Person = {
		id: string;
		name: string;
		email: string;
		orgs: { id: string; name: string }[];
		expires_at: number;
	};
	const inFlight = new Map<string, Flight<Outcome>>();
	const asking = new Map<string, Flight<{ person: Person } | Refused>>();
	/** Nothing asked about this person before now is used. A browser that signs
	 * out may have had other keys, and only the issuer knows which. */
	const dropPerson = (subject: string) => {
		for (const cache of [decisions, pages])
			for (const [key, grant] of cache)
				if (grant.subject === subject) cache.delete(key);
		for (const flights of [inFlight, asking])
			for (const [key, flight] of flights)
				if (flight.subject === subject) {
					flight.outdated = true;
					flights.delete(key);
				}
	};
	/** One question about a person, shared by everyone who asks it meanwhile. */
	const share = <T>(
		flights: Map<string, Flight<T>>,
		key: string,
		subject: string,
		session: string | undefined,
		deadline: number,
		question: (
			signal: AbortSignal,
			deadline: number,
			spent: Spent,
		) => Promise<T>,
		keep?: (answer: T) => void,
		room = forDecisions,
	): Flight<T> => {
		const current = flights.get(key);
		if (current) return current;
		const controller = new AbortController();
		const { turn, release } = enter(room, subject, controller.signal);
		const spent: Spent = { timedOut: false };
		let asked = !turn;
		let until = deadline;
		const left = deadline - Date.now();
		let asOf = changes;
		const askNow = () => {
			asOf = changes;
			return question(controller.signal, until, spent);
		};
		let waiters = 0;
		/** Until when somebody waits. */
		let wanted = 0;
		const forget = () => {
			if (flights.get(key) === flight) flights.delete(key);
		};
		const flight: Flight<T> = {
			subject,
			// The call belongs to whoever is waiting on it, not to the request
			// that started it: no request's own end cuts it, its own bounds do.
			outcome: (turn
				? turn.then(() => {
						withinBudget(wanted);
						// Waiting in line takes none of the time that the issuer has.
						asked = true;
						until = Date.now() + left;
						return askNow();
					})
				: askNow()
			)
				.then((answer) => {
					withinBudget(until, controller.signal);
					// From before another installation answered: not kept, and no
					// sign that the pinned one is back.
					if (asOf !== changes) return { askAgain: until } as const;
					if (room === forDecisions) settled(true);
					// Signed out while this answer was on its way.
					if (session !== undefined && ended.has(session))
						return { refused: true } as const;
					if (flight.outdated) return { askAgain: until } as const;
					keep?.(answer);
					return answer;
				})
				.catch((error: unknown) => {
					// Never asked, or ended by its last waiter leaving: not the
					// issuer failing.
					if (
						asked &&
						room === forDecisions &&
						(spent.timedOut || !controller.signal.aborted) &&
						!(error instanceof OtherInstance)
					)
						strike(spent.shared);
					throw error;
				})
				.finally(() => {
					forget();
					// Stop serving the result immediately, but keep the permit
					// until the last transport operation actually ends.
					if (spent.pending) void spent.pending.then(release, release);
					else release();
				}),
			join: (limit) => {
				waiters++;
				wanted = Math.max(wanted, limit);
				return () => {
					if (--waiters === 0) {
						forget();
						controller.abort();
					}
				};
			},
		};
		flights.set(key, flight);
		return flight;
	};
	const decide = (
		key: string,
		orgKey: string,
		tokenKey: string,
		credential: Credential,
		org: string,
		subject: string,
		deadline: number,
		question?: Question,
	) =>
		share<Outcome>(
			inFlight,
			key,
			subject,
			"session" in credential ? credential.session : undefined,
			deadline,
			(signal, until, spent) =>
				liveDecision(credential, org, subject, question, signal, until, spent),
			(outcome) => {
				if ("decision" in outcome) {
					const cacheUntil = Math.min(
						outcome.decision.expiresAtMs,
						Date.now() + decisionTtlMs,
					);
					const kept = { ...outcome.decision, cacheUntil };
					if (cacheUntil <= Date.now()) return;
					// Another question of theirs was refused while this one was on its way.
					if (refusedNow(tokenKey) || refusedNow(orgKey)) return;
					if (question) remember(pages, key, kept, MAX_PAGES);
					else remember(decisions, key, kept);
				} else if (outcome.remember) {
					const refused = outcome.remember === "org" ? orgKey : tokenKey;
					// From the first answer: a later one of the same moment adds nothing.
					if (!refusedNow(refused))
						remember(refusals, refused, Date.now() + 10_000);
					// It ends what was granted before: in every org, unless it is about one.
					dropGrants(...(JSON.parse(refused) as string[]));
				}
			},
			question ? forNames : forDecisions,
		);
	/** Waits for the shared call. A caller that ends its request stops
	 * waiting at once; the call goes on for anyone still waiting on it.
	 * `limit` is for who is asked about again: the end of their first question.
	 * The new one has the usual time, since others may wait on it, and too little
	 * time left says nothing about the issuer. */
	const waitFor = async <T>(
		shared: Flight<T>,
		signal: AbortSignal | undefined,
		limit: number,
	) => {
		const leave = shared.join(limit);
		const ends = signal ? [signal] : [];
		if (limit !== Number.POSITIVE_INFINITY)
			ends.push(AbortSignal.timeout(Math.max(0, limit - Date.now())));
		try {
			const outcome = await (ends.length
				? untilAborted(
						shared.outcome,
						ends.length > 1 ? AbortSignal.any(ends) : ends[0],
					)
				: shared.outcome);
			// A timer can be late.
			withinBudget(limit);
			return outcome;
		} finally {
			leave();
		}
	};

	type Answered = VerifiedIdentity & { page?: PrincipalPage };
	const failure = (error: Denied): VerifiedIdentity => ({
		issuer: "stellarc-auth",
		org: "system",
		subject: "unknown",
		sid: "",
		permissions: [],
		failure: error,
	});

	/** The decision for one credential in one org, or with a `question` who is in it: a
	 * fresh earlier answer, or the issuer's. `identity` names the credential, whoever
	 * sends it. */
	async function answered(
		identity: string[],
		credential: Credential,
		org: string,
		subject: string,
		sid: string,
		deadline: number,
		signal?: AbortSignal,
		beforeAsking?: () => void,
		limit = Number.POSITIVE_INFINITY,
		question?: Question,
	): Promise<Answered> {
		withinBudget(limit);
		const tokenKey = JSON.stringify(identity);
		const orgKey = JSON.stringify([...identity, org]);
		const key = question
			? JSON.stringify([...identity, org, question])
			: orgKey;
		const cache = question ? pages : decisions;
		const person = ({ permissions, page }: Decision): Answered => ({
			issuer: "stellarc-auth",
			org,
			subject,
			sid,
			permissions,
			...(page && { page }),
		});
		// A browser whose sign-in is over must sign in again; one that is
		// merely not allowed must not be told to.
		const over = "session" in credential ? invalid : decisionDenied;
		const cached = cache.get(key);
		// A grant's cacheUntil is never later than its expires_at, so this
		// one comparison is the whole bound.
		if (cached && cached.cacheUntil > Date.now()) return person(cached);
		if (cached) cache.delete(key);
		if (refusedNow(tokenKey)) throw over();
		if (refusedNow(orgKey)) throw decisionDenied();
		beforeAsking?.();
		if (signal?.aborted) throw unavailable();
		const outcome = await waitFor(
			decide(
				key,
				orgKey,
				tokenKey,
				credential,
				org,
				subject,
				deadline,
				question,
			),
			signal,
			limit,
		);
		if ("askAgain" in outcome)
			return answered(
				identity,
				credential,
				org,
				subject,
				sid,
				Date.now() + BUDGET_MS,
				signal,
				undefined,
				Math.min(limit, outcome.askAgain),
				question,
			);
		if ("cursor" in outcome) throw new Denied(400, "invalid_cursor");
		if ("refused" in outcome)
			throw outcome.remember === "org" ? decisionDenied() : over();
		return person(outcome.decision);
	}

	/** The issuer's answer about the person behind a key. */
	async function livePerson(
		{ key, subject }: BrowserSession,
		signal: AbortSignal,
		deadline: number,
		spent: Spent,
	): Promise<{ person: Person } | Refused> {
		const answer = await ask(
			"/v1/decisions/orgs",
			{ session: key },
			signal,
			deadline,
			spent,
		);
		if ("reason" in answer) return { refused: true };
		const { name, email, orgs, expires_at } = answer.body;
		if (
			answer.body.subject !== subject ||
			typeof name !== "string" ||
			typeof email !== "string" ||
			typeof expires_at !== "number" ||
			!Array.isArray(orgs) ||
			!orgs.every((org) => isStrings([org?.id, org?.name]))
		)
			throw unavailable();
		if (expires_at * 1000 <= Date.now()) return { refused: true };
		return {
			person: {
				id: subject,
				name,
				email,
				orgs: orgs.map(({ id, name }) => ({ id, name })) as Person["orgs"],
				expires_at,
			},
		};
	}

	async function admitUnchecked(
		token: string,
		orgHeader: string | undefined,
		signal?: AbortSignal,
		named?: (subject: string) => void,
		question?: Question,
	): Promise<Answered> {
		// The issuer's own rule: a header outside it never reaches the network.
		if (orgHeader !== undefined && !ORG_ID.test(orgHeader))
			throw new Denied(400, "invalid_org");
		const deadline = Date.now() + BUDGET_MS;
		let releaseKeys: (() => void) | undefined;
		try {
			// jose fetches the keys when its copy is stale or lacks this
			// token's kid. That wait, and the live decision below, are what
			// the cap counts: a request answered from the cache never waits,
			// nor does a token no key could verify. jose looks for an unknown
			// kid at most every 30 s, and refuses it at once in between.
			if (token.length > TOKEN_LIMIT) throw invalid();
			let kid: unknown;
			try {
				kid = decodeProtectedHeader(token).kid;
			} catch {
				// Unparseable: verification refuses it without the network.
				throw invalid();
			}
			if (typeof kid !== "string" || !kid) throw invalid();
			const known = keys.jwks()?.keys.some((key) => key.kid === kid);
			if (!keys.fresh || (!known && !keys.coolingDown)) {
				releaseKeys = enterForKeys(
					question ? forNames : forDecisions,
					claimedSubject(token),
				);
			}
			let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
			try {
				const currentDate = options.verifyDate?.();
				payload = (
					await jwtVerify(token, keys, {
						algorithms: ["EdDSA"],
						issuer: origin,
						audience: config.audience,
						clockTolerance: 0,
						requiredClaims: [
							"iss",
							"sub",
							"aud",
							"exp",
							"iat",
							"jti",
							"azp",
							"client_id",
						],
						...(currentDate ? { currentDate } : {}),
					})
				).payload;
			} catch (error) {
				if (error instanceof IssuerFetchError) {
					// One fetch is one verdict, however many decisions waited for it.
					// Keys that did come reset nothing: they alone are no decision.
					if (!question && !error.counted) {
						error.counted = true;
						settled(false);
					}
					if (releaseKeys && error.pending) {
						void error.pending.then(releaseKeys, releaseKeys);
						releaseKeys = undefined;
					}
					throw unavailable();
				}
				throw invalid();
			}
			const audiences = payload.aud;
			if (
				!(
					audiences === config.audience ||
					(Array.isArray(audiences) && audiences.includes(config.audience))
				) ||
				payload.azp !== config.clientId ||
				payload.client_id !== config.clientId ||
				payload.instance !== config.instance ||
				typeof payload.sub !== "string" ||
				typeof payload.sid !== "string" ||
				typeof payload.jti !== "string" ||
				!payload.jti
			)
				throw invalid();
			named?.(payload.sub);
			let org = orgHeader;
			if (!org) {
				const entries = Array.isArray(payload.orgs)
					? payload.orgs.filter(
							(entry): entry is { id: string } =>
								!!entry &&
								typeof entry === "object" &&
								typeof (entry as { id?: unknown }).id === "string",
						)
					: [];
				if (entries.length !== 1) throw new Denied(403, "org_required");
				org = entries[0].id;
			}
			// One person's session, not the id alone: a repeated id must never
			// hand one person another's answer.
			const identity = [payload.jti, payload.sub, payload.sid];
			return await answered(
				identity,
				{ token },
				org,
				payload.sub,
				payload.sid,
				deadline,
				signal,
				() => {
					// The keys are in, so that wait is over. The decision takes
					// the breaker and the cap for itself, alone or shared.
					releaseKeys?.();
					releaseKeys = undefined;
				},
				undefined,
				question,
			);
		} finally {
			releaseKeys?.();
		}
	}

	/** The same for a browser: the key from its signed cookie instead of a token, so
	 * there is nothing to verify here. */
	async function admitKey(
		{ key, subject }: BrowserSession,
		org: string,
		signal?: AbortSignal,
		question?: Question,
	): Promise<Answered> {
		if (!ORG_ID.test(org)) throw new Denied(400, "invalid_org");
		if (ended.has(key)) throw invalid();
		return answered(
			["session", key, subject],
			{ session: key },
			org,
			subject,
			"",
			Date.now() + BUDGET_MS,
			signal,
			undefined,
			undefined,
			question,
		);
	}

	return {
		/** `named` is told whose token it is once that is verified, before the
		 * decision is asked for. It may refuse with `Denied`. */
		async admit(
			token: string,
			orgHeader?: string,
			signal?: AbortSignal,
			named?: (subject: string) => void,
		): Promise<VerifiedIdentity> {
			try {
				return await admitUnchecked(token, orgHeader, signal, named);
			} catch (error) {
				return failure(error instanceof Denied ? error : unavailable());
			}
		},
		/** As `admit`, for a browser. */
		async admitSession(
			session: BrowserSession,
			org: string,
			signal?: AbortSignal,
		): Promise<VerifiedIdentity> {
			try {
				return await admitKey(session, org, signal);
			} catch (error) {
				return failure(error instanceof Denied ? error : unavailable());
			}
		},
		/** Names for ids, or who is in an org page by page, as somebody who is in it may
		 * see them. Whoever is not in it is left out of the answer. That it answers
		 * says that they are in the org, and nothing of what they may do there. Rejects
		 * with `Denied`: as `admit` refuses, and 400 for a wrong question. */
		async principals(
			looker: BrowserSession | { token: string },
			org: string,
			question: PrincipalQuestion,
			signal?: AbortSignal,
		): Promise<PrincipalPage> {
			try {
				const asked = questionOf(question);
				const { page } =
					"token" in looker
						? await admitUnchecked(looker.token, org, signal, undefined, asked)
						: await admitKey(looker, org, signal, asked);
				if (!page) throw unavailable();
				return page;
			} catch (error) {
				throw error instanceof Denied ? error : unavailable();
			}
		},
		/** Aborts when this key is signed out here. */
		ending(key: string): AbortSignal {
			// Remembered again on every use, so the oldest is the least used.
			const controller = endings.get(key) ?? new AbortController();
			remember(endings, key, controller);
			return controller.signal;
		},
		/** The person behind a key, and the orgs where they may do anything in
		 * this App. Rejects with `Denied`. */
		async person(
			session: BrowserSession,
			signal?: AbortSignal,
		): Promise<Person> {
			let limit = Number.POSITIVE_INFINITY;
			for (;;) {
				if (ended.has(session.key)) throw invalid();
				if (signal?.aborted) throw unavailable();
				withinBudget(limit);
				// Tabs that open together ask together: one call for all of them.
				const outcome = await waitFor(
					share(
						asking,
						JSON.stringify([session.key, session.subject]),
						session.subject,
						session.key,
						Date.now() + BUDGET_MS,
						(...call) => livePerson(session, ...call),
					),
					signal,
					limit,
				).catch((error: unknown) => {
					throw error instanceof Denied ? error : unavailable();
				});
				if ("refused" in outcome) throw invalid();
				if ("person" in outcome) return outcome.person;
				limit = Math.min(limit, outcome.askAgain);
			}
		},
		/** A sign-in's code, traded for a session key. The access token in
		 * between goes no further than this. Outside the cap and the breaker:
		 * a stranger's code must not shut out people already signed in. Only
		 * another installation's answer counts, which no code brings about. */
		async openSession(code: string, verifier: string, redirectUri: string) {
			if (opening >= MAX_OPENING) throw unavailable();
			opening++;
			const deadline = Date.now() + BUDGET_MS;
			const spent: Spent = { timedOut: false };
			try {
				const response = await timedFetch(
					`${origin}/api/auth/oauth2/token`,
					{
						method: "POST",
						headers: {
							authorization: `Basic ${basic}`,
							"content-type": "application/x-www-form-urlencoded",
						},
						body: new URLSearchParams({
							grant_type: "authorization_code",
							code,
							code_verifier: verifier,
							redirect_uri: redirectUri,
							resource: config.audience,
						}).toString(),
					},
					deadline,
					spent,
				).catch(() => {
					throw unavailable();
				});
				const body = (await response.json().catch(() => undefined)) as
					| { access_token?: unknown; error?: unknown }
					| undefined;
				// Only a refused code is the browser's; a refused client is ours.
				if (!response.ok)
					throw body?.error === "invalid_grant" ? invalid() : unavailable();
				if (typeof body?.access_token !== "string") throw unavailable();
				const answer = await ask(
					"/v1/sessions",
					{ token: body.access_token },
					undefined,
					deadline,
					spent,
				);
				if ("reason" in answer) throw invalid();
				const { session, subject, expires_at, sign_out } = answer.body;
				if (
					typeof session !== "string" ||
					!/^[A-Za-z0-9_-]{43}$/.test(session) ||
					typeof subject !== "string" ||
					!subject ||
					!Number.isSafeInteger(expires_at) ||
					(sign_out !== "all" && sign_out !== "app")
				)
					throw unavailable();
				return {
					key: session,
					subject,
					expiresAt: Number(expires_at),
					signOut: sign_out as "all" | "app",
				};
			} finally {
				const done = () => {
					opening--;
				};
				if (spent.pending) void spent.pending.then(done, done);
				else done();
			}
		},
		/** Signs a key out. Resolves only when the issuer confirmed it; not cut
		 * by the browser leaving, and never refused by the cap or breaker. It
		 * waits only for the same person's earlier ones. */
		endSession({
			key,
			subject,
		}: BrowserSession): Promise<"all" | "app" | "already"> {
			const current = endingNow.get(key);
			if (current) return current;
			if (ended.has(key)) return Promise.resolve("already");
			const earlier = lastEnding.get(subject);
			const ending = (async () => {
				drop(key);
				await earlier?.catch(() => {});
				const answer = await ask(
					"/v1/sessions/end",
					{ session: key },
					undefined,
					Date.now() + BUDGET_MS,
					{ timedOut: false },
				);
				const how = "body" in answer ? answer.body.ended : undefined;
				if (how !== "all" && how !== "app" && how !== "already")
					throw unavailable();
				const now = Date.now();
				for (const [old, until] of ended) if (until < now) ended.delete(old);
				ended.set(key, now + 2 * BUDGET_MS);
				// Again: one may have been answered while the issuer was ending it.
				drop(key);
				if (how !== "app") dropPerson(subject);
				return how;
			})().finally(() => {
				endingNow.delete(key);
				if (lastEnding.get(subject) === ending) lastEnding.delete(subject);
			});
			endingNow.set(key, ending);
			lastEnding.set(subject, ending);
			return ending;
		},
		/** Empties the caches. Whoever is already waiting goes on. */
		resetCaches: forgetAll,
		/** Diagnostic accessor (the fixture reads the bound): entries held. */
		cacheSize: () => decisions.size + pages.size + refusals.size,
	};
}
