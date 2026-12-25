import { createId } from "@paralleldrive/cuid2";
import { Array as Arr, Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { FLAG_TYPE, type FlagTypeRow } from "../rows";

export const DEFAULT_FLAG_TYPES = [
  { name: "Blocked", color: "#ef4444", icon: "ban", position: 0 },
  { name: "Need Approval", color: "#f59e0b", icon: "stamp", position: 1 },
  { name: "Need Help", color: "#3b82f6", icon: "life-buoy", position: 2 },
  {
    name: "Need Input",
    color: "#8b5cf6",
    icon: "message-circle-question",
    position: 3,
  },
] as const;

const listFlagTypes = (boardId: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<FlagTypeRow>`SELECT ${sql.literal(FLAG_TYPE)} FROM flag_type
      WHERE board_id = ${boardId} ORDER BY position, name`,
  );

/**
 * Board-wide flag vocabulary. Flag types are scoped to a single board, so the
 * query MUST be filtered by boardId or one board's flag types leak into
 * another. When a board has no flag types yet we lazily seed the four
 * defaults (Blocked / Need Approval / Need Help / Need Input) instead of
 * doing it in a migration, so existing boards pick them up on first read.
 */
async function getFlagTypesByBoardId(boardId: string) {
  const existing = await runSql(listFlagTypes(boardId));

  if (existing.length > 0) {
    return existing;
  }

  const [board] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM board WHERE id = ${boardId} LIMIT 1`,
    ),
  );

  if (!board) {
    throw new HTTPException(404, { message: "Board not found" });
  }

  const seeded = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<FlagTypeRow>`INSERT INTO flag_type ${sql.insert(
        Arr.map(DEFAULT_FLAG_TYPES, (flagType) => ({
          id: createId(),
          board_id: boardId,
          ...flagType,
        })),
      )} ON CONFLICT (board_id, name) DO NOTHING
        RETURNING ${sql.literal(FLAG_TYPE)}`,
    ),
  );

  if (seeded.length > 0) {
    return seeded;
  }

  return runSql(listFlagTypes(boardId));
}

export default getFlagTypesByBoardId;
