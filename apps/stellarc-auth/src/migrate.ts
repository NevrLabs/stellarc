import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import { authApps, authSchema } from "./apps";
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
	],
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
	if (config.owner) {
		if (!config.platformOrg)
			throw new Error("The owner bootstrap needs STELLARC_AUTH_PLATFORM_ORG");
		await bootstrapOwner(issuer, sql, config.platformOrg, config.owner);
	}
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

/** The platform org, the owner user, its password credential through Better
 * Auth's hashing path, and its `owner` membership. Each is created only if
 * missing, so a re-run repairs a partial run and never resets a password.
 * The hash runs before any write and outside any transaction. */
async function bootstrapOwner(
	issuer: ReturnType<typeof stellarcIssuer>,
	sql: Sql,
	org: string,
	owner: { email: string; password: string },
) {
	if (owner.password.length < 12)
		throw new Error("The owner password must be at least 12 characters");
	const context = await issuer.auth.$context;
	const hash = await context.password.hash(owner.password);
	const now = new Date();
	const find = (model: string, field: string, value: string) =>
		context.adapter.findOne<{ id: string }>({
			model,
			where: [{ field, value }],
		});
	if (!(await find("organization", "id", org)))
		await context.adapter.create({
			model: "organization",
			data: { id: org, name: org, slug: org, createdAt: now },
			forceAllowId: true,
		});
	const user =
		(await context.internalAdapter.findUserByEmail(owner.email))?.user ??
		(await context.internalAdapter.createUser(
			{ email: owner.email, name: owner.email, emailVerified: true },
			{ method: "admin" },
		));
	const accounts = await context.internalAdapter.findAccounts(user.id);
	if (!accounts.some((account) => account.providerId === "credential"))
		await context.internalAdapter.linkAccount({
			userId: user.id,
			providerId: "credential",
			accountId: user.id,
			password: hash,
		});
	const [member] = await sql`
		SELECT 1 FROM member WHERE "organizationId" = ${org} AND "userId" = ${user.id}`;
	if (!member)
		await sql.begin(async (tx) => {
			await tx`
				INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
				VALUES (${crypto.randomUUID()}, ${org}, ${user.id}, 'owner', now())`;
			await tx`
				INSERT INTO auth_audit(actor, kind, subject, detail)
				VALUES ('owner-migration', 'owner.bootstrap', ${user.id}, ${tx.json({ org } as never)})`;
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
