export type NotificationRow = {
  id: string;
  userId: string;
  title: string | null;
  content: string | null;
  type: string;
  eventData: unknown;
  isRead: boolean | null;
  resourceId: string | null;
  resourceType: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `notification` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const NOTIFICATION = `notification.id,
  notification.user_id AS "userId", notification.title, notification.content,
  notification.type, notification.event_data AS "eventData",
  notification.is_read AS "isRead", notification.resource_id AS "resourceId",
  notification.resource_type AS "resourceType",
  notification.created_at AS "createdAt",
  notification.updated_at AS "updatedAt"`;
