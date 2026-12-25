import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../../database/effect-sql";
import { WORKFLOW_RULE, type WorkflowRuleRow } from "../rows";

async function deleteWorkflowRule(id: string) {
  const [existing] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<WorkflowRuleRow>`SELECT ${sql.literal(WORKFLOW_RULE)}
        FROM workflow_rule WHERE id = ${id} LIMIT 1`,
    ),
  );

  if (!existing) {
    throw new HTTPException(404, { message: "Workflow rule not found" });
  }

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM workflow_rule WHERE id = ${id}`,
    ),
  );

  return existing;
}

export default deleteWorkflowRule;
