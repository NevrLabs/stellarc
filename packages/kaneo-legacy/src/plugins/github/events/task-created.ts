import type { PluginContext, TaskCreatedEvent } from "../../types";
import type { GitHubConfig } from "../config";
import { clientForTask } from "../services/connections";
import {
  createExternalLink,
  findExternalLinkByTaskAndType,
  linkTaskToRepoIssue,
} from "../services/link-manager";
import {
  formatIssueBody,
  formatIssueTitle,
  getLabelsForIssue,
} from "../utils/format";
import { getGithubApp } from "../utils/github-app";
import { addLabelsToIssue } from "../utils/labels";

export async function handleTaskCreated(
  event: TaskCreatedEvent,
  context: PluginContext,
): Promise<void> {
  if (!getGithubApp()) {
    return;
  }

  const config = context.config as GitHubConfig;
  const { repositoryOwner, repositoryName } = config;

  const existingLink = await findExternalLinkByTaskAndType(
    event.taskId,
    context.integrationId,
    "issue",
  );

  if (existingLink) {
    return;
  }

  try {
    const octokit = await clientForTask(event.taskId, context);
    if (!octokit) return;

    const createdIssue = await octokit.rest.issues.create({
      owner: repositoryOwner,
      repo: repositoryName,
      title: formatIssueTitle(event.title),
      body: formatIssueBody(event.description, event.taskId),
    });

    const labels = getLabelsForIssue(event.priority, event.status);
    await addLabelsToIssue(
      octokit,
      repositoryOwner,
      repositoryName,
      createdIssue.data.number,
      labels,
    );

    await createExternalLink({
      taskId: event.taskId,
      integrationId: context.integrationId,
      resourceType: "issue",
      externalId: createdIssue.data.number.toString(),
      url: createdIssue.data.html_url,
      title: createdIssue.data.title,
      metadata: {
        state: createdIssue.data.state,
        createdFrom: "kaneo",
      },
    });
    await linkTaskToRepoIssue({
      taskId: event.taskId,
      owner: repositoryOwner,
      repo: repositoryName,
      issueNumber: createdIssue.data.number,
    });
  } catch (error) {
    console.error("Failed to create GitHub issue:", error);
  }
}
