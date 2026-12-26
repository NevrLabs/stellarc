-- Which installation this database is, and the one address it belongs to. The
-- owner migration writes the row, once.
CREATE TABLE auth_instance(
	one boolean PRIMARY KEY CHECK (one),
	id text NOT NULL CHECK (id ~ '^inst_[0-9a-f]{32}$'),
	origin text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- The provider puts an audience's own claims over ours in every access token, so
-- one could say another installation, or other permissions. Nothing uses them.
ALTER TABLE "oauthResource" ADD CONSTRAINT auth_no_custom_claims CHECK ("customClaims" IS NULL);
