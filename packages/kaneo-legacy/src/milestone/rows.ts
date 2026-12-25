export type MilestoneRow = {
  id: string;
  boardId: string;
  name: string;
  description: string | null;
  dueDate: Date | null;
  status: string;
  position: number;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `milestone` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const MILESTONE = `milestone.id, milestone.board_id AS "boardId",
  milestone.name, milestone.description, milestone.due_date AS "dueDate",
  milestone.status, milestone.position,
  milestone.completed_at AS "completedAt",
  milestone.created_at AS "createdAt", milestone.updated_at AS "updatedAt"`;
