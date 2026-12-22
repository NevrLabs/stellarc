// DDL for per-user OAuth upstream connections (S6). Plain SQL, owned by
// core-auth and applied by the owner only, like gw_tool_approval (ADR 0018 §8:
// the Gateway's `gw_*` tables are written by its runtime role; ADR 0016 leaves
// the Gateway migration mechanism unchanged).
//
// `external_subject` is the connected mailbox address. `secret_cipher` is an
// AES-256-GCM envelope bound to (id, org, principal_id, provider, key_version);
// it is cleared, never kept, once a connection is disabled or refresh-failed.
export const upstreamConnectionSchema = `
CREATE TABLE IF NOT EXISTS gw_upstream_connection(
	id uuid PRIMARY KEY,
	org text NOT NULL,
	principal_id text NOT NULL REFERENCES gw_principal(id),
	provider text NOT NULL CHECK(provider IN ('gmail')),
	external_subject text NOT NULL,
	hosted_domain text NOT NULL,
	scopes text NOT NULL,
	state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','disabled','refresh_failed')),
	secret_cipher text,
	key_version integer NOT NULL DEFAULT 1,
	expires_at timestamptz,
	identity_version integer NOT NULL DEFAULT 1,
	secret_version integer NOT NULL DEFAULT 1,
	refresh_intent_at timestamptz,
	fault_code text CHECK(fault_code IN ('invalid_grant','refresh_commit_lost')),
	created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS gw_upstream_connection_owner ON gw_upstream_connection(principal_id,provider);
CREATE TABLE IF NOT EXISTS gw_connection_consent(
	state_hash text PRIMARY KEY,
	org text NOT NULL,
	operator_id text NOT NULL REFERENCES gw_principal(id),
	agent_principal_id text NOT NULL REFERENCES gw_principal(id),
	provider text NOT NULL CHECK(provider IN ('gmail')),
	pkce_verifier_cipher text NOT NULL,
	expires_at timestamptz NOT NULL
);
`;

// Runtime privileges: no DELETE on connections, and org/principal_id/provider/
// id/created_at are immutable to it. Consent rows are removed by the single
// consuming DELETE (and the reaper's expiry sweep).
export const upstreamConnectionGrants = (role: string) => `
GRANT SELECT,INSERT ON gw_upstream_connection TO "${role}";
GRANT UPDATE (state,secret_cipher,key_version,expires_at,secret_version,refresh_intent_at,fault_code,updated_at,identity_version,external_subject,hosted_domain,scopes) ON gw_upstream_connection TO "${role}";
GRANT SELECT,INSERT,DELETE ON gw_connection_consent TO "${role}";
`;
