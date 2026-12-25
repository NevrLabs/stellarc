import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

async function markAllNotificationsAsRead(userId: string) {
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE notification
        SET is_read = true, updated_at = ${new Date()}
        WHERE user_id = ${userId}`,
    ),
  );

  return { success: true };
}

export default markAllNotificationsAsRead;
