import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { Pool } from "pg";
import postgres from "postgres";
import { authApps } from "./apps";
import { Refused } from "./area";
import { areas } from "./areas";
import { breach, standInArgs, standInEnv } from "./breach-fixture";
import {
	auditFaults,
	build,
	callback,
	check,
	createRuntimeRole,
	env,
	expect,
	fixture,
	form,
	migrate,
	origin,
	owner,
	ownerDsn,
	ownerPool,
	ownerSql,
	pass,
	roleName,
	rootEmail,
	rootPassword,
	rows,
	runtime,
	runtimeDsn,
	scenario,
	secret,
	seed,
} from "./check-harness";
import { openDatabase } from "./db";
import { stellarcAuthApp } from "./main";
import { migrateAuth } from "./migrate";
import { loadSecrets } from "./secrets";

await check(async () => {
	// Owner migrate: registry tables, Better Auth tables, one signing key,
	// and grants for the runtime role.
	await createRuntimeRole();
	await migrate();
	const [keys] = await owner`SELECT count(*)::int AS n FROM jwks`;
	assert.ok((keys?.n ?? 0) >= 1, "owner migrate must provision a signing key");
	// Safe to run again: no second signing key, the grants re-applied.
	await migrate();
	const [rekeys] = await owner`SELECT count(*)::int AS n FROM jwks`;
	assert.equal(rekeys?.n, keys?.n, "a second migrate mints no key");
	await runtime`SELECT 1 FROM auth_platform`;
	await runtime`SELECT 1 FROM jwks`;
	pass("owner-migrate-runtime-grants-and-signing-key");

	// Startup refusals: http origin, owner connection, unpinned platform org.
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_ORIGIN: "http://auth.invalid" },
			{ plugins: [fixture] },
		),
		/https origin/i,
	);
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_ORIGIN: "http://127.0.0.1:1439" },
			{ plugins: [fixture] },
		),
		/https origin/i,
	);
	await assert.rejects(build(), /platform org/i);
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_DATABASE_URL: ownerDsn },
			{ plugins: [fixture] },
		),
		/privileges/i,
	);
	// Loopback development is an explicit flag, and it admits only loopback:
	// it passes the origin check and nothing else.
	await assert.rejects(
		stellarcAuthApp(
			{
				...env,
				STELLARC_AUTH_ORIGIN: "http://auth.invalid",
				STELLARC_AUTH_LOOPBACK_DEV: "1",
			},
			{ plugins: [fixture] },
		),
		/https origin/i,
	);
	await assert.rejects(
		stellarcAuthApp(
			{
				...env,
				STELLARC_AUTH_ORIGIN: "http://127.0.0.1:1439",
				STELLARC_AUTH_LOOPBACK_DEV: "1",
				STELLARC_AUTH_DATABASE_URL: ownerDsn,
			},
			{ plugins: [fixture] },
		),
		/privileges/i,
	);
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_SECRET: "short" },
			{ plugins: [fixture] },
		),
		/32 characters/,
	);
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_DATABASE_URL: undefined },
			{ plugins: [fixture] },
		),
		/Missing STELLARC_AUTH_DATABASE_URL/,
	);
	pass("startup-refuses-http-origin-owner-unpinned-org-and-bad-config");

	// Bootstrap as the owner role: platform org, owner, members, the pin.
	const { apps, ownerApps } = await seed();
	// The pin is write-once: a different, existing org is refused.
	await assert.rejects(
		ownerApps.pinPlatformOrg("acme"),
		(e: unknown) => e instanceof Refused && e.status === 409,
	);
	// Re-running the migrate with the same pin changes nothing.
	await migrateAuth({
		origin,
		secret,
		database: ownerPool,
		sql: ownerSql,
		runtimeRole: roleName,
		platformOrg: "platform-org",
	});
	const [pins] = await owner`SELECT count(*)::int AS n FROM auth_platform`;
	const [pinAudits] = await owner`
		SELECT count(*)::int AS n FROM auth_audit WHERE kind = 'platform.pin'
	`;
	assert.equal(pins?.n, 1);
	assert.equal(pinAudits?.n, 1, "the pin is recorded once");
	assert.deepEqual(await apps.effectivePermissions("owner-user", origin), []);
	pass("bootstrap-pins-platform-org-and-platform-owner");

	// The runtime role reaches the tables the areas declare and no other.
	await migrate();
	const reached = await owner`
		SELECT relname AS name FROM pg_class
		WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'f')
			AND (has_any_column_privilege(${roleName}, oid, 'SELECT,INSERT,UPDATE,REFERENCES')
				OR has_table_privilege(${roleName}, oid, 'DELETE,TRUNCATE,TRIGGER'))`;
	assert.deepEqual(
		reached.map((row) => String(row.name)).sort(),
		[
			...new Set(
				areas.flatMap((area) =>
					Object.keys(area.grants ?? {}).map((t) => t.replaceAll('"', "")),
				),
			),
		].sort(),
	);
	pass("runtime-role-reaches-only-the-tables-areas-declare");

	// The rules about the role itself, whatever the areas say. (The owner
	// refused above is also refused by an area, so it does not prove these.)
	const role = `"${roleName}"`;
	const [here] = await owner`SELECT quote_ident(current_database()) AS name`;
	for (const [weaken, restore] of [
		[`ALTER ROLE ${role} SUPERUSER`, `ALTER ROLE ${role} NOSUPERUSER`],
		[`ALTER ROLE ${role} BYPASSRLS`, `ALTER ROLE ${role} NOBYPASSRLS`],
		[`ALTER ROLE ${role} REPLICATION`, `ALTER ROLE ${role} NOREPLICATION`],
		[`ALTER ROLE ${role} CREATEDB`, `ALTER ROLE ${role} NOCREATEDB`],
		[`ALTER ROLE ${role} CREATEROLE`, `ALTER ROLE ${role} NOCREATEROLE`],
		[
			`GRANT CREATE ON DATABASE ${here?.name} TO ${role}`,
			`REVOKE CREATE ON DATABASE ${here?.name} FROM ${role}`,
		],
		[
			`CREATE TABLE owned(); ALTER TABLE owned OWNER TO ${role}`,
			"DROP TABLE owned",
		],
		[
			`ALTER ROLE ${role} SET search_path TO pg_catalog, public`,
			`ALTER ROLE ${role} RESET search_path`,
		],
		[
			`CREATE SCHEMA beside; GRANT USAGE ON SCHEMA beside TO ${role}; ALTER ROLE ${role} SET search_path TO public, beside`,
			`DROP SCHEMA beside; ALTER ROLE ${role} RESET search_path`,
		],
		[`GRANT pg_monitor TO ${role}`, `REVOKE pg_monitor FROM ${role}`],
		[
			`GRANT CREATE ON SCHEMA public TO ${role}`,
			`REVOKE CREATE ON SCHEMA public FROM ${role}`,
		],
		[
			`GRANT UPDATE (actor) ON auth_audit TO ${role}`,
			`REVOKE UPDATE (actor) ON auth_audit FROM ${role}`,
		],
		[
			`GRANT DELETE ON auth_audit TO ${role}`,
			`REVOKE DELETE ON auth_audit FROM ${role}`,
		],
		[
			`GRANT UPDATE (checksum) ON auth_migration TO ${role}`,
			`REVOKE UPDATE (checksum) ON auth_migration FROM ${role}`,
		],
		[
			`GRANT DELETE ON auth_migration TO ${role}`,
			`REVOKE DELETE ON auth_migration FROM ${role}`,
		],
	] as const) {
		await owner.unsafe(weaken);
		try {
			await assert.rejects(
				build(),
				/runtime database privileges|^Error: (wrong_schema: (pg_catalog, public|public, beside), not public|wrong_rights: auth_(audit|migration))/,
				weaken,
			);
		} finally {
			await owner.unsafe(restore);
		}
	}
	await (await build()).dispose();
	pass("startup-refuses-a-privileged-runtime-role");

	const ownerEmail = "Root.Owner@Identity.Invalid";
	const stolen = "a stolen password";
	breach.stolen.add(stolen);
	const bootstrapCli = async (
		email: string,
		password: string,
		org = "platform-org",
		dsn = ownerDsn,
		role = roleName,
	) => {
		const child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				...standInArgs,
				`${import.meta.dir}/migrate.ts`,
			],
			{
				env: {
					...standInEnv,
					STELLARC_AUTH_OWNER_DATABASE_URL: dsn,
					STELLARC_AUTH_ORIGIN: origin,
					STELLARC_AUTH_SECRET: secret,
					STELLARC_AUTH_PLATFORM_ORG: org,
					STELLARC_AUTH_RUNTIME_ROLE: role,
					STELLARC_AUTH_OWNER_EMAIL: email,
				},
				stdin: new Blob([`${password}\n`]),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		return { code, stderr };
	};

	await scenario(
		"an-older-platform-org-keeps-its-id-and-goes-on",
		async () => {
			await owner.unsafe("CREATE DATABASE older_org");
			const url = new URL(ownerDsn);
			url.pathname = "/older_org";
			const older = postgres(url.toString(), { max: 1, onnotice: () => {} });
			const again = (org: string) =>
				bootstrapCli(ownerEmail, rootPassword, org, url.toString());
			try {
				assert.equal((await again("platform-org")).code, 0);
				// As a build before the rule would have made it.
				const id = "Old_Platform";
				await older`INSERT INTO organization(id, name, slug, "createdAt") VALUES (${id}, 'Old', ${id}, now())`;
				await older`UPDATE member SET "organizationId"=${id}`;
				await older`DELETE FROM auth_platform`;
				const unpinned = await again(id);
				assert.notEqual(unpinned.code, 0);
				assert.match(unpinned.stderr, /a new platform org/);
				assert.equal(
					await rows(older`SELECT count(*)::int AS n FROM auth_platform`),
					0,
				);
				await older`INSERT INTO auth_platform(one, org_id) VALUES (true, ${id})`;
				const migrated = await again(id);
				assert.equal(migrated.code, 0, migrated.stderr);
				const runtimeUrl = new URL(runtimeDsn);
				runtimeUrl.pathname = "/older_org";
				await (
					await stellarcAuthApp({
						...env,
						STELLARC_AUTH_DATABASE_URL: runtimeUrl.toString(),
					})
				).dispose();
				// A name that somebody gave it stays.
				assert.equal(
					(await older`SELECT name FROM organization WHERE id=${id}`)[0].name,
					"Old",
				);
				// The rights are as an older build left them, and stay so.
				await older.unsafe(`REVOKE INSERT ON organization FROM ${roleName}`);
				for (const wrong of ["Another_Org", "another-org"]) {
					const other = await again(wrong);
					assert.match(other.stderr, /platform_org_pinned/);
				}
				const [{ held }] =
					await older`SELECT has_table_privilege(${roleName}, 'organization', 'INSERT') AS held`;
				assert.equal(held, false, "refused before it gave rights");
			} finally {
				await older.end();
			}
		},
		60_000,
	);

	await scenario(
		"owner-cli-bootstraps-first-owner-only",
		async () => {
			// A fresh installation: the CLI makes the first owner.
			await owner.unsafe("CREATE DATABASE owner_bootstrap");
			const freshUrl = new URL(ownerDsn);
			freshUrl.pathname = "/owner_bootstrap";
			const freshDsn = freshUrl.toString();
			const fresh = postgres(freshDsn, { max: 2, onnotice: () => {} });
			const freshDb = await openDatabase(freshDsn, { maxConnections: 2 });
			const freshPool = new Pool({ connectionString: freshDsn, max: 1 });
			const users = (email: string) =>
				rows(fresh`SELECT count(*)::int AS n FROM "user" WHERE email=${email}`);
			try {
				// Bad configuration is refused before any table (and so any
				// signing key) is created in public on an unmigrated database.
				// Org id, owner email and password, runtime role (reserved,
				// missing, or itself or through membership privileged).
				const tables = () =>
					rows(fresh`
						SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`);
				assert.equal(await tables(), 0);
				const superuser = decodeURIComponent(new URL(ownerDsn).username);
				// An existing role whose name is not a plain identifier.
				await owner.unsafe(`CREATE ROLE "Quoted-Role" NOLOGIN`);
				// One role per refused attribute, and the same through
				// (nested) membership.
				await owner.unsafe(`
					CREATE ROLE s5_bypassrls NOLOGIN BYPASSRLS;
					CREATE ROLE s5_createrole NOLOGIN CREATEROLE;
					CREATE ROLE s5_createdb NOLOGIN CREATEDB;
					CREATE ROLE s5_replication NOLOGIN REPLICATION;
					CREATE ROLE s5_super_group NOLOGIN SUPERUSER;
					CREATE ROLE s5_mid NOLOGIN IN ROLE s5_super_group;
					CREATE ROLE s5_in_super NOLOGIN IN ROLE s5_mid;
					CREATE ROLE s5_createdb_group NOLOGIN CREATEDB;
					CREATE ROLE s5_in_createdb NOLOGIN IN ROLE s5_createdb_group;`);
				for (const [email, password, org, role, refusal] of [
					[
						rootEmail,
						rootPassword,
						"bad org!",
						roleName,
						/STELLARC_AUTH_PLATFORM_ORG/,
					],
					// The issuer would take these, other stores would not.
					...["Acme", "a_b", "-a"].map(
						(org) =>
							[
								rootEmail,
								rootPassword,
								org,
								roleName,
								/STELLARC_AUTH_PLATFORM_ORG: a new platform org/,
							] as const,
					),
					[
						rootEmail,
						rootPassword,
						"",
						roleName,
						/needs STELLARC_AUTH_PLATFORM_ORG/,
					],
					[
						` ${rootEmail}`,
						rootPassword,
						"platform-org",
						roleName,
						/STELLARC_AUTH_OWNER_EMAIL/,
					],
					[
						"not-an-email",
						rootPassword,
						"platform-org",
						roleName,
						/STELLARC_AUTH_OWNER_EMAIL/,
					],
					// The browser's own email grammar refuses a label ending in `-`.
					[
						"a@localhost",
						rootPassword,
						"platform-org",
						roleName,
						/STELLARC_AUTH_OWNER_EMAIL/,
					],
					[
						"r@b-.invalid",
						rootPassword,
						"platform-org",
						roleName,
						/STELLARC_AUTH_OWNER_EMAIL/,
					],
					[
						rootEmail,
						"fourteen chars",
						"platform-org",
						roleName,
						/at least 15 characters/,
					],
					[
						rootEmail,
						"x".repeat(129),
						"platform-org",
						roleName,
						/longer than 128 characters/,
					],
					[
						rootEmail,
						rootEmail,
						"platform-org",
						roleName,
						/must not be the email address/,
					],
					[
						rootEmail,
						stolen,
						"platform-org",
						roleName,
						/list of stolen passwords/,
					],
					// A browser password field strips line breaks: never typeable.
					[
						rootEmail,
						"line-break\nin-password",
						"platform-org",
						roleName,
						/line breaks/,
					],
					[
						rootEmail,
						"carriage-return\rin-password",
						"platform-org",
						roleName,
						/line breaks/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"Bad-Role",
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"Quoted-Role",
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"public",
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"pg_monitor",
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"no_such_role",
						/STELLARC_AUTH_RUNTIME_ROLE: no such role/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						superuser,
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					...[
						"s5_bypassrls",
						"s5_createrole",
						"s5_createdb",
						"s5_replication",
						"s5_in_super",
						"s5_in_createdb",
					].map(
						(role) =>
							[
								rootEmail,
								rootPassword,
								"platform-org",
								role,
								/STELLARC_AUTH_RUNTIME_ROLE/,
							] as const,
					),
				] as const) {
					const bad = await bootstrapCli(email, password, org, freshDsn, role);
					// No password in the label: it may be the fixture's own.
					const label = JSON.stringify({
						email,
						org,
						role,
						refusal: String(refusal),
					});
					assert.notEqual(bad.code, 0, label);
					// The thrown message itself, not the source context Bun
					// prints around the failing line.
					assert.match(
						bad.stderr,
						new RegExp(`^error: .*${refusal.source}`, "m"),
						label,
					);
					assert.equal(
						await tables(),
						0,
						`no tables (so no keys) created in public: ${label}`,
					);
				}
				await migrateAuth({
					origin,
					secret,
					database: freshPool,
					sql: freshDb.sql,
				});
				// An existing user is never adopted as the owner.
				await fresh`
					INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt")
					VALUES ('taken', 'Taken', 'taken@identity.invalid', true, now(), now())`;
				const taken = await bootstrapCli(
					"taken@identity.invalid",
					rootPassword,
					"platform-org",
					freshDsn,
				);
				assert.notEqual(taken.code, 0);
				assert.match(taken.stderr, /user_exists/);
				assert.equal(
					await rows(fresh`SELECT count(*)::int AS n FROM member`),
					0,
				);
				// Two bootstraps at once are serialized by the bootstrap lock:
				// the first takes the org, the second finds an owner and stops.
				const waiting = () =>
					rows(fresh`
						SELECT count(*)::int AS n FROM pg_locks
						WHERE locktype='advisory' AND NOT granted`);
				const waitFor = async (n: number, children: Promise<unknown>[]) => {
					let exited = false;
					for (const child of children) void child.then(() => (exited = true));
					while ((await waiting()) < n) {
						if (exited) throw new Error("a bootstrap ran without the lock");
						await Bun.sleep(50);
					}
				};
				let winner: ReturnType<typeof bootstrapCli> | undefined;
				let loser: ReturnType<typeof bootstrapCli> | undefined;
				await fresh.begin(async (tx) => {
					await tx`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:owner-bootstrap'))`;
					winner = bootstrapCli(
						ownerEmail,
						rootPassword,
						"platform-org",
						freshDsn,
					);
					await waitFor(1, [winner]);
					loser = bootstrapCli(
						"second@identity.invalid",
						rootPassword,
						"platform-org",
						freshDsn,
					);
					await waitFor(2, [winner, loser]);
				});
				assert.ok(winner && loser);
				const first = await winner;
				assert.equal(first.code, 0, first.stderr);
				const raced = await loser;
				assert.notEqual(raced.code, 0);
				assert.match(raced.stderr, /platform_owner_exists/);
				assert.equal(await users("second@identity.invalid"), 0);
				// Stored lowercased, as Better Auth looks it up at sign-in.
				const [user] =
					await fresh`SELECT id FROM "user" WHERE email=${ownerEmail.toLowerCase()}`;
				assert.ok(user, "the owner user exists, lowercased");
				const ownerId = String(user.id);
				const accounts = await fresh`
					SELECT "providerId", password FROM account WHERE "userId"=${ownerId}`;
				assert.equal(accounts.length, 1);
				assert.equal(accounts[0]?.providerId, "credential");
				const stored = String(accounts[0]?.password ?? "");
				assert.ok(stored && !stored.includes(rootPassword), "stored hashed");
				const [member] = await fresh`
					SELECT role FROM member WHERE "userId"=${ownerId} AND "organizationId"='platform-org'`;
				assert.equal(member?.role, "owner");
				const [pin] = await fresh`SELECT org_id FROM auth_platform`;
				assert.equal(pin?.org_id, "platform-org");
				assert.equal(
					await rows(fresh`
						SELECT count(*)::int AS n FROM auth_audit WHERE kind='platform.pin'`),
					1,
					"the pin is recorded once",
				);
				// The owner signs in through the issuer's own page, typing the
				// email as configured (mixed case), and the request resumes.
				// Signing in needs an app and adding one a sign-in, so the first one
				// is added with a session that the tables' owner wrote.
				await fresh`
					INSERT INTO session(id, token, "userId", "expiresAt", "createdAt", "updatedAt")
					VALUES ('first', 'first', ${ownerId}, now() + interval '1 minute', now(), now())`;
				const asOwner = { sub: ownerId, sid: "first" };
				const gatewayApp = await authApps(freshDb.sql, {
					issuerOrigin: origin,
					hashSecret: async (v) =>
						(await loadSecrets(freshDb.sql, secret)).hashClientSecret(v),
				}).provisionApp(asOwner, {
					app: "gateway",
					audience: "https://gateway.test",
					redirects: [callback],
				});
				const freshRuntime = new URL(runtimeDsn);
				freshRuntime.pathname = "/owner_bootstrap";
				const freshApp = await stellarcAuthApp({
					...env,
					STELLARC_AUTH_DATABASE_URL: freshRuntime.toString(),
				});
				try {
					const start = new URL("/api/auth/oauth2/authorize", origin);
					start.search = new URLSearchParams({
						response_type: "code",
						client_id: gatewayApp.client_id,
						redirect_uri: callback,
						scope: "openid",
						state: "fresh",
						code_challenge: createHash("sha256")
							.update(randomBytes(32).toString("base64url"))
							.digest("base64url"),
						code_challenge_method: "S256",
						resource: gatewayApp.audience,
					}).toString();
					const redirected = await expect(
						await freshApp.handler(new Request(start)),
						302,
					);
					const page = new URL(
						redirected.headers.get("location") ?? "",
						origin,
					);
					assert.equal(page.pathname, "/v1/sign-in");
					const signedIn = await expect(
						await freshApp.handler(
							new Request(`${origin}/v1/sign-in`, {
								method: "POST",
								headers: {
									origin,
									"content-type": "application/x-www-form-urlencoded",
								},
								body: form({
									email: ownerEmail,
									password: rootPassword,
									oauth_query: page.search.slice(1),
								}),
							}),
						),
						303,
					);
					const next = new URL(signedIn.headers.get("location") ?? "");
					assert.equal(`${next.origin}${next.pathname}`, callback);
					assert.ok(next.searchParams.get("code"), "a code for the owner");
				} finally {
					await freshApp.dispose();
				}
				// The production bootstrap end to end: the real entry (`bun
				// main.ts`, loopback plain HTTP for the HTTPS origin) and raw
				// HTTP/1.1 bytes, as a TCP forwarder delivers them.
				const entry = Bun.spawn(
					[process.execPath, "--no-env-file", `${import.meta.dir}/main.ts`],
					{
						env: {
							...env,
							STELLARC_AUTH_DATABASE_URL: freshRuntime.toString(),
							STELLARC_AUTH_PORT: "0",
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const stopEntry = setTimeout(() => entry.kill(), 60_000);
				try {
					const reader = entry.stdout.getReader();
					let said = "";
					while (!/127\.0\.0\.1:\d+/.test(said)) {
						const { value, done } = await reader.read();
						if (done) throw new Error(`entry point exited early: ${said}`);
						said += new TextDecoder().decode(value);
					}
					const entryPort = Number(/127\.0\.0\.1:(\d+)/.exec(said)?.[1]);
					const raw = (request: string) =>
						new Promise<{ head: string; body: string }>((ok, no) => {
							const socket = connect(entryPort, "127.0.0.1", () =>
								socket.write(request),
							);
							let text = "";
							socket.on("data", (d) => (text += d.toString()));
							socket.on("end", () => {
								const at = text.indexOf("\r\n\r\n");
								ok({ head: text.slice(0, at), body: text.slice(at + 4) });
							});
							socket.on("error", no);
						});
					const header = (head: string, name: string) =>
						new RegExp(`^${name}: (.*)$`, "im").exec(head)?.[1]?.trim() ?? "";
					const start = new URL("/api/auth/oauth2/authorize", origin);
					start.search = new URLSearchParams({
						response_type: "code",
						client_id: gatewayApp.client_id,
						redirect_uri: callback,
						scope: "openid",
						state: "entry",
						code_challenge: createHash("sha256")
							.update(randomBytes(32).toString("base64url"))
							.digest("base64url"),
						code_challenge_method: "S256",
						resource: gatewayApp.audience,
					}).toString();
					const anonymous = await raw(
						`GET ${start.pathname}${start.search} HTTP/1.1\r\nHost: auth.invalid\r\nConnection: close\r\n\r\n`,
					);
					assert.match(anonymous.head, /^HTTP\/1\.1 302 /);
					const page = new URL(header(anonymous.head, "location"), origin);
					assert.equal(page.pathname, "/v1/sign-in");
					const post = (password: string) => {
						const body = form({
							email: ownerEmail,
							password,
							oauth_query: page.search.slice(1),
						});
						return raw(
							`POST /v1/sign-in HTTP/1.1\r\nHost: auth.invalid\r\nOrigin: ${origin}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
						);
					};
					const wrong = await post("wrong-password-0123456789");
					assert.match(wrong.head, /^HTTP\/1\.1 401 /);
					assert.match(header(wrong.head, "content-type"), /^text\/html/);
					assert.ok(wrong.body.includes('role="alert"'), "the page, not JSON");
					const right = await post(rootPassword);
					assert.match(right.head, /^HTTP\/1\.1 303 /, right.body);
					const resumed = new URL(header(right.head, "location"));
					assert.equal(`${resumed.origin}${resumed.pathname}`, callback);
					assert.ok(resumed.searchParams.get("code"), "a code, via the entry");
					assert.match(header(right.head, "set-cookie"), /stellarc-auth/);
				} finally {
					clearTimeout(stopEntry);
					entry.kill("SIGTERM");
					await entry.exited;
				}
				// The same email again is a no-op: nothing added, password kept.
				const again = await bootstrapCli(
					ownerEmail.toUpperCase(),
					"another-password-0123456789",
					"platform-org",
					freshDsn,
				);
				assert.equal(again.code, 0, again.stderr);
				const [kept] =
					await fresh`SELECT password FROM account WHERE "userId"=${ownerId}`;
				assert.equal(kept?.password, stored, "a re-run keeps the password");
				assert.equal(
					await rows(fresh`SELECT count(*)::int AS n FROM member`),
					1,
				);
				assert.equal(
					await rows(fresh`
						SELECT count(*)::int AS n FROM auth_audit WHERE kind='owner.bootstrap'`),
					1,
					"the bootstrap is recorded once",
				);
				// Roles are parsed one way everywhere: a tab beside `owner` is
				// still the owner, so another email is refused and the same
				// email is still a no-op.
				await fresh`UPDATE member SET role=${"member,\towner"} WHERE "userId"=${ownerId}`;
				const tabbed = await bootstrapCli(
					"tabbed@identity.invalid",
					rootPassword,
					"platform-org",
					freshDsn,
				);
				assert.notEqual(tabbed.code, 0);
				assert.match(tabbed.stderr, /platform_owner_exists/);
				assert.equal(await users("tabbed@identity.invalid"), 0);
				const tabbedSame = await bootstrapCli(
					ownerEmail,
					rootPassword,
					"platform-org",
					freshDsn,
				);
				assert.equal(tabbedSame.code, 0, tabbedSame.stderr);
				await fresh`UPDATE member SET role='owner' WHERE "userId"=${ownerId}`;
				// Another org than the pinned one: refused before any write.
				const otherOrg = await bootstrapCli(
					"other@identity.invalid",
					rootPassword,
					"other-org",
					freshDsn,
				);
				assert.notEqual(otherOrg.code, 0);
				assert.match(otherOrg.stderr, /platform_org_pinned/);
				assert.equal(await users("other@identity.invalid"), 0);
				assert.equal(
					await rows(
						fresh`SELECT count(*)::int AS n FROM organization WHERE id='other-org'`,
					),
					0,
				);
				assert.deepEqual(await auditFaults(fresh), [], "its audit trail");
			} finally {
				await fresh.end();
				await freshDb.close();
				await freshPool.end();
			}
			// This installation already has its owner (`owner-user`): another
			// email is refused, the owner's own email is a no-op.
			const memberships = () =>
				rows(owner`SELECT count(*)::int AS n FROM member`);
			const before = await memberships();
			const refused = await bootstrapCli(rootEmail, rootPassword);
			assert.notEqual(refused.code, 0);
			assert.match(refused.stderr, /platform_owner_exists/);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM "user" WHERE email=${rootEmail}`,
				),
				0,
			);
			const same = await bootstrapCli("owner@identity.invalid", rootPassword);
			assert.equal(same.code, 0, same.stderr);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM account WHERE "userId"='owner-user'`,
				),
				0,
				"a no-op adds no credential",
			);
			assert.equal(await memberships(), before);
		},
		120_000,
	);
});
