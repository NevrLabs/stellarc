-- A person who is deleted keeps their row and its id, so that the audit trail still
-- names somebody, and nothing else. Whoever had the address may have an account again:
-- what stands in its place is no address that anybody can type, invite or import.
ALTER TABLE "user" ADD "deletedAt" timestamptz;
ALTER TABLE "user" ADD CONSTRAINT user_erased CHECK (
	"deletedAt" IS NULL OR (
		banned IS TRUE AND "banReason" IS NULL AND "banExpires" IS NULL
		AND name = 'Deleted user' AND email = 'deleted:' || id AND "emailVerified" IS FALSE AND image IS NULL
	)
);

-- For the owner role and in replica mode too: nobody lets a deleted person back in.
CREATE FUNCTION user_final() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
	IF OLD."deletedAt" IS NOT NULL THEN
		RAISE EXCEPTION 'user_deleted: % is deleted for good', OLD.id USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END $$;
CREATE TRIGGER user_final BEFORE UPDATE ON "user" FOR EACH ROW EXECUTE FUNCTION user_final();
ALTER TABLE "user" ENABLE ALWAYS TRIGGER user_final;

-- No session for somebody who is banned, whoever makes it. Better Auth asks before it
-- writes one, and a ban can come in between. The share waits for a ban that is under way
-- and holds off one that comes next, until this session is there for it to end.
CREATE FUNCTION session_not_banned() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
	stopped boolean;
BEGIN
	SELECT banned INTO stopped FROM public."user" WHERE id = NEW."userId" FOR SHARE;
	IF stopped THEN
		RAISE EXCEPTION 'user_banned' USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END $$;
CREATE TRIGGER session_not_banned BEFORE INSERT ON session FOR EACH ROW EXECUTE FUNCTION session_not_banned();
ALTER TABLE session ENABLE ALWAYS TRIGGER session_not_banned;
