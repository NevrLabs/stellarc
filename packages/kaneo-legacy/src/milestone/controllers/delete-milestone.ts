import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { MILESTONE, type MilestoneRow } from "../rows";

async function deleteMilestone(boardId: string, id: string) {
  // Delete only after board ownership is proven by the predicate. The foreign
  // key clears task assignments with ON DELETE SET NULL; pre-clearing them
  // would let a mismatched boardId mutate another board before returning 404.
  const [milestone] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<MilestoneRow>`DELETE FROM milestone
        WHERE id = ${id} AND board_id = ${boardId}
        RETURNING ${sql.literal(MILESTONE)}`,
    ),
  );

  if (!milestone) {
    throw new HTTPException(404, { message: "Milestone not found" });
  }

  return milestone;
}

export default deleteMilestone;
