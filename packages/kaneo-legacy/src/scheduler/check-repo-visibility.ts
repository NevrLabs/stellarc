import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import { GiteaApiError, giteaFetch } from "../plugins/gitea/utils/gitea-api";
import { getGitHubRepoClient } from "../repo/controllers/manage-github-repo";
import { REPO, type RepoRow } from "../repo/rows";
import { readConfig } from "../repo/services/sync-gitea-repo";

type Answer = { isOpen: boolean; externalId: string | null };

/** The id tells whether it is still the repository that was connected: a name
 * can go to another one, there and here. */
async function askGitHub({ id, externalId }: RepoRow): Promise<Answer> {
  const { octokit, repo } = await getGitHubRepoClient(id);
  const { data } = await octokit.rest.repos.get({
    owner: repo.owner,
    repo: repo.name,
  });
  return {
    isOpen: !data.private && String(data.id) === externalId,
    externalId,
  };
}

/** Asked without the token, as anybody would: an owner or a whole server can be
 * for signed-in people only, and the repository does not say so. */
async function askGitea(repo: RepoRow): Promise<Answer> {
  const { baseUrl, token } = readConfig(repo);
  const ask = async (as: string | null) => {
    const found = await giteaFetch<{ id?: number }>(
      baseUrl,
      as,
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`,
    );
    return found?.id === undefined ? null : String(found.id);
  };
  // Whoever connects it need not give the id. The first look keeps it, but not
  // for a private one: its name may have gone to another repository since.
  const externalId =
    repo.externalId ?? (repo.isPrivate ? null : await ask(token));
  if (externalId === null) return { isOpen: false, externalId };
  const seen = await ask(null).catch((error) => {
    if (isRefusal(error)) return null;
    throw error;
  });
  return { isOpen: seen !== null && seen === externalId, externalId };
}

/** "Not for you" is an answer. No answer, or a limit, is none. */
const isRefusal = (error: unknown) =>
  error instanceof GiteaApiError
    ? error.kind === "HTTP_ERROR" && [401, 403, 404].includes(error.status)
    : (error as { status?: number }).status === 404;

async function checkRepo(repo: RepoRow) {
  const asked = PgTypes.timestamp(new Date());
  const { isOpen, externalId } = await (
    repo.provider === "gitea" ? askGitea(repo) : askGitHub(repo)
  ).catch((error) => {
    if (isRefusal(error)) return { isOpen: false, externalId: null };
    throw error;
  });
  // An answer that comes late does not replace one to a later question.
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE repo
        SET is_private = ${!isOpen}, visibility_checked_at = ${asked},
          external_id = coalesce(external_id, ${externalId})
        WHERE id = ${repo.id} AND (visibility_checked_at IS NULL
          OR visibility_checked_at <= ${asked})`,
    ),
  );
}

/**
 * Asks each provider whether anybody may read the repository. Apart from the
 * sync of its content, which can take long or fail halfway.
 */
export async function checkRepoVisibility(limitMs = 30_000): Promise<void> {
  const repos = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<RepoRow>`SELECT ${sql.literal(REPO)} FROM repo
        WHERE is_active ORDER BY visibility_checked_at NULLS FIRST, id`,
    ),
  );
  await Effect.runPromise(
    Effect.forEach(
      repos,
      (repo) =>
        Effect.tryPromise(() => checkRepo(repo)).pipe(
          Effect.timeout(limitMs),
          Effect.catch((error) =>
            Effect.sync(() =>
              console.error(
                `[Scheduler] Visibility check failed for repo ${repo.id}:`,
                error.cause instanceof Error ? error.cause.message : error,
              ),
            ),
          ),
        ),
      { concurrency: 5, discard: true },
    ),
  );
}
