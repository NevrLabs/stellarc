import { Effect } from "effect";
import {
	type Area,
	existingOrg,
	json,
	ORG,
	permissions,
	Refused,
	ROLE,
	requirePlatformOwner,
	roles,
} from "./area";
import { audit } from "./audit";
import { known } from "./conventions";
import { SNAPSHOT, type Sql, transaction } from "./db";

/** What an org may be granted, and what its role names grant. */
export const area: Area = {
	restore: { auth_org_ceiling: "keep", auth_role_grant: "keep" },
	grants: {
		auth_org_ceiling: "SELECT, INSERT, UPDATE, DELETE",
		auth_role_grant: "SELECT, INSERT, UPDATE, DELETE",
	},
	events: {
		"org.ceiling": { says: "What an organization may be granted was changed" },
		"org.role_grants": { says: "What a role may do was changed" },
	},
	routes: ({ apps }) => [
		{
			method: "PUT",
			path: "/v1/orgs/:org/ceiling",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ userId, params, body }) =>
				json(await apps.setCeiling(userId, params.org, await body())),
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

/** One change to an org at a time, until the transaction ends. Read again after
 * it: what is read before the wait is old, the caller's authority included. An
 * advisory lock, because the runtime role may only read `organization`. What
 * is not an org id is left for the caller's own checks to refuse. */
export const lockOrg = Effect.fnUntraced(function* (sql: Sql, org: unknown) {
	if (typeof org === "string" && ORG.test(org))
		yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stellarc-auth:org:${org}`}, 0))`;
});

/** The platform owner who changes an org, holding its lock. Asked before the
 * wait, so that a stranger never waits: that would tell them that the org is
 * there, and hold a connection. And again after it, for what changed meanwhile. */
const ownerWithOrgLock = Effect.fnUntraced(function* (
	sql: Sql,
	actor: unknown,
	org: unknown,
) {
	yield* requirePlatformOwner(sql, actor);
	yield* lockOrg(sql, org);
	return yield* requirePlatformOwner(sql, actor);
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
		/** Platform owner only. Replaces the org's ceiling: what the org may
		 * ever be granted. An org with no rows is granted nothing. */
		setCeiling: (actor: unknown, org: unknown, body: Record<string, unknown>) =>
			transaction(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithOrgLock(sql, actor, org);
					const ceiling = permissions(known(body, ["permissions"]).permissions);
					const orgId = yield* existingOrg(sql, org);
					yield* sql`DELETE FROM auth_org_ceiling WHERE org_id = ${orgId}`;
					for (const permission of ceiling)
						yield* sql`INSERT INTO auth_org_ceiling(org_id, permission) VALUES (${orgId}, ${permission})`;
					yield* audit(sql, `user:${owner}`, "org.ceiling", `org:${orgId}`, {
						org: orgId,
						permissions: ceiling,
					});
					return { org: orgId, permissions: ceiling };
				}),
			),

		/** Platform owner only. Replaces what one role name grants in an org.
		 * Members hold role names in Better Auth's `member.role`. */
		setRoleGrants: (
			actor: unknown,
			org: unknown,
			role: unknown,
			list: unknown,
		) =>
			transaction(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithOrgLock(sql, actor, org);
					if (typeof role !== "string" || !ROLE.test(role))
						throw new Refused(400, "invalid_role");
					const grants = permissions(list);
					const orgId = yield* existingOrg(sql, org);
					yield* sql`DELETE FROM auth_role_grant WHERE org_id = ${orgId} AND role = ${role}`;
					for (const permission of grants)
						yield* sql`INSERT INTO auth_role_grant(org_id, role, permission) VALUES (${orgId}, ${role}, ${permission})`;
					yield* audit(
						sql,
						`user:${owner}`,
						"org.role_grants",
						`role:${orgId}/${role}`,
						{
							org: orgId,
							permissions: grants,
						},
					);
					return { org: orgId, role, permissions: grants };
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
