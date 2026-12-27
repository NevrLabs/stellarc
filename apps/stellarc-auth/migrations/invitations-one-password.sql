-- A person has one password. With two rows, which one signs them in is up to where
-- PostgreSQL happens to keep them, and the runtime role may add rows. Which one counts
-- is for whoever runs this to decide: nothing is merged.
DO $$
DECLARE twice text;
BEGIN
	SELECT string_agg("userId", ', ' ORDER BY "userId") INTO twice
	FROM (SELECT "userId" FROM account WHERE "providerId" = 'credential' GROUP BY 1 HAVING count(*) > 1) held;
	IF twice IS NOT NULL THEN
		RAISE EXCEPTION 'password_twice: account has more than one password row for %', twice;
	END IF;
END $$;
CREATE UNIQUE INDEX account_one_password ON account ("userId") WHERE "providerId" = 'credential';
