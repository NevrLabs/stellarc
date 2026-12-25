import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import {
  assertValidPriority,
  assertValidTaskStatus,
} from "../validate-task-fields";
import { findAssigneeName } from "./find-assignee-name";
import { findColumnId } from "./find-task";

export type BulkOperation =
  | "updateStatus"
  | "updatePriority"
  | "updateAssignee"
  | "updateTeam"
  | "delete"
  | "addLabel"
  | "removeLabel"
  | "updateDueDate"
  /**
   * #226: archival is orthogonal to status, so bulk archive CANNOT be expressed
   * as `updateStatus: "archived"` — `"archived"` is not a valid status and would
   * be rejected by `assertValidTaskStatus`. These write `archived_at` only.
   */
  | "archive"
  | "unarchive";

/** Changes these columns of the tasks; answers how many there were. One that
 * went to another board since the caller was checked is left alone. */
async function changeTasks(
  ids: string[],
  boardIds: string[],
  columns: Record<string, unknown>,
) {
  const changed = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE task SET ${sql.update({
        ...columns,
        updated_at: PgTypes.timestamp(new Date()),
      })} WHERE id IN ${sql.in(ids)} AND board_id IN ${sql.in(boardIds)}
        RETURNING id`,
    ),
  );
  return changed.length;
}

async function bulkUpdateTasks({
  taskIds,
  operation,
  value,
  userId,
  authorize,
}: {
  taskIds: string[];
  operation: BulkOperation;
  value?: string | null;
  userId: string;
  /** Refuses who may not change tasks on these boards. */
  authorize: (organizationId: string, boardIds: Set<string>) => Promise<void>;
}) {
  const tasks = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        title: string;
        boardId: string;
        userId: string | null;
        dueDate: Date | null;
        organizationId: string;
      }>`SELECT task.id, task.title, task.board_id AS "boardId",
          task.assignee_id AS "userId", task.due_date AS "dueDate",
          board.organization_id AS "organizationId"
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id IN ${sql.in(taskIds)}`,
    ),
  );

  if (tasks.length === 0) {
    throw new HTTPException(404, {
      message: "No tasks found",
    });
  }

  const organizationIds = [...new Set(tasks.map((t) => t.organizationId))];

  if (organizationIds.length > 1) {
    throw new HTTPException(400, {
      message: "All tasks must belong to the same organization",
    });
  }

  const organizationId = organizationIds[0];

  if (!organizationId) {
    throw new HTTPException(400, {
      message: "Could not determine organization",
    });
  }

  const [membership] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM organization_member
        WHERE user_id = ${userId} AND organization_id = ${organizationId}
        LIMIT 1`,
    ),
  );

  if (!membership) {
    throw new HTTPException(403, {
      message: "You don't have access to this organization",
    });
  }

  const boardIds = [...new Set(tasks.map((t) => t.boardId))];
  await authorize(organizationId, new Set(boardIds));

  const foundIds = tasks.map((t) => t.id);
  let updatedCount = 0;

  switch (operation) {
    case "updateStatus": {
      if (!value) {
        throw new HTTPException(400, { message: "Status value is required" });
      }
      for (const boardId of boardIds) {
        await assertValidTaskStatus(value, boardId);

        const columnId = await findColumnId(boardId, value);

        const boardTaskIds = tasks
          .filter((t) => t.boardId === boardId)
          .map((t) => t.id);

        updatedCount += await changeTasks(boardTaskIds, [boardId], {
          status: value,
          column_id: columnId,
        });

        for (const taskId of boardTaskIds) {
          await publishEvent("task.status_changed", {
            taskId,
            boardId,
            userId,
            newStatus: value,
            type: "status_changed",
          });
        }

        await publishEvent("task-relation.refresh", {
          boardId,
          userId,
        });
      }
      break;
    }

    case "updatePriority": {
      if (!value) {
        throw new HTTPException(400, { message: "Priority value is required" });
      }
      assertValidPriority(value);

      updatedCount = await changeTasks(foundIds, boardIds, {
        priority: value,
      });

      for (const task of tasks) {
        await publishEvent("task.priority_changed", {
          taskId: task.id,
          boardId: task.boardId,
          userId,
          newPriority: value,
          type: "priority_changed",
        });
      }
      break;
    }

    case "updateAssignee": {
      const newAssigneeName = await findAssigneeName({
        userId: value,
        organizationId,
      });

      updatedCount = await changeTasks(foundIds, boardIds, {
        assignee_id: value || null,
      });

      for (const task of tasks) {
        const eventType = value ? "task.assignee_changed" : "task.unassigned";
        await publishEvent(eventType, {
          taskId: task.id,
          boardId: task.boardId,
          userId,
          oldAssignee: task.userId,
          newAssignee: newAssigneeName,
          newAssigneeId: value || null,
          title: task.title,
          type: value ? "assignee_changed" : "unassigned",
        });
      }
      break;
    }

    case "updateTeam": {
      await findAssigneeName({ teamId: value, organizationId });

      updatedCount = await changeTasks(foundIds, boardIds, {
        team_assignee_id: value || null,
      });
      break;
    }

    case "delete": {
      const deleted = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql`DELETE FROM task WHERE id IN ${sql.in(foundIds)}
            AND board_id IN ${sql.in(boardIds)} RETURNING id`,
        ),
      );

      updatedCount = deleted.length;

      for (const task of tasks) {
        await publishEvent("task.deleted", {
          taskId: task.id,
          boardId: task.boardId,
          userId,
          title: task.title,
        });
      }
      break;
    }

    case "addLabel": {
      if (!value) {
        throw new HTTPException(400, { message: "Label ID is required" });
      }

      const [label] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ name: string; color: string }>`
            SELECT name, color FROM label
            WHERE id = ${value} AND organization_id = ${organizationId}
            LIMIT 1`,
        ),
      );

      if (!label) {
        throw new HTTPException(404, { message: "Label not found" });
      }

      for (const task of tasks) {
        const [existingAssignment] = await runSql(
          Effect.flatMap(
            SqlClient,
            (sql) => sql`SELECT id FROM label
              WHERE name = ${label.name} AND task_id = ${task.id} LIMIT 1`,
          ),
        );

        if (!existingAssignment) {
          await runSql(
            Effect.flatMap(
              SqlClient,
              (sql) => sql`INSERT INTO label ${sql.insert({
                id: createId(),
                name: label.name,
                color: label.color,
                organization_id: organizationId,
                task_id: task.id,
              })} ON CONFLICT (task_id, name) DO NOTHING`,
            ),
          );
          updatedCount++;

          await publishEvent("task.label_assigned", {
            boardId: task.boardId,
            taskId: task.id,
            userId,
            type: "label_assigned",
          });
        }
      }
      break;
    }

    case "removeLabel": {
      if (!value) {
        throw new HTTPException(400, { message: "Label ID is required" });
      }
      const detached = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql`UPDATE label SET ${sql.update({
            task_id: null,
            updated_at: PgTypes.timestamp(new Date()),
          })} WHERE id = ${value} AND task_id IN ${sql.in(foundIds)}
            RETURNING id`,
        ),
      );

      updatedCount = detached.length;

      for (const task of tasks) {
        await publishEvent("task.label_unassigned", {
          boardId: task.boardId,
          taskId: task.id,
          userId,
          type: "label_unassigned",
        });
      }
      break;
    }

    case "updateDueDate": {
      let parsedDate: Date | null = null;
      if (value) {
        parsedDate = new Date(value);
        if (Number.isNaN(parsedDate.getTime())) {
          throw new HTTPException(400, {
            message: `Invalid date value "${value}"`,
          });
        }
      }

      updatedCount = await changeTasks(foundIds, boardIds, {
        due_date: parsedDate?.toISOString() ?? null,
      });

      for (const task of tasks) {
        await publishEvent("task.due_date_changed", {
          taskId: task.id,
          boardId: task.boardId,
          userId,
          oldDueDate: task.dueDate,
          newDueDate: parsedDate,
          title: task.title,
          type: "due_date_changed",
        });
      }
      break;
    }

    case "archive":
    case "unarchive": {
      const archived = operation === "archive";

      /*
        Only `archived_at` moves. Status is deliberately untouched so an
        archived In Progress ticket is still In Progress when restored.

        Idempotent in the same spirit as `set-task-archived`: rows already in
        the desired state are skipped so re-archiving does not reset the
        original timestamp and disturb backlog ordering.
      */
      const now = PgTypes.timestamp(new Date());
      const moved = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql`UPDATE task SET ${sql.update({
            archived_at: archived ? now : null,
            updated_at: now,
          })} WHERE id IN ${sql.in(foundIds)}
            AND board_id IN ${sql.in(boardIds)}
            AND ${archived ? sql`archived_at IS NULL` : sql`archived_at IS NOT NULL`}
            RETURNING id`,
        ),
      );

      updatedCount = moved.length;

      /*
        NOT `task.status_changed` — the workflow state did not move, and
        emitting that would corrupt the activity trail.
      */
      for (const boardId of new Set(tasks.map((t) => t.boardId))) {
        await publishEvent("task-relation.refresh", { boardId, userId });
      }
      break;
    }

    default: {
      throw new HTTPException(400, {
        message: `Unknown operation "${operation}"`,
      });
    }
  }

  return { success: true, updatedCount };
}

export default bulkUpdateTasks;
