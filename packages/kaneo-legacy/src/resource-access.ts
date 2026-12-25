import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "./database/effect-sql";
import { hasOrganizationWideResourceAccess } from "./resource-access-roles";
import { getEffectiveTeamIdsForUser } from "./team/effective-membership";
import { decided, RoleRow } from "./utils/decided";

export const RESOURCE_PRIVILEGES = ["none", "view", "edit", "manage"] as const;
export type ResourcePrivilege = (typeof RESOURCE_PRIVILEGES)[number];
export const RESOURCE_TYPES = ["board", "repo", "table", "project"] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

/**
 * Pure resolver for the organization baseline of ONE resource: the resource's
 * own org_privilege wins ("boardC is hidden to the org"); NULL means "follow
 * org" and inherits the organization-wide default. Garbage stored values fall
 * back to manage (the pre-feature behaviour) instead of granting nonsense.
 */
export function resolveDefaultPrivilege(input: {
  resourceOrgPrivilege?: string | null;
  defaultResourcePrivilege?: string | null;
}): ResourcePrivilege {
  const candidate =
    input.resourceOrgPrivilege ?? input.defaultResourcePrivilege ?? "manage";
  return (RESOURCE_PRIVILEGES as readonly string[]).includes(candidate)
    ? (candidate as ResourcePrivilege)
    : "manage";
}

/** The table that holds each kind of resource. */
export const RESOURCE_TABLES = {
  board: "board",
  repo: "repo",
  table: "data_table",
  project: "project",
} as const satisfies Record<ResourceType, string>;

const GrantRow = Schema.Struct({
  resourceId: Schema.String,
  privilege: Schema.Literals(["view", "edit", "manage"]),
  teamId: Schema.NullOr(Schema.String),
  userId: Schema.NullOr(Schema.String),
});

const rank = new Map(RESOURCE_PRIVILEGES.map((value, index) => [value, index]));

export function highestPrivilege(
  privileges: readonly ResourcePrivilege[],
): ResourcePrivilege {
  return privileges.reduce<ResourcePrivilege>(
    (highest, current) =>
      (rank.get(current) ?? 0) > (rank.get(highest) ?? 0) ? current : highest,
    "none",
  );
}

export async function requireResourcePrivilege(input: {
  organizationId: string;
  resourceType: ResourceType;
  resourceId: string;
  userId: string;
  required: Exclude<ResourcePrivilege, "none">;
}) {
  const actual = await getResourcePrivilege(input);
  return privilegeAllows(actual, input.required);
}

export async function getResourcePrivilege(input: {
  organizationId: string;
  resourceType: ResourceType;
  resourceId: string;
  userId: string;
}): Promise<ResourcePrivilege> {
  const privilegeOn = await resourcePrivileges({
    ...input,
    resourceIds: [input.resourceId],
  });
  return privilegeOn(input.resourceId);
}

/** Asks for all resources at once: a list of hundreds must not take a query,
 * and with it a connection, for each. */
async function resourcePrivileges(input: {
  organizationId: string;
  resourceType: ResourceType;
  resourceIds: string[];
  userId: string;
}): Promise<(resourceId: string) => ResourcePrivilege> {
  const { organizationId, resourceType, resourceIds, userId } = input;
  const [[users, members, organizations, resources, grants], teamIds] =
    await Promise.all([
      runSql(
        Effect.flatMap(SqlClient, (sql) =>
          Effect.all(
            [
              decided(
                RoleRow,
                sql`SELECT role FROM "user" WHERE id = ${userId} LIMIT 1`,
              ),
              decided(
                RoleRow,
                sql`SELECT role FROM organization_member
                  WHERE organization_id = ${organizationId}
                    AND user_id = ${userId}
                  LIMIT 1`,
              ),
              decided(
                Schema.Struct({ privilege: Schema.String }),
                sql`SELECT default_resource_privilege AS privilege
                  FROM organization WHERE id = ${organizationId} LIMIT 1`,
              ),
              // Each resource's own baseline, NULL when it follows the org.
              decided(
                Schema.Struct({
                  id: Schema.String,
                  orgPrivilege: Schema.NullOr(Schema.String),
                }),
                sql`SELECT id, org_privilege AS "orgPrivilege"
                  FROM ${sql(RESOURCE_TABLES[resourceType])}
                  WHERE id IN ${sql.in(resourceIds)}
                    AND organization_id = ${organizationId}`,
              ),
              decided(
                GrantRow,
                sql`SELECT resource_id AS "resourceId", privilege,
                    team_id AS "teamId", user_id AS "userId"
                  FROM resource_grant
                  WHERE organization_id = ${organizationId}
                    AND resource_type = ${resourceType}
                    AND resource_id IN ${sql.in(resourceIds)}`,
              ),
            ],
            { concurrency: "unbounded" },
          ),
        ),
      ),
      // Transitive: a sub-team member inherits every ancestor team's grants.
      getEffectiveTeamIdsForUser(userId).then((ids) => new Set(ids)),
    ]);

  if (hasOrganizationWideResourceAccess(users[0]?.role, members[0]?.role)) {
    return () => "manage";
  }

  if (members.length === 0) return () => "none";

  const applicable = new Map<string, ResourcePrivilege[]>();
  for (const grant of grants) {
    if (
      grant.userId === userId ||
      (grant.teamId !== null && teamIds.has(grant.teamId))
    ) {
      const privileges = applicable.get(grant.resourceId) ?? [];
      applicable.set(grant.resourceId, [...privileges, grant.privilege]);
    }
  }
  const baselines = new Map(resources.map((r) => [r.id, r.orgPrivilege]));

  // Explicit user/team grant wins; otherwise the resource's own org baseline,
  // and when that is NULL ("follow org"), the organization-wide default.
  return (resourceId) => {
    const granted = applicable.get(resourceId);
    if (granted) return highestPrivilege(granted);
    return resolveDefaultPrivilege({
      resourceOrgPrivilege: baselines.get(resourceId),
      defaultResourcePrivilege: organizations[0]?.privilege,
    });
  };
}

export function privilegeAllows(
  actual: ResourcePrivilege,
  required: Exclude<ResourcePrivilege, "none">,
) {
  return (rank.get(actual) ?? 0) >= (rank.get(required) ?? 0);
}

export type ResourceGrantRow = {
  resourceId: string;
  teamId: string | null;
  userId: string | null;
  privilege: ResourcePrivilege;
};

/**
 * #122: the pure rule behind the team-view selector.
 *
 * The selector scopes the sidebar to one team ("All" means no scope at all).
 * When a team is selected the listing must answer "what can *this team* see",
 * not "what can the current user see" — a user who is in three teams should
 * get three different board lists, not the same union three times.
 *
 * The privilege is therefore resolved with the team as the principal:
 *   - grants addressed to this team count;
 *   - grants addressed to a *user* (including the caller) do not — that is the
 *     "regardless of user permission" part of the ticket;
 *   - a resource with no grants at all stays visible, because the API's
 *     additive-rollout rule (see getResourcePrivilege) means an ungranted
 *     resource is open to the whole organization, this team included.
 *
 * `grants` must be every grant row for the resources under consideration (both
 * user- and team-addressed), otherwise the ungranted case cannot be detected.
 *
 * This narrows a list the caller can already see; it never widens one. Callers
 * intersect the result with the user's own access so team scoping can never
 * become a way to read a board the user has no grant for.
 */
export function filterResourceIdsForTeam(input: {
  resourceIds: readonly string[];
  grants: readonly ResourceGrantRow[];
  teamId: string;
}): string[] {
  const resourcesWithAnyGrant = new Set<string>();
  const teamPrivileges = new Map<string, ResourcePrivilege[]>();

  for (const grant of input.grants) {
    resourcesWithAnyGrant.add(grant.resourceId);
    if (grant.teamId !== null && grant.teamId === input.teamId) {
      const privileges = teamPrivileges.get(grant.resourceId) ?? [];
      privileges.push(grant.privilege);
      teamPrivileges.set(grant.resourceId, privileges);
    }
  }

  return input.resourceIds.filter((resourceId) => {
    if (!resourcesWithAnyGrant.has(resourceId)) return true;
    const privilege = highestPrivilege(teamPrivileges.get(resourceId) ?? []);
    return privilegeAllows(privilege, "view");
  });
}

async function listTeamAccessibleResourceIds(input: {
  organizationId: string;
  resourceType: ResourceType;
  teamId: string;
  resourceIds: string[];
}) {
  const grants = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        GrantRow,
        sql`SELECT resource_id AS "resourceId", team_id AS "teamId",
            user_id AS "userId", privilege
          FROM resource_grant
          WHERE organization_id = ${input.organizationId}
            AND resource_type = ${input.resourceType}
            AND resource_id IN ${sql.in(input.resourceIds)}`,
      ),
    ),
  );

  return filterResourceIdsForTeam({
    resourceIds: input.resourceIds,
    grants,
    teamId: input.teamId,
  });
}

export async function listAccessibleResourceIds(input: {
  organizationId: string;
  resourceType: ResourceType;
  userId: string;
  resourceIds: string[];
  /** What the user must be allowed to do with each: to see it, unless said. */
  required?: "view" | "edit";
  /**
   * #122: optional team scope from the team-view selector. Omitted (or null)
   * is the "All" view and keeps the previous user-only behaviour.
   */
  teamId?: string | null;
}) {
  if (input.resourceIds.length === 0) return [];
  const privilegeOn = await resourcePrivileges(input);
  const userAccessible = input.resourceIds.filter((resourceId) =>
    privilegeAllows(privilegeOn(resourceId), input.required ?? "view"),
  );

  if (!input.teamId) return userAccessible;

  // Team scope narrows what the user can already see — never widens it.
  return listTeamAccessibleResourceIds({
    organizationId: input.organizationId,
    resourceType: input.resourceType,
    teamId: input.teamId,
    resourceIds: userAccessible,
  });
}
