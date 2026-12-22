import { createHmac } from "node:crypto";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { admin, jwt, organization } from "better-auth/plugins";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth/types";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { OrgPermissions } from "./apps";

/** Lifetimes in seconds. Fixed: nothing slides. */
export const SESSION_SECONDS = 8 * 60 * 60;
export const ACCESS_TOKEN_SECONDS = 300;
/** User-delegated scopes first, then the one machine scope. */
export const SCOPES = ["openid", "profile", "email", "apps:register"] as const;
const BASE = "/api/auth";
const SIGNING_ALG = "EdDSA" as const;
const SECURITY = {
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
};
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

/** Client secrets are stored HMAC-keyed with the issuer secret, through the
 * provider's documented `storeClientSecret.hash` seam. */
export const hashClientSecret = (secret: string, clientSecret: string) =>
	createHmac("sha256", secret)
		.update("stellarc-auth client secret: ")
		.update(clientSecret)
		.digest("base64url");

export function stellarcIssuer(config: {
	origin: string;
	secret: string;
	database: BetterAuthOptions["database"];
	/** Audiences from the App registry; rows already in the database win. */
	resources: readonly string[];
	isPlatformOwner: (userId: string) => Promise<boolean>;
	effectivePermissions: (
		userId: string,
		audience: string,
	) => Promise<OrgPermissions[]>;
	plugins?: BetterAuthPlugin[];
}) {
	const origin = config.origin;
	const privileged = async ({ user }: { user?: { id: string } | null }) =>
		!!user && (await config.isPlatformOwner(user.id));
	const auth = betterAuth({
		baseURL: origin,
		basePath: BASE,
		secret: config.secret,
		database: config.database,
		// Sign-in only, through `/v1/sign-in`. Users come from the owner
		// bootstrap; sign-up is refused here as well as by the allowlist.
		emailAndPassword: { enabled: true, disableSignUp: true },
		account: { accountLinking: { enabled: false } },
		session: {
			expiresIn: SESSION_SECONDS,
			disableSessionRefresh: true,
			cookieCache: { enabled: false },
		},
		trustedOrigins: [origin],
		advanced: {
			useSecureCookies: true,
			cookiePrefix: "stellarc-auth",
			disableCSRFCheck: false,
			disableOriginCheck: false,
		},
		logger: { disabled: true },
		telemetry: { enabled: false },
		plugins: [
			// The user ban and role model lives here. Every /admin route stays
			// behind the allowlist (404); a ban is enforced by the live decision.
			admin(),
			jwt({
				// The only tokens are OAuth tokens; no session JWT on /get-session.
				disableSettingJwtHeader: true,
				jwt: { issuer: origin },
				jwks: { keyPairConfig: { alg: SIGNING_ALG, crv: "Ed25519" } },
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
				accessTokenExpiresIn: ACCESS_TOKEN_SECONDS,
				m2mAccessTokenExpiresIn: ACCESS_TOKEN_SECONDS,
				idTokenExpiresIn: ACCESS_TOKEN_SECONDS,
				clientPrivileges: privileged,
				resourcePrivileges: privileged,
				storeClientSecret: {
					hash: (clientSecret) =>
						Promise.resolve(hashClientSecret(config.secret, clientSecret)),
				},
				// Permissions only, for the token's single app audience. Machine
				// tokens carry no user and so no permissions. ID token and
				// userinfo stay the provider's standard identity claims.
				customAccessTokenClaims: async ({ user, resources }) =>
					user && resources?.length === 1
						? { orgs: await config.effectivePermissions(user.id, resources[0]) }
						: {},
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
		const response = await auth.handler(request);
		const secured = new Response(response.body, response);
		for (const [key, value] of Object.entries(SECURITY))
			secured.headers.set(key, value);
		return secured;
	}

	// Verified against the published JWKS, fetched through our own handler:
	// what a resource server sees, without a network hop.
	const keys = createRemoteJWKSet(new URL(`${BASE}/jwks`, origin), {
		[customFetch]: (input, init) => handler(new Request(input, init)),
	});
	/** Signature, issuer, expiry and algorithm only. `azp`, audience, session
	 * and user state are the caller's to check. */
	async function verifyAccessToken(token: string) {
		const { payload } = await jwtVerify(token, keys, {
			issuer: origin,
			algorithms: [SIGNING_ALG],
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
		});
		return payload;
	}

	return { auth, handler, verifyAccessToken };
}
