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

-- Takes what is not for the row out of every row that has it: whatever the caller put
-- under `private`, whatever the kind, so that no caller can forget to. A `reason` beside
-- it is a code of ours and stays. As its owner, because the runtime role has no right on
-- the table. It runs after `auth_audit_stamp`, by their names, and needs its number.
CREATE FUNCTION auth_audit_withhold() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
	held jsonb := NEW.detail->'private';
	one text;
BEGIN
	IF held IS NULL THEN
		RETURN NEW;
	ELSIF jsonb_typeof(held) <> 'object' THEN
		RAISE EXCEPTION 'audit_private: not an object';
	END IF;
	FOREACH one IN ARRAY ARRAY(SELECT jsonb_object_keys(held)) LOOP
		IF one <> ALL(ARRAY['reason', 'address', 'device']) THEN
			RAISE EXCEPTION 'audit_private: no field %', one;
		END IF;
	END LOOP;
	INSERT INTO public.auth_audit_private(audit_id, field, user_id, value)
		SELECT NEW.id, field, (SELECT id FROM public."user" WHERE id = substr(NEW.subject, 6) AND NEW.subject LIKE 'user:%'), held->>field
		FROM unnest(ARRAY['reason', 'address', 'device']) AS field WHERE held->>field IS NOT NULL;
	NEW.detail := NEW.detail - 'private';
	RETURN NEW;
END $$;
CREATE TRIGGER auth_audit_withhold BEFORE INSERT ON auth_audit FOR EACH ROW EXECUTE FUNCTION auth_audit_withhold();
ALTER TABLE auth_audit ENABLE ALWAYS TRIGGER auth_audit_withhold;
