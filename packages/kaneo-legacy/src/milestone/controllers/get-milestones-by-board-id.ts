import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { MILESTONE, type MilestoneRow } from "../rows";

/**
 * Milestones are BOARD-SCOPED. The boardId filter below is the scoping
 * guarantee: a caller must never see milestones belonging to another board.
 */
function getMilestonesByBoardId(boardId: string) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<MilestoneRow>`SELECT ${sql.literal(MILESTONE)}
        FROM milestone WHERE board_id = ${boardId}
        ORDER BY position, created_at`,
    ),
  );
}

export default getMilestonesByBoardId;
