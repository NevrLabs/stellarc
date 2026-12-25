import { PgTypes } from "@effect/sql-pg";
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

import { findIntegrationsForWebhook } from "../services/task-service";

type IssueCommentPayload = WebhookSource & {
  action: "created" | "edited" | string;
  issue: { number: number };
  comment: {
    id: number;
    body: string;
    html_url: string;
    user: { login: string; avatar_url: string } | null;
    created_at: string;
  };
};

type ActivityRow = {
  id: string;
  taskId: string;
  type: string;
  createdAt: Date;
  updatedAt: Date;
  userId: string | null;
  content: string | null;
  editHistory: unknown[];
  eventData: unknown;
  externalUserName: string | null;
  externalUserAvatar: string | null;
  externalSource: string | null;
  externalUrl: string | null;
};

export function shouldMirrorIssueComment(payload: IssueCommentPayload) {
  return (
    (payload.action === "created" || payload.action === "edited") &&
    !(payload.comment.user?.login ?? "").endsWith("[bot]")
  );
}

/** The tasks of an issue: linked by the integration of a board, or following
 * it on their own. Each in the organization that the link belongs to. */
async function tasksOfIssue(payload: IssueCommentPayload) {
  const { issue, repository } = payload;
  const organizations = await organizationsOfWebhook(payload);
  if (organizations.length === 0) return [];
  const integrations = await findIntegrationsForWebhook(payload, organizations);
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ taskId: string; boardId: string }>`
        SELECT task.id AS "taskId", board.id AS "boardId"
        FROM external_link link
          JOIN integration ON link.integration_id = integration.id
          JOIN board theirs ON integration.board_id = theirs.id
          JOIN task ON link.task_id = task.id
          JOIN board ON task.board_id = board.id
            AND board.organization_id = theirs.organization_id
        WHERE integration.id = ANY(${integrations.map(({ id }) => id)})
          AND link.resource_type = 'issue'
          AND link.external_id = ${issue.number.toString()}
        UNION
        SELECT task.id, board.id
        FROM task_repo_item_link link
          JOIN repo_issue ON link.repo_issue_id = repo_issue.id
          JOIN repo ON repo_issue.repo_id = repo.id
            AND repo.provider = 'github'
          JOIN task ON link.task_id = task.id
          JOIN board ON task.board_id = board.id
            AND board.organization_id = repo.organization_id
        WHERE repo.organization_id = ANY(${organizations})
          AND repo.owner = ${repository.owner.login}
          AND repo.name = ${repository.name}
          AND repo_issue.number = ${PgTypes.int4(issue.number)}
          AND link.sync_enabled`,
    ),
  );
}

export async function handleIssueCommentCreated(payload: IssueCommentPayload) {
  if (!shouldMirrorIssueComment(payload)) return;
  const { comment } = payload;
  const author = comment.user?.login ?? "Unknown";
  const avatar = comment.user?.avatar_url ?? null;

  for (const { taskId, boardId } of await tasksOfIssue(payload)) {
    const [saved] = await runSql(
      Effect.flatMap(
        SqlClient,
        // Only while the task is on the board that it was found on.
        // `xmax` is 0 in a row that this statement made: of two deliveries at
        // the same moment one makes it, and the other changes it.
        (sql) => sql<ActivityRow & { isNew: boolean }>`INSERT INTO activity
            (id, task_id, type, content, external_user_name,
              external_user_avatar, external_source, external_url)
          SELECT ${createId()}, id, 'comment', ${comment.body},
            ${author}, ${avatar}, 'github', ${comment.html_url}
          FROM task WHERE id = ${taskId} AND board_id = ${boardId}
          FOR KEY SHARE
          ON CONFLICT (task_id, external_source, external_url) DO UPDATE SET
            content = excluded.content,
            external_user_name = excluded.external_user_name,
            external_user_avatar = excluded.external_user_avatar,
            updated_at = ${now()}
          RETURNING id, task_id AS "taskId", type, created_at AS "createdAt",
            updated_at AS "updatedAt", user_id AS "userId", content,
            edit_history AS "editHistory", event_data AS "eventData",
            external_user_name AS "externalUserName",
            external_user_avatar AS "externalUserAvatar",
            external_source AS "externalSource",
            external_url AS "externalUrl", xmax = 0 AS "isNew"`,
      ),
    );
    if (!saved) continue;
    const { isNew, ...activity } = saved;
    await publishEvent(isNew ? "comment.created" : "comment.updated", {
      ...activity,
      taskId,
      boardId,
      comment: comment.body,
      authorName: author,
      externalSource: "github",
    });
  }
}
