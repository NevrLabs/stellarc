import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { REPO, type RepoRow } from "../rows";
import getRepo from "./get-repo";
import { getGitHubRepoClient } from "./manage-github-repo";

type UpdateRepoOptions = {
  name?: string;
  description?: string;
  isActive?: boolean;
  config?: { icon?: string | null };
};

/**
 * The name is what GitHub is asked for, so another one would show another
 * repository, also one that is hidden here. It may change only as it did on
 * GitHub, where the repository keeps its id.
 */
async function requireSameGitHubRepo(repo: RepoRow, name: string) {
  const { octokit } = await getGitHubRepoClient(repo.id);
  const id = await octokit.rest.repos
    .get({ owner: repo.owner, repo: name })
    .then(
      ({ data }) => String(data.id),
      (error: { status?: number }) => {
        if (error.status === 404) return null;
        throw error;
      },
    );
  if (id === null || id !== repo.externalId) {
    throw new HTTPException(409, {
      message: `${repo.owner}/${name} is another repository on GitHub`,
    });
  }
}

async function updateRepo(
  id: string,
  organizationId: string,
  updates: UpdateRepoOptions,
) {
  // Throws 404 when the repo is missing or belongs to another organization.
  const existingRepo = await getRepo(id, organizationId);
  const { name, description, isActive, config } = updates;

  if ([name, description, isActive, config].every((v) => v === undefined)) {
    return existingRepo;
  }
  if (
    existingRepo.provider === "github" &&
    name !== undefined &&
    name !== existingRepo.name
  ) {
    await requireSameGitHubRepo(existingRepo, name);
  }

  // PATCH-style merge: only fields present in the payload are written, and
  // `config` is shallow-merged onto whatever the repo already stores.
  const [updatedRepo] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<RepoRow>`UPDATE repo SET ${sql.csv([
        ...(name === undefined ? [] : [sql`name = ${name}`]),
        ...(description === undefined
          ? []
          : [sql`description = ${description}`]),
        ...(isActive === undefined ? [] : [sql`is_active = ${isActive}`]),
        ...(config === undefined
          ? []
          : [sql`config = coalesce(config, '{}') || ${PgTypes.jsonb(config)}`]),
        sql`updated_at = ${now()}`,
      ])}
        WHERE id = ${id} AND organization_id = ${organizationId}
        RETURNING ${sql.literal(REPO)}`,
    ),
  );

  // It went away since: the same refusal as for one that never was.
  return updatedRepo ?? getRepo(id, organizationId);
}

export default updateRepo;
