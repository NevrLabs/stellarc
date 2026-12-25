import { publishEvent } from "../../../events";
import type { GitHubConfig } from "../config";
import {
  organizationsOfWebhook,
  type WebhookSource,
} from "../services/connections";
import { createOrUpdateExternalLink } from "../services/link-manager";
import {
  findIntegrationsForWebhook,
  findTaskByNumber,
  isTaskInFinalState,
  updateTaskStatus,
} from "../services/task-service";
import { extractTaskNumberFromBranch } from "../utils/branch-matcher";
import { resolveTargetStatus } from "../utils/resolve-column";

type PushPayload = WebhookSource & {
  ref: string;
  head_commit?: {
    id: string;
    message: string;
    author?: { name: string };
    timestamp: string;
  };
  repository: { html_url: string };
};

const PROTECTED_BRANCHES = [
  "main",
  "master",
  "develop",
  "staging",
  "production",
];

export async function handlePush(payload: PushPayload) {
  const { ref, repository, head_commit } = payload;

  const branchName = ref.replace("refs/heads/", "");
  console.log(`[Push] Processing branch: ${branchName}`);

  if (PROTECTED_BRANCHES.includes(branchName)) {
    console.log(`[Push] Skipping protected branch: ${branchName}`);
    return;
  }

  const organizations = await organizationsOfWebhook(payload);
  const integrations = await findIntegrationsForWebhook(payload, organizations);

  if (integrations.length === 0) {
    console.log(
      `[Push] No integrations found for ${repository.owner.login}/${repository.name}`,
    );
    return;
  }

  console.log(
    `[Push] Found ${integrations.length} integration(s) for this repo`,
  );

  for (const integration of integrations) {
    const config = JSON.parse(integration.config) as GitHubConfig;
    const boardSlug = integration.boardSlug;
    console.log(
      `[Push] Trying board: ${boardSlug}, pattern: ${config.branchPattern}`,
    );

    const taskNumber = extractTaskNumberFromBranch(
      branchName,
      config,
      boardSlug,
    );

    if (!taskNumber) {
      console.log(
        `[Push] Could not extract task number from branch: ${branchName} (pattern: ${config.branchPattern}, slug: ${boardSlug})`,
      );
      continue;
    }

    console.log(
      `[Push] Extracted task number: ${taskNumber} for board ${boardSlug}`,
    );

    const task = await findTaskByNumber(integration.boardId, taskNumber);

    if (!task) {
      console.log(
        `[Push] Task #${taskNumber} not found in board ${integration.boardId}`,
      );
      continue;
    }

    console.log(
      `[Push] Found task: ${task.id}, current status: ${task.status}`,
    );

    await createOrUpdateExternalLink({
      taskId: task.id,
      integrationId: integration.id,
      resourceType: "branch",
      externalId: branchName,
      url: `${repository.html_url}/tree/${branchName}`,
      title: branchName,
      metadata: {
        lastCommit: head_commit
          ? {
              sha: head_commit.id,
              message: head_commit.message,
              author: head_commit.author?.name,
              timestamp: head_commit.timestamp,
            }
          : null,
      },
    });

    const targetStatus = await resolveTargetStatus(
      integration.boardId,
      "branch_push",
      config.statusTransitions?.onBranchPush || "in-progress",
    );
    console.log(
      `[Push] Target status: ${targetStatus}, current: ${task.status}`,
    );

    const isTaskFinal = await isTaskInFinalState(task);

    if (task.status !== targetStatus && !isTaskFinal) {
      console.log(
        `[Push] Updating task ${task.id} status from ${task.status} to ${targetStatus}`,
      );
      const statusResult = await updateTaskStatus(task, targetStatus);
      if (
        statusResult.applied &&
        statusResult.before.status !== statusResult.after.status
      ) {
        await publishEvent("task.status_changed", {
          taskId: statusResult.after.id,
          boardId: statusResult.after.boardId,
          userId: null,
          oldStatus: statusResult.before.status,
          newStatus: statusResult.after.status,
          title: statusResult.after.title,
          assigneeId: statusResult.after.userId,
          type: "status_changed",
        });
      }
    } else {
      console.log(`[Push] Skipping status update - already ${task.status}`);
    }

    return;
  }

  console.log(
    `[Push] No matching task found in any integrated board for branch: ${branchName}`,
  );
}
