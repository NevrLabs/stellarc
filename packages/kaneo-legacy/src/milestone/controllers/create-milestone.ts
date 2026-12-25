import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { MILESTONE, type MilestoneRow } from "../rows";

async function createMilestone({
  boardId,
  name,
  description,
  dueDate,
  status,
}: {
  boardId: string;
  name: string;
  description?: string | null;
  dueDate?: string | null;
  status?: string;
}) {
  const [board] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM board WHERE id = ${boardId} LIMIT 1`,
    ),
  );

  if (!board) {
    throw new HTTPException(404, { message: "Board not found" });
  }

  const existing = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM milestone
        WHERE board_id = ${boardId} AND name = ${name} LIMIT 1`,
    ),
  );

  if (existing.length > 0) {
    throw new HTTPException(409, {
      message: "A milestone with this name already exists on this board",
    });
  }

  const [milestone] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<MilestoneRow>`INSERT INTO milestone
        (id, board_id, name, description, due_date, status)
        VALUES (${createId()}, ${boardId}, ${name}, ${description ?? null},
          ${dueDate ? new Date(dueDate).toISOString() : null},
          ${status ?? "planned"})
        RETURNING ${sql.literal(MILESTONE)}`,
    ),
  );

  if (!milestone) {
    throw new HTTPException(500, { message: "Failed to create milestone" });
  }

  return milestone;
}

export default createMilestone;
