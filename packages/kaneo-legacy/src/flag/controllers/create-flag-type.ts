import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { FLAG_TYPE, type FlagTypeRow } from "../rows";

async function createFlagType({
  boardId,
  name,
  color,
  icon,
  position,
}: {
  boardId: string;
  name: string;
  color?: string | null;
  icon?: string | null;
  position?: number;
}) {
  const [board] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM board WHERE id = ${boardId} LIMIT 1`,
    ),
  );

  if (!board) {
    throw new HTTPException(404, { message: "Board not found" });
  }

  const [duplicate] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM flag_type
        WHERE board_id = ${boardId} AND name = ${name} LIMIT 1`,
    ),
  );

  if (duplicate) {
    throw new HTTPException(409, {
      message: "A flag type with this name already exists on this board",
    });
  }

  // `int4` refuses a fraction; a bare number would be rounded into the column.
  const [flagType] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<FlagTypeRow>`INSERT INTO flag_type
        (id, board_id, name, color, icon, position)
        VALUES (${createId()}, ${boardId}, ${name}, ${color ?? null},
          ${icon ?? null}, ${PgTypes.int4(position ?? 0)})
        RETURNING ${sql.literal(FLAG_TYPE)}`,
    ),
  );

  if (!flagType) {
    throw new HTTPException(500, { message: "Failed to create flag type" });
  }

  return flagType;
}

export default createFlagType;
