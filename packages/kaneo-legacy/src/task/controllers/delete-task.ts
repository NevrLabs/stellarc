import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { publishProjectTicketUpdates } from "../../project/publish-project-ticket-updates";
import getTask from "./get-task";

/**
 * Soft-deletes a task: stamps `deletedAt`/`deletedBy` so the task drops out of
 * every normal read path but stays recoverable from the recycle bin until it is
 * purged (see `purge-trashed-tasks`) or permanently deleted.
 */
async function deleteTask(taskId: string, currentUserId: string) {
  const task = await getTask(taskId);

  const relations = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ sourceTaskId: string; targetTaskId: string }>`
        SELECT source_task_id AS "sourceTaskId",
          target_task_id AS "targetTaskId"
        FROM task_relation
        WHERE source_task_id = ${taskId} OR target_task_id = ${taskId}`,
    ),
  );

  const now = PgTypes.timestamp(new Date());
  const [deletedTask] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE task SET ${sql.update({
        deleted_at: now,
        deleted_by: currentUserId,
        updated_at: now,
      })} WHERE id = ${taskId} AND deleted_at IS NULL RETURNING id`,
    ),
  );

  if (!deletedTask) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  await publishEvent("task.deleted", {
    taskId: task.id,
    boardId: task.boardId,
    userId: currentUserId,
    title: task.title,
  });

  for (const relation of relations) {
    await publishEvent("task-relation.deleted", {
      boardId: task.boardId,
      userId: currentUserId,
      taskId: taskId,
      sourceTaskId: relation.sourceTaskId,
      targetTaskId: relation.targetTaskId,
    });
  }

  await publishProjectTicketUpdates(taskId);

  return task;
}

export default deleteTask;
