import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import {
  listProjectUpdates,
  PROJECT_UPDATE,
  type ProjectUpdateRow,
} from "../project-update-projection";
import { requireAccessibleProject } from "./update-guards";

/**
 * List a Project's Updates, newest first. A Project with zero updates returns
 * [] — "No update" is a presentation of zero rows, never 404 and never a
 * sentinel row.
 */
export default async function listProjectUpdatesController(options: {
  organizationId: string;
  projectId: string;
  userId: string;
}) {
  await requireAccessibleProject({
    organizationId: options.organizationId,
    projectId: options.projectId,
    userId: options.userId,
  });

  return listProjectUpdates(options.organizationId, options.projectId);
}

/** Shared author-only lookup for update/edit/delete (no-leak 404). */
export async function requireAuthoredUpdate(options: {
  organizationId: string;
  projectId: string;
  updateId: string;
  userId: string;
}) {
  const [update] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<ProjectUpdateRow>`SELECT ${sql.literal(PROJECT_UPDATE)}
        FROM project_update
        WHERE id = ${options.updateId} AND project_id = ${options.projectId}
          AND organization_id = ${options.organizationId}
        LIMIT 1`,
    ),
  );
  if (!update || update.authorId !== options.userId) {
    throw new HTTPException(404, {
      message: "Project not found",
    });
  }
  return update;
}
