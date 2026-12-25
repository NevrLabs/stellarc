import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { deleteOrphanedAssets } from "../../storage/cleanup-assets";
import { ACTIVITY, type ActivityRow } from "../rows";
import { findBoardId, findOwnComment, notTheAuthor } from "./find-own-comment";

async function updateComment(userId: string, id: string, content: string) {
  const existing = await findOwnComment(userId, id);

  const editHistory =
    existing.content === content
      ? existing.editHistory
      : [
          ...existing.editHistory,
          {
            content: existing.content ?? "",
            editedAt: new Date().toISOString(),
            userId,
          },
        ];
  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ActivityRow>`UPDATE activity
        SET content = ${content}, edit_history = ${PgTypes.jsonb(editHistory)},
          updated_at = ${PgTypes.timestamp(new Date())}
        WHERE id = ${id} AND user_id = ${userId} AND type = 'comment'
        RETURNING ${sql.literal(ACTIVITY)}`,
    ),
  );

  if (!updated) throw notTheAuthor();

  const boardId = await findBoardId(updated.taskId);

  if (boardId) {
    await publishEvent("comment.updated", {
      ...updated,
      boardId,
      userId,
    });
  }

  deleteOrphanedAssets(existing.content, content, {
    taskId: existing.taskId,
  }).catch(() => {});

  return updated;
}

export default updateComment;
