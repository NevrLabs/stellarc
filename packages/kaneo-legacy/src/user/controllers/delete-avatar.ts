import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

export async function deleteAvatar(userId: string) {
  const deleted = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM user_avatar
        WHERE user_id = ${userId} RETURNING id`,
    ),
  );

  return { deleted: deleted.length > 0 };
}

export default deleteAvatar;
