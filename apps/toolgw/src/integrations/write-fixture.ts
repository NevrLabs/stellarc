import { z } from "zod";
import type { Integration } from "../integration-types";

// Non-production approval fixture: one irreversible write, so the approval
// path can be proved end to end before any real provider write is onboarded.
// The destination is a server-configured sink, never a production endpoint.
const note = z.string().min(1).max(64);

export const writeFixture: Integration = {
	id: "write_fixture",
	revision: "2026-12-09.1",
	transport: { kind: "api", endpoint: { mode: "nonproduction-fixture" } },
	operations: [
		{
			kind: "api",
			name: "create",
			title: "Create fixture record",
			description:
				"Non-production fixture write: sends one note to the configured test sink after a human approves it.",
			effectClass: "irreversible",
			method: "POST",
			pathTemplate: "/sink",
			path: {},
			query: {},
			body: z.strictObject({ note }),
			inputSchema: z.strictObject({ note }),
			outputSchema: z.strictObject({ accepted: z.literal(true) }),
			transformInput: (input) => ({ body: input }),
		},
	],
};
