import { PgTypes } from "@effect/sql-pg";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { decided } from "../../utils/decided";
import { mayEditBoard, type Viewer } from "../board-access";

/** The link through which a task follows an issue, if the viewer may edit the
 * board of the task. */
export async function findSyncedLink(
  repoId: string,
  number: number,
  taskId: string,
  viewer: Viewer,
) {
  const [link] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ id: Schema.String, boardId: Schema.String }),
        sql`SELECT link.id, board.id AS "boardId"
          FROM task_repo_item_link link
            JOIN task ON link.task_id = task.id
            JOIN board ON task.board_id = board.id
            JOIN repo_issue ON link.repo_issue_id = repo_issue.id
          WHERE repo_issue.repo_id = ${repoId}
            AND repo_issue.number = ${PgTypes.int4(number)}
            AND task.id = ${taskId} AND link.sync_enabled
            AND board.organization_id = ${viewer.organizationId} LIMIT 1`,
      ),
    ),
  );
  return link && (await mayEditBoard(viewer, link.boardId)) ? link : undefined;
}
