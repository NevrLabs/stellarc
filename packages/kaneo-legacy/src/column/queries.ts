import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { COLUMN, type ColumnRow } from "../../../kaneo/src/rows";

// `COLUMN` is a constant, so `sql.literal` may take it: nothing of a request is
// in it.

export const findColumn = (id: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<ColumnRow>`SELECT ${sql.literal(COLUMN)} FROM "column"
      WHERE id = ${id} LIMIT 1`,
  );

export const listColumns = (boardId: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<ColumnRow>`SELECT ${sql.literal(COLUMN)} FROM "column"
      WHERE board_id = ${boardId} ORDER BY position`,
  );
