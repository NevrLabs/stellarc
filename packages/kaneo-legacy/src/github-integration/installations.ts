import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";
import { decided } from "../utils/decided";

const Connection = Schema.Struct({
  installationId: Schema.Number,
  accountId: Schema.Number,
});

/**
 * The App is installed on the accounts of many organizations. This says which
 * installations the caller may hear of: those of an account that one of their
 * organizations is connected to. The instance's administrator is in all of
 * them, and an agent's key works in its own organization only.
 */
export async function reachableInstallations(c: Context) {
  const userId = c.get("userId");
  const metadata = c.get("apiKey")?.metadata as
    | { type?: string; organizationId?: string }
    | null
    | undefined;
  const isAgent = metadata?.type === "agent";
  const connections = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Connection,
        sql`SELECT installation_id AS "installationId",
            account_id AS "accountId"
          FROM organization_github_installation connection
          WHERE (EXISTS (SELECT 1 FROM organization_member
                WHERE organization_id = connection.organization_id
                  AND user_id = ${userId})
              OR EXISTS (SELECT 1 FROM "user"
                WHERE id = ${userId} AND role = 'admin'))
            ${
              isAgent
                ? sql`AND connection.organization_id = ${metadata.organizationId ?? ""}`
                : sql``
            }`,
      ),
    ),
  );
  return (id: number, accountId: number | undefined) =>
    connections.some(
      (connection) =>
        connection.installationId === id ||
        // Older connections hold account 0, which is nobody's.
        (Boolean(accountId) && connection.accountId === accountId),
    );
}

export type Reachable = Awaited<ReturnType<typeof reachableInstallations>>;

export const notConnected = (account: string) =>
  new HTTPException(422, {
    message: `GitHub account "${account}" is not connected to this organization`,
  });
