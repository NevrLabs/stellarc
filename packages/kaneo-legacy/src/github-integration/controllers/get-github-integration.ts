import {
  defaultGitHubConfig,
  type GitHubConfig,
} from "../../plugins/github/config";
import { findGithubIntegration } from "../rows";

async function getGithubIntegration(boardId: string) {
  const integration = await findGithubIntegration(boardId);

  if (!integration) {
    return null;
  }

  const config = JSON.parse(integration.config) as GitHubConfig;

  return {
    id: integration.id,
    boardId: integration.boardId,
    repositoryOwner: config.repositoryOwner,
    repositoryName: config.repositoryName,
    installationId: config.installationId,
    branchPattern: config.branchPattern || defaultGitHubConfig.branchPattern,
    commentTaskLinkOnGitHubIssue: config.commentTaskLinkOnGitHubIssue !== false,
    isActive: integration.isActive,
    createdAt: integration.createdAt,
    updatedAt: integration.updatedAt,
  };
}

export default getGithubIntegration;
