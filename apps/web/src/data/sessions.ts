/*
 * Session actions. They change the local collection only: nothing here reaches
 * an agent until NEVR-434 connects the collection to the server.
 */
import { sessionsCollection } from "@/data/collections";
import type { Session } from "@/fixtures/sessions";

export interface Assignment {
	agentId: string;
	actsAs: string;
}

const messageId = () =>
	`m-${crypto.getRandomValues(new Uint32Array(2)).join("")}`;

export function startSession(
	text: string,
	by: Assignment,
	about?: Session["about"],
) {
	const at = Date.now();
	const id = `s-${at}`;
	sessionsCollection.insert({
		id,
		title: text.split("\n")[0],
		...by,
		status: "idle",
		at,
		when: "now",
		about,
		messages: [{ id: messageId(), from: "user", text }],
	});
	return id;
}

export function reply(id: string, text: string) {
	sessionsCollection.update(id, (s) => {
		s.messages.push({ id: messageId(), from: "user", text });
	});
}

export function answerApproval(id: string, allow: boolean) {
	sessionsCollection.update(id, (s) => {
		// The first answer stands; a second click changes nothing.
		if (!s.approval) return;
		s.messages.push({
			id: messageId(),
			from: "work",
			label: allow
				? "You allowed the command. It did not run."
				: "You declined the command",
			steps: [s.approval],
		});
		s.approval = undefined;
		s.status = "idle";
	});
}
