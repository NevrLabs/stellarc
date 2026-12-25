import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

export type InstallationRow = {
  id: string;
  organizationId: string;
  installationId: number;
  accountId: number;
  accountLogin: string;
  accountType: string;
  accountAvatarUrl: string | null;
  repositorySelection: string | null;
  permissions: Record<string, string> | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `organization_github_installation` under the API's names, in
 * its key order. A constant, so `sql.literal` may take it: nothing of a request
 * is in it. */
export const INSTALLATION = `id, organization_id AS "organizationId",
  installation_id AS "installationId", account_id AS "accountId",
  account_login AS "accountLogin", account_type AS "accountType",
  account_avatar_url AS "accountAvatarUrl",
  repository_selection AS "repositorySelection", permissions,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

export const installationsOf = (organizationId: string) =>
  runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<InstallationRow>`SELECT ${sql.literal(INSTALLATION)}
        FROM organization_github_installation
        WHERE organization_id = ${organizationId}`,
    ),
  );
