import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import {
  type GenericWebhookConfig,
  normalizeGenericWebhookConfig,
} from "../plugins/generic-webhook/config";
import { sendDueDateReminder } from "../plugins/generic-webhook/events";
import { REMINDER_WINDOW_MINUTES } from "./reminder-timing";
import { claimReminder, releaseReminder } from "./sent-reminders";

const MINUTE_MS = 60 * 1000;

export async function checkBoardWebhookReminders(): Promise<void> {
  const now = new Date();
  const integrations = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; boardId: string; config: string }>`
        SELECT id, board_id AS "boardId", config
        FROM integration WHERE type = 'generic-webhook' AND is_active`,
    ),
  );

  for (const integration of integrations) {
    try {
      const config = normalizeGenericWebhookConfig(
        JSON.parse(integration.config) as GenericWebhookConfig,
      );
      if (!config.events?.dueDateReminder) continue;

      const leadTimeMinutes = config.dueDateReminderLeadTimeMinutes ?? 1440;
      const windowEnd = new Date(now.getTime() + leadTimeMinutes * MINUTE_MS);
      const windowStart = new Date(
        windowEnd.getTime() - REMINDER_WINDOW_MINUTES * MINUTE_MS,
      );
      const reminderType = `generic_webhook:${integration.id}`;
      const tasks = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ id: string; dueDate: Date }>`
            SELECT task.id, task.due_date AS "dueDate"
            FROM task LEFT JOIN "column" ON task.column_id = "column".id
            WHERE task.board_id = ${integration.boardId}
              AND task.due_date BETWEEN ${PgTypes.timestamp(windowStart)}
                AND ${PgTypes.timestamp(windowEnd)}
              AND NOT EXISTS (SELECT 1 FROM task_reminder_sent sent
                WHERE sent.task_id = task.id
                  AND sent.reminder_type = ${reminderType})
              AND "column".is_final IS NOT TRUE`,
        ),
      );

      for (const task of tasks) {
        const sentId = await claimReminder(task.id, reminderType);
        if (!sentId) continue;

        const delivered = await sendDueDateReminder(
          config,
          task.id,
          integration.boardId,
          leadTimeMinutes,
          task.dueDate,
        );

        if (!delivered) {
          await releaseReminder(sentId);
        }
      }
    } catch (error) {
      console.error("Failed to process board webhook reminder", {
        integrationId: integration.id,
        boardId: integration.boardId,
        error,
      });
    }
  }
}
