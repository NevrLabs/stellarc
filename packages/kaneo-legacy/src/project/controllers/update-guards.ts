import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { getResourcePrivilege, privilegeAllows } from "../../resource-access";

/**
 * Load the access-checked parent Project for an updates route.
 *
 * No-leak invariant: missing / cross-org / view-denied all return the
 * IDENTICAL 404 "Project not found" (mirrors resolve-project.ts).
 * `edit: true` additionally requires the edit privilege (post/edit/delete
 * update); `edit: false` only requires view.
 */
export async function requireAccessibleProject(options: {
  organizationId: string;
  projectId: string;
  userId: string;
  edit?: boolean;
}) {
  const [project] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM project
        WHERE id = ${options.projectId}
          AND organization_id = ${options.organizationId}
        LIMIT 1`,
    ),
  );
  if (!project) {
    throw new HTTPException(404, { message: "Project not found" });
  }

  const privilege = await getResourcePrivilege({
    organizationId: options.organizationId,
    resourceType: "project",
    resourceId: options.projectId,
    userId: options.userId,
  });
  if (!privilegeAllows(privilege, options.edit ? "edit" : "view")) {
    throw new HTTPException(404, { message: "Project not found" });
  }
}

/**
 * Author membership check: the author must STILL be a current member of the
 * organization — an author FK alone proves nothing about present membership
 * (a departed user's account still resolves). Same 404 as the project guard.
 */
export async function requireCurrentOrganizationMember(options: {
  organizationId: string;
  userId: string;
}) {
  const [membership] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM organization_member
        WHERE organization_id = ${options.organizationId}
          AND user_id = ${options.userId}
        LIMIT 1`,
    ),
  );
  if (!membership) {
    throw new HTTPException(404, { message: "Project not found" });
  }
}
