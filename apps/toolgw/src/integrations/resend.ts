import { z } from "zod";
import type { Integration } from "../integration-types";

const inputSchema = z.strictObject({});
const outputSchema = z.strictObject({
	domains: z
		.array(
			z.strictObject({
				id: z.string().max(128),
				name: z.string().max(253),
			}),
		)
		.max(100),
});

export const resend: Integration = {
	id: "resend",
	revision: "2026-12-08.1",
	transport: {
		kind: "api",
		endpoint: { mode: "fixed", origin: "https://api.resend.com" },
	},
	operations: [
		{
			kind: "api",
			name: "listDomains",
			title: "List domains",
			description: "List the Resend account's domains as id/name pairs.",
			effectClass: "none",
			method: "GET",
			pathTemplate: "/domains",
			path: {},
			query: {},
			inputSchema,
			outputSchema,
			transformInput: () => ({}),
			transformResponse: (result) => {
				const data = (result as { data?: unknown } | null | undefined)?.data;
				if (!Array.isArray(data)) return { domains: data };
				return {
					domains: data.map((domain) => {
						const record =
							typeof domain === "object" && domain !== null
								? (domain as { id?: unknown; name?: unknown })
								: undefined;
						return { id: record?.id, name: record?.name };
					}),
				};
			},
		},
	],
};
