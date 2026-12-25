export type TimeEntryRow = {
  id: string;
  taskId: string;
  userId: string | null;
  description: string | null;
  startTime: Date;
  endTime: Date | null;
  duration: number | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `time_entry` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const TIME_ENTRY = `time_entry.id, time_entry.task_id AS "taskId",
  time_entry.user_id AS "userId", time_entry.description,
  time_entry.start_time AS "startTime", time_entry.end_time AS "endTime",
  time_entry.duration, time_entry.created_at AS "createdAt",
  time_entry.updated_at AS "updatedAt"`;
