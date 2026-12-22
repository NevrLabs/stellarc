import { z } from "zod";
import type { Integration } from "../integration-types";

// Checked-in fixture mirror of the first Vantage MCP operation. The upstream
// tool digest pins exactly name, input schema, output schema and annotations.
export const vantage: Integration = {
	id: "vantage",
	revision: "2026-12-10.1",
	transport: { kind: "mcp", transport: "streamable-http" },
	operations: [
		{
			kind: "mcp",
			name: "search",
			title: "Search inventory",
			description:
				"Search the Vantage inventory as id/name pairs using a bounded query.",
			effectClass: "none",
			upstreamTool: "search",
			upstreamToolDigest:
				"71a114592fb61eb5d1fef35e76715cebc36f96441e75433bfeac09edb3bc1eb9",
			inputSchema: z.strictObject({
				query: z.string().min(1).max(256),
			}),
			outputSchema: z.strictObject({
				results: z
					.array(
						z.strictObject({
							id: z.string().max(128),
							name: z.string().max(256),
						}),
					)
					.max(100),
			}),
			transformResponse: (result) =>
				(result as { structuredContent?: unknown } | null | undefined)
					?.structuredContent,
		},
	],
};
