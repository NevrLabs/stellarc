export type TaskRelationRow = {
  id: string;
  sourceTaskId: string;
  targetTaskId: string;
  relationType: string;
  createdAt: Date;
};

/** The columns of `task_relation` under the API's names, in its key order.
 * A constant, so `sql.literal` may take it: nothing of a request is in it. */
export const TASK_RELATION = `task_relation.id,
  task_relation.source_task_id AS "sourceTaskId",
  task_relation.target_task_id AS "targetTaskId",
  task_relation.relation_type AS "relationType",
  task_relation.created_at AS "createdAt"`;
