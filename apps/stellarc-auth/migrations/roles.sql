-- Which roles an organization has. Until now a role was a name that a grant, a
-- member or an agent used.
CREATE TABLE auth_role(
	org_id text NOT NULL,
	role text NOT NULL CHECK (role ~ '^[a-z][a-z0-9_-]{0,63}$'),
	-- What people read.
	name text NOT NULL,
	-- Nobody knows who, for one from before this table.
	created_by text,
	created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	PRIMARY KEY (org_id, role)
);

-- A grant to a name that no role may have was put there by hand. Dropping it
-- could take a permission from somebody, so whoever runs this decides.
DO $$
DECLARE bad text;
BEGIN
	SELECT string_agg(DISTINCT format('%s %L', org_id, role), ', ') INTO bad
	FROM auth_role_grant WHERE role !~ '^[a-z][a-z0-9_-]{0,63}$';
	IF bad IS NOT NULL THEN
		RAISE EXCEPTION 'bad_role_names: auth_role_grant has %', bad;
	END IF;
END $$;

-- Every name in use, so that none is free for a new role which somebody holds
-- already. The names of a member are split at commas and trimmed as the issuer
-- does it, of all that JavaScript takes for a space. One that no role may have
-- grants nothing: it stays with the member and is no role.
INSERT INTO auth_role(org_id, role, name)
SELECT DISTINCT org_id, role, role FROM (
	SELECT org_id, role FROM auth_role_grant
	UNION ALL
	SELECT a.org_id, r.role FROM auth_agent_role r JOIN auth_agent a ON a.id = r.agent_id
	UNION ALL
	SELECT m."organizationId", btrim(part, E' \t\n\u000B\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF')
	FROM member m CROSS JOIN unnest(string_to_array(m.role, ',')) AS part
) used
WHERE role ~ '^[a-z][a-z0-9_-]{0,63}$';

ALTER TABLE auth_role_grant ADD FOREIGN KEY (org_id, role) REFERENCES auth_role ON DELETE CASCADE;
