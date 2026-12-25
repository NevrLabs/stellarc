import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { TASK_RELATION, type TaskRelationRow } from "../rows";

async function deleteTaskRelation(id: string, userId: string) {
  const [rel] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ sourceTaskId: string; targetTaskId: string }>`
        SELECT source_task_id AS "sourceTaskId",
          target_task_id AS "targetTaskId"
        FROM task_relation WHERE id = ${id} LIMIT 1`,
    ),
  );

  if (!rel) {
    throw new HTTPException(404, {
      message: "Task relation not found",
    });
  }

  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ boardId: string }>`SELECT board_id AS "boardId" FROM task
        WHERE id = ${rel.sourceTaskId} LIMIT 1`,
    ),
  );

  const [relation] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRelationRow>`DELETE FROM task_relation
        WHERE id = ${id} RETURNING ${sql.literal(TASK_RELATION)}`,
    ),
  );

  if (!relation) {
    throw new HTTPException(404, {
      message: "Task relation not found",
    });
  }

  if (task) {
    await publishEvent("task-relation.deleted", {
      ...relation,
      taskId: rel.sourceTaskId,
      sourceTaskId: rel.sourceTaskId,
      targetTaskId: rel.targetTaskId,
      boardId: task.boardId,
      userId,
    });
  }

  return relation;
}

export default deleteTaskRelation;
