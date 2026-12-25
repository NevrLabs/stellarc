import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

/** Records that this reminder is sent. Nothing when it already was, also by a
 * run at the same moment: the id is for who may send it. */
export async function claimReminder(taskId: string, reminderType: string) {
  const [sent] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`INSERT INTO task_reminder_sent
        (id, task_id, reminder_type)
        VALUES (${createId()}, ${taskId}, ${reminderType})
        ON CONFLICT (task_id, reminder_type) DO NOTHING
        RETURNING id`,
    ),
  );
  return sent?.id;
}

/** It could not be delivered: the next run may try again. */
export async function releaseReminder(id: string) {
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM task_reminder_sent WHERE id = ${id}`,
    ),
  );
}
