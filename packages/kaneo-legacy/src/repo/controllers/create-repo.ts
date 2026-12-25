import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { REPO, type RepoRow } from "../rows";

type CreateRepoOptions = {
  organizationId: string;
  provider: "github" | "gitea";
  owner: string;
  name: string;
  url: string;
  externalId?: string;
  description?: string;
  defaultBranch?: string;
  isPrivate?: boolean;
  config?: Record<string, unknown>;
};

async function createRepo(options: CreateRepoOptions) {
  // The insert races the dialog's own duplicate check, so the constraint is the
  // source of truth: repo_org_provider_owner_name_unique.
  const [createdRepo] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<RepoRow>`INSERT INTO repo (id, organization_id, provider,
          owner, name, url, external_id, description, default_branch,
          is_private, config)
        VALUES (${createId()}, ${options.organizationId}, ${options.provider},
          ${options.owner}, ${options.name}, ${options.url},
          ${options.externalId ?? null}, ${options.description ?? null},
          ${options.defaultBranch ?? null}, ${options.isPrivate ?? false},
          ${options.config ? PgTypes.jsonb(options.config) : null})
        ON CONFLICT (organization_id, provider, owner, name) DO NOTHING
        RETURNING ${sql.literal(REPO)}`,
    ),
  );

  if (!createdRepo) {
    throw new HTTPException(409, {
      message: `${options.owner}/${options.name} is already connected to this organization`,
    });
  }

  return createdRepo;
}

export default createRepo;
