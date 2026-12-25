import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { now } from "../../../../kaneo/src/rows";
import { runSql } from "../../database/effect-sql";
import { WORKFLOW_RULE, type WorkflowRuleRow } from "../rows";

async function upsertWorkflowRule({
  boardId,
  integrationType,
  eventType,
  columnId,
}: {
  boardId: string;
  integrationType: string;
  eventType: string;
  columnId: string;
}) {
  const [targetColumn] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM "column"
        WHERE id = ${columnId} AND board_id = ${boardId} LIMIT 1`,
    ),
  );

  if (!targetColumn) {
    throw new HTTPException(400, {
      message: "Column does not belong to the provided board",
    });
  }

  const [existing] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`SELECT id FROM workflow_rule
        WHERE board_id = ${boardId} AND integration_type = ${integrationType}
          AND event_type = ${eventType} LIMIT 1`,
    ),
  );

  if (existing) {
    const [updated] = await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql<WorkflowRuleRow>`UPDATE workflow_rule
          SET column_id = ${columnId}, updated_at = ${now()}
          WHERE id = ${existing.id}
          RETURNING ${sql.literal(WORKFLOW_RULE)}`,
      ),
    );

    if (!updated) {
      throw new HTTPException(500, {
        message: "Failed to update workflow rule",
      });
    }

    return updated;
  }

  const [created] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<WorkflowRuleRow>`INSERT INTO workflow_rule
        (id, board_id, integration_type, event_type, column_id)
        VALUES (${createId()}, ${boardId}, ${integrationType}, ${eventType},
          ${columnId})
        RETURNING ${sql.literal(WORKFLOW_RULE)}`,
    ),
  );

  if (!created) {
    throw new HTTPException(500, {
      message: "Failed to create workflow rule",
    });
  }

  return created;
}

export default upsertWorkflowRule;
