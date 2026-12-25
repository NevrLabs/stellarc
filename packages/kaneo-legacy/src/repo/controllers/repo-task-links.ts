import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { decided } from "../../utils/decided";
import { mayEditBoard, onlyVisible, type Viewer } from "../board-access";
import { TASK_REPO_ITEM_LINK, type TaskRepoItemLinkRow } from "../rows";

type RepoItemType = "issue" | "pullRequest";

type LinkedTask = {
  id: string;
  title: string;
  status: string;
  priority: string | null;
  number: number | null;
  boardId: string;
};

type TaskLink = {
  id: string;
  taskId: string;
  createdAt: Date;
  syncEnabled: boolean;
  syncBrokenAt: Date | null;
  syncBrokenReason: string | null;
  task: LinkedTask;
};

type TaskLinkRow = Omit<TaskLink, "task"> & Omit<LinkedTask, "id">;
type IntegrationLinkRow = Pick<TaskLink, "id" | "taskId" | "createdAt"> &
  Omit<LinkedTask, "id">;

// These are constants, so `sql.literal` may take them: a request chooses one of
// two, and nothing of it is in them.
const ITEM = {
  issue: { table: "repo_issue", column: "repo_issue_id" },
  pullRequest: { table: "repo_pull_request", column: "repo_pull_request_id" },
} as const;
const LINKED_TASK = `task.id AS "taskId", task.title, task.status,
  task.priority, task.number, task.board_id AS "boardId"`;

const toTask = (row: IntegrationLinkRow): LinkedTask => ({
  id: row.taskId,
  title: row.title,
  status: row.status,
  priority: row.priority,
  number: row.number,
  boardId: row.boardId,
});

/**
 * Tasks linked to a repository issue or pull request, from BOTH linkage
 * mechanisms (#174), as far as the viewer may see their boards.
 *
 * A task can be attached to a GitHub item two independent ways:
 *   1. `task_repo_item_link` — written by "Create synced issue in repo" and by
 *      manual linking from the task's Resources panel;
 *   2. `external_link` — written by the board↔GitHub integration, which has no
 *      `task_repo_item_link` row at all.
 *
 * Reading only (1) is why board-integration-synced tasks were invisible here:
 * 9 of 10 such tasks had no repo-item link, so the issue view showed an empty
 * task list while the task itself displayed the issue as synced.
 */
export async function getRepoItemTaskLinks(
  repoId: string,
  number: number,
  itemType: RepoItemType,
  viewer: Viewer,
): Promise<TaskLink[]> {
  const { table, column } = ITEM[itemType];
  const repoItemLinks = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskLinkRow>`SELECT link.id, ${sql.literal(LINKED_TASK)},
          link.created_at AS "createdAt", link.sync_enabled AS "syncEnabled",
          link.sync_broken_at AS "syncBrokenAt",
          link.sync_broken_reason AS "syncBrokenReason"
        FROM task_repo_item_link link
          JOIN task ON link.task_id = task.id
          JOIN board ON task.board_id = board.id
          JOIN ${sql.literal(table)} item ON link.${sql.literal(column)} = item.id
        WHERE item.repo_id = ${repoId} AND item.number = ${PgTypes.int4(number)}
          AND board.organization_id = ${viewer.organizationId}
          AND task.deleted_at IS NULL`,
    ),
  );

  // Only issues arrive via the integration; pull requests have no such path.
  const integrationLinks =
    itemType === "issue"
      ? await getIntegrationTaskLinks(repoId, number, viewer.organizationId)
      : [];

  // A task reachable through both mechanisms must appear once. The repo-item
  // link wins because it carries the real sync flags.
  const seen = new Set(repoItemLinks.map((link) => link.taskId));
  const links: TaskLink[] = [
    ...repoItemLinks.map((row) => ({
      id: row.id,
      taskId: row.taskId,
      createdAt: row.createdAt,
      syncEnabled: row.syncEnabled,
      syncBrokenAt: row.syncBrokenAt,
      syncBrokenReason: row.syncBrokenReason,
      task: toTask(row),
    })),
    ...integrationLinks
      .filter((row) => !seen.has(row.taskId))
      .map((row) => ({
        id: row.id,
        taskId: row.taskId,
        createdAt: row.createdAt,
        task: toTask(row),
        // The integration link IS the sync; it has no separate flag or break
        // state.
        syncEnabled: true,
        syncBrokenAt: null,
        syncBrokenReason: null,
      })),
  ];

  return onlyVisible(viewer, "board", links, (link) => link.task.boardId);
}

/**
 * Tasks attached to an issue by the board↔GitHub integration (#174).
 *
 * `external_link` stores the issue as a URL plus its number, with no repo
 * foreign key, so the repository is matched on the mirrored item's own URL
 * rather than a join column.
 */
function getIntegrationTaskLinks(
  repoId: string,
  number: number,
  organizationId: string,
) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<IntegrationLinkRow>`
        SELECT link.id, ${sql.literal(LINKED_TASK)},
          link.created_at AS "createdAt"
        FROM external_link link
          JOIN task ON link.task_id = task.id
          JOIN board ON task.board_id = board.id
          JOIN repo_issue ON link.url = repo_issue.url
        WHERE repo_issue.repo_id = ${repoId}
          AND repo_issue.number = ${PgTypes.int4(number)}
          AND repo_issue.url <> '' AND link.resource_type = 'issue'
          AND board.organization_id = ${organizationId}
          AND task.deleted_at IS NULL`,
    ),
  );
}

type RepoItemOfTask = {
  id: string;
  createdAt: Date;
  // #75: whether this link is a two-way *sync* or a plain mention. The column
  // was always written (createSyncedIssueForTask sets it true) but never
  // selected, so the UI could not tell Synced from Linked and rendered every
  // row — including freshly created synced issues — as a plain link.
  syncEnabled: boolean;
  itemType: "issues" | "pull-requests";
  repoId: string;
  number: number;
  title: string;
  state: string;
  url: string;
};

/** The issues and pull requests of a task, from repositories of the same
 * organization; with a user, only from those that they may see. */
export async function getTaskRepoItemLinks(
  taskId: string,
  organizationId: string,
  userId?: string,
): Promise<RepoItemOfTask[]> {
  const rows = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<RepoItemOfTask>`SELECT link.id,
          link.created_at AS "createdAt", link.sync_enabled AS "syncEnabled",
          CASE WHEN issue.id IS NULL THEN 'pull-requests' ELSE 'issues' END
            AS "itemType",
          repo.id AS "repoId",
          coalesce(issue.number, pull.number) AS number,
          coalesce(issue.title, pull.title) AS title,
          coalesce(issue.state, pull.state) AS state,
          coalesce(issue.url, pull.url) AS url
        FROM task_repo_item_link link
          JOIN task ON link.task_id = task.id
          JOIN board ON task.board_id = board.id
          LEFT JOIN repo_issue issue ON link.repo_issue_id = issue.id
          LEFT JOIN repo_pull_request pull
            ON link.repo_pull_request_id = pull.id
          JOIN repo ON repo.id = coalesce(issue.repo_id, pull.repo_id)
            AND repo.organization_id = board.organization_id
        WHERE link.task_id = ${taskId}
          AND board.organization_id = ${organizationId}`,
    ),
  );
  if (!userId) return [...rows];
  return onlyVisible(
    { userId, organizationId },
    "repo",
    rows,
    (row) => row.repoId,
  );
}

export async function addRepoItemTaskLink({
  repoId,
  number,
  itemType,
  taskId,
  viewer,
}: {
  repoId: string;
  number: number;
  itemType: RepoItemType;
  taskId: string;
  viewer: Viewer;
}) {
  const { table, column } = ITEM[itemType];
  const [repoItem] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`SELECT id FROM ${sql.literal(table)}
        WHERE repo_id = ${repoId} AND number = ${PgTypes.int4(number)}
        LIMIT 1`,
    ),
  );
  if (!repoItem) {
    throw new HTTPException(404, {
      message: `${itemType === "issue" ? "Issue" : "Pull request"} not found`,
    });
  }

  const [task] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ boardId: Schema.String }),
        sql`SELECT board.id AS "boardId"
          FROM task JOIN board ON task.board_id = board.id
          WHERE task.id = ${taskId}
            AND board.organization_id = ${viewer.organizationId} LIMIT 1`,
      ),
    ),
  );
  if (!task || !(await mayEditBoard(viewer, task.boardId)))
    throw new HTTPException(404, { message: "Task not found" });

  const [link] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRepoItemLinkRow>`INSERT INTO task_repo_item_link AS link
          (id, task_id, ${sql.literal(column)})
        SELECT ${createId()}, task.id, ${repoItem.id} FROM task
        WHERE task.id = ${taskId} AND task.board_id = ${task.boardId}
        ON CONFLICT DO NOTHING
        RETURNING ${sql.literal(TASK_REPO_ITEM_LINK)}`,
    ),
  );
  if (link) return link;

  const [existing] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<TaskRepoItemLinkRow>`
        SELECT ${sql.literal(TASK_REPO_ITEM_LINK)}
        FROM task_repo_item_link link JOIN task ON link.task_id = task.id
        WHERE task.id = ${taskId} AND task.board_id = ${task.boardId}
          AND link.${sql.literal(column)} = ${repoItem.id} LIMIT 1`,
    ),
  );
  if (!existing) throw new HTTPException(404, { message: "Task not found" });
  return existing;
}

export async function removeRepoItemTaskLink({
  repoId,
  number,
  itemType,
  taskId,
  viewer,
}: {
  repoId: string;
  number: number;
  itemType: RepoItemType;
  taskId: string;
  viewer: Viewer;
}) {
  const refusal = new HTTPException(404, { message: "Task link not found" });
  const { table, column } = ITEM[itemType];
  const [link] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ id: Schema.String, boardId: Schema.String }),
        sql`SELECT link.id, board.id AS "boardId"
          FROM task_repo_item_link link
            JOIN task ON link.task_id = task.id
            JOIN board ON task.board_id = board.id
            JOIN ${sql.literal(table)} item
              ON link.${sql.literal(column)} = item.id
          WHERE item.repo_id = ${repoId}
            AND item.number = ${PgTypes.int4(number)}
            AND task.id = ${taskId}
            AND board.organization_id = ${viewer.organizationId} LIMIT 1`,
      ),
    ),
  );
  if (!link || !(await mayEditBoard(viewer, link.boardId))) throw refusal;

  const [removed] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`DELETE FROM task_repo_item_link link
        USING task WHERE link.id = ${link.id} AND link.task_id = task.id
          AND task.board_id = ${link.boardId} RETURNING link.id`,
    ),
  );
  if (!removed) throw refusal;
  return removed;
}

export type { RepoItemType };
