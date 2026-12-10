import { z } from "zod";
import type { Integration } from "../integration-types";

const queryScalar = z.union([z.string().max(2048), z.number(), z.boolean()]);
const queryValue = z.union([queryScalar, z.array(queryScalar).max(32)]);
const inputSchema = z.strictObject({
	method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
	path: z.string().min(1).max(2048),
	query: z.record(z.string(), queryValue).optional(),
	body: z.unknown().optional(),
});
const outputSchema = z.strictObject({
	success: z.boolean(),
	result: z.unknown(),
	errors: z.array(z.unknown()).max(64),
	messages: z.array(z.unknown()).max(64),
});

// One generic Cloudflare API operation. The account id is an identifier, not
// a secret; pinning it here means changing the permitted account repins the
// definition and revokes previously granted operation scopes.
// PR484-R1-3 recorded decision: the request digest and definitionRevision pin
// the DEFINITION DATA below; the shared path-allowlist IMPLEMENTATION in
// openapi-operation.ts is module code covered by the code digest, not by this
// revision. Widening the allowlist implementation therefore does NOT repin —
// any widening must go through a definition change here (or a new revision).
// The approval projection shows `method` and `path` (the decision), and
// redacts query/body values and caller-chosen keys (PR484-R1-1).
export const cloudflareProjection = {
	projectionKeys: ["method", "path", "query", "body"],
	projectionShow: ["method", "path"],
} as const;
export const cloudflare: Integration = {
	id: "cloudflare",
	revision: "2026-12-10.1",
	transport: {
		kind: "api",
		endpoint: { mode: "fixed", origin: "https://api.cloudflare.com" },
	},
	operations: [
		{
			kind: "api-request",
			name: "request",
			title: "Cloudflare API request",
			description:
				"Make one allowlisted account-, zone- or token-verification request against the Cloudflare API. GET and HEAD are reads; every other method needs approval.",
			effectClass: "irreversible",
			basePath: "/client/v4",
			methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
			accountIds: ["9cae505bcadb074e6c33f86ec946a261"],
			inputSchema,
			outputSchema,
			transformInput: (input) => input,
			transformResponse: (result) => {
				const record =
					typeof result === "object" && result !== null
						? (result as {
								success?: unknown;
								result?: unknown;
								errors?: unknown;
								messages?: unknown;
							})
						: undefined;
				return {
					success: record?.success,
					result: record?.result,
					errors: record?.errors,
					messages: record?.messages,
				};
			},
			approval: (input) => {
				const method = (input as { method?: unknown }).method;
				// PR484-R1-6: the integration guard (R5 member allowlist)
				// forbids helper calls like .includes here, so the read-method
				// comparison is local. Keep in sync with openapi-operation's
				// `readMethods` and tool-surface's approvalFloor.
				return method === "GET" || method === "HEAD" ? undefined : "ask";
			},
		},
	],
};
