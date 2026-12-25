export type ConfigRow = {
  organizationId: string;
  claimPath: string;
  roleMappings: Array<{ role: string; teamId: string }>;
  updatedAt: Date;
};

/** The columns of `oidc_team_sync_config` under the API's names, in its key
 * order. A constant, so `sql.literal` may take it: nothing of a request is in
 * it. */
export const CONFIG = `organization_id AS "organizationId",
  claim_path AS "claimPath", role_mappings AS "roleMappings",
  updated_at AS "updatedAt"`;
