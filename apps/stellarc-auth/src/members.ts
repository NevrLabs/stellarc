import { Effect } from "effect";
import {
	type Area,
	existingOrg,
	isBanned,
	json,
	Refused,
	ROLE,
	requireOrgAdmin,
	requireOrgReader,
	roles,
	type Who,
} from "./area";
import { audit } from "./audit";
import { known, matches, page, searched } from "./conventions";
import { assertIndex, managed, SNAPSHOT, type Sql } from "./db";
import { actingMember } from "./orgs";
import { undefinedRoles } from "./roles";

/** Only an owner gives or takes these, or changes whoever holds one: each lets
 * somebody run the organization, or look into all of it. */
const OWNERS_ONLY: readonly string[] = ["owner", "admin", "auditor"];
/** The most names that one person holds, and that one list of a change has. */
const MAX_HELD = 50;

/** Who is in an organization, and which roles each of them holds there. */
export const area: Area = {
	// The table is Better Auth's (`issuer.ts`).
	restore: {},
	// Whoever comes in does so by an invitation (`invitations.ts`).
	grants: { member: "UPDATE (role), DELETE" },
	events: {
		"member.roles": { says: "A member was given roles, or lost some" },
		"member.remove": { says: "A member was removed from an organization" },
		"member.leave": { says: "A member left an organization" },
	},
	// Two rows for one person would be two answers to what they hold.
	assertReady: (sql) =>
		assertIndex(
			sql,
			"members",
			'CREATE UNIQUE INDEX member_organization_user ON public.member USING btree ("organizationId", "userId")',
		),
	// No route says in `about` which person: a path holds what somebody typed, and
	// whoever is refused must not write it into the trail. A row about a person who
	// is a member names them, because then it is an id.
	routes: ({ apps }) => [
		{
			method: "GET",
			path: "/v1/orgs/:org/members",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ who, params, query }) =>
				json(await apps.listMembers(who, params.org, query)),
		},
		{
			method: "PATCH",
			path: "/v1/orgs/:org/members/:user/roles",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ who, params, body }) =>
				json(
					await apps.changeRoles(who, params.org, params.user, await body()),
				),
		},
		{
			method: "DELETE",
			path: "/v1/orgs/:org/members/:user",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ who, params }) =>
				json(await apps.removeMember(who, params.org, params.user)),
		},
		{
			method: "POST",
			path: "/v1/orgs/:org/leave",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ who, params }) =>
				json(await apps.leaveOrg(who, params.org)),
		},
	],
};

/** Someone who is a member, as a change to them needs it. */
type Member = {
	/** What they hold: each name once, sorted. */
	held: readonly string[];
	banned: boolean;
	/** Whether the org has an owner beside them who can sign in. Only asked when
	 * they are one themselves. */
	anotherOwner: boolean;
};

/** An org that has an owner who is not banned keeps one. An org without one is
 * not stuck: only a change that takes the last one is refused. */
function keepAnOwner(
	{ held, banned, anotherOwner }: Member,
	next: readonly string[],
) {
	if (
		held.includes("owner") &&
		!next.includes("owner") &&
		!banned &&
		!anotherOwner
	)
		throw new Refused(409, "last_owner");
}

/** Who may change which roles of whom. Every change of `member.role` asks this,
 * under the org's lock, and writes what it returns. Leaving is not asked here:
 * for that `keepAnOwner` is all there is to say. */
export function mayChangeRoles(
	change: Member & {
		/** What the caller holds in the same org. */
		actor: readonly string[];
		/** Whether they change themselves. */
		self: boolean;
		add: readonly string[];
		remove: readonly string[];
		/** Those of `add` that the org does not have. */
		unknown: readonly string[];
	},
): readonly string[] {
	const { actor, self, held, banned, add, remove, unknown } = change;
	// 1. An owner or admin of this org, and nobody else.
	requireOrgAdmin(actor);
	// 2. What only owners give, take or touch. Everybody may drop their own.
	if (
		!self &&
		!actor.includes("owner") &&
		[...held, ...add, ...remove].some((role) => OWNERS_ONLY.includes(role))
	)
		throw new Refused(403, "org_owner_required");
	// 3. Nobody gives themselves anything, owners included.
	if (self && add.length) throw new Refused(403, "own_role");
	const gained = add.filter((role) => !held.includes(role));
	const kept = held.filter((role) => !remove.includes(role));
	const next = [...kept, ...gained].sort();
	// 4.
	keepAnOwner(change, next);
	// 5. A name that is no role yet would be one that somebody holds already.
	if (unknown.length)
		throw new Refused(409, "unknown_role", { roles: unknown });
	if (banned && gained.length) throw new Refused(409, "user_banned");
	if (!gained.length && kept.length === held.length) return held;
	// Who has too many can still get rid of some.
	if (next.length > MAX_HELD && next.length >= held.length)
		throw new Refused(409, "too_many_roles", { max: MAX_HELD });
	// Maybe none. Not `member` then: that is a role like others, and may grant more
	// than what was taken.
	return next;
}

/** A list of names, each once, or a refusal. */
export function nameList(value: unknown, valid: (name: string) => boolean) {
	if (!Array.isArray(value) || value.length > MAX_HELD)
		throw new Refused(400, "invalid_roles", { max: MAX_HELD });
	if (value.some((name) => typeof name !== "string" || !valid(name)))
		throw new Refused(400, "invalid_role");
	return [...new Set(value as string[])];
}

/** What a change of roles asks for, or a refusal. It may take any name: one that
 * is no role can be held, from before there were rules. */
function deltas(body: Record<string, unknown>) {
	const { add, remove } = known(body, ["add", "remove"]);
	const list = (value: unknown, valid: (name: string) => boolean) =>
		value === undefined ? [] : nameList(value, valid);
	const given = list(add, (name) => ROLE.test(name));
	const taken = list(remove, () => true);
	if (
		(add === undefined && remove === undefined) ||
		given.some((name) => taken.includes(name))
	)
		throw new Refused(400, "invalid_roles");
	return { add: given, remove: taken };
}

/** What leaving needs. */
const requireMember = (held?: readonly string[]) => {
	if (!held) throw new Refused(403, "not_a_member");
	return held;
};

/** The names in a `member.role`, each once, sorted. */
export const names = (role: string) =>
	[...new Set(roles(role))].filter((name) => name !== "").sort();

/** Whether an org has an owner who can sign in, beside this person. */
export const hasOwner = Effect.fnUntraced(function* (
	sql: Sql,
	org: string,
	beside = "",
) {
	// Split below, as everywhere: SQL would read " owner" another way. LIKE only
	// leaves out who can't be one: an org may have many members, and its lock is held.
	const owners = yield* sql<{ role: string; banned: boolean | null }>`
		SELECT DISTINCT m.role, u.banned FROM member m JOIN "user" u ON u.id = m."userId"
		WHERE m."organizationId" = ${org} AND m."userId" <> ${beside} AND m.role LIKE '%owner%'
			AND EXISTS (SELECT 1 FROM account a WHERE a."userId" = u.id AND a."providerId" = 'credential'
				AND a."accountId" = u.id AND a.password IS NOT NULL)
			AND NOT EXISTS (SELECT 1 FROM auth_password_state s WHERE s.user_id = u.id AND s.must_change
				AND s.temporary_until <= clock_timestamp())`;
	return owners.some(
		// Nor one without a password, whose temporary one ran out, or whose ban has ended: they
		// can't sign in until it is lifted (`sign-in.ts`).
		({ role, banned }) => roles(role).includes("owner") && !banned,
	);
});

/** Someone in an org, if they are, read under its lock. */
const memberOf = Effect.fnUntraced(function* (
	sql: Sql,
	org: string,
	user: string,
) {
	type Row = { role: string; banned: boolean | null; banExpires: Date | null };
	const [row] = yield* sql<Row>`
		SELECT m.role, u.banned, u."banExpires" FROM member m JOIN "user" u ON u.id = m."userId"
		WHERE m."organizationId" = ${org} AND m."userId" = ${user}`;
	if (!row) return undefined;
	const held = names(row.role);
	const member: Member = {
		held,
		banned: isBanned(row),
		anotherOwner: held.includes("owner") && (yield* hasOwner(sql, org, user)),
	};
	return member;
});

/** Names for an audit row. One that no role may have is typed text: it is
 * counted, not written. */
export function written(field: string, list: readonly string[]) {
	const keys = list.filter((name) => ROLE.test(name));
	const others = list.length - keys.length;
	return { [field]: keys, ...(others ? { [`${field}_unnamed`]: others } : {}) };
}

const drop = (sql: Sql, org: string, user: string) =>
	sql`DELETE FROM member WHERE "organizationId" = ${org} AND "userId" = ${user}`;

export const memberStore = (sql: Sql) => ({
	/** For the org's owners and admins, and platform owners. One page of its
	 * members, or of those that `q` finds, by user id. */
	listMembers: (who: Who, org: string, query: URLSearchParams) =>
		managed(
			sql,
			Effect.gen(function* () {
				yield* requireOrgReader(sql, who, org);
				const { after, rows, cut, asked } = page(query, ["q"]);
				const q = searched(asked.q);
				yield* existingOrg(sql, org);
				const found = yield* sql<{
					user: string;
					name: string;
					email: string;
					role: string;
					banned: boolean | null;
					banExpires: Date | null;
					since: Date;
				}>`
					SELECT u.id AS "user", u.name, u.email, m.role, u.banned, u."banExpires", m."createdAt" AS since
					FROM member m JOIN "user" u ON u.id = m."userId"
					WHERE m."organizationId" = ${org} AND m."userId" COLLATE "C" > ${after}
						AND ${matches(sql, q)}
					ORDER BY m."userId" COLLATE "C" LIMIT ${rows}`;
				const { shown, next } = cut(found, ({ user }) => user);
				return {
					members: shown.map(({ user, name, email, since, ...row }) => ({
						user,
						name,
						email,
						roles: names(row.role),
						banned: isBanned(row),
						/** That they can't sign in, also when the ban has ended. Never why. */
						state: row.banned ? "deactivated" : "active",
						since,
					})),
					next,
				};
			}),
			SNAPSHOT,
		),

	/** Gives a member roles and takes some, and leaves the others alone: so two
	 * people who change different roles of one member both get what they asked. */
	changeRoles: (
		who: Who,
		org: string,
		user: string,
		body: Record<string, unknown>,
	) =>
		managed(
			sql,
			Effect.gen(function* () {
				const actor = yield* actingMember(sql, who, org, requireOrgAdmin);
				const { add, remove } = deltas(body);
				const member = yield* memberOf(sql, org, user);
				if (!member) throw new Refused(404, "unknown_member");
				const { held } = member;
				const next = mayChangeRoles({
					...member,
					actor,
					self: user === who.sub,
					add,
					remove,
					unknown: yield* undefinedRoles(sql, org, add),
				});
				const answer = { org, user, roles: next, previous: held };
				if (next.join() === held.join()) return answer;
				yield* sql`
					UPDATE member SET role = ${next.join(",")}
					WHERE "organizationId" = ${org} AND "userId" = ${user}`;
				yield* audit(sql, `user:${who.sub}`, "member.roles", `user:${user}`, {
					org,
					added: next.filter((name) => !held.includes(name)),
					...written(
						"removed",
						held.filter((name) => !next.includes(name)),
					),
					...written("previous", held),
					...written("roles", next),
				});
				return answer;
			}),
		),

	/** Takes someone out of an org, by whoever may take all that they hold. Their
	 * sessions go on: they may be in other orgs. */
	removeMember: (who: Who, org: string, user: string) =>
		managed(
			sql,
			Effect.gen(function* () {
				const actor = yield* actingMember(sql, who, org, requireOrgAdmin);
				if (user === who.sub) throw new Refused(403, "own_membership");
				const member = yield* memberOf(sql, org, user);
				if (!member) throw new Refused(404, "unknown_member");
				mayChangeRoles({
					...member,
					actor,
					self: false,
					add: [],
					remove: member.held,
					unknown: [],
				});
				yield* drop(sql, org, user);
				// Nor may an older link bring them back.
				const links = yield* sql<{ id: string }>`
					DELETE FROM invitation WHERE "organizationId" = ${org}
						AND email = (SELECT lower(email) FROM "user" WHERE id = ${user})
					RETURNING id`;
				yield* audit(sql, `user:${who.sub}`, "member.remove", `user:${user}`, {
					org,
					...written("previous", member.held),
					...(links.length ? { invitations: links.map(({ id }) => id) } : {}),
				});
				return { removed: user };
			}),
		),

	/** Any member, for themselves. */
	leaveOrg: (who: Who, org: string) =>
		managed(
			sql,
			Effect.gen(function* () {
				yield* actingMember(sql, who, org, requireMember);
				const member = yield* memberOf(sql, org, who.sub);
				if (!member) throw new Error("a member under the lock is one");
				keepAnOwner(member, []);
				yield* drop(sql, org, who.sub);
				yield* audit(
					sql,
					`user:${who.sub}`,
					"member.leave",
					`user:${who.sub}`,
					{
						org,
						...written("previous", member.held),
					},
				);
				return { left: org };
			}),
		),
});
