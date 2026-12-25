import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

type TrashedTask = {
  id: string;
  title: string;
  number: number | null;
  description: string | null;
  status: string;
  priority: string | null;
  position: number | null;
  createdAt: Date;
  boardId: string;
  userId: string | null;
  deletedAt: Date;
  deletedBy: string | null;
  deletedByName: string | null;
  boardName: string | null;
};

type GetTrashedTasksOptions = {
  boardId?: string;
  organizationId?: string;
};

/**
 * Lists soft-deleted (trashed) tasks for a board or an organization.
 * Only rows with a non-null `deletedAt` are returned - the exact inverse of
 * every normal read path.
 */
async function getTrashedTasks(options: GetTrashedTasksOptions = {}) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TrashedTask>`SELECT task.id, task.title, task.number,
          task.description, task.status, task.priority, task.position,
          task.created_at AS "createdAt", task.board_id AS "boardId",
          task.assignee_id AS "userId", task.deleted_at AS "deletedAt",
          task.deleted_by AS "deletedBy", "user".name AS "deletedByName",
          board.name AS "boardName"
        FROM task
        LEFT JOIN board ON task.board_id = board.id
        LEFT JOIN "user" ON task.deleted_by = "user".id
        WHERE task.deleted_at IS NOT NULL
          ${options.boardId ? sql`AND task.board_id = ${options.boardId}` : sql``}
          ${
            options.organizationId
              ? sql`AND board.organization_id = ${options.organizationId}`
              : sql``
          }
        ORDER BY task.deleted_at DESC`,
    ),
  );
}

export default getTrashedTasks;
