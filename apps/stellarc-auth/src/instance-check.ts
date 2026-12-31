import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { decodeJwt } from "jose";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import { audit } from "./audit";
import {
	as,
	auditFaults,
	basic,
	build,
	type Client,
	call,
	callback,
	check,
	code,
	cookie,
	create,
	createRuntimeRole,
	decision,
	env,
	exchange,
	expect,
	failures,
	form,
	grantAlice,
	json,
	live,
	machine,
	manifest,
	migrate,
	migrateTo,
	mint,
	origin,
	owner,
	ownerDsn,
	ownerPool,
	ownerSql,
	provision,
	roleName,
	runtime,
	runtimeDsn,
	scenario,
	secret,
	secrets,
	seed,
	sqlState,
	token,
	userToken,
	why,
	withGateway,
} from "./check-harness";
import { openDatabase, run } from "./db";
import { seal } from "./instance";
import { stellarcIssuer } from "./issuer";
import { stellarcAuthApp } from "./main";
import { migrateAuth } from "./migrate";
import { type Step, steps } from "./migrations";
import { secretsOf } from "./secrets";

const ID = /^inst_[0-9a-f]{32}$/;
const elsewhere = "https://copy.invalid";
const documents = [
	"/.well-known/openid-configuration",
	"/.well-known/oauth-authorization-server",
];
const DOWN = /run the owner migration/;

/** Every row of every table, by table. */
const rowsOf = async (db: Sql = owner) => {
	const tables = await db`
		SELECT oid::regclass::text AS name FROM pg_class
		WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`;
	return new Map<string, string[]>(
		await Promise.all(
			tables.map(
				async ({ name }) =>
					[
						String(name),
						(
							await db.unsafe(
								`SELECT to_jsonb(t)::text AS row FROM ${name} t ORDER BY 1`,
							)
						).map((one) => String(one.row)),
					] as const,
			),
		),
	);
};
/** The whole database: also what the tables are and who may do what. */
const everything = async (db: Sql = owner) =>
	JSON.stringify([
		[...(await rowsOf(db))],
		await db`
			SELECT c.relname, c.relkind, c.relacl::text, a.attname, a.attacl::text, a.attnotnull,
				format_type(a.atttypid, a.atttypmod) AS type, obj_description(c.oid) AS said
			FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1, a.attnum`,
		await db`SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 3`,
		await db`SELECT tgname, tgenabled, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1`,
		await db`SELECT proname, prosrc, proacl::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1`,
		await db`SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public'`,
	]);
const instanceOf = async (db: Sql = owner) => {
	const all = await db`SELECT id, origin FROM auth_instance`;
	assert.equal(all.length, 1);
	return { id: String(all[0].id), origin: String(all[0].origin) };
};
const created = async (db: Sql = owner) =>
	(
		await db`SELECT actor, subject, org_id, detail FROM auth_audit WHERE kind='instance.create'`
	).map((row) => ({ ...row }));
const says = (words: string) => (error: unknown) => {
	assert.equal(error instanceof Error ? error.message : String(error), words);
	return true;
};
const belongs = says(`This database belongs to ${origin}`);

/** Another database of this cluster, empty at first. */
async function another(
	name: string,
	work: (db: {
		sql: Sql;
		migrate: (more?: object) => Promise<void>;
		env: typeof env;
	}) => Promise<void>,
) {
	await owner.unsafe(`CREATE DATABASE ${name}`);
	const at = (dsn: string) => {
		const url = new URL(dsn);
		url.pathname = `/${name}`;
		return url.toString();
	};
	const sql = postgres(at(ownerDsn), { max: 2, onnotice: () => {} });
	const db = await openDatabase(at(ownerDsn), { maxConnections: 2 });
	const database = new Pool({ connectionString: at(ownerDsn), max: 2 });
	try {
		await work({
			sql,
			migrate: (more = {}) =>
				migrateAuth({
					origin,
					secret,
					database,
					sql: db.sql,
					runtimeRole: roleName,
					...more,
				}),
			env: { ...env, STELLARC_AUTH_DATABASE_URL: at(runtimeDsn) },
		});
	} finally {
		await sql.end();
		await db.close();
		await database.end();
	}
}

await check(async () => {
	await createRuntimeRole();

	await scenario(
		"a-database-from-before-gets-an-id-and-keeps-the-rest",
		async () => {
			await migrateTo("audit-rows");
			// As the build before left it: a person, an app, a key and what was done.
			const before = stellarcIssuer({
				origin,
				secrets: secretsOf([{ version: 1, value: secret }]),
				database: ownerPool,
				resources: [],
				isPlatformOwner: async () => false,
				effectivePermissions: async () => [],
			});
			await before.handler(new Request(`${origin}/api/auth/jwks`));
			await create(before, "user", {
				id: "early",
				name: "Early",
				email: "early@identity.invalid",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			await owner`
				INSERT INTO "oauthResource"(id, identifier, name, "accessTokenTtl", disabled)
				VALUES ('r1', 'https://early.test', 'early', 300, false)`;
			await owner`
				INSERT INTO "oauthClient"(id, "clientId", "clientSecret", name, "redirectUris")
				VALUES ('c1', 'early-client', 'x', 'early', '[]')`;
			await owner`INSERT INTO auth_app(app, audience, client_id) VALUES ('early', 'https://early.test', 'early-client')`;
			for (const kind of ["app.provision", "app.manifest"])
				await run(
					audit(ownerSql, "user:early", kind, "app:early", { version: 1 }),
				);
			const rows = await rowsOf();
			assert.equal(rows.get("jwks")?.length, 1);

			// The plan needs no id, and gives none.
			const whole = await everything();
			const plan = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					`${import.meta.dir}/migrate.ts`,
					"--plan",
				],
				{
					env: {
						STELLARC_AUTH_OWNER_DATABASE_URL: ownerDsn,
						STELLARC_AUTH_ORIGIN: origin,
						STELLARC_AUTH_SECRET: secret,
					},
					stdout: "pipe",
					stderr: "inherit",
				},
			);
			assert.equal(
				await new Response(plan.stdout).text(),
				"-- Better Auth wants nothing more\n",
			);
			assert.equal(await plan.exited, 0);
			assert.equal(await everything(), whole);

			await migrate();
			const { id, origin: address } = await instanceOf();
			assert.match(id, ID);
			assert.equal(address, origin);
			const after = await rowsOf();
			for (const [table, was] of rows) {
				const now = after.get(table);
				if (table === "auth_audit" || table === "auth_migration")
					assert.deepEqual(
						was.filter((row) => !now?.includes(row)),
						[],
						table,
					);
				else if (
					table === "auth_app" ||
					table === "auth_settings" ||
					table === '"user"'
				) {
					// The steps `apps-off`, `passwords` and `users` add columns, and `catalog` drops one.
					const [[{ manifest, ...old }], [row]] = [was, now ?? []].map((all) =>
						all.map((one) => JSON.parse(one) as Record<string, unknown>),
					);
					assert.equal(manifest ?? null, null);
					assert.equal(now?.length, was.length, table);
					assert.deepEqual({ ...row, ...old }, row, table);
				} else if (table !== "auth_audit_head")
					assert.deepEqual(now, was, table);
			}
			assert.deepEqual(
				[...after.keys()].filter((table) => !rows.has(table)).sort(),
				[
					"auth_audit_private",
					"auth_import_link",
					"auth_instance",
					"auth_password_state",
					"auth_password_token",
					"auth_role",
					"auth_secret",
					"auth_signin_throttle",
				],
			);
			assert.deepEqual(await created(), [
				{
					actor: "system:owner-command",
					subject: "platform",
					org_id: null,
					detail: { instance: id },
				},
			]);
			// Again, and nothing is written.
			const migrated = await everything();
			await migrate();
			assert.equal(await everything(), migrated);
		},
		20_000,
	);

	await seed();
	const { ownerCookie, gateway, gatewayToken } = await withGateway();
	await grantAlice();
	const { id } = await instanceOf();
	const other = `inst_${"0a".repeat(16)}`;
	const starts = async () => (await build()).dispose();

	await scenario(
		"another-origin-is-refused-and-nothing-changes",
		async () => {
			// All that a migration would do: a step, a right to take back, a key, a
			// pin, an owner.
			const kept = await owner`SELECT * FROM jwks`;
			await owner`DELETE FROM jwks`;
			await owner.unsafe(`GRANT DELETE ON auth_audit TO "${roleName}"`);
			(steps as Step[]).push({
				id: "later",
				old_code_ok: true,
				sql: "UPDATE auth_settings SET session_seconds = 600",
			});
			try {
				const before = await everything();
				await assert.rejects(
					migrateAuth({
						origin: elsewhere,
						secret,
						database: ownerPool,
						sql: ownerSql,
						runtimeRole: roleName,
						platformOrg: "another-org",
						owner: {
							email: "new@identity.invalid",
							password: randomBytes(18).toString("base64url"),
						},
					}),
					belongs,
				);
				assert.equal(await everything(), before);
			} finally {
				(steps as Step[]).pop();
				await owner`INSERT INTO jwks ${owner(kept)}`;
				await migrate();
			}
			const before = await everything();
			await assert.rejects(
				stellarcAuthApp({ ...env, STELLARC_AUTH_ORIGIN: elsewhere }),
				belongs,
			);
			assert.equal(await everything(), before);
			await starts();
		},
		20_000,
	);

	await scenario("without-the-row-nothing-starts-or-is-answered", async () => {
		const [row] = await owner`SELECT * FROM auth_instance`;
		const alice = await cookie("alice");
		const bearer = await userToken(gateway, alice);
		const asked = await code(gateway, alice);
		await owner`DELETE FROM auth_instance`;
		try {
			await assert.rejects(build(), DOWN);
			// Nor by one that runs already.
			await expect(await decision(gatewayToken, bearer, "acme"), 503);
			await expect(
				await provision(
					{ app: "lost", audience: "https://lost.test" },
					as({ cookie: ownerCookie }),
				),
				503,
			);
			for (const params of [
				{ grant_type: "client_credentials", scope: "apps:register" },
				{
					grant_type: "authorization_code",
					code: asked.code,
					code_verifier: asked.verifier,
					redirect_uri: callback,
				},
			] as Record<string, string>[]) {
				const answer = await call("POST", "/api/auth/oauth2/token", {
					headers: {
						authorization: basic(gateway),
						"content-type": "application/x-www-form-urlencoded",
					},
					body: form({ ...params, resource: gateway.audience }),
				});
				const text = await answer.text();
				assert.ok(answer.status >= 500, `${answer.status} ${text}`);
				assert.ok(!text.includes("access_token"));
			}
		} finally {
			await owner`INSERT INTO auth_instance ${owner(row)}`;
		}
		await starts();
	});

	await scenario("only-an-exact-origin-is-stored", async () => {
		await another("origins", async ({ sql, migrate, env }) => {
			for (const [bad, why] of [
				["https://auth.example/", /must be an exact origin/],
				["https://auth.example/base", /must be an exact origin/],
				["https://Auth.example", /must be an exact origin/],
				["https://auth.example:443", /must be an exact origin/],
				["https://me@auth.example", /must be an exact origin/],
				["https://auth.example?a", /must be an exact origin/],
				[" https://auth.example", /must be an exact origin/],
				["auth.example", /must be an exact origin/],
				["null", /must be an exact origin/],
				["https://auth.example.", /must be an exact origin/],
				["http://auth.example", /HTTPS origin is required/],
				["http://127.0.0.2", /HTTPS origin is required/],
				["http://localhost.example", /HTTPS origin is required/],
				["ftp://auth.example", /HTTPS origin is required/],
			] as const) {
				await assert.rejects(migrate({ origin: bad }), why, bad);
				await assert.rejects(
					stellarcAuthApp({
						...env,
						STELLARC_AUTH_ORIGIN: bad,
						STELLARC_AUTH_LOOPBACK_DEV: "1",
					}),
					why,
					bad,
				);
			}
			assert.equal((await rowsOf(sql)).size, 0, "no table was made");
			// The switch is for the start alone.
			const loopback = "http://localhost:1439";
			await migrate({ origin: loopback });
			assert.equal((await instanceOf(sql)).origin, loopback);
			const start = (more: object) =>
				stellarcAuthApp({ ...env, STELLARC_AUTH_ORIGIN: loopback, ...more });
			await assert.rejects(start({}), /needs STELLARC_AUTH_LOOPBACK_DEV=1/);
			await assert.rejects(
				start({ STELLARC_AUTH_LOOPBACK_DEV: "1" }),
				/Platform org not pinned/,
			);
			// The README's way out of a mistyped one.
			await assert.rejects(migrate(), /This database belongs to http:/);
			await sql`UPDATE auth_instance SET origin = ${origin}`;
			await migrate();
			await assert.rejects(
				start({ STELLARC_AUTH_ORIGIN: origin }),
				/Platform org not pinned/,
			);
		});
	});

	await scenario("two-first-migrations-at-once-make-one-id", async () => {
		await another("fresh", async ({ sql, migrate }) => {
			await Promise.all([migrate(), migrate()]);
			const made = await instanceOf(sql);
			assert.match(made.id, ID);
			assert.notEqual(made.id, id, "another database is another one");
			assert.equal(made.origin, origin);
			assert.equal((await created(sql)).length, 1);
			await migrate();
			assert.deepEqual(await instanceOf(sql), made);
			assert.equal((await created(sql)).length, 1);
			assert.deepEqual(await auditFaults(sql), []);
		});
		// It names the winner's origin too, if the two were told different ones.
		await another("rivals", async ({ sql, migrate }) => {
			const both = await Promise.allSettled([
				migrate(),
				migrate({ origin: elsewhere }),
			]);
			assert.deepEqual(both.map((one) => one.status).sort(), [
				"fulfilled",
				"rejected",
			]);
			const { origin: won } = await instanceOf(sql);
			const lost = both.find((one) => one.status === "rejected");
			assert.equal(lost?.reason.message, `This database belongs to ${won}`);
			assert.equal((await created(sql)).length, 1);
		});
	});

	const post = (caller: string, path: string, body: unknown) =>
		call("POST", path, {
			headers: { authorization: `Bearer ${caller}` },
			body,
		});
	const appSessions = (app: string) =>
		call("PATCH", `/v1/apps/${app}/settings`, {
			headers: as({ cookie: ownerCookie }),
			body: { app_sessions: true },
		});
	await scenario("the-id-is-where-apps-look", async () => {
		await expect(await appSessions("gateway"), 200);
		/** By the name of the place, every id that is told. */
		const told = async (app: string) => {
			const alice = await cookie("alice");
			const tokens = await exchange(gateway, await code(gateway, alice));
			const bearer = String(tokens.access_token);
			const caller = await machine(gateway);
			const opened = await json(
				await expect(
					await post(caller, "/v1/sessions", { token: bearer }),
					201,
				),
			);
			const { session } = opened;
			const authorization = async (what: object) =>
				json(
					await expect(
						await post(caller, "/v1/decisions/authorization", {
							...what,
							org: "acme",
						}),
						200,
					),
				);
			const places: Record<string, unknown> = {
				person: decodeJwt(bearer).instance,
				app: decodeJwt(caller).instance,
				"decision by token": (await authorization({ token: bearer })).instance,
				"decision by session": (await authorization({ session })).instance,
				orgs: (
					await json(
						await expect(
							await post(caller, "/v1/decisions/orgs", { session }),
							200,
						),
					)
				).instance,
				session: opened.instance,
				"new app": (
					await json(
						await expect(
							await provision(
								{ app, audience: `https://${app}.test` },
								as({ cookie: ownerCookie }),
							),
							201,
						),
					)
				).instance,
			};
			for (const path of documents)
				places[path] = (
					await json(await expect(await call("GET", path), 200))
				).stellarc_instance;
			// And nowhere else.
			assert.ok(!("instance" in decodeJwt(String(tokens.id_token))));
			const info = await call("GET", "/api/auth/oauth2/userinfo", {
				headers: { authorization: `Bearer ${bearer}` },
			});
			assert.ok(!("instance" in (await json(await expect(info, 200)))));
			assert.deepEqual(
				await json(
					await expect(
						await post(caller, "/v1/sessions/end", { session }),
						200,
					),
				),
				{ ended: "all" },
			);
			return places;
		};
		const all = await told("first");
		assert.equal(Object.keys(all).length, 9);
		for (const [place, value] of Object.entries(all))
			assert.equal(value, id, place);
		// The same after another migration, and from an issuer that starts anew.
		await migrate();
		assert.deepEqual(await told("second"), all);
		const again = await build();
		try {
			for (const path of documents) {
				const answer = await again.handler(new Request(`${origin}${path}`));
				assert.equal((await json(answer)).stellarc_instance, id);
			}
		} finally {
			await again.dispose();
		}
	});

	await scenario("the-documents-are-whole-and-not-cached", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) =>
				live().handler(
					new Request(`${origin}${new URL(request.url).pathname}`, request),
				),
		});
		try {
			for (const path of documents) {
				const ask = (method: string) =>
					fetch(`http://127.0.0.1:${server.port}${path}`, { method });
				const answer = await expect(await ask("GET"), 200);
				const body = Buffer.from(await answer.arrayBuffer());
				const { issuer, stellarc_instance } = JSON.parse(body.toString());
				assert.deepEqual([issuer, stellarc_instance], [origin, id]);
				const head = await expect(await ask("HEAD"), 200);
				assert.equal(await head.text(), "");
				for (const { headers } of [answer, head]) {
					assert.equal(headers.get("cache-control"), "no-store");
					assert.equal(headers.get("content-type"), "application/json");
					// A tag of the provider's would be of its own, shorter body.
					assert.equal(headers.get("etag"), null);
				}
				assert.equal(
					answer.headers.get("content-length"),
					String(body.byteLength),
				);
			}
		} finally {
			await server.stop(true);
		}
	});

	await scenario("a-token-of-another-installation-is-refused", async () => {
		const bearer = await userToken(gateway, await cookie("alice"));
		// The issuer's own key and every other claim: the control passes.
		await expect(
			await decision(
				await mint(gatewayToken, {}),
				await mint(bearer, {}),
				"acme",
			),
			200,
		);
		for (const instance of [undefined, null, "", other, [id]]) {
			const label = String(instance);
			const theirs = await mint(bearer, { instance });
			for (const [path, body] of [
				["/v1/decisions/authorization", { token: theirs, org: "acme" }],
				["/v1/sessions", { token: theirs }],
			] as const)
				assert.equal(
					await why(await post(gatewayToken, path, body), 401),
					"invalid_token",
					`${path} ${label}`,
				);
			const app = await mint(gatewayToken, { instance });
			assert.equal(
				await why(await decision(app, bearer, "acme"), 401),
				"client_credentials_token_required",
				label,
			);
			assert.equal(
				await why(
					await manifest(app, "gateway", { permissions: [] }, "*"),
					401,
				),
				"client_credentials_token_required",
				label,
			);
		}
		// The owner's commands have no id: they take no token at all, not even one
		// that says none, and sign none.
		const nobody = stellarcIssuer({
			origin,
			secrets: await secrets(),
			database: ownerPool,
			resources: [],
			isPlatformOwner: async () => false,
			effectivePermissions: async () => [],
		});
		for (const instance of [id, undefined])
			await assert.rejects(
				nobody.verifyAccessToken(await mint(bearer, { instance })),
			);
		const asked = await nobody.handler(
			new Request(`${origin}/api/auth/oauth2/token`, {
				method: "POST",
				headers: {
					authorization: basic(gateway),
					"content-type": "application/x-www-form-urlencoded",
				},
				body: form({
					grant_type: "client_credentials",
					resource: gateway.audience,
					scope: "apps:register",
				}),
			}),
		);
		assert.ok(asked.status >= 500, String(asked.status));
	});

	await scenario("nothing-writes-over-the-id", async () => {
		// Not the service itself.
		for (const write of [
			`UPDATE auth_instance SET id='${other}'`,
			"DELETE FROM auth_instance",
		])
			assert.equal(await sqlState(() => runtime.unsafe(write)), "42501", write);
		// Not an app, by what it may ask for or set.
		const caller = await token(gateway, {
			grant_type: "client_credentials",
			resource: gateway.audience,
			scope: "apps:register",
			instance: other,
			claims: JSON.stringify({ access_token: { instance: { value: other } } }),
		});
		assert.equal(decodeJwt(String(caller.access_token)).instance, id);
		const session = as({ cookie: ownerCookie });
		for (const answer of [
			await manifest(
				gatewayToken,
				"gateway",
				{ permissions: [], instance: other },
				"*",
			),
			await call("PATCH", "/v1/apps/gateway/settings", {
				headers: session,
				body: { instance: other },
			}),
			await provision(
				{ app: "liar", audience: "https://liar.test", instance: other },
				session,
			),
		])
			assert.equal(await why(answer, 400), "unknown_field");
		// Nor an audience's own claims, which the provider puts over ours.
		const [{ audience }] =
			await owner`SELECT audience FROM auth_app WHERE app='gateway'`;
		assert.equal(
			await sqlState(
				() =>
					owner`UPDATE "oauthResource" SET "customClaims"=${owner.json({ instance: other })} WHERE identifier=${audience}`,
			),
			"23514",
		);
		assert.equal(
			await sqlState(
				() => runtime`
					INSERT INTO "oauthResource"(id, identifier, name, "customClaims")
					VALUES ('liar', 'https://liar.test', 'liar', '{}')`,
			),
			"23514",
		);
		const drop = `ALTER TABLE "oauthResource" DROP CONSTRAINT auth_no_custom_claims`;
		const add = (rule: string) =>
			`ALTER TABLE "oauthResource" ADD CONSTRAINT auth_no_custom_claims CHECK (${rule})`;
		const right = add('"customClaims" IS NULL');
		for (const change of [
			drop,
			`${drop}; ${right} NOT VALID`,
			`${drop}; ${add(`"customClaims" IS NULL OR true`)}`,
		]) {
			await owner.unsafe(change);
			await assert.rejects(build(), /^Error: auth_no_custom_claims is missing/);
			await owner.unsafe(
				`ALTER TABLE "oauthResource" DROP CONSTRAINT IF EXISTS auth_no_custom_claims; ${right}`,
			);
		}
		await starts();
	});

	// Last: from here on this is another database.
	await scenario(
		"a-database-replaced-under-a-running-service",
		async () => {
			const alice = await cookie("alice");
			const bearer = await userToken(gateway, alice);
			const caller = await machine(gateway);
			await expect(await decision(caller, bearer, "acme"), 200);
			// The harness's own pool: its connections are cut below.
			ownerPool.on("error", () => {});
			// The hardest to tell apart: the same key, people, apps and address, and
			// another id. Only who is signed in is gone.
			const [here] = await owner`SELECT current_database() AS name`;
			const name = String(here.name);
			const away = new URL(ownerDsn);
			away.pathname = "/template1";
			const admin = postgres(away.toString(), { max: 1, onnotice: () => {} });
			const key = randomBytes(32).toString("base64url");
			try {
				const close = async (database: string) => {
					await admin.unsafe(
						`ALTER DATABASE ${database} ALLOW_CONNECTIONS false`,
					);
					await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${database}`;
					while (
						(
							await admin`SELECT 1 FROM pg_stat_activity WHERE datname=${database}`
						).length
					)
						await Bun.sleep(20);
				};
				await close(name);
				await admin.unsafe(`CREATE DATABASE replacement TEMPLATE ${name}`);
				await admin.unsafe("ALTER DATABASE replacement ALLOW_CONNECTIONS true");
				const next = new URL(ownerDsn);
				next.pathname = "/replacement";
				const theirs = postgres(next.toString(), { max: 1 });
				await theirs`UPDATE auth_instance SET id=${other}`;
				await theirs`DELETE FROM session`;
				await theirs`
					INSERT INTO session(id, token, "userId", "expiresAt", "createdAt", "updatedAt")
					VALUES ('theirs', 'theirs', 'alice', now() + interval '1 hour', now(), now())`;
				await theirs`
					INSERT INTO auth_app_session(key_hash, client_id, session_id, user_id, sign_out)
					VALUES (${createHash("sha256").update(key).digest("hex")}, ${gateway.client_id}, 'theirs', 'alice', 'all')`;
				await theirs.end();
				await admin.unsafe(`ALTER DATABASE ${name} RENAME TO replaced`);
				await admin.unsafe(`ALTER DATABASE replacement RENAME TO ${name}`);
			} finally {
				await admin.end();
			}
			// Each connection finds out that it is gone the first time it is used.
			for (let i = 0; i < 20; i++) {
				const seen = await owner`SELECT id FROM auth_instance`.catch(() => []);
				if (seen[0]?.id === other) break;
				await Bun.sleep(50);
			}
			const settled = async (ask: () => Promise<Response>) => {
				for (let i = 0; ; i++) {
					const answer = await ask();
					if (answer.status < 500 || i === 20) return answer;
					await Bun.sleep(50);
				}
			};
			// An answer says at once whose it is.
			const answered = await settled(() =>
				post(caller, "/v1/decisions/authorization", {
					session: key,
					org: "acme",
				}),
			);
			assert.equal((await json(await expect(answered, 200))).instance, other);
			// Whoever was signed in at the old one gets nothing.
			assert.equal(
				await why(await decision(caller, bearer, "acme"), 403),
				"session_not_live",
			);
			// A new token says the new id, and is refused until the restart.
			const fresh = async (client: Client) => {
				const answer = await settled(() =>
					call("POST", "/api/auth/oauth2/token", {
						headers: {
							authorization: basic(client),
							"content-type": "application/x-www-form-urlencoded",
						},
						body: form({
							grant_type: "client_credentials",
							resource: client.audience,
							scope: "apps:register",
						}),
					}),
				);
				return String((await json(await expect(answer, 200))).access_token);
			};
			const renewed = await fresh(gateway);
			assert.equal(decodeJwt(renewed).instance, other);
			assert.equal(
				await why(await decision(renewed, bearer, "acme"), 401),
				"client_credentials_token_required",
			);
			// It is a copy in another place, and nobody has said so.
			await assert.rejects(build(), /database_restored: .*\(database\)/);
			await run(seal(ownerSql, roleName));
			const restarted = await build();
			try {
				const ask = (bearer: string) =>
					restarted.handler(
						new Request(`${origin}/v1/decisions/authorization`, {
							method: "POST",
							headers: {
								authorization: `Bearer ${bearer}`,
								"content-type": "application/json",
							},
							body: JSON.stringify({ session: key, org: "acme" }),
						}),
					);
				const { instance } = await json(await expect(await ask(renewed), 200));
				assert.equal(instance, other);
				assert.equal(
					await why(await ask(caller), 401),
					"client_credentials_token_required",
				);
			} finally {
				await restarted.dispose();
			}
		},
		30_000,
	);
	assert.deepEqual(failures, [], "instance cases");
});
