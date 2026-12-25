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
  required?: "view" | "edit",
) {
  const visible = new Set(
    await listAccessibleResourceIds({
      organizationId,
      resourceType,
      userId,
      resourceIds: [...new Set(rows.map(idOf))],
      required,
    }),
  );
  return rows.filter((row) => visible.has(idOf(row)));
}

/** Host and path, which is what makes two addresses the same repository. */
function place(address: string) {
  const url = URL.parse(address);
  if (!url) return null;
  const host = url.hostname.replace(/^www\./, "");
  const path = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
  return { host, path: `${host}${path}/`.toLowerCase() };
}

/**
 * What a task may show of repositories to this viewer, or to anybody when
 * there is none, as on a public board. An `external_link` has only an address,
 * so its repository is the one whose address it begins with. One that somebody
 * added by hand belongs to the board. So does a link to a repository that the
 * organization does not list, but nobody knows whether that is private: a
 * public board leaves it out. The same goes for one whose provider has not
 * said for hours that it is open, as when it is paused or does not answer.
 */
export async function shownOfRepos(organizationId: string, userId?: string) {
  const repos = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        url: string;
        slug: string;
        isOpen: boolean;
      }>`
        SELECT repo.id, repo.url, repo.owner || '/' || repo.name AS slug,
          NOT repo.is_private
            AND repo.visibility_checked_at >
              (now() AT TIME ZONE 'utc') - interval '3 hours'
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
  // Under its address, and under the name it has now: a rename leaves the
  // address as it was.
  const places = (shown: boolean) =>
    repos
      .filter((repo) => ids.has(repo.id) === shown)
      .flatMap((repo) => {
        const at = place(repo.url);
        if (!at) return [];
        const parts = at.path.split("/");
        // The address of a whole server is not that of a repository.
        const whole = parts.length <= 3;
        const server = whole ? at.host : parts.slice(0, -3).join("/");
        const named = `${server}/${repo.slug}/`.toLowerCase();
        return whole ? [named] : [at.path, named];
      });
  const hidden = places(false);
  const open = places(true);

  return {
    item: (link: { repoId: string | null }) =>
      link.repoId !== null && ids.has(link.repoId),
    link: (link: { resourceType: string; url: string }) => {
      if (link.resourceType === "link") return true;
      const at = place(link.url)?.path;
      if (!at || hidden.some((path) => at.startsWith(path))) return false;
      return userId !== undefined || open.some((path) => at.startsWith(path));
    },
  };
}
