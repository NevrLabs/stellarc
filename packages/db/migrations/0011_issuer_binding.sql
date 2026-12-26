-- Which Stellarc Auth this plane trusts (ADR 0018, `issuer-binding.ts` in
-- packages/core-auth). The newest row is the pin. The server writes the first
-- one when it starts with Stellarc Auth configured, and another only when it is
-- told to rebind; rows are never changed, so what was trusted, and since when,
-- stays. It holds against a mistake, not against the server: its login owns this
-- table.
CREATE TABLE issuer_binding (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  origin text NOT NULL,
  audience text NOT NULL,
  instance text NOT NULL,
  bound_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
