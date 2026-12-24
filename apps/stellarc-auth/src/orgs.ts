import type { Sql, TransactionSql } from "postgres";
import {
	type Area,
	audit,
	existingOrg,
	json,
	ORG,
	permissions,
	Refused,
	ROLE,
	requirePlatformOwner,
	roles,
	type Tx,
} from "./area";

/** What an org may be granted, and what its role names grant. */
export const area: Area = {
	schema: `
CREATE TABLE IF NOT EXISTS auth_org_ceiling(org_id text NOT NULL, permission text NOT NULL, PRIMARY KEY (org_id, permission));
CREATE TABLE IF NOT EXISTS auth_role_grant(org_id text NOT NULL, role text NOT NULL, permission text NOT NULL, PRIMARY KEY (org_id, role, permission));
`,
	grants: {
		auth_org_ceiling: "SELECT, INSERT, UPDATE, DELETE",
		auth_role_grant: "SELECT, INSERT, UPDATE, DELETE",
	},
	routes: ({ apps }) => [
		{
			method: "PUT",
			path: "/v1/orgs/:org/ceiling",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ userId, params, body }) =>
				json(
					await apps.setCeiling(userId, params.org, (await body()).permissions),
				),
		},
	],
};

export type OrgPermissions = { id: string; permissions: string[] };

/** Held (org, role) pairs → per org: role grants ∩ the app's catalog ∩
 * the org ceiling, in the caller's snapshot. Humans and agents alike. */
export async function granted(
	tx: Tx,
	held: string[][],
	target: string,
): Promise<OrgPermissions[]> {
	const rows = await tx`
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
	return rows.map((row) => ({
		id: String(row.org),
		permissions: row.permissions as string[],
	}));
}

/** One change to an org at a time, until the transaction ends. Take it first:
 * what is read before the wait is old, the caller's authority included. An
 * advisory lock, because the runtime role may only read `organization`. What
 * is not an org id is left for the caller's own checks to refuse. */
export async function lockOrg(tx: TransactionSql, org: unknown) {
	if (typeof org === "string" && ORG.test(org))
		await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`stellarc-auth:org:${org}`}, 0))`;
}

export const orgStore = (
	sql: Sql,
	deps: {
		/** Test seam: runs between the two reads of effectivePermissions. */
		afterMembershipRead?: () => Promise<void>;
	},
) => ({
	/** Platform owner only. Replaces the org's ceiling: what the org may
	 * ever be granted. An org with no rows is granted nothing. */
	async setCeiling(actor: unknown, org: unknown, list: unknown) {
		const ceiling = permissions(list);
		return sql.begin(async (tx) => {
			await lockOrg(tx, org);
			const owner = await requirePlatformOwner(tx, actor);
			const orgId = await existingOrg(tx, org);
			await tx`DELETE FROM auth_org_ceiling WHERE org_id = ${orgId}`;
			for (const permission of ceiling)
				await tx`INSERT INTO auth_org_ceiling(org_id, permission) VALUES (${orgId}, ${permission})`;
			await audit(tx, owner, "org.ceiling", orgId, { permissions: ceiling });
			return { org: orgId, permissions: ceiling };
		});
	},

	/** Platform owner only. Replaces what one role name grants in an org.
	 * Members hold role names in Better Auth's `member.role`. */
	async setRoleGrants(
		actor: unknown,
		org: unknown,
		role: unknown,
		list: unknown,
	) {
		if (typeof role !== "string" || !ROLE.test(role))
			throw new Refused(400, "invalid_role");
		const grants = permissions(list);
		return sql.begin(async (tx) => {
			await lockOrg(tx, org);
			const owner = await requirePlatformOwner(tx, actor);
			const orgId = await existingOrg(tx, org);
			await tx`DELETE FROM auth_role_grant WHERE org_id = ${orgId} AND role = ${role}`;
			for (const permission of grants)
				await tx`INSERT INTO auth_role_grant(org_id, role, permission) VALUES (${orgId}, ${role}, ${permission})`;
			await audit(tx, owner, "org.role_grants", `${orgId}/${role}`, {
				permissions: grants,
			});
			return { org: orgId, role, permissions: grants };
		});
	},

	/** Per org where the user is a member: the member's role grants ∩ the
	 * app's registered catalog ∩ the org ceiling. An org left with nothing
	 * is omitted, so an org without ceiling rows has no entry at all.
	 * Reads in the caller's transaction when given one, else in its own
	 * repeatable-read snapshot. */
	async effectivePermissions(
		userId: string,
		target: string,
		given?: Tx,
	): Promise<OrgPermissions[]> {
		// Both reads share one snapshot; role names are split by roles(),
		// as everywhere else.
		const read = async (tx: Tx) => {
			const held = (
				await tx`SELECT "organizationId" AS org, role FROM member WHERE "userId" = ${userId}`
			).flatMap((m) => roles(m.role).map((role) => [String(m.org), role]));
			await deps.afterMembershipRead?.();
			return granted(tx, held, target);
		};
		return given
			? read(given)
			: sql.begin("isolation level repeatable read read only", read);
	},
});
