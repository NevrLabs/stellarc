-- What a person typed or brought along about somebody, beside the audit row that it
-- belongs to: rows of `auth_audit` are never changed, and these go with the person.
-- The first key is looked at when the transaction commits, because the trigger below
-- writes the value just before PostgreSQL writes the audit row itself.
CREATE TABLE auth_audit_private(
	audit_id bigint NOT NULL,
	field text NOT NULL,
	user_id text,
	value text NOT NULL,
	PRIMARY KEY (audit_id, field),
	CONSTRAINT auth_audit_private_row FOREIGN KEY (audit_id) REFERENCES auth_audit(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT auth_audit_private_person FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE,
	CONSTRAINT auth_audit_private_field CHECK (field IN ('reason', 'address', 'device'))
);
CREATE INDEX auth_audit_private_user ON auth_audit_private(user_id);

-- Takes those fields out of the details of every row that is written, so that no
-- caller can forget to. The `reason` of a refusal stays: it is one of our own codes.
-- As its owner, because the runtime role has no right on the table. It runs after
-- `auth_audit_stamp`, by their names, and needs the number from there.
CREATE FUNCTION auth_audit_withhold() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
	fields text[] := CASE WHEN NEW.kind LIKE '%.deny' THEN ARRAY['address', 'device'] ELSE ARRAY['reason', 'address', 'device'] END;
BEGIN
	IF NEW.detail ?| fields THEN
		INSERT INTO public.auth_audit_private(audit_id, field, user_id, value)
		SELECT NEW.id, field, (SELECT id FROM public."user" WHERE id = substr(NEW.subject, 6) AND NEW.subject LIKE 'user:%'), NEW.detail->>field
		FROM unnest(fields) AS field WHERE NEW.detail->>field IS NOT NULL;
		NEW.detail := NEW.detail - fields;
	END IF;
	RETURN NEW;
END $$;
CREATE TRIGGER auth_audit_withhold BEFORE INSERT ON auth_audit FOR EACH ROW EXECUTE FUNCTION auth_audit_withhold();
ALTER TABLE auth_audit ENABLE ALWAYS TRIGGER auth_audit_withhold;
