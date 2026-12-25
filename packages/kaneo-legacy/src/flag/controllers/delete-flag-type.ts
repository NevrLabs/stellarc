import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { FLAG_TYPE, type FlagTypeRow } from "../rows";

async function deleteFlagType(id: string) {
  const [deleted] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<FlagTypeRow>`DELETE FROM flag_type
        WHERE id = ${id} RETURNING ${sql.literal(FLAG_TYPE)}`,
    ),
  );

  if (!deleted) {
    throw new HTTPException(404, { message: "Flag type not found" });
  }

  return deleted;
}

export default deleteFlagType;
