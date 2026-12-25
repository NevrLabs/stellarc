import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TASK, type TaskRow } from "../rows";
import { findTask } from "./find-task";

async function updateTaskPriority({
  id,
  priority,
  currentUserId,
}: {
  id: string;
  priority: string;
  currentUserId: string;
}) {
  const existingTask = await findTask(id);

  if (!existingTask) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  const [updatedTask] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`UPDATE task SET ${sql.update({
        priority,
        updated_at: PgTypes.timestamp(new Date()),
      })} WHERE id = ${id} RETURNING ${sql.literal(TASK)}`,
    ),
  );

  if (!updatedTask) {
    throw new HTTPException(500, {
      message: "Failed to update task priority",
    });
  }

  await publishEvent("task.priority_changed", {
    taskId: updatedTask.id,
    boardId: updatedTask.boardId,
    userId: currentUserId,
    oldPriority: existingTask.priority,
    newPriority: priority,
    title: updatedTask.title,
    type: "priority_changed",
  });

  return updatedTask;
}

export default updateTaskPriority;
