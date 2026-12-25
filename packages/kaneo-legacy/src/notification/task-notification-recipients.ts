import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

/**
 * Users with a durable relationship to a ticket. Creation is canonicalized in
 * activity rather than duplicated in the task row; this intentionally matches
 * the "created" relation in My Tasks.
 *
 * Some of them may have left the organization or lost the board since:
 * `createNotification` asks that of everybody it is called for.
 */
export async function getTaskNotificationRecipientIds({
  taskId,
  actorId,
  directUserIds = [],
}: {
  taskId: string;
  actorId: string | null;
  directUserIds?: Array<string | null | undefined>;
}) {
  type UserRow = { userId: string | null };
  const [taskRows, activityUsers, followerRows] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      Effect.all([
        sql<UserRow>`
          SELECT assignee_id AS "userId" FROM task WHERE id = ${taskId}`,
        // GitHub and Gitea change a task without an actor: NULL here, so that
        // only its assignee and its followers hear of it.
        sql<UserRow>`SELECT DISTINCT user_id AS "userId"
          FROM activity WHERE task_id = ${taskId} AND user_id <> ${actorId}`,
        // KFL-339: explicit followers.
        sql<UserRow>`
          SELECT user_id AS "userId" FROM task_follower WHERE task_id = ${taskId}`,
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
  actorId: string | null;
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
  if (actorId) recipients.delete(actorId);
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
