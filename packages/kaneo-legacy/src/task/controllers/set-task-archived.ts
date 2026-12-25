import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { publishProjectTicketUpdates } from "../../project/publish-project-ticket-updates";
import { TASK, type TaskRow } from "../rows";
import { findTask } from "./find-task";

/**
 * #226: archive / unarchive a task.
 *
 * Archival is ORTHOGONAL to status. From the ticket correction:
 *
 *   "Archive is a separate status to hide it from all views. Archived item
 *    retains its status."
 *
 * So this only ever writes `archivedAt` and NEVER touches `status`. Unarchiving
 * therefore needs no stored "previous status" — the status was never disturbed,
 * so the task simply reappears wherever it already belonged.
 */
async function setTaskArchived({
  id,
  archived,
  currentUserId,
}: {
  id: string;
  archived: boolean;
  currentUserId: string;
}) {
  const existingTask = await findTask(id);

  if (!existingTask) {
    throw new HTTPException(404, { message: "Task not found" });
  }

  const alreadyInDesiredState = (existingTask.archivedAt != null) === archived;

  // Idempotent: re-archiving must not move the original archive timestamp, so
  // the backlog's ordering stays stable when a client retries.
  if (alreadyInDesiredState) {
    return existingTask;
  }

  const now = PgTypes.timestamp(new Date());
  const [updatedTask] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`UPDATE task SET ${sql.update({
        archived_at: archived ? now : null,
        archived_by: archived ? currentUserId : null,
        updated_at: now,
      })} WHERE id = ${id} RETURNING ${sql.literal(TASK)}`,
    ),
  );

  if (!updatedTask) {
    throw new HTTPException(500, {
      message: `Failed to ${archived ? "archive" : "unarchive"} task`,
    });
  }

  /*
    Status is unchanged, so this is deliberately NOT `task.status_changed` —
    emitting that would tell every listener the workflow state moved when it
    did not, and would corrupt the activity trail.
  */
  await publishEvent("task-relation.refresh", {
    boardId: updatedTask.boardId,
    userId: currentUserId,
  });

  await publishProjectTicketUpdates(updatedTask.id);

  return updatedTask;
}

export default setTaskArchived;
