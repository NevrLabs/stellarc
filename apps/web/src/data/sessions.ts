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

/** Done for now. A new message brings it back. */
export function settleSession(id: string) {
	sessionsCollection.update(id, (s) => {
		s.settledAt = Date.now();
		s.snoozedUntil = undefined;
		s.snoozedAt = undefined;
	});
}

export function snoozeSession(id: string, until: number) {
	sessionsCollection.update(id, (s) => {
		s.snoozedUntil = until;
		s.snoozedAt = Date.now();
	});
}

/** Back to Active, whether it was settled or snoozed. */
export function reopenSession(id: string) {
	sessionsCollection.update(id, (s) => {
		s.settledAt = undefined;
		s.snoozedUntil = undefined;
		s.snoozedAt = undefined;
	});
}

export function reply(id: string, text: string) {
	reopenSession(id);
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
