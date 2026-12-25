export type ActivityRow = {
  id: string;
  taskId: string;
  type: string;
  createdAt: Date;
  updatedAt: Date;
  userId: string | null;
  content: string | null;
  editHistory: Array<{ content: string; editedAt: string; userId: string }>;
  eventData: unknown;
  externalUserName: string | null;
  externalUserAvatar: string | null;
  externalSource: string | null;
  externalUrl: string | null;
};

/** The columns of `activity` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const ACTIVITY = `activity.id, activity.task_id AS "taskId",
  activity.type, activity.created_at AS "createdAt",
  activity.updated_at AS "updatedAt", activity.user_id AS "userId",
  activity.content, activity.edit_history AS "editHistory",
  activity.event_data AS "eventData",
  activity.external_user_name AS "externalUserName",
  activity.external_user_avatar AS "externalUserAvatar",
  activity.external_source AS "externalSource",
  activity.external_url AS "externalUrl"`;
