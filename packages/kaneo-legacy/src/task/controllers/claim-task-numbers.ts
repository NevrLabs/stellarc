import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";

/**
 * Reserves `count` consecutive task numbers on a board.
 *
 * #127: the board's `lastTaskNumber` is a counter, but `task.number` is also
 * protected by a `(board_id, number)` unique constraint. If any path ever
 * writes a task number without advancing the counter — a restore, an import
 * that failed midway, a direct insert — the counter falls behind the real
 * maximum and the next create hands out a number that already exists. The
 * insert then dies on the unique constraint and the request 500s, permanently,
 * for that board: every retry claims the same colliding number.
 *
 * That is exactly what happened to one board (counter 12, max task number 13).
 * So the claim is written to be self-healing: it advances the counter to at
 * least the board's real maximum before reserving, in a single statement so
 * concurrent claims still serialise on the row lock.
 *
 * This is the claim as an Effect, for a caller that has a transaction open.
 */
export const claimNumbers = (boardId: string, count: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    // GREATEST(counter, COALESCE(max(number), 0)) + count, evaluated atomically
    // against the row being updated, so a drifted counter self-corrects instead
    // of colliding forever.
    const [updated] = yield* sql<{ lastTaskNumber: number }>`
      UPDATE board SET last_task_number = GREATEST(
        board.last_task_number,
        COALESCE(
          (SELECT MAX(task.number) FROM task WHERE task.board_id = board.id),
          0
        )
      ) + ${count}
      WHERE board.id = ${boardId}
      RETURNING board.last_task_number AS "lastTaskNumber"`;

    if (!updated) {
      return yield* Effect.fail(
        new HTTPException(404, { message: "Board not found" }),
      );
    }

    return updated.lastTaskNumber - count + 1;
  });

async function claimTaskNumbers(boardId: string, count: number) {
  return runSql(claimNumbers(boardId, count));
}

export async function claimTaskNumber(boardId: string) {
  return claimTaskNumbers(boardId, 1);
}

export default claimTaskNumbers;
