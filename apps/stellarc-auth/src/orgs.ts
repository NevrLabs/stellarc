import { Effect } from "effect";
import {
	type Area,
	displayName,
	existingOrg,
	id,
	json,
	ORG,
	ownsPlatform,
	permissions,
	requireOrgAdmin,
	requireOrgReader,
	requirePlatformOwner,
	roles,
	rolesIn,
	type Who,
} from "./area";
import { audit } from "./audit";
import { requireRegistered } from "./catalog";
import {
	etag,
	known,
	type Preconditions,
	page,
	parameters,
	precondition,
	preconditions,
} from "./conventions";
import { managed, SNAPSHOT, type Sql, transaction } from "./db";
import { instanceId } from "./instance";

/** Which orgs there are, and what each may be granted. What its roles grant is in
 * `roles.ts`, who is in it in `members.ts`. */
export const area: Area = {
	// `organization` is Better Auth's (`issuer.ts`).
	restore: { auth_org_ceiling: "keep" },
	grants: {
		// Its id is what everything else is filed under, so it never changes.
		organization: "INSERT, UPDATE (name)",
		auth_org_ceiling: "SELECT, INSERT, UPDATE, DELETE",
	},
	events: {
		"org.create": { says: "An organization was made" },
		"org.rename": { says: "An organization was given another name" },
		"org.ceiling": { says: "What an organization may be granted was changed" },
	},
	routes: ({ apps }) => [
		{
			method: "POST",
			path: "/v1/orgs",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, body }) =>
				json(await apps.createOrg(who, await body()), 201),
		},
		{
			method: "GET",
			path: "/v1/orgs",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, query }) => json(await apps.listOrgs(who, query)),
		},
		{
			method: "GET",
			path: "/v1/orgs/:org",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ who, params, query }) =>
				json(await apps.getOrg(who, params.org, query)),
		},
		{
			method: "PATCH",
			path: "/v1/orgs/:org",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ who, params, body, request }) =>
				json(
					await apps.renameOrg(
						who,
						params.org,
						await body(),
						preconditions(request.headers),
					),
				),
		},
		{
			method: "GET",
			path: "/v1/orgs/:org/ceiling",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ who, params, query }) =>
				json(await apps.getCeiling(who, params.org, query)),
		},
		{
			method: "PUT",
			path: "/v1/orgs/:org/ceiling",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ who, params, body, request }) =>
				json(
					await apps.setCeiling(
						who,
						params.org,
						await body(),
						preconditions(request.headers),
					),
				),
		},
	],
};

export type OrgPermissions = { id: string; permissions: string[] };

/** Held (org, role) pairs → per org: role grants ∩ the app's catalog ∩
 * the org ceiling, in the caller's snapshot. Humans and agents alike. */
export const granted = Effect.fnUntraced(function* (
	sql: Sql,
	held: string[][],
	target: string,
) {
	const rows = yield* sql<{ org: string; permissions: string[] }>`
		WITH held(org, role) AS (
			SELECT * FROM unnest(${held.map(([org]) => org)}::text[], ${held.map(([, role]) => role)}::text[])
		), granted AS (
			SELECT g.org_id AS org, g.permission
			FROM auth_role_grant g
			JOIN held h ON h.org = g.org_id AND h.role = g.role
		)
		SELECT x.org, array_agg(DISTINCT x.permission ORDER BY x.permission) AS permissions
		FROM granted x
		JOIN auth_app a ON a.audience = ${target}
		WHERE x.permission IN (SELECT permission FROM auth_permission WHERE app = a.app)
			AND x.permission IN (SELECT permission FROM auth_org_ceiling WHERE org_id = x.org)
		GROUP BY x.org ORDER BY x.org`;
	return rows.map(
		(row): OrgPermissions => ({ id: row.org, permissions: row.permissions }),
	);
});

/** What two changes to an org both take. An advisory lock and not the org's row,
 * though the runtime role could lock that one to rename it: this one can be
 * shared, and it is the same for all that belongs to the org. */
const orgKey = (org: string) => `stellarc-auth:org:${org}`;

/** One change to an org at a time, until the transaction ends. Read again after
 * it: what is read before the wait is old, the caller's authority included. What
 * is not an org id is left for the caller's own checks to refuse. */
export const lockOrg = Effect.fnUntraced(function* (sql: Sql, org: unknown) {
	if (typeof org === "string" && ORG.test(org))
		yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${orgKey(org)}, 0))`;
});

/** The locks of a platform owner's change. Each takes the platform org's
 * shared, so they do not wait for each other, but whoever changes the platform's
 * own members does, and they for that. A change to the platform org itself takes
 * it once and alone: two that took it shared first would wait for each other. */
export const ownersLocks = Effect.fnUntraced(function* (
	sql: Sql,
	org?: unknown,
) {
	// Written once, so no wait makes it old.
	const [platform] = yield* sql<{
		org_id: string;
	}>`SELECT org_id FROM auth_platform`;
	if (org !== platform.org_id)
		yield* sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${orgKey(platform.org_id)}, 0))`;
	yield* lockOrg(sql, org);
});

/** A platform owner who changes something, an org when one is named.
 *
 * Asked before the wait, so that a stranger never waits: that would tell them
 * that the org is there, and hold a connection. And again after it, for what
 * changed meanwhile. */
export const ownerWithLocks = Effect.fnUntraced(function* (
	sql: Sql,
	who: Who,
	org?: unknown,
) {
	yield* requirePlatformOwner(sql, who);
	yield* ownersLocks(sql, org);
	return yield* requirePlatformOwner(sql, who);
});

/** A member who changes something in an org, holding its lock. `needs` refuses
 * them by what they hold there: before the wait, so that a stranger never waits,
 * and after it, for what changed meanwhile. The platform org's lock is not theirs
 * to take: what they may do here does not come from there. */
export const actingMember = Effect.fnUntraced(function* (
	sql: Sql,
	who: Who,
	org: string,
	needs: (held?: readonly string[]) => readonly string[],
) {
	// Not on a database that was restored under this service (as `requirePlatformOwner`).
	yield* instanceId(sql);
	needs(yield* rolesIn(sql, who, org));
	yield* lockOrg(sql, org);
	return needs(yield* rolesIn(sql, who, org));
});

/** A platform owner, or an owner or admin of the org, who changes it. Somebody
 * can be both, and lose one while they wait: what is left is enough, if its lock
 * is held. So who was no platform owner before the wait is not taken for one
 * after it: the answer is whether the platform org's lock is held, and so whether
 * what they are there may count. */
export const ownerOrAdmin = Effect.fnUntraced(function* (
	sql: Sql,
	who: Who,
	org: string,
) {
	if (!(yield* ownsPlatform(sql, who))) {
		yield* actingMember(sql, who, org, requireOrgAdmin);
		return false;
	}
	yield* ownersLocks(sql, org);
	yield* requireOrgReader(sql, who, org);
	return true;
});

type Org = { id: string; name: string; created_at: Date };
/** An org as it is answered. */
const answered = (org: Org) => ({ ...org, etag: etag([org.id, org.name]) });
const orgOf = Effect.fnUntraced(function* (sql: Sql, org: string) {
	const orgId = yield* existingOrg(sql, org);
	const [found] = yield* sql<Org>`
		SELECT id, name, "createdAt" AS created_at FROM organization WHERE id = ${orgId}`;
	return answered(found);
});

/** An org's ceiling, as it is answered. */
const ceilingOf = Effect.fnUntraced(function* (sql: Sql, org: string) {
	const list = (yield* sql<{ permission: string }>`
		SELECT permission FROM auth_org_ceiling WHERE org_id = ${org}`)
		.map(({ permission }) => permission)
		.sort();
	return { org, permissions: list, etag: etag(list) };
});

export const orgStore = (
	sql: Sql,
	deps: {
		/** Test seam: runs between the two reads of effectivePermissions. */
		afterMembershipRead?: () => Promise<void>;
	},
) => {
	/** Both reads share the caller's snapshot; role names are split by roles(),
	 * as everywhere else. */
	const heldPermissions = Effect.fnUntraced(function* (
		sql: Sql,
		userId: string,
		target: string,
	) {
		const held = (yield* sql<{ org: string; role: string }>`
			SELECT "organizationId" AS org, role FROM member WHERE "userId" = ${userId}`).flatMap(
			(m) => roles(m.role).map((role) => [m.org, role]),
		);
		yield* Effect.promise(async () => deps.afterMembershipRead?.());
		return yield* granted(sql, held, target);
	});
	return {
		/** Platform owner only. Nobody is in it yet, whoever made it neither, and
		 * nothing can be granted there without a ceiling. */
		createOrg: (who: Who, body: Record<string, unknown>) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithLocks(sql, who);
					const name = displayName(known(body, ["name"]).name);
					// Better Auth wants a slug that no other org has. Nothing reads it.
					const orgId = id();
					const [made] = yield* sql<Org>`
						INSERT INTO organization(id, name, slug, "createdAt")
						VALUES (${orgId}, ${name}, ${orgId}, now())
						RETURNING id, name, "createdAt" AS created_at`;
					yield* audit(sql, `user:${owner}`, "org.create", `org:${orgId}`, {
						org: orgId,
					});
					return answered(made);
				}),
			),

		/** Platform owner only. One page of the orgs, by id. */
		listOrgs: (who: Who, query: URLSearchParams) =>
			managed(
				sql,
				Effect.gen(function* () {
					yield* requirePlatformOwner(sql, who);
					const { after, rows, cut } = page(query);
					const found = yield* sql<Org>`
						SELECT id, name, "createdAt" AS created_at FROM organization
						WHERE id COLLATE "C" > ${after} ORDER BY id COLLATE "C" LIMIT ${rows}`;
					const { shown, next } = cut(found, ({ id }) => id);
					return { orgs: shown.map(answered), next };
				}),
				SNAPSHOT,
			),

		/** For the org's owners and admins, and platform owners. */
		getOrg: (who: Who, org: string, query: URLSearchParams) =>
			managed(
				sql,
				Effect.gen(function* () {
					yield* requireOrgReader(sql, who, org);
					parameters(query, []);
					return yield* orgOf(sql, org);
				}),
				SNAPSHOT,
			),

		/** For the same people. The name is all that ever changes. */
		renameOrg: (
			who: Who,
			org: string,
			body: Record<string, unknown>,
			sent: Preconditions,
		) =>
			managed(
				sql,
				Effect.gen(function* () {
					yield* ownerOrAdmin(sql, who, org);
					const name = displayName(known(body, ["name"]).name);
					const { compare } = precondition(sent);
					const before = yield* orgOf(sql, org);
					compare(before.etag);
					if (before.name === name) return before;
					yield* sql`UPDATE organization SET name = ${name} WHERE id = ${before.id}`;
					// Neither name: somebody typed them.
					yield* audit(
						sql,
						`user:${who.sub}`,
						"org.rename",
						`org:${before.id}`,
						{
							org: before.id,
						},
					);
					return yield* orgOf(sql, org);
				}),
			),

		/** Platform owner only. What the org may be granted. */
		getCeiling: (who: Who, org: unknown, query: URLSearchParams) =>
			managed(
				sql,
				Effect.gen(function* () {
					yield* requirePlatformOwner(sql, who);
					parameters(query, []);
					return yield* ceilingOf(sql, yield* existingOrg(sql, org));
				}),
				SNAPSHOT,
			),

		/** Platform owner only. Replaces the org's ceiling: what the org may
		 * ever be granted. An org with no rows is granted nothing. */
		setCeiling: (
			who: Who,
			org: unknown,
			body: Record<string, unknown>,
			sent: Preconditions,
		) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithLocks(sql, who, org);
					const next = permissions(known(body, ["permissions"]).permissions);
					const { compare } = precondition(sent);
					const orgId = yield* existingOrg(sql, org);
					const before = yield* ceilingOf(sql, orgId);
					compare(before.etag);
					if (before.etag === etag(next))
						return { ...before, takes_effect: [] };
					yield* requireRegistered(sql, next);
					yield* sql`DELETE FROM auth_org_ceiling WHERE org_id = ${orgId}`;
					yield* sql`
						INSERT INTO auth_org_ceiling(org_id, permission)
						SELECT ${orgId}, unnest(${next}::text[])`;
					const added = next.filter((p) => !before.permissions.includes(p));
					const takesEffect = yield* sql<{ role: string; permission: string }>`
						SELECT role, permission FROM auth_role_grant
						WHERE org_id = ${orgId} AND permission = ANY(${added}::text[])
						ORDER BY role COLLATE "C", permission COLLATE "C"`;
					yield* audit(sql, `user:${owner}`, "org.ceiling", `org:${orgId}`, {
						org: orgId,
						permissions: next,
						previous: before.permissions,
					});
					return {
						org: orgId,
						permissions: next,
						etag: etag(next),
						/** What a role granted already and only now does something. */
						takes_effect: takesEffect,
					};
				}),
			),

		/** Per org where the user is a member: the member's role grants ∩ the
		 * app's registered catalog ∩ the org ceiling. An org left with nothing
		 * is omitted, so an org without ceiling rows has no entry at all.
		 * Reads in its own repeatable-read snapshot. */
		effectivePermissions: (userId: string, target: string) =>
			transaction(sql, heldPermissions(sql, userId, target), SNAPSHOT),
		/** The same, as part of the caller's transaction. */
		heldPermissions,
	};
};
