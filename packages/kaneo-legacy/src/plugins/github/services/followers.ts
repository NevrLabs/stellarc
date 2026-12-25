import { PgTypes } from "@effect/sql-pg";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
import { syncFollowerStatusForIssue } from "../../../repo/controllers/sync-follower-status-for-issue";
import { decided } from "../../../utils/decided";
import type { WebhookSource } from "./connections";

const MirroredIssue = Schema.Struct({
  id: Schema.String,
  organizationId: Schema.String,
});

/** An issue as each organization mirrors it that the webhook counts for. */
export async function findMirroredIssues(
  { repository: { owner, name } }: WebhookSource,
  organizations: string[],
  issueNumber: number,
) {
  if (organizations.length === 0) return [];
  return runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        MirroredIssue,
        sql`SELECT repo_issue.id, repo.organization_id AS "organizationId"
          FROM repo_issue JOIN repo ON repo_issue.repo_id = repo.id
          WHERE repo.provider = 'github'
            AND repo.owner = ${owner.login} AND repo.name = ${name}
            AND repo.organization_id = ANY(${organizations})
            AND repo_issue.number = ${PgTypes.int4(issueNumber)}
          ORDER BY repo.organization_id`,
      ),
    ),
  );
}

/** The repository of a webhook as those organizations have it connected. */
export async function findMirrors(
  { repository: { owner, name } }: WebhookSource,
  organizations: string[],
) {
  if (organizations.length === 0) return [];
  return runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ id: Schema.String }),
        sql`SELECT id FROM repo
          WHERE provider = 'github' AND is_active
            AND owner = ${owner.login} AND name = ${name}
            AND organization_id = ANY(${organizations})
          ORDER BY organization_id`,
      ),
    ),
  );
}

/** The new status of an issue for the tasks that follow it. `repo/` finds them
 * by the name of the repository: those that this webhook does not count for
 * are given to it as handled. */
export async function syncFollowersOfWebhook(
  source: WebhookSource,
  organizations: string[],
  issueNumber: number,
  change: {
    eventType: string;
    fallbackStatus: string;
    alreadyHandledTaskIds: string[];
  },
) {
  const mirrored = await findMirroredIssues(source, organizations, issueNumber);
  if (mirrored.length === 0) return;
  const { owner, name } = source.repository;
  const others = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ taskId: string }>`SELECT link.task_id AS "taskId"
        FROM task_repo_item_link link
          JOIN repo_issue ON link.repo_issue_id = repo_issue.id
          JOIN repo ON repo_issue.repo_id = repo.id
          JOIN task ON link.task_id = task.id
          JOIN board ON task.board_id = board.id
        WHERE repo.owner = ${owner.login} AND repo.name = ${name}
          AND repo_issue.number = ${PgTypes.int4(issueNumber)}
          AND link.sync_enabled
          AND NOT (repo_issue.id = ANY(${mirrored.map(({ id }) => id)})
            AND board.organization_id = repo.organization_id)`,
    ),
  );
  await syncFollowerStatusForIssue({
    owner: owner.login,
    repo: name,
    issueNumber,
    ...change,
    alreadyHandledTaskIds: [
      ...change.alreadyHandledTaskIds,
      ...others.map(({ taskId }) => taskId),
    ],
  });
}
