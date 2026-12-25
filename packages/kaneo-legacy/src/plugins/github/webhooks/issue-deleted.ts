import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { now } from "../../../../../kaneo/src/rows";
import { runSql } from "../../../database/effect-sql";
import {
  organizationsOfWebhook,
  type WebhookSource,
} from "../services/connections";
import { findMirroredIssues } from "../services/followers";

export async function handleIssueDeleted(
  payload: WebhookSource & { issue: { number: number } },
) {
  const mirrored = await findMirroredIssues(
    payload,
    await organizationsOfWebhook(payload),
    payload.issue.number,
  );
  for (const issue of mirrored) {
    await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`UPDATE task_repo_item_link link
          SET sync_broken_at = ${now()},
            sync_broken_reason = 'issue deleted on GitHub'
          FROM task JOIN board ON task.board_id = board.id
          WHERE link.repo_issue_id = ${issue.id} AND link.sync_enabled
            AND task.id = link.task_id
            AND board.organization_id = ${issue.organizationId}`,
      ),
    );
  }
}
