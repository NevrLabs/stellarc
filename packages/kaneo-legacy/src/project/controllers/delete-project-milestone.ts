import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";

/**
 * Delete a Project Milestone. Memberships and Tickets are never touched: the
 * assignment is cleared transactionally (a single-column FK also SET NULLs on
 * delete, but we clear explicitly so the invariant never depends on FK nuance)
 * before the milestone row is removed.
 */
async function deleteProjectMilestone(
  organizationId: string,
  projectId: string,
  milestoneId: string,
) {
  await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const [milestone] = yield* sql`SELECT id FROM project_milestone
            WHERE project_id = ${projectId} AND id = ${milestoneId} LIMIT 1`;
          if (!milestone)
            return yield* Effect.fail(
              new HTTPException(404, { message: "Project not found" }),
            );

          yield* sql`UPDATE project_ticket SET project_milestone_id = NULL
            WHERE project_id = ${projectId}
              AND project_milestone_id = ${milestoneId}`;
          yield* sql`DELETE FROM project_milestone
            WHERE project_id = ${projectId} AND id = ${milestoneId}`;
        }),
      );
    }),
  );

  await publishEvent("project.updated", { organizationId, projectId });
  return { ok: true };
}

export default deleteProjectMilestone;
