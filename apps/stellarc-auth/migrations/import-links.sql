-- What a file brought in, so that the same one can be read again: whose id at the source
-- is whose here. No foreign keys: a row whose person is gone says that somebody deleted
-- them, and that no file may bring them back.
CREATE TABLE auth_import_link(
	source text NOT NULL,
	kind text NOT NULL CHECK (kind IN ('org', 'user', 'member')),
	-- The source's own id. A membership has two: `<org>/<user>`.
	ext text NOT NULL,
	local_id text NOT NULL,
	-- An import made it. Otherwise it was here before.
	made boolean NOT NULL,
	-- What the import wrote and may write again while it is still there: the SHA-256 of
	-- a password's hash, or a member's roles.
	written text,
	-- The run that wrote this row last.
	run uuid NOT NULL,
	PRIMARY KEY (source, kind, ext),
	UNIQUE (source, kind, local_id)
);
