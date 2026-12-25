import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

/** What the chat and webhook plugins tell of a task: nothing when it is not on
 * that board (any more). */
export async function findTaskOnBoard(taskId: string, boardId: string) {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        title: string;
        number: number | null;
        status: string;
        priority: string | null;
        columnName: string | null;
        boardId: string;
        boardName: string;
        organizationId: string;
      }>`SELECT task.id, task.title, task.number, task.status, task.priority,
          "column".name AS "columnName", board.id AS "boardId",
          board.name AS "boardName", board.organization_id AS "organizationId"
        FROM task JOIN board ON task.board_id = board.id
          LEFT JOIN "column" ON task.column_id = "column".id
            AND "column".board_id = board.id
        WHERE task.id = ${taskId} AND board.id = ${boardId}`,
    ),
  );
  return task;
}

export async function findUserName(userId: string | null) {
  if (!userId) return null;
  const [user] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ name: string }>`
        SELECT name FROM "user" WHERE id = ${userId}`,
    ),
  );
  return user?.name ?? null;
}
