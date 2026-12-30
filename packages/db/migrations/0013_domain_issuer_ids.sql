-- Orgs and people belong to Stellarc Auth (ADR 0021): the kernel keeps no copy
-- of them, so nothing ever writes the `organization` and `principal` rows that
-- 0008 made every board, ticket and comment point at, and no such row could be
-- written. The columns stay and hold Stellarc Auth's own ids: the org id, and a
-- person's `sub`. The keys between domain rows stay too, and keep each org's
-- rows apart.
DO $$
DECLARE
  key record;
BEGIN
  FOR key IN
    SELECT conrelid::regclass AS owner, conname FROM pg_constraint
    WHERE contype = 'f'
      AND confrelid IN ('organization'::regclass, 'principal'::regclass)
      AND conrelid IN ('board'::regclass, 'status'::regclass,
        'milestone'::regclass, 'ticket'::regclass, 'ticket_relation'::regclass,
        'label'::regclass, 'ticket_label'::regclass, 'project'::regclass,
        'project_board'::regclass, 'comment'::regclass, 'activity'::regclass,
        'subscriber'::regclass, '"grant"'::regclass)
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', key.owner, key.conname);
  END LOOP;
END $$;
