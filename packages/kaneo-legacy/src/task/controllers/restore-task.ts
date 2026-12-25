import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { publishProjectTicketUpdates } from "../../project/publish-project-ticket-updates";
import { TASK, type TaskRow } from "../rows";

/**
 * Restores a soft-deleted task by clearing `deletedAt`/`deletedBy`.
 * Throws 404 when the task does not exist or is not in the trash.
 */
async function restoreTask(taskId: string, currentUserId: string) {
  const [restoredTask] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`UPDATE task SET ${sql.update({
        deleted_at: null,
        deleted_by: null,
        updated_at: PgTypes.timestamp(new Date()),
      })} WHERE id = ${taskId} AND deleted_at IS NOT NULL
        RETURNING ${sql.literal(TASK)}`,
    ),
  );

  if (!restoredTask) {
    throw new HTTPException(404, {
      message: "Trashed task not found",
    });
  }

  await publishEvent("task.restored", {
    taskId: restoredTask.id,
    boardId: restoredTask.boardId,
    userId: currentUserId,
    title: restoredTask.title,
  });

  await publishProjectTicketUpdates(restoredTask.id);

  return restoredTask;
}

export default restoreTask;
