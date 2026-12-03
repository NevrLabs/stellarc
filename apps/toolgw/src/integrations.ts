import { createHash } from "node:crypto";
import type { OperationPlan } from "./openapi-operation";

// Checked-in, reviewed definitions are the only dispatch inputs. Discovery
// providers may propose entries but never write or activate this registry.
const resendDomains = {
	name: "resend_list_domains",
	plan: Object.freeze({
		revision: "resend-domains-v1",
		endpoint: "https://api.resend.com",
		method: "GET",
		pathTemplate: "/domains",
		credential: Object.freeze({ handle: "resend", header: "authorization" }),
		effectClass: "none",
	} satisfies OperationPlan),
} as const;

export function configuredIntegration(env: Record<string, string | undefined>) {
	const org = env.GATEWAY_RESEND_ORG;
	const connection = env.GATEWAY_RESEND_CONNECTION;
	const secret = env.GATEWAY_RESEND_SECRET;
	if (org === undefined && connection === undefined && secret === undefined)
		return undefined;
	if (
		!org ||
		!/^[a-z0-9-]{1,64}$/.test(org) ||
		!connection ||
		!/^[a-z0-9-]{1,64}$/.test(connection) ||
		!secret ||
		!/^[\x21-\x7e]{1,4096}$/.test(secret)
	) {
		throw new Error("Invalid Resend integration configuration");
	}
	const binding = createHash("sha256")
		.update(
			JSON.stringify([org, connection, resendDomains.name, resendDomains.plan]),
		)
		.digest("hex");
	return Object.freeze({
		...resendDomains,
		org,
		scope: `mcp:${resendDomains.plan.revision}:${binding}`,
		resolveCredential: async (handle: string) =>
			handle === resendDomains.plan.credential.handle ? `Bearer ${secret}` : "",
	});
}
