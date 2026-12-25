import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { now } from "../../../../../kaneo/src/rows";
import { runSql } from "../../../database/effect-sql";
import { publishEvent } from "../../../events";
import {
  organizationsOfWebhook,
  type WebhookSource,
} from "../services/connections";
import { findExternalLink } from "../services/link-manager";
import {
  findIntegrationsForWebhook,
  findLinkedTask,
  updateTaskStatus,
} from "../services/task-service";
import {
  extractIssuePriority,
  extractIssueStatus,
} from "../utils/extract-priority";

type IssueLabeledPayload = WebhookSource & {
  action: string;
  issue: {
    number: number;
    labels?: Array<string | { name?: string }>;
  };
  label?: {
    name: string;
    color: string;
  };
};

export async function handleIssueLabeled(payload: IssueLabeledPayload) {
  const { issue, label: addedLabel } = payload;

  const organizations = await organizationsOfWebhook(payload);
  const integrations = await findIntegrationsForWebhook(payload, organizations);

  for (const integration of integrations) {
    const existingLink = await findExternalLink(
      integration.id,
      "issue",
      issue.number.toString(),
    );

    if (!existingLink) {
      continue;
    }

    const task = await findLinkedTask(
      existingLink.taskId,
      integration.organizationId,
    );

    if (!task) {
      continue;
    }

    const priority = extractIssuePriority(issue.labels);
    const status = extractIssueStatus(issue.labels);

    if (priority) {
      await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql`UPDATE task
            SET priority = ${priority}, updated_at = ${now()}
            WHERE id = ${task.id} AND board_id = ${task.boardId}`,
        ),
      );
    }

    if (status) {
      const statusResult = await updateTaskStatus(task, status);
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

    if (!addedLabel) {
      return;
    }

    const isSystemLabel =
      addedLabel.name.startsWith("priority:") ||
      addedLabel.name.startsWith("status:");

    if (isSystemLabel) {
      return;
    }

    if (payload.action === "labeled") {
      const color = addedLabel.color ? `#${addedLabel.color}` : "#6B7280";
      await runSql(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          const [existingLabel] = yield* sql<{ id: string; source: string }>`
            SELECT id, source FROM label
            WHERE organization_id = ${integration.organizationId}
              AND name = ${addedLabel.name} AND task_id = ${task.id}
            LIMIT 1`;
          if (!existingLabel) {
            yield* sql`INSERT INTO label
                (id, name, color, task_id, organization_id, source)
              SELECT ${createId()}, ${addedLabel.name}, ${color}, id,
                ${integration.organizationId}, 'repo'
              FROM task WHERE id = ${task.id} AND board_id = ${task.boardId}
              FOR KEY SHARE
              ON CONFLICT (task_id, name) DO NOTHING`;
          } else if (existingLabel.source !== "repo") {
            yield* sql`UPDATE label
              SET source = 'repo', updated_at = ${now()}
              WHERE id = ${existingLabel.id}`;
          }
        }),
      );
    }

    if (payload.action === "unlabeled") {
      await runSql(
        Effect.flatMap(
          SqlClient,
          (sql) => sql`DELETE FROM label
            WHERE task_id = ${task.id} AND name = ${addedLabel.name}`,
        ),
      );
    }

    return;
  }
}
