-- Whether the tickets of a status are finished, whatever it is called: done, but
-- also canceled. Of the statuses there are, somebody has to say so.
ALTER TABLE status ADD COLUMN finished boolean NOT NULL DEFAULT false;
