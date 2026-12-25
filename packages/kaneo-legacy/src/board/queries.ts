import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  BOARD,
  type BoardRow,
  TASK,
  type TaskRow,
} from "../../../kaneo/src/rows";

// `BOARD` and `TASK` are constants, so `sql.literal` may take them: nothing of a
// request is in them.

/** A board, if it is this organization's. */
export const findBoard = (id: string, organizationId: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql<BoardRow>`SELECT ${sql.literal(BOARD)} FROM board
      WHERE id = ${id} AND organization_id = ${organizationId} LIMIT 1`,
  );

/** The boards, each with all of its tasks. */
export const withTasks = (boards: ReadonlyArray<BoardRow>) =>
  Effect.gen(function* () {
    if (boards.length === 0) return [];
    const sql = yield* SqlClient;
    const tasks = yield* sql<TaskRow>`SELECT ${sql.literal(TASK)} FROM task
      WHERE board_id = ANY(${boards.map((board) => board.id)})`;
    const byBoard = new Map<string, TaskRow[]>(
      boards.map((board) => [board.id, []]),
    );
    for (const task of tasks) byBoard.get(task.boardId)?.push(task);
    return boards.map((board) => ({
      ...board,
      tasks: byBoard.get(board.id) ?? [],
    }));
  });
