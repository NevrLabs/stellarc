import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import type { Viewer } from "../board-access";
import { REPO_PULL_REQUEST, type RepoPullRequestRow } from "../rows";
import { getRepoItemTaskLinks } from "./repo-task-links";

export async function getRepoPullRequest(
  repoId: string,
  number: number,
  viewer?: Viewer,
) {
  const [pullRequest] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<RepoPullRequestRow>`
        SELECT ${sql.literal(REPO_PULL_REQUEST)} FROM repo_pull_request
        WHERE repo_id = ${repoId} AND number = ${PgTypes.int4(number)}
        LIMIT 1`,
    ),
  );
  if (!pullRequest)
    throw new HTTPException(404, { message: "Pull request not found" });
  return {
    ...pullRequest,
    taskLinks: viewer
      ? await getRepoItemTaskLinks(repoId, number, "pullRequest", viewer)
      : [],
  };
}
