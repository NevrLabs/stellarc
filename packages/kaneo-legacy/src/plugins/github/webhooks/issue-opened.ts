import { getTaskUrl } from "../../../utils/task-url";
import type { GitHubConfig } from "../config";
import {
  organizationsOfWebhook,
  type WebhookSource,
} from "../services/connections";
import { createTaskOfIssue } from "../services/issue-task";
import { findExternalLink } from "../services/link-manager";
import { findIntegrationsForWebhook } from "../services/task-service";
import {
  extractIssuePriority,
  extractIssueStatus,
} from "../utils/extract-priority";
import { formatTaskDescriptionFromIssue } from "../utils/format";
import { getGithubApp } from "../utils/github-app";
import { addLabelsToIssue } from "../utils/labels";
import { resolveTargetStatus } from "../utils/resolve-column";

type IssueOpenedPayload = WebhookSource & {
  action: string;
  issue: {
    number: number;
    title: string;
    body: string | null;
    html_url: string;
    labels?: Array<string | { name?: string }>;
    user: { login: string } | null;
  };
};

export async function handleIssueOpened(payload: IssueOpenedPayload) {
  const githubApp = getGithubApp();
  if (!githubApp) {
    return;
  }

  const { issue, repository, installation } = payload;

  const appName = process.env.GITHUB_APP_NAME;
  if (appName && issue.user?.login === `${appName}[bot]`) {
    console.log(
      `Issue #${issue.number} was created by the configured GitHub App, skipping task creation`,
    );
    return;
  }

  const organizations = await organizationsOfWebhook(payload);
  const integrations = await findIntegrationsForWebhook(payload, organizations);

  if (!installation || integrations.length === 0) {
    return;
  }

  for (const integration of integrations) {
    const config = JSON.parse(integration.config) as GitHubConfig;
    const boardId = integration.boardId;

    const priority = extractIssuePriority(issue.labels);
    const status = extractIssueStatus(issue.labels);

    const existingLink = await findExternalLink(
      integration.id,
      "issue",
      issue.number.toString(),
    );

    if (existingLink) {
      console.log(
        `Issue #${issue.number} already linked to task ${existingLink.taskId} in project ${boardId}, skipping`,
      );
      continue;
    }

    const targetStatus = await resolveTargetStatus(
      boardId,
      "issue_opened",
      status || "to-do",
    );

    const createdTask = await createTaskOfIssue({
      boardId,
      title: issue.title,
      description: formatTaskDescriptionFromIssue(issue.body),
      status: targetStatus,
      inColumn: true,
      priority,
      link: {
        integrationId: integration.id,
        resourceType: "issue",
        externalId: issue.number.toString(),
        url: issue.html_url,
        title: issue.title,
        metadata: {
          state: "open",
          createdFrom: "github",
          author: issue.user?.login,
        },
      },
    });

    if (!createdTask) {
      console.log(`Issue #${issue.number} was linked meanwhile, skipping`);
      continue;
    }

    const taskUrl = getTaskUrl(
      process.env.KANEO_CLIENT_URL || "http://localhost:5173",
      integration.organizationId,
      boardId,
      createdTask.id,
    );
    const taskIdentifier = `${integration.boardSlug.toUpperCase()}-${createdTask.number}`;

    try {
      // The one that the webhook proves, to which this organization is connected.
      const octokit = await githubApp.getInstallationOctokit(installation.id);

      const existingLabels =
        issue.labels
          ?.map((label) => (typeof label === "string" ? label : label.name))
          .filter(Boolean) || [];

      const labelsToAdd: string[] = [];

      if (priority && !existingLabels.includes(`priority:${priority}`)) {
        labelsToAdd.push(`priority:${priority}`);
      }

      if (status && !existingLabels.includes(`status:${status}`)) {
        labelsToAdd.push(`status:${status}`);
      }

      if (labelsToAdd.length > 0) {
        await addLabelsToIssue(
          octokit,
          repository.owner.login,
          repository.name,
          issue.number,
          labelsToAdd,
        );
      }

      if (config.commentTaskLinkOnGitHubIssue !== false) {
        await octokit.rest.issues.createComment({
          owner: repository.owner.login,
          repo: repository.name,
          issue_number: issue.number,
          body: `[${taskIdentifier}](${taskUrl})`,
        });
      }
    } catch (error) {
      console.error("Failed to process GitHub issue:", error);
    }
  }
}
