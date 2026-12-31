import { createHash } from "node:crypto";
import { Context, Layer } from "effect";
import {
	type BrowserSession,
	issuerTokens,
} from "../../core-auth/src/issuer-tokens";

export type AuthzRefusal = "unauthenticated" | "forbidden" | "unavailable";
/** The issuer with the kernel's limits (ADR 0021 §5). The Gateway keeps its own. */
export const kernelIssuer = (
	config: Parameters<typeof issuerTokens>[0],
	request?: Parameters<typeof issuerTokens>[1],
	options?: Parameters<typeof issuerTokens>[2],
) =>
	issuerTokens(config, request, {
		limits: { atOnce: 8, queued: 64, perPerson: 2 },
		...options,
	});

/** `principal` is the person the issuer vouched for: its `sub`. `signIn` names
 * the sign-in it came with, and is no credential. `ended` aborts when a browser
 * signs out, so that a waiting read stops. */
export type AuthzResult =
	| "ok"
	| AuthzRefusal
	| {
			readonly principal: string;
			readonly signIn: string;
			readonly ended?: AbortSignal;
	  };

/** The kernel's App id at the issuer, and what it asks for there
 * (`kernel:tickets:read`). Each route names the one it needs, and a write never
 * names a `:read` one: from a browser only the others have their `Origin`
 * checked. */
export const KERNEL_APP = "kernel";
export type KernelPermission = "shape:read" | "tickets:read" | "tickets:write";
export type Authorize = (
	org: string,
	headers: Readonly<Record<string, string>>,
	permission: KernelPermission,
	signal?: AbortSignal,
) => AuthzResult | Promise<AuthzResult>;

export class Authz extends Context.Service<
	Authz,
	{
		readonly authorize: Authorize;
		/** The `/auth` routes, when browsers can sign in here. */
		readonly signIn?: (request: Request) => Promise<Response>;
	}
>()("stellarc/Authz") {}

/** No issuer configured: every domain request is refused. No token or
 * environment switch can enable the test principal in production. */
export const AuthzLive = Layer.succeed(Authz, {
	authorize: (_org, headers) =>
		headers.authorization ? "forbidden" : "unauthenticated",
});

/** The kernel as one of Stellarc Auth's Apps. The org is always the one in the
 * request's path, and the issuer's org id is the kernel's: compared as is, with
 * no mapping. Every call asks for the live decision (see `issuerTokens` for how
 * long an answer is reused), and nothing is stored about the person. */
export const authzIssuer = (
	issuer: Pick<
		ReturnType<typeof issuerTokens>,
		"admit" | "admitSession" | "ending"
	>,
	browser?: {
		readonly held: (
			headers: Readonly<Record<string, string>>,
			changes: boolean,
		) => BrowserSession | AuthzRefusal | undefined;
		readonly handle: (request: Request) => Promise<Response>;
	},
) =>
	Layer.succeed(Authz, {
		signIn: browser?.handle,
		authorize: async (org, headers, permission, signal) => {
			const session = browser?.held(headers, !permission.endsWith(":read"));
			if (typeof session === "string") return session;
			const token = /^Bearer +(\S+)$/i.exec(headers.authorization ?? "")?.[1];
			if (!session && !token) return "unauthenticated";
			// Taken before asking, so no sign-out falls in between.
			const ended = session && issuer.ending(session.key);
			const person = session
				? await issuer.admitSession(session, org, signal)
				: await issuer.admit(token ?? "", org, signal);
			if (person.failure)
				return person.failure.status === 401
					? "unauthenticated"
					: person.failure.status === 503
						? "unavailable"
						: "forbidden";
			return person.permissions.includes(permission)
				? {
						principal: person.subject,
						signIn: createHash("sha256")
							.update(session ? `key ${session.key}` : `sid ${person.sid}`)
							.digest("base64url"),
						...(ended ? { ended } : {}),
					}
				: "forbidden";
		},
	});
