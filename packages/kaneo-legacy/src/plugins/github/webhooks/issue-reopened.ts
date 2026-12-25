import { publishEvent } from "../../../events";
import { syncFollowerStatusForIssue } from "../../../repo/controllers/sync-follower-status-for-issue";
import {
  organizationsOfWebhook,
  type WebhookSource,
} from "../services/connections";
import { findExternalLink, updateExternalLink } from "../services/link-manager";
import {
  findIntegrationsForWebhook,
  findLinkedTask,
  updateTaskStatus,
} from "../services/task-service";
import { resolveTargetStatus } from "../utils/resolve-column";

type IssueReopenedPayload = WebhookSource & {
  action: string;
  issue: {
    number: number;
    title: string;
    html_url: string;
    state: string;
  };
};

/**
 * #2: reopening an issue had NO handler at all — `issues.reopened` was never
 * subscribed, so a task closed by `issues.closed` could never come back.
 *
 * Mirrors handleIssueClosed: board-synced tasks resolve through external_link,
 * then task-level followers (links with no integration) are synced directly.
 */
export async function handleIssueReopened(payload: IssueReopenedPayload) {
  const { issue } = payload;

  const handledTaskIds: string[] = [];

  const organizations = await organizationsOfWebhook(payload);
  const integrations = await findIntegrationsForWebhook(payload, organizations);

  for (const integration of integrations) {
    const externalLink = await findExternalLink(
      integration.id,
      "issue",
      issue.number.toString(),
    );

    if (!externalLink) {
      continue;
    }

    const task = await findLinkedTask(
      externalLink.taskId,
      integration.organizationId,
    );

    if (!task) {
      continue;
    }

    const existingMetadata = externalLink.metadata
      ? JSON.parse(externalLink.metadata)
      : {};

    const targetStatus = await resolveTargetStatus(
      task.boardId,
      "issue_reopened",
      "to-do",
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

    await updateExternalLink(externalLink.id, {
      metadata: {
        ...existingMetadata,
        state: "open",
      },
    });

    handledTaskIds.push(task.id);
    break;
  }

  await syncFollowerStatusForIssue({
    owner: payload.repository.owner.login,
    repo: payload.repository.name,
    issueNumber: issue.number,
    organizationIds: organizations,
    eventType: "issue_reopened",
    fallbackStatus: "to-do",
    alreadyHandledTaskIds: handledTaskIds,
  });
}
