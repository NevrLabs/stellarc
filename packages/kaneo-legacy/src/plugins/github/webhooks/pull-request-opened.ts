import { publishEvent } from "../../../events";
import type { GitHubConfig } from "../config";
import {
  organizationsOfWebhook,
  type WebhookSource,
} from "../services/connections";
import { createExternalLinkOnce } from "../services/link-manager";
import {
  findIntegrationsForWebhook,
  findTaskByNumber,
  isTaskInFinalState,
  updateTaskStatus,
} from "../services/task-service";
import { extractTaskNumber } from "../utils/branch-matcher";
import { resolveTargetStatus } from "../utils/resolve-column";

type PROpenedPayload = WebhookSource & {
  action: string;
  pull_request: {
    number: number;
    title: string;
    body: string | null;
    html_url: string;
    state: string;
    draft: boolean;
    merged: boolean;
    head: {
      ref: string;
    };
    user: { login: string } | null;
  };
};

export async function handlePullRequestOpened(payload: PROpenedPayload) {
  const { pull_request } = payload;

  const organizations = await organizationsOfWebhook(payload);
  const integrations = await findIntegrationsForWebhook(payload, organizations);

  for (const integration of integrations) {
    const config = JSON.parse(integration.config) as GitHubConfig;
    const boardSlug = integration.boardSlug;
    const branchName = pull_request.head.ref;

    const taskNumber = extractTaskNumber(
      branchName,
      pull_request.title,
      pull_request.body ?? undefined,
      config,
      boardSlug,
    );

    if (taskNumber === null) {
      continue;
    }

    const task = await findTaskByNumber(integration.boardId, taskNumber);

    if (!task) {
      continue;
    }

    const linked = await createExternalLinkOnce({
      taskId: task.id,
      integrationId: integration.id,
      resourceType: "pull_request",
      externalId: pull_request.number.toString(),
      url: pull_request.html_url,
      title: pull_request.title,
      metadata: {
        state: pull_request.state,
        draft: pull_request.draft,
        merged: pull_request.merged,
        branch: branchName,
        author: pull_request.user?.login,
      },
    });

    if (!linked) {
      continue;
    }

    const targetStatus = await resolveTargetStatus(
      integration.boardId,
      "pr_opened",
      config.statusTransitions?.onPROpen || "in-review",
    );

    const isTaskFinal = await isTaskInFinalState(task);

    if (task.status !== targetStatus && !isTaskFinal) {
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
    }

    return;
  }
}
