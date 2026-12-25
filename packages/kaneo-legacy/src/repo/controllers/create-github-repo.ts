import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { getInstallationOctokit } from "../../plugins/github/utils/github-app";
import { decided } from "../../utils/decided";
import createRepo from "./create-repo";

export async function createGithubRepo({
  organizationId,
  installationId,
  owner,
  name,
}: {
  organizationId: string;
  installationId: number;
  owner: string;
  name: string;
}) {
  const [connection] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({ accountId: Schema.Number }),
        sql`SELECT account_id AS "accountId"
          FROM organization_github_installation
          WHERE organization_id = ${organizationId}
            AND installation_id = ${installationId} LIMIT 1`,
      ),
    ),
  );
  if (!connection) {
    throw new HTTPException(400, {
      message: "GitHub account is not connected to this organization",
    });
  }

  const unavailable = () =>
    new HTTPException(404, {
      message: "Repository is not available to this GitHub account",
    });
  try {
    const octokit = await getInstallationOctokit(installationId);
    const { data } = await octokit.rest.repos.get({ owner, repo: name });
    // An installation's token reads every public repository. Only those of the
    // connected account are this organization's to connect.
    if (data.owner.id !== connection.accountId) throw unavailable();
    // Renamed on GitHub, it is still the one that is here, and maybe hidden.
    const [known] = await runSql(
      Effect.flatMap(SqlClient, (sql) =>
        decided(
          Schema.Struct({ id: Schema.String }),
          sql`SELECT id FROM repo WHERE organization_id = ${organizationId}
            AND provider = 'github' AND external_id = ${String(data.id)}
            LIMIT 1`,
        ),
      ),
    );
    if (known) {
      throw new HTTPException(409, {
        message: `${data.owner.login}/${data.name} is already connected to this organization, maybe under a former name`,
      });
    }
    return await createRepo({
      organizationId,
      provider: "github",
      owner: data.owner.login,
      name: data.name,
      url: data.html_url,
      externalId: String(data.id),
      description: data.description ?? undefined,
      defaultBranch: data.default_branch,
      isPrivate: data.private,
      // Internal execution metadata only; it is never UI-entered or API-exposed.
      config: { installationId },
    });
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    const status = (error as { status?: number }).status;
    if (status === 404) throw unavailable();
    throw error;
  }
}
