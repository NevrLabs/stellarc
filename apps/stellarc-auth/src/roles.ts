import { Effect } from "effect";
import {
	type Area,
	existingOrg,
	json,
	permissions,
	Refused,
	ROLE,
	requirePlatformOwner,
	roles,
} from "./area";
import { audit } from "./audit";
import {
	etag,
	known,
	type Preconditions,
	page,
	precondition,
	preconditions,
} from "./conventions";
import { SNAPSHOT, type Sql, transaction } from "./db";
import { ownerWithOrgLock } from "./orgs";

/** Every organization has these, with a row or without. Their name is fixed, and
 * they grant nothing until somebody says so. */
const BUILTIN: readonly string[] = ["admin", "auditor", "member", "owner"];
/** The most roles of its own that an organization may have. */
const MAX_ROLES = 128;
/** What people read: something to see, no control characters or line breaks,
 * nothing that Unicode says is not shown (DI; what turns the text around is in
 * it), no half of a character, and no space at either end. Two joiners and the mark that
 * makes an emoji one stay: some scripts and emoji are not written without. */
const NAME =
	/^(?=.*[\p{L}\p{N}\p{P}\p{S}])(?!\s)(?:[^\p{Cc}\p{Cs}\p{DI}\p{Zl}\p{Zp}]|\u200C|\u200D|\uFE0F){1,64}(?<!\s)$/u;

/** Which roles an organization has, and what each one grants there. */
export const area: Area = {
	restore: { auth_role: "keep", auth_role_grant: "keep" },
	grants: {
		// Whose it is and its key are never changed.
		auth_role: "SELECT, INSERT, DELETE, UPDATE (name)",
		auth_role_grant: "SELECT, INSERT, UPDATE, DELETE",
	},
	events: {
		"org.role_grants": {
			says: "A role was made or renamed, or what it may do was changed",
		},
		"org.role_delete": { says: "A role was deleted, with all it granted" },
	},
	// No route says in `about` which role: a stranger could write in the trail.
	routes: ({ apps }) => [
		{
			method: "GET",
			path: "/v1/orgs/:org/roles",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ userId, params, query }) =>
				json(await apps.listRoles(userId, params.org, query)),
		},
		{
			method: "PUT",
			path: "/v1/orgs/:org/roles/:role",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			async answer({ userId, params, body, request }) {
				const sent = preconditions(request.headers);
				const { created, role } = await apps.setRole(
					userId,
					params.org,
					params.role,
					await body(),
					sent,
				);
				return json(role, created ? 201 : 200);
			},
		},
		{
			method: "DELETE",
			path: "/v1/orgs/:org/roles/:role",
			deny: "manage.deny",
			about: ({ org }) => ({ org }),
			caller: "person",
			answer: async ({ userId, params, request }) =>
				json(
					await apps.deleteRole(
						userId,
						params.org,
						params.role,
						preconditions(request.headers),
					),
				),
		},
	],
};

/** The key of a role, or a refusal. */
function key(role: unknown) {
	if (typeof role !== "string" || !ROLE.test(role))
		throw new Refused(400, "invalid_role");
	return role;
}

/** How many people and active agents hold each role of an org. A disabled agent
 * stays disabled for good and keeps its names, so it holds nothing. */
const holders = Effect.fnUntraced(function* (sql: Sql, org: string) {
	const people = new Map<string, number>();
	for (const { held, n } of yield* sql<{ held: string; n: number }>`
		SELECT role AS held, count(*)::int AS n FROM member WHERE "organizationId" = ${org} GROUP BY role`)
		for (const role of new Set(roles(held)))
			people.set(role, (people.get(role) ?? 0) + n);
	const agents = new Map(
		(yield* sql<{ role: string; n: number }>`
			SELECT r.role, count(*)::int AS n FROM auth_agent_role r JOIN auth_agent a ON a.id = r.agent_id
			WHERE a.org_id = ${org} AND a.status = 'active' GROUP BY r.role`).map(
			({ role, n }) => [role, n],
		),
	);
	return (role: string) => ({
		people: people.get(role) ?? 0,
		agents: agents.get(role) ?? 0,
	});
});

/** Roles as they are answered, with what each one grants and who holds it. */
const described = Effect.fnUntraced(function* (
	sql: Sql,
	org: string,
	found: readonly { role: string; name: string }[],
) {
	const grants = yield* sql<{
		role: string;
		permission: string;
		outside: boolean;
	}>`
		SELECT g.role, g.permission, c.permission IS NULL AS outside
		FROM auth_role_grant g LEFT JOIN auth_org_ceiling c ON c.org_id = g.org_id AND c.permission = g.permission
		WHERE g.org_id = ${org} AND g.role = ANY(${found.map(({ role }) => role)}::text[])`;
	const heldBy = yield* holders(sql, org);
	return found.map(({ role, name }) => {
		const own = grants.filter((grant) => grant.role === role);
		const list = own.map(({ permission }) => permission).sort();
		return {
			role,
			name,
			builtin: BUILTIN.includes(role),
			permissions: list,
			/** What the ceiling lacks, whether an app still has it or not. */
			outside_ceiling: own
				.filter(({ outside }) => outside)
				.map(({ permission }) => permission)
				.sort(),
			...heldBy(role),
			etag: etag([name, list]),
		};
	});
});

/** One role, if the org has it, and whether it has a row. */
const find = Effect.fnUntraced(function* (sql: Sql, org: string, role: string) {
	const [row] = yield* sql<{ name: string }>`
		SELECT name FROM auth_role WHERE org_id = ${org} AND role = ${role}`;
	const name = BUILTIN.includes(role) ? role : row?.name;
	const [found] =
		name === undefined ? [] : yield* described(sql, org, [{ role, name }]);
	return { found, stored: row !== undefined };
});

/** The names among these that are no role of the org. The caller holds the org's
 * lock, or one could be deleted before the commit. */
export const undefinedRoles = Effect.fnUntraced(function* (
	sql: Sql,
	org: string,
	names: readonly string[],
) {
	const defined = (yield* sql<{ role: string }>`
		SELECT role FROM auth_role WHERE org_id = ${org} AND role = ANY(${names}::text[])`).map(
		({ role }) => role,
	);
	return names.filter(
		(name) => !BUILTIN.includes(name) && !defined.includes(name),
	);
});

/** Refuses a permission that no app has registered: when an app did, somebody
 * would be granted it without anyone deciding that. The apps are locked first,
 * in one order, and what they have is read in the next statement: an app that
 * takes one away meanwhile either came first and is seen, or waits for this
 * commit and then sees the grant. An app that was added since is not locked, so
 * it has nothing yet. */
const requireRegistered = Effect.fnUntraced(function* (
	sql: Sql,
	list: readonly string[],
) {
	const apps = [...new Set(list.map((permission) => permission.split(":")[0]))];
	const locked = (yield* sql<{ app: string }>`
		SELECT app FROM auth_app WHERE app = ANY(${apps}::text[]) ORDER BY app FOR SHARE`).map(
		({ app }) => app,
	);
	const registered = (yield* sql<{ permission: string }>`
		SELECT permission FROM auth_permission
		WHERE app = ANY(${locked}::text[]) AND permission = ANY(${list}::text[])`).map(
		({ permission }) => permission,
	);
	const unknown = list.filter((permission) => !registered.includes(permission));
	if (unknown.length)
		throw new Refused(409, "unknown_permission", { permissions: unknown });
});

export const roleStore = (sql: Sql) => ({
	/** Platform owner only. One page of an org's roles, by key. */
	listRoles: (actor: unknown, org: unknown, query: URLSearchParams) =>
		transaction(
			sql,
			Effect.gen(function* () {
				yield* requirePlatformOwner(sql, actor);
				const { after, rows, cut } = page(query);
				const orgId = yield* existingOrg(sql, org);
				const found = yield* sql<{ role: string; name: string }>`
					SELECT role, name FROM (
						SELECT role, name FROM auth_role WHERE org_id = ${orgId} AND role <> ALL(${BUILTIN}::text[])
						UNION ALL
						SELECT role, role FROM unnest(${BUILTIN}::text[]) AS role
					) defined
					WHERE role COLLATE "C" > ${after} ORDER BY role COLLATE "C" LIMIT ${rows}`;
				const { shown, next } = cut(found, ({ role }) => role);
				return { roles: yield* described(sql, orgId, shown), next };
			}),
			SNAPSHOT,
		),

	/** Platform owner only. Makes a role, or replaces what it grants in an org,
	 * and its name if one is sent. */
	setRole: (
		actor: unknown,
		org: unknown,
		role: unknown,
		body: Record<string, unknown>,
		sent: Preconditions,
	) =>
		transaction(
			sql,
			Effect.gen(function* () {
				const owner = yield* ownerWithOrgLock(sql, actor, org);
				const roleKey = key(role);
				const input = known(body, ["name", "permissions"]);
				if (input.name !== undefined) {
					if (BUILTIN.includes(roleKey)) throw new Refused(400, "builtin_role");
					if (typeof input.name !== "string" || !NAME.test(input.name))
						throw new Refused(400, "invalid_name");
				}
				const next = permissions(input.permissions);
				const { creates, compare } = precondition(sent);
				const orgId = yield* existingOrg(sql, org);
				const { found: before, stored } = yield* find(sql, orgId, roleKey);
				if (before) compare(before.etag);
				else if (!creates) throw new Refused(404, "unknown_role");
				const name = input.name ?? before?.name ?? roleKey;
				if (before?.etag === etag([name, next]))
					return { created: false, role: before };

				if (!before) {
					const [own] = yield* sql<{ n: number }>`
						SELECT count(*)::int AS n FROM auth_role WHERE org_id = ${orgId} AND role <> ALL(${BUILTIN}::text[])`;
					if (own.n >= MAX_ROLES)
						throw new Refused(409, "role_limit", { max: MAX_ROLES });
				}
				yield* requireRegistered(sql, next);
				const renamed = before !== undefined && before.name !== name;
				if (!stored)
					yield* sql`INSERT INTO auth_role(org_id, role, name, created_by) VALUES (${orgId}, ${roleKey}, ${name}, ${owner})`;
				else if (renamed)
					yield* sql`UPDATE auth_role SET name = ${name} WHERE org_id = ${orgId} AND role = ${roleKey}`;
				yield* sql`DELETE FROM auth_role_grant WHERE org_id = ${orgId} AND role = ${roleKey}`;
				yield* sql`
					INSERT INTO auth_role_grant(org_id, role, permission)
					SELECT ${orgId}, ${roleKey}, unnest(${next}::text[])`;
				const [after] = yield* described(sql, orgId, [{ role: roleKey, name }]);
				// That it was renamed, not to what: somebody typed that.
				yield* audit(
					sql,
					`user:${owner}`,
					"org.role_grants",
					`role:${orgId}/${roleKey}`,
					{
						org: orgId,
						permissions: next,
						previous: before?.permissions ?? [],
						...(before ? {} : { created: true }),
						...(renamed ? { renamed: true } : {}),
					},
				);
				return { created: !before, role: after };
			}),
		),

	/** Platform owner only. Deletes a role that nobody holds, and what it
	 * granted. */
	deleteRole: (
		actor: unknown,
		org: unknown,
		role: unknown,
		sent: Preconditions,
	) =>
		transaction(
			sql,
			Effect.gen(function* () {
				const owner = yield* ownerWithOrgLock(sql, actor, org);
				const roleKey = key(role);
				if (BUILTIN.includes(roleKey)) throw new Refused(400, "builtin_role");
				const { compare } = precondition(sent);
				const orgId = yield* existingOrg(sql, org);
				const { found } = yield* find(sql, orgId, roleKey);
				if (!found) throw new Refused(404, "unknown_role");
				compare(found.etag);
				const { people, agents } = found;
				if (people || agents)
					throw new Refused(409, "role_in_use", { people, agents });
				// Its grants go with it.
				yield* sql`DELETE FROM auth_role WHERE org_id = ${orgId} AND role = ${roleKey}`;
				yield* audit(
					sql,
					`user:${owner}`,
					"org.role_delete",
					`role:${orgId}/${roleKey}`,
					{ org: orgId, previous: found.permissions },
				);
				return { deleted: roleKey };
			}),
		),
});
