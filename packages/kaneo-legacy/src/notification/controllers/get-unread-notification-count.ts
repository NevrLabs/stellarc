import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

async function getUnreadNotificationCount(userId: string) {
  const [result] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ count: number }>`SELECT count(*)::int AS count
        FROM notification WHERE user_id = ${userId} AND is_read = false`,
    ),
  );

  return result?.count ?? 0;
}

export default getUnreadNotificationCount;
