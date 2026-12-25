import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import createNotification from "../../notification/controllers/create-notification";
import { getTaskNotificationRecipientIds } from "../../notification/task-notification-recipients";
import { whoMaySeeTask } from "../../notification/who-may-see-task";
import { createGitHubItemComment } from "../../repo/controllers/manage-github-repo";
import ensureTaskFollowers from "../../task/controllers/ensure-task-followers";
import { parseMentionIds } from "../../utils/parse-mentions";
import { ACTIVITY, type ActivityRow } from "../rows";

async function createComment(taskId: string, userId: string, content: string) {
  const [activity] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ActivityRow>`INSERT INTO activity
        (id, task_id, type, user_id, content)
        VALUES (${createId()}, ${taskId}, 'comment', ${userId}, ${content})
        RETURNING ${sql.literal(ACTIVITY)}`,
    ),
  );

  if (!activity) {
    throw new HTTPException(500, {
      message: "Failed to create activity",
    });
  }

  const [user] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ name: string }>`
        SELECT name FROM "user" WHERE id = ${userId}`,
    ),
  );

  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        assigneeId: string | null;
        boardId: string;
        title: string;
        organizationId: string;
      }>`SELECT task.assignee_id AS "assigneeId", task.board_id AS "boardId",
          task.title, board.organization_id AS "organizationId"
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id = ${taskId}`,
    ),
  );

  if (task) {
    await publishEvent("comment.created", {
      ...activity,
      comment: content,
      authorName: user?.name ?? null,
      boardId: task.boardId,
    });
  }

  // Not when the integration mirrors the comment itself, by the link it made;
  // and only to the task's own organization, as the link stays when it moves.
  const [syncedIssue] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ repoId: string; number: number }>`
        SELECT repo_issue.repo_id AS "repoId", repo_issue.number
        FROM task_repo_item_link link
          JOIN repo_issue ON link.repo_issue_id = repo_issue.id
          JOIN repo ON repo_issue.repo_id = repo.id
            AND repo.organization_id = ${task?.organizationId ?? null}
        WHERE link.task_id = ${taskId} AND link.sync_enabled
          AND NOT EXISTS (SELECT 1 FROM external_link
            WHERE task_id = ${taskId} AND resource_type = 'issue')
        LIMIT 1`,
    ),
  );
  if (syncedIssue) {
    await createGitHubItemComment({
      repoId: syncedIssue.repoId,
      number: syncedIssue.number,
      body: content,
      userId,
    });
  }

  // Notify any organization members @mentioned in the comment (not the author).
  // A mention may name anybody, and also follows the task.
  const mentionedIds = await whoMaySeeTask(
    taskId,
    parseMentionIds(content).filter((id) => id !== userId),
  );
  await ensureTaskFollowers({
    taskId,
    userIds: [userId, ...mentionedIds],
  });
  for (const mentionedId of mentionedIds) {
    await createNotification({
      userId: mentionedId,
      type: "task_mention",
      eventData: {
        taskTitle: task?.title ?? null,
        mentionerName: user?.name ?? null,
        boardId: task?.boardId ?? null,
        organizationId: task?.organizationId ?? null,
      },
      resourceId: taskId,
      resourceType: "task",
    });
  }

  if (task) {
    const recipients = await getTaskNotificationRecipientIds({
      taskId,
      actorId: userId,
      directUserIds: [task.assigneeId],
    });
    const commentRecipients = recipients.filter(
      (recipientId) => !mentionedIds.includes(recipientId),
    );
    await Promise.all(
      commentRecipients.map((recipientId) =>
        createNotification({
          userId: recipientId,
          type: "task_comment",
          eventData: {
            taskTitle: task.title,
            commenterName: user?.name ?? null,
            commentPreview: content.slice(0, 160),
            boardId: task.boardId,
            organizationId: task.organizationId,
          },
          resourceId: taskId,
          resourceType: "task",
        }),
      ),
    );
  }

  return activity;
}

export default createComment;
