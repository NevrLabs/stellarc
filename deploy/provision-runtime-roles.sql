-- Stellarc per-environment least-privilege runtime roles.
-- The app guards (assertRuntimeDatabase / assertAuthRuntimeDatabase) reject
-- shared or privileged logins, so each environment gets:
--   <prefix>_owner   NOLOGIN  - owns schema + tables (migrations run as this)
--   gw_runtime_<sfx>   LOGIN  - gateway worker (guard matrix below)
--   auth_runtime_<sfx> LOGIN  - auth worker   (guard matrix below)
-- Run as a superuser against the environment database, with :'gw_pw' and
-- :'auth_pw' set. Hyperdrive configs for the environment must point their
-- origin DSNs at gw_runtime_<sfx> / auth_runtime_<sfx> respectively.
-- See deploy/README.md.
BEGIN;

CREATE ROLE &owner NOLOGIN;
ALTER SCHEMA public OWNER TO &owner;
DO $$
DECLARE t record;
BEGIN
	FOR t IN
		SELECT c.relname FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public' AND c.relkind IN ('r','v')
	LOOP
		EXECUTE format('ALTER TABLE public.%I OWNER TO &owner', t.relname);
	END LOOP;
	-- linked sequences (serial/identity) follow their table's owner
END $$;

CREATE ROLE gw_runtime&sfx LOGIN PASSWORD :'gw_pw';
ALTER ROLE gw_runtime&sfx SET search_path = public;
CREATE ROLE auth_runtime&sfx LOGIN PASSWORD :'auth_pw';
ALTER ROLE auth_runtime&sfx SET search_path = public;

GRANT USAGE ON SCHEMA public TO gw_runtime&sfx, auth_runtime&sfx;
-- baseline DML on everything (shared better-auth tables + app tables),
-- then subtract per the guard matrices below
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO gw_runtime&sfx;
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO auth_runtime&sfx;
GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO gw_runtime&sfx, auth_runtime&sfx;
-- future tables created by the owner keep both roles working (migrations);
-- re-apply the special-table lockdowns below if those tables are recreated
ALTER DEFAULT PRIVILEGES FOR ROLE &owner IN SCHEMA public
	GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO gw_runtime&sfx, auth_runtime&sfx;

-- gateway role: append-only audit, immutable installation/binding
REVOKE UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON gw_audit FROM gw_runtime&sfx;
DO $$
DECLARE t name;
BEGIN
	FOREACH t IN ARRAY ARRAY['gw_installation','gw_identity_binding'] LOOP
		IF to_regclass('public.' || t) IS NOT NULL THEN
			EXECUTE format('REVOKE INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON public.%I FROM gw_runtime&sfx', t);
		END IF;
	END LOOP;
END $$;

-- auth role: append-only audit, pinned platform/jwks, agent matrix,
-- nothing on the gateway schema
REVOKE UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON auth_audit FROM auth_runtime&sfx;
REVOKE INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON auth_platform FROM auth_runtime&sfx;
REVOKE INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON jwks FROM auth_runtime&sfx;
REVOKE DELETE,TRUNCATE,REFERENCES,TRIGGER,UPDATE ON auth_agent FROM auth_runtime&sfx;
GRANT UPDATE (status, disabled_by, disabled_at) ON auth_agent TO auth_runtime&sfx;
REVOKE UPDATE,TRUNCATE,REFERENCES,TRIGGER ON auth_agent_role FROM auth_runtime&sfx;
REVOKE ALL ON gw_audit, gw_audit_state, gw_credential, gw_delegation,
	gw_installation, gw_model_share, gw_principal, gw_run
	FROM auth_runtime&sfx;

COMMIT;
