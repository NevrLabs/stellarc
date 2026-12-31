import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { constantTimeEqual, makeSignature } from "better-auth/crypto";
import { admin, jwt, organization } from "better-auth/plugins";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth/types";
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import { type Area, Refused } from "./area";
import { getJwks, JWKS } from "./keys";
import type { OrgPermissions } from "./orgs";
import { hashPassword, verifyHash } from "./password-rule";
import type { Secrets } from "./secrets";
import { DEFAULTS, MAX_ACCESS_TOKEN_SECONDS } from "./settings";

/** Better Auth's own tables, as `migrations/` creates them. Who may be added to
 * them is in `invitations.ts`; the signing keys are in `keys.ts`. */
export const area: Area = {
	restore: {
		'"user"': "keep",
		account: "keep",
		organization: "keep",
		member: "keep",
		// Nothing in the database says who signed out since.
		session: "clear",
		verification: "clear",
		'"oauthRefreshToken"': "clear",
		'"oauthAccessToken"': "clear",
		// A withdrawn yes, or a withdrawn invitation, must not return.
		'"oauthConsent"': "clear",
		invitation: "clear",
		// A used one stays used until it expires.
		'"oauthClientAssertion"': "keep",
	},
	// `sessions.ts` says it for the sessions and the tokens.
	expires: {
		// When a ban ends.
		'"user"': "keep",
		// Of another provider's tokens, not of the account.
		account: "keep",
		// The library deletes them itself, whenever it looks for one.
		verification: "keep",
		// The next one of its org deletes them (`invitations.ts`), so there are few. What came
		// of one is in the audit trail.
		invitation: "keep",
		// Nothing makes one: no app signs in with a key of its own.
		'"oauthClientAssertion"': "keep",
	},
	grants: {
		session: "SELECT, INSERT, UPDATE, DELETE",
		verification: "SELECT, INSERT, UPDATE, DELETE",
		'"oauthRefreshToken"': "SELECT, INSERT, UPDATE, DELETE",
		'"oauthAccessToken"': "SELECT, INSERT, UPDATE, DELETE",
		'"user"': "SELECT",
		// Deleted with whoever is deleted (`users.ts`), as a consent is.
		account: "SELECT, DELETE",
		organization: "SELECT",
		member: "SELECT",
		'"oauthConsent"': "SELECT, DELETE",
	},
	events: {
		"token.deny": { says: "An app was refused a token", to: "platform" },
	},
};

/** User-delegated scopes first, then the one machine scope. */
export const SCOPES = ["openid", "profile", "email", "apps:register"] as const;
export const COOKIES = "__Host-stellarc-auth";
export const SESSION_COOKIE = `${COOKIES}.session_token`;
const BASE = "/api/auth";
/** No longer access token is issued. Who reads a person's refuses a longer one:
 * this service, the Gateway and the server (`packages/core-auth`). An app's own
 * is not measured when it comes back here. */
export const MAX_TOKEN = 4096;
const SECURITY = {
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
};
const UNFRAMED = { "content-security-policy": "frame-ancestors 'none'" };
/** The only paths that reach Better Auth. Everything else is 404: no
 * sign-up, Better Auth's own sign-in (the issuer's page is `/v1/sign-in`),
 * session JWT (`/token`), client or resource CRUD, dynamic client
 * registration, organization or admin routes. */
const AUTH_ROUTES: Record<string, readonly string[]> = {
	"/.well-known/oauth-authorization-server": ["GET", "HEAD"],
	"/.well-known/openid-configuration": ["GET", "HEAD"],
	[`${BASE}/jwks`]: ["GET"],
	[`${BASE}/oauth2/authorize`]: ["GET"],
	[`${BASE}/oauth2/token`]: ["POST"],
	[`${BASE}/oauth2/userinfo`]: ["GET"],
	[`${BASE}/get-session`]: ["GET"],
};

/** Better Auth reads these from the environment. The issuer gives it its own
 * `secrets`, so that the first changes nothing. Whoever sets it believes that it
 * does, so it is refused. With the second, other origins could send its requests. */
export function assertNoOverrides() {
	for (const name of ["BETTER_AUTH_SECRETS", "BETTER_AUTH_TRUSTED_ORIGINS"])
		if (process.env[name])
			throw new Error(
				`${name} must not be set: it overrides Stellarc Auth's own`,
			);
}

export function stellarcIssuer(config: {
	origin: string;
	secrets: Secrets;
	database: BetterAuthOptions["database"];
	/** Audiences from the App registry; rows already in the database win. */
	resources: readonly string[];
	isPlatformOwner: (userId: string) => Promise<boolean>;
	/** An owner's issuer makes no key: when none signs, that is the answer. The
	 * migration, which provisions, and the service allow the library its last resort. */
	noNewKeys?: boolean;
	effectivePermissions: (
		userId: string,
		audience: string,
	) => Promise<OrgPermissions[]>;
	/** How long the session being created lasts, or null when there is to be none. Using it
	 * never extends it. */
	/** Test seam: runs where Better Auth writes the session of a sign-in. */
	sessionCreating?: () => Promise<void>;
	newSession?: (session: {
		userId: string;
		token: string;
	}) => Promise<number | null>;
	/** Which installation this is: `id` as it was at the start, `current` as the
	 * database has it now. Without it no access token is made or accepted: the
	 * owner's commands need none. */
	instance?: { id: string; current: () => Promise<string> };
	plugins?: BetterAuthPlugin[];
}) {
	const origin = config.origin;
	/** Every access token is for exactly one app. */
	const noApp = () =>
		new APIError("BAD_REQUEST", {
			error: "invalid_target",
			error_description: "name one app's audience as the resource",
		});
	/** Asked for every token: a database that was replaced since the start has
	 * another key and other people, and must not sign as the one before. */
	const signedAs = () => {
		if (!config.instance) throw new Error("No instance to sign for");
		return config.instance.current();
	};
	const privileged = async ({ user }: { user?: { id: string } | null }) =>
		!!user && (await config.isPlatformOwner(user.id));
	const auth = betterAuth({
		baseURL: origin,
		basePath: BASE,
		...config.secrets.library,
		database: config.database,
		// Sign-in only, through `/v1/sign-in`. Users come from the owner
		// bootstrap and from invitations; sign-up is refused here as well as by the allowlist.
		emailAndPassword: {
			enabled: true,
			disableSignUp: true,
			password: { hash: hashPassword, verify: verifyHash },
		},
		account: { accountLinking: { enabled: false } },
		session: {
			expiresIn: DEFAULTS.session,
			disableSessionRefresh: true,
			cookieCache: { enabled: false },
		},
		databaseHooks: {
			session: {
				create: {
					before: async (session) => {
						await config.sessionCreating?.();
						const seconds = config.newSession
							? await config.newSession({
									userId: session.userId,
									token: session.token,
								})
							: DEFAULTS.session;
						// Better Auth then makes none, and answers 401.
						if (seconds === null) return false;
						return {
							data: {
								...session,
								expiresAt: new Date(Date.now() + seconds * 1000),
							},
						};
					},
				},
			},
		},
		trustedOrigins: [origin],
		// Better Auth would turn its own on in production. It counts by
		// `x-forwarded-for`: without that header everyone shares 20 token
		// requests a minute, and whoever sets it has no limit. `places.ts` keeps
		// strangers from Apps; requests per address are the proxy's to limit.
		rateLimit: { enabled: false },
		advanced: {
			// `__Host-`: no other host under the same domain can plant this
			// cookie. Better Auth would put `__Secure-` in front of it, which
			// browsers do not protect that way, so Secure is set by hand.
			useSecureCookies: false,
			cookiePrefix: COOKIES,
			defaultCookieAttributes: { secure: true },
			disableCSRFCheck: false,
			disableOriginCheck: false,
		},
		logger: { disabled: true },
		telemetry: { enabled: false },
		plugins: [
			// The user ban and role model lives here. Every /admin route stays
			// behind the allowlist (404); a ban is enforced by the live decision, and by the database when a
			// session is made (`users.ts`, which writes it).
			admin(),
			jwt({
				// The only tokens are OAuth tokens; no session JWT on /get-session.
				disableSettingJwtHeader: true,
				jwt: { issuer: origin },
				jwks: JWKS,
				adapter: {
					getJwks,
					...(config.noNewKeys && {
						createJwk: async () => {
							throw new Error("This issuer makes no key");
						},
					}),
				},
			}),
			organization({ allowUserToCreateOrganization: false }),
			oauthProvider({
				// The issuer's sign-in page. Consent stays 404: provisioned
				// apps are first-party and skip it.
				loginPage: "/v1/sign-in",
				consentPage: "/v1/consent",
				scopes: [...SCOPES],
				resources: [...config.resources],
				enforcePerClientResources: true,
				allowDynamicClientRegistration: false,
				allowUnauthenticatedClientRegistration: false,
				// The provider takes the shorter of this and the audience's own
				// lifetime, which every app has. A user token for no app would
				// get this one, so none is issued.
				accessTokenExpiresIn: MAX_ACCESS_TOKEN_SECONDS,
				m2mAccessTokenExpiresIn: DEFAULTS.accessToken,
				idTokenExpiresIn: DEFAULTS.accessToken,
				clientPrivileges: privileged,
				resourcePrivileges: privileged,
				storeClientSecret: {
					hash: (clientSecret) =>
						Promise.resolve(config.secrets.hashClientSecret(clientSecret)),
				},
				// Which installation signs, in every access token, and the user's org
				// for the token's single app audience, if there is exactly one. Never
				// a list, which could be longer than a token may be (`MAX_TOKEN`),
				// nor a part of one, which would choose an org for them. What they may
				// do is the live decision's to say. ID token and userinfo stay the provider's
				// standard identity claims. Only an audience's own claims would go
				// over these, and the database refuses those (`instance.ts`).
				customAccessTokenClaims: async ({ user, resources }) => {
					if (!user) return { instance: await signedAs() };
					// Userinfo is the issuer's own, not an app.
					const [app, ...more] = (resources ?? []).filter(
						(resource) => !resource.startsWith(`${origin}/`),
					);
					if (!app || more.length) throw noApp();
					const held = await config.effectivePermissions(user.id, app);
					return {
						orgs: held.length === 1 ? [{ id: held[0].id }] : [],
						instance: await signedAs(),
					};
				},
				// The provider makes an opaque token when no app is named. One
				// for a user would outlive signing out.
				generateOpaqueAccessToken: () => {
					throw noApp();
				},
			}),
			...(config.plugins ?? []),
		],
	});

	async function handler(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.origin !== origin)
			return new Response("wrong origin", { status: 400, headers: SECURITY });
		if (!AUTH_ROUTES[url.pathname]?.includes(request.method))
			return new Response("not found", { status: 404, headers: SECURITY });
		if (
			url.pathname === `${BASE}/get-session` &&
			request.headers.get("sec-fetch-site") !== "same-origin"
		)
			return new Response("not same-origin", {
				status: 403,
				headers: SECURITY,
			});
		const authorizing = url.pathname === `${BASE}/oauth2/authorize`;
		// Only as a page: as a picture, a frame or a script's request, another
		// host under the same domain could use it with the person's session. A
		// redirect from any site, a reload and a restored tab are page loads too.
		// Each header counts only when sent: older browsers know neither. A page
		// loaded ahead, which nobody sees, is not one; the browser loads it again.
		const { headers } = request;
		if (
			authorizing &&
			(headers.has("sec-purpose") ||
				(headers.get("sec-fetch-dest") ?? "document") !== "document" ||
				(headers.get("sec-fetch-mode") ?? "navigate") !== "navigate")
		)
			return Response.json(
				{ error: "page_load_required" },
				{ status: 403, headers: { ...SECURITY, ...UNFRAMED } },
			);
		const response = await auth.handler(request);
		// Here, because more than our claims makes one long: a scope that is asked
		// for many times, for example. Told now, and not as a bad token later.
		if (url.pathname === `${BASE}/oauth2/token` && response.ok) {
			const { access_token } = (await response.clone().json()) as {
				access_token?: string;
			};
			if (access_token && access_token.length > MAX_TOKEN)
				return Response.json(
					{
						error: "invalid_request",
						error_description: `the access token would be longer than ${MAX_TOKEN} characters`,
					},
					{ status: 400, headers: SECURITY },
				);
		}
		// Both documents say which installation answers. Not for HEAD, which has no
		// body. The provider sends neither a length nor a tag of the shorter one.
		const document =
			url.pathname.startsWith("/.well-known/") && response.ok && response.body;
		const secured = new Response(
			document
				? JSON.stringify({
						...((await response.json()) as object),
						stellarc_instance: config.instance?.id,
					})
				: response.body,
			response,
		);
		for (const [key, value] of Object.entries({
			...SECURITY,
			...(authorizing ? UNFRAMED : {}),
		}))
			secured.headers.set(key, value);
		return secured;
	}

	// Verified against the published JWKS, fetched through our own handler:
	// what a resource server sees, without a network hop. Read again after 5
	// seconds, so that a replaced key ends, and for a key that it does not know, so
	// that a new one is good at once. Whoever asks meanwhile shares that read.
	// Freshness counts from the start of the read, not its end: jose stamps the
	// latter, so a read the database held for a while would be good for longer
	// than five seconds after a replacement. One that took more than a second is
	// thrown away, not published; the next read starts over.
	const published = createRemoteJWKSet(new URL(`${BASE}/jwks`, origin), {
		cacheMaxAge: 5_000,
		cooldownDuration: 0,
		[customFetch]: async (input, init) => {
			const began = Date.now();
			const answer = await handler(new Request(input, init));
			if (Date.now() - began > 1_000)
				throw new Error("The keys took too long to read: not published");
			return answer;
		},
	});
	/** The key a token names. When the keys can't be read, nobody can say that the
	 * token is bad: a 503, or an app would throw a good one away. */
	const keys = (...asked: Parameters<typeof published>) =>
		published(...asked).catch((error: unknown) => {
			throw error instanceof errors.JWKSNoMatchingKey ||
				error instanceof errors.JWKSMultipleMatchingKeys
				? error
				: new Refused(503, "unavailable");
		});
	/** Signature, issuer, installation, expiry and algorithm only. `azp`,
	 * audience, session and user state are the caller's to check. The
	 * installation is the one from the start: anyone can make this run, so it
	 * asks the database nothing but the keys. Throws a `Refused` when it cannot. */
	async function verifyAccessToken(token: string) {
		const { payload } = await jwtVerify(token, keys, {
			issuer: origin,
			algorithms: [JWKS.keyPairConfig.alg],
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
				"instance",
			],
		});
		if (payload.instance !== config.instance?.id)
			throw new Error("A token of another installation");
		return payload;
	}

	/** The session a request's cookie names, when this issuer signed it. The
	 * session may have ended: this decides whose place a request takes, without
	 * asking the database, and nothing else. Only what looks like a session's
	 * token: the provider signs every visitor's authorize request with the same
	 * secret, and that must not pass for one. */
	async function signedSession(request: Request) {
		const sent = request.headers
			.get("cookie")
			?.split("; ")
			.find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))
			?.slice(SESSION_COOKIE.length + 1);
		if (!sent) return undefined;
		try {
			const value = decodeURIComponent(sent);
			const dot = value.lastIndexOf(".");
			const token = value.slice(0, Math.max(dot, 0));
			const signature = await makeSignature(token, config.secrets.signing);
			return /^[A-Za-z0-9]{32}$/.test(token) &&
				constantTimeEqual(value.slice(dot + 1), signature)
				? token
				: undefined;
		} catch {
			return undefined;
		}
	}

	return { auth, handler, verifyAccessToken, signedSession };
}
