import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

type TaskFlagDetail = {
  id: string;
  taskId: string;
  flagTypeId: string;
  flagTypeName: string;
  flagTypeColor: string | null;
  flagTypeIcon: string | null;
  flaggedBy: string | null;
  flaggedByName: string | null;
  targetUserId: string | null;
  targetUserName: string | null;
  targetTeamId: string | null;
  targetTeamName: string | null;
  note: string | null;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Flags on a task. `includeResolved=false` (the default) returns only ACTIVE
 * flags — resolved_at IS NULL. Dropping that filter would surface historical
 * flags as if the task were still flagged, so that condition is the
 * guard this endpoint lives or dies by.
 */
async function getTaskFlags(
  taskId: string | string[],
  includeResolved = false,
) {
  const flags = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskFlagDetail>`SELECT flag.id, flag.task_id AS "taskId",
          flag.flag_type_id AS "flagTypeId", flag_type.name AS "flagTypeName",
          flag_type.color AS "flagTypeColor", flag_type.icon AS "flagTypeIcon",
          flag.flagged_by AS "flaggedBy", raiser.name AS "flaggedByName",
          flag.target_user_id AS "targetUserId",
          target.name AS "targetUserName",
          flag.target_team_id AS "targetTeamId", team.name AS "targetTeamName",
          flag.note, flag.resolved_at AS "resolvedAt",
          flag.resolved_by AS "resolvedBy", resolver.name AS "resolvedByName",
          flag.created_at AS "createdAt", flag.updated_at AS "updatedAt"
        FROM task_flag flag
          JOIN flag_type ON flag.flag_type_id = flag_type.id
          LEFT JOIN "user" raiser ON flag.flagged_by = raiser.id
          LEFT JOIN "user" resolver ON flag.resolved_by = resolver.id
          LEFT JOIN "user" target ON flag.target_user_id = target.id
          LEFT JOIN team ON flag.target_team_id = team.id
        WHERE flag.task_id = ANY(${Array.isArray(taskId) ? taskId : [taskId]})
          ${includeResolved ? sql`` : sql`AND flag.resolved_at IS NULL`}
        ORDER BY flag_type.position, flag.created_at DESC`,
    ),
  );

  return [...flags];
}

export default getTaskFlags;
