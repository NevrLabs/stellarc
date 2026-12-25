import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { NOTIFICATION, type NotificationRow } from "../rows";

async function markNotificationAsRead(id: string, userId: string) {
  // `notification` keeps `timestamptz`, unlike the other tables here.
  const [notification] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<NotificationRow>`UPDATE notification
        SET is_read = true, updated_at = ${new Date()}
        WHERE id = ${id} AND user_id = ${userId}
        RETURNING ${sql.literal(NOTIFICATION)}`,
    ),
  );

  if (!notification) {
    throw new HTTPException(404, {
      message: "Notification not found",
    });
  }

  return notification;
}

export default markNotificationAsRead;
