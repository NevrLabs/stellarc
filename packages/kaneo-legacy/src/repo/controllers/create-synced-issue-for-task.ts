import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { decided } from "../../utils/decided";
import { mayEditBoard, type Viewer } from "../board-access";
import { syncGitHubIssue } from "../services/sync-github-repo";
import { getActingOctokit } from "./manage-github-repo";

/**
 * Creates a real GitHub issue from an existing Kaneo task and makes the task
 * follow it.
 *
 * This is the inverse of addSyncedTask(): there, GitHub already had the issue.
 * Here Kaneo owns the content first, so the task's title/description seed the
 * issue, and from then on GitHub is authoritative — the same contract every
 * other follower obeys.
 *
 * The unique index task_single_synced_issue_idx allows only one synced issue per
 * task, so a task that already follows an issue is rejected before we write to
 * GitHub. Never create a remote issue we can't link.
 */
export async function createSyncedIssueForTask({
  taskId,
  repoId,
  viewer,
}: {
  taskId: string;
  repoId: string;
  viewer: Viewer;
}) {
  const [task] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({
          id: Schema.String,
          title: Schema.String,
          description: Schema.NullOr(Schema.String),
          boardId: Schema.String,
        }),
        sql`SELECT task.id, task.title, task.description,
            board.id AS "boardId"
          FROM task JOIN board ON task.board_id = board.id
          WHERE task.id = ${taskId}
            AND board.organization_id = ${viewer.organizationId} LIMIT 1`,
      ),
    ),
  );
  if (!task || !(await mayEditBoard(viewer, task.boardId)))
    throw new HTTPException(404, { message: "Task not found" });

  const [repo] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM repo WHERE id = ${repoId}
        AND organization_id = ${viewer.organizationId} LIMIT 1`,
    ),
  );
  if (!repo) throw new HTTPException(404, { message: "Repo not found" });

  // Reject before touching GitHub so a failure can't orphan a remote issue.
  const [alreadySynced] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM task_repo_item_link
        WHERE task_id = ${taskId} AND sync_enabled LIMIT 1`,
    ),
  );
  if (alreadySynced) {
    throw new HTTPException(409, {
      message: "This task already follows a GitHub issue",
    });
  }

  // Attribute the issue to the acting member when they have delegated access,
  // falling back to the Kaneo App installation.
  const { repo: githubRepo, octokit } = await getActingOctokit(
    repoId,
    viewer.userId,
  );

  const { data: created } = await octokit.rest.issues.create({
    owner: githubRepo.owner,
    repo: githubRepo.name,
    title: task.title,
    body: task.description ?? "",
  });

  // Mirror just this issue. A full syncGitHubRepo() re-paginates every issue
  // and PR, which on a real repo exceeds the edge proxy timeout and would
  // strand the freshly created GitHub issue with no local row to link.
  try {
    await syncGitHubIssue(
      repoId,
      created as unknown as Record<string, unknown>,
    );
  } catch (error) {
    // The remote issue already exists; a mirror failure must say so plainly
    // rather than surfacing as an anonymous 500.
    console.error("[create-synced-issue] mirror failed", error);
    throw new HTTPException(502, {
      message: `Created GitHub issue #${created.number} (${created.html_url}) but mirroring it failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }

  const [mirrored] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; number: number }>`SELECT id, number
        FROM repo_issue WHERE repo_id = ${repoId}
          AND number = ${PgTypes.int4(created.number)} LIMIT 1`,
    ),
  );
  if (!mirrored) {
    throw new HTTPException(502, {
      message: `Created GitHub issue #${created.number} but it did not mirror into Kaneo`,
    });
  }

  // A plain insert is correct here: the "already follows an issue" case was
  // rejected above, and the (task_id, repo_issue_id) unique constraint is not
  // usable as an ON CONFLICT target because repo_pull_request_id is nullable.
  // GitHub took its time: the task is still on the board that was checked.
  try {
    const [link] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`INSERT INTO task_repo_item_link
            (id, task_id, repo_issue_id, sync_enabled)
          SELECT ${createId()}, task.id, ${mirrored.id}, true FROM task
          WHERE task.id = ${task.id} AND task.board_id = ${task.boardId}
          RETURNING id`,
      ),
    );
    if (!link) throw new Error("the task is no longer on its board");
  } catch (error) {
    console.error("[create-synced-issue] link insert failed", error);
    throw new HTTPException(502, {
      message: `Created and mirrored GitHub issue #${mirrored.number} but linking it to the task failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }

  return {
    taskId: task.id,
    repoId,
    issueId: mirrored.id,
    number: mirrored.number,
    htmlUrl: created.html_url,
  };
}
