import {
  getResourcePrivilege,
  listAccessibleResourceIds,
  privilegeAllows,
} from "../resource-access";

/** Who asks, in the organization that the guard of the route has checked. */
export type Viewer = { userId: string; organizationId: string };

/** The routes here are guarded by their repository. A board that a request
 * names, or the board of its task, needs its own question. */
export async function mayEditBoard(
  { userId, organizationId }: Viewer,
  boardId: string,
) {
  return privilegeAllows(
    await getResourcePrivilege({
      organizationId,
      resourceType: "board",
      resourceId: boardId,
      userId,
    }),
    "edit",
  );
}

/** Those of the rows whose board, or repository, the viewer may see. */
export async function onlyVisible<A>(
  { userId, organizationId }: Viewer,
  resourceType: "board" | "repo",
  rows: ReadonlyArray<A>,
  idOf: (row: A) => string,
) {
  const visible = new Set(
    await listAccessibleResourceIds({
      organizationId,
      resourceType,
      userId,
      resourceIds: [...new Set(rows.map(idOf))],
    }),
  );
  return rows.filter((row) => visible.has(idOf(row)));
}
