import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";

export type RepoRow = {
  id: string;
  organizationId: string;
  provider: string;
  owner: string;
  name: string;
  externalId: string | null;
  url: string;
  description: string | null;
  defaultBranch: string | null;
  isPrivate: boolean;
  config: Record<string, unknown> | null;
  isActive: boolean;
  orgPrivilege: string | null;
  lastSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `repo` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const REPO = `repo.id, repo.organization_id AS "organizationId",
  repo.provider, repo.owner, repo.name, repo.external_id AS "externalId",
  repo.url, repo.description, repo.default_branch AS "defaultBranch",
  repo.is_private AS "isPrivate", repo.config, repo.is_active AS "isActive",
  repo.org_privilege AS "orgPrivilege", repo.last_synced_at AS "lastSyncedAt",
  repo.created_at AS "createdAt", repo.updated_at AS "updatedAt"`;

export type RepoIssueRow = {
  id: string;
  repoId: string;
  number: number;
  externalId: string | null;
  title: string;
  body: string | null;
  state: string;
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  assigneeLogins: string[] | null;
  labels: Array<{ name: string; color?: string }> | null;
  commentCount: number;
  url: string;
  externalCreatedAt: Date | null;
  externalUpdatedAt: Date | null;
  closedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The same for `repo_issue`. */
export const REPO_ISSUE = `repo_issue.id, repo_issue.repo_id AS "repoId",
  repo_issue.number, repo_issue.external_id AS "externalId", repo_issue.title,
  repo_issue.body, repo_issue.state, repo_issue.author_login AS "authorLogin",
  repo_issue.author_avatar_url AS "authorAvatarUrl",
  repo_issue.assignee_logins AS "assigneeLogins", repo_issue.labels,
  repo_issue.comment_count AS "commentCount", repo_issue.url,
  repo_issue.external_created_at AS "externalCreatedAt",
  repo_issue.external_updated_at AS "externalUpdatedAt",
  repo_issue.closed_at AS "closedAt", repo_issue.created_at AS "createdAt",
  repo_issue.updated_at AS "updatedAt"`;

export type RepoPullRequestRow = {
  id: string;
  repoId: string;
  number: number;
  externalId: string | null;
  title: string;
  body: string | null;
  state: string;
  isDraft: boolean;
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  labels: Array<{ name: string; color?: string }> | null;
  commentCount: number;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  url: string;
  externalCreatedAt: Date | null;
  externalUpdatedAt: Date | null;
  mergedAt: Date | null;
  closedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The same for `repo_pull_request`. */
export const REPO_PULL_REQUEST = `repo_pull_request.id,
  repo_pull_request.repo_id AS "repoId", repo_pull_request.number,
  repo_pull_request.external_id AS "externalId", repo_pull_request.title,
  repo_pull_request.body, repo_pull_request.state,
  repo_pull_request.is_draft AS "isDraft",
  repo_pull_request.author_login AS "authorLogin",
  repo_pull_request.author_avatar_url AS "authorAvatarUrl",
  repo_pull_request.head_branch AS "headBranch",
  repo_pull_request.base_branch AS "baseBranch", repo_pull_request.labels,
  repo_pull_request.comment_count AS "commentCount",
  repo_pull_request.additions, repo_pull_request.deletions,
  repo_pull_request.changed_files AS "changedFiles", repo_pull_request.url,
  repo_pull_request.external_created_at AS "externalCreatedAt",
  repo_pull_request.external_updated_at AS "externalUpdatedAt",
  repo_pull_request.merged_at AS "mergedAt",
  repo_pull_request.closed_at AS "closedAt",
  repo_pull_request.created_at AS "createdAt",
  repo_pull_request.updated_at AS "updatedAt"`;

export type TaskRepoItemLinkRow = {
  id: string;
  taskId: string;
  repoIssueId: string | null;
  repoPullRequestId: string | null;
  syncEnabled: boolean;
  syncBrokenAt: Date | null;
  syncBrokenReason: string | null;
  createdAt: Date;
};

/** The same for `task_repo_item_link`, which every query here calls `link`. */
export const TASK_REPO_ITEM_LINK = `link.id, link.task_id AS "taskId",
  link.repo_issue_id AS "repoIssueId",
  link.repo_pull_request_id AS "repoPullRequestId",
  link.sync_enabled AS "syncEnabled", link.sync_broken_at AS "syncBrokenAt",
  link.sync_broken_reason AS "syncBrokenReason",
  link.created_at AS "createdAt"`;

/** A repository by its id alone: for one that a guard, a webhook's signature or
 * the scheduler has chosen. */
export async function findRepo(id: string): Promise<RepoRow | undefined> {
  const [repo] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<RepoRow>`SELECT ${sql.literal(REPO)} FROM repo
        WHERE id = ${id} LIMIT 1`,
    ),
  );
  return repo;
}

/** A name can go to another repository. Its content is not stored over that of
 * the one that was connected: it may be private, and nothing removes it. */
export function requireSameRepo(repo: RepoRow, found: number | undefined) {
  if (String(found) === repo.externalId) return;
  throw new HTTPException(409, {
    message: `${repo.owner}/${repo.name} is another repository now. Connect it again, or change its name to the new one.`,
  });
}
