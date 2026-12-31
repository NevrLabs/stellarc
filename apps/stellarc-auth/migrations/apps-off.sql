-- What people call an app, and since when, by whom and why it is switched off.
ALTER TABLE auth_app
	ADD name text,
	ADD off_at timestamptz,
	ADD off_by text,
	-- As somebody typed it: here and beside the audit row, never in one.
	ADD off_reason text;

-- An app can get another client. Its app sessions go along: a row that went away alone
-- would answer "already ended" while its browser session lives (ADR 0021 section 4).
ALTER TABLE auth_app_session
	DROP CONSTRAINT auth_app_session_client_id_fkey,
	ADD CONSTRAINT auth_app_session_client_id_fkey FOREIGN KEY (client_id) REFERENCES auth_app(client_id) ON UPDATE CASCADE;

-- Whoever had to stop an app until now disabled its client by hand. Such an app is off,
-- or it would be shown as on, with no way to switch it on.
WITH stopped AS (
	UPDATE auth_app a SET off_at = now(), off_by = 'system:owner-command'
	FROM "oauthClient" c WHERE c."clientId" = a.client_id AND c.disabled
	RETURNING a.app
)
INSERT INTO auth_audit(actor, kind, subject, detail)
SELECT 'system:owner-command', 'app.off', 'app:' || app, '{"why": "client_disabled"}' FROM stopped ORDER BY app;

-- For the owner role and in replica mode too.
-- apps.ts compares this body, to the letter, at every startup.
CREATE FUNCTION auth_app_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.app <> OLD.app OR NEW.audience <> OLD.audience THEN
		RAISE EXCEPTION 'app % keeps its id and its audience', OLD.app USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.off_at IS NULL) <> (NEW.off_by IS NULL)
		OR (NEW.off_at IS DISTINCT FROM OLD.off_at) <> (NEW.off_by IS DISTINCT FROM OLD.off_by) THEN
		RAISE EXCEPTION 'app %: off_at and off_by change together', OLD.app USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END $$;
CREATE TRIGGER auth_app_fixed BEFORE UPDATE ON auth_app FOR EACH ROW EXECUTE FUNCTION auth_app_fixed();
ALTER TABLE auth_app ENABLE ALWAYS TRIGGER auth_app_fixed;
