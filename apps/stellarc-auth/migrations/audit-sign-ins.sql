-- Every session that is made is in the audit trail, whoever makes it: both are
-- committed, or neither. Deferred, so that the audit row is the last thing its
-- transaction writes, whatever Better Auth writes after the session.
CREATE FUNCTION session_signed_in() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
	INSERT INTO public.auth_audit(actor, kind, subject, detail)
	VALUES ('user:' || NEW."userId", 'signin.ok', 'user:' || NEW."userId", jsonb_build_object(
		'session', NEW.id, 'expires_at', floor(extract(epoch FROM NEW."expiresAt"))::bigint));
	RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER session_signed_in AFTER INSERT ON session
	DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION session_signed_in();
ALTER TABLE session ENABLE ALWAYS TRIGGER session_signed_in;
