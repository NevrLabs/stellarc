import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../../database/effect-sql";
import { publishEvent } from "../../../events";
import { requireResourcePrivilege } from "../../../resource-access";
import { assertProjectPrivilege, findLink, linkTable } from "./shared";

export type DeleteProjectResourceLinkInput = {
  organizationId: string;
  projectId: string;
  linkId: string;
  userId: string;
};

/**
 * KFL-368: delete an association row only. Never mutates the Resource.
 * Returns 204 via the router; the controller throws a uniform 404 when the
 * link is missing, cross-org, or its target is no longer viewable.
 */
async function deleteProjectResourceLink(
  input: DeleteProjectResourceLinkInput,
) {
  await assertProjectPrivilege(
    input.organizationId,
    input.projectId,
    input.userId,
    "edit",
  );

  const found = await findLink({
    organizationId: input.organizationId,
    projectId: input.projectId,
    linkId: input.linkId,
  });
  if (!found) {
    return;
  }

  const canView = await requireResourcePrivilege({
    organizationId: input.organizationId,
    resourceType: found.resourceType,
    resourceId: found.resourceId,
    userId: input.userId,
    required: "view",
  });
  if (!canView) {
    throw new HTTPException(404, { message: "Resource link not found" });
  }

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM ${sql(linkTable(found.resourceType))}
        WHERE id = ${input.linkId}`,
    ),
  );

  await publishEvent("project.updated", {
    organizationId: input.organizationId,
    projectId: input.projectId,
  });
}

export default deleteProjectResourceLink;
