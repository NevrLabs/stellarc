import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";

async function deleteGithubIntegration(boardId: string) {
  const deleted = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM integration
        WHERE board_id = ${boardId} AND type = 'github' RETURNING id`,
    ),
  );

  if (deleted.length === 0) {
    throw new HTTPException(404, { message: "GitHub integration not found" });
  }

  return { success: true, message: "GitHub integration deleted" };
}

export default deleteGithubIntegration;
