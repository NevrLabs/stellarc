import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import { GiteaApiError, giteaFetch } from "../plugins/gitea/utils/gitea-api";
import { getGitHubRepoClient } from "../repo/controllers/manage-github-repo";
import { REPO, type RepoRow } from "../repo/rows";
import { readConfig } from "../repo/services/sync-gitea-repo";

/** The id tells whether it is still the repository that was connected: a name
 * can go to another one, there and here. */
async function askGitHub({ id, externalId }: RepoRow): Promise<boolean> {
  const { octokit, repo } = await getGitHubRepoClient(id);
  const answer = await octokit.rest.repos
    .get({ owner: repo.owner, repo: repo.name })
    .catch(refused);
  return (
    answer !== null &&
    !answer.data.private &&
    String(answer.data.id) === externalId
  );
}

/** Asked without the token, as anybody would: an owner or a whole server can be
 * for signed-in people only, and the repository does not say so. */
async function askGitea(repo: RepoRow): Promise<boolean> {
  const seen = await giteaFetch<{ id?: number; private?: boolean }>(
    readConfig(repo).baseUrl,
    null,
    `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`,
  ).catch(refused);
  return seen?.private === false && String(seen.id) === repo.externalId;
}

/** "Not for you" is an answer. No answer, or a limit, is none. */
function refused(error: unknown) {
  const isRefusal =
    error instanceof GiteaApiError
      ? error.kind === "HTTP_ERROR" && [401, 403, 404].includes(error.status)
      : (error as { status?: number }).status === 404;
  if (isRefusal) return null;
  throw error;
}

async function checkRepo(repo: RepoRow) {
  // The database's clock, which also tells how old the answer is: servers may
  // differ, and a time in the future would count for too long.
  const [{ asked }] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) =>
        sql<{ asked: string }>`SELECT (now() AT TIME ZONE 'utc')::text AS asked`,
    ),
  );
  // Without an id nobody knows which repository its content is from.
  const isOpen =
    repo.externalId !== null &&
    (await (repo.provider === "gitea" ? askGitea(repo) : askGitHub(repo)));
  // An answer that comes late does not replace one to a later question, and
  // one about a former name is none.
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE repo
        SET is_private = ${!isOpen}, visibility_checked_at = ${asked}::timestamp
        WHERE id = ${repo.id} AND name = ${repo.name}
          AND (visibility_checked_at IS NULL
            OR visibility_checked_at <= ${asked}::timestamp)`,
    ),
  );
}

/**
 * Asks each provider whether anybody may read the repository. Apart from the
 * sync of its content, which can take long or fail halfway.
 *
 * ponytail: one queue for all providers. With well over 1,000 repositories
 * behind one that never answers, a round takes hours: then one per provider.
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
