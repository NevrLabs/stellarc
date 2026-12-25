import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";

/** The name of who a task is given to; refuses who is not of its organization. */
export async function findAssigneeName({
  userId,
  teamId,
  organizationId,
}: {
  userId?: string | null;
  teamId?: string | null;
  organizationId: string;
}): Promise<string | undefined> {
  let name: string | undefined;
  if (userId) {
    const [member] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ name: string }>`SELECT "user".name
          FROM organization_member
          JOIN "user" ON organization_member.user_id = "user".id
          WHERE organization_member.organization_id = ${organizationId}
            AND organization_member.user_id = ${userId}
          LIMIT 1`,
      ),
    );
    if (!member) {
      throw new HTTPException(400, {
        message: "User does not belong to the organization",
      });
    }
    name = member.name;
  }
  if (teamId) {
    const [team] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ name: string }>`SELECT name FROM team
          WHERE organization_id = ${organizationId} AND id = ${teamId}
          LIMIT 1`,
      ),
    );
    if (!team) {
      throw new HTTPException(400, {
        message: "Team does not belong to the organization",
      });
    }
    name = team.name;
  }
  return name;
}
