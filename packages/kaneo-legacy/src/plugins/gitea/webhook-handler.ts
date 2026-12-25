import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import { syncRepo } from "../../repo/services/sync-gitea-repo";
import { getWebhookRepoSlug } from "../../repo/services/webhook-sync";
import { decided } from "../../utils/decided";
import { verifyGiteaSignature } from "./utils/verify-signature";

const Hook = Schema.Struct({
  id: Schema.String,
  secret: Schema.NullOr(Schema.String),
});

/**
 * Gitea webhook ingress for first-class Repos. The payload names the Repo, and
 * several organizations may have one of that name, also on other servers: the
 * delivery counts for those whose own webhook secret signed it. No board/task
 * integration ID exists in this path.
 */
export async function handleGiteaWebhookRequest(
  rawBody: string,
  signatureHeader: string | undefined,
): Promise<{ success: boolean; error?: string }> {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { success: false, error: "Invalid JSON payload" };
  }

  const slug = getWebhookRepoSlug(payload);
  if (!slug?.owner || !slug.name) {
    return { success: false, error: "Webhook repository is missing" };
  }

  const repos = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Hook,
        sql`SELECT id, CASE jsonb_typeof(config -> 'webhookSecret')
              WHEN 'string' THEN config ->> 'webhookSecret' END AS secret
          FROM repo WHERE provider = 'gitea' AND is_active
            AND owner = ${slug.owner} AND name = ${slug.name}
          ORDER BY created_at, id`,
      ),
    ),
  );
  if (repos.length === 0) {
    // A 2xx outcome avoids endless provider retries for repos not managed here.
    return { success: true };
  }

  const signed = repos.filter(
    ({ secret }) =>
      secret !== null && verifyGiteaSignature(rawBody, secret, signatureHeader),
  );
  if (signed.length === 0) {
    return { success: false, error: "Invalid webhook signature" };
  }

  // One that cannot be refreshed keeps no other organization from its news.
  const failures: unknown[] = [];
  for (const { id } of signed) {
    try {
      await syncRepo(id);
    } catch (error) {
      failures.push(error);
      console.error(`[Gitea Webhook] Repo ${id} was not refreshed:`, error);
    }
  }
  if (failures.length === signed.length) throw failures[0];
  return { success: true };
}
