import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { REPO, type RepoRow } from "../rows";

async function getRepo(id: string, organizationId: string) {
  const [repo] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<RepoRow>`SELECT ${sql.literal(REPO)} FROM repo
        WHERE id = ${id} AND organization_id = ${organizationId} LIMIT 1`,
    ),
  );

  if (!repo) {
    throw new HTTPException(404, {
      message:
        "Repo doesn't exist or doesn't belong to the specified organization",
    });
  }

  return repo;
}

export default getRepo;
