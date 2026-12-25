import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../../database/effect-sql";
import { publishEvent } from "../../../events";
import { requireResourcePrivilege } from "../../../resource-access";
import type {
  ProjectResourceRelationship,
  ProjectResourceType,
} from "../../project-resource-projection";
import {
  assertProjectPrivilege,
  findResources,
  isUniqueViolation,
  type LinkRow,
  linkColumns,
  linkIdColumn,
  linkTable,
  normalizeNullable,
  resourceNotFound,
  toLink,
} from "./shared";

export type CreateProjectResourceLinkInput = {
  organizationId: string;
  projectId: string;
  userId: string;
  resourceType: ProjectResourceType;
  resourceId: string;
  relationship: ProjectResourceRelationship;
  label?: string | null;
  note?: string | null;
  rank?: number;
};

/**
 * KFL-368: create a context-only Project↔Resource link. Same-organization
 * existence and target discoverability are checked at controller level for a
 * uniform no-leak 404; the composite FK re-enforces identity for race safety.
 */
async function createProjectResourceLink(
  input: CreateProjectResourceLinkInput,
) {
  await assertProjectPrivilege(
    input.organizationId,
    input.projectId,
    input.userId,
    "edit",
  );

  const [resource] = await findResources(
    input.organizationId,
    input.resourceType,
    [input.resourceId],
  );
  if (!resource) throw resourceNotFound();

  const canView = await requireResourcePrivilege({
    organizationId: input.organizationId,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    userId: input.userId,
    required: "view",
  });
  if (!canView) throw resourceNotFound();

  let link: LinkRow | undefined;
  try {
    [link] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<LinkRow>`INSERT INTO ${sql(linkTable(input.resourceType))}
          (id, organization_id, project_id,
            ${sql(linkIdColumn(input.resourceType))}, relationship, label, note,
            rank, created_by)
          VALUES (${createId()}, ${input.organizationId}, ${input.projectId},
            ${input.resourceId}, ${input.relationship},
            ${normalizeNullable(input.label)}, ${normalizeNullable(input.note)},
            ${PgTypes.int4(input.rank ?? 0)}, ${input.userId})
          RETURNING ${sql.literal(linkColumns(input.resourceType))}`,
      ),
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new HTTPException(409, { message: "Resource already linked" });
    }
    throw error;
  }

  if (!link) throw new HTTPException(500, { message: "Failed to create link" });

  await publishEvent("project.updated", {
    organizationId: input.organizationId,
    projectId: input.projectId,
  });

  return toLink(input.resourceType, link, resource);
}

export default createProjectResourceLink;
