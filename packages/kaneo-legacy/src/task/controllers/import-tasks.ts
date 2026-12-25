import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TASK, type TaskRow } from "../rows";
import {
  coercePriority,
  coerceStatus,
  getValidTaskStatuses,
} from "../validate-task-fields";
import claimTaskNumbers from "./claim-task-numbers";
import { findAssigneeName } from "./find-assignee-name";
import { findColumnId } from "./find-task";

export type ImportTask = {
  title: string;
  description?: string;
  status: string;
  priority?: string;
  startDate?: string | null;
  dueDate?: string | null;
  userId?: string | null;
};

async function importTasks(
  boardId: string,
  tasksToImport: ImportTask[],
  currentUserId?: string,
) {
  const [project] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        name: string;
        slug: string;
        organizationId: string;
      }>`SELECT id, name, slug, organization_id AS "organizationId"
        FROM board WHERE id = ${boardId} LIMIT 1`,
    ),
  );

  if (!project) {
    throw new HTTPException(404, {
      message: "Board not found",
    });
  }

  let taskNumber =
    tasksToImport.length > 0
      ? (await claimTaskNumbers(boardId, tasksToImport.length)) - 1
      : 0;
  const validStatuses = await getValidTaskStatuses(boardId);

  const results = [];

  for (const taskData of tasksToImport) {
    try {
      const { status, warning: statusWarning } = coerceStatus(
        taskData.status,
        validStatuses,
      );
      const { priority, warning: priorityWarning } = coercePriority(
        taskData.priority || "low",
      );
      const warnings = [statusWarning, priorityWarning].filter(Boolean);

      const columnId = await findColumnId(boardId, status);

      // The number is used up also by a row that fails.
      const number = ++taskNumber;
      const { userId } = taskData;
      // Fails this row only, like an assignee who does not exist.
      const refusal = await findAssigneeName({
        userId,
        organizationId: project.organizationId,
      }).then(
        () => undefined,
        (error: Error) => error.message,
      );
      if (refusal) throw new Error(refusal);
      const isoDate = (date?: string | null) =>
        date ? new Date(date).toISOString() : null;
      const [createdTask] = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<TaskRow>`INSERT INTO task ${sql.insert({
            id: createId(),
            board_id: boardId,
            assignee_id: userId || null,
            title: taskData.title,
            status,
            column_id: columnId,
            start_date: isoDate(taskData.startDate),
            due_date: isoDate(taskData.dueDate),
            description: taskData.description || "",
            priority,
            number,
          })} RETURNING ${sql.literal(TASK)}`,
        ),
      );

      if (createdTask) {
        await publishEvent("task.created", {
          ...createdTask,
          taskId: createdTask.id,
          userId: createdTask.userId ?? "",
          currentUserId: currentUserId ?? "",
          type: "create",
          content: "imported the task",
        });

        results.push({
          success: true,
          task: createdTask,
          ...(warnings.length > 0 && { warnings }),
        });
      } else {
        results.push({
          success: false,
          error: "Failed to create task",
          task: taskData,
        });
      }
    } catch (error) {
      if (error instanceof HTTPException) {
        throw error;
      }
      results.push({
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
        task: taskData,
      });
    }
  }

  return {
    importedAt: new Date().toISOString(),
    project: {
      id: project.id,
      name: project.name,
      slug: project.slug,
    },
    results: {
      total: tasksToImport.length,
      successful: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      tasks: results,
    },
  };
}

export default importTasks;
