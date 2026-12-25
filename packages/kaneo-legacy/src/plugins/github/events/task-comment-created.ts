import { createGitHubComment } from "../../../repo/controllers/manage-github-repo";
import type { PluginContext, TaskCommentCreatedEvent } from "../../types";
import type { GitHubConfig } from "../config";
import { clientForTask } from "../services/connections";
import { findExternalLinkByTaskAndType } from "../services/link-manager";
import { getGithubApp } from "../utils/github-app";

export async function handleTaskCommentCreated(
  event: TaskCommentCreatedEvent,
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

  if (!existingLink) {
    return;
  }

  const installationOctokit = await clientForTask(event.taskId, context);
  if (!installationOctokit) return;

  await createGitHubComment({
    owner: repositoryOwner,
    repo: repositoryName,
    number: Number.parseInt(existingLink.externalId, 10),
    body: event.comment,
    userId: event.userId,
    installationOctokit,
    fallbackToInstallation: true,
  });
}
