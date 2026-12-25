import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import getBoard from "./get-board";

async function deleteBoard(id: string, organizationId: string) {
  const existingBoard = await getBoard(id, organizationId);

  const [deletedBoard] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM board WHERE id = ${id} RETURNING id`,
    ),
  );

  if (!deletedBoard) {
    throw new HTTPException(500, {
      message: "Failed to delete board",
    });
  }

  return existingBoard;
}

export default deleteBoard;
