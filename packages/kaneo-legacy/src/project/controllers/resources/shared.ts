import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../../database/effect-sql";
import { requireResourcePrivilege } from "../../../resource-access";
import {
  PROJECT_RESOURCE_TYPES,
  type ProjectResourceLink,
  type ProjectResourceSummary,
  type ProjectResourceType,
} from "../../project-resource-projection";

/** Controlled switch: exactly one typed association table per resource type,
 * and the columns of the resource that a project may show. Constants, so
 * `sql.literal` may take them: a request only chooses one of the three. */
const RESOURCES = {
  board: {
    link: "project_board",
    idColumn: "board_id",
    table: "board",
    summary: `id, slug, name, icon, archived_at AS "archivedAt"`,
  },
  repo: {
    link: "project_repo",
    idColumn: "repo_id",
    table: "repo",
    summary: `id, owner, name, provider, url, description,
      is_active AS "isActive"`,
  },
  table: {
    link: "project_table_link",
    idColumn: "table_id",
    table: "data_table",
    summary: "id, name, icon",
  },
} as const;

/** The table that holds a project's links to resources of this type. */
export const linkTable = (type: ProjectResourceType) => RESOURCES[type].link;
export const linkIdColumn = (type: ProjectResourceType) =>
  RESOURCES[type].idColumn;

export type LinkRow = Omit<ProjectResourceLink, "resourceType" | "resource">;
/** The columns of such a table under the API's names. */
export const linkColumns = (type: ProjectResourceType) => `id,
  project_id AS "projectId", ${linkIdColumn(type)} AS "resourceId",
  relationship, label, note, rank, created_by AS "createdBy",
  created_at AS "createdAt"`;

export const toLink = (
  resourceType: ProjectResourceType,
  link: LinkRow,
  resource: ProjectResourceSummary,
): ProjectResourceLink => ({
  id: link.id,
  projectId: link.projectId,
  resourceType,
  resourceId: link.resourceId,
  relationship: link.relationship,
  label: link.label,
  note: link.note,
  rank: link.rank,
  createdBy: link.createdBy,
  createdAt: link.createdAt,
  resource,
});

/** The organization's resources among `ids`, as a project may show them. */
export function findResources(
  organizationId: string,
  type: ProjectResourceType,
  ids: string[],
) {
  const { table, summary } = RESOURCES[type];
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ProjectResourceSummary>`SELECT ${sql.literal(summary)}
        FROM ${sql(table)}
        WHERE organization_id = ${organizationId} AND id = ANY(${ids})`,
    ),
  );
}

/** The project's link of this id, whichever of the three tables holds it. */
export async function findLink(scope: {
  organizationId: string;
  projectId: string;
  linkId: string;
}) {
  for (const resourceType of PROJECT_RESOURCE_TYPES) {
    const [link] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<{ resourceId: string }>`
          SELECT ${sql(linkIdColumn(resourceType))} AS "resourceId"
          FROM ${sql(linkTable(resourceType))}
          WHERE id = ${scope.linkId} AND project_id = ${scope.projectId}
            AND organization_id = ${scope.organizationId}
          LIMIT 1`,
      ),
    );
    if (link) return { resourceType, resourceId: link.resourceId };
  }
  return null;
}

/** Trim optional display metadata; blank normalizes to NULL. */
export function normalizeNullable(
  value: string | null | undefined,
): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === "23505") return true;
  if ("cause" in error) return isUniqueViolation(error.cause);
  return false;
}

export const resourceNotFound = () =>
  new HTTPException(404, { message: "Resource not found" });

/**
 * KFL-368 Project guard: resource-privilege lattice on the Project itself
 * (beyond the organization-level `project:*` permission), matching the
 * no-leak convention of hiding an inaccessible Project with a uniform 404.
 */
export async function assertProjectPrivilege(
  organizationId: string,
  projectId: string,
  userId: string,
  required: "view" | "edit",
): Promise<void> {
  const allowed = await requireResourcePrivilege({
    organizationId,
    resourceType: "project",
    resourceId: projectId,
    userId,
    required,
  });
  if (!allowed) {
    throw new HTTPException(404, { message: "Project not found" });
  }
}
