import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import type { UpdateEdit } from "./utils/append-update-edit";

export type ProjectUpdateRow = {
  id: string;
  organizationId: string;
  projectId: string;
  authorId: string;
  content: string;
  health: string;
  editHistory: UpdateEdit[];
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `project_update` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const PROJECT_UPDATE = `id, organization_id AS "organizationId",
  project_id AS "projectId", author_id AS "authorId", content, health,
  edit_history AS "editHistory", created_at AS "createdAt",
  updated_at AS "updatedAt"`;

/**
 * Canonical ProjectUpdateRow shape for the web client. Author display name is
 * joined at read time; health is the row's authored value (latest-update-wins
 * is a presentation rule, not a projection).
 */
export function listProjectUpdates(organizationId: string, projectId: string) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      // Newest first. `id` breaks equal-timestamp ties stably.
      (sql) => sql<ProjectUpdateRow & { authorName: string | null }>`
        SELECT post.id, post.organization_id AS "organizationId",
          post.project_id AS "projectId", post.author_id AS "authorId",
          author.name AS "authorName", post.content, post.health,
          post.edit_history AS "editHistory", post.created_at AS "createdAt",
          post.updated_at AS "updatedAt"
        FROM project_update post
          LEFT JOIN "user" author ON post.author_id = author.id
        WHERE post.organization_id = ${organizationId}
          AND post.project_id = ${projectId}
        ORDER BY post.created_at DESC, post.id DESC`,
    ),
  );
}
