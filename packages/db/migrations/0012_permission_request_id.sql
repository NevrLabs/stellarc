-- The permission requests of the task's present attempt, the latest one last. An
-- operator's decision names the request it answers, so one that comes late never
-- decides the next request. A node that lost the reply to its request sends it
-- again, and a copy that arrives late never opens an old request again.
ALTER TABLE agent_task ADD COLUMN permission_request_ids text[] NOT NULL DEFAULT '{}';

-- Requests that are open right now came from nodes that did not name them.
UPDATE agent_task SET permission_request_ids = ARRAY[gen_random_uuid()::text]
  WHERE status = 'needs_permission';
