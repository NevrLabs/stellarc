import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
import { decided } from "../../../utils/decided";
import type { PluginContext } from "../../types";
import type { GitHubConfig } from "../config";
import { getGithubApp } from "../utils/github-app";

/**
 * The App is installed on the accounts of many organizations, and its key opens
 * all of them. An organization reaches an installation only while it is
 * connected to the account that the App is installed on
 * (`organization_github_installation`).
 */

/** What a webhook says about where it comes from. Its signature proves the
 * installation; the repository is only what it is about. */
export type WebhookSource = {
  installation?: { id: number };
  repository: { owner: { login: string; id?: number }; name: string };
};

/** The organizations connected to an installation, or to its account: an App
 * that is installed again gets a new number. The account is the one given, or
 * the one that a connection to this installation has. Connections older than
 * the column hold account 0, which is nobody's. */
export async function organizationsConnectedTo(
  installationId: number,
  accountId: number | null,
): Promise<string[]> {
  const rows = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ organizationId: Schema.String }),
        sql`SELECT DISTINCT organization_id AS "organizationId"
          FROM organization_github_installation
          WHERE installation_id = ${installationId}
            OR account_id = ${accountId}
            OR account_id IN (SELECT account_id
              FROM organization_github_installation
              WHERE installation_id = ${installationId} AND account_id <> 0)`,
      ),
    ),
  );
  return rows.map((row) => row.organizationId);
}

/** An installation stays on its account, so GitHub is asked once for each. */
const accounts = new Map<number, number>();

/** The account that the App is installed on, as GitHub says. */
async function accountOf(installationId: number): Promise<number | null> {
  const known = accounts.get(installationId);
  if (known) return known;
  try {
    const app = getGithubApp();
    const response = await app?.octokit.rest.apps.getInstallation({
      installation_id: installationId,
    });
    const account = response?.data.account?.id;
    if (!account) return null;
    accounts.set(installationId, account);
    return account;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return null;
    throw error;
  }
}

/** The organizations that a webhook counts for. */
export async function organizationsOfWebhook({
  installation,
  repository,
}: WebhookSource): Promise<string[]> {
  const id = installation?.id;
  if (typeof id !== "number") return [];
  const connected = await organizationsConnectedTo(id, null);
  const owner = repository.owner.id;
  if (connected.length > 0 || typeof owner !== "number") return connected;
  // Installed again, perhaps. The payload's owner only saves the question when
  // nobody here is connected to that account.
  const candidates = await organizationsConnectedTo(id, owner);
  if (candidates.length === 0) return [];
  return (await accountOf(id)) === owner ? candidates : [];
}

/** The App on the repository of a board, or `null` when the organization of
 * the board is not connected to its account. GitHub is asked each time: the
 * repository may have gone to another account, and its old name leads there. */
export async function installationClient(
  organizationId: string,
  {
    repositoryOwner: owner,
    repositoryName: repo,
  }: Pick<GitHubConfig, "repositoryOwner" | "repositoryName">,
) {
  const app = getGithubApp();
  if (!app) throw new Error("GitHub App not configured");
  const installation = await app.octokit.rest.apps
    .getRepoInstallation({ owner, repo })
    .then(
      ({ data }) => data,
      (error: { status?: number }) => {
        if (error.status === 404) return null;
        throw error;
      },
    );
  if (!installation) return null;
  const connected = await organizationsConnectedTo(
    installation.id,
    installation.account?.id ?? null,
  );
  if (!connected.includes(organizationId)) return null;
  return app.getInstallationOctokit(installation.id);
}

/** The App for a change of a task that goes to the issue of an integration:
 * `null` when the task is no longer in the organization of the integration, or
 * that is not connected to the account. */
export async function clientForTask(taskId: string, context: PluginContext) {
  const [board] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ organizationId: Schema.String }),
        sql`SELECT theirs.organization_id AS "organizationId"
          FROM integration
            JOIN board theirs ON integration.board_id = theirs.id
            JOIN board ON board.organization_id = theirs.organization_id
            JOIN task ON task.board_id = board.id
          WHERE integration.id = ${context.integrationId}
            AND task.id = ${taskId}`,
      ),
    ),
  );
  const client =
    board &&
    (await installationClient(
      board.organizationId,
      context.config as GitHubConfig,
    ));
  if (!client) {
    console.warn(
      `[GitHub] Task ${taskId} is not sent: its organization has no connection to the account of integration ${context.integrationId}`,
    );
    return null;
  }
  return client;
}
