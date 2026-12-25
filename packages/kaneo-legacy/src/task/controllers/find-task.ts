import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { TASK, type TaskRow } from "../rows";

/** The task as it is stored, also when it is in the trash. */
export async function findTask(id: string): Promise<TaskRow | undefined> {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`SELECT ${sql.literal(TASK)} FROM task
        WHERE id = ${id} LIMIT 1`,
    ),
  );
  return task;
}

/** The board's column for a status; null for a status without a column. */
export async function findColumnId(
  boardId: string,
  status: string,
): Promise<string | null> {
  const [column] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`SELECT id FROM "column"
        WHERE board_id = ${boardId} AND slug = ${status} LIMIT 1`,
    ),
  );
  return column?.id ?? null;
}
