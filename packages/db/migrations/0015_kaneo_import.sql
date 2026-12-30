-- What tickets of Kaneo's (NEVR-431) had no place for.

-- Its subtasks. The edge goes from the parent to the child.
ALTER TABLE ticket_relation DROP CONSTRAINT ticket_relation_relation_check;
ALTER TABLE ticket_relation ADD CONSTRAINT ticket_relation_relation_check
  CHECK (relation IN ('blocks', 'blocked_by', 'relates_to', 'duplicates', 'parent_of'));

-- An archived ticket keeps its status and is in no list.
ALTER TABLE ticket ADD COLUMN archived_at timestamptz;
