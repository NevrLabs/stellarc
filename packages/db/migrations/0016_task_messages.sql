-- A task is a conversation: what people wrote to the agent, in order. `prompt`
-- stays the first message. `attempt` is the latest attempt that was given the
-- message; without one it still waits. So does the prompt of a task that was
-- cancelled before its transcript shows that the agent got it. `client_id` is
-- the name that the sender gave it, so that sending it again adds nothing.
CREATE TABLE agent_task_message (
  org text NOT NULL CHECK (length(org) > 0),
  task_id text NOT NULL REFERENCES agent_task(id),
  seq integer NOT NULL CHECK (seq > 0),
  text text NOT NULL CHECK (length(text) > 0),
  attempt integer CHECK (attempt > 0),
  client_id text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, seq),
  UNIQUE (task_id, client_id)
);
INSERT INTO agent_task_message(org, task_id, seq, text, attempt, created_by, created_at)
SELECT org, id, 1, prompt, CASE WHEN status = 'cancelled' AND NOT EXISTS (
  SELECT 1 FROM agent_task_item i WHERE i.task_id = t.id AND i.attempt = t.attempt
  AND i.kind = 'message' AND i.body->>'role' = 'user'
) THEN NULL ELSE NULLIF(attempt, 0) END, created_by, created_at FROM agent_task t;
-- The agent's own session may have a prompt that waits again. It would hear it
-- twice there, so the next attempt starts a new one.
UPDATE agent_task SET native_session_id = NULL
WHERE id IN (SELECT task_id FROM agent_task_message WHERE attempt IS NULL);

-- `max_attempts` counts from here: every message gets its own tries.
ALTER TABLE agent_task ADD COLUMN tries_from integer NOT NULL DEFAULT 0;

-- Somebody ended the attempt, and its machine has not said yet that it stopped.
-- Until then, or until its lease would have ended, no other attempt starts: both
-- would work in the same folder.
ALTER TABLE agent_task ADD COLUMN stopping_until timestamptz;

-- Put away by a person. A message brings the task back.
ALTER TABLE agent_task ADD COLUMN snoozed_until timestamptz;
ALTER TABLE agent_task ADD COLUMN snoozed_at timestamptz;
ALTER TABLE agent_task ADD COLUMN settled_at timestamptz;
ALTER TABLE agent_task ADD CHECK ((snoozed_until IS NULL) = (snoozed_at IS NULL));
ALTER TABLE agent_task ADD CHECK (snoozed_at IS NULL OR settled_at IS NULL);
