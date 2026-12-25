import { PgTypes } from "@effect/sql-pg";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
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
