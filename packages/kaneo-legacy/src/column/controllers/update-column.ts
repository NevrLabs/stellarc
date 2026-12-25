import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { COLUMN, type ColumnRow, now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { findColumn } from "../queries";

async function updateColumn(
  id: string,
  data: {
    name?: string;
    icon?: string | null;
    color?: string | null;
    isFinal?: boolean;
  },
) {
  const [existing] = await runSql(findColumn(id));

  if (!existing) {
    throw new HTTPException(404, { message: "Column not found" });
  }

  const changes = {
    ...(data.name !== undefined && { name: data.name }),
    ...(data.icon !== undefined && { icon: data.icon }),
    ...(data.color !== undefined && { color: data.color }),
    ...(data.isFinal !== undefined && { is_final: data.isFinal }),
  };
  // The route answers 500 to an empty change.
  if (Object.keys(changes).length === 0) throw new Error("No values to set");

  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ColumnRow>`UPDATE "column"
        SET ${sql.update({ ...changes, updated_at: now() })}
        WHERE id = ${id} RETURNING ${sql.literal(COLUMN)}`,
    ),
  );

  if (!updated) {
    throw new HTTPException(500, { message: "Failed to update column" });
  }

  return updated;
}

export default updateColumn;
