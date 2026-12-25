import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { ACTIVITY, type ActivityRow } from "../rows";

async function createActivity(
  taskId: string,
  type: string,
  userId: string,
  content: string | null,
  eventData?: Record<string, unknown> | null,
) {
  const [activity] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ActivityRow>`INSERT INTO activity
        (id, task_id, type, user_id, content, event_data)
        VALUES (${createId()}, ${taskId}, ${type}, ${userId ?? null},
          ${content ?? null},
          ${eventData ? PgTypes.jsonb(eventData) : null})
        RETURNING ${sql.literal(ACTIVITY)}`,
    ),
  );
  return activity;
}

export default createActivity;
