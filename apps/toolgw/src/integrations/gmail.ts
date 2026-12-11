import { z } from "zod";
import type { Integration } from "../integration-types";

// Gmail for one agent-owned mailbox (S6). No operation input names an
// account, connection, credential or mailbox: the mailbox is the caller's
// own connection, resolved server-side from the authenticated subject.
// `send` takes typed fields. They are what the approval freezes and digests;
// the gateway builds the MIME from them at dispatch (gmail-mime.ts), with the
// caller's own mailbox as `From`. There is no permanent-delete operation:
// trash is reversible.
const address = z.string().min(3).max(320);
const messageId = z.string().min(1).max(128);
const sendInput = z.strictObject({
	to: z.array(address).min(1).max(20),
	cc: z.array(address).max(20).optional(),
	bcc: z.array(address).max(20).optional(),
	subject: z.string().max(200),
	text: z.string().min(1).max(3000),
});
const messageInput = z.strictObject({ id: messageId });
const messageOutput = z.strictObject({ id: messageId });

export const gmail: Integration = {
	id: "gmail",
	revision: "2026-12-11.1",
	transport: {
		kind: "api",
		endpoint: { mode: "fixed", origin: "https://gmail.googleapis.com" },
	},
	operations: [
		{
			kind: "api",
			name: "listMessages",
			title: "List messages",
			description:
				"List the ids of the most recent messages in the connected mailbox.",
			effectClass: "none",
			method: "GET",
			pathTemplate: "/gmail/v1/users/me/messages",
			path: {},
			query: { maxResults: { maxChars: 2 } },
			inputSchema: z.strictObject({
				maxResults: z.number().min(1).max(20).optional(),
			}),
			outputSchema: z.strictObject({
				messages: z.array(z.strictObject({ id: messageId })).max(20),
			}),
			transformInput: (input) => ({ query: input }),
			transformResponse: (result) => {
				const messages = (result as { messages?: unknown } | null | undefined)
					?.messages;
				if (!Array.isArray(messages)) return { messages: [] };
				return {
					messages: messages.map((message) => ({
						id: (message as { id?: unknown } | null | undefined)?.id,
					})),
				};
			},
		},
		{
			kind: "api",
			name: "send",
			title: "Send email",
			description:
				"Send one plain-text email from the connected mailbox to the given recipients. Needs approval; the sender is always the connected mailbox. No attachments and no HTML.",
			effectClass: "irreversible",
			method: "POST",
			pathTemplate: "/gmail/v1/users/me/messages/send",
			path: {},
			query: {},
			body: sendInput,
			inputSchema: sendInput,
			outputSchema: messageOutput,
			transformInput: (input) => ({ body: input }),
			transformResponse: (result) => ({
				id: (result as { id?: unknown } | null | undefined)?.id,
			}),
		},
		{
			kind: "api",
			name: "trash",
			title: "Move message to trash",
			description:
				"Move one message to the trash (reversible with untrash). Needs approval.",
			effectClass: "reversible",
			method: "POST",
			pathTemplate: "/gmail/v1/users/me/messages/{id}/trash",
			path: { id: { required: true, maxChars: 128 } },
			query: {},
			inputSchema: messageInput,
			outputSchema: messageOutput,
			transformInput: (input) => ({ path: input }),
			transformResponse: (result) => ({
				id: (result as { id?: unknown } | null | undefined)?.id,
			}),
		},
		{
			kind: "api",
			name: "untrash",
			title: "Restore message from trash",
			description: "Restore one message from the trash. Needs approval.",
			effectClass: "reversible",
			method: "POST",
			pathTemplate: "/gmail/v1/users/me/messages/{id}/untrash",
			path: { id: { required: true, maxChars: 128 } },
			query: {},
			inputSchema: messageInput,
			outputSchema: messageOutput,
			transformInput: (input) => ({ path: input }),
			transformResponse: (result) => ({
				id: (result as { id?: unknown } | null | undefined)?.id,
			}),
		},
	],
};
