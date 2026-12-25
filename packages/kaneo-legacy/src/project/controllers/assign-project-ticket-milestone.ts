import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { findProjectTicket } from "../project-projection";
import { requireMilestone, requireTicketAccess } from "../ticket-access";

/**
 * Assign/reassign/clear a Project Milestone on an already-scoped Project
 * Ticket. This is a mutation of the membership row, not of milestone CRUD or
 * the Task. The same-Project invariant is enforced atomically: the milestone
 * lookup is scoped to `projectId` inside the same transaction as the write, so
 * a cross-Project milestone can never be written.
 */
async function assignProjectTicketMilestone(
  organizationId: string,
  projectId: string,
  taskId: string,
  projectMilestoneId: string | null,
  userId: string,
) {
  await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* requireTicketAccess(projectId, taskId, userId);

          const [membership] = yield* sql<{ id: string }>`
            SELECT id FROM project_ticket
            WHERE project_id = ${projectId} AND task_id = ${taskId}
            LIMIT 1 FOR UPDATE`;
          if (!membership)
            return yield* Effect.fail(
              new HTTPException(404, { message: "Membership not found" }),
            );
          if (projectMilestoneId)
            yield* requireMilestone(projectId, projectMilestoneId);

          yield* sql`UPDATE project_ticket
            SET project_milestone_id = ${projectMilestoneId}
            WHERE id = ${membership.id}`;
        }),
      );
    }),
  );

  // Post-commit: refresh Project/Milestone/Ticket consumers in this org.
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

export default assignProjectTicketMilestone;
