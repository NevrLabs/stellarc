import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
import type { GiteaConfig } from "../config";
import { createGiteaClient } from "./gitea-api";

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

async function getGiteaIssueContext(taskId: string) {
  // Labels go to an issue of the task's own organization only.
  const [externalLink] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; externalId: string; config: string }>`
        SELECT link.id, link.external_id AS "externalId", integration.config
        FROM external_link link
          JOIN integration ON link.integration_id = integration.id
            AND integration.type = 'gitea'
          JOIN board theirs ON integration.board_id = theirs.id
          JOIN task ON link.task_id = task.id
          JOIN board ON task.board_id = board.id
            AND board.organization_id = theirs.organization_id
        WHERE link.task_id = ${taskId} AND link.resource_type = 'issue'
        LIMIT 1`,
    ),
  );

  if (!externalLink) {
    return null;
  }

  let config: GiteaConfig;
  try {
    config = JSON.parse(externalLink.config) as GiteaConfig;
  } catch {
    return null;
  }

  if (!config.accessToken || !config.baseUrl) {
    return null;
  }

  const client = createGiteaClient(config);
  const issueNumber = Number.parseInt(externalLink.externalId, 10);
  if (Number.isNaN(issueNumber)) {
    console.warn("Invalid Gitea issue externalId for label sync", {
      externalLinkId: externalLink.id,
      externalId: externalLink.externalId,
      taskId,
    });
    return null;
  }

  return {
    client,
    config,
    issueNumber,
  };
}

export async function syncLabelToGitea(
  taskId: string,
  labelName: string,
  labelColor: string,
) {
  const ctx = await getGiteaIssueContext(taskId);
  if (!ctx) return;

  const { client, config, issueNumber } = ctx;
  const color = toHexColor(labelColor);

  const labels = await client.listLabels(
    config.repositoryOwner,
    config.repositoryName,
  );
  let label = labels.find((l) => l.name === labelName);

  if (!label) {
    try {
      label = await client.createLabel(
        config.repositoryOwner,
        config.repositoryName,
        labelName,
        color,
      );
    } catch (error) {
      console.error(`Failed to create label "${labelName}" in Gitea:`, error);
      return;
    }
  }

  try {
    const issue = await client.getIssue(
      config.repositoryOwner,
      config.repositoryName,
      issueNumber,
    );
    const existingIds = (issue.labels ?? []).map((l) => l.id);
    if (existingIds.includes(label.id)) {
      return;
    }
    await client.addLabelsToIssue(
      config.repositoryOwner,
      config.repositoryName,
      issueNumber,
      [label.id],
    );
  } catch (error) {
    console.error(`Failed to add label "${labelName}" to Gitea issue:`, error);
  }
}

export async function removeLabelFromGitea(taskId: string, labelName: string) {
  const ctx = await getGiteaIssueContext(taskId);
  if (!ctx) return;

  const { client, config, issueNumber } = ctx;

  const labels = await client.listLabels(
    config.repositoryOwner,
    config.repositoryName,
  );
  const label = labels.find((l) => l.name === labelName);
  if (!label) return;

  try {
    await client.removeLabelFromIssue(
      config.repositoryOwner,
      config.repositoryName,
      issueNumber,
      label.id,
    );
  } catch (error) {
    console.error(
      `Failed to remove label "${labelName}" from Gitea issue:`,
      error,
    );
  }
}
