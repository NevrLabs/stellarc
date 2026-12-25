import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { getResourcePrivilege, privilegeAllows } from "../../resource-access";
import { TASK_RELATION, type TaskRelationRow } from "../rows";
import {
  clampSubtaskDepthLimit,
  exceedsSubtaskDepthLimit,
  type SubtaskEdge,
  subtaskDepthLimitMessage,
} from "./subtask-depth";

async function findTaskOfOrganization(taskId: string, organizationId: string) {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; boardId: string }>`
        SELECT task.id, task.board_id AS "boardId"
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id = ${taskId}
          AND board.organization_id = ${organizationId}
        LIMIT 1`,
    ),
  );
  return task;
}

async function createTaskRelation({
  sourceTaskId,
  targetTaskId,
  relationType,
  userId,
  organizationId,
}: {
  sourceTaskId: string;
  targetTaskId: string;
  relationType: string;
  userId: string;
  organizationId: string;
}) {
  if (sourceTaskId === targetTaskId) {
    throw new HTTPException(400, {
      message: "Cannot create a relation between a task and itself",
    });
  }

  const sourceTask = await findTaskOfOrganization(sourceTaskId, organizationId);

  if (!sourceTask) {
    throw new HTTPException(404, { message: "Source task not found" });
  }

  const targetTask = await findTaskOfOrganization(targetTaskId, organizationId);

  if (!targetTask) {
    throw new HTTPException(404, { message: "Target task not found" });
  }

  // Both tasks must be ones the user can see, and one of them on a board that
  // they may change: a parent on a board one only reads is fine.
  const privilegeOn = (boardId: string) =>
    getResourcePrivilege({
      organizationId,
      resourceType: "board",
      resourceId: boardId,
      userId,
    });
  const onSource = await privilegeOn(sourceTask.boardId);
  const onTarget = await privilegeOn(targetTask.boardId);
  if (!privilegeAllows(onSource, "view")) {
    throw new HTTPException(404, { message: "Source task not found" });
  }
  if (!privilegeAllows(onTarget, "view")) {
    throw new HTTPException(404, { message: "Target task not found" });
  }
  if (!privilegeAllows(onSource, "edit") && !privilegeAllows(onTarget, "edit")) {
    throw new HTTPException(404, { message: "Board not found" });
  }

  const existing = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM task_relation
        WHERE relation_type = ${relationType}
          AND ((source_task_id = ${sourceTaskId}
              AND target_task_id = ${targetTaskId})
            OR (source_task_id = ${targetTaskId}
              AND target_task_id = ${sourceTaskId}))
        LIMIT 1`,
    ),
  );

  if (existing.length > 0) {
    throw new HTTPException(409, {
      message: "This relation already exists",
    });
  }

  if (relationType === "subtask") {
    // Depth is a per-board setting (1..4). Walk the existing subtask graph for
    // the source's board and reject the link when the resulting chain would be
    // deeper than the board allows.
    const [board] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ subtaskDepthLimit: number }>`
          SELECT subtask_depth_limit AS "subtaskDepthLimit" FROM board
          WHERE id = ${sourceTask.boardId} LIMIT 1`,
      ),
    );

    const depthLimit = clampSubtaskDepthLimit(board?.subtaskDepthLimit);

    const edges = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<SubtaskEdge>`SELECT source_task_id AS "sourceTaskId",
            target_task_id AS "targetTaskId"
          FROM task_relation WHERE relation_type = 'subtask'`,
      ),
    );

    if (
      exceedsSubtaskDepthLimit({
        edges: [...edges],
        sourceTaskId,
        targetTaskId,
        depthLimit,
      })
    ) {
      throw new HTTPException(400, {
        message: subtaskDepthLimitMessage(depthLimit),
      });
    }
  }

  const [relation] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRelationRow>`INSERT INTO task_relation
        (id, source_task_id, target_task_id, relation_type)
        VALUES (${createId()}, ${sourceTaskId}, ${targetTaskId},
          ${relationType})
        RETURNING ${sql.literal(TASK_RELATION)}`,
    ),
  );

  if (!relation) {
    throw new HTTPException(500, {
      message: "Failed to create task relation",
    });
  }

  await publishEvent("task-relation.created", {
    ...relation,
    taskId: sourceTaskId,
    boardId: sourceTask.boardId,
    userId,
  });

  return relation;
}

export default createTaskRelation;
