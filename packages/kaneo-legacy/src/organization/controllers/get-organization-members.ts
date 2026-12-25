import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

async function getOrganizationMembers(organizationId: string) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        name: string;
        email: string;
        image: string | null;
        role: string;
      }>`SELECT "user".id, "user".name, "user".email, "user".image,
          organization_member.role
        FROM organization_member
          JOIN "user" ON organization_member.user_id = "user".id
        WHERE organization_member.organization_id = ${organizationId}`,
    ),
  );
}

export default getOrganizationMembers;
