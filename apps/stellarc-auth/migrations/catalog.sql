-- An app's list only adds from here on, and what is granted is something that an
-- app has registered.

-- The app that a permission belongs to is the part before the first colon. Whose
-- one of these is cannot be told, so whoever runs this decides.
DO $$
DECLARE bad text;
BEGIN
	SELECT string_agg(format('%L of %s', permission, app), ', ' ORDER BY app, permission) INTO bad
	FROM auth_permission WHERE split_part(permission, ':', 1) <> app;
	IF bad IS NOT NULL THEN
		RAISE EXCEPTION 'foreign_permissions: auth_permission has %', bad;
	END IF;
END $$;

-- Empty while the app lists it. `manifest` was a second copy of the list. Where the
-- two differ, the table counts, because decisions read it: what the copy lacks stays
-- and is marked, and what only the copy has is not added.
ALTER TABLE auth_permission ADD unlisted_since timestamptz;
UPDATE auth_permission p SET unlisted_since = now() FROM auth_app a
WHERE a.app = p.app
	AND NOT coalesce(jsonb_typeof(a.manifest->'permissions') = 'array' AND a.manifest->'permissions' ? p.permission, false);
ALTER TABLE auth_app DROP manifest;

ALTER TABLE auth_permission ADD CONSTRAINT auth_permission_prefix CHECK (split_part(permission, ':', 1) = app);
CREATE UNIQUE INDEX auth_permission_name ON auth_permission (permission);
CREATE INDEX auth_org_ceiling_permission ON auth_org_ceiling (permission);
CREATE INDEX auth_role_grant_permission ON auth_role_grant (permission);

-- What names a permission that no app has does nothing today, and would begin to
-- work when an app lists it, without anybody deciding that. So it goes, and the
-- audit trail says what it was.
DO $$
DECLARE pruned jsonb;
BEGIN
	WITH ceilings AS (
		DELETE FROM auth_org_ceiling c WHERE NOT EXISTS (SELECT 1 FROM auth_permission p WHERE p.permission = c.permission)
		RETURNING org_id, permission
	), grants AS (
		DELETE FROM auth_role_grant g WHERE NOT EXISTS (SELECT 1 FROM auth_permission p WHERE p.permission = g.permission)
		RETURNING org_id, role, permission
	)
	SELECT jsonb_agg(gone) INTO pruned FROM (
		SELECT 'org.ceiling_prune' AS kind, org_id AS org, jsonb_agg(permission ORDER BY permission COLLATE "C") AS removed
		FROM ceilings GROUP BY org_id
		UNION ALL
		SELECT 'org.role_grants_prune', org_id,
			jsonb_agg(jsonb_build_object('role', role, 'permission', permission) ORDER BY role COLLATE "C", permission COLLATE "C")
		FROM grants GROUP BY org_id
	) gone;

	-- No cascade: whoever deletes a permission says what becomes of its grants.
	ALTER TABLE auth_org_ceiling ADD CONSTRAINT auth_org_ceiling_registered FOREIGN KEY (permission) REFERENCES auth_permission(permission);
	ALTER TABLE auth_role_grant ADD CONSTRAINT auth_role_grant_registered FOREIGN KEY (permission) REFERENCES auth_permission(permission);

	INSERT INTO auth_audit(actor, kind, subject, detail)
	SELECT 'system:owner-command', kind, 'org:' || org, jsonb_build_object('org', org, 'removed', removed)
	FROM jsonb_to_recordset(pruned) AS gone(kind text, org text, removed jsonb) ORDER BY kind, org;
END $$;
