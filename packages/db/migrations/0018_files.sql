-- The pictures and files that tickets show (ADR 0014), with their bytes: so they
-- are in the same backup, and in the same transaction as the tickets of an import.
-- A file goes away with its ticket.
CREATE TABLE file (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  ticket_id text NOT NULL,
  name text NOT NULL,
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 10485760),
  import_source text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (ticket_id, org_id) REFERENCES ticket(id, org_id) ON DELETE CASCADE
);
CREATE INDEX file_ticket_idx ON file (ticket_id);
-- Pictures are compressed already.
ALTER TABLE file ALTER COLUMN bytes SET STORAGE EXTERNAL;
