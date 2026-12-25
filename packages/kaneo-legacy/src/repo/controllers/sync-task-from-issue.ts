import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now, TASK, type TaskRow } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import type { Viewer } from "../board-access";
import { CONNECTED } from "../rows";
import { getGitHubRepoClient } from "./manage-github-repo";
import { findSyncedLink } from "./synced-link";

const accessLostReason =
  "GitHub access lost — the App may have been uninstalled";

async function markSyncBroken(linkId: string, reason: string) {
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE task_repo_item_link
        SET sync_broken_at = ${now()}, sync_broken_reason = ${reason}
        WHERE id = ${linkId}`,
    ),
  );
}

/** For GitHub's webhook: the tasks that follow the issue, on boards of the
 * organization of its repository, if that is connected to the account. */
export async function syncFollowersForIssue({
  repoIssueId,
  title,
  body,
}: {
  repoIssueId: string;
  title: string;
  body: string | null;
}): Promise<Array<{ taskId: string }>> {
  return runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          // Held first, and asked about after: a task that is on its way to
          // another organization is there by then.
          yield* sql`SELECT id FROM task WHERE id IN (
              SELECT task_id FROM task_repo_item_link
              WHERE repo_issue_id = ${repoIssueId} AND sync_enabled)
            ORDER BY id FOR UPDATE`;
          const followers = yield* sql<{ taskId: string }>`
            SELECT link.task_id AS "taskId"
            FROM task_repo_item_link link
              JOIN repo_issue ON link.repo_issue_id = repo_issue.id
              JOIN repo ON repo_issue.repo_id = repo.id
                AND repo.provider = 'github'
              JOIN task ON link.task_id = task.id
              JOIN board ON task.board_id = board.id
                AND board.organization_id = repo.organization_id
            WHERE link.repo_issue_id = ${repoIssueId} AND link.sync_enabled
              AND ${sql.literal(CONNECTED)}`;
          const taskIds = followers.map(({ taskId }) => taskId);
          if (taskIds.length === 0) return [];
          yield* sql`UPDATE task SET title = ${title},
              description = ${body ?? ""}, updated_at = ${now()}
            WHERE id = ANY(${taskIds})`;
          yield* sql`UPDATE task_repo_item_link
            SET sync_broken_at = NULL, sync_broken_reason = NULL
            WHERE repo_issue_id = ${repoIssueId} AND sync_enabled
              AND task_id = ANY(${taskIds})`;
          return [...followers];
        }),
      );
    }),
  );
}

export async function syncTaskFromIssue({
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
  const refusal = new HTTPException(409, {
    message: "Task is not a synced follower of this issue",
  });
  const link = await findSyncedLink(repoId, number, taskId, viewer);
  if (!link) throw refusal;
  try {
    const { repo, octokit } = await getGitHubRepoClient(repoId);
    const { data: issue } = await octokit.rest.issues.get({
      owner: repo.owner,
      repo: repo.name,
      issue_number: number,
    });
    if ("pull_request" in issue && issue.pull_request)
      throw new HTTPException(409, {
        message: "Pull requests cannot be synced as tasks",
      });
    // GitHub took its time: the task still follows, and on the same board.
    return await runSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const [task] = yield* sql<TaskRow>`UPDATE task
              SET title = ${issue.title}, description = ${issue.body ?? ""},
                updated_at = ${now()}
              WHERE id = ${taskId} AND board_id = ${link.boardId}
                AND EXISTS (SELECT 1 FROM task_repo_item_link
                  WHERE id = ${link.id} AND sync_enabled)
              RETURNING ${sql.literal(TASK)}`;
            if (!task) return yield* Effect.fail(refusal);
            yield* sql`UPDATE task_repo_item_link
              SET sync_broken_at = NULL, sync_broken_reason = NULL
              WHERE id = ${link.id}`;
            return task;
          }),
        );
      }),
    );
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 403 || status === 404)
      await markSyncBroken(link.id, accessLostReason);
    throw error;
  }
}
