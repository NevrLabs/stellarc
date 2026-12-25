import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { findProjectById } from "../project-projection";

/**
 * Archive is orthogonal to lifecycle `status`: this touches ONLY
 * archivedAt/archivedBy, exactly like Board's archive endpoint.
 */
async function archiveProject(
  projectId: string,
  organizationId: string,
  userId: string,
) {
  const [existing] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM project
        WHERE id = ${projectId} AND organization_id = ${organizationId}
        LIMIT 1`,
    ),
  );
  if (!existing) {
    throw new HTTPException(404, { message: "Project not found" });
  }

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE project
        SET archived_at = ${now()}, archived_by = ${userId},
          updated_at = ${now()}
        WHERE id = ${projectId}`,
    ),
  );

  const project = await findProjectById(organizationId, projectId, userId);
  if (!project) {
    throw new HTTPException(500, {
      message: "Failed to load archived project",
    });
  }
  await publishEvent("project.archived", { organizationId, projectId });
  return project;
}

export default archiveProject;
