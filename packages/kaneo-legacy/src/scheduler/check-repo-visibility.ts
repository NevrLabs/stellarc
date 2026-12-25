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
  const answer = await octokit.rest.repos
    .get({ owner: repo.owner, repo: repo.name })
    .catch(refused);
  return {
    isOpen:
      answer !== null &&
      !answer.data.private &&
      String(answer.data.id) === externalId,
    externalId,
  };
}

/** Asked without the token, as anybody would: an owner or a whole server can be
 * for signed-in people only, and the repository does not say so. */
async function askGitea(repo: RepoRow): Promise<Answer> {
  const { baseUrl, token } = readConfig(repo);
  const ask = (as: string | null) =>
    giteaFetch<{ id?: number; private?: boolean }>(
      baseUrl,
      as,
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`,
    );
  // Whoever connects it need not give the id. The first look keeps it, but not
  // for a private one: its name may have gone to another repository since.
  let { externalId } = repo;
  if (externalId === null) {
    if (repo.isPrivate) return { isOpen: false, externalId };
    // Refused here says nothing yet: stored as private it would stay that.
    const own = await ask(token);
    if (own?.id === undefined) throw new Error("Gitea did not say which it is");
    externalId = String(own.id);
  }
  const seen = await ask(null).catch(refused);
  return {
    isOpen: seen?.private === false && String(seen.id) === externalId,
    externalId,
  };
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
  const { isOpen, externalId } = await (repo.provider === "gitea"
    ? askGitea(repo)
    : askGitHub(repo));
  // An answer that comes late does not replace one to a later question, and
  // one about a former name is none.
  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`UPDATE repo
        SET is_private = ${!isOpen}, visibility_checked_at = ${asked}::timestamp,
          external_id = coalesce(external_id, ${externalId})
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
