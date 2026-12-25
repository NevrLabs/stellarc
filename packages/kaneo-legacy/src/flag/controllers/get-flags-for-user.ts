import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { listAccessibleResourceIds } from "../../resource-access";
import { getEffectiveTeamIdsForUser } from "../../team/effective-membership";
import { mayEnter } from "../access";

type UserFlag = {
  id: string;
  taskId: string;
  taskTitle: string;
  taskNumber: number | null;
  boardId: string;
  boardName: string;
  organizationId: string;
  flagTypeId: string;
  flagTypeName: string;
  flagTypeColor: string | null;
  flagTypeIcon: string | null;
  flaggedBy: string | null;
  targetUserId: string | null;
  targetTeamId: string | null;
  note: string | null;
  createdAt: Date;
};

/**
 * Active flags aimed at the current user, either directly (targetUserId) or
 * via one of their teams (targetTeamId). Resolved flags are excluded, and so
 * are flags on a board that the user may not see: a flag carries its task's
 * title, and stays when its target leaves the organization.
 *
 * Note: boards belong directly to an organization in this schema — there is no
 * intermediate project table — so org scoping reads `board.organization_id`.
 */
async function getFlagsForUser(
  userId: string,
  organizationId?: string,
  apiKeyId?: string,
) {
  /*
    Transitive: a flag targeting a parent team reaches sub-team members too.
    Effective ids resolve across organizations, so re-scope to the requested
    organization the same way the old direct-membership join did.
  */
  const effectiveIds = await getEffectiveTeamIdsForUser(userId);
  const flags = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<UserFlag>`SELECT flag.id, flag.task_id AS "taskId",
          task.title AS "taskTitle", task.number AS "taskNumber",
          task.board_id AS "boardId", board.name AS "boardName",
          board.organization_id AS "organizationId",
          flag.flag_type_id AS "flagTypeId", flag_type.name AS "flagTypeName",
          flag_type.color AS "flagTypeColor", flag_type.icon AS "flagTypeIcon",
          flag.flagged_by AS "flaggedBy",
          flag.target_user_id AS "targetUserId",
          flag.target_team_id AS "targetTeamId", flag.note,
          flag.created_at AS "createdAt"
        FROM task_flag flag
          JOIN task ON flag.task_id = task.id
          JOIN board ON task.board_id = board.id
          JOIN flag_type ON flag.flag_type_id = flag_type.id
        WHERE flag.resolved_at IS NULL
          AND (flag.target_user_id = ${userId} OR flag.target_team_id IN (
            SELECT id FROM team WHERE id = ANY(${effectiveIds})
              ${organizationId ? sql`AND organization_id = ${organizationId}` : sql``}))
          ${organizationId ? sql`AND board.organization_id = ${organizationId}` : sql``}
        ORDER BY flag.created_at DESC`,
    ),
  );

  const boards = new Map<string, Set<string>>();
  for (const flag of flags) {
    const ids = boards.get(flag.organizationId) ?? new Set();
    boards.set(flag.organizationId, ids.add(flag.boardId));
  }
  const visible = new Set<string>();
  for (const [organization, ids] of boards) {
    if (!(await mayEnter(userId, organization, apiKeyId))) continue;
    for (const id of await listAccessibleResourceIds({
      organizationId: organization,
      resourceType: "board",
      userId,
      resourceIds: [...ids],
    }))
      visible.add(id);
  }

  return flags.filter((flag) => visible.has(flag.boardId));
}

export default getFlagsForUser;
