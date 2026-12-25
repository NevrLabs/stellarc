import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import createNotification from "../notification/controllers/create-notification";
import { REMINDER_WINDOW_MINUTES } from "./reminder-timing";
import { claimReminder } from "./sent-reminders";

type ReminderType = "configured_before" | "overdue";

const MINUTE_MS = 60 * 1000;

function buildWindows(now: Date) {
  const nowMs = now.getTime();

  return {
    upcoming: {
      start: new Date(nowMs - REMINDER_WINDOW_MINUTES * MINUTE_MS),
      end: now,
      type: "configured_before" as ReminderType,
      notificationType: "due_date_reminder" as const,
    },
    overdue: {
      end: now,
      start: new Date(nowMs - 10 * MINUTE_MS),
      type: "overdue" as ReminderType,
      notificationType: "task_overdue" as const,
    },
  };
}

type DueTask = {
  id: string;
  title: string;
  userId: string;
  dueDate: Date;
  leadTimeMinutes: number | null;
};

async function getTasksNeedingReminder(
  windowStart: Date,
  windowEnd: Date,
  reminderType: ReminderType,
) {
  return runSql(
    Effect.flatMap(SqlClient, (sql) => {
      const moment =
        reminderType === "configured_before"
          ? sql`task.due_date - COALESCE(
              preference.due_date_reminder_lead_time_minutes, 1440
            ) * interval '1 minute'`
          : sql`task.due_date`;
      // Exclude tasks in final columns (completed); include tasks with no column
      return sql<DueTask>`SELECT task.id, task.title,
          task.assignee_id AS "userId", task.due_date AS "dueDate",
          preference.due_date_reminder_lead_time_minutes AS "leadTimeMinutes"
        FROM task LEFT JOIN "column" ON task.column_id = "column".id
          LEFT JOIN user_notification_preference preference
            ON preference.user_id = task.assignee_id
        WHERE task.assignee_id IS NOT NULL
          AND ${moment} BETWEEN ${PgTypes.timestamp(windowStart)}
            AND ${PgTypes.timestamp(windowEnd)}
          AND NOT EXISTS (SELECT 1 FROM task_reminder_sent sent
            WHERE sent.task_id = task.id
              AND sent.reminder_type = ${reminderType})
          AND preference.due_date_reminder_enabled IS NOT FALSE
          AND "column".is_final IS NOT TRUE`;
    }),
  );
}

async function processReminder(
  task: DueTask,
  reminderType: ReminderType,
  notificationType: "due_date_reminder" | "task_overdue",
) {
  // Insert sent record first — if it already exists, skip notification
  try {
    if (!(await claimReminder(task.id, reminderType))) return;
  } catch (error) {
    console.error("Failed to record due date reminder", {
      taskId: task.id,
      reminderType,
      error,
    });
    return;
  }

  await createNotification({
    userId: task.userId,
    type: notificationType,
    eventData: {
      taskTitle: task.title,
      reminderType,
      leadTimeMinutes: task.leadTimeMinutes ?? 1440,
      dueDate: task.dueDate.toISOString(),
    },
    resourceId: task.id,
    resourceType: "task",
  });
}

export async function checkDueDateReminders(): Promise<void> {
  const now = new Date();
  const windows = buildWindows(now);

  for (const window of Object.values(windows)) {
    try {
      const tasks = await getTasksNeedingReminder(
        window.start,
        window.end,
        window.type,
      );

      for (const task of tasks) {
        try {
          await processReminder(task, window.type, window.notificationType);
        } catch (error) {
          console.error("Failed to process due date reminder", {
            taskId: task.id,
            reminderType: window.type,
            error,
          });
        }
      }
    } catch (error) {
      console.error("Failed to query tasks for due date reminders", {
        reminderType: window.type,
        error,
      });
    }
  }
}
