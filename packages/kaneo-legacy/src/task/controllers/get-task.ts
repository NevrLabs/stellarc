import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import type { TaskRow } from "../rows";

type TaskDetail = Omit<TaskRow, "columnId"> & {
  archivedByName: string | null;
  assigneeName: string | null;
  assigneeId: string | null;
  teamAssigneeName: string | null;
  boardArchivedAt: Date | null;
};

type GetTaskOptions = {
  /** Include soft-deleted (trashed) tasks. Only recycle-bin paths set this. */
  includeDeleted?: boolean;
};

async function getTask(taskId: string, options: GetTaskOptions = {}) {
  // `archivedAt`: callers need this to render Archive/Unarchive without
  // inventing a fake `status="archived"` (#226); archival is orthogonal to
  // status. `boardArchivedAt` is the board's own archival (KFL-190).
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskDetail>`SELECT task.id, task.title, task.number,
          task.description, task.description_history AS "descriptionHistory",
          task.status, task.priority, task.start_date AS "startDate",
          task.due_date AS "dueDate", task.position,
          task.created_at AS "createdAt", task.updated_at AS "updatedAt",
          task.archived_at AS "archivedAt", task.archived_by AS "archivedBy",
          archived_by_user.name AS "archivedByName",
          task.assignee_id AS "userId", task.team_assignee_id AS "teamId",
          task.milestone_id AS "milestoneId", "user".name AS "assigneeName",
          "user".id AS "assigneeId", team.name AS "teamAssigneeName",
          task.board_id AS "boardId", board.archived_at AS "boardArchivedAt",
          task.deleted_at AS "deletedAt", task.deleted_by AS "deletedBy"
        FROM task
        LEFT JOIN "user" ON task.assignee_id = "user".id
        LEFT JOIN team ON task.team_assignee_id = team.id
        LEFT JOIN "user" archived_by_user
          ON task.archived_by = archived_by_user.id
        LEFT JOIN board ON task.board_id = board.id
        WHERE task.id = ${taskId}
          ${options.includeDeleted ? sql`` : sql`AND task.deleted_at IS NULL`}
        LIMIT 1`,
    ),
  );

  if (!task) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  return task;
}

export default getTask;
