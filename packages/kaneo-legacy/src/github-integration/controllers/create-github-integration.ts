import { createId } from "@paralleldrive/cuid2";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { defaultGitHubConfig } from "../../plugins/github/config";
import { organizationsConnectedTo } from "../../plugins/github/services/connections";
import { getGithubApp } from "../../plugins/github/utils/github-app";
import { decided } from "../../utils/decided";
import { notConnected } from "../installations";
import { INTEGRATION, type IntegrationRow } from "../rows";

const Board = Schema.Struct({ organizationId: Schema.String });

async function createGithubIntegration({
  boardId,
  repositoryOwner,
  repositoryName,
}: {
  boardId: string;
  repositoryOwner: string;
  repositoryName: string;
}) {
  const githubApp = getGithubApp();

  if (!githubApp) {
    throw new HTTPException(500, {
      message: "GitHub app not configured",
    });
  }

  const boardNotFound = () =>
    new HTTPException(404, { message: "Board not found" });
  const [board] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Board,
        sql`SELECT organization_id AS "organizationId" FROM board
          WHERE id = ${boardId}`,
      ),
    ),
  );

  if (!board) {
    throw boardNotFound();
  }

  let installationId: number | null = null;
  let accountId: number | null = null;
  try {
    const { data: installation } =
      await githubApp.octokit.rest.apps.getRepoInstallation({
        owner: repositoryOwner,
        repo: repositoryName,
      });
    installationId = installation.id;
    accountId = installation.account?.id ?? null;
  } catch (error) {
    console.warn("Could not get installation ID for repository:", error);
  }

  // The same answer whether the App reaches a repository of somebody else's
  // account or there is none of that name.
  const connected = installationId
    ? await organizationsConnectedTo(installationId, accountId)
    : await organizationsConnectedByName(repositoryOwner);
  if (!connected.includes(board.organizationId)) {
    throw notConnected(repositoryOwner);
  }

  // GitHub answers to old names and other spellings too. Webhooks come with the
  // name that it has now.
  if (installationId) {
    const octokit = await githubApp.getInstallationOctokit(installationId);
    const { data: repository } = await octokit.rest.repos.get({
      owner: repositoryOwner,
      repo: repositoryName,
    });
    repositoryOwner = repository.owner.login;
    repositoryName = repository.name;
  }

  if (await isTaken({ boardId, repositoryOwner, repositoryName, connected })) {
    throw new HTTPException(409, {
      message: `Repository ${repositoryOwner}/${repositoryName} is already linked to another board`,
    });
  }

  const config = JSON.stringify({
    repositoryOwner,
    repositoryName,
    installationId,
    ...defaultGitHubConfig,
  });

  // GitHub took its time: the board is still the organization's.
  const [integration] = await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const updated = yield* sql<IntegrationRow>`UPDATE integration
        SET config = ${config}, is_active = true, updated_at = ${now()}
        FROM board
        WHERE integration.board_id = ${boardId} AND integration.type = 'github'
          AND board.id = integration.board_id
          AND board.organization_id = ${board.organizationId}
        RETURNING ${sql.literal(INTEGRATION)}`;
      if (updated.length > 0) return updated;
      return yield* sql<IntegrationRow>`INSERT INTO integration
          (id, board_id, type, config, is_active)
        SELECT ${createId()}, board.id, 'github', ${config}, true FROM board
        WHERE board.id = ${boardId}
          AND board.organization_id = ${board.organizationId}
        RETURNING ${sql.literal(INTEGRATION)}`;
    }),
  );

  if (!integration) {
    throw boardNotFound();
  }

  return {
    id: integration.id,
    boardId: integration.boardId,
    repositoryOwner,
    repositoryName,
    installationId,
    isActive: integration.isActive,
    createdAt: integration.createdAt,
    updatedAt: integration.updatedAt,
  };
}

/** For a repository that the App does not reach yet, or when GitHub does not
 * answer. */
async function organizationsConnectedByName(account: string) {
  const rows = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Board,
        sql`SELECT DISTINCT organization_id AS "organizationId"
          FROM organization_github_installation
          WHERE lower(account_login) = lower(${account})`,
      ),
    ),
  );
  return rows.map(({ organizationId }) => organizationId);
}

/** Whether another board has the repository, of an organization that may: one
 * without a connection to the account keeps the name from nobody. */
async function isTaken({
  boardId,
  repositoryOwner,
  repositoryName,
  connected,
}: {
  boardId: string;
  repositoryOwner: string;
  repositoryName: string;
  connected: string[];
}) {
  const others = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ config: string }>`SELECT integration.config
        FROM integration JOIN board ON integration.board_id = board.id
        WHERE integration.type = 'github' AND board.id <> ${boardId}
          AND board.organization_id = ANY(${connected})`,
    ),
  );
  return others.some(({ config }) => {
    try {
      const other = JSON.parse(config);
      return (
        other.repositoryOwner === repositoryOwner &&
        other.repositoryName === repositoryName
      );
    } catch {
      return false;
    }
  });
}

export default createGithubIntegration;
