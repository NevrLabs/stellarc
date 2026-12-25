import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { publishEvent } from "../../events";
import { requireAuthoredUpdate } from "./list-project-updates";
import {
  requireAccessibleProject,
  requireCurrentOrganizationMember,
} from "./update-guards";

/**
 * Author-only hard delete — no tombstone. The next-newest Update becomes the
 * latest health; with zero rows left the Project renders "No update" again.
 */
export default async function deleteProjectUpdateController(options: {
  organizationId: string;
  projectId: string;
  updateId: string;
  userId: string;
}) {
  await requireCurrentOrganizationMember({
    organizationId: options.organizationId,
    userId: options.userId,
  });
  await requireAccessibleProject({
    organizationId: options.organizationId,
    projectId: options.projectId,
    userId: options.userId,
    edit: true,
  });

  const existing = await requireAuthoredUpdate(options);

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM project_update WHERE id = ${existing.id}`,
    ),
  );

  await publishEvent("project-update.deleted", {
    organizationId: existing.organizationId,
    projectId: existing.projectId,
    updateId: existing.id,
    health: existing.health,
  });

  return { success: true };
}
