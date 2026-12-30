-- Tries of a password, one row for an address (a keyed hash of it) or a person, and a
-- browser that has signed in as them before; '' stands for every other browser. Kept
-- here, so that a restart or a second process forgets nothing.
CREATE TABLE auth_signin_throttle(
	subject text NOT NULL,
	device text NOT NULL,
	failures integer NOT NULL,
	window_start timestamptz NOT NULL,
	-- In a row, over all windows. A right password deletes the whole row.
	streak integer NOT NULL,
	updated_at timestamptz NOT NULL,
	PRIMARY KEY (subject, device)
);
CREATE INDEX auth_signin_throttle_idle ON auth_signin_throttle(updated_at);

-- What is known of a person's password beside its hash. No row: nothing.
CREATE TABLE auth_password_state(
	user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
	-- It only opens the page that asks for another one, until `temporary_until` if there is one.
	must_change boolean NOT NULL DEFAULT false,
	temporary_until timestamptz,
	changed_at timestamptz,
	-- A sign-in stored the same password in the newer format: the SHA-256 of the hash that
	-- it replaced. An import knows by it that the password is still the one it wrote.
	upgraded_from text
);

-- One page that asks for another password. The token itself is in that page alone.
CREATE TABLE auth_password_token(
	token_hash text PRIMARY KEY,
	user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
	expires_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_password_token_user ON auth_password_token(user_id);

ALTER TABLE auth_settings
	ADD signin_max_failures integer NOT NULL DEFAULT 10 CHECK (signin_max_failures BETWEEN 3 AND 100),
	ADD signin_window_seconds integer NOT NULL DEFAULT 900 CHECK (signin_window_seconds BETWEEN 60 AND 86400),
	ADD signin_max_streak integer NOT NULL DEFAULT 100 CHECK (signin_max_streak BETWEEN 10 AND 100),
	ADD signin_lock_seconds integer NOT NULL DEFAULT 86400 CHECK (signin_lock_seconds BETWEEN 900 AND 604800),
	ADD password_min_length integer NOT NULL DEFAULT 15 CHECK (password_min_length BETWEEN 12 AND 64),
	ADD password_breach_check boolean NOT NULL DEFAULT true,
	ADD temporary_password_seconds integer NOT NULL DEFAULT 259200 CHECK (temporary_password_seconds BETWEEN 600 AND 604800);
