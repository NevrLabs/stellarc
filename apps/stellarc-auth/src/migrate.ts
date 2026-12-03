import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import { authApps, authSchema } from "./apps";
import { hashClientSecret, stellarcIssuer } from "./issuer";

/** What the runtime role gets, by table: the least the issuer needs. Every
 * other table is unreadable to it. The audit trail is insert-only; the
 * platform pin and the signing keys are read-only. */
const RUNTIME = {
	"SELECT,INSERT,UPDATE,DELETE": [
		"session",
		"verification",
		'"oauthRefreshToken"',
		'"oauthAccessToken"',
		"auth_permission",
		"auth_org_ceiling",
		"auth_role_grant",
	],
	"SELECT,INSERT,UPDATE": ["auth_app"],
	"SELECT,INSERT": [
		'"oauthClient"',
		'"oauthResource"',
		'"oauthClientResource"',
		"auth_audit",
	],
	SELECT: [
		'"user"',
		"organization",
		"member",
		'"oauthConsent"',
		"jwks",
		"auth_platform",
	],
} as const;

/** Owner-only. Creates the registry tables, runs the Better Auth migrations,
 * provisions the first signing key (the runtime role cannot), pins the
 * platform org and grants the runtime role. Safe to re-run. */
export async function migrateAuth(config: {
	origin: string;
	secret: string;
	database: Pool;
	sql: Sql;
	runtimeRole?: string;
	platformOrg?: string;
}) {
	const { origin, secret, sql } = config;
	await sql.unsafe(authSchema);
	const issuer = stellarcIssuer({
		origin,
		secret,
		database: config.database,
		resources: [],
		isPlatformOwner: async () => false,
		effectivePermissions: async () => [],
	});
	await (await getMigrations(issuer.auth.options)).runMigrations();
	const response = await issuer.handler(new Request(`${origin}/api/auth/jwks`));
	const set = response.ok
		? ((await response.json()) as { keys?: unknown[] })
		: undefined;
	if (!set?.keys?.length) throw new Error("Signing key was not provisioned");
	const apps = authApps(sql, {
		issuerOrigin: origin,
		hashSecret: (clientSecret) =>
			Promise.resolve(hashClientSecret(secret, clientSecret)),
	});
	if (config.platformOrg) await apps.pinPlatformOrg(config.platformOrg);
	if (config.runtimeRole) {
		const role = config.runtimeRole;
		if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role))
			throw new Error("STELLARC_AUTH_RUNTIME_ROLE: bad role name");
		await sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
		for (const [privilege, tables] of Object.entries(RUNTIME))
			await sql.unsafe(
				`GRANT ${privilege} ON ${tables.join(", ")} TO "${role}"`,
			);
	}
}

if (import.meta.main) {
	const env = (name: string) => {
		const value = process.env[name];
		if (typeof value !== "string" || !value)
			throw new Error(`${name} required`);
		return value;
	};
	const url = env("STELLARC_AUTH_OWNER_DATABASE_URL");
	const sql = postgres(url, { max: 2, onnotice: () => {} });
	const pool = new Pool({ connectionString: url, max: 2 });
	try {
		await migrateAuth({
			origin: env("STELLARC_AUTH_ORIGIN"),
			secret: env("STELLARC_AUTH_SECRET"),
			database: pool,
			sql,
			runtimeRole: process.env.STELLARC_AUTH_RUNTIME_ROLE,
			platformOrg: process.env.STELLARC_AUTH_PLATFORM_ORG,
		});
		console.log("AUTH_MIGRATION_AND_RUNTIME_GRANTS_VERIFIED");
	} finally {
		await sql.end();
		await pool.end();
	}
}
