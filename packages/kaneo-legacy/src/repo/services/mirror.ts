import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import type { RepoIssueRow, RepoPullRequestRow } from "../rows";

type Stored = "id" | "createdAt" | "updatedAt";
export type MirroredIssue = Omit<RepoIssueRow, Stored>;
export type MirroredPullRequest = Omit<RepoPullRequestRow, Stored>;

/** What a provider dates. As text, so that PostgreSQL refuses a year that it
 * cannot read back. */
const date = (value: Date | null) => value?.toISOString() ?? null;

/** Stores an issue as its provider has it, over what was there for its number. */
export const mirrorIssue = (issue: MirroredIssue) =>
  runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`INSERT INTO repo_issue (id, repo_id, number, external_id,
          title, body, state, author_login, author_avatar_url, assignee_logins,
          labels, comment_count, url, external_created_at, external_updated_at,
          closed_at)
        VALUES (${createId()}, ${issue.repoId}, ${PgTypes.int4(issue.number)},
          ${issue.externalId}, ${issue.title}, ${issue.body}, ${issue.state},
          ${issue.authorLogin}, ${issue.authorAvatarUrl},
          ${PgTypes.jsonb(issue.assigneeLogins)},
          ${PgTypes.jsonb(issue.labels)}, ${PgTypes.int4(issue.commentCount)},
          ${issue.url}, ${date(issue.externalCreatedAt)},
          ${date(issue.externalUpdatedAt)}, ${date(issue.closedAt)})
        ON CONFLICT (repo_id, number) DO UPDATE SET title = excluded.title,
          body = excluded.body, state = excluded.state,
          author_login = excluded.author_login,
          author_avatar_url = excluded.author_avatar_url,
          assignee_logins = excluded.assignee_logins,
          labels = excluded.labels, comment_count = excluded.comment_count,
          url = excluded.url,
          external_updated_at = excluded.external_updated_at,
          closed_at = excluded.closed_at, updated_at = ${now()}`,
    ),
  );

/** The same for a pull request. */
export const mirrorPullRequest = (pull: MirroredPullRequest) =>
  runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`INSERT INTO repo_pull_request (id, repo_id, number,
          external_id, title, body, state, is_draft, author_login,
          author_avatar_url, head_branch, base_branch, labels, comment_count,
          additions, deletions, changed_files, url, external_created_at,
          external_updated_at, merged_at, closed_at)
        VALUES (${createId()}, ${pull.repoId}, ${PgTypes.int4(pull.number)},
          ${pull.externalId}, ${pull.title}, ${pull.body}, ${pull.state},
          ${pull.isDraft}, ${pull.authorLogin}, ${pull.authorAvatarUrl},
          ${pull.headBranch}, ${pull.baseBranch}, ${PgTypes.jsonb(pull.labels)},
          ${PgTypes.int4(pull.commentCount)}, ${pull.additions},
          ${pull.deletions}, ${pull.changedFiles}, ${pull.url},
          ${date(pull.externalCreatedAt)}, ${date(pull.externalUpdatedAt)},
          ${date(pull.mergedAt)}, ${date(pull.closedAt)})
        ON CONFLICT (repo_id, number) DO UPDATE SET title = excluded.title,
          body = excluded.body, state = excluded.state,
          is_draft = excluded.is_draft, author_login = excluded.author_login,
          author_avatar_url = excluded.author_avatar_url,
          head_branch = excluded.head_branch,
          base_branch = excluded.base_branch, labels = excluded.labels,
          comment_count = excluded.comment_count,
          additions = excluded.additions, deletions = excluded.deletions,
          changed_files = excluded.changed_files, url = excluded.url,
          external_updated_at = excluded.external_updated_at,
          merged_at = excluded.merged_at, closed_at = excluded.closed_at,
          updated_at = ${now()}`,
    ),
  );

/** Stores whether a repository is private. Before its content: that may fail,
 * and a public board must know at once. */
export const setPrivate = (repoId: string, isPrivate: boolean) =>
  runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE repo
        SET is_private = ${isPrivate}, updated_at = ${now()}
        WHERE id = ${repoId} AND is_private <> ${isPrivate}`,
    ),
  );

/** All of a repository was read, its visibility included. */
export const markSynced = (repoId: string) =>
  runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE repo
        SET last_synced_at = ${now()}, updated_at = ${now()}
        WHERE id = ${repoId}`,
    ),
  );
