-- A person is in an organization once. Two rows would be two answers to what they
-- hold, and taking a role from one would leave it in the other. Which one counts is
-- for whoever runs this to decide: nothing is merged.
DO $$
DECLARE twice text;
BEGIN
	SELECT string_agg(format('%s %s', "organizationId", "userId"), ', ' ORDER BY "organizationId", "userId") INTO twice
	FROM (SELECT "organizationId", "userId" FROM member GROUP BY 1, 2 HAVING count(*) > 1) held;
	IF twice IS NOT NULL THEN
		RAISE EXCEPTION 'member_twice: member has more than one row for %', twice;
	END IF;
END $$;
CREATE UNIQUE INDEX member_organization_user ON member ("organizationId", "userId");
