import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { onVisibleBoards } from "../../task/board-access";
import { TASK_RELATION, type TaskRelationRow } from "../rows";

type RelatedTask = {
  id: string;
  title: string;
  status: string;
  priority: string | null;
  number: number | null;
  boardId: string;
  userId: string | null;
  assigneeName: string | null;
};

async function getTaskRelations(
  taskId: string,
  organizationId: string,
  userId: string,
) {
  const relations = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRelationRow>`SELECT ${sql.literal(TASK_RELATION)}
        FROM task_relation
        WHERE source_task_id = ${taskId} OR target_task_id = ${taskId}`,
    ),
  );

  const taskIds = new Set<string>();
  for (const rel of relations) {
    taskIds.add(rel.sourceTaskId);
    taskIds.add(rel.targetTaskId);
  }

  const tasks = new Map<string, RelatedTask>();

  if (taskIds.size > 0) {
    const taskRows = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<RelatedTask>`SELECT task.id, task.title, task.status,
            task.priority, task.number, task.board_id AS "boardId",
            task.assignee_id AS "userId", "user".name AS "assigneeName"
          FROM task
          JOIN board ON task.board_id = board.id
          LEFT JOIN "user" ON task.assignee_id = "user".id
          WHERE task.id IN ${sql.in([...taskIds])}
            AND board.organization_id = ${organizationId}`,
      ),
    );

    // A relation must never leak a task from a board the viewer cannot see.
    const visible = await onVisibleBoards(userId, organizationId, taskRows);
    for (const task of visible) {
      tasks.set(task.id, task);
    }
  }

  return relations
    .filter((rel) => tasks.has(rel.sourceTaskId) && tasks.has(rel.targetTaskId))
    .map((rel) => ({
      ...rel,
      sourceTask: tasks.get(rel.sourceTaskId) ?? null,
      targetTask: tasks.get(rel.targetTaskId) ?? null,
    }));
}

export default getTaskRelations;
