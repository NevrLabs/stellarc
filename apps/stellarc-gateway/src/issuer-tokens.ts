import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify } from "jose";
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

class IssuerFetchError extends Error {}

const invalid = () => new Denied(401, "issuer_token_invalid");
const decisionDenied = () => new Denied(403, "issuer_decision_denied");
const unavailable = () => new Denied(503, "issuer_unavailable");

/** Verify an issuer bearer and take its live authorization decision before
 * admission. This module never throws to its caller: every refusal is carried
 * on the returned identity and is denied inside the store's usual anonymous
 * credential path, so no network I/O happens under the admission lock. */
export function issuerTokens(
	config: IssuerTokenConfig,
	fetchImpl: Fetch = fetch,
	options: IssuerTokenOptions = {},
) {
	const origin = new URL(config.origin).origin;
	const basic = Buffer.from(
		`${config.clientId}:${config.clientSecret}`,
	).toString("base64");
	const timedFetch: Fetch = (input, init) => {
		const controller = new AbortController();
		const caller = init?.signal;
		const propagate = () => controller.abort(caller?.reason);
		if (caller) {
			if (caller.aborted) propagate();
			else caller.addEventListener("abort", propagate, { once: true });
		}
		const timer = setTimeout(
			() => controller.abort(new Error("issuer_timeout")),
			3000,
		);
		return fetchImpl(input, { ...init, signal: controller.signal }).finally(
			() => {
				clearTimeout(timer);
				caller?.removeEventListener("abort", propagate);
			},
		);
	};
	// A JWKS fetch failure is issuer unavailability, not a bad token. Mark it
	// here because jose otherwise surfaces key lookup and verification failures
	// through the same rejection path.
	const jwksFetch: Fetch = async (input, init) => {
		try {
			const response = await timedFetch(input, init);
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
	let machineCache: { token: string; expiresAt: number } | undefined;
	// ponytail: 1024 live decision entries, oldest evicted; enough for concurrent
	// users without an unbounded map, with TTLs still the primary bound.
	const decisions = new Map<string, Decision & { cacheUntil: number }>();

	async function machineToken() {
		if (machineCache && machineCache.expiresAt > Date.now())
			return machineCache.token;
		let response: Response;
		try {
			response = await timedFetch(`${origin}/api/auth/oauth2/token`, {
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
			});
		} catch {
			throw unavailable();
		}
		if (!response.ok) {
			if (response.status >= 500) throw unavailable();
			throw decisionDenied();
		}
		const body = (await response.json().catch(() => undefined)) as
			| { access_token?: unknown; expires_in?: unknown }
			| undefined;
		if (typeof body?.access_token !== "string") throw unavailable();
		const token = body.access_token;
		const exp = decodeJwt(token).exp;
		if (typeof exp === "number") {
			const expiresAt = exp * 1000 - 30_000;
			if (expiresAt > Date.now()) machineCache = { token, expiresAt };
		}
		return token;
	}

	async function liveDecision(token: string, org: string, subject: string) {
		const machine = await machineToken();
		let response: Response;
		try {
			response = await timedFetch(`${origin}/v1/decisions/authorization`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${machine}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ token, org }),
			});
		} catch {
			throw unavailable();
		}
		if (!response.ok) {
			if (response.status >= 500) throw unavailable();
			throw decisionDenied();
		}
		const body = (await response.json().catch(() => undefined)) as
			| { subject?: unknown; permissions?: unknown; expires_at?: unknown }
			| undefined;
		if (
			body?.subject !== subject ||
			!Array.isArray(body.permissions) ||
			typeof body.expires_at !== "number"
		)
			throw unavailable();
		const permissions = body.permissions
			.filter(
				(permission): permission is string =>
					typeof permission === "string" && permission.startsWith("gateway:"),
			)
			.map((permission) => permission.slice("gateway:".length))
			.filter((permission) => permission !== "manage");
		const expiresAtMs = body.expires_at * 1000;
		if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now())
			throw decisionDenied();
		return { subject, permissions, expiresAtMs };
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
	): Promise<VerifiedIdentity> {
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
		let org = orgHeader || undefined;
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
		const key = `${payload.jti}\x00${org}`;
		const now = Date.now();
		const cached = decisions.get(key);
		if (cached && cached.cacheUntil > now && cached.expiresAtMs > now)
			return {
				issuer: "stellarc-auth",
				org,
				subject: payload.sub,
				sid: payload.sid,
				permissions: cached.permissions,
			};
		if (cached) decisions.delete(key);
		const decision = await liveDecision(token, org, payload.sub);
		const ttl = options.decisionTtlMs ?? 60_000;
		const cacheUntil = Math.min(decision.expiresAtMs, Date.now() + ttl);
		if (cacheUntil > Date.now()) {
			decisions.delete(key);
			if (decisions.size >= 1024) {
				const oldest = decisions.keys().next().value;
				if (oldest !== undefined) decisions.delete(oldest);
			}
			decisions.set(key, { ...decision, cacheUntil });
		}
		return {
			issuer: "stellarc-auth",
			org,
			subject: payload.sub,
			sid: payload.sid,
			permissions: decision.permissions,
		};
	}

	return {
		async admit(token: string, orgHeader?: string): Promise<VerifiedIdentity> {
			try {
				return await admitUnchecked(token, orgHeader);
			} catch (error) {
				return failure(error instanceof Denied ? error : unavailable());
			}
		},
		resetCaches() {
			machineCache = undefined;
			decisions.clear();
		},
	};
}
