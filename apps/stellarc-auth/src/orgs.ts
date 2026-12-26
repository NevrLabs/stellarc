import { Effect } from "effect";
import {
	type Area,
	existingOrg,
	json,
	ORG,
	permissions,
	requirePlatformOwner,
	roles,
	type Who,
} from "./area";
import { audit } from "./audit";
import {
	etag,
	known,
	type Preconditions,
	parameters,
	precondition,
	preconditions,
} from "./conventions";
import { managed, SNAPSHOT, type Sql, transaction } from "./db";

/** What an org may be granted. What its roles grant is in `roles.ts`. */
export const area: Area = {
	restore: { auth_org_ceiling: "keep" },
	grants: {
		auth_org_ceiling: "SELECT, INSERT, UPDATE, DELETE",
	},
	events: {
		"org.ceiling": { says: "What an organization may be granted was changed" },
	},
	routes: ({ apps }) => [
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

/** What two changes to an org both take. An advisory lock, because the runtime
 * role may only read `organization`. */
const orgKey = (org: string) => `stellarc-auth:org:${org}`;

/** One change to an org at a time, until the transaction ends. Read again after
 * it: what is read before the wait is old, the caller's authority included. What
 * is not an org id is left for the caller's own checks to refuse. */
export const lockOrg = Effect.fnUntraced(function* (sql: Sql, org: unknown) {
	if (typeof org === "string" && ORG.test(org))
		yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${orgKey(org)}, 0))`;
});

/** A platform owner who changes something, an org when one is named. Every such
 * change takes the platform org's lock shared, so they do not wait for each
 * other, but whoever changes the platform's own members does, and they for that.
 * A change to the platform org itself takes it once and alone: two that took it
 * shared first would wait for each other.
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
	// Written once, so no wait makes it old.
	const [platform] = yield* sql<{
		org_id: string;
	}>`SELECT org_id FROM auth_platform`;
	if (org !== platform.org_id)
		yield* sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${orgKey(platform.org_id)}, 0))`;
	yield* lockOrg(sql, org);
	return yield* requirePlatformOwner(sql, who);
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
		 * ever be granted. An org with no rows is granted nothing. A name that no
		 * app has is taken, because alone it grants nothing. */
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
					yield* sql`DELETE FROM auth_org_ceiling WHERE org_id = ${orgId}`;
					yield* sql`
						INSERT INTO auth_org_ceiling(org_id, permission)
						SELECT ${orgId}, unnest(${next}::text[])`;
					const added = next.filter((p) => !before.permissions.includes(p));
					const takesEffect = yield* sql<{ role: string; permission: string }>`
						SELECT g.role, g.permission FROM auth_role_grant g JOIN auth_permission p ON p.permission = g.permission
						WHERE g.org_id = ${orgId} AND g.permission = ANY(${added}::text[])
						ORDER BY g.role COLLATE "C", g.permission COLLATE "C"`;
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
