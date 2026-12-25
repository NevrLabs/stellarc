import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { findProjectTicket } from "../project-projection";
import { requireMilestone, requireTicketAccess } from "../ticket-access";

/**
 * Scope a ticket into a Project. The same-organization proof and the
 * zero-or-one Project membership check both run inside the insert
 * transaction, so a foreign-org or already-scoped ticket can never leave a
 * partial association behind.
 */
export async function addProjectTicket({
  projectId,
  taskId,
  rank,
  projectMilestoneId,
  userId,
}: {
  projectId: string;
  taskId: string;
  rank: number | undefined;
  projectMilestoneId: string | null | undefined;
  userId: string;
}) {
  const organizationId = await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const organizationId = yield* requireTicketAccess(
            projectId,
            taskId,
            userId,
          );

          const [existing] = yield* sql`SELECT id FROM project_ticket
            WHERE task_id = ${taskId} LIMIT 1`;
          if (existing)
            return yield* Effect.fail(
              new HTTPException(409, {
                message: "Ticket is already scoped to a Project",
              }),
            );
          if (projectMilestoneId)
            yield* requireMilestone(projectId, projectMilestoneId);

          // `int4` refuses a fraction; a bare number would be rounded.
          yield* sql`INSERT INTO project_ticket
            (id, project_id, task_id, rank, added_by, project_milestone_id)
            VALUES (${createId()}, ${projectId}, ${taskId},
              ${PgTypes.int4(rank ?? 0)}, ${userId},
              ${projectMilestoneId ?? null})`;
          return organizationId;
        }),
      );
    }),
  );

  // Post-commit: refresh every Project consumer in this organization.
  await publishEvent("project.updated", { organizationId, projectId });

  const ticket = await findProjectTicket(
    organizationId,
    projectId,
    taskId,
    userId,
  );
  if (!ticket) {
    throw new HTTPException(500, { message: "Failed to load scoped ticket" });
  }
  return ticket;
}

export default addProjectTicket;
