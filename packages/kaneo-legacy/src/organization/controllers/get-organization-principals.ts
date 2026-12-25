import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";

export type PrincipalKind = "user" | "agent";

export type OrganizationPrincipal = {
  id: string;
  name: string;
  email: string;
  image: string | null;
  kind: PrincipalKind;
};

/**
 * List the organization's member principals with an explicit `kind`.
 *
 * Better Auth's organization `listMembers` hard-codes its user projection to
 * {id,name,email,image}, so `user.role` — the only record of agent-ness — never
 * reaches the client and cannot be recovered via additionalFields. Clients that
 * need to tell agents apart from humans (e.g. the assignee picker's
 * Users/Agents/Teams grouping) must use this endpoint instead.
 */
async function getOrganizationPrincipals(
  organizationId: string,
): Promise<OrganizationPrincipal[]> {
  const rows = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<
        Omit<OrganizationPrincipal, "kind"> & { role: string | null }
      >`SELECT "user".id, "user".name, "user".email, "user".image, "user".role
        FROM organization_member
          JOIN "user" ON organization_member.user_id = "user".id
        WHERE organization_member.organization_id = ${organizationId}`,
    ),
  );

  return rows.map(({ role, ...user }) => ({
    ...user,
    kind: role === "agent" ? "agent" : "user",
  }));
}

export default getOrganizationPrincipals;
