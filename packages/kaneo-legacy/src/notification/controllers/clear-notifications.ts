import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

async function clearNotifications(userId: string) {
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM notification WHERE user_id = ${userId}`,
    ),
  );

  return { success: true };
}

export default clearNotifications;
