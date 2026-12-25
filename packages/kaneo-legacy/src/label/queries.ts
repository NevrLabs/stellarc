import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { LABEL, type LabelRow, now } from "../../../kaneo/src/rows";
import { runSql } from "../database/effect-sql";
import { mayEditBoard } from "../repo/board-access";

// `LABEL` is a constant, so `sql.literal` may take it: nothing of a request is
// in it.

export const findLabel = (id: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<LabelRow>`SELECT ${sql.literal(LABEL)} FROM label
      WHERE id = ${id} LIMIT 1`,
  );

export const setLabelTask = (id: string, taskId: string | null) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<LabelRow>`UPDATE label
      SET task_id = ${taskId}, updated_at = ${now()}
      WHERE id = ${id} RETURNING ${sql.literal(LABEL)}`,
  );

export const removeLabel = (id: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<LabelRow>`DELETE FROM label
      WHERE id = ${id} RETURNING ${sql.literal(LABEL)}`,
  );

/** A task with its board and organization. */
export const findTask = (taskId: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<{ id: string; boardId: string; organizationId: string }>`
      SELECT task.id, task.board_id AS "boardId",
        board.organization_id AS "organizationId"
      FROM task JOIN board ON task.board_id = board.id
      WHERE task.id = ${taskId} LIMIT 1`,
  );

/** The task whose label changes, for who may edit its board. */
export async function requireEditableTask(taskId: string, userId: string) {
  const [task] = await runSql(findTask(taskId));
  if (
    !task ||
    !(await mayEditBoard(
      { userId, organizationId: task.organizationId },
      task.boardId,
    ))
  ) {
    throw new HTTPException(404, { message: "Task not found" });
  }
  return task;
}
