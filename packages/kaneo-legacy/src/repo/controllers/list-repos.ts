import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { REPO, type RepoRow } from "../rows";

async function listRepos(organizationId: string) {
  const repos = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<
        RepoRow & { openIssueCount: number; openPullRequestCount: number }
      >`SELECT ${sql.literal(REPO)},
          coalesce(issue.open, 0) AS "openIssueCount",
          coalesce(pull.open, 0) AS "openPullRequestCount"
        FROM repo
          LEFT JOIN (SELECT repo_id, count(*)::int AS open FROM repo_issue
            WHERE state = 'open' AND repo_id IN (
              SELECT id FROM repo WHERE organization_id = ${organizationId})
            GROUP BY repo_id) issue ON issue.repo_id = repo.id
          LEFT JOIN (SELECT repo_id, count(*)::int AS open
            FROM repo_pull_request
            WHERE state = 'open' AND repo_id IN (
              SELECT id FROM repo WHERE organization_id = ${organizationId})
            GROUP BY repo_id) pull ON pull.repo_id = repo.id
        WHERE organization_id = ${organizationId}
        ORDER BY owner, name`,
    ),
  );
  return [...repos];
}

export default listRepos;
