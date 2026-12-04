import {
	createRemoteJWKSet,
	customFetch,
	decodeJwt,
	decodeProtectedHeader,
	jwtVerify,
} from "jose";
import {
	Denied,
	type VerifiedIdentity,
} from "../../../packages/core-auth/src/store";

type Fetch = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;
export type IssuerTokenConfig = {
	origin: string;
	audience: string;
	clientId: string;
	clientSecret: string;
};
type IssuerTokenOptions = {
	decisionTtlMs?: number;
	verifyDate?: () => Date | undefined;
};

type Decision = {
	subject: string;
	permissions: string[];
	expiresAtMs: number;
};
/** One cached answer per (jti, org): a grant, or a refusal remembered briefly. */
type Refusal = { refused: true };
type Cached = (Decision | Refusal) & { cacheUntil: number };

class IssuerFetchError extends Error {}

const invalid = () => new Denied(401, "issuer_token_invalid");
const decisionDenied = () => new Denied(403, "issuer_decision_denied");
const unavailable = () => new Denied(503, "issuer_unavailable");

/** One budget for a whole admission: keys, machine token, decision and the
 * one retry together, with every call bounded on its own as well. */
const BUDGET_MS = 4000;
const CALL_MS = 3000;
/** A larger reply is the issuer failing, not an answer to parse. */
const BODY_LIMIT = 64 * 1024;
/** The issuer's own org rule: a header outside it never reaches the network. */
const ORG = /^[A-Za-z0-9_-]{1,64}$/;
/** The decision endpoint's reasons that are about the user's token. Any other
 * refusal is not known to be the user's, so it is never remembered as one. */
const USER_REASONS = new Set([
	"invalid_token",
	"token_client_mismatch",
	"user_token_required",
	"session_not_live",
	"user_banned",
	"not_a_member",
]);
/** An answer that says the issuer cannot serve right now. */
const cannotServe = (status: number) =>
	status >= 500 || status === 408 || status === 429;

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
	const answered = (served: boolean) => {
		if (!served) {
			if (++failures >= 3) openUntil = Date.now() + 5000;
			return;
		}
		failures = 0;
		openUntil = 0;
	};
	// At most BODY_LIMIT bytes, counted as they arrive: a declared length
	// proves nothing. More than that is the issuer failing, not an answer.
	const readBounded = async (response: Response) => {
		const reader = response.body?.getReader();
		if (!reader) return new Uint8Array();
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > BODY_LIMIT) {
					void reader.cancel().catch(() => {});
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
			reader.releaseLock();
		}
	};
	// One bound per issuer call from the request to the last byte of the
	// body, never past the admission's deadline: a response that sent headers
	// and then stalled is consumed here, inside the abort window, or nowhere.
	// Redirects are never followed. Every outcome also feeds the breaker.
	const timedFetch = async (
		input: RequestInfo | URL,
		init: RequestInit | undefined,
		deadline: number,
	): Promise<Response> => {
		const controller = new AbortController();
		const caller = init?.signal;
		const propagate = () => controller.abort(caller?.reason);
		if (caller) {
			if (caller.aborted) propagate();
			else caller.addEventListener("abort", propagate, { once: true });
		}
		let timedOut = false;
		const timer = setTimeout(
			() => {
				timedOut = true;
				controller.abort(new Error("issuer_timeout"));
			},
			Math.min(CALL_MS, deadline - Date.now()),
		);
		try {
			const response = await fetchImpl(input, {
				...init,
				redirect: "error",
				signal: controller.signal,
			});
			const body = await readBounded(response);
			answered(!cannotServe(response.status));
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
		} catch (error) {
			// A caller that ended its own request is not the issuer failing.
			if (timedOut || !caller?.aborted) answered(false);
			throw error;
		} finally {
			clearTimeout(timer);
			caller?.removeEventListener("abort", propagate);
		}
	};
	// A JWKS fetch failure is issuer unavailability, not a bad token. Mark it
	// here because jose otherwise surfaces key lookup and verification failures
	// through the same rejection path.
	const jwksFetch: Fetch = async (input, init) => {
		try {
			const response = await timedFetch(input, init, Date.now() + CALL_MS);
			// (timedFetch has already counted a 408, 429 or 5xx.)
			if (!response.ok) throw new IssuerFetchError("jwks unavailable");
			return response;
		} catch (error) {
			if (error instanceof IssuerFetchError) throw error;
			throw new IssuerFetchError("jwks unavailable", { cause: error });
		}
	};
	const keys = createRemoteJWKSet(new URL(`${origin}/api/auth/jwks`), {
		[customFetch]: jwksFetch,
	});
	// ponytail: at most 4 admissions wait on the issuer at once, half the 8
	// request slots, so a stalled issuer always leaves room for static
	// credentials. Derive it from the slot cap if that cap is ever configured.
	let waiting = 0;
	const enter = () => {
		if (waiting >= 4) throw unavailable();
		waiting++;
	};
	let machineCache: { token: string; expiresAt: number } | undefined;
	// ponytail: 1024 answers per (jti, org), oldest evicted, grants and
	// refusals alike; the TTLs are the primary bound. A refused decision
	// is remembered 10 s, so a valid token that may not act costs one issuer
	// round trip per window, not one per request. Upgrade path: a per-subject
	// window if a real issuer's traffic ever asks for it.
	const decisions = new Map<string, Cached>();
	const remember = (
		key: string,
		entry: Decision | Refusal,
		cacheUntil: number,
	) => {
		decisions.delete(key);
		if (decisions.size >= 1024) {
			const oldest = decisions.keys().next().value;
			if (oldest !== undefined) decisions.delete(oldest);
		}
		decisions.set(key, { ...entry, cacheUntil });
	};

	async function machineToken(
		signal: AbortSignal | undefined,
		deadline: number,
	) {
		if (machineCache && machineCache.expiresAt > Date.now())
			return machineCache.token;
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
					signal,
				},
				deadline,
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
		const exp = decodeJwt(token).exp;
		if (typeof exp === "number") {
			const expiresAt = exp * 1000 - 30_000;
			if (expiresAt > Date.now()) machineCache = { token, expiresAt };
		}
		return token;
	}

	async function liveDecision(
		key: string,
		token: string,
		org: string,
		subject: string,
		signal: AbortSignal | undefined,
		deadline: number,
	): Promise<Decision> {
		for (let attempt = 0; ; attempt++) {
			const machine = await machineToken(signal, deadline);
			let response: Response;
			try {
				response = await timedFetch(
					`${origin}/v1/decisions/authorization`,
					{
						method: "POST",
						headers: {
							authorization: `Bearer ${machine}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({ token, org }),
						signal,
					},
					deadline,
				);
			} catch {
				throw unavailable();
			}
			if (response.ok) {
				const body = (await response.json().catch(() => undefined)) as
					| {
							subject?: unknown;
							org?: unknown;
							permissions?: unknown;
							expires_at?: unknown;
					  }
					| undefined;
				// The answer must be about this token in this org, or it is
				// no answer: an issuer that cannot say so is unavailable.
				if (
					body?.subject !== subject ||
					body.org !== org ||
					!Array.isArray(body.permissions) ||
					typeof body.expires_at !== "number"
				)
					throw unavailable();
				const permissions = body.permissions
					.filter(
						(permission): permission is string =>
							typeof permission === "string" &&
							permission.startsWith("gateway:"),
					)
					.map((permission) => permission.slice("gateway:".length))
					.filter((permission) => permission !== "manage");
				const expiresAtMs = body.expires_at * 1000;
				if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now())
					throw decisionDenied();
				return { subject, permissions, expiresAtMs };
			}
			// The reason says whose refusal it is. Only the user's own
			// reasons are the user's denial, and only those are remembered.
			const body = (await response.json().catch(() => undefined)) as
				| { error?: unknown }
				| undefined;
			if (
				(response.status === 401 || response.status === 403) &&
				typeof body?.error === "string" &&
				USER_REASONS.has(body.error)
			) {
				remember(key, { refused: true }, Date.now() + 10_000);
				throw decisionDenied();
			}
			// A 401 for any other reason is about the gateway's own machine
			// token (revoked or re-keyed): drop it and ask exactly once more
			// with a fresh one.
			if (response.status === 401 && attempt === 0) {
				if (machineCache?.token === machine) machineCache = undefined;
				continue;
			}
			// Nothing else is known to be the user's, so nothing else is
			// remembered: the issuer failed this caller.
			throw unavailable();
		}
	}

	const failure = (error: Denied): VerifiedIdentity => ({
		issuer: "stellarc-auth",
		org: "system",
		subject: "unknown",
		sid: "",
		permissions: [],
		failure: error,
	});

	async function admitUnchecked(
		token: string,
		orgHeader: string | undefined,
		signal?: AbortSignal,
	): Promise<VerifiedIdentity> {
		if (orgHeader !== undefined && !ORG.test(orgHeader))
			throw new Denied(400, "invalid_org");
		// While the breaker is open nothing reaches the issuer; once its
		// window has passed, exactly one request is let through to probe.
		if (probing || Date.now() < openUntil) throw unavailable();
		const probe = openUntil !== 0;
		const deadline = Date.now() + BUDGET_MS;
		let held = false;
		if (probe) probing = true;
		try {
			// jose fetches the keys when its copy is stale or lacks this
			// token's kid. That wait, and the live decision below, are what
			// the cap counts: a request answered from the cache never waits.
			let kid: unknown;
			try {
				kid = decodeProtectedHeader(token).kid;
			} catch {
				// Unparseable: verification refuses it without the network.
				throw invalid();
			}
			if (
				!keys.fresh ||
				typeof kid !== "string" ||
				!keys.jwks()?.keys.some((key) => key.kid === kid)
			) {
				enter();
				held = true;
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
				if (error instanceof IssuerFetchError) throw unavailable();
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
				typeof payload.sub !== "string" ||
				typeof payload.sid !== "string" ||
				typeof payload.jti !== "string"
			)
				throw invalid();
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
			const key = `${payload.jti}\0${org}`;
			const now = Date.now();
			const cached = decisions.get(key);
			// A grant's cacheUntil is never later than its expires_at, so this
			// one comparison is the whole bound.
			if (cached && cached.cacheUntil > now) {
				if ("refused" in cached) throw decisionDenied();
				return {
					issuer: "stellarc-auth",
					org,
					subject: payload.sub,
					sid: payload.sid,
					permissions: cached.permissions,
				};
			}
			if (cached) decisions.delete(key);
			if (!held) {
				enter();
				held = true;
			}
			const decision = await liveDecision(
				key,
				token,
				org,
				payload.sub,
				signal,
				deadline,
			);
			const ttl = options.decisionTtlMs ?? 60_000;
			const cacheUntil = Math.min(decision.expiresAtMs, Date.now() + ttl);
			if (cacheUntil > Date.now()) remember(key, decision, cacheUntil);
			return {
				issuer: "stellarc-auth",
				org,
				subject: payload.sub,
				sid: payload.sid,
				permissions: decision.permissions,
			};
		} finally {
			if (probe) probing = false;
			if (held) waiting--;
		}
	}

	return {
		async admit(
			token: string,
			orgHeader?: string,
			signal?: AbortSignal,
		): Promise<VerifiedIdentity> {
			try {
				return await admitUnchecked(token, orgHeader, signal);
			} catch (error) {
				return failure(error instanceof Denied ? error : unavailable());
			}
		},
		resetCaches() {
			machineCache = undefined;
			decisions.clear();
		},
		/** Diagnostic accessor (the fixture reads the bound): entries held. */
		cacheSize: () => decisions.size,
	};
}
