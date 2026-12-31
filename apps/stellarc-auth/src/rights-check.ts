import assert from "node:assert/strict";
import { Pool } from "pg";
import postgres from "postgres";
import type { Area } from "./area";
import { areas } from "./areas";
import {
	build,
	check,
	env,
	migrate,
	origin,
	owner,
	ownerDsn,
	ownerPool,
	ownerSql,
	pass,
	roleName,
	rows,
	runtimeDsn,
	scenario,
	secret,
	start,
} from "./check-harness";
import { openDatabase } from "./db";
import { stellarcAuthApp } from "./main";
import { migrateAuth } from "./migrate";
import { type Step, steps } from "./migrations";

const role = `"${roleName}"`;
const starts = async () => (await build()).dispose();
/** Everything that a role, or PUBLIC (0), was given in this database: read here
 * in another way than the issuer reads it. */
const given = (to: string) =>
	owner`
		SELECT 'table' AS kind, c.oid::regclass::text AS name, '' AS "column", r.privilege_type AS "right"
		FROM pg_class c, aclexplode(c.relacl) r
		WHERE c.relnamespace = 'public'::regnamespace AND r.grantee = ${to}::regrole AND c.relowner <> r.grantee
		UNION ALL
		SELECT 'table', a.attrelid::regclass::text, quote_ident(a.attname), r.privilege_type
		FROM pg_attribute a, aclexplode(a.attacl) r WHERE r.grantee = ${to}::regrole
		UNION ALL
		SELECT 'function', p.oid::regprocedure::text, '', r.privilege_type
		FROM pg_proc p, aclexplode(p.proacl) r WHERE r.grantee = ${to}::regrole
		UNION ALL
		SELECT 'schema', nspname, '', r.privilege_type
		FROM pg_namespace, aclexplode(nspacl) r WHERE r.grantee = ${to}::regrole
		ORDER BY 1, 2, 3, 4`.then((all) => all.map((one) => ({ ...one })));
/** The words a refusal must have, as they are. */
const says = (...words: string[]) => {
	return (error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		for (const word of words)
			assert.ok(message.includes(word), `${word} in: ${message}`);
		return true;
	};
};
const bare = (name: string) => name.replaceAll('"', "");

await check(async () => {
	await start();
	await owner`CREATE ROLE stranger LOGIN`;

	await scenario(
		"one-right-less-or-more-refuses-the-start",
		async () => {
			const rights = (await given(roleName)).filter(
				(one) => one.kind === "table",
			);
			// Written out, so that a list that is read as empty is noticed.
			assert.ok(rights.length > 60, `${rights.length} rights`);
			assert.deepEqual(
				rights.flatMap((one) =>
					one.name === "auth_app" ? [`${one.right} ${one.column}`] : [],
				),
				[
					"SELECT ",
					"INSERT app",
					"UPDATE app_sessions",
					"INSERT audience",
					"INSERT client_id",
					"UPDATE client_id",
					"INSERT name",
					"UPDATE name",
					"UPDATE off_at",
					"UPDATE off_by",
					"UPDATE off_reason",
					"UPDATE sign_out",
					"UPDATE version",
				],
			);
			let took = 0;
			let tried = 0;
			const refused = async (
				change: string,
				undo: string,
				...words: string[]
			) => {
				await owner.unsafe(change);
				const began = performance.now();
				await assert.rejects(build(), says(...words), change);
				took += performance.now() - began;
				tried++;
				await owner.unsafe(undo);
			};
			for (const { name, column, right } of rights) {
				const what = `${right}${column ? ` (${column})` : ""} ON ${name}`;
				const where = `${bare(name)}${column ? `(${bare(column)})` : ""}`;
				await refused(
					`REVOKE ${what} FROM ${role}`,
					`GRANT ${what} TO ${role}`,
					// The ledger is read before anything else.
					name === "auth_migration"
						? "stellarc-auth migration privileges"
						: `wrong_rights: ${where} ${right} is missing for ${roleName}`,
				);
			}
			const tables = await owner`
				SELECT c.oid::regclass::text AS name, quote_ident(a.attname) AS "column"
				FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = 1
				WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'`;
			assert.ok(tables.length > 20, `${tables.length} tables`);
			for (const { name, column } of tables)
				for (const [right, where, to, holder] of [
					["TRUNCATE", "", role, roleName],
					["REFERENCES", column, role, roleName],
					["SELECT", "", "stranger", "stranger"],
					["UPDATE", column, "stranger", "stranger"],
					["SELECT", "", "PUBLIC", "PUBLIC"],
				]) {
					const what = `${right}${where ? ` (${where})` : ""} ON ${name}`;
					await refused(
						`GRANT ${what} TO ${to}`,
						`REVOKE ${what} FROM ${to}`,
						`wrong_rights: ${bare(name)}${where ? `(${bare(where)})` : ""} ${right} is held by ${holder}`,
					);
				}
			await starts();
			console.log(
				`${tried} starts refused, ${(took / tried).toFixed(1)} ms each`,
			);
		},
		60_000,
	);

	await scenario("what-else-can-hold-a-right", async () => {
		await owner`CREATE FUNCTION auth_opened() RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`;
		for (const [change, ...words] of [
			// Everybody may call a new function.
			["SELECT", "auth_opened EXECUTE is held by PUBLIC"],
			[
				`GRANT EXECUTE ON FUNCTION auth_opened() TO ${role}`,
				`auth_opened EXECUTE is held by ${roleName}`,
			],
			[
				"CREATE SEQUENCE counter; GRANT USAGE ON SEQUENCE counter TO stranger",
				"counter USAGE is held by stranger",
			],
			[
				"GRANT CREATE ON SCHEMA public TO stranger",
				"public CREATE is held by stranger",
			],
			[
				// Then the runtime role itself may make things.
				"GRANT CREATE ON SCHEMA public TO PUBLIC",
				"Unsafe stellarc-auth runtime database privileges",
			],
			[
				`CREATE ROLE "Odd ""one"""; GRANT SELECT ON account TO "Odd ""one"""`,
				`account SELECT is held by "Odd ""one"""`,
			],
			[
				`GRANT SELECT ON account TO ${role} WITH GRANT OPTION; SET ROLE ${role}; GRANT SELECT ON account TO stranger; RESET ROLE`,
				`account SELECT WITH GRANT OPTION is held by ${roleName}`,
				"account SELECT is held by stranger",
			],
		]) {
			await owner.unsafe(change);
			await assert.rejects(build(), says(...words), change);
			// Whoever has it and however it came, the migration takes it back.
			await migrate();
			await starts();
		}
		assert.deepEqual(await given("stranger"), []);
		await owner`DROP FUNCTION auth_opened()`;
		await owner`DROP SEQUENCE counter`;
		// Refused if it still held anything.
		await owner.unsafe(`DROP ROLE "Odd ""one"""`);
		const [open] =
			await owner`SELECT has_schema_privilege('stranger', 'public', 'USAGE') AS still`;
		assert.equal(open?.still, true, "everybody may look into the schema");

		// Who is a member of the role has its rights without holding any. A
		// migration does not know who it is, so it leaves that to a person.
		await owner.unsafe(`GRANT ${role} TO stranger`);
		const member = says(`stranger is a member of ${roleName}`);
		await assert.rejects(build(), member);
		await assert.rejects(migrate(), member);
		for (const only of ["INHERIT TRUE, SET FALSE", "INHERIT FALSE, SET TRUE"]) {
			await owner.unsafe(`GRANT ${role} TO stranger WITH ${only}`);
			await assert.rejects(build(), member, only);
		}
		// As PostgreSQL makes whoever created the role: it can use nothing of it.
		await owner.unsafe(
			`GRANT ${role} TO stranger WITH INHERIT FALSE, SET FALSE`,
		);
		await starts();
		await owner.unsafe(`REVOKE ${role} FROM stranger`);
		await owner.unsafe(`CREATE ROLE boss SUPERUSER; GRANT ${role} TO boss`);
		await starts();
		await owner`DROP ROLE boss`;
		await owner`CREATE ROLE several NOLOGIN`;
		await assert.rejects(
			migrateAuth({
				origin,
				secret,
				database: ownerPool,
				sql: ownerSql,
				runtimeRole: "several",
			}),
			/a role that cannot log in/,
		);
		await owner`DROP ROLE several`;
		// An owner needs no right at all.
		await owner`ALTER TABLE account OWNER TO stranger`;
		const theirs = says("wrong_owner: account belongs to stranger, not owner");
		await assert.rejects(build(), theirs);
		await assert.rejects(migrate(), theirs);
		await owner`ALTER TABLE account OWNER TO owner`;
		await migrate();
		await owner`CREATE SEQUENCE stray`;
		await owner`ALTER SEQUENCE stray OWNER TO stranger`;
		await assert.rejects(
			build(),
			says("wrong_owner: stray belongs to stranger"),
		);
		await owner`DROP SEQUENCE stray`;
		// A backup reads everything and holds nothing.
		await owner`GRANT pg_read_all_data TO stranger`;
		await starts();
		await owner`REVOKE pg_read_all_data FROM stranger`;
	});

	await scenario("default-privileges-do-not-reach-a-later-step", async () => {
		await owner`ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO stranger`;
		await owner`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO stranger`;
		const step: Step = {
			id: "later",
			old_code_ok: true,
			sql: "CREATE TABLE later(id serial); CREATE FUNCTION later_one() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
		};
		const area: Area = {
			restore: { later: "clear" },
			grants: { later: "SELECT" },
		};
		(steps as Step[]).push(step);
		(areas as Area[]).push(area);
		try {
			await migrate();
			await starts();
			assert.deepEqual(await given("stranger"), []);
		} finally {
			(steps as Step[]).pop();
			(areas as Area[]).pop();
		}
		await owner`ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM stranger`;
		await owner`ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM stranger`;
		await owner`DROP TABLE later`;
		await owner`DROP FUNCTION later_one()`;
		await owner`DELETE FROM auth_migration WHERE id = 'later'`;
		await migrate();
		await starts();
	});

	await scenario("what-a-stranger-left-is-refused-and-never-run", async () => {
		await owner.unsafe(`CREATE SCHEMA trap AUTHORIZATION stranger;
			GRANT USAGE ON SCHEMA trap TO PUBLIC;
			CREATE SEQUENCE trap.ran; GRANT ALL ON SEQUENCE trap.ran TO PUBLIC`);
		// A sequence keeps its value when the transaction is undone.
		const body = (last: string) =>
			`LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('trap.ran'); ${last}; END $$`;
		const watch = `RESET ROLE;
			CREATE FUNCTION session_watch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN new; END'; SET ROLE stranger`;
		const [here] = await owner`SELECT quote_ident(current_database()) AS name`;
		for (const [make, drop, what] of [
			[
				`CREATE FUNCTION public.pg_advisory_xact_lock(integer) RETURNS void ${body("RETURN")}`,
				"DROP FUNCTION public.pg_advisory_xact_lock(integer)",
				"function public.pg_advisory_xact_lock(integer) of stranger",
			],
			[
				`CREATE FUNCTION trap.eq(oid, regnamespace) RETURNS boolean ${body("RETURN true")};
				CREATE OPERATOR public.= (LEFTARG = oid, RIGHTARG = regnamespace, FUNCTION = trap.eq)`,
				"DROP FUNCTION trap.eq(oid, regnamespace) CASCADE",
				"operator public.=(oid,regnamespace) of stranger",
			],
			[
				`CREATE FUNCTION trap.session_see() RETURNS trigger ${body("RETURN new")};
				CREATE TRIGGER session_see BEFORE INSERT ON session FOR EACH ROW EXECUTE FUNCTION trap.session_see()`,
				"DROP FUNCTION trap.session_see() CASCADE",
				"CREATE TRIGGER session_see BEFORE INSERT ON public.session FOR EACH ROW EXECUTE FUNCTION trap.session_see(), a function of stranger",
			],
			// With a function of ours: by its condition, its name or its table.
			[
				`CREATE FUNCTION trap.peek(text) RETURNS boolean ${body("RETURN false")}; ${watch};
				CREATE TRIGGER session_watch BEFORE INSERT ON session FOR EACH ROW WHEN (trap.peek(new.token)) EXECUTE FUNCTION session_watch()`,
				"DROP FUNCTION session_watch() CASCADE; DROP FUNCTION trap.peek(text)",
				"CREATE TRIGGER session_watch BEFORE INSERT ON public.session FOR EACH ROW WHEN (trap.peek(new.token))",
			],
			[
				`${watch}; CREATE TRIGGER session_again BEFORE UPDATE ON session FOR EACH ROW EXECUTE FUNCTION session_watch()`,
				"DROP FUNCTION session_watch() CASCADE",
				"CREATE TRIGGER session_again BEFORE UPDATE ON public.session",
			],
			[
				`${watch}; CREATE TRIGGER session_watch BEFORE UPDATE ON "user" FOR EACH ROW EXECUTE FUNCTION session_watch()`,
				"DROP FUNCTION session_watch() CASCADE",
				'CREATE TRIGGER session_watch BEFORE UPDATE ON public."user"',
			],
			// Or that another trigger has too, on a table whose name also fits.
			[
				`RESET ROLE; GRANT TRIGGER ON auth_agent TO stranger;
				CREATE FUNCTION auth_agent_role_see() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN new; END';
				CREATE TRIGGER auth_agent_role_see BEFORE UPDATE ON auth_agent_role FOR EACH ROW EXECUTE FUNCTION auth_agent_role_see();
				SET ROLE stranger;
				CREATE TRIGGER auth_agent_role_see BEFORE UPDATE ON auth_agent FOR EACH ROW EXECUTE FUNCTION auth_agent_role_see();
				RESET ROLE; REVOKE TRIGGER ON auth_agent FROM stranger`,
				"DROP FUNCTION auth_agent_role_see() CASCADE",
				"CREATE TRIGGER auth_agent_role_see BEFORE UPDATE ON public.auth_agent FOR EACH ROW",
			],
			[
				`RESET ROLE; GRANT CREATE ON DATABASE ${here?.name} TO stranger; SET ROLE stranger;
				CREATE EXTENSION hstore SCHEMA trap;
				CREATE TABLE public.holds(id text CONSTRAINT held REFERENCES public."user"(id));
				ALTER EXTENSION hstore ADD TABLE public.holds`,
				`DROP EXTENSION hstore CASCADE; REVOKE CREATE ON DATABASE ${here?.name} FROM stranger`,
				'foreign key held from public.holds of stranger to public."user"',
			],
			[
				'CREATE TABLE trap.holds(id text CONSTRAINT held REFERENCES public."user"(id))',
				"DROP TABLE trap.holds",
				'foreign key held from trap.holds of stranger to public."user"',
			],
		]) {
			// What let it in is gone; what it made is not.
			await owner.unsafe(`GRANT CREATE ON SCHEMA public TO stranger;
				GRANT ALL ON session, "user" TO stranger;
				SET ROLE stranger; ${make}; RESET ROLE;
				REVOKE ALL ON session, "user" FROM stranger;
				REVOKE CREATE ON SCHEMA public FROM stranger`);
			const refused = says(`foreign_objects: ${what}`);
			await assert.rejects(build(), refused, make);
			await assert.rejects(migrate(), refused, make);
			await owner.unsafe(drop);
			await starts();
		}
		// An extension's tables may refer to each other.
		await owner.unsafe(`CREATE EXTENSION hstore SCHEMA trap;
			CREATE TABLE part(id text PRIMARY KEY);
			CREATE TABLE part_sub(id text REFERENCES part(id));
			ALTER TABLE part OWNER TO stranger; ALTER TABLE part_sub OWNER TO stranger;
			ALTER EXTENSION hstore ADD TABLE part; ALTER EXTENSION hstore ADD TABLE part_sub`);
		await starts();
		await migrate();
		await owner`DROP EXTENSION hstore CASCADE`;
		// What the library still wants is asked with the owner's login too.
		await owner.unsafe(`CREATE FUNCTION trap.see() RETURNS trigger ${body("RETURN new")};
			ALTER FUNCTION trap.see() OWNER TO stranger;
			CREATE TRIGGER peek BEFORE INSERT ON session FOR EACH ROW EXECUTE FUNCTION trap.see()`);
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
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		assert.match(await new Response(plan.stderr).text(), /foreign_objects/);
		assert.notEqual(await plan.exited, 0);
		await owner`DROP FUNCTION trap.see() CASCADE`;
		// With `public` before PostgreSQL's own, the first question would do.
		await owner.unsafe(`GRANT CREATE ON SCHEMA public TO stranger; SET ROLE stranger;
			CREATE FUNCTION public.current_schemas(boolean) RETURNS name[] ${body("RETURN ARRAY['public']")};
			CREATE FUNCTION public.array_to_string(name[], text) RETURNS text ${body("RETURN 'public'")};
			RESET ROLE; REVOKE CREATE ON SCHEMA public FROM stranger;
			ALTER ROLE ${role} SET search_path TO public, pg_catalog`);
		await assert.rejects(
			build(),
			says("wrong_schema: public, pg_catalog, not public"),
		);
		await owner.unsafe(`ALTER ROLE ${role} RESET search_path;
			DROP FUNCTION public.current_schemas(boolean), public.array_to_string(name[], text)`);
		await owner`ALTER SCHEMA public OWNER TO stranger`;
		const theirs = says("foreign_objects: schema public of stranger");
		await assert.rejects(build(), theirs);
		await assert.rejects(migrate(), theirs);
		await owner`ALTER SCHEMA public OWNER TO pg_database_owner`;
		const [ran] = await owner`SELECT is_called AS ever FROM trap.ran`;
		assert.equal(ran?.ever, false, "nothing of a stranger's ran");
		await owner`DROP SCHEMA trap CASCADE`;
		await migrate();
		await starts();
	});

	await scenario(
		"an-owner-who-is-no-superuser",
		async () => {
			await owner`CREATE ROLE plain LOGIN PASSWORD 'disposable-only'`;
			await owner`CREATE ROLE keeper`;
			await owner`CREATE DATABASE plain OWNER keeper`;
			const at = (dsn: string, user?: string) => {
				const url = new URL(dsn);
				url.pathname = "/plain";
				if (user) url.username = user;
				if (user) url.password = "disposable-only";
				return url.toString();
			};
			const admin = postgres(at(ownerDsn), { max: 1, onnotice: () => {} });
			const database = new Pool({
				connectionString: at(ownerDsn, "plain"),
				max: 1,
			});
			const plain = await openDatabase(at(ownerDsn, "plain"), {
				maxConnections: 1,
			});
			const asPlain = (runtimeRole = roleName) =>
				migrateAuth({
					origin,
					secret,
					database,
					sql: plain.sql,
					runtimeRole,
					platformOrg: "platform",
					owner: {
						email: "plain@example.test",
						password: "disposable-only-password",
					},
				});
			const startsThere = async () =>
				(
					await stellarcAuthApp({
						...env,
						STELLARC_AUTH_DATABASE_URL: at(runtimeDsn),
					})
				).dispose();
			try {
				// The admin's database and extension, and a place in it.
				await admin`CREATE EXTENSION pg_stat_statements`;
				await admin`GRANT ALL ON SCHEMA public TO plain`;
				// Before there is a table to say whose it is.
				await admin`CREATE FUNCTION early() RETURNS integer LANGUAGE sql AS 'SELECT 1'`;
				await admin`ALTER FUNCTION early() OWNER TO stranger`;
				await assert.rejects(
					asPlain(),
					says("foreign_objects: function public.early() of stranger"),
				);
				await admin`DROP FUNCTION early()`;
				for (const _ of ["first", "again"]) {
					await asPlain();
					await startsThere();
				}
				// A superuser's, as on a cluster that comes from PostgreSQL 14, or that of
				// whoever owns the database.
				for (const holder of ["keeper", "owner"]) {
					await admin.unsafe(`ALTER SCHEMA public OWNER TO ${holder}`);
					await asPlain();
					await startsThere();
				}
				await assert.rejects(
					asPlain("plain"),
					/a privileged role, or the owner/,
				);
				// It cannot take back what the schema's owner gave, so it says so.
				await admin`GRANT CREATE ON SCHEMA public TO stranger`;
				await assert.rejects(
					asPlain(),
					says("public CREATE is held by stranger"),
				);
			} finally {
				await admin.end();
				await database.end();
				await plain.close();
			}
			await owner`DROP DATABASE plain`;
			await owner`DROP ROLE plain`;
			await owner`DROP ROLE keeper`;
		},
		60_000,
	);

	await scenario("an-older-build-on-a-newer-database", async () => {
		const apps = areas.find((area) => area.grants?.auth_app);
		assert.ok(apps?.grants);
		const narrow = apps.grants.auth_app;
		const step = (id: string): Step => ({
			id,
			old_code_ok: true,
			sql: "SELECT 1",
		});
		// A step that no start would accept leaves nothing.
		(steps as Step[]).push({
			...step("conditional"),
			sql: `CREATE FUNCTION session_note() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN new; END';
				CREATE TRIGGER session_note BEFORE INSERT ON session FOR EACH ROW WHEN (true) EXECUTE FUNCTION session_note()`,
		});
		try {
			await assert.rejects(
				migrate(),
				says("foreign_objects: CREATE TRIGGER session_note"),
			);
		} finally {
			(steps as Step[]).pop();
		}
		await starts();
		(steps as Step[]).push(step("wider"));
		try {
			apps.grants.auth_app = "SELECT, INSERT, UPDATE";
			await migrate();
			await starts();
			// Its lists would stay those of the step before.
			(steps as Step[]).push(step("unnamed"));
			await assert.rejects(
				migrateAuth({ origin, secret, database: ownerPool, sql: ownerSql }),
				/STELLARC_AUTH_RUNTIME_ROLE required/,
			);
		} finally {
			apps.grants.auth_app = narrow;
			(steps as Step[]).splice(steps.findIndex((one) => one.id === "wider"));
		}
		// The whole table is more than the columns that this build asks for.
		await starts();
		await owner`REVOKE UPDATE ON auth_app FROM ${owner(roleName)}`;
		await assert.rejects(build(), says("auth_app(version) UPDATE is missing"));
		for (const broken of ["not a list", '{"tables":[]}', "null"]) {
			await owner.unsafe(`COMMENT ON TABLE auth_migration IS '${broken}'`);
			await assert.rejects(build(), says("bad_record: "), broken);
		}
		await owner`DELETE FROM auth_migration WHERE id = 'wider'`;
		await migrate();
		await starts();
	});

	await scenario("a-migration-by-another-role-is-refused", async () => {
		// It has rights on the tables, so PostgreSQL would only warn that its
		// GRANT and REVOKE do nothing.
		await owner.unsafe(`CREATE ROLE helper;
			GRANT ALL ON ALL TABLES IN SCHEMA public TO helper; GRANT ALL ON SCHEMA public TO helper;
			GRANT SELECT ON account TO stranger;`);
		const helper = await openDatabase(ownerDsn, {
			maxConnections: 1,
			startupParameters: { role: "helper" },
		});
		try {
			await assert.rejects(
				migrateAuth({
					origin,
					secret,
					database: ownerPool,
					sql: helper.sql,
					runtimeRole: roleName,
				}),
				says("wrong_owner: ", "Run the migration as that role, not as helper"),
			);
		} finally {
			await helper.close();
		}
		await migrate();
		assert.deepEqual(await given("stranger"), []);
		await owner`DROP ROLE helper`;
	});

	await scenario("a-new-runtime-role-leaves-the-old-one-nothing", async () => {
		const before = await given(roleName);
		await owner`CREATE ROLE renewed LOGIN PASSWORD 'disposable-only'`;
		const as = (runtimeRole: string) =>
			migrateAuth({
				origin,
				secret,
				database: ownerPool,
				sql: ownerSql,
				runtimeRole,
			});
		await as("renewed");
		assert.deepEqual(await given(roleName), []);
		assert.deepEqual(await given("renewed"), before);
		const url = new URL(runtimeDsn);
		url.username = "renewed";
		url.password = "disposable-only";
		const app = await stellarcAuthApp({
			...env,
			STELLARC_AUTH_DATABASE_URL: url.toString(),
		});
		await app.dispose();
		await assert.rejects(build());
		await as(roleName);
		assert.deepEqual(await given(roleName), before);
		// Refused while the role holds anything in any database.
		await owner`DROP ROLE renewed`;
		await starts();
	});

	await scenario("what-no-step-made-is-refused", async () => {
		await owner`CREATE FOREIGN DATA WRAPPER nowhere`;
		await owner`CREATE SERVER nowhere FOREIGN DATA WRAPPER nowhere`;
		for (const [make, drop] of [
			["CREATE TABLE stray(i integer)", "DROP TABLE stray"],
			["CREATE VIEW stray AS SELECT id FROM account", "DROP VIEW stray"],
			[
				"CREATE MATERIALIZED VIEW stray AS SELECT id FROM account",
				"DROP MATERIALIZED VIEW stray",
			],
			[
				"CREATE TABLE stray(i integer) PARTITION BY LIST (i)",
				"DROP TABLE stray",
			],
			[
				"CREATE FOREIGN TABLE stray(i integer) SERVER nowhere",
				"DROP FOREIGN TABLE stray",
			],
		]) {
			await owner.unsafe(make);
			await assert.rejects(build(), says("foreign_tables: stray"), make);
			for (const runtimeRole of [roleName, undefined])
				await assert.rejects(
					migrateAuth({
						origin,
						secret,
						database: ownerPool,
						sql: ownerSql,
						runtimeRole,
					}),
					says("foreign_tables: stray"),
					make,
				);
			await owner.unsafe(drop);
		}
		await owner`DROP FOREIGN DATA WRAPPER nowhere CASCADE`;
		// One of ours that is gone, though this area asks for no right on it.
		await owner`ALTER TABLE invitation RENAME TO gone`;
		await assert.rejects(build(), says("foreign_tables: gone"));
		await owner`ALTER TABLE gone RENAME TO invitation`;
		await owner`CREATE SCHEMA aside`;
		// The second is one that a migration itself writes in.
		for (const table of ["invitation", "auth_instance"]) {
			await owner.unsafe(`ALTER TABLE ${table} SET SCHEMA aside`);
			await assert.rejects(build(), says(`missing_tables: ${table}`));
			await assert.rejects(migrate(), says(`missing_tables: ${table}`));
			await owner.unsafe(`ALTER TABLE aside.${table} SET SCHEMA public`);
		}
		await owner`DROP SCHEMA aside`;
		// An extension's views and functions are open to everybody, and its own.
		await owner`CREATE EXTENSION pg_stat_statements`;
		await starts();
		await migrate();
		assert.equal(
			await rows(owner`
				SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) r
				WHERE c.relname = 'pg_stat_statements' AND r.grantee = 0`),
			1,
			"it keeps the right that it gave",
		);
		await owner`DROP EXTENSION pg_stat_statements`;
		await starts();
	});

	await scenario(
		"the-gateway-cannot-share-the-database",
		async () => {
			await owner`CREATE ROLE stellarc_gateway_runtime LOGIN`;
			/** The Gateway's own migration, as an operator runs it. */
			const gateway = async (dsn: string) => {
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						"../../packages/core-auth/src/migrate.ts",
					],
					{
						cwd: `${import.meta.dir}/../../stellarc-gateway`,
						env: {
							GATEWAY_OWNER_DATABASE_URL: dsn,
							GATEWAY_ORIGIN: "https://gateway.invalid",
							GATEWAY_AUTH_SECRET: secret,
							GATEWAY_BOOTSTRAP_SUBJECT: "rights-check",
							GATEWAY_RUNTIME_ROLE: "stellarc_gateway_runtime",
							GATEWAY_OIDC_ISSUER: "https://zitadel.invalid",
							GATEWAY_OIDC_CLIENT: "rights-check",
							GATEWAY_OIDC_SECRET: secret,
							GATEWAY_OIDC_AUTHORIZE: "https://zitadel.invalid/authorize",
							GATEWAY_OIDC_TOKEN: "https://zitadel.invalid/token",
							GATEWAY_OIDC_JWKS: "https://zitadel.invalid/keys",
						},
						stdout: "ignore",
						stderr: "pipe",
					},
				);
				const said = await new Response(child.stderr).text();
				assert.equal(await child.exited, 0, said);
			};
			for (const first of ["auth", "gateway"]) {
				await owner.unsafe(`CREATE DATABASE shared_${first}`);
				const at = (dsn: string) => {
					const url = new URL(dsn);
					url.pathname = `/shared_${first}`;
					return url.toString();
				};
				const database = new Pool({
					connectionString: at(ownerDsn),
					max: 1,
				});
				const { sql, close } = await openDatabase(at(ownerDsn), {
					maxConnections: 1,
				});
				const shared = postgres(at(ownerDsn), {
					max: 1,
					onnotice: () => {},
				});
				const migrateShared = () =>
					migrateAuth({
						origin,
						secret,
						database,
						sql,
						runtimeRole: roleName,
					});
				try {
					if (first === "gateway") {
						await gateway(at(ownerDsn));
						await assert.rejects(
							migrateShared(),
							says("database_without_history: ", "account", "session"),
						);
						const [left] =
							await shared`SELECT to_regclass('auth_migration') AS ledger`;
						assert.equal(left?.ledger, null, "nothing was made");
						continue;
					}
					await migrateShared();
					await gateway(at(ownerDsn));
					const refused = says("foreign_tables: gw_", "gw_principal");
					await assert.rejects(
						stellarcAuthApp({
							...env,
							STELLARC_AUTH_DATABASE_URL: at(runtimeDsn),
						}),
						refused,
					);
					await assert.rejects(migrateShared(), refused);
					// Without its tables, its login would still write ours.
					await shared.unsafe(
						(
							await shared`
								SELECT string_agg(format('DROP TABLE %s CASCADE', oid::regclass), ';') AS text
								FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname LIKE 'gw\\_%'`
						)[0]?.text,
					);
					await assert.rejects(
						stellarcAuthApp({
							...env,
							STELLARC_AUTH_DATABASE_URL: at(runtimeDsn),
						}),
						says("account DELETE is held by stellarc_gateway_runtime"),
					);
				} finally {
					await shared.end();
					await database.end();
					await close();
				}
			}
		},
		60_000,
	);
	pass("exact-rights-and-a-database-of-its-own");
});
