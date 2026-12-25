import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { VIRTUAL_STATUSES } from "../validate-task-fields";

type TaskOrderUpdate = {
  id: string;
  position: number;
  status: string;
};

export function taskStatusColumnIds(
  columns: readonly { id: string; slug: string }[],
): Map<string, string | null> {
  const statuses = new Map<string, string | null>();
  for (const column of columns) {
    statuses.set(column.id, column.id);
    statuses.set(column.slug, column.id);
  }
  for (const status of VIRTUAL_STATUSES) statuses.set(status, null);
  return statuses;
}

export default async function reorderTasks(
  boardId: string,
  updates: TaskOrderUpdate[],
  userId: string,
) {
  const ids = updates.map((update) => update.id);
  if (new Set(ids).size !== ids.length) {
    throw new HTTPException(400, { message: "Duplicate task IDs" });
  }

  const [tasks, columns] = await Promise.all([
    runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`SELECT id FROM task
          WHERE board_id = ${boardId} AND id IN ${sql.in(ids)}`,
      ),
    ),
    runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ id: string; slug: string }>`
          SELECT id, slug FROM "column" WHERE board_id = ${boardId}`,
      ),
    ),
  ]);
  if (tasks.length !== updates.length) {
    throw new HTTPException(400, {
      message: "Every task must belong to the target board",
    });
  }

  const columnIds = taskStatusColumnIds(columns);
  if (updates.some((update) => !columnIds.has(update.status))) {
    throw new HTTPException(400, { message: "Invalid task status" });
  }

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE task SET
          column_id = incoming.column_id,
          position = incoming.position,
          status = incoming.status,
          updated_at = NOW()
        FROM (VALUES ${sql.csv(
          updates.map(
            (update) =>
              sql`(${update.id}::text, ${columnIds.get(update.status)}::text, ${PgTypes.int4(update.position)}, ${update.status}::text)`,
          ),
        )}) AS incoming(id, column_id, position, status)
        WHERE task.id = incoming.id AND task.board_id = ${boardId}`,
    ),
  );

  await publishEvent("task-relation.refresh", { boardId, userId });
  return { success: true, updatedCount: updates.length };
}
