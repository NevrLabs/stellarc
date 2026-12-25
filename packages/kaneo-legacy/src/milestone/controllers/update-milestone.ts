import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { MILESTONE, type MilestoneRow } from "../rows";

async function updateMilestone(
  boardId: string,
  id: string,
  updates: {
    name?: string;
    description?: string | null;
    dueDate?: string | null;
    status?: string;
    position?: number;
  },
) {
  const [existing] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<MilestoneRow>`SELECT ${sql.literal(MILESTONE)}
        FROM milestone WHERE id = ${id} AND board_id = ${boardId} LIMIT 1`,
    ),
  );

  if (!existing) {
    throw new HTTPException(404, { message: "Milestone not found" });
  }

  if (updates.name !== undefined && updates.name !== existing.name) {
    const duplicate = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`SELECT id FROM milestone
          WHERE board_id = ${boardId} AND name = ${updates.name}
            AND id <> ${id} LIMIT 1`,
      ),
    );

    if (duplicate.length > 0) {
      throw new HTTPException(409, {
        message: "A milestone with this name already exists on this board",
      });
    }
  }

  const nextStatus = updates.status ?? existing.status;

  // `int4` refuses a fraction; a bare number would be rounded into the column.
  const [milestone] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<MilestoneRow>`UPDATE milestone SET ${sql.update({
        ...(updates.name !== undefined ? { name: updates.name } : {}),
        ...(updates.description !== undefined
          ? { description: updates.description }
          : {}),
        ...(updates.dueDate !== undefined
          ? {
              due_date: updates.dueDate
                ? new Date(updates.dueDate).toISOString()
                : null,
            }
          : {}),
        ...(updates.status !== undefined ? { status: updates.status } : {}),
        ...(updates.position !== undefined
          ? { position: PgTypes.int4(updates.position) }
          : {}),
        completed_at:
          nextStatus === "completed"
            ? PgTypes.timestamp(existing.completedAt ?? new Date())
            : null,
        updated_at: now(),
      })} WHERE id = ${id} AND board_id = ${boardId}
        RETURNING ${sql.literal(MILESTONE)}`,
    ),
  );

  if (!milestone) {
    throw new HTTPException(404, { message: "Milestone not found" });
  }

  return milestone;
}

export default updateMilestone;
