import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { TASK, type TaskRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { decided } from "../../utils/decided";
import { mayEditBoard, type Viewer } from "../board-access";
import { findSyncedLink } from "./synced-link";

export async function addSyncedTask({
  repoId,
  number,
  boardId,
  columnId,
  viewer,
}: {
  repoId: string;
  number: number;
  boardId: string;
  columnId?: string;
  viewer: Viewer;
}) {
  const [issue] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; title: string; body: string | null }>`
        SELECT id, title, body FROM repo_issue
        WHERE repo_id = ${repoId} AND number = ${PgTypes.int4(number)}
        LIMIT 1`,
    ),
  );
  if (!issue) throw new HTTPException(404, { message: "Issue not found" });
  const [board] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ id: Schema.String }),
        sql`SELECT id FROM board WHERE id = ${boardId}
          AND organization_id = ${viewer.organizationId} LIMIT 1`,
      ),
    ),
  );
  if (!board || !(await mayEditBoard(viewer, board.id)))
    throw new HTTPException(404, { message: "Board not found" });
  const [existing] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ taskId: string }>`SELECT task.id AS "taskId"
        FROM task_repo_item_link link JOIN task ON link.task_id = task.id
        WHERE link.repo_issue_id = ${issue.id} AND link.sync_enabled
          AND task.board_id = ${boardId} LIMIT 1`,
    ),
  );
  if (existing)
    throw new HTTPException(409, {
      message: `Board already follows this issue with task ${existing.taskId}`,
    });
  let column: { id: string; slug: string } | undefined;
  if (columnId) {
    [column] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ id: string; slug: string }>`SELECT id, slug
          FROM "column" WHERE id = ${columnId} AND board_id = ${boardId}
          LIMIT 1`,
      ),
    );
    if (!column)
      throw new HTTPException(404, {
        message: "Column not found on this board",
      });
  }
  const [task] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRow>`INSERT INTO task (id, board_id, column_id, status,
          title, description, position, number)
        SELECT ${createId()}, board.id, ${column?.id ?? null},
          ${column?.slug ?? "to-do"}, ${issue.title}, ${issue.body ?? ""},
          (SELECT coalesce(max(position), 0) + 1 FROM task
            WHERE board_id = board.id),
          (SELECT coalesce(max(number), 0) + 1 FROM task
            WHERE board_id = board.id)
        FROM board WHERE board.id = ${boardId}
          AND board.organization_id = ${viewer.organizationId}
        RETURNING ${sql.literal(TASK)}`,
    ),
  );
  if (!task)
    throw new HTTPException(500, { message: "Failed to create synced task" });
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`INSERT INTO task_repo_item_link
        (id, task_id, repo_issue_id, sync_enabled)
        VALUES (${createId()}, ${task.id}, ${issue.id}, true)`,
    ),
  );
  return task;
}

export async function unsyncTaskFromIssue({
  repoId,
  number,
  taskId,
  viewer,
}: {
  repoId: string;
  number: number;
  taskId: string;
  viewer: Viewer;
}) {
  const refusal = new HTTPException(404, { message: "Synced task not found" });
  const link = await findSyncedLink(repoId, number, taskId, viewer);
  if (!link) throw refusal;
  const [stopped] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`UPDATE task_repo_item_link link
        SET sync_enabled = false, sync_broken_at = NULL,
          sync_broken_reason = NULL
        FROM task WHERE link.id = ${link.id} AND link.task_id = task.id
          AND task.board_id = ${link.boardId} RETURNING link.id`,
    ),
  );
  if (!stopped) throw refusal;
  return stopped;
}
