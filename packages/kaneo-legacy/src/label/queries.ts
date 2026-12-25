import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { LABEL, type LabelRow, now } from "../../../kaneo/src/rows";
import { runSql } from "../database/effect-sql";
import { onlyVisible } from "../repo/board-access";
import { requireResourcePrivilege } from "../resource-access";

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

/** The task of a label, for who may do this with its board. */
export async function requireTask(
  taskId: string,
  userId: string,
  required: "view" | "edit",
) {
  const [task] = await runSql(findTask(taskId));
  if (
    !task ||
    !(await requireResourcePrivilege({
      organizationId: task.organizationId,
      resourceType: "board",
      resourceId: task.boardId,
      userId,
      required,
    }))
  ) {
    throw new HTTPException(404, { message: "Task not found" });
  }
  return task;
}

/** The task whose label changes. */
export const requireEditableTask = (taskId: string, userId: string) =>
  requireTask(taskId, userId, "edit");

/** Those of an organization's labels that are its own, or on a task whose board
 * the user may see, or edit. */
export async function labelsOnBoards(
  organizationId: string,
  userId: string,
  required: "view" | "edit",
  name?: string,
) {
  const labels = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<LabelRow & { boardId: string | null }>`
        SELECT ${sql.literal(LABEL)},
          (SELECT board_id FROM task WHERE id = label.task_id) AS "boardId"
        FROM label
        WHERE label.organization_id = ${organizationId}
          ${name === undefined ? sql`` : sql`AND label.name = ${name}`}`,
    ),
  );
  const onTasks = labels.filter((label) => label.boardId !== null);
  const allowed = new Set(
    await onlyVisible(
      { userId, organizationId },
      "board",
      onTasks,
      (label) => label.boardId as string,
      required,
    ),
  );
  return labels.filter((label) => !label.taskId || allowed.has(label));
}
