import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { deleteOrphanedAssets } from "../../storage/cleanup-assets";
import { ACTIVITY, type ActivityRow } from "../rows";
import { findBoardId, findOwnComment, notTheAuthor } from "./find-own-comment";

async function deleteComment(userId: string, id: string) {
  const existing = await findOwnComment(userId, id);

  const [deletedComment] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ActivityRow>`DELETE FROM activity
        WHERE id = ${id} AND user_id = ${userId} AND type = 'comment'
        RETURNING ${sql.literal(ACTIVITY)}`,
    ),
  );

  if (!deletedComment) throw notTheAuthor();

  const boardId = await findBoardId(deletedComment.taskId);

  if (boardId) {
    await publishEvent("comment.deleted", {
      ...deletedComment,
      boardId,
      userId,
    });
  }

  deleteOrphanedAssets(existing.content, null, {
    taskId: existing.taskId,
  }).catch(() => {});

  return deletedComment;
}

export default deleteComment;
