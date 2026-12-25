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

type IssueClosedPayload = WebhookSource & {
  action: string;
  issue: {
    number: number;
    title: string;
    html_url: string;
    state: string;
  };
};

export async function handleIssueClosed(payload: IssueClosedPayload) {
  const { issue } = payload;

  // #2: tasks linked directly to this issue must sync even when their board
  // has no repo integration at all. Track what the integration path already
  // updated so a board-synced task isn't touched twice.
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

    if (existingMetadata.createdFrom === "kaneo") {
      continue;
    }

    // Was `task.projectId`, which does not exist on the task row — the board
    // rename left this reading `undefined`, so resolveTargetStatus never found
    // the board's columns and silently fell back for every close.
    const targetStatus = await resolveTargetStatus(
      task.boardId,
      "issue_closed",
      "done",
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
        state: "closed",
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
    eventType: "issue_closed",
    fallbackStatus: "done",
    alreadyHandledTaskIds: handledTaskIds,
  });
}
