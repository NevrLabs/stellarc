import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { FLAG_TYPE, type FlagTypeRow } from "../rows";

async function updateFlagType(
  id: string,
  values: {
    name?: string;
    color?: string | null;
    icon?: string | null;
    position?: number;
  },
) {
  // `int4` refuses a fraction; a bare number would be rounded into the column.
  const [updated] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<FlagTypeRow>`UPDATE flag_type SET ${sql.update({
        ...(values.name !== undefined && { name: values.name }),
        ...(values.color !== undefined && { color: values.color }),
        ...(values.icon !== undefined && { icon: values.icon }),
        ...(values.position !== undefined && {
          position: PgTypes.int4(values.position),
        }),
        updated_at: now(),
      })} WHERE id = ${id} RETURNING ${sql.literal(FLAG_TYPE)}`,
    ),
  );

  if (!updated) {
    throw new HTTPException(404, { message: "Flag type not found" });
  }

  return updated;
}

export default updateFlagType;
