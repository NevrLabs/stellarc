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
          (SELECT count(*)::int FROM repo_issue
            WHERE repo_id = repo.id AND state = 'open') AS "openIssueCount",
          (SELECT count(*)::int FROM repo_pull_request
            WHERE repo_id = repo.id AND state = 'open')
            AS "openPullRequestCount"
        FROM repo WHERE organization_id = ${organizationId}
        ORDER BY owner, name`,
    ),
  );
  return [...repos];
}

export default listRepos;
