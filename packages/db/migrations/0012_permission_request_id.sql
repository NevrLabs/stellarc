-- The number of the latest permission request in the task's present attempt; 0 is
-- none yet. An operator's decision names the request it answers, so one that
-- comes late never decides the next request. The node counts its requests, so one
-- that arrives late, for the first time or again, never replaces a newer one.
ALTER TABLE agent_task ADD COLUMN permission_request_no integer NOT NULL DEFAULT 0;

-- Attempts that are under way have asked already: each request is an event.
UPDATE agent_task t SET permission_request_no = (
  SELECT count(*) FROM event e
  WHERE e.org = t.org AND e.plugin_type = 'agents:task_permission_requested'
    AND e.payload->>'id' = t.id AND (e.payload->>'attempt')::int = t.attempt
) WHERE status IN ('claimed', 'running', 'needs_permission');
