import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

export async function getAvatar(id: string) {
  const [avatar] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        mimeType: string;
        size: number;
        data: Uint8Array;
        updatedAt: Date;
      }>`SELECT id, mime_type AS "mimeType", size, data,
          updated_at AS "updatedAt"
        FROM user_avatar WHERE id = ${id} LIMIT 1`,
    ),
  );

  return avatar ?? null;
}

export default getAvatar;
