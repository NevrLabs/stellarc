import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { BOARD, type BoardRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { findBoard } from "../queries";

async function archiveBoard(id: string, organizationId: string) {
  const [existingBoard] = await runSql(findBoard(id, organizationId));

  if (!existingBoard) {
    throw new HTTPException(404, {
      message:
        "Board doesn't exist or doesn't belong to the specified organization",
    });
  }

  const [archivedBoard] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<BoardRow>`UPDATE board
        SET archived_at = ${PgTypes.timestamp(new Date())}
        WHERE id = ${id} RETURNING ${sql.literal(BOARD)}`,
    ),
  );

  if (!archivedBoard) {
    throw new HTTPException(500, {
      message: "Failed to archive board",
    });
  }

  return archivedBoard;
}

export default archiveBoard;
