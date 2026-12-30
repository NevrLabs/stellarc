-- Which permission request the task's latest one is. An operator's decision
-- names it, so an answer that comes late never decides the next request, and a
-- node that lost the reply to its request can send it again.
ALTER TABLE agent_task ADD COLUMN permission_request_id text;

-- Requests that are open right now came from nodes that did not name them.
UPDATE agent_task SET permission_request_id = gen_random_uuid()::text
  WHERE status = 'needs_permission';
