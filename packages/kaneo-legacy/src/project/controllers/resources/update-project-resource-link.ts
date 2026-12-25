import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../../database/effect-sql";
import { publishEvent } from "../../../events";
import { requireResourcePrivilege } from "../../../resource-access";
import type { ProjectResourceRelationship } from "../../project-resource-projection";
import {
  assertProjectPrivilege,
  findLink,
  findResources,
  type LinkRow,
  linkColumns,
  linkTable,
  normalizeNullable,
  toLink,
} from "./shared";

export type UpdateProjectResourceLinkInput = {
  organizationId: string;
  projectId: string;
  linkId: string;
  userId: string;
  relationship: ProjectResourceRelationship;
  label?: string | null;
  note?: string | null;
  rank?: number;
};

const linkNotFound = () =>
  new HTTPException(404, { message: "Resource link not found" });

/**
 * KFL-368: update a Project-scoped link's mutable metadata. Resource type and
 * ID are immutable; the linked target must still be `view`-discoverable.
 */
async function updateProjectResourceLink(
  input: UpdateProjectResourceLinkInput,
) {
  await assertProjectPrivilege(
    input.organizationId,
    input.projectId,
    input.userId,
    "edit",
  );

  const scope = {
    projectId: input.projectId,
    organizationId: input.organizationId,
    linkId: input.linkId,
  };

  const found = await findLink(scope);

  if (!found) throw linkNotFound();

  const { resourceType, resourceId } = found;

  const canView = await requireResourcePrivilege({
    organizationId: input.organizationId,
    resourceType,
    resourceId,
    userId: input.userId,
    required: "view",
  });
  if (!canView) throw linkNotFound();

  const [link] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<LinkRow>`UPDATE ${sql(linkTable(resourceType))}
        SET relationship = ${input.relationship},
          label = ${normalizeNullable(input.label)},
          note = ${normalizeNullable(input.note)},
          rank = ${PgTypes.int4(input.rank ?? 0)}
        WHERE id = ${input.linkId}
        RETURNING ${sql.literal(linkColumns(resourceType))}`,
    ),
  );
  const [resource] = await findResources(input.organizationId, resourceType, [
    resourceId,
  ]);
  if (!resource || !link) throw linkNotFound();

  await publishEvent("project.updated", {
    organizationId: input.organizationId,
    projectId: input.projectId,
  });

  return toLink(resourceType, link, resource);
}

export default updateProjectResourceLink;
