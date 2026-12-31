-- The tracker's data API (ADR 0014 step 3) gives tickets their numbers.
-- `ticket_key` is what a board puts in front of them (NEVR in NEVR-421). Boards
-- of one org may share it, and then share its numbers.
ALTER TABLE board
  ADD COLUMN ticket_key text NOT NULL CHECK (length(ticket_key) > 0);

-- The last number given out, so that a deleted ticket's is not given again.
CREATE TABLE ticket_number (
  org_id text NOT NULL,
  key text NOT NULL,
  last integer NOT NULL CHECK (last > 0),
  PRIMARY KEY (org_id, key)
);
