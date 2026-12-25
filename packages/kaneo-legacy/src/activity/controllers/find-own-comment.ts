import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import type { ActivityRow } from "../rows";

export const notTheAuthor = () =>
  new HTTPException(404, {
    message: "Comment not found or you are not the author",
  });

/** The comment as it is now. Only its author may change or delete it. */
export async function findOwnComment(userId: string, id: string) {
  const [comment] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<
        Pick<ActivityRow, "content" | "editHistory" | "taskId">
      >`SELECT content, edit_history AS "editHistory", task_id AS "taskId"
        FROM activity
        WHERE id = ${id} AND user_id = ${userId} AND type = 'comment'`,
    ),
  );
  if (!comment) throw notTheAuthor();
  return comment;
}

export async function findBoardId(taskId: string) {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ boardId: string }>`
        SELECT board_id AS "boardId" FROM task WHERE id = ${taskId}`,
    ),
  );
  return task?.boardId;
}
