import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import getRepo from "./get-repo";

async function deleteRepo(id: string, organizationId: string) {
  // Issues and pull requests are removed by the repo_id cascade.
  const existingRepo = await getRepo(id, organizationId);

  const [deletedRepo] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM repo
        WHERE id = ${id} AND organization_id = ${organizationId}
        RETURNING id`,
    ),
  );

  if (!deletedRepo) {
    throw new HTTPException(500, {
      message: "Failed to delete repo",
    });
  }

  return existingRepo;
}

export default deleteRepo;
