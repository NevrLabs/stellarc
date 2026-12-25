import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { deliverNotification } from "../../notification-preferences/delivery";
import { NOTIFICATION, type NotificationRow } from "../rows";
import { whoMaySeeTask } from "../who-may-see-task";

async function createNotification({
  userId,
  title,
  content,
  type,
  eventData,
  resourceId,
  resourceType,
}: {
  userId: string;
  title?: string | null;
  content?: string | null;
  type?: string;
  eventData?: Record<string, unknown> | null;
  resourceId?: string;
  resourceType?: string;
}) {
  const taskChangeTypes = new Set([
    "task_status_changed",
    "task_title_changed",
    "task_description_changed",
    "task_priority_changed",
    "task_due_date_changed",
    "task_flag_raised",
    "task_flag_resolved",
    "task_unassigned",
    "task_moved",
    "task_label_assigned",
    "task_label_unassigned",
  ]);
  const preferenceKey =
    type === "task_assignee_changed" || type === "task_created"
      ? "taskAssignmentEnabled"
      : type === "task_comment" || type === "task_mention"
        ? "taskCommentEnabled"
        : taskChangeTypes.has(type ?? "")
          ? "taskStatusChangeEnabled"
          : type === "due_date_reminder" || type === "task_overdue"
            ? "dueDateReminderEnabled"
            : null;

  if (preferenceKey) {
    const [preference] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<Record<typeof preferenceKey, boolean>>`
          SELECT task_assignment_enabled AS "taskAssignmentEnabled",
            task_comment_enabled AS "taskCommentEnabled",
            task_status_change_enabled AS "taskStatusChangeEnabled",
            due_date_reminder_enabled AS "dueDateReminderEnabled"
          FROM user_notification_preference WHERE user_id = ${userId}`,
      ),
    );

    if (preference?.[preferenceKey] === false) {
      return null;
    }
  }

  // Here, so that no kind of notification forgets to ask: who left the
  // organization, or may not see the board, hears nothing of its tasks.
  if (
    resourceType === "task" &&
    resourceId &&
    (await whoMaySeeTask(resourceId, [userId])).length === 0
  ) {
    return null;
  }

  const [notification] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<NotificationRow>`INSERT INTO notification
        (id, user_id, title, content, type, event_data, resource_id,
          resource_type)
        VALUES (${createId()}, ${userId}, ${title ?? null}, ${content ?? null},
          ${type || "info"}, ${eventData ? PgTypes.jsonb(eventData) : null},
          ${resourceId || null}, ${resourceType || null})
        RETURNING ${sql.literal(NOTIFICATION)}`,
    ),
  );

  if (notification) {
    await publishEvent("notification.created", {
      notificationId: notification.id,
      userId,
    });
    void deliverNotification(notification.id).catch((error) => {
      console.error("Failed to deliver notification", {
        notificationId: notification.id,
        error,
      });
    });
  }

  return notification;
}

/** Tells several people the same, a few at a time: each is asked for, and all of
 * a busy task's followers at once would use up the connection pool. One that
 * fails keeps nobody else from hearing it, and is thrown when all are told. */
export async function notifyEach(
  userIds: string[],
  notification: Omit<Parameters<typeof createNotification>[0], "userId">,
) {
  const waiting = [...userIds];
  const failures: unknown[] = [];
  const tellNext = async () => {
    for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
      try {
        await createNotification({ ...notification, userId: id });
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all([tellNext(), tellNext(), tellNext(), tellNext()]);
  if (failures.length > 0) throw failures[0];
}

export default createNotification;
