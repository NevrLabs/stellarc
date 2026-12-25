import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { findColumn } from "../queries";

async function deleteColumn(id: string) {
  const [existing] = await runSql(findColumn(id));

  if (!existing) {
    throw new HTTPException(404, { message: "Column not found" });
  }

  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM task WHERE column_id = ${id} LIMIT 1`,
    ),
  );

  if (task) {
    throw new HTTPException(409, {
      message:
        "Cannot delete column that contains tasks. Move or delete tasks first.",
    });
  }

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM "column" WHERE id = ${id}`,
    ),
  );

  return existing;
}

export default deleteColumn;
