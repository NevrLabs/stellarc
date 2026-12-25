import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { CONNECTED } from "../rows";
import { syncRepo } from "./sync-gitea-repo";

/**
 * Resolve a GitHub event to the first-class Repo entity and refresh its
 * mirror. Webhooks deliberately do not inspect/create/update tasks.
 */
async function syncRepoFromWebhook({
  owner,
  name,
}: {
  owner: string;
  name: string;
}): Promise<boolean> {
  const [repo] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`SELECT id FROM repo
        WHERE provider = 'github' AND owner = ${owner} AND name = ${name}
          AND is_active AND ${sql.literal(CONNECTED)}
        LIMIT 1`,
    ),
  );

  if (!repo) return false;
  await syncRepo(repo.id);
  return true;
}

export function getWebhookRepoSlug(
  payload: unknown,
): { owner: string; name: string } | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const repository = (payload as { repository?: unknown }).repository;
  if (!repository || typeof repository !== "object") return undefined;
  const r = repository as {
    name?: unknown;
    owner?: { login?: unknown; username?: unknown };
  };
  const owner = r.owner?.login ?? r.owner?.username;
  return typeof owner === "string" && typeof r.name === "string"
    ? { owner, name: r.name }
    : undefined;
}

export async function syncGitHubWebhookPayload(payload: unknown) {
  const slug = getWebhookRepoSlug(payload);
  return slug ? syncRepoFromWebhook(slug) : false;
}
