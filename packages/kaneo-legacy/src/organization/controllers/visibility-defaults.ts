import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { runSql } from "../../database/effect-sql";
import {
  RESOURCE_PRIVILEGES,
  RESOURCE_TYPES,
  type ResourcePrivilege,
} from "../../resource-access";

const privilegeSchema = v.picklist(RESOURCE_PRIVILEGES);

/**
 * The organization endpoint carries ONLY the org-wide default. Per-resource
 * baselines live on each resource (board/repo/data_table `org_privilege`,
 * NULL = follow org) and are managed through the resource-grant routes, next
 * to the explicit user/team grants they interact with.
 */
export const visibilityDefaultsBodySchema = v.object({
  defaultResourcePrivilege: privilegeSchema,
});

export type VisibilityDefaultsBody = v.InferOutput<
  typeof visibilityDefaultsBodySchema
>;

export async function getVisibilityDefaults(organizationId: string) {
  const [organization] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ defaultResourcePrivilege: ResourcePrivilege }>`
        SELECT default_resource_privilege AS "defaultResourcePrivilege"
        FROM organization WHERE id = ${organizationId} LIMIT 1`,
    ),
  );
  if (!organization) {
    throw new HTTPException(404, { message: "Organization not found" });
  }
  return {
    defaultResourcePrivilege: organization.defaultResourcePrivilege,
    resourceTypes: RESOURCE_TYPES,
  };
}

export async function updateVisibilityDefaults(
  organizationId: string,
  body: VisibilityDefaultsBody,
) {
  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE organization
        SET default_resource_privilege = ${body.defaultResourcePrivilege}
        WHERE id = ${organizationId} RETURNING id`,
    ),
  );
  if (!updated) {
    throw new HTTPException(404, { message: "Organization not found" });
  }
  return getVisibilityDefaults(organizationId);
}
