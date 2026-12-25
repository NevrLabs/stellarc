import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
import { publishEvent } from "../../../events";
import type { GitHubConfig } from "../config";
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

type PRClosedPayload = WebhookSource & {
  action: string;
  pull_request: {
    number: number;
    title: string;
    html_url: string;
    state: string;
    merged: boolean;
    merged_at: string | null;
    head: {
      ref: string;
    };
  };
};

export async function handlePullRequestClosed(payload: PRClosedPayload) {
  const { pull_request } = payload;

  const organizations = await organizationsOfWebhook(payload);
  const integrations = await findIntegrationsForWebhook(payload, organizations);

  for (const integration of integrations) {
    const config = JSON.parse(integration.config) as GitHubConfig;

    const externalLink = await findExternalLink(
      integration.id,
      "pull_request",
      pull_request.number.toString(),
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

    await updateExternalLink(externalLink.id, {
      metadata: {
        ...existingMetadata,
        state: "closed",
        merged: pull_request.merged,
        mergedAt: pull_request.merged_at,
      },
    });

    if (pull_request.merged) {
      const allTaskPRs = await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql<{ id: string; metadata: string | null }>`
            SELECT id, metadata FROM external_link
            WHERE task_id = ${task.id} AND resource_type = 'pull_request'`,
        ),
      );

      const hasOpenPRs = allTaskPRs.some((pr) => {
        if (pr.id === externalLink.id) return false;
        const metadata = pr.metadata ? JSON.parse(pr.metadata) : {};
        return metadata.state === "open";
      });

      if (!hasOpenPRs) {
        const targetStatus = await resolveTargetStatus(
          integration.boardId,
          "pr_merged",
          config.statusTransitions?.onPRMerge || "done",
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
      }
    }

    return;
  }
}
