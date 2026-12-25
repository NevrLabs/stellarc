import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { now } from "../../../../../kaneo/src/rows";
import { runSql } from "../../../database/effect-sql";
import {
  organizationsOfWebhook,
  type WebhookSource,
} from "../services/connections";
import { findMirroredIssues } from "../services/followers";

export async function handleIssueTransferred(
  payload: WebhookSource & {
    issue: { number: number };
    changes?: {
      new_issue?: { number: number };
      new_repository?: {
        id?: number;
        owner?: { login: string };
        name?: string;
      };
    };
  },
) {
  const destination = payload.changes?.new_repository;
  const newIssue = payload.changes?.new_issue;
  if (!destination || !newIssue) return;
  const mirrored = await findMirroredIssues(
    payload,
    await organizationsOfWebhook(payload),
    payload.issue.number,
  );
  for (const oldIssue of mirrored) {
    await runSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        // Where the same organization mirrors the issue now.
        const [newMirror] = yield* sql<{ id: string }>`SELECT repo_issue.id
          FROM repo_issue JOIN repo ON repo_issue.repo_id = repo.id
          WHERE repo.organization_id = ${oldIssue.organizationId}
            AND repo.provider = 'github'
            AND repo.owner = ${destination.owner?.login ?? ""}
            AND repo.name = ${destination.name ?? ""}
            AND repo_issue.number = ${PgTypes.int4(newIssue.number)}`;
        yield* sql`UPDATE task_repo_item_link link
          SET ${
            newMirror
              ? sql`repo_issue_id = ${newMirror.id}, sync_broken_at = NULL,
                  sync_broken_reason = NULL`
              : sql`sync_broken_at = ${now()},
                  sync_broken_reason = 'issue moved to an unmirrored repository'`
          }
          FROM task JOIN board ON task.board_id = board.id
          WHERE link.repo_issue_id = ${oldIssue.id} AND link.sync_enabled
            AND task.id = link.task_id
            AND board.organization_id = ${oldIssue.organizationId}`;
      }),
    );
  }
}
