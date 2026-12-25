import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  getResourcePrivilege,
  listAccessibleResourceIds,
  privilegeAllows,
} from "../resource-access";
import { requireOrganizationPermission } from "../utils/require-organization-permission";
import { validateOrganizationAccess } from "../utils/validate-organization-access";

/**
 * What `organizationAccess.fromBoard` and `requireOrganizationPermission` ask
 * for the one board in a route's path, for boards that only the handler knows.
 */
export async function requireBoardsEdit(
  c: Context,
  organizationId: string,
  boardIds: Iterable<string>,
  permissions: Record<string, string[]>,
): Promise<void> {
  const userId = c.get("userId");
  await validateOrganizationAccess(userId, organizationId, c.get("apiKey")?.id);
  for (const resourceId of boardIds) {
    const privilege = await getResourcePrivilege({
      organizationId,
      resourceType: "board",
      resourceId,
      userId,
    });
    if (!privilegeAllows(privilege, "edit")) {
      throw new HTTPException(404, { message: "Board not found" });
    }
  }
  c.set("organizationId", organizationId);
  await requireOrganizationPermission(permissions)(c, async () => {});
}

/** The rows on boards of this organization that the user may view. */
export async function onVisibleBoards<T extends { boardId: string }>(
  userId: string,
  organizationId: string,
  rows: readonly T[],
): Promise<T[]> {
  const visible = new Set(
    await listAccessibleResourceIds({
      organizationId,
      resourceType: "board",
      userId,
      resourceIds: [...new Set(rows.map((row) => row.boardId))],
    }),
  );
  return rows.filter((row) => visible.has(row.boardId));
}
