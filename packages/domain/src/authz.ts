import { Context, Layer } from "effect";
import type { issuerTokens } from "../../core-auth/src/issuer-tokens";

export type AuthzRefusal = "unauthenticated" | "forbidden" | "unavailable";
/** `principal` is the person the issuer vouched for: its `sub`. */
export type AuthzResult = "ok" | AuthzRefusal | { readonly principal: string };
export class Authz extends Context.Service<
	Authz,
	{
		readonly authorize: (
			org: string,
			headers: Readonly<Record<string, string>>,
			signal?: AbortSignal,
		) => AuthzResult | Promise<AuthzResult>;
	}
>()("stellarc/Authz") {}

/** No issuer configured: every domain request is refused. No token or
 * environment switch can enable the test principal in production. */
export const AuthzLive = Layer.succeed(Authz, {
	authorize: (_org, headers) =>
		headers.authorization ? "forbidden" : "unauthenticated",
});

/** The kernel's App id at the issuer, and the one permission its foundation
 * read needs there (`kernel:shape:read`).
 * ponytail: one route, one permission. Take the permission as an argument when
 * a second route is authorized here; never let a write reuse this one. */
export const KERNEL_APP = "kernel";
const SHAPE_READ = "shape:read";

/** The kernel as one of Stellarc Auth's Apps. The org is always the one in the
 * request's path, and the issuer's org id is the kernel's: compared as is, with
 * no mapping. Every call asks for the live decision (see `issuerTokens` for how
 * long an answer is reused), and nothing is stored about the person. */
export const authzIssuer = (
	issuer: Pick<ReturnType<typeof issuerTokens>, "admit">,
) =>
	Layer.succeed(Authz, {
		authorize: async (org, headers, signal) => {
			const token = /^Bearer +(\S+)$/i.exec(headers.authorization ?? "")?.[1];
			if (!token) return "unauthenticated";
			const person = await issuer.admit(token, org, signal);
			if (person.failure)
				return person.failure.status === 401
					? "unauthenticated"
					: person.failure.status === 503
						? "unavailable"
						: "forbidden";
			return person.permissions.includes(SHAPE_READ)
				? { principal: person.subject }
				: "forbidden";
		},
	});
