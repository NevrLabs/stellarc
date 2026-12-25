import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

export async function organizationMemberIds(
  organizationId: string,
): Promise<string[]> {
  const members = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ userId: string }>`SELECT user_id AS "userId"
        FROM organization_member WHERE organization_id = ${organizationId}`,
    ),
  );
  return members.map((member) => member.userId);
}
