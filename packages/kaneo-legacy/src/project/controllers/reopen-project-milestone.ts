import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { getProjectMilestone } from "../project-projection";

/**
 * Reopen a completed milestone by clearing both completion fields. Repeating
 * reopen is idempotent: the guarded update only fires when completion is set.
 */
async function reopenProjectMilestone(
  organizationId: string,
  projectId: string,
  milestoneId: string,
  userId: string,
) {
  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE project_milestone
        SET completed_at = NULL, completed_by = NULL, updated_at = ${now()}
        WHERE project_id = ${projectId} AND id = ${milestoneId}
          AND completed_at IS NOT NULL
        RETURNING id`,
    ),
  );

  if (!updated) {
    const [existing] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`SELECT id FROM project_milestone
          WHERE project_id = ${projectId} AND id = ${milestoneId} LIMIT 1`,
      ),
    );
    if (!existing) {
      throw new HTTPException(404, { message: "Project not found" });
    }
  }

  await publishEvent("project.updated", { organizationId, projectId });

  const milestone = await getProjectMilestone(
    organizationId,
    projectId,
    milestoneId,
    userId,
  );
  if (!milestone) {
    throw new HTTPException(404, { message: "Project not found" });
  }
  return milestone;
}

export default reopenProjectMilestone;
