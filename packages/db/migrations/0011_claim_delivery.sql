-- Claim-delivery honesty (NEVR-983, Multica #12061 / MUL-10604 pattern): a
-- claim commits server-side before the node has received anything, so a lost
-- claim response left the task invisible to every claim until lease expiry —
-- where it burned a phantom attempt and was misattributed as
-- "Node stopped heartbeating". Recovery is redelivery, fenced and bounded:
-- - claim_gen: bumped by every claim and every redelivery. Node reports carry
--   the generation their attempt belongs to, and owned() rejects a superseded
--   generation's late start/items/finish/report — so redelivery fences the old
--   holder WITHOUT burning an attempt (the alternative, reusing the attempt
--   number as the fence, makes phantom attempts count toward max_attempts).
-- - first_claimed_at: the delivery saga's anchor — set by each fresh claim,
--   preserved across redeliveries. Past the delivery window both the reaper
--   and the redelivery path stop recycling and fail the task terminally with
--   platform.delivery_failed instead of looping misattributed lease faults.
ALTER TABLE agent_task ADD COLUMN claim_gen integer NOT NULL DEFAULT 0
  CHECK (claim_gen >= 0);
ALTER TABLE agent_task ADD COLUMN first_claimed_at timestamptz;
