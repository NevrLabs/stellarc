import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

const DEFAULT_COLUMNS = [
  { name: "To Do", slug: "to-do", position: 0, isFinal: false },
  { name: "In Progress", slug: "in-progress", position: 1, isFinal: false },
  { name: "In Review", slug: "in-review", position: 2, isFinal: false },
  { name: "Done", slug: "done", position: 3, isFinal: true },
];

const EVENT_MAPPING: Record<string, string> = {
  onBranchPush: "branch_push",
  onPROpen: "pr_opened",
  onPRMerge: "pr_merged",
};

export async function migrateColumns() {
  console.log("🔄 Starting column migration...");
  await runSql(migration);
}

const migration = Effect.gen(function* () {
  const sql = yield* SqlClient;

  const boards = yield* sql<{ id: string }>`SELECT id FROM board`;

  if (boards.length === 0) {
    console.log("No boards found, skipping column migration");
    return;
  }

  for (const board of boards) {
    const boardColumns = yield* sql<{ id: string; slug: string }>`
      SELECT id, slug FROM "column" WHERE board_id = ${board.id}`;

    const columnMap = new Map<string, string>(
      boardColumns.map((column) => [column.slug, column.id]),
    );

    // Only seed missing default slugs for legacy boards that have no columns yet.
    // If the board already has columns, missing slugs are intentional (user removed them);
    // re-inserting on every startup would undo deletions after each API restart.
    if (boardColumns.length === 0) {
      for (const { name, slug, position, isFinal } of DEFAULT_COLUMNS) {
        const id = createId();
        yield* sql`INSERT INTO "column" (id, board_id, name, slug, position, is_final)
          VALUES (${id}, ${board.id}, ${name}, ${slug}, ${position}, ${isFinal})`;
        columnMap.set(slug, id);
      }
    }

    for (const [slug, columnId] of columnMap) {
      yield* sql`UPDATE task
        SET column_id = ${columnId}, updated_at = ${PgTypes.timestamp(new Date())}
        WHERE board_id = ${board.id} AND status = ${slug}
          AND column_id IS DISTINCT FROM ${columnId}`;
    }

    const integrations = yield* sql<{
      id: string;
      type: string;
      config: string;
    }>`SELECT id, type, config FROM integration
      WHERE board_id = ${board.id} AND is_active
        AND type IN ('github', 'gitea')`;

    for (const integration of integrations) {
      // One integration that fails does not keep the others from their rules.
      yield* workflowRules(board.id, integration, columnMap).pipe(
        Effect.catchCause(() =>
          Effect.sync(() =>
            console.error(
              `Failed to migrate workflow rules for integration ${integration.id}`,
            ),
          ),
        ),
      );
    }
  }

  console.log(`✅ Column migration complete! Migrated ${boards.length} boards`);
});

const workflowRules = Effect.fnUntraced(function* (
  boardId: string,
  integration: { type: string; config: string },
  columnMap: Map<string, string>,
) {
  const config = JSON.parse(integration.config);
  const transitions = config.statusTransitions || {};

  for (const [configKey, eventType] of Object.entries(EVENT_MAPPING)) {
    const targetSlug = transitions[configKey];
    if (!targetSlug) continue;

    const targetColumnId = columnMap.get(targetSlug);
    if (!targetColumnId) continue;

    yield* ensureMigrationWorkflowRule(
      boardId,
      integration.type,
      eventType,
      targetColumnId,
    );
  }

  // Add default rules for issue events
  const todoColumnId = columnMap.get("to-do");
  const doneColumnId = columnMap.get("done");

  if (todoColumnId) {
    yield* ensureMigrationWorkflowRule(
      boardId,
      integration.type,
      "issue_opened",
      todoColumnId,
    );
  }

  if (doneColumnId) {
    yield* ensureMigrationWorkflowRule(
      boardId,
      integration.type,
      "issue_closed",
      doneColumnId,
    );
  }
});

const ensureMigrationWorkflowRule = Effect.fnUntraced(function* (
  boardId: string,
  integrationType: string,
  eventType: string,
  columnId: string,
) {
  const sql = yield* SqlClient;
  const [existing] = yield* sql`SELECT id FROM workflow_rule
    WHERE board_id = ${boardId} AND integration_type = ${integrationType}
      AND event_type = ${eventType}
    LIMIT 1`;

  if (existing) {
    return;
  }

  yield* sql`INSERT INTO workflow_rule
    (id, board_id, integration_type, event_type, column_id)
    VALUES (${createId()}, ${boardId}, ${integrationType}, ${eventType}, ${columnId})`;
});
