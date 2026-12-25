import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";

export async function assertTablesEnabled(organizationId: string) {
  const [organization] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ tablesEnabled: boolean }>`
        SELECT tables_enabled AS "tablesEnabled" FROM organization
        WHERE id = ${organizationId} LIMIT 1`,
    ),
  );

  if (!organization?.tablesEnabled) {
    throw new HTTPException(404, { message: "Tables feature is not enabled" });
  }
}
