import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { getEffectiveTeamIdsForUser } from "../../team/effective-membership";
import { onVisibleBoards } from "../board-access";

export type MyTasksRelation =
  | "assigned"
  | "created"
  | "team"
  | "followed"
  | "all";

type MyTask = {
  id: string;
  title: string;
  number: number | null;
  status: string;
  priority: string | null;
  dueDate: Date | null;
  createdAt: Date;
  updatedAt: Date;
  boardId: string;
  boardName: string;
  boardSlug: string;
  boardArchivedAt: Date | null;
  organizationId: string;
  columnId: string | null;
  columnName: string | null;
  columnIcon: string | null;
  isFinal: boolean | null;
  assigneeId: string | null;
  assigneeName: string | null;
  teamId: string | null;
  milestoneId: string | null;
  milestoneName: string | null;
  flagged: boolean;
  flagName: string | null;
  flagColor: string | null;
};

type GetMyTasksOptions = {
  userId: string;
  /** Restrict to a single organization; omit for every org the user belongs to. */
  organizationId?: string;
  /**
   * Which relationship to the user a task must have.
   * - assigned: directly assigned to the user
   * - created:  the user raised it (derived from the `created` activity row)
   * - team:     assigned to a team the user belongs to
   * - all:      any of the above, plus tasks the user participated in
   */
  relation?: MyTasksRelation;
  /** Include tasks sitting in a final (done) column. Defaults to false. */
  includeCompleted?: boolean;
  limit?: number;
  offset?: number;
};

/**
 * Cross-board "My Tasks" list (#58).
 *
 * Scoped through `organization_member`, so a user can only ever see tasks in
 * organizations they still belong to — removing a member removes their access
 * with no separate cleanup — and through the board: what is hidden from the
 * user there is hidden here.
 *
 * Soft-deleted tasks (`deleted_at`) are excluded: trashed work is not "my
 * work", and the recycle bin has its own endpoint.
 */
async function getMyTasks({
  userId,
  organizationId,
  relation = "all",
  includeCompleted = false,
  limit = 100,
  offset = 0,
}: GetMyTasksOptions) {
  // Transitive: "my team's tasks" includes tasks assigned to ancestor teams
  // of the user's sub-teams (sub-team members count as parent-team members).
  const userTeamIds = await getEffectiveTeamIdsForUser(userId);

  const pageSize = Math.min(Math.max(limit, 1), 100);
  const firstRow = Math.max(offset, 0);

  const matching = Effect.map(SqlClient, (sql) => {
    const assignedToUser = sql`task.assignee_id = ${userId}`;
    const assignedToUserTeam = sql`task.team_assignee_id IN ${sql.in(userTeamIds)}`;

    // The task table has no author column; creation is recorded in the
    // activity feed as a `created` row, so authorship is derived from there
    // rather than guessed.
    const createdByUser = sql`EXISTS (
      SELECT 1 FROM activity WHERE activity.task_id = task.id
        AND activity.type = 'created' AND activity.user_id = ${userId})`;

    // "Related" is meaningful user data here: a user who commented on or
    // changed a ticket participated in it. Task-to-task relations have no
    // user identity, so treating them as a user relation would be fiction.
    const participatedByUser = sql`EXISTS (
      SELECT 1 FROM activity WHERE activity.task_id = task.id
        AND activity.user_id = ${userId} AND activity.type <> 'created')`;

    const followedByUser = sql`EXISTS (
      SELECT 1 FROM task_follower WHERE task_follower.task_id = task.id
        AND task_follower.user_id = ${userId})`;

    const relationFilter =
      relation === "assigned"
        ? assignedToUser
        : relation === "team"
          ? assignedToUserTeam
          : relation === "created"
            ? createdByUser
            : relation === "followed"
              ? followedByUser
              : sql.or([
                  assignedToUser,
                  assignedToUserTeam,
                  createdByUser,
                  participatedByUser,
                ]);

    const conditions = [
      // Membership gate: never leak tasks from an organization the user left.
      sql`EXISTS (
        SELECT 1 FROM organization_member
        WHERE organization_member.organization_id = board.organization_id
          AND organization_member.user_id = ${userId})`,
      sql`task.deleted_at IS NULL`,
      relationFilter,
    ];

    if (organizationId) {
      conditions.push(sql`board.organization_id = ${organizationId}`);
    }

    if (!includeCompleted) {
      conditions.push(
        sql`("column".is_final IS NULL OR "column".is_final = false)`,
      );
    }

    return sql.and(conditions);
  });

  // The boards these tasks are on, without those hidden from the user: a task
  // stays theirs when the board is closed to them, but they may not read it.
  const boards = await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql<{ boardId: string; organizationId: string }>`
        SELECT DISTINCT board.id AS "boardId",
          board.organization_id AS "organizationId"
        FROM task
        JOIN board ON task.board_id = board.id
        LEFT JOIN "column" ON task.column_id = "column".id
        WHERE ${yield* matching}`;
    }),
  );
  const visible = await Promise.all(
    [...new Set(boards.map((board) => board.organizationId))].map((id) =>
      onVisibleBoards(
        userId,
        id,
        boards.filter((board) => board.organizationId === id),
      ),
    ),
  );
  const boardIds = visible.flat().map((board) => board.boardId);

  const tasks = await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      // `boardArchivedAt` (KFL-190) marks tickets that live on an archived
      // board; `columnIcon` (#120) is a column's custom status icon.
      // A ticket is flagged when it has at least one unresolved flag, and shows
      // the newest one's name and colour. EXISTS and the scalar subqueries keep
      // one row per task, where a join would repeat it per active flag.
      return yield* sql<MyTask>`SELECT task.id, task.title, task.number,
          task.status, task.priority, task.due_date AS "dueDate",
          task.created_at AS "createdAt", task.updated_at AS "updatedAt",
          task.board_id AS "boardId", board.name AS "boardName",
          board.slug AS "boardSlug", board.archived_at AS "boardArchivedAt",
          board.organization_id AS "organizationId",
          task.column_id AS "columnId", "column".name AS "columnName",
          "column".icon AS "columnIcon", "column".is_final AS "isFinal",
          task.assignee_id AS "assigneeId", "user".name AS "assigneeName",
          task.team_assignee_id AS "teamId",
          task.milestone_id AS "milestoneId",
          milestone.name AS "milestoneName",
          EXISTS (
            SELECT 1 FROM task_flag
            WHERE task_flag.task_id = task.id AND task_flag.resolved_at IS NULL
          ) AS flagged,
          (
            SELECT flag_type.name FROM task_flag
            JOIN flag_type ON flag_type.id = task_flag.flag_type_id
            WHERE task_flag.task_id = task.id AND task_flag.resolved_at IS NULL
            ORDER BY task_flag.created_at DESC LIMIT 1
          ) AS "flagName",
          (
            SELECT flag_type.color FROM task_flag
            JOIN flag_type ON flag_type.id = task_flag.flag_type_id
            WHERE task_flag.task_id = task.id AND task_flag.resolved_at IS NULL
            ORDER BY task_flag.created_at DESC LIMIT 1
          ) AS "flagColor"
        FROM task
        JOIN board ON task.board_id = board.id
        LEFT JOIN "column" ON task.column_id = "column".id
        LEFT JOIN "user" ON task.assignee_id = "user".id
        LEFT JOIN milestone ON task.milestone_id = milestone.id
        WHERE ${yield* matching} AND task.board_id IN ${sql.in(boardIds)}
        ORDER BY task.updated_at DESC
        ${
          // As text: PostgreSQL refuses a fraction that way. A limit or offset
          // that is not a number is none at all.
          pageSize >= 0 ? sql`LIMIT ${String(pageSize)}` : sql``
        }
        ${firstRow ? sql`OFFSET ${String(firstRow)}` : sql``}`;
    }),
  );

  if (tasks.length === 0) return [];
  const labels = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        name: string;
        color: string;
        taskId: string | null;
      }>`SELECT id, name, color, task_id AS "taskId" FROM label
        WHERE task_id IN ${sql.in(tasks.map(({ id }) => id))}`,
    ),
  );
  const labelsByTask = new Map<string, Array<(typeof labels)[number]>>();
  for (const label of labels) {
    if (!label.taskId) continue;
    const existing = labelsByTask.get(label.taskId);
    if (existing) existing.push(label);
    else labelsByTask.set(label.taskId, [label]);
  }
  return tasks.map((task) => ({
    ...task,
    labels: (labelsByTask.get(task.id) ?? []).map(({ id, name, color }) => ({
      id,
      name,
      color,
    })),
  }));
}

export default getMyTasks;
