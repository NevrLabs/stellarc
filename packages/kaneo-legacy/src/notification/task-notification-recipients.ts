import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

/**
 * Users with a durable relationship to a ticket. Creation is canonicalized in
 * activity rather than duplicated in the task row; this intentionally matches
 * the "created" relation in My Tasks.
 */
export async function getTaskNotificationRecipientIds({
  taskId,
  actorId,
  directUserIds = [],
}: {
  taskId: string;
  actorId: string;
  directUserIds?: Array<string | null | undefined>;
}) {
  type UserRow = { userId: string | null };
  const [taskRows, activityUsers, followerRows] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      Effect.all([
        sql<UserRow>`
          SELECT assignee_id AS "userId" FROM task WHERE id = ${taskId}`,
        sql<UserRow>`SELECT DISTINCT activity.user_id AS "userId"
          FROM activity JOIN task ON activity.task_id = task.id
            JOIN board ON task.board_id = board.id
            JOIN organization_member member
              ON member.organization_id = board.organization_id
              AND member.user_id = activity.user_id
          WHERE activity.task_id = ${taskId}`,
        // KFL-339: explicit followers. Gated on org membership for the same
        // reason participants are — a user who lost access must stop receiving
        // mail even if their follow row survives.
        sql<UserRow>`SELECT follower.user_id AS "userId"
          FROM task_follower follower JOIN task ON follower.task_id = task.id
            JOIN board ON task.board_id = board.id
            JOIN organization_member member
              ON member.organization_id = board.organization_id
              AND member.user_id = follower.user_id
          WHERE follower.task_id = ${taskId}`,
      ]),
    ),
  );

  const task = taskRows[0];
  return mergeTaskNotificationRecipientIds({
    actorId,
    assigneeId: task?.userId,
    participantIds: activityUsers.map((row) => row.userId),
    followerIds: followerRows.map((row) => row.userId),
    directUserIds,
  });
}

export function getAssignmentNotificationRecipientIds({
  actorId,
  newAssigneeId,
}: {
  actorId: string;
  newAssigneeId?: string | null;
}) {
  return newAssigneeId && newAssigneeId !== actorId ? [newAssigneeId] : [];
}

export function mergeTaskNotificationRecipientIds({
  actorId,
  assigneeId,
  participantIds,
  directUserIds,
  followerIds = [],
}: {
  actorId: string;
  assigneeId?: string | null;
  participantIds: Array<string | null | undefined>;
  directUserIds: Array<string | null | undefined>;
  /**
   * KFL-339: users who explicitly follow the ticket. A follower has a durable
   * interest even when they never commented and are not the assignee, so they
   * are merged alongside participants rather than derived from activity.
   */
  followerIds?: Array<string | null | undefined>;
}) {
  const recipients = new Set<string>(
    [...participantIds, ...directUserIds, ...followerIds, assigneeId].filter(
      (id): id is string => Boolean(id),
    ),
  );
  recipients.delete(actorId);
  return Array.from(recipients);
}

export async function getTaskNotificationContext(taskId: string) {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        title: string;
        number: number | null;
        boardId: string;
        organizationId: string;
      }>`SELECT task.title, task.number, task.board_id AS "boardId",
          board.organization_id AS "organizationId"
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id = ${taskId}`,
    ),
  );

  return task ?? null;
}
