import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
import { listAccessibleResourceIds } from "../../../resource-access";
import {
  PROJECT_RESOURCE_TYPES,
  type ProjectResourceLink,
} from "../../project-resource-projection";
import {
  assertProjectPrivilege,
  findResources,
  type LinkRow,
  linkColumns,
  linkTable,
  toLink,
} from "./shared";

function compareLinks(a: ProjectResourceLink, b: ProjectResourceLink): number {
  return (
    a.rank - b.rank ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    a.id.localeCompare(b.id)
  );
}

/**
 * KFL-368: union the three association tables in stable `rank, created_at, id`
 * order, applying target `view` filtering per type BEFORE projection so an
 * inaccessible linked Resource is omitted with no metadata or count leakage.
 */
async function listProjectResources(
  organizationId: string,
  projectId: string,
  userId: string,
): Promise<ProjectResourceLink[]> {
  await assertProjectPrivilege(organizationId, projectId, userId, "view");

  const links = await Promise.all(
    PROJECT_RESOURCE_TYPES.map(async (resourceType) => {
      const rows = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<LinkRow>`
            SELECT ${sql.literal(linkColumns(resourceType))}
            FROM ${sql(linkTable(resourceType))}
            WHERE project_id = ${projectId}
              AND organization_id = ${organizationId}`,
        ),
      );
      const visibleIds = await listAccessibleResourceIds({
        organizationId,
        resourceType,
        userId,
        resourceIds: rows.map((link) => link.resourceId),
      });
      if (visibleIds.length === 0) return [];
      const resources = new Map(
        (await findResources(organizationId, resourceType, visibleIds)).map(
          (resource) => [resource.id, resource],
        ),
      );
      return rows.flatMap((link) => {
        const resource = resources.get(link.resourceId);
        return resource ? [toLink(resourceType, link, resource)] : [];
      });
    }),
  );

  return links.flat().sort(compareLinks);
}

export default listProjectResources;
