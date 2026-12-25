import type { DescriptionRevision } from "./utils/description-history";

export type TaskRow = {
  id: string;
  boardId: string;
  position: number | null;
  number: number | null;
  userId: string | null;
  teamId: string | null;
  title: string;
  description: string | null;
  descriptionHistory: DescriptionRevision[];
  status: string;
  columnId: string | null;
  priority: string | null;
  milestoneId: string | null;
  archivedAt: Date | null;
  archivedBy: string | null;
  deletedAt: Date | null;
  deletedBy: string | null;
  startDate: Date | null;
  dueDate: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `task` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const TASK = `task.id, task.board_id AS "boardId", task.position,
  task.number, task.assignee_id AS "userId", task.team_assignee_id AS "teamId",
  task.title, task.description,
  task.description_history AS "descriptionHistory", task.status,
  task.column_id AS "columnId", task.priority,
  task.milestone_id AS "milestoneId", task.archived_at AS "archivedAt",
  task.archived_by AS "archivedBy", task.deleted_at AS "deletedAt",
  task.deleted_by AS "deletedBy", task.start_date AS "startDate",
  task.due_date AS "dueDate", task.created_at AS "createdAt",
  task.updated_at AS "updatedAt"`;
