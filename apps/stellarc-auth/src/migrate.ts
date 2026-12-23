import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import { appSessionSchema } from "./app-sessions";
import { authApps, authSchema, ORG, Refused, roles, signInEmail } from "./apps";
import { hashClientSecret, stellarcIssuer } from "./issuer";

/** What the runtime role gets, by table: the least the issuer needs. Every
 * other table is unreadable to it. The audit trail is insert-only; the
 * platform pin, the signing keys and password credentials are read-only. */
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
		"auth_agent",
		"auth_app_session_token",
	],
	// An agent is never deleted, renamed or moved: only disabled.
	"UPDATE (status, disabled_by, disabled_at)": ["auth_agent"],
	// An agent's role names are replaced whole, never rewritten in place.
	// An app session is opened and ended, never changed.
	"SELECT,INSERT,DELETE": ["auth_agent_role", "auth_app_session"],
	'UPDATE ("accessTokenTtl", "updatedAt")': ['"oauthResource"'],
	"SELECT,UPDATE": ["auth_settings"],
	SELECT: [
		'"user"',
		"account",
		"organization",
		"member",
		'"oauthConsent"',
		"jwks",
		"auth_platform",
	],
} as const;

/** Owner-only. Creates the registry tables, runs the Better Auth migrations,
 * provisions the first signing key (the runtime role cannot), bootstraps the
 * first platform owner, pins the platform org and grants the runtime role.
 * Safe to re-run. */
export async function migrateAuth(config: {
	origin: string;
	secret: string;
	database: Pool;
	sql: Sql;
	runtimeRole?: string;
	platformOrg?: string;
	/** The first platform owner, with an email and password credential. */
	owner?: { email: string; password: string };
}) {
	const { origin, secret, sql } = config;
	// Every input is checked before anything is written.
	const org = config.platformOrg;
	if (org && !ORG.test(org))
		throw new Error("STELLARC_AUTH_PLATFORM_ORG: bad org id");
	// A runtime role is an existing, ordinary role (the name is interpolated
	// into GRANT): never a reserved pg_ role or a superuser, and never PUBLIC,
	// which a GRANT reads even quoted and which no pg_roles row can name.
	const role = config.runtimeRole;
	if (role && (!/^[a-z_][a-z0-9_]{0,62}$/.test(role) || role.startsWith("pg_")))
		throw new Error("STELLARC_AUTH_RUNTIME_ROLE: bad role name");
	let owner: { email: string; password: string } | undefined;
	if (config.owner) {
		if (!org)
			throw new Error("The owner bootstrap needs STELLARC_AUTH_PLATFORM_ORG");
		const email = signInEmail(config.owner.email);
		if (!email)
			throw new Error(
				"STELLARC_AUTH_OWNER_EMAIL: not an email sign-in accepts",
			);
		// Better Auth refuses a longer password at sign-in.
		const { password } = config.owner;
		if (password.length < 12 || password.length > 128)
			throw new Error(
				"The owner password must be between 12 and 128 characters",
			);
		// A browser's password field strips line breaks: never typeable.
		if (/[\r\n]/.test(password))
			throw new Error("The owner password must not contain line breaks");
		owner = { email, password };
	}
	if (role) {
		const [found] =
			await sql`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ${role}`;
		if (!found) throw new Error("STELLARC_AUTH_RUNTIME_ROLE: no such role");
		// Neither the role nor any role it is a member of, however nested (a
		// superuser is a member of every role), may be privileged.
		const [privileged] = await sql`
			SELECT 1 FROM pg_catalog.pg_roles r
			WHERE pg_catalog.pg_has_role(${role}, r.oid, 'MEMBER')
				AND (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
					OR r.rolcreatedb OR r.rolreplication
					OR pg_catalog.has_parameter_privilege(r.oid, 'session_replication_role', 'SET'))`;
		if (privileged)
			throw new Error("STELLARC_AUTH_RUNTIME_ROLE: a privileged role");
	}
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
	await sql.unsafe(appSessionSchema);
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
	// With an owner, the pin is taken inside the bootstrap's transaction.
	if (org)
		await (owner
			? bootstrapOwner(issuer, sql, org, owner)
			: apps.pinPlatformOrg(org));
	if (role) {
		await sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
		for (const [privilege, tables] of Object.entries(RUNTIME))
			await sql.unsafe(
				`GRANT ${privilege} ON ${tables.join(", ")} TO "${role}"`,
			);
	}
}

/** The first platform owner, and only the first: the platform org and its
 * pin, a new user with a password credential hashed by Better Auth, and its
 * `owner` membership, in one transaction under a bootstrap lock. Refused
 * (409) when another org is pinned, when the org already has an owner with
 * another email, or when the email is an existing user; the same owner's
 * email again changes nothing. The hash runs before the transaction. */
async function bootstrapOwner(
	issuer: ReturnType<typeof stellarcIssuer>,
	sql: Sql,
	org: string,
	/** Already checked: a sign-in email, lowercased, and a valid password. */
	owner: { email: string; password: string },
) {
	const { email } = owner;
	const hash = await (await issuer.auth.$context).password.hash(owner.password);
	await sql.begin(async (tx) => {
		await tx`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:owner-bootstrap'))`;
		// The pin first: taken here if free (the key serializes a concurrent
		// pin), so a refusal below rolls it back with everything else.
		const [pinned] = await tx`
			INSERT INTO auth_platform(one, org_id) VALUES (true, ${org})
			ON CONFLICT (one) DO NOTHING RETURNING org_id`;
		if (pinned)
			await tx`
				INSERT INTO auth_audit(actor, kind, subject, detail)
				VALUES ('owner-migration', 'platform.pin', ${org}, '{}')`;
		const [pin] = await tx`SELECT org_id FROM auth_platform`;
		if (pin?.org_id !== org) throw new Refused(409, "platform_org_pinned");
		const owners = (
			await tx`
				SELECT lower(u.email) AS email, m.role FROM member m JOIN "user" u ON u.id = m."userId"
				WHERE m."organizationId" = ${org}`
		).filter((row) => roles(row.role).includes("owner"));
		if (owners.some((row) => row.email === email)) return;
		if (owners.length) throw new Refused(409, "platform_owner_exists");
		const [taken] =
			await tx`SELECT 1 FROM "user" WHERE lower(email) = ${email}`;
		if (taken) throw new Refused(409, "user_exists");
		const userId = crypto.randomUUID();
		await tx`
			INSERT INTO organization(id, name, slug, "createdAt")
			VALUES (${org}, ${org}, ${org}, now()) ON CONFLICT (id) DO NOTHING`;
		await tx`
			INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt")
			VALUES (${userId}, ${email}, ${email}, true, now(), now())`;
		await tx`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
			VALUES (${crypto.randomUUID()}, ${userId}, 'credential', ${userId}, ${hash}, now(), now())`;
		await tx`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			VALUES (${crypto.randomUUID()}, ${org}, ${userId}, 'owner', now())`;
		await tx`
			INSERT INTO auth_audit(actor, kind, subject, detail)
			VALUES ('owner-migration', 'owner.bootstrap', ${userId}, ${tx.json({ org } as never)})`;
	});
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
			// The password comes on stdin, never from the environment or argv.
			owner: process.env.STELLARC_AUTH_OWNER_EMAIL
				? {
						email: process.env.STELLARC_AUTH_OWNER_EMAIL,
						password: (await Bun.stdin.text()).replace(/\r?\n$/, ""),
					}
				: undefined,
		});
		console.log("AUTH_MIGRATION_AND_RUNTIME_GRANTS_VERIFIED");
	} finally {
		await sql.end();
		await pool.end();
	}
}
