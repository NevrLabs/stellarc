import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { getProjectMilestone } from "../project-projection";

/**
 * Explicitly complete an open milestone with server time and the current
 * actor. Repeating completion is idempotent and preserves the original
 * attribution/time: the guarded update only fires when completion is null.
 */
async function completeProjectMilestone(
  organizationId: string,
  projectId: string,
  milestoneId: string,
  userId: string,
) {
  const at = PgTypes.timestamp(new Date());
  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE project_milestone
        SET completed_at = ${at}, completed_by = ${userId}, updated_at = ${at}
        WHERE project_id = ${projectId} AND id = ${milestoneId}
          AND completed_at IS NULL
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

export default completeProjectMilestone;
