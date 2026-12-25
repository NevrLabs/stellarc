export type WorkflowRuleRow = {
  id: string;
  boardId: string;
  integrationType: string;
  eventType: string;
  columnId: string;
  createdAt: Date;
  updatedAt: Date;
};

/** The columns of `workflow_rule` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const WORKFLOW_RULE = `workflow_rule.id,
  workflow_rule.board_id AS "boardId",
  workflow_rule.integration_type AS "integrationType",
  workflow_rule.event_type AS "eventType",
  workflow_rule.column_id AS "columnId",
  workflow_rule.created_at AS "createdAt",
  workflow_rule.updated_at AS "updatedAt"`;
