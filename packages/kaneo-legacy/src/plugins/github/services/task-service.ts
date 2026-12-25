import { PgTypes } from "@effect/sql-pg";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { now, TASK, type TaskRow as Task } from "../../../../../kaneo/src/rows";
import { runSql } from "../../../database/effect-sql";
import {
  isClosedStatus,
  NON_COLUMN_STATUS_SLUGS,
} from "../../../task/status-taxonomy";
import { decided } from "../../../utils/decided";
import type { WebhookSource } from "./connections";

export type TaskRow = Task;

export type UpdateTaskStatusResult =
  | { applied: false }
  | { applied: true; before: Pick<TaskRow, "status">; after: TaskRow };

const NON_COLUMN_STATUSES = new Set<string>(NON_COLUMN_STATUS_SLUGS);

export async function findTaskByNumber(
  boardId: string,
  taskNumber: number,
): Promise<TaskRow | undefined> {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`SELECT ${sql.literal(TASK)} FROM task
        WHERE task.board_id = ${boardId}
          AND task.number = ${PgTypes.int4(taskNumber)}
        LIMIT 1`,
    ),
  );
  return task;
}

/** The task of a link, while it is in the organization of the integration that
 * the link belongs to. A task keeps its links when it moves away. */
export async function findLinkedTask(
  taskId: string,
  organizationId: string,
): Promise<TaskRow | undefined> {
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`SELECT ${sql.literal(TASK)}
        FROM task JOIN board ON task.board_id = board.id
        WHERE task.id = ${taskId}
          AND board.organization_id = ${organizationId}`,
    ),
  );
  return task;
}

/** Only while the task is on the board that the caller found it on. `before`
 * is the task as the change found it, also when two come at the same moment:
 * the second finds the status of the first, and has nothing to tell. */
export async function updateTaskStatus(
  { id, boardId }: Pick<TaskRow, "id" | "boardId">,
  newStatus: string,
): Promise<UpdateTaskStatusResult> {
  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const [column] = yield* sql<{ id: string }>`SELECT id FROM "column"
        WHERE board_id = ${boardId} AND slug = ${newStatus} LIMIT 1`;
      if (!column && !NON_COLUMN_STATUSES.has(newStatus)) {
        console.warn(
          `[GitHub] Skipping status update for task ${id}: column "${newStatus}" not found in board ${boardId}`,
        );
        return { applied: false } as const;
      }

      const [changed] = yield* sql<TaskRow & { oldStatus: string }>`UPDATE task
        SET status = ${newStatus}, column_id = ${column?.id ?? null},
          updated_at = ${now()}
        FROM (SELECT id, status FROM task
          WHERE id = ${id} AND board_id = ${boardId} FOR UPDATE) found
        WHERE task.id = found.id
        RETURNING ${sql.literal(TASK)}, found.status AS "oldStatus"`;
      if (!changed) return { applied: false } as const;
      const { oldStatus, ...after } = changed;
      return {
        applied: true,
        before: { status: oldStatus },
        after,
      } as const;
    }),
  );
}

export async function isTaskInFinalState(task: {
  boardId: string;
  status: string;
  columnId: string | null;
  archivedAt?: Date | null;
}): Promise<boolean> {
  // #226: archived work is hidden and must not be silently moved by provider
  // automation while archived. Its retained status remains untouched.
  if (task.archivedAt) return true;
  // The task's own column if it is one of the board, else that of its status.
  const [column] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ isFinal: boolean }>`SELECT is_final AS "isFinal"
        FROM "column"
        WHERE board_id = ${task.boardId}
          AND (id = ${task.columnId} OR slug = ${task.status})
        ORDER BY id = ${task.columnId} DESC NULLS LAST LIMIT 1`,
    ),
  );
  return column ? column.isFinal : isClosedStatus(task.status);
}

const BoardIntegration = Schema.Struct({
  id: Schema.String,
  boardId: Schema.String,
  config: Schema.String,
  boardSlug: Schema.String,
  organizationId: Schema.String,
});

/** The boards that follow the repository of a webhook, in the organizations
 * that the webhook counts for (`organizationsOfWebhook`). */
export async function findIntegrationsForWebhook(
  { repository: { owner, name } }: WebhookSource,
  organizations: string[],
) {
  if (organizations.length === 0) return [];
  const integrations = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        BoardIntegration,
        sql`SELECT integration.id, integration.board_id AS "boardId",
            integration.config, board.slug AS "boardSlug",
            board.organization_id AS "organizationId"
          FROM integration JOIN board ON integration.board_id = board.id
          WHERE integration.type = 'github' AND integration.is_active
            AND board.organization_id = ANY(${organizations})
          ORDER BY integration.created_at, integration.id`,
      ),
    ),
  );

  return integrations.filter((integration) => {
    try {
      const config = JSON.parse(integration.config);
      return (
        config.repositoryOwner === owner.login && config.repositoryName === name
      );
    } catch {
      return false;
    }
  });
}
