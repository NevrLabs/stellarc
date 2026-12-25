import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TIME_ENTRY, type TimeEntryRow } from "../rows";

async function createTimeEntry({
  taskId,
  userId,
  description,
  startTime,
  endTime,
  duration,
}: {
  taskId: string;
  userId: string;
  description?: string;
  startTime: Date;
  endTime?: Date;
  duration?: number;
}) {
  const [createdTimeEntry] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TimeEntryRow>`INSERT INTO time_entry
        (id, task_id, user_id, description, start_time, end_time, duration)
        VALUES (${createId()}, ${taskId}, ${userId}, ${description || ""},
          ${PgTypes.timestamp(startTime)},
          ${PgTypes.timestamp(endTime || null)}, ${duration || 0})
        RETURNING ${sql.literal(TIME_ENTRY)}`,
    ),
  );

  if (!createdTimeEntry) {
    throw new HTTPException(500, {
      message: "Failed to create time entry",
    });
  }

  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ userId: string | null; title: string }>`
        SELECT assignee_id AS "userId", title FROM task WHERE id = ${taskId}`,
    ),
  );

  await publishEvent("time-entry.created", {
    timeEntryId: createdTimeEntry.id,
    taskId: createdTimeEntry.taskId,
    userId,
    type: "create",
    content: "started time tracking",
    taskOwnerId: task?.userId,
    taskTitle: task?.title,
  });

  return createdTimeEntry;
}

export default createTimeEntry;
