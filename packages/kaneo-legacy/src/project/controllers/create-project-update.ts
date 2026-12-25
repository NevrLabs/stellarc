import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import {
  PROJECT_UPDATE,
  type ProjectUpdateRow,
} from "../project-update-projection";
import {
  requireAccessibleProject,
  requireCurrentOrganizationMember,
} from "./update-guards";

export type CreateUpdateBody = {
  content: string;
  health: "on-track" | "at-risk" | "off-track";
};

export default async function createProjectUpdateController(options: {
  organizationId: string;
  projectId: string;
  userId: string;
  body: CreateUpdateBody;
}) {
  await requireCurrentOrganizationMember({
    organizationId: options.organizationId,
    userId: options.userId,
  });
  // edit privilege gates posting; view is NOT enough.
  await requireAccessibleProject({
    organizationId: options.organizationId,
    projectId: options.projectId,
    userId: options.userId,
    edit: true,
  });

  const [created] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ProjectUpdateRow>`INSERT INTO project_update
        (id, organization_id, project_id, author_id, content, health)
        VALUES (${createId()}, ${options.organizationId}, ${options.projectId},
          ${options.userId}, ${options.body.content}, ${options.body.health})
        RETURNING ${sql.literal(PROJECT_UPDATE)}`,
    ),
  );

  if (!created) {
    throw new HTTPException(500, { message: "Failed to create update" });
  }

  await publishEvent("project-update.created", {
    organizationId: created.organizationId,
    projectId: created.projectId,
    updateId: created.id,
    health: created.health,
  });

  return created;
}
