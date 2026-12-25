import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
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

/**
 * What a task may show of repositories to this viewer, or to anybody when
 * there is none, as on a public board. An `external_link` has only an address,
 * so its repository is the one whose address it begins with. A link to a
 * repository that the organization does not list, and one that somebody added
 * by hand, belong to the board.
 */
export async function shownOfRepos(organizationId: string, userId?: string) {
  const repos = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; url: string; isOpen: boolean }>`
        SELECT repo.id, repo.url, NOT repo.is_private
            AND coalesce(repo.org_privilege,
              organization.default_resource_privilege) <> 'none' AS "isOpen"
        FROM repo JOIN organization ON repo.organization_id = organization.id
        WHERE organization.id = ${organizationId}`,
    ),
  );
  const visible = userId
    ? await onlyVisible(
        { userId, organizationId },
        "repo",
        repos,
        (repo) => repo.id,
      )
    : repos.filter((repo) => repo.isOpen);
  const ids = new Set(visible.map((repo) => repo.id));
  const hidden = repos
    .filter((repo) => !ids.has(repo.id))
    .map((repo) => `${repo.url.replace(/\/+$/, "").toLowerCase()}/`);

  return {
    item: (link: { repoId: string | null }) =>
      link.repoId !== null && ids.has(link.repoId),
    link: (link: { resourceType: string; url: string }) =>
      link.resourceType === "link" ||
      !hidden.some((url) => link.url.toLowerCase().startsWith(url)),
  };
}
