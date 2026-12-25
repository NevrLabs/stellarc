import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
import { decided } from "../../../utils/decided";
import type { GitHubConfig } from "../config";
import { installationClient } from "../services/connections";

const namedColorToHex: Record<string, string> = {
  red: "EF4444",
  orange: "F97316",
  amber: "F59E0B",
  yellow: "EAB308",
  lime: "84CC16",
  green: "22C55E",
  emerald: "10B981",
  teal: "14B8A6",
  cyan: "06B6D4",
  sky: "0EA5E9",
  blue: "3B82F6",
  indigo: "6366F1",
  violet: "8B5CF6",
  purple: "A855F7",
  fuchsia: "D946EF",
  pink: "EC4899",
  rose: "F43F5E",
  gray: "6B7280",
  slate: "64748B",
  zinc: "71717A",
  neutral: "737373",
  stone: "78716C",
};

function toHexColor(color: string): string {
  const lower = color.toLowerCase().replace(/^#/, "");
  if (namedColorToHex[lower]) {
    return namedColorToHex[lower];
  }
  if (/^[0-9a-f]{6}$/i.test(lower)) {
    return lower;
  }
  if (/^[0-9a-f]{3}$/i.test(lower)) {
    const [r, g, b] = lower.split("");
    return `${r}${r}${g}${g}${b}${b}`;
  }
  return "6B7280";
}

async function getGitHubContext(taskId: string) {
  // Labels go to an issue of the task's own organization only.
  const [externalLink] = await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      decided(
        Schema.Struct({
          externalId: Schema.String,
          config: Schema.String,
          organizationId: Schema.String,
        }),
        sql`SELECT link.external_id AS "externalId", integration.config,
            board.organization_id AS "organizationId"
          FROM external_link link
            JOIN integration ON link.integration_id = integration.id
              AND integration.type = 'github'
            JOIN board theirs ON integration.board_id = theirs.id
            JOIN task ON link.task_id = task.id
            JOIN board ON task.board_id = board.id
              AND board.organization_id = theirs.organization_id
          WHERE link.task_id = ${taskId} AND link.resource_type = 'issue'
          LIMIT 1`,
      ),
    ),
  );

  if (!externalLink) {
    return null;
  }

  let config: GitHubConfig;
  try {
    config = JSON.parse(externalLink.config) as GitHubConfig;
  } catch {
    return null;
  }

  if (!config.installationId) {
    return null;
  }

  const octokit = await installationClient(externalLink.organizationId, config);
  if (!octokit) {
    return null;
  }

  return {
    octokit,
    owner: config.repositoryOwner,
    repo: config.repositoryName,
    issueNumber: Number.parseInt(externalLink.externalId, 10),
  };
}

export async function syncLabelToGitHub(
  taskId: string,
  labelName: string,
  labelColor: string,
) {
  const ctx = await getGitHubContext(taskId);
  if (!ctx) return;

  const { octokit, owner, repo, issueNumber } = ctx;
  const color = toHexColor(labelColor);

  try {
    await octokit.rest.issues.getLabel({
      owner,
      repo,
      name: labelName,
    });
  } catch {
    try {
      await octokit.rest.issues.createLabel({
        owner,
        repo,
        name: labelName,
        color,
      });
    } catch (createError) {
      console.error(
        `Failed to create label "${labelName}" in GitHub:`,
        createError,
      );
      return;
    }
  }

  try {
    await octokit.rest.issues.addLabels({
      owner,
      repo,
      issue_number: issueNumber,
      labels: [labelName],
    });
  } catch (error) {
    console.error(`Failed to add label "${labelName}" to GitHub issue:`, error);
  }
}

export async function removeLabelFromGitHub(taskId: string, labelName: string) {
  const ctx = await getGitHubContext(taskId);
  if (!ctx) return;

  const { octokit, owner, repo, issueNumber } = ctx;

  try {
    await octokit.rest.issues.removeLabel({
      owner,
      repo,
      issue_number: issueNumber,
      name: labelName,
    });
  } catch (error) {
    console.error(
      `Failed to remove label "${labelName}" from GitHub issue:`,
      error,
    );
  }
}
