import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { findAssigneeName } from "../../task/controllers/find-assignee-name";
import { TASK_FLAG, type TaskFlagRow } from "../rows";

/**
 * Raise a flag on a task. Flags are entirely separate from task.status — this
 * never touches the task row. A flag is raised BY `flaggedBy` and aimed AT
 * exactly one of a user or a team.
 */
async function raiseTaskFlag({
  taskId,
  flagTypeId,
  flaggedBy,
  targetUserId,
  targetTeamId,
  note,
}: {
  taskId: string;
  flagTypeId: string;
  flaggedBy: string;
  targetUserId?: string | null;
  targetTeamId?: string | null;
  note?: string | null;
}) {
  if (Boolean(targetUserId) === Boolean(targetTeamId)) {
    throw new HTTPException(400, {
      message: "A flag must target exactly one of targetUserId or targetTeamId",
    });
  }

  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; boardId: string; organizationId: string }>`
        SELECT task.id, task.board_id AS "boardId",
          board.organization_id AS "organizationId"
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id = ${taskId} LIMIT 1`,
    ),
  );

  if (!task) {
    throw new HTTPException(404, { message: "Task not found" });
  }

  const [flagType] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ name: string; color: string | null; icon: string | null }>`
        SELECT name, color, icon FROM flag_type
        WHERE id = ${flagTypeId} AND board_id = ${task.boardId} LIMIT 1`,
    ),
  );

  if (!flagType) {
    throw new HTTPException(404, {
      message: "Flag type not found on this board",
    });
  }

  await findAssigneeName({
    userId: targetUserId,
    teamId: targetTeamId,
    organizationId: task.organizationId,
  });

  // Don't stack duplicate active flags of the same type at the same target.
  const [existing] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM task_flag
        WHERE task_id = ${taskId} AND flag_type_id = ${flagTypeId}
          AND resolved_at IS NULL
          AND ${
            targetUserId
              ? sql`target_user_id = ${targetUserId}`
              : sql`target_team_id = ${targetTeamId}`
          }
        LIMIT 1`,
    ),
  );

  if (existing) {
    throw new HTTPException(409, {
      message: "This flag is already active for that target",
    });
  }

  const [flag] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskFlagRow>`INSERT INTO task_flag
        (id, task_id, flag_type_id, flagged_by, target_user_id, target_team_id,
          note)
        VALUES (${createId()}, ${taskId}, ${flagTypeId}, ${flaggedBy},
          ${targetUserId ?? null}, ${targetTeamId ?? null}, ${note ?? null})
        RETURNING ${sql.literal(TASK_FLAG)}`,
    ),
  );

  if (!flag) {
    throw new HTTPException(500, { message: "Failed to raise flag" });
  }

  await publishEvent("task.flag_raised", {
    boardId: task.boardId,
    taskId: task.id,
    userId: flaggedBy,
    type: "flag_raised",
    flagId: flag.id,
    flagTypeId,
    flagTypeName: flagType.name,
    flagTypeColor: flagType.color ?? null,
    flagTypeIcon: flagType.icon ?? null,
    targetUserId: flag.targetUserId,
    targetTeamId: flag.targetTeamId,
    note: flag.note,
  });

  return flag;
}

export default raiseTaskFlag;
