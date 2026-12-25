import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

type OrganizationRow = {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
};

/**
 * Organizations the authenticated principal can access.
 *
 * Exists because the MCP `list_organizations` tool used to call the Better
 * Auth route `/api/auth/organization/list`, which only accepts user sessions —
 * agent/API keys got INVALID_API_KEY, so an agent could never discover the
 * organization id that every other org-scoped tool requires.
 *
 * Scoping rules mirror validateOrganizationAccess:
 * - an agent key carries `metadata.organizationId` and sees ONLY that org,
 *   while the agent is a member of it
 * - otherwise the key acts as its owning user: membership list
 */
export default async function listOrganizations(
  userId: string,
  apiKeyMetadata?: unknown,
) {
  const agentOrganizationId = parseAgentOrganizationId(apiKeyMetadata);
  if (agentOrganizationId) {
    return runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<OrganizationRow>`SELECT id, name, slug, logo
          FROM organization
          WHERE id = ${agentOrganizationId}
            AND EXISTS (SELECT 1 FROM organization_member
              WHERE organization_id = organization.id AND user_id = ${userId})`,
      ),
    );
  }

  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<OrganizationRow & { role: string }>`
        SELECT organization.id, organization.name, organization.slug,
          organization.logo, organization_member.role
        FROM organization_member
          JOIN organization
            ON organization_member.organization_id = organization.id
        WHERE organization_member.user_id = ${userId}`,
    ),
  );
}

function parseAgentOrganizationId(metadata?: unknown): string | null {
  if (!metadata) return null;
  try {
    /*
      Better Auth may hand metadata back as a parsed object OR as the raw JSON
      string, depending on the code path. Accept both — the DB row stores a
      JSON string, verifyApiKey returns an object.
    */
    const parsed = (
      typeof metadata === "string" ? JSON.parse(metadata) : metadata
    ) as {
      type?: string;
      organizationId?: string;
    } | null;
    if (parsed?.type === "agent" && parsed.organizationId) {
      return parsed.organizationId;
    }
  } catch {
    // Legacy API keys may contain arbitrary metadata.
  }
  return null;
}
