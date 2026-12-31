import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import type { Area } from "./area";
import { areas } from "./areas";
import {
	as,
	askInstead,
	auditFaults,
	build,
	call,
	check,
	code,
	cookie,
	decision,
	env,
	exchange,
	expect,
	grantAlice,
	handedOut,
	inDatabase,
	json,
	live,
	machine,
	origin,
	owner,
	ownerCommand,
	ownerDsn,
	passwordCookie,
	provision,
	readManifest,
	roleName,
	rows,
	runtimeDsn,
	scenario,
	secret,
	signedIn,
	start,
	userToken,
	why,
	withGateway,
} from "./check-harness";
import { openDatabase, run } from "./db";
import { sealOf } from "./instance";
import { accept, restored, status } from "./instance-command";
import { stellarcAuthApp } from "./main";
import { migrateAuth } from "./migrate";
import { type Step, steps } from "./migrations";
import { loadSecrets, secretsOf } from "./secrets";

// A real dump, taken before each change and restored after, with the programs of the
// server that the check runs on.
const BIN = process.env.PG_BIN;
if (!BIN) throw new Error("PG_BIN required");
const folder = mkdtempSync(join(tmpdir(), "auth-restore-"));
const file = join(folder, "auth.dump");
async function pg(program: string, ...args: string[]) {
	const child = Bun.spawn([join(BIN as string, program), ...args], {
		stdout: "ignore",
		stderr: "pipe",
	});
	const said = await new Response(child.stderr).text();
	assert.equal(await child.exited, 0, `${program}: ${said}`);
}
const dump = (dsn: string) => pg("pg_dump", "-Fc", "-f", file, dsn);

const BY = "Rowan of operations";
const RESTORED = /^Error: database_restored: /;

/** The owner's side of one database, and a service on it. */
async function at(name: string) {
	const dsn = inDatabase(ownerDsn, name);
	const db = postgres(dsn, { max: 1, onnotice: () => {} });
	const { sql, close } = await openDatabase(dsn, { maxConnections: 2 });
	const database = new Pool({ connectionString: dsn, max: 1 });
	database.on("error", () => {});
	const owns = { origin, secret, sql, database, runtimeRole: roleName, by: BY };
	const settings = {
		...env,
		STELLARC_AUTH_DATABASE_URL: inDatabase(runtimeDsn, name),
	};
	return {
		dsn,
		db,
		sql,
		owns,
		settings,
		start: () => stellarcAuthApp(settings),
		migrate: () =>
			migrateAuth({
				origin,
				secret,
				database,
				sql,
				runtimeRole: roleName,
				platformOrg: "platform-org",
				owner: { email: "owner@identity.invalid", password: "x".repeat(12) },
			}),
		restored: async (more: object = {}) =>
			restored({ ...owns, secrets: await loadSecrets(sql, secret), ...more }),
		accept: (nothingLost = true) => accept({ ...owns, nothingLost }),
		async end() {
			await db.end();
			await close();
			await database.end();
		},
	};
}
type There = Awaited<ReturnType<typeof at>>;

/** Every row there is, and how often it was restored. */
const rowsOf = async (db: Sql) => {
	const found: Record<string, string[]> = {};
	for (const { name } of await db`
		SELECT oid::regclass::text AS name FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY 1`)
		found[name] = (
			await db`SELECT to_jsonb(t)::text AS row FROM ${db.unsafe(name)} t ORDER BY 1`
		).map(({ row }) => String(row));
	return found;
};
const refused = async (
	{ db }: There,
	work: () => Promise<unknown>,
	reason: RegExp,
) => {
	const before = await rowsOf(db);
	await assert.rejects(work(), reason);
	assert.deepEqual(await rowsOf(db), before, `${reason}: nothing changed`);
};
/** Neither the service nor a migration runs on it, and nothing is changed. */
const isClosed = async (there: There, reason = RESTORED) => {
	await refused(there, there.start, reason);
	await refused(there, there.migrate, reason);
};
const starts = async (there: There) => (await there.start()).dispose();

try {
	await check(async () => {
		const { bootstrap } = await start();
		const { ownerCookie, gateway, consoleApp } = await withGateway();
		await grantAlice();
		await expect(
			await call("PATCH", "/v1/apps/gateway/settings", {
				headers: as({ cookie: ownerCookie }),
				body: { app_sessions: true },
			}),
			200,
		);
		const password = randomBytes(18).toString("base64url");
		handedOut.set(password, "password");
		const context = await bootstrap.auth.$context;
		for (const user of ["alice", "owner-user"])
			await owner`
				INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
				VALUES (${`account-${user}`}, ${user}, 'credential', ${user}, ${await context.password.hash(password)}, now(), now())`;
		const [{ id: instance }] = await owner`SELECT id FROM auth_instance`;
		const real = await at("postgres");

		const post = (caller: string, path: string, body: object) =>
			call("POST", path, {
				headers: { authorization: `Bearer ${caller}` },
				body,
			});
		const open = async (caller: string, token: string) =>
			String(
				(
					await json(
						await expect(await post(caller, "/v1/sessions", { token }), 201),
					)
				).session,
			);
		const mayDo = async (answer: Response) =>
			(await json(await expect(answer, 200))).permissions;

		await scenario("every-table-is-sealed-once", async () => {
			const seal = await run(sealOf(real.sql));
			assert.deepEqual(seal.differs, []);
			for (const [part, value] of Object.entries(seal.sealed))
				assert.ok(value, `${part} is known`);
			assert.deepEqual(seal.sealed, seal.here);
			// The service itself sees all four, or it would not have started.
			const theirs = await openDatabase(runtimeDsn, { maxConnections: 1 });
			try {
				assert.deepEqual(await run(sealOf(theirs.sql)), seal);
			} finally {
				await theirs.close();
			}
			for (const work of [real.restored, real.accept])
				await refused(real, work, /not_restored/);
			await real.migrate();
			assert.deepEqual(await run(sealOf(real.sql)), seal);
			assert.match(
				(
					await ownerCommand("instance-command.ts", ["status"], {
						STELLARC_AUTH_OWNER_DATABASE_URL: ownerDsn,
					})
				).out,
				/^Instance inst_[0-9a-f]{32} at https:\/\/auth\.invalid, restored 0 times\n/,
			);
		});

		// What there is before the backup.
		const browser = await passwordCookie(
			gateway,
			"alice@identity.invalid",
			password,
		);
		const caller = await machine(gateway);
		const used = await userToken(gateway, browser);
		const early = await open(caller, await userToken(gateway, browser));
		assert.deepEqual(await mayDo(await decision(caller, used, "acme")), [
			"gateway:llm:stream",
		]);
		const unspent = await code(gateway, browser);
		await owner`
			INSERT INTO "oauthRefreshToken"(id, token, "clientId", "userId", "expiresAt", "createdAt", scopes)
			VALUES ('renewal', 'renewal-token', ${gateway.client_id}, 'alice', now() + interval '30 days', now(), '["openid"]')`;
		await owner`
			INSERT INTO "oauthConsent"(id, "clientId", "userId", scopes, "createdAt", "updatedAt")
			VALUES ('yes', ${gateway.client_id}, 'alice', '["openid"]', now(), now())`;
		await owner`
			INSERT INTO invitation(id, "organizationId", email, role, status, "expiresAt", "createdAt", "inviterId")
			VALUES ('open', 'acme', 'x@identity.invalid', 'viewer', 'pending', now() + interval '7 days', now(), 'owner-user')`;
		await dump(ownerDsn);

		// And after it: the token is used, she is signed out, bob is banned, and the key
		// is replaced.
		await open(caller, used);
		await expect(
			await call("POST", "/v1/users/alice/sessions/end", {
				headers: as({ cookie: ownerCookie }),
				body: { reason: "Left a browser open" },
			}),
			200,
		);
		assert.equal(await signedIn(browser), false);
		await owner`UPDATE "user" SET banned=true WHERE id='bob'`;
		const [{ kid }] = await owner`SELECT id AS kid FROM jwks`;

		await owner.unsafe("CREATE DATABASE copy");
		await pg("pg_restore", "-d", inDatabase(ownerDsn, "copy"), file);
		const copy = await at("copy");
		// The keys are `replace`'s: it writes its own row.
		const ended = {
			auth_app_session: 1,
			auth_app_session_token: 1,
			auth_password_token: 0,
			auth_signin_throttle: 0,
			invitation: 1,
			oauthAccessToken: 0,
			oauthConsent: 1,
			oauthRefreshToken: 1,
		};

		await scenario(
			"a-restored-backup-is-closed-and-stays-so",
			async () => {
				await isClosed(copy);
				const { differs } = await status(copy.sql);
				assert.deepEqual(differs, ["table", "database"]);
				const said = await ownerCommand("instance-command.ts", ["status"], {
					STELLARC_AUTH_OWNER_DATABASE_URL: copy.dsn,
				});
				assert.equal(said.code, 1);
				assert.match(said.out, /database: \d+, but here it is \d+\n/);
				// Nor may the other commands write there.
				const people = join(folder, "people.json");
				writeFileSync(people, "{}", { mode: 0o600 });
				for (const [command, args] of [
					[
						"recover-owner.ts",
						["--instance", instance, "--by", BY, "--reason", "Locked out"],
					],
					["import.ts", [people, "--by", "owner@identity.invalid"]],
				] as const) {
					const { code, err } = await ownerCommand(
						command,
						[...args],
						{
							STELLARC_AUTH_OWNER_DATABASE_URL: copy.dsn,
							STELLARC_AUTH_ORIGIN: origin,
							STELLARC_AUTH_SECRET: secret,
							STELLARC_AUTH_PLATFORM_ORG: "platform-org",
							STELLARC_AUTH_OWNER_EMAIL: "owner@identity.invalid",
						},
						password,
					);
					assert.notEqual(code, 0);
					assert.match(err, /database_restored/, command);
				}
				await isClosed(copy);
			},
			30_000,
		);

		await scenario("who-may-open-it-again", async () => {
			await refused(copy, () => copy.restored({ by: "" }), /--by/);
			await refused(
				copy,
				() => copy.restored({ by: "rowan@example.com" }),
				/--by: a name/,
			);
			await refused(copy, () => copy.accept(false), /confirmation_required/);
			await refused(
				copy,
				() => copy.restored({ origin: "https://copy.invalid" }),
				/This database belongs to /,
			);
			await refused(
				copy,
				() => copy.restored({ runtimeRole: "nobody_here" }),
				/no such role/,
			);
			await refused(
				copy,
				() =>
					accept({
						...copy.owns,
						runtimeRole: "nobody_here",
						nothingLost: true,
					}),
				/no such role/,
			);
			const theirs = await openDatabase(
				copy.settings.STELLARC_AUTH_DATABASE_URL,
				{
					maxConnections: 1,
				},
			);
			try {
				for (const work of [
					() => copy.restored({ sql: theirs.sql }),
					() => accept({ ...copy.owns, sql: theirs.sql, nothingLost: true }),
					() => status(theirs.sql),
				])
					await refused(copy, work, /owner_login_required/);
				// That connection is the service's own, whatever role is named here.
				await refused(copy, copy.restored, /service_running/);
				await owner`CREATE ROLE somebody_else LOGIN`;
				await refused(
					copy,
					() => copy.restored({ runtimeRole: "somebody_else" }),
					/service_running/,
				);
			} finally {
				await theirs.close();
			}
			await isClosed(copy);
		});

		await scenario(
			"it-is-all-or-nothing",
			async () => {
				// Another secret would leave a key that the service can't use.
				await refused(
					copy,
					() =>
						copy.restored({
							secrets: secretsOf([{ version: 1, value: `${secret}-another` }]),
						}),
					/^Error: Cannot sign: /,
				);
				await copy.db`CREATE TABLE newcomer(i integer)`;
				await refused(copy, copy.restored, /unclassified_tables: newcomer$/);
				const having = async (area: Area, reason: RegExp) => {
					(areas as Area[]).push(area);
					try {
						await refused(copy, copy.restored, reason);
					} finally {
						(areas as Area[]).pop();
					}
				};
				// A table that is kept and hangs on one that is cleared.
				await copy.db`ALTER TABLE newcomer ADD s text REFERENCES session(id)`;
				await having(
					{ restore: { newcomer: "keep" } },
					/cannot truncate a table referenced in a foreign key/,
				);
				await copy.db`ALTER TABLE newcomer DROP s`;
				await having(
					{ restore: { newcomer: { sql: "DELETE FROM session; SELECT 1/0" } } },
					/division by zero/,
				);
				await isClosed(copy, /foreign_tables: newcomer/);
				await having(
					{ restore: { newcomer: { sql: "DELETE FROM session; COMMIT" } } },
					/EXECUTE of transaction commands/,
				);
				// A crash in the middle: the connection is gone.
				const ends = await at("copy");
				(areas as Area[]).push({
					restore: {
						newcomer: { sql: "SELECT pg_terminate_backend(pg_backend_pid())" },
					},
				});
				const before = await rowsOf(copy.db);
				try {
					await assert.rejects(ends.restored());
				} finally {
					(areas as Area[]).pop();
					await ends.end();
				}
				assert.deepEqual(await rowsOf(copy.db), before);
				await copy.db`DROP TABLE newcomer`;
				await isClosed(copy);
				// Nor beside a migration.
				await copy.db.begin(async (tx) => {
					await tx`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:migrate'))`;
					await assert.rejects(copy.restored(), /lock timeout/);
				});
			},
			30_000,
		);

		await scenario(
			"opened-again-it-brings-nothing-back",
			async () => {
				const kept = await rowsOf(copy.db);
				// The backup's own newest row that no owner command wrote.
				const [{ id: lastId, at: lastAt }] = await copy.db`
					SELECT id::int, at FROM auth_audit WHERE actor <> 'system:owner-command' AND kind NOT LIKE '%.deny' ORDER BY id DESC LIMIT 1`;
				// A migration run on the restored copy before the command, as the
				// README's way for a backup from before the seal step has it.
				const [{ id: later }] = await copy.db`
					INSERT INTO auth_audit(actor, kind, subject, detail)
					VALUES ('system:owner-command', 'platform.migrate', 'platform', '{}') RETURNING id::int`;
				assert.ok(later > lastId, "a row came after the backup's newest");
				const said = await ownerCommand(
					"instance-command.ts",
					["restored", "--by", BY],
					{
						STELLARC_AUTH_OWNER_DATABASE_URL: copy.dsn,
						STELLARC_AUTH_ORIGIN: origin,
						STELLARC_AUTH_SECRET: secret,
						STELLARC_AUTH_RUNTIME_ROLE: roleName,
					},
				);
				assert.deepEqual([said.code, said.err], [0, ""]);
				assert.match(
					said.out,
					new RegExp(
						`^The newest row in the trail, not counting owner commands and refusals: ${lastAt.toISOString()} \\(audit row ${lastId}\\).\n`,
					),
				);
				assert.match(
					said.out,
					/by hand[\s\S]*\n {2}auth_agent: 0\n[\s\S]*\n {2}user: 3\n/,
				);
				// All that is kept is as it was, and all else is empty but the key.
				const now = await rowsOf(copy.db);
				const rules = new Map(
					areas.flatMap((area) => Object.entries(area.restore)),
				);
				assert.deepEqual([...rules.keys()].sort(), Object.keys(now).sort());
				for (const [name, rule] of rules)
					if (name === "jwks") {
						assert.equal(now.jwks.length, 1);
						assert.ok(!now.jwks[0].includes(String(kid)));
					} else if (rule === "clear") assert.deepEqual(now[name], [], name);
					else if (
						!["auth_audit", "auth_audit_head", "auth_instance"].includes(name)
					)
						assert.deepEqual(now[name], kept[name], name);
				// The keys went by `replace`, which writes its own row first.
				const [{ actor, subject, detail }] = await copy.db`
					SELECT actor, subject, detail FROM auth_audit WHERE kind = 'instance.restored'`;
				const [replaced] = await copy.db`
					SELECT actor, detail FROM auth_audit WHERE kind = 'key.replace'`;
				assert.equal(replaced.actor, "system:owner-command");
				assert.equal(replaced.detail.by, BY);
				assert.equal(replaced.detail.deleted.length, 1, "the backup's key");
				assert.equal(typeof replaced.detail.created, "string", "a new one");
				const { session, verification, ...counted } = detail.ended;
				assert.ok(session > 0 && verification > 0);
				assert.deepEqual(
					{ actor, subject, ...detail, ended: counted },
					{
						actor: "system:owner-command",
						subject: "platform",
						by: BY,
						instance,
						restores: 1,
						last_id: lastId,
						last_at: lastAt.toISOString(),
						differs: ["table", "database"],
						ended,
					},
				);
				await refused(copy, copy.restored, /not_restored/);

				// It starts, so the rights and the triggers came along: the start compares them.
				const app = await copy.start();
				const before = askInstead(app);
				try {
					assert.equal(await signedIn(browser), false);
					const refuses = async (answer: Response, status: number) =>
						why(answer, status);
					// The app's own token, by the key that is gone.
					assert.equal(
						await refuses(await decision(caller, used, "acme"), 401),
						"client_credentials_token_required",
					);
					// The same client and secret get a new one.
					const again = await machine(gateway);
					await machine(consoleApp);
					for (const [path, body] of [
						// Used after the backup, which does not know that.
						["/v1/sessions", { token: used }],
						["/v1/decisions/authorization", { token: used, org: "acme" }],
					] as const)
						assert.equal(
							await refuses(await post(again, path, body), 401),
							"invalid_token",
						);
					assert.equal(
						await refuses(
							await post(again, "/v1/decisions/authorization", {
								session: early,
								org: "acme",
							}),
							403,
						),
						"session_not_live",
					);
					await exchange(gateway, unspent, 400);
					// She signs in anew, may do what she could, and it is the same installation.
					const anew = await passwordCookie(
						gateway,
						"alice@identity.invalid",
						password,
					);
					const answer = await json(
						await expect(
							await decision(again, await userToken(gateway, anew), "acme"),
							200,
						),
					);
					assert.deepEqual(
						[answer.permissions, answer.instance],
						[["gateway:llm:stream"], instance],
					);
					const theirs = await passwordCookie(
						gateway,
						"owner@identity.invalid",
						password,
					);
					await expect(
						await provision(
							{ app: "later", audience: "https://later.test" },
							as({ cookie: theirs }),
						),
						201,
					);
				} finally {
					askInstead(before);
					await app.dispose();
				}
				// What is kept is as it was: whoever was banned since is not.
				const [{ banned }] =
					await copy.db`SELECT banned FROM "user" WHERE id='bob'`;
				assert.notEqual(banned, true);
				await copy.migrate();
				await starts(copy);
				assert.deepEqual(await auditFaults(copy.db), []);
			},
			30_000,
		);

		await scenario(
			"each-part-of-the-seal-counts",
			async () => {
				for (const [column, part] of [
					["sealed_table", "table"],
					["sealed_database", "database"],
					["sealed_cluster", "cluster"],
					["sealed_timeline", "timeline"],
				]) {
					await copy.db.unsafe(`UPDATE auth_instance SET ${column}='1'`);
					await isClosed(
						copy,
						new RegExp(`^Error: database_restored: .* \\(${part}\\)`),
					);
					// Moved with nothing lost: whoever is signed in stays so.
					const before = await rowsOf(copy.db);
					const { code, out, err } = await ownerCommand(
						"instance-command.ts",
						["accept", "--nothing-lost", "--by", BY],
						{
							STELLARC_AUTH_OWNER_DATABASE_URL: copy.dsn,
							STELLARC_AUTH_ORIGIN: origin,
							STELLARC_AUTH_RUNTIME_ROLE: roleName,
						},
					);
					assert.deepEqual([code, err], [0, ""]);
					assert.match(out, new RegExp(`differed in: ${part}\\)`));
					const after = await rowsOf(copy.db);
					for (const name of Object.keys(before))
						if (!/^auth_(audit(_head)?|instance)$/.test(name))
							assert.deepEqual(after[name], before[name], name);
					const [{ detail }] =
						await copy.db`SELECT detail FROM auth_audit ORDER BY id DESC LIMIT 1`;
					assert.deepEqual(detail, { by: BY, instance, differs: [part] });
					await starts(copy);
				}
				assert.equal((await status(copy.sql)).restores, 1);
				// Without any it is no seal at all, and a migration writes one, as for a
				// database from before the step.
				await copy.db`UPDATE auth_instance SET sealed_table=NULL, sealed_database=NULL, sealed_cluster=NULL, sealed_timeline=NULL`;
				await refused(copy, copy.start, /has no seal: run the owner migration/);
				for (const work of [copy.restored, copy.accept])
					await refused(copy, work, /has no seal: run the owner migration/);
				await copy.migrate();
				assert.deepEqual((await status(copy.sql)).differs, []);
				// The README's way for a restore that nothing shows.
				await copy.db`UPDATE auth_instance SET sealed_table=0`;
				await isClosed(copy);
				await copy.restored();
				assert.equal((await status(copy.sql)).restores, 2);
				await starts(copy);
				for (const write of ["sealed_table=1", "restores=0"]) {
					const theirs = postgres(copy.settings.STELLARC_AUTH_DATABASE_URL, {
						max: 1,
					});
					await assert.rejects(
						theirs.unsafe(`UPDATE auth_instance SET ${write}`),
						/permission denied/,
					);
					await theirs.end();
				}
			},
			60_000,
		);

		await scenario("what-the-service-may-not-read-is-skipped", async () => {
			const functionName = "pg_control_system()";
			await copy.db.unsafe(
				`REVOKE EXECUTE ON FUNCTION ${functionName} FROM PUBLIC`,
			);
			try {
				// Sealed and not to be read any more is as good as another value.
				await refused(copy, copy.start, /\(cluster\)/);
				await copy.db`UPDATE auth_instance SET sealed_timeline='1'`;
				await copy.accept();
				const { sealed } = await status(copy.sql);
				assert.equal(sealed.cluster, null);
				assert.ok(sealed.table && sealed.database && sealed.timeline);
				await starts(copy);
				const { out } = await ownerCommand("instance-command.ts", ["status"], {
					STELLARC_AUTH_OWNER_DATABASE_URL: copy.dsn,
				});
				assert.match(out, /cluster: not compared/);
			} finally {
				await copy.db.unsafe(
					`GRANT EXECUTE ON FUNCTION ${functionName} TO PUBLIC`,
				);
			}
		});

		await scenario(
			"a-backup-from-before-the-secret-step",
			async () => {
				// What the previous build makes: the seal step, no `auth_secret`, and a
				// plain key that any secret opens. Nothing can prove the one given, so
				// it is refused by name, with the way round, and nothing changes.
				const kept =
					await copy.db`SELECT version, slot, wrapped FROM auth_secret`;
				await copy.db`DROP TABLE auth_secret`;
				await copy.db`UPDATE auth_instance SET sealed_table=0`;
				const before = await copy.db`SELECT count(*)::int AS n FROM jwks`;
				await refused(
					copy,
					() => copy.restored(),
					/before the step instance-secret/,
				);
				assert.deepEqual(
					await copy.db`SELECT count(*)::int AS n FROM jwks`,
					before,
					"no key was made",
				);
				// Nor the service nor the migration: the previous build opens it first.
				await refused(copy, copy.start, /before the step instance-secret/);
				await refused(copy, copy.migrate, /before the step instance-secret/);
				// The table comes back as the migration makes it, for what follows.
				await copy.db.unsafe(
					(steps as Step[]).find((step) => step.id === "instance-secret")
						?.sql ?? "",
				);
				for (const { version, slot, wrapped } of kept)
					await copy.db`INSERT INTO auth_secret(version, slot, wrapped) VALUES (${version}, ${slot}, ${wrapped})`;
			},
			30_000,
		);

		await scenario(
			"a-backup-older-than-the-build",
			async () => {
				const later: Step = {
					id: "later",
					old_code_ok: true,
					sql: "CREATE TABLE later(i integer)",
				};
				await copy.db`UPDATE auth_instance SET sealed_table=0`;
				(steps as Step[]).push(later);
				(areas as Area[]).push({
					restore: {
						later: {
							sql: "UPDATE later SET i = 0 WHERE i = 1; UPDATE later SET i = i + 5",
						},
					},
				});
				try {
					await isClosed(
						copy,
						/Migration step missing: later|database_restored/,
					);
					await copy.restored();
					await copy.migrate();
					await starts(copy);
					// A migration's own row is not the backup's last one (README: a backup
					// from before the seal step is migrated first, then opened).
					const [{ id: newest }] = await copy.db`
						SELECT id::int FROM auth_audit WHERE actor <> 'system:owner-command' AND kind NOT LIKE '%.deny' ORDER BY id DESC LIMIT 1`;
					const [{ id: latest }] =
						await copy.db`SELECT max(id)::int AS id FROM auth_audit`;
					assert.ok(
						latest > newest,
						"a migration wrote after the backup's last row",
					);
					await copy.db`UPDATE auth_instance SET sealed_table=0`;
					// The receipt names the backup's last row, not the migration's.
					assert.equal((await copy.restored()).last_id, newest);
					// What an area says in SQL is done, and its rows stay.
					await copy.db`INSERT INTO later VALUES (1), (2)`;
					await copy.db`UPDATE auth_instance SET sealed_table=0`;
					await copy.restored();
					assert.deepEqual(
						(await copy.db`SELECT i FROM later ORDER BY i`).map(({ i }) => i),
						[5, 7],
					);
					await copy.db`UPDATE auth_instance SET sealed_table=0`;
				} finally {
					(steps as Step[]).pop();
					(areas as Area[]).pop();
				}
				// A build that does not know a table can't say what to do with it.
				for (const work of [copy.restored, copy.accept])
					await refused(copy, work, /database_newer: later/);
			},
			30_000,
		);
		await scenario(
			"the-owner-proof-asks-no-second-connection",
			async () => {
				// The proof that the old key still signs reads it through the issuer's
				// own pool, and the transaction must not hold one connection while it
				// waits for another (the single-connection transaction law). The
				// watched transaction opens, and every ask of the issuer's pool while
				// it is open is refused on the spot.
				// The table of the refused step before this is gone with its ledger row.
				await copy.db`DROP TABLE IF EXISTS later`;
				await copy.db`DELETE FROM auth_migration WHERE id='later'`;
				await copy.db`UPDATE auth_instance SET sealed_table=0`;
				const was = (await status(copy.sql)).restores;
				let open = false;
				let asked = 0;
				const watched = new Proxy(copy.sql, {
					get(target, property, receiver) {
						if (property !== "withTransaction")
							return Reflect.get(target, property, receiver);
						const whole = Reflect.get(
							target,
							property,
							receiver,
						) as unknown as (
							work: never,
						) => Effect.Effect<unknown, unknown, unknown>;
						return (work: never) => {
							open = true;
							return Effect.ensuring(
								whole(work),
								Effect.sync(() => {
									open = false;
								}),
							);
						};
					},
				});
				const refusing: Pool = new Proxy(copy.owns.database, {
					get(target, property, receiver) {
						if (property !== "query" && property !== "connect")
							return Reflect.get(target, property, receiver);
						const ask = (
							Reflect.get(target, property, receiver) as (
								...given: unknown[]
							) => unknown
						).bind(target);
						return (...given: unknown[]) => {
							if (open) {
								asked++;
								throw new Error(
									"the issuer's pool was asked for a second connection inside the transaction",
								);
							}
							return ask(...given);
						};
					},
				});
				await copy.restored({ sql: watched, database: refusing });
				assert.equal(
					asked,
					0,
					"the issuer's pool was asked while the transaction was open",
				);
				assert.equal((await status(copy.sql)).restores, was + 1);
			},
			30_000,
		);
		await copy.end();

		// Last: over the database that a service runs on.
		await scenario(
			"over-the-same-database-under-a-running-service",
			async () => {
				const mine = await cookie("alice");
				const bearer = await userToken(gateway, mine);
				const now = await machine(gateway);
				await expect(await decision(now, bearer, "acme"), 200);
				await dump(ownerDsn);
				await pg("pg_restore", "--clean", "--if-exists", "-d", ownerDsn, file);
				// At once, though the session and the key are the same.
				await expect(await decision(now, bearer, "acme"), 503);
				await expect(await decision(now, bearer, "acme"), 503);
				// The management routes and the sign-in too: roles are kept by
				// `restored`, so what a dismissed owner changes here would stay.
				// As the owner: allowed any other time.
				await expect(
					await call("GET", "/v1/users/owner-user/sessions", {
						headers: as({ cookie: ownerCookie }),
					}),
					503,
				);
				await assert.rejects(
					passwordCookie(gateway, "alice@identity.invalid", password),
					/503/,
				);
				// A platform owner skips the member check, so a gate there is
				// bypassed for one. The turn itself reads the seal.
				await expect(
					await call("PATCH", "/v1/orgs/acme", {
						headers: as({ cookie: ownerCookie }),
						body: { name: "Renamed on a restored database" },
					}),
					503,
				);
				await expect(
					await call("POST", "/v1/orgs/platform-org/invitations", {
						headers: as({ cookie: ownerCookie }),
						body: { email: "late@identity.invalid", role: "owner" },
					}),
					503,
				);
				const answer = await call("POST", "/api/auth/oauth2/token", {
					headers: {
						authorization: `Basic ${Buffer.from(`${gateway.client_id}:${gateway.client_secret}`).toString("base64")}`,
						"content-type": "application/x-www-form-urlencoded",
					},
					body: new URLSearchParams({
						grant_type: "client_credentials",
						resource: gateway.audience,
						scope: "apps:register",
					}).toString(),
				});
				assert.equal(answer.status, 503, "as a decision's, not a bare 500");
				await refused(real, real.restored, /service_running/);
				await live().dispose();
				await isClosed(real);
				assert.deepEqual((await status(real.sql)).differs, ["table"]);
				await real.restored();
				askInstead(await build());
				await expect(
					await decision(await machine(gateway), bearer, "acme"),
					401,
				);
				assert.equal(
					await rows(owner`SELECT restores AS n FROM auth_instance`),
					1,
				);
			},
			30_000,
		);

		await scenario(
			"a-service-that-was-missed-does-not-come-back",
			async () => {
				const caller = await machine(gateway);
				const manifest = (token: string) => readManifest(token, "gateway");
				await expect(await manifest(caller), 200);
				await dump(ownerDsn);
				// Idle until it has no connection: `restored` does not see it.
				for (let waited = 0; waited < 40; waited++) {
					const [{ n }] =
						await owner`SELECT count(*)::int AS n FROM pg_stat_activity
						WHERE datname = current_database() AND usename = ${roleName}`;
					if (!n) break;
					await Bun.sleep(500);
				}
				await pg("pg_restore", "--clean", "--if-exists", "-d", ownerDsn, file);
				// It went through: nobody was seen. The key is a new one.
				await real.restored();
				// The service that was missed keeps its old keys for minutes, and
				// must not answer with them: this is not 200.
				const stale = await manifest(caller);
				assert.ok([401, 503].includes(stale.status), String(stale.status));
				// Restarted, it is the new one's: the old token is refused for good.
				const before = askInstead(await build());
				await before.dispose();
				await expect(await manifest(caller), 401);
				await expect(await manifest(await machine(gateway)), 200);
			},
			40_000,
		);
		await real.end();
	});
} finally {
	rmSync(folder, { recursive: true });
}
