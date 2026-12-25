import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { listColumns } from "../queries";

async function reorderColumns(
  boardId: string,
  columns: Array<{ id: string; position: number }>,
) {
  for (const col of columns) {
    // `int4` refuses a fraction; a bare number would be rounded into the column.
    const [updated] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`UPDATE "column"
          SET position = ${PgTypes.int4(col.position)}, updated_at = ${now()}
          WHERE id = ${col.id} AND board_id = ${boardId} RETURNING id`,
      ),
    );

    if (!updated) {
      throw new HTTPException(400, {
        message: `Column ${col.id} does not belong to this board`,
      });
    }
  }

  return runSql(listColumns(boardId));
}

export default reorderColumns;
