import { createHash } from "node:crypto";
import { Context, Layer } from "effect";
import {
	type BrowserSession,
	claimedSubject,
	issuerTokens,
	type PrincipalPage,
	type PrincipalQuestion,
} from "../../core-auth/src/issuer-tokens";
import type { Denied } from "../../core-auth/src/store";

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

/** Who is in an org, for whoever sends a request. That the issuer answers says
 * that they are in it, so there is no `authorize` before this. What needs no
 * question is refused at once. */
export type Principals = (headers: Readonly<Record<string, string>>) =>
	| AuthzRefusal
	| {
			/** Whose request it says it is. A token's is true once `ask` answered. */
			readonly principal: string;
			readonly ask: (
				org: string,
				question: PrincipalQuestion,
				signal?: AbortSignal,
			) => Promise<PrincipalPage | AuthzRefusal | "invalid_cursor">;
	  };

export class Authz extends Context.Service<
	Authz,
	{
		readonly authorize: Authorize;
		readonly principals: Principals;
		/** The `/auth` routes, when browsers can sign in here. */
		readonly signIn?: (request: Request) => Promise<Response>;
	}
>()("stellarc/Authz") {}

/** No issuer configured: every domain request is refused. No token or
 * environment switch can enable the test principal in production. */
const noIssuer = (headers: Readonly<Record<string, string>>): AuthzRefusal =>
	headers.authorization ? "forbidden" : "unauthenticated";
export const AuthzLive = Layer.succeed(Authz, {
	authorize: (_org, headers) => noIssuer(headers),
	principals: noIssuer,
});

const refusalOf = ({ status }: Denied): AuthzRefusal =>
	status === 401
		? "unauthenticated"
		: status === 503
			? "unavailable"
			: "forbidden";

/** The kernel as one of Stellarc Auth's Apps. The org is always the one in the
 * request's path, and the issuer's org id is the kernel's: compared as is, with
 * no mapping. Every call asks for the live decision (see `issuerTokens` for how
 * long an answer is reused), and nothing is stored about the person. */
export const authzIssuer = (
	issuer: Pick<
		ReturnType<typeof issuerTokens>,
		"admit" | "admitSession" | "ending" | "principals"
	>,
	browser?: {
		readonly held: (
			headers: Readonly<Record<string, string>>,
			changes: boolean,
		) => BrowserSession | AuthzRefusal | undefined;
		readonly handle: (request: Request) => Promise<Response>;
	},
) => {
	/** The credential that a request came with. */
	const carried = (
		headers: Readonly<Record<string, string>>,
		changes: boolean,
	) => {
		const session = browser?.held(headers, changes);
		if (typeof session === "string") return session;
		const token = /^Bearer +(\S+)$/i.exec(headers.authorization ?? "")?.[1];
		if (session) return { session };
		return token ? { token } : "unauthenticated";
	};
	return Layer.succeed(Authz, {
		signIn: browser?.handle,
		principals: (headers) => {
			// It changes nothing, and is a POST: only this origin's pages may send it.
			const by = carried(headers, true);
			if (typeof by === "string") return by;
			return {
				principal: by.session?.subject ?? claimedSubject(by.token ?? "") ?? "",
				ask: (org, question, signal) =>
					issuer
						.principals(
							by.session ?? { token: by.token ?? "" },
							org,
							question,
							signal,
						)
						.catch((denied: Denied) =>
							denied.reason === "invalid_cursor"
								? denied.reason
								: refusalOf(denied),
						),
			};
		},
		authorize: async (org, headers, permission, signal) => {
			const by = carried(headers, !permission.endsWith(":read"));
			if (typeof by === "string") return by;
			const { session, token } = by;
			// Taken before asking, so no sign-out falls in between.
			const ended = session && issuer.ending(session.key);
			const person = session
				? await issuer.admitSession(session, org, signal)
				: await issuer.admit(token ?? "", org, signal);
			if (person.failure) return refusalOf(person.failure);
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
};
