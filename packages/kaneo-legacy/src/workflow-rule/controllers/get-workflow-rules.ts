import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../database/effect-sql";
import type { WorkflowRuleRow } from "../rows";

async function getWorkflowRules(boardId: string) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<
        WorkflowRuleRow & {
          columnName: string | null;
          columnSlug: string | null;
        }
      >`SELECT rule.id, rule.board_id AS "boardId",
          rule.integration_type AS "integrationType",
          rule.event_type AS "eventType", rule.column_id AS "columnId",
          "column".name AS "columnName", "column".slug AS "columnSlug",
          rule.created_at AS "createdAt", rule.updated_at AS "updatedAt"
        FROM workflow_rule rule
          LEFT JOIN "column" ON rule.column_id = "column".id
        WHERE rule.board_id = ${boardId}`,
    ),
  );
}

export default getWorkflowRules;
