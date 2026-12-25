import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { resolveTargetStatus } from "../../plugins/github/utils/resolve-column";

/**
 * #2: sync an issue's OPEN/CLOSED state onto every task that follows it.
 *
 * Kaneo has two independent link systems:
 *
 *  - `external_link` — created when a whole BOARD is synced to a repo. It
 *    carries an `integration_id`, and every GitHub webhook handler resolves
 *    work through it.
 *  - `task_repo_item_link` — created when a single task is linked to one issue
 *    ("Link GitHub resource"). It has NO integration_id, because the board it
 *    belongs to may have no repo sync at all.
 *
 * Only `handleIssueEdited` ever consulted the second table (via
 * syncFollowersForIssue, title/body only). Everything else — closing an issue
 * above all — walked `external_link` exclusively, so a task linked to an issue
 * on an unsynced board silently received nothing.
 *
 * This resolves followers by GitHub repo + issue number, independent of any
 * integration, only on boards of the repo's own organization and only in those
 * that the webhook counts for (`organizationsOfWebhook`). It is safe to call
 * alongside the external_link path: tasks already updated there are skipped by
 * `alreadyHandledTaskIds`.
 */
export async function syncFollowerStatusForIssue({
  owner,
  repo,
  issueNumber,
  organizationIds,
  eventType,
  fallbackStatus,
  alreadyHandledTaskIds = [],
}: {
  owner: string;
  repo: string;
  issueNumber: number;
  organizationIds: string[];
  eventType: string;
  fallbackStatus: string;
  alreadyHandledTaskIds?: string[];
}) {
  if (organizationIds.length === 0) return [];
  const followers = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        taskId: string;
        boardId: string;
        status: string;
      }>`SELECT task.id AS "taskId", task.board_id AS "boardId",
          task.status
        FROM task_repo_item_link link
          JOIN repo_issue ON link.repo_issue_id = repo_issue.id
          JOIN repo ON repo_issue.repo_id = repo.id
            AND repo.provider = 'github'
          JOIN task ON link.task_id = task.id
          JOIN board ON task.board_id = board.id
            AND board.organization_id = repo.organization_id
        WHERE repo.owner = ${owner} AND repo.name = ${repo}
          AND repo_issue.number = ${PgTypes.int4(issueNumber)}
          AND repo.organization_id = ANY(${organizationIds})
          AND link.sync_enabled`,
    ),
  );

  const handled = new Set(alreadyHandledTaskIds);
  const updated: string[] = [];

  for (const follower of followers) {
    if (handled.has(follower.taskId)) continue;

    // Each follower can sit on a different board, so the target column has to
    // be resolved per board rather than once for the issue.
    const targetStatus = await resolveTargetStatus(
      follower.boardId,
      eventType,
      fallbackStatus,
    );

    if (follower.status === targetStatus) continue;

    // Only while it is on the board whose column was looked up, and once: the
    // same webhook may be under way twice, and only one of them changes it.
    const [after] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{
          id: string;
          boardId: string;
          status: string;
          title: string;
          userId: string | null;
        }>`UPDATE task SET status = ${targetStatus}, updated_at = ${now()}
          WHERE id = ${follower.taskId} AND board_id = ${follower.boardId}
            AND status <> ${targetStatus}
          RETURNING id, board_id AS "boardId", status, title,
            assignee_id AS "userId"`,
      ),
    );

    if (!after) continue;

    updated.push(follower.taskId);

    await publishEvent("task.status_changed", {
      taskId: after.id,
      boardId: after.boardId,
      userId: null,
      oldStatus: follower.status,
      newStatus: after.status,
      title: after.title,
      assigneeId: after.userId,
      type: "status_changed",
    });
  }

  return updated;
}
