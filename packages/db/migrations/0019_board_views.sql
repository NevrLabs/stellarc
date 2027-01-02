-- The views that people save of a board (ADR 0014): how its tickets are shown, and
-- which of them. Whoever may read the tickets sees them. What `filters` names may
-- be gone, so nothing here refers to it. A view goes away with its board.
CREATE TABLE board_view (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  board_id text NOT NULL,
  name text NOT NULL CHECK (length(name) > 0),
  kind text NOT NULL,
  filters jsonb NOT NULL DEFAULT '[]',
  display jsonb NOT NULL DEFAULT '{}',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (board_id, name),
  FOREIGN KEY (board_id, org_id) REFERENCES board(id, org_id) ON DELETE CASCADE
);
CREATE INDEX board_view_org_idx ON board_view (org_id);
