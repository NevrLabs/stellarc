import { and, desc, eq } from "drizzle-orm";
import db from "../database";
import {
  projectUpdateTable,
  userTable,
} from "../database/schema";

/**
 * Canonical ProjectUpdateRow shape for the web client. Author display name is
 * joined at read time; health is the row's authored value (latest-update-wins
 * is a presentation rule, not a projection).
 */
export const projectUpdateSelection = {
  id: projectUpdateTable.id,
  organizationId: projectUpdateTable.organizationId,
  projectId: projectUpdateTable.projectId,
  authorId: projectUpdateTable.authorId,
  authorName: userTable.name,
  content: projectUpdateTable.content,
  health: projectUpdateTable.health,
  editHistory: projectUpdateTable.editHistory,
  createdAt: projectUpdateTable.createdAt,
  updatedAt: projectUpdateTable.updatedAt,
} as const;

export function listProjectUpdates(organizationId: string, projectId: string) {
  return (
    db
      .select(projectUpdateSelection)
      .from(projectUpdateTable)
      .leftJoin(userTable, eq(projectUpdateTable.authorId, userTable.id))
      .where(
        and(
          eq(projectUpdateTable.organizationId, organizationId),
          eq(projectUpdateTable.projectId, projectId),
        ),
      )
      // Newest first. `id` breaks equal-timestamp ties stably.
      .orderBy(desc(projectUpdateTable.createdAt), desc(projectUpdateTable.id))
  );
}
