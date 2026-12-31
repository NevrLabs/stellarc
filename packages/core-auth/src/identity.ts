/** An id as Stellarc Auth makes them, for organizations, people, agents and clients.
 * Matched whole and compared byte for byte: two that differ only in case are two. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The one rule for an organization's id, wherever one is sent or configured. */
export const ORG_ID = ID;

const KINDS = ["user", "agent", "service", "client", "node", "system"] as const;
export type ActorKind = (typeof KINDS)[number];

/** How every store writes who did something: `user:<id>`. It is kept, so what
 * could be read back as somebody else is refused. It throws, so it is for writing
 * down who did something, not for naming whoever is being refused: SQL can have
 * written any id, and a refusal has to be recorded all the same. */
export function actorRef(kind: ActorKind, id: string): string {
	if (!KINDS.includes(kind) || !ID.test(id)) throw new Error("Not an actor");
	return `${kind}:${id}`;
}

/** Who that is, or nothing for any other text, such as `anonymous`. */
export function parseActorRef(
	ref: string,
): { kind: ActorKind; id: string } | undefined {
	const [name, id = "", ...more] = ref.split(":");
	const kind = KINDS.find((one) => one === name);
	return kind && !more.length && ID.test(id) ? { kind, id } : undefined;
}
