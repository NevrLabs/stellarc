import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { buildAvatarUrl, decodeAvatarUpload } from "../avatar";

export async function saveAvatar({
  userId,
  contentType,
  data,
}: {
  userId: string;
  contentType: string;
  data: string;
}) {
  const { mimeType, bytes } = decodeAvatarUpload({ contentType, data });

  // A new id is a new address, so no cache shows the old picture.
  const [saved] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`
        INSERT INTO user_avatar (id, user_id, mime_type, size, data)
        VALUES (${createId()}, ${userId}, ${mimeType}, ${bytes.length}, ${bytes})
        ON CONFLICT (user_id) DO UPDATE SET id = excluded.id,
          mime_type = excluded.mime_type, size = excluded.size,
          data = excluded.data, updated_at = ${PgTypes.timestamp(new Date())}
        RETURNING id`,
    ),
  );

  if (!saved) {
    throw new Error("Failed to store avatar");
  }

  return { id: saved.id, url: buildAvatarUrl(saved.id), size: bytes.length };
}

export default saveAvatar;
