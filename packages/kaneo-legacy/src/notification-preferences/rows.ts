export type PreferenceRow = {
  emailEnabled: boolean;
  ntfyEnabled: boolean;
  ntfyServerUrl: string | null;
  ntfyTopic: string | null;
  ntfyToken: string | null;
  gotifyEnabled: boolean;
  gotifyServerUrl: string | null;
  gotifyToken: string | null;
  webhookEnabled: boolean;
  webhookUrl: string | null;
  webhookSecret: string | null;
  taskAssignmentEnabled: boolean;
  taskCommentEnabled: boolean;
  taskStatusChangeEnabled: boolean;
  dueDateReminderEnabled: boolean;
  dueDateReminderLeadTimeMinutes: number;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `user_notification_preference` under the names used here.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const PREFERENCE = `email_enabled AS "emailEnabled",
  ntfy_enabled AS "ntfyEnabled", ntfy_server_url AS "ntfyServerUrl",
  ntfy_topic AS "ntfyTopic", ntfy_token AS "ntfyToken",
  gotify_enabled AS "gotifyEnabled", gotify_server_url AS "gotifyServerUrl",
  gotify_token AS "gotifyToken", webhook_enabled AS "webhookEnabled",
  webhook_url AS "webhookUrl", webhook_secret AS "webhookSecret",
  task_assignment_enabled AS "taskAssignmentEnabled",
  task_comment_enabled AS "taskCommentEnabled",
  task_status_change_enabled AS "taskStatusChangeEnabled",
  due_date_reminder_enabled AS "dueDateReminderEnabled",
  due_date_reminder_lead_time_minutes AS "dueDateReminderLeadTimeMinutes",
  created_at AS "createdAt", updated_at AS "updatedAt"`;
