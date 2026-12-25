-- Audit rows that belong to an organization, are numbered in the order they are
-- committed, and hold ids only.
ALTER TABLE auth_audit ALTER id DROP IDENTITY, ALTER at DROP DEFAULT;

-- The rows from before, in the shapes of today. Their numbers and times stay.
UPDATE auth_audit SET
	actor = CASE
		WHEN actor = 'owner-migration' THEN 'system:owner-command'
		WHEN actor ~ '^(anonymous$|(user|client|agent):.)' THEN actor
		ELSE 'user:' || actor
	END,
	subject = CASE
		WHEN subject LIKE 'email:%@%' THEN 'email:erased'
		WHEN kind = 'owner.bootstrap' THEN 'user:' || subject
		WHEN kind LIKE 'app.%' THEN 'app:' || subject
		WHEN kind IN ('platform.pin', 'org.ceiling') THEN 'org:' || subject
		WHEN kind = 'org.role_grants' THEN 'role:' || subject
		WHEN kind = 'mail.test' THEN 'platform'
		-- A refused request's path, and what somebody may have typed in it.
		WHEN kind LIKE '%.deny' AND (subject ~ '^/v1/(orgs|apps)/' OR subject LIKE 'agent:%' AND subject !~ '^agent:agent_[0-9a-f]{32}$')
			THEN '/v1/' || coalesce(nullif(split_part(subject, '/', 3), ''), 'orgs')
		ELSE subject
	END,
	detail = CASE
		WHEN kind IN ('platform.pin', 'org.ceiling', 'org.role_grants')
			THEN detail || jsonb_build_object('org', split_part(subject, '/', 1))
		WHEN kind = 'agent.create' THEN detail - 'name'
		-- What a refused caller asked for. Nobody looked whether it was theirs, or
		-- there at all.
		WHEN kind LIKE '%.deny' AND detail->'org' IS NOT NULL
			THEN detail - 'org' || CASE WHEN detail->>'org' IN (SELECT id FROM organization)
				THEN jsonb_build_object('asked_org', detail->'org') ELSE '{}' END
		ELSE detail
	END;

ALTER TABLE auth_audit
	ADD org_id text GENERATED ALWAYS AS (detail->>'org') STORED,
	ADD CONSTRAINT auth_audit_actor CHECK (actor ~ '^(anonymous|(user|client|agent|service|directory|system):.+)$');
CREATE INDEX auth_audit_org ON auth_audit(org_id, id);
CREATE INDEX auth_audit_subject ON auth_audit(subject, id);
CREATE INDEX auth_audit_by ON auth_audit(actor, id);
CREATE INDEX auth_audit_kind ON auth_audit(kind, id);
CREATE INDEX auth_audit_time ON auth_audit(at);

-- The newest number and its time. Whoever writes an audit row holds this row
-- until the commit: a higher number is always committed later, and a change that
-- is undone leaves no gap.
CREATE TABLE auth_audit_head(one boolean PRIMARY KEY CHECK (one), id bigint NOT NULL, at timestamptz NOT NULL);
INSERT INTO auth_audit_head SELECT true, coalesce(max(id), 0), coalesce(max(at), clock_timestamp()) FROM auth_audit;

-- The database chooses both, for the owner role and in replica mode too. As its
-- owner, because the runtime role may not touch the head.
CREATE FUNCTION auth_audit_stamp() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
	UPDATE public.auth_audit_head SET id = id + 1, at = greatest(at, clock_timestamp())
		RETURNING id, at INTO STRICT NEW.id, NEW.at;
	RETURN NEW;
END $$;
CREATE TRIGGER auth_audit_stamp BEFORE INSERT ON auth_audit FOR EACH ROW EXECUTE FUNCTION auth_audit_stamp();
ALTER TABLE auth_audit ENABLE ALWAYS TRIGGER auth_audit_stamp;
