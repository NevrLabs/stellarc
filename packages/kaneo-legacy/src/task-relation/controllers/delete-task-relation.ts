import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { getResourcePrivilege, privilegeAllows } from "../../resource-access";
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

  const tasks = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; boardId: string; organizationId: string }>`
        SELECT task.id, task.board_id AS "boardId",
          board.organization_id AS "organizationId"
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id IN ${sql.in([rel.sourceTaskId, rel.targetTaskId])}`,
    ),
  );
  const task = tasks.find(({ id }) => id === rel.sourceTaskId);

  const privileges = await Promise.all(
    tasks.map(({ boardId, organizationId }) =>
      getResourcePrivilege({
        organizationId,
        resourceType: "board",
        resourceId: boardId,
        userId,
      }),
    ),
  );
  if (!privileges.some((privilege) => privilegeAllows(privilege, "edit"))) {
    throw new HTTPException(404, {
      message: "Task relation not found",
    });
  }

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
