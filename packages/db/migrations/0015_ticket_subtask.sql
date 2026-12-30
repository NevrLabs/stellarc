-- Kaneo's subtasks (NEVR-431) had no place among the relations. The edge goes
-- from the parent to the child.
ALTER TABLE ticket_relation DROP CONSTRAINT ticket_relation_relation_check;
ALTER TABLE ticket_relation ADD CONSTRAINT ticket_relation_relation_check
  CHECK (relation IN ('blocks', 'blocked_by', 'relates_to', 'duplicates', 'parent_of'));
