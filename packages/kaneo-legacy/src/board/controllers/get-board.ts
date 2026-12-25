import { Effect } from "effect";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { findBoard, withTasks } from "../queries";

async function getBoard(id: string, organizationId: string) {
  const [board] = await runSql(
    Effect.flatMap(findBoard(id, organizationId), withTasks),
  );

  if (!board) {
    throw new HTTPException(404, {
      message: "Board not found",
    });
  }

  return board;
}

export default getBoard;
