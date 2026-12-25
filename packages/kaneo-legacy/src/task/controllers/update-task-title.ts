import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TASK, type TaskRow } from "../rows";
import {
  decideTitleActivity,
  type TitleActivityRow,
} from "../title-activity-coalesce";
import { findTask } from "./find-task";

async function updateTaskTitle({
  id,
  title,
  currentUserId,
}: {
  id: string;
  title: string;
  currentUserId: string;
}) {
  const existingTask = await findTask(id);

  if (!existingTask) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  if (existingTask.title === title) return existingTask;

  // Audit history is not best-effort. Commit the title and its history row
  // atomically; event subscribers remain notifications/integrations only and
  // cannot make the audit trail disappear.
  const updatedTask = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const [task] = yield* sql<TaskRow>`UPDATE task SET ${sql.update({
            title,
            updated_at: PgTypes.timestamp(new Date()),
          })} WHERE id = ${id} RETURNING ${sql.literal(TASK)}`;

          if (!task) {
            return yield* Effect.fail(
              new HTTPException(500, {
                message: "Failed to update task title",
              }),
            );
          }

          // #108: a rename typed over several seconds should read as one entry,
          // not one row per pause. Extend this user's most recent title change
          // when it is still inside the coalesce window.
          const [previous] = yield* sql<TitleActivityRow>`
            SELECT id, user_id AS "userId", created_at AS "createdAt",
              event_data AS "eventData"
            FROM activity
            WHERE task_id = ${task.id} AND type = 'title_changed'
            ORDER BY created_at DESC LIMIT 1`;

          const decision = decideTitleActivity({
            previous: previous ?? null,
            currentUserId,
            now: new Date(),
          });

          if (decision.action === "update") {
            // Keep the run's original title as the starting point so the
            // collapsed entry reads "A → final", never "second-to-last → final".
            yield* sql`UPDATE activity SET ${sql.update({
              event_data: PgTypes.jsonb({
                oldTitle: decision.oldTitle,
                newTitle: title,
              }),
              updated_at: PgTypes.timestamp(new Date()),
            })} WHERE id = ${decision.activityId}`;
          } else {
            yield* sql`INSERT INTO activity ${sql.insert({
              id: createId(),
              task_id: task.id,
              type: "title_changed",
              user_id: currentUserId,
              content: null,
              event_data: PgTypes.jsonb({
                oldTitle: existingTask.title,
                newTitle: title,
              }),
            })}`;
          }

          return task;
        }),
      ),
    ),
  );

  await publishEvent("task.title_changed", {
    taskId: updatedTask.id,
    boardId: updatedTask.boardId,
    userId: currentUserId,
    oldTitle: existingTask.title,
    newTitle: title,
    type: "title_changed",
  });

  return updatedTask;
}

export default updateTaskTitle;
