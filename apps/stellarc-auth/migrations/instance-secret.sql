-- The instance secret, wrapped. Everything in this database that was signed, hashed
-- or encrypted was so with a version of it, and `STELLARC_AUTH_SECRET` opens a
-- version. The owner migration writes the first one, the owner's command the rest.
CREATE TABLE auth_secret(
	version integer CHECK (version > 0),
	-- Which outer secret opens this row. Two while that is being changed.
	slot text CHECK (slot ~ '^[0-9a-f]{16}$'),
	wrapped text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	PRIMARY KEY (version, slot)
);
