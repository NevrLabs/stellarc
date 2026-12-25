import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

export type IntegrationRow = {
  id: string;
  boardId: string;
  config: string;
  isActive: boolean | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `integration` under the API's names. A constant, so
 * `sql.literal` may take it: nothing of a request is in it. */
export const INTEGRATION = `integration.id, integration.board_id AS "boardId",
  integration.config, integration.is_active AS "isActive",
  integration.created_at AS "createdAt", integration.updated_at AS "updatedAt"`;

/** A board has at most one integration of each type. */
export async function findGithubIntegration(boardId: string) {
  const [integration] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<IntegrationRow>`SELECT ${sql.literal(INTEGRATION)}
        FROM integration WHERE board_id = ${boardId} AND type = 'github'`,
    ),
  );
  return integration;
}
