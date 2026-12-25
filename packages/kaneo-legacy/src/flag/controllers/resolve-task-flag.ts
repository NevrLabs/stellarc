import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TASK_FLAG, type TaskFlagRow } from "../rows";

/**
 * Unflag a task. This is an UPDATE, never a DELETE: the row is kept as the
 * audit trail and we stamp who resolved it (resolvedBy) and when (resolvedAt).
 * Only currently-active flags (resolvedAt IS NULL) can be resolved, so a
 * second unflag can't overwrite the original resolver.
 */
async function resolveTaskFlag(
  id: string,
  resolvedBy: string,
  resolveNote: string,
) {
  const [flag] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ resolvedAt: Date | null }>`
        SELECT resolved_at AS "resolvedAt" FROM task_flag
        WHERE id = ${id} LIMIT 1`,
    ),
  );

  if (!flag) {
    throw new HTTPException(404, { message: "Flag not found" });
  }

  if (flag.resolvedAt) {
    throw new HTTPException(409, { message: "Flag is already resolved" });
  }

  const [resolved] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskFlagRow>`UPDATE task_flag
        SET resolved_at = ${now()}, resolved_by = ${resolvedBy},
          resolve_note = ${resolveNote}, updated_at = ${now()}
        WHERE id = ${id} AND resolved_at IS NULL
        RETURNING ${sql.literal(TASK_FLAG)}`,
    ),
  );

  if (!resolved) {
    throw new HTTPException(409, { message: "Flag is already resolved" });
  }

  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ boardId: string }>`SELECT board_id AS "boardId" FROM task
        WHERE id = ${resolved.taskId} LIMIT 1`,
    ),
  );

  // #107: the activity feed renders flag entries with the flag type's own
  // colour and icon. flag_resolved used to publish only the id, so a resolved
  // entry rendered as a colourless generic row next to its own flag_raised.
  const [flagType] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ name: string; color: string | null; icon: string | null }>`
        SELECT name, color, icon FROM flag_type
        WHERE id = ${resolved.flagTypeId} LIMIT 1`,
    ),
  );

  await publishEvent("task.flag_resolved", {
    boardId: task?.boardId,
    taskId: resolved.taskId,
    userId: resolvedBy,
    type: "flag_resolved",
    flagId: resolved.id,
    flagTypeId: resolved.flagTypeId,
    flagTypeName: flagType?.name,
    flagTypeColor: flagType?.color ?? null,
    flagTypeIcon: flagType?.icon ?? null,
    resolvedBy,
    resolveNote,
    targetUserId: resolved.targetUserId,
    targetTeamId: resolved.targetTeamId,
  });

  return resolved;
}

export default resolveTaskFlag;
