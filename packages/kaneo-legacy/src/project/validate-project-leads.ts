import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";

/**
 * Ordinary FKs cannot enforce "the lead is an active member of THIS
 * organization" or "the lead team belongs to THIS organization" — a FK only
 * proves the row exists somewhere. Controllers must call this before every
 * create/update that sets leadUserId/leadTeamId.
 */
export async function validateProjectLeads(input: {
  organizationId: string;
  leadUserId: string;
  leadTeamId?: string | null;
}) {
  const [membership] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM organization_member
        WHERE organization_id = ${input.organizationId}
          AND user_id = ${input.leadUserId}
        LIMIT 1`,
    ),
  );
  if (!membership) {
    throw new HTTPException(400, {
      message: "Project lead must be an active member of the organization",
    });
  }

  if (input.leadTeamId) {
    const [team] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`SELECT id FROM team
          WHERE id = ${input.leadTeamId}
            AND organization_id = ${input.organizationId}
          LIMIT 1`,
      ),
    );
    if (!team) {
      throw new HTTPException(400, {
        message: "Project lead team must belong to the organization",
      });
    }
  }
}
