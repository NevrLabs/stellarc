import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { MILESTONE, type MilestoneRow } from "../rows";

async function getMilestone(boardId: string, id: string) {
  const [milestone] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<MilestoneRow>`SELECT ${sql.literal(MILESTONE)}
        FROM milestone WHERE id = ${id} AND board_id = ${boardId} LIMIT 1`,
    ),
  );

  if (!milestone) {
    throw new HTTPException(404, { message: "Milestone not found" });
  }

  return milestone;
}

export default getMilestone;
