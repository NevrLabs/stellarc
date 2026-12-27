import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import postgres from "postgres";
import { gatewayAuth } from "./auth";
import { bindIdentity } from "./database";
import {
	bindGatewayIssuer,
	checkGatewayIssuer,
	GATEWAY_PREFIX,
} from "./issuer-binding";
import { issuerConfig } from "./issuer-tokens";
import { gatewaySchema, gatewayStore } from "./store";
import { toolApprovalSchema } from "./tool-approval-schema";
import {
	upstreamConnectionGrants,
	upstreamConnectionSchema,
} from "./upstream-connection-schema";

// Owner-only CLI. Runtime never migrates or bootstraps authority.
const ownerUrl = process.env.GATEWAY_OWNER_DATABASE_URL;
const env = (name: string): string => {
	const value = process.env[name];
	if (typeof value !== "string" || !value) throw new Error(`${name} required`);
	return value;
};
if (!ownerUrl || !process.env.GATEWAY_BOOTSTRAP_SUBJECT)
	throw new Error("Owner DSN and explicit bootstrap subject required");
const stellarcAuth = issuerConfig(process.env, GATEWAY_PREFIX, "gateway");
const rebind = process.env[`${GATEWAY_PREFIX}_REBIND`];
const role = process.env.GATEWAY_RUNTIME_ROLE;
if (!role || !/^stellarc_gateway_runtime$/.test(role))
	throw new Error("Exact candidate runtime role required");
// One migration at a time. It has two connections, each with a lock of its own that
// lasts as long as the connection, and never gets another one: whatever it can still
// write goes over a connection whose lock keeps the next migration out.
let locked = false;
const lost = () => {
	if (!locked) return;
	console.error(
		"The migration lost a database connection, and its lock with it, and stopped. Run it again with the same settings: what it had done stays done",
	);
	process.exit(1);
};
const sql = postgres(ownerUrl, {
	max: 1,
	max_lifetime: null,
	onnotice: () => {},
	onclose: lost,
});
const pool = new Pool({
	connectionString: ownerUrl,
	max: 1,
	idleTimeoutMillis: 0,
});
const LOCK =
	"SELECT pg_try_advisory_lock(hashtext('stellarc-gateway:owner-migration'), $1) AS locked";
try {
	// What the runtime requires too: in another schema the binding would be one
	// that no Gateway reads.
	const [{ schemas }] =
		await sql`SELECT current_schemas(false)::text AS schemas`;
	if (schemas !== "{public}")
		throw new Error("The owner's search_path must be the schema public alone");
	// Before the first check: a second one would write before it finds out what the
	// first has bound.
	locked = (await sql.unsafe(LOCK, [1]))[0].locked;
	const both = locked && (await pool.query(LOCK, [2])).rows[0].locked;
	pool.on("connect", lost).on("error", lost);
	if (!both)
		throw new Error(
			"Another owner migration runs on this database. This one has changed nothing",
		);
	if (stellarcAuth) await checkGatewayIssuer(sql, stellarcAuth, rebind);
	// One transaction, and no queueing behind a long-held lock: the origin
	// ALTER re-locks gw_principal, which every admission reads. On a lock it
	// cannot take in 2 s the whole schema rolls back and this exits nonzero;
	// rerun it in a quiet window.
	await sql.begin(async (tx) => {
		await tx`SET LOCAL lock_timeout = '2s'`;
		await tx.unsafe(gatewaySchema);
	});
	// CONCURRENTLY: never block audit inserts (and so admission) on a populated
	// gw_audit. A failed build leaves an invalid index that IF NOT EXISTS skips.
	await sql.unsafe(
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS gw_audit_count_meter ON gw_audit(org,kind,actor,at)",
	);
	const [meterIndex] =
		await sql`SELECT indisvalid FROM pg_index WHERE indexrelid='gw_audit_count_meter'::regclass`;
	if (!meterIndex?.indisvalid)
		throw new Error(
			"gw_audit_count_meter invalid; DROP INDEX CONCURRENTLY and rerun",
		);
	await bindIdentity(
		sql,
		env("GATEWAY_OIDC_ISSUER"),
		env("GATEWAY_OIDC_CLIENT"),
		true,
	);
	const auth = gatewayAuth({
		origin: env("GATEWAY_ORIGIN"),
		issuer: env("GATEWAY_OIDC_ISSUER"),
		clientId: env("GATEWAY_OIDC_CLIENT"),
		clientSecret: env("GATEWAY_OIDC_SECRET"),
		secret: env("GATEWAY_AUTH_SECRET"),
		database: pool,
		authorizationEndpoint: env("GATEWAY_OIDC_AUTHORIZE"),
		tokenEndpoint: env("GATEWAY_OIDC_TOKEN"),
		jwksUri: env("GATEWAY_OIDC_JWKS"),
		approved: gatewayStore(sql).human,
		audit: gatewayStore(sql).securityEvent,
	});
	await (await getMigrations(auth.auth.options)).runMigrations();
	// Not needed any more. Losing it later would stop this while the binding below
	// is being committed, which then says that it failed and did not.
	await pool.end();
	const store = gatewayStore(sql);
	await store.bootstrap(
		"human-operator",
		process.env.GATEWAY_BOOTSTRAP_SUBJECT,
		"personal",
	);
	// Prelink by verified issuer/sub; no registration or email account linking.
	await sql`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('human-operator','Stellarc operator','human-operator@identity.invalid',true,now(),now()) ON CONFLICT(id) DO NOTHING`;
	await sql`INSERT INTO account(id,"userId","accountId","providerId","createdAt","updatedAt") VALUES ('zitadel-operator','human-operator',${process.env.GATEWAY_BOOTSTRAP_SUBJECT},'zitadel',now(),now()) ON CONFLICT(id) DO NOTHING`;
	await sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
	await sql.unsafe(
		`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO "${role}"`,
	);
	await sql.unsafe(
		`GRANT SELECT ON gw_installation,gw_identity_binding,gw_issuer_binding TO "${role}"`,
	);
	await sql.unsafe(`GRANT SELECT,INSERT ON gw_audit TO "${role}"`);
	await sql.unsafe(
		`GRANT SELECT,INSERT,UPDATE,DELETE ON "user",account,session,verification TO "${role}"`,
	);
	await sql.begin(async (tx) => {
		await tx`CREATE TABLE IF NOT EXISTS gw_model_share (
			id uuid PRIMARY KEY, org text NOT NULL,
			principal text NOT NULL REFERENCES gw_principal(id),
			connection text NOT NULL, expires_at timestamptz NOT NULL,
			remaining integer NOT NULL CHECK (remaining >= 0),
			revoked boolean NOT NULL DEFAULT false,
			issued_by text NOT NULL REFERENCES gw_principal(id)
		)`;
		await tx`CREATE UNIQUE INDEX IF NOT EXISTS gw_model_share_current
			ON gw_model_share(org,principal,connection) WHERE NOT revoked`;
		await tx.unsafe(
			`GRANT SELECT,INSERT,UPDATE (remaining,revoked) ON gw_model_share TO "${role}"`,
		);
	});
	await sql.begin(async (tx) => {
		await tx`SET LOCAL lock_timeout = '2s'`;
		await tx.unsafe(toolApprovalSchema);
		await tx.unsafe(
			`GRANT SELECT,INSERT,UPDATE ON gw_tool_approval TO "${role}"`,
		);
	});
	await sql.begin(async (tx) => {
		await tx`SET LOCAL lock_timeout = '2s'`;
		await tx.unsafe(upstreamConnectionSchema);
		await tx.unsafe(upstreamConnectionGrants(role));
	});
	// Last, so that a migration that failed has changed nobody's Stellarc Auth.
	if (stellarcAuth)
		await bindGatewayIssuer(gatewayStore(sql), stellarcAuth, rebind);
	console.log("MIGRATION_AND_RUNTIME_GRANTS_VERIFIED");
} finally {
	locked = false;
	await sql.end({ timeout: 5 });
	if (!pool.ended) await pool.end();
}
