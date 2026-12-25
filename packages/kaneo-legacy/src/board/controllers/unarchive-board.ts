import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { BOARD, type BoardRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { findBoard } from "../queries";

async function unarchiveBoard(id: string, organizationId: string) {
  const [existingBoard] = await runSql(findBoard(id, organizationId));

  if (!existingBoard) {
    throw new HTTPException(404, {
      message:
        "Board doesn't exist or doesn't belong to the specified organization",
    });
  }

  const [unarchivedBoard] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<BoardRow>`UPDATE board
        SET archived_at = NULL
        WHERE id = ${id} RETURNING ${sql.literal(BOARD)}`,
    ),
  );

  if (!unarchivedBoard) {
    throw new HTTPException(500, {
      message: "Failed to unarchive board",
    });
  }

  return unarchivedBoard;
}

export default unarchiveBoard;
