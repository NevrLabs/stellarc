import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono-openapi";
import * as v from "valibot";
import { runSql } from "../database/effect-sql";
import { publishEvent } from "../events";
import { RESOURCE_TABLES } from "../resource-access";
import { organizationAccess } from "../utils/organization-access-middleware";
import { requireOrganizationPermission } from "../utils/require-organization-permission";

const resourceTypeSchema = v.picklist([
  "board",
  "repo",
  "table",
  "project",
] as const);
const privilegeSchema = v.picklist(["view", "edit", "manage"] as const);
/**
 * Per-resource organization baseline: what ordinary members get with no
 * explicit grant. "none" hides the resource; null = follow the org default.
 */
const orgPrivilegeSchema = v.nullable(
  v.picklist(["none", "view", "edit", "manage"] as const),
);
const resourceParamsSchema = v.object({
  organizationId: v.string(),
  resourceType: resourceTypeSchema,
  resourceId: v.string(),
});
const grantBodySchema = v.object({
  principalType: v.picklist(["user", "team"] as const),
  principalId: v.string(),
  privilege: privilegeSchema,
});
const grantParamsSchema = v.object({
  ...resourceParamsSchema.entries,
  grantId: v.string(),
});

type ResourceParams = v.InferOutput<typeof resourceParamsSchema>;
type GrantBody = v.InferOutput<typeof grantBodySchema>;

type GrantRow = {
  id: string;
  organizationId: string;
  resourceType: string;
  resourceId: string;
  userId: string | null;
  teamId: string | null;
  privilege: string;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `resource_grant` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
const GRANT = `id, organization_id AS "organizationId",
  resource_type AS "resourceType", resource_id AS "resourceId",
  user_id AS "userId", team_id AS "teamId", privilege,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

async function validateResource(params: ResourceParams) {
  const [resource] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM ${sql(RESOURCE_TABLES[params.resourceType])}
        WHERE id = ${params.resourceId}
          AND organization_id = ${params.organizationId}
        LIMIT 1`,
    ),
  );
  if (!resource)
    throw new HTTPException(404, { message: "Resource not found" });
}

async function validatePrincipal(organizationId: string, body: GrantBody) {
  if (body.principalType === "user") {
    const [member] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`SELECT id FROM organization_member
          WHERE organization_id = ${organizationId}
            AND user_id = ${body.principalId}
          LIMIT 1`,
      ),
    );
    if (!member)
      throw new HTTPException(400, {
        message: "User is not an organization member",
      });
    return;
  }
  const [team] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM team
        WHERE organization_id = ${organizationId} AND id = ${body.principalId}
        LIMIT 1`,
    ),
  );
  if (!team)
    throw new HTTPException(400, {
      message: "Team does not belong to the organization",
    });
}

const resourceGrant = new Hono<{
  Variables: { userId: string; organizationId: string };
}>()
  .use(
    "/:organizationId/*",
    organizationAccess.fromParam("organizationId"),
    requireOrganizationPermission({ organization: ["manage_settings"] }),
  )
  .get(
    "/:organizationId/:resourceType/:resourceId",
    validator("param", resourceParamsSchema),
    async (c) => {
      const params = c.req.valid("param");
      await validateResource(params);
      const grants = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<GrantRow>`SELECT ${sql.literal(GRANT)}
            FROM resource_grant
            WHERE organization_id = ${params.organizationId}
              AND resource_type = ${params.resourceType}
              AND resource_id = ${params.resourceId}`,
        ),
      );
      return c.json(grants);
    },
  )
  .get(
    "/:organizationId/:resourceType/:resourceId/org-privilege",
    validator("param", resourceParamsSchema),
    async (c) => {
      const params = c.req.valid("param");
      const [resource] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ orgPrivilege: string | null }>`
            SELECT org_privilege AS "orgPrivilege"
            FROM ${sql(RESOURCE_TABLES[params.resourceType])}
            WHERE id = ${params.resourceId}
              AND organization_id = ${params.organizationId}
            LIMIT 1`,
        ),
      );
      if (!resource)
        throw new HTTPException(404, { message: "Resource not found" });
      return c.json({ orgPrivilege: resource.orgPrivilege ?? null });
    },
  )
  .put(
    "/:organizationId/:resourceType/:resourceId/org-privilege",
    validator("param", resourceParamsSchema),
    validator("json", v.object({ orgPrivilege: orgPrivilegeSchema })),
    async (c) => {
      const params = c.req.valid("param");
      const { orgPrivilege } = c.req.valid("json");
      const [updated] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ orgPrivilege: string | null }>`
            UPDATE ${sql(RESOURCE_TABLES[params.resourceType])}
            SET ${sql.update({
              org_privilege: orgPrivilege,
              // A board does not say when it was changed.
              ...(params.resourceType !== "board" && {
                updated_at: PgTypes.timestamp(new Date()),
              }),
            })}
            WHERE id = ${params.resourceId}
              AND organization_id = ${params.organizationId}
            RETURNING org_privilege AS "orgPrivilege"`,
        ),
      );
      if (!updated)
        throw new HTTPException(404, { message: "Resource not found" });
      // Who saves a project sends this value back: it must not be an old one.
      if (params.resourceType === "project")
        await publishEvent("project.updated", {
          organizationId: params.organizationId,
          projectId: params.resourceId,
        });
      return c.json({ orgPrivilege: updated.orgPrivilege ?? null });
    },
  )
  .put(
    "/:organizationId/:resourceType/:resourceId",
    validator("param", resourceParamsSchema),
    validator("json", grantBodySchema),
    async (c) => {
      const params = c.req.valid("param");
      const body = c.req.valid("json");
      await Promise.all([
        validateResource(params),
        validatePrincipal(params.organizationId, body),
      ]);
      const userId = body.principalType === "user" ? body.principalId : null;
      const teamId = body.principalType === "team" ? body.principalId : null;
      const [existing] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ id: string }>`SELECT id FROM resource_grant
            WHERE organization_id = ${params.organizationId}
              AND resource_type = ${params.resourceType}
              AND resource_id = ${params.resourceId}
              AND (user_id = ${userId} OR team_id = ${teamId})
            LIMIT 1`,
        ),
      );
      const [grant] = await runSql(
        Effect.flatMap(SqlClient, (sql) =>
          existing
            ? sql<GrantRow>`UPDATE resource_grant
                SET privilege = ${body.privilege},
                  updated_at = ${PgTypes.timestamp(new Date())}
                WHERE id = ${existing.id} RETURNING ${sql.literal(GRANT)}`
            : sql<GrantRow>`INSERT INTO resource_grant (id, organization_id,
                  resource_type, resource_id, user_id, team_id, privilege)
                VALUES (${createId()}, ${params.organizationId},
                  ${params.resourceType}, ${params.resourceId},
                  ${userId}, ${teamId}, ${body.privilege})
                RETURNING ${sql.literal(GRANT)}`,
        ),
      );
      return c.json(grant);
    },
  )
  .delete(
    "/:organizationId/:resourceType/:resourceId/:grantId",
    validator("param", grantParamsSchema),
    async (c) => {
      const params = c.req.valid("param");
      await validateResource(params);
      const [deleted] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ id: string }>`DELETE FROM resource_grant
            WHERE id = ${params.grantId}
              AND organization_id = ${params.organizationId}
              AND resource_type = ${params.resourceType}
              AND resource_id = ${params.resourceId}
            RETURNING id`,
        ),
      );
      if (!deleted)
        throw new HTTPException(404, { message: "Grant not found" });
      return c.json(deleted);
    },
  );

export default resourceGrant;
