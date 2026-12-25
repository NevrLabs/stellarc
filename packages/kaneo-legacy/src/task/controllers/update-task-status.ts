import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { publishProjectTicketUpdates } from "../../project/publish-project-ticket-updates";
import { TASK, type TaskRow } from "../rows";
import { CLOSED_STATUS_SLUGS } from "../status-taxonomy";
import { sealDescriptionHistory } from "../utils/description-history";
import { assertValidTaskStatus } from "../validate-task-fields";
import { findColumnId, findTask } from "./find-task";

/**
 * Statuses that end a task's active editing session.
 *
 * #226: sourced from the taxonomy, so the new terminal outcomes (Canceled,
 * Duplicate) seal history exactly like Done. `archived` is gone — archiving is
 * `task.archived_at` now and does not change status, so it cannot end the
 * editing session by itself.
 */
const CLOSED_STATUSES = new Set(CLOSED_STATUS_SLUGS);

async function updateTaskStatus({
  id,
  status,
  currentUserId,
}: {
  id: string;
  status: string;
  currentUserId: string;
}) {
  const existingTask = await findTask(id);

  if (!existingTask) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  await assertValidTaskStatus(status, existingTask.boardId);

  const columnId = await findColumnId(existingTask.boardId, status);

  // Closing the task ends the compression window, so the newest revision is
  // sealed and a later edit starts a fresh history entry.
  const shouldSeal =
    CLOSED_STATUSES.has(status) && !CLOSED_STATUSES.has(existingTask.status);

  const [updatedTask] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`UPDATE task SET ${sql.update({
        status,
        column_id: columnId,
        ...(shouldSeal && {
          description_history: PgTypes.jsonb(
            sealDescriptionHistory(
              existingTask.descriptionHistory,
              currentUserId,
            ),
          ),
        }),
        updated_at: PgTypes.timestamp(new Date()),
      })} WHERE id = ${id} RETURNING ${sql.literal(TASK)}`,
    ),
  );

  if (!updatedTask) {
    throw new HTTPException(500, {
      message: "Failed to update task status",
    });
  }

  await publishEvent("task.status_changed", {
    taskId: updatedTask.id,
    boardId: updatedTask.boardId,
    userId: currentUserId,
    oldStatus: existingTask.status,
    newStatus: status,
    title: updatedTask.title,
    assigneeId: updatedTask.userId,
    type: "status_changed",
  });

  await publishEvent("task-relation.refresh", {
    boardId: updatedTask.boardId,
    userId: currentUserId,
  });

  await publishProjectTicketUpdates(updatedTask.id);

  return updatedTask;
}

export default updateTaskStatus;
