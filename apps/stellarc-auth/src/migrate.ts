import { getMigrations } from "better-auth/db/migration";
import { Effect } from "effect";
import { Pool } from "pg";
import { ORG, Refused, roles } from "./area";
import { audit } from "./audit";
import { openDatabase, run, type Sql, transaction } from "./db";
import { checkOrigin, createInstance } from "./instance";
import { addMember, addPerson } from "./invitations";
import { assertNoOverrides, stellarcIssuer } from "./issuer";
import { applySteps } from "./migrations";
import { checkNewPassword, DEFAULT_RULE, passwordAlert } from "./password-rule";
import { platformStore } from "./platform";
import { assertNoStrangers, assertRights, setRights } from "./rights";
import { settings } from "./settings";
import { signInEmail } from "./sign-in";

/** What every store that files something under an org's id accepts. Every org that
 * is made from now on has such an id, but for one that an import gives its old id. */
const NEW_ORG = /^[a-z0-9][a-z0-9-]{0,63}$/;

type Database = { origin: string; secret: string; database: Pool };
const ownerIssuer = ({ origin, secret, database }: Database) =>
	stellarcIssuer({
		origin,
		secret,
		database,
		resources: [],
		isPlatformOwner: async () => false,
		effectivePermissions: async () => [],
	});

/** Owner-only. What Better Auth would still change in this database, as SQL
 * to copy into a new step, and what it would refuse to. Nothing is changed:
 * only the steps in `migrations/` ever run. */
export async function libraryPlan(config: Database) {
	const plan = await getMigrations(ownerIssuer(config).auth.options, {
		throwOnUnsafe: false,
	});
	const sql = await plan.compileMigrations();
	return {
		// Nothing to do is a lone semicolon.
		sql: sql === ";" ? "" : sql,
		problems: [...plan.unsafeChanges, ...plan.schemaProblems],
	};
}

/** What a table or a column that a step has yet to make would say. */
const orElse =
	<T>(fallback: T) =>
	(error: { code?: string }) => {
		if (error?.code === "42P01" || error?.code === "42703") return fallback;
		throw error;
	};
const isHere = (sql: Sql, email: string) =>
	run(sql`SELECT 1 FROM "user" WHERE lower(email) = ${email}`).then(
		(found) => found.length > 0,
		orElse(false),
	);
const ruleOf = (sql: Sql) => run(settings(sql)).catch(orElse(DEFAULT_RULE));

/** Owner-only. In one transaction: runs the missing steps, gives the database
 * its id and address or refuses another address than it has, leaves the runtime
 * role the rights that the areas list and nobody else any, and records it. Then
 * provisions the first signing key (the runtime role cannot), bootstraps the
 * first platform owner and pins the platform org. Safe to re-run. */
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
	const { origin, sql } = config;
	// Every input is checked before anything is kept.
	assertNoOverrides();
	checkOrigin(origin);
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
		const { password } = config.owner;
		// Not of somebody who is here: their password stays as it is, whatever is typed.
		if (!(await isHere(sql, email)))
			await checkNewPassword(password, email, await ruleOf(sql)).catch(
				(error: unknown) => {
					const said = error instanceof Refused && passwordAlert(error);
					throw said ? new Error(`The owner's password: ${said}`) : error;
				},
			);
		owner = { email, password };
	}
	// A refused upgrade leaves no part of it.
	await transaction(
		sql,
		Effect.gen(function* () {
			const { from, to } = yield* applySteps(sql);
			// Again, for what the steps made: no start would accept it later.
			yield* assertNoStrangers(sql, true);
			// The tables alone. Not before the steps: one may drop a table.
			yield* assertRights(sql);
			const instance = yield* createInstance(sql, origin);
			if (org) {
				// Here too, so that the wrong org leaves the rights as they are.
				const [pin] = yield* sql`SELECT org_id FROM auth_platform`;
				if (pin && pin.org_id !== org)
					throw new Refused(409, "platform_org_pinned");
				// One that was pinned before there was this rule stays: ids never change.
				if (!pin && !NEW_ORG.test(org))
					throw new Error(
						"STELLARC_AUTH_PLATFORM_ORG: a new platform org has an id of a-z, 0-9 and -, not - first, and at most 64 characters",
					);
			}
			if (from && to && !role)
				throw new Error(
					"STELLARC_AUTH_RUNTIME_ROLE required: new steps change what it may do",
				);
			if (role) {
				const [found] = yield* sql<{
					login: boolean;
				}>`SELECT rolcanlogin AS login FROM pg_catalog.pg_roles WHERE rolname = ${role}`;
				if (!found) throw new Error("STELLARC_AUTH_RUNTIME_ROLE: no such role");
				// Its rights would be those of whoever is a member of it.
				if (!found.login)
					throw new Error(
						"STELLARC_AUTH_RUNTIME_ROLE: a role that cannot log in",
					);
				// Neither the role nor any role it is a member of, however nested (a
				// superuser is a member of every role), may be privileged, or be the owner
				// who runs this: an owner needs none of the rights below.
				const [privileged] = yield* sql`
					SELECT 1 FROM pg_catalog.pg_roles r
					WHERE pg_catalog.pg_has_role(${role}, r.oid, 'MEMBER')
						AND (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
							OR r.rolcreatedb OR r.rolreplication OR r.rolname = current_user
							OR pg_catalog.has_parameter_privilege(r.oid, 'session_replication_role', 'SET'))`;
				if (privileged)
					throw new Error(
						"STELLARC_AUTH_RUNTIME_ROLE: a privileged role, or the owner",
					);
			}
			if (role) yield* setRights(sql, role);
			if (to)
				yield* audit(
					sql,
					"system:owner-command",
					"platform.migrate",
					"platform",
					{
						from,
						to,
					},
				);
			if (instance)
				yield* audit(
					sql,
					"system:owner-command",
					"instance.create",
					"platform",
					{ instance },
				);
		}),
	);
	const issuer = ownerIssuer(config);
	const response = await issuer.handler(new Request(`${origin}/api/auth/jwks`));
	const set = response.ok
		? ((await response.json()) as { keys?: unknown[] })
		: undefined;
	if (!set?.keys?.length) throw new Error("Signing key was not provisioned");
	// With an owner, the pin is taken inside the bootstrap's transaction.
	if (org)
		await (owner
			? bootstrapOwner(issuer, sql, org, owner)
			: platformStore(sql).pinPlatformOrg(org));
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
	await transaction(
		sql,
		Effect.gen(function* () {
			yield* sql`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:owner-bootstrap'))`;
			// The pin first: taken here if free (the key serializes a concurrent
			// pin), so a refusal below rolls it back with everything else.
			const [pinned] = yield* sql`
				INSERT INTO auth_platform(one, org_id) VALUES (true, ${org})
				ON CONFLICT (one) DO NOTHING RETURNING org_id`;
			const [pin] = yield* sql`SELECT org_id FROM auth_platform`;
			if (pin?.org_id !== org) throw new Refused(409, "platform_org_pinned");
			const owners = (yield* sql<{ email: string; role: string }>`
					SELECT lower(u.email) AS email, m.role FROM member m JOIN "user" u ON u.id = m."userId"
					WHERE m."organizationId" = ${org}`).filter((row) =>
				roles(row.role).includes("owner"),
			);
			const record = (kind: string, subject: string) =>
				audit(sql, "system:owner-command", kind, subject, { org });
			const recordPin = pinned
				? record("platform.pin", `org:${org}`)
				: Effect.void;
			if (owners.some((row) => row.email === email)) return yield* recordPin;
			if (owners.length) throw new Refused(409, "platform_owner_exists");
			const [taken] =
				yield* sql`SELECT 1 FROM "user" WHERE lower(email) = ${email}`;
			if (taken) throw new Refused(409, "user_exists");
			yield* sql`
				INSERT INTO organization(id, name, slug, "createdAt")
				VALUES (${org}, ${org}, ${org}, now()) ON CONFLICT (id) DO NOTHING`;
			const userId = yield* addPerson(sql, {
				email,
				name: email,
				verified: true,
				hash,
			});
			if (!userId) throw new Refused(409, "user_exists");
			yield* addMember(sql, org, userId, ["owner"]);
			yield* recordPin;
			yield* record("owner.bootstrap", `user:${userId}`);
		}),
	);
}

if (import.meta.main) {
	const env = (name: string) => {
		const value = process.env[name];
		if (typeof value !== "string" || !value)
			throw new Error(`${name} required`);
		return value;
	};
	const url = env("STELLARC_AUTH_OWNER_DATABASE_URL");
	const { sql, close } = await openDatabase(url, {
		maxConnections: 2,
		connectTimeout: "30 seconds",
		// Its audit row holds up every change of a running issuer until the commit.
		startupParameters: { idle_in_transaction_session_timeout: "30000" },
	});
	const pool = new Pool({ connectionString: url, max: 2 });
	const database = {
		origin: env("STELLARC_AUTH_ORIGIN"),
		secret: env("STELLARC_AUTH_SECRET"),
		database: pool,
	};
	try {
		if (process.argv.includes("--plan")) {
			await transaction(sql, assertNoStrangers(sql, true));
			const plan = await libraryPlan(database);
			for (const problem of plan.problems) console.log(`-- ${problem}`);
			console.log(plan.sql || "-- Better Auth wants nothing more");
		} else {
			await migrateAuth({
				...database,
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
		}
	} finally {
		await close();
		await pool.end();
	}
}
