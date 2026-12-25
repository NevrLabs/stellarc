import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now, TASK, type TaskRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import type { SubtaskEdge } from "../../task-relation/controllers/subtask-depth";

/**
 * Every task below `rootId` in the subtask graph, nearest-first, root excluded.
 *
 * `sourceTaskId` is the parent and `targetTaskId` the subtask, so we walk
 * source -> target. A visited set guards cycles: a corrupt graph (a -> b -> a)
 * terminates instead of hanging the request. Pure, no DB — exported for tests.
 */
export function collectSubtaskDescendants(
  edges: SubtaskEdge[],
  rootId: string,
): string[] {
  const childrenOf = new Map<string, string[]>();
  for (const edge of edges) {
    childrenOf.set(edge.sourceTaskId, [
      ...(childrenOf.get(edge.sourceTaskId) ?? []),
      edge.targetTaskId,
    ]);
  }

  const seen = new Set<string>([rootId]);
  const descendants: string[] = [];
  const queue = [rootId];

  while (queue.length > 0) {
    const node = queue.shift() as string;
    for (const child of childrenOf.get(node) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }

  return descendants;
}

/**
 * The exact task ids a milestone assignment should write, root first.
 *
 * A milestone belongs to exactly one board, so a descendant living on another
 * board must NOT receive it — that would break the board invariant the rest of
 * this controller enforces. Descendants whose board is unknown are skipped for
 * the same reason. Pure, no DB — exported for tests.
 */
export function resolvePropagationTargets({
  edges,
  rootId,
  boardId,
  boardIdOf,
}: {
  edges: SubtaskEdge[];
  rootId: string;
  boardId: string;
  boardIdOf: Map<string, string>;
}): string[] {
  const sameBoard = collectSubtaskDescendants(edges, rootId).filter(
    (id) => boardIdOf.get(id) === boardId,
  );

  return [rootId, ...sameBoard];
}

/**
 * Assign (or clear, when milestoneId is null) a task's milestone.
 * A task may only reference a milestone that lives on the SAME board.
 *
 * The assignment propagates down the subtask subtree: every descendant on the
 * same board receives the same milestoneId, and clearing to null clears the
 * subtree too. Returns the updated root task row.
 */
async function assignMilestoneToTask(
  boardId: string,
  taskId: string,
  milestoneId: string | null,
) {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ boardId: string }>`SELECT board_id AS "boardId" FROM task
        WHERE id = ${taskId} LIMIT 1`,
    ),
  );

  if (!task || task.boardId !== boardId) {
    throw new HTTPException(404, { message: "Task not found on this board" });
  }

  if (milestoneId) {
    const [milestone] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ boardId: string }>`SELECT board_id AS "boardId"
          FROM milestone WHERE id = ${milestoneId} LIMIT 1`,
      ),
    );

    if (!milestone) {
      throw new HTTPException(404, { message: "Milestone not found" });
    }

    if (milestone.boardId !== task.boardId) {
      throw new HTTPException(400, {
        message: "Milestone does not belong to the task's board",
      });
    }
  }

  /**
   * Subtask edges are scoped to this board's tasks. Selecting every `subtask`
   * row in the database would grow with the whole instance, and cross-board
   * descendants are discarded below anyway.
   */
  const edges = [
    ...(await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<SubtaskEdge>`
          SELECT relation.source_task_id AS "sourceTaskId",
            relation.target_task_id AS "targetTaskId"
          FROM task_relation relation
            JOIN task ON relation.source_task_id = task.id
          WHERE relation.relation_type = 'subtask'
            AND task.board_id = ${task.boardId}`,
      ),
    )),
  ];

  const descendants = collectSubtaskDescendants(edges, taskId);

  const boardIdOf = new Map<string, string>();
  if (descendants.length > 0) {
    const rows = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ id: string; boardId: string }>`
          SELECT id, board_id AS "boardId" FROM task
          WHERE id = ANY(${descendants})`,
      ),
    );

    for (const row of rows) {
      boardIdOf.set(row.id, row.boardId);
    }
  }

  const targetIds = resolvePropagationTargets({
    edges,
    rootId: taskId,
    boardId: task.boardId,
    boardIdOf,
  });

  const rows = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`UPDATE task
        SET milestone_id = ${milestoneId}, updated_at = ${now()}
        WHERE id = ANY(${targetIds}) RETURNING ${sql.literal(TASK)}`,
    ),
  );
  const updated = rows.find((row) => row.id === taskId);

  if (!updated) {
    throw new HTTPException(404, { message: "Task not found" });
  }

  return updated;
}

export default assignMilestoneToTask;
