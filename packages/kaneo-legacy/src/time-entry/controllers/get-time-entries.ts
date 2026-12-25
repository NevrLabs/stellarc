import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import type { TimeEntryRow } from "../rows";

async function getTimeEntriesByTaskId(taskId: string) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TimeEntryRow & { userName: string | null }>`
        SELECT entry.id, entry.task_id AS "taskId", entry.user_id AS "userId",
          "user".name AS "userName", entry.description,
          entry.start_time AS "startTime", entry.end_time AS "endTime",
          entry.duration, entry.created_at AS "createdAt",
          entry.updated_at AS "updatedAt"
        FROM time_entry entry LEFT JOIN "user" ON entry.user_id = "user".id
        WHERE entry.task_id = ${taskId}
        ORDER BY entry.start_time`,
    ),
  );
}

export default getTimeEntriesByTaskId;
