import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { publishProjectTicketUpdates } from "../../project/publish-project-ticket-updates";
import { deleteOrphanedAssets } from "../../storage/cleanup-assets";
import { TASK, type TaskRow } from "../rows";
import { assertValidTaskStatus } from "../validate-task-fields";
import { findAssigneeName } from "./find-assignee-name";
import { findColumnId, findTask } from "./find-task";

async function updateTask(
  id: string,
  title: string,
  status: string,
  startDate: Date | undefined,
  dueDate: Date | undefined,
  boardId: string,
  description: string,
  priority: string,
  position: number,
  userId: string | undefined,
  currentUserId: string,
  organizationId: string,
) {
  const existingTask = await findTask(id);

  if (!existingTask) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  if (boardId !== existingTask.boardId) {
    throw new HTTPException(400, {
      message: "Use the task move endpoint to move tasks between boards",
    });
  }

  await assertValidTaskStatus(status, boardId);

  // Who has the task already keeps it, also after leaving the organization.
  if (userId && userId !== existingTask.userId) {
    await findAssigneeName({ userId, organizationId });
  }

  const columnId = await findColumnId(boardId, status);

  const [updatedTask] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`UPDATE task SET ${sql.update({
        title,
        status,
        column_id: columnId,
        start_date: startDate?.toISOString() ?? null,
        due_date: dueDate?.toISOString() ?? null,
        board_id: boardId,
        description,
        priority,
        // As text: PostgreSQL refuses a fraction that way, and rounds a number.
        position: String(position),
        assignee_id: userId || null,
        updated_at: PgTypes.timestamp(new Date()),
      })} WHERE id = ${id} RETURNING ${sql.literal(TASK)}`,
    ),
  );

  if (!updatedTask) {
    throw new HTTPException(500, {
      message: "Failed to update task",
    });
  }

  if (existingTask.status !== status) {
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
  }

  await publishEvent("task.updated", {
    taskId: updatedTask.id,
    boardId: updatedTask.boardId,
    title: updatedTask.title,
    status: updatedTask.status,
    userId: currentUserId,
  });

  await publishProjectTicketUpdates(updatedTask.id);

  if (existingTask.description !== description) {
    deleteOrphanedAssets(existingTask.description, description, {
      taskId: id,
    }).catch(() => {});
  }

  return updatedTask;
}

export default updateTask;
