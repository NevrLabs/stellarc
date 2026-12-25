import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";
import { decided, RoleRow } from "./decided";

export async function validateOrganizationAccess(
  userId: string,
  organizationId: string,
  apiKeyId?: string,
): Promise<void> {
  if (apiKeyId) {
    const apiKey = await runSql(
      Effect.flatMap(SqlClient, (sql) =>
        decided(
          Schema.Struct({ metadata: Schema.NullOr(Schema.String) }),
          sql`SELECT metadata FROM apikey
            WHERE id = ${apiKeyId}
              AND (reference_id = ${userId} OR user_id = ${userId})
              AND enabled = true
            LIMIT 1`,
        ),
      ),
    );

    if (apiKey.length === 0) {
      throw new HTTPException(403, {
        message: "Invalid API key for this organization",
      });
    }

    try {
      const metadata = JSON.parse(apiKey[0].metadata ?? "null") as {
        type?: string;
        organizationId?: string;
      } | null;
      if (
        metadata?.type === "agent" &&
        metadata.organizationId !== organizationId
      ) {
        throw new HTTPException(403, {
          message: "Agent is not authorized for this organization",
        });
      }
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      // Legacy API keys may contain arbitrary metadata.
    }
  }

  const [user] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        RoleRow,
        sql`SELECT role FROM "user" WHERE id = ${userId} LIMIT 1`,
      ),
    ),
  );

  if (user?.role === "admin") {
    return;
  }

  const membership = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM organization_member
        WHERE user_id = ${userId} AND organization_id = ${organizationId}
        LIMIT 1`,
    ),
  );

  if (membership.length === 0) {
    throw new HTTPException(403, {
      message: "You don't have access to this organization",
    });
  }
}
