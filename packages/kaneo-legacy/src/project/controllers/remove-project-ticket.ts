import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { requireTicketAccess } from "../ticket-access";

/**
 * Remove a ticket from a Project. Only the association row is ever touched —
 * never the Task or its Board metadata. Absent membership returns 404 so the
 * operation is idempotent.
 */
export async function removeProjectTicket({
  projectId,
  taskId,
  userId,
}: {
  projectId: string;
  taskId: string;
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
          const [removed] = yield* sql`DELETE FROM project_ticket
            WHERE project_id = ${projectId} AND task_id = ${taskId}
            RETURNING id`;
          if (!removed)
            return yield* Effect.fail(
              new HTTPException(404, { message: "Membership not found" }),
            );
          return organizationId;
        }),
      );
    }),
  );

  await publishEvent("project.updated", { organizationId, projectId });
}

export default removeProjectTicket;
