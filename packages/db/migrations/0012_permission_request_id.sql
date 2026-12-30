-- The number of the latest permission request in the task's present attempt; 0 is
-- none yet. An operator's decision names the request it answers, so one that
-- comes late never decides the next request. The node counts its requests, so one
-- that arrives late, for the first time or again, never replaces a newer one.
ALTER TABLE agent_task ADD COLUMN permission_request_no integer NOT NULL DEFAULT 0;

-- Requests that are open right now came from nodes that did not number them.
UPDATE agent_task SET permission_request_no = 1 WHERE status = 'needs_permission';
