import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import postgres from "postgres";
import {
	as,
	auditFaults,
	authorize,
	call,
	check,
	cookie,
	decision,
	everything,
	expect,
	handedOut,
	inDatabase,
	json,
	machine,
	orgLock,
	origin,
	owner,
	ownerCommand,
	ownerDsn,
	ownerPool,
	ownerSql,
	passwordCookie,
	provision,
	roleName,
	rows,
	runtimeDsn,
	runtimeSql,
	scenario,
	secret,
	secrets,
	signedIn,
	signIn,
	sqlState,
	start,
	userToken,
	why,
	withGateway,
} from "./check-harness";
import { openDatabase } from "./db";
import { migrateAuth } from "./migrate";
import { recoverOwner, showOwner } from "./recover-owner";
import { emailTag } from "./sign-in";

const newPassword = () => {
	const password = randomBytes(18).toString("base64url");
	handedOut.set(password, "password");
	return password;
};
const REASON = "Phone and laptop both gone";
const BY = "Rowan of operations";

await check(async () => {
	const { bootstrap } = await start();
	const { ownerCookie, gateway } = await withGateway();
	const [{ id: instance }] = await owner`SELECT id FROM auth_instance`;
	await expect(
		await call("PATCH", "/v1/apps/gateway/settings", {
			headers: as({ cookie: ownerCookie }),
			body: { app_sessions: true },
		}),
		200,
	);
	const mail = (name: string) => `${name}@identity.invalid`;
	const env = (email: string, more: Record<string, string> = {}) => ({
		STELLARC_AUTH_OWNER_DATABASE_URL: ownerDsn,
		STELLARC_AUTH_ORIGIN: origin,
		STELLARC_AUTH_SECRET: secret,
		STELLARC_AUTH_PLATFORM_ORG: "platform-org",
		STELLARC_AUTH_OWNER_EMAIL: email,
		...more,
	});
	const said = ["--by", BY, "--reason", REASON];
	const cli = (
		email: string,
		args: string[],
		password = "",
		more: Record<string, string> = {},
	) =>
		ownerCommand(
			"recover-owner.ts",
			args,
			env(email, more),
			password && `${password}\n`,
		);
	const recover = (
		email: string,
		more: Partial<Parameters<typeof recoverOwner>[0]> = {},
	) =>
		recoverOwner({
			sql: ownerSql,
			database: ownerPool,
			origin,
			secret,
			org: "platform-org",
			instance: String(instance),
			email,
			password: newPassword(),
			by: BY,
			reason: REASON,
			...more,
		});
	const state = async () => [
		await everything(),
		await owner`SELECT * FROM session ORDER BY id`,
		await owner`SELECT * FROM auth_audit ORDER BY id`,
	];
	/** Refused, and nothing is another than it was. */
	const refused = async (work: () => Promise<unknown>, reason: RegExp) => {
		const before = await state();
		await assert.rejects(work(), reason);
		assert.deepEqual(await state(), before, `${reason}: nothing changed`);
	};
	const rolesOf = async (user: string) =>
		(
			await owner`SELECT role FROM member WHERE "userId"=${user} AND "organizationId"='platform-org'`
		)[0]?.role;
	const passwordOf = async (user: string) =>
		(
			await owner`SELECT password FROM account WHERE "userId"=${user} AND "providerId"='credential'`
		)[0]?.password;

	const old = newPassword();
	await scenario(
		"a-locked-out-sole-owner-gets-back-in",
		async () => {
			const passwords = await bootstrap.auth.$context;
			await owner`
				INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
				VALUES ('owner-account', 'owner-user', 'credential', 'owner-user', ${await passwords.password.hash(old)}, now(), now())`;
			const browser = await passwordCookie(gateway, mail("owner"), old);
			const bearer = await userToken(gateway, browser);
			const caller = await machine(gateway);
			const post = (path: string, body: object) =>
				call("POST", path, {
					headers: { authorization: `Bearer ${caller}` },
					body,
				});
			const { session: key } = await json(
				await expect(await post("/v1/sessions", { token: bearer }), 201),
			);
			const byKey = () => post("/v1/decisions/orgs", { session: key });
			await expect(await byKey(), 200);
			// As an outside app will hold one, with its browser session gone already.
			await owner`
				INSERT INTO "oauthRefreshToken"(id, token, "clientId", "userId", "expiresAt", "createdAt", scopes)
				VALUES ('renewal', 'renewal-token', ${gateway.client_id}, 'owner-user', now() + interval '30 days', now(), '["openid"]')`;
			await owner`UPDATE "user" SET banned=true, "banReason"='x' WHERE id='owner-user'`;
			const open = await rows(
				owner`SELECT count(*)::int AS n FROM session WHERE "userId"='owner-user' AND "expiresAt" > now()`,
			);
			assert.ok(open >= 2, "with the fixture's browser");
			const others =
				await owner`SELECT * FROM session WHERE "userId" <> 'owner-user'`;

			// First what it would do. It asks for no password and changes nothing.
			const before = await state();
			const shown = await cli(mail("owner"), [
				"--instance",
				instance,
				"--show",
			]);
			assert.deepEqual([shown.code, shown.err], [0, ""]);
			const changes = {
				created: false,
				unbanned: true,
				password: true,
				owner: false,
				sessions: open,
				renewals: 1,
				other_owners: 0,
			};
			assert.deepEqual(JSON.parse(shown.out), {
				user: "owner-user",
				...changes,
			});
			assert.deepEqual(await state(), before);

			const password = newPassword();
			const done = await cli(
				mail("Owner"),
				["--instance", instance, ...said],
				password,
			);
			assert.deepEqual([done.code, done.err], [0, ""]);
			assert.deepEqual(JSON.parse(done.out), {
				user: "owner-user",
				...changes,
				roles_before: ["owner"],
			});
			for (const text of [done.out, done.err, shown.out])
				assert.ok(!text.includes(password), "the password is not printed");
			const audits = await owner`
				SELECT a.actor, a.kind, a.subject, a.org_id, a.detail,
					(SELECT jsonb_agg(jsonb_build_array(p.field, p.user_id, p.value)) FROM auth_audit_private p WHERE p.audit_id = a.id) AS private
				FROM auth_audit a ORDER BY a.id DESC LIMIT 2`;
			assert.deepEqual(
				audits.map((row) => ({ ...row })),
				[
					{
						actor: "system:owner-command",
						kind: "owner.recover",
						subject: "user:owner-user",
						org_id: "platform-org",
						detail: {
							org: "platform-org",
							by: BY,
							...changes,
							roles_before: ["owner"],
						},
						private: [["reason", "owner-user", REASON]],
					},
					{
						actor: "system:owner-command",
						kind: "session.end",
						subject: "user:owner-user",
						org_id: null,
						detail: {
							by: "system",
							why: "owner_recover",
							sessions: open,
							renewals: 1,
							apps: ["gateway"],
						},
						private: null,
					},
				],
			);
			// In no row of any table, plain.
			for (const { name } of await owner`
				SELECT oid::regclass::text AS name FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'`)
				assert.equal(
					await rows(
						owner`SELECT count(*)::int AS n FROM ${owner.unsafe(name)} t WHERE strpos(t::text, ${password}) > 0`,
					),
					0,
					name,
				);

			// What was signed in is not, at the next question.
			assert.equal(await signedIn(browser), false);
			assert.equal(await why(await byKey(), 403), "session_not_live");
			assert.equal(
				await why(await decision(caller, bearer, "platform-org"), 403),
				"session_not_live",
			);
			assert.deepEqual(
				await owner`SELECT * FROM session WHERE "userId" <> 'owner-user'`,
				others,
			);
			// And they are an owner who works.
			const { target } = await authorize(gateway, "");
			await expect(
				await signIn({
					email: mail("owner"),
					password: old,
					oauth_query: target.search.slice(1),
				}),
				401,
			);
			const back = await passwordCookie(gateway, mail("owner"), password);
			await expect(
				await provision(
					{ app: "after", audience: "https://after.test" },
					as({ cookie: back }),
				),
				201,
			);
		},
		30_000,
	);

	await scenario("other-roles-and-other-owners-stay", async () => {
		const browser = await cookie("owner-user");
		assert.equal(await passwordOf("bob"), undefined);
		await owner`UPDATE member SET role='auditor,member' WHERE "userId"='bob'`;
		const answer = await recover(mail("bob"));
		assert.deepEqual(answer, {
			user: "bob",
			created: false,
			unbanned: false,
			password: true,
			owner: true,
			sessions: 0,
			renewals: 0,
			other_owners: 1,
			roles_before: ["auditor", "member"],
		});
		assert.equal(await rolesOf("bob"), "auditor,member,owner");
		assert.equal(await rolesOf("owner-user"), "owner");
		assert.equal(await signedIn(browser), true);
		// Again, with an end to the ban that is over: the sign-in can't lift it.
		await owner`UPDATE "user" SET banned=true, "banExpires"=now() - interval '1 hour' WHERE id='bob'`;
		const password = newPassword();
		assert.equal((await recover(mail("bob"), { password })).unbanned, true);
		assert.equal(await rolesOf("bob"), "auditor,member,owner", "once");
		await passwordCookie(gateway, mail("bob"), password);
	});

	await scenario(
		"a-sign-in-with-the-old-password-waits-for-the-recovery",
		async () => {
			const old = newPassword();
			await recover(mail("bob"), { password: old });
			let release!: () => void;
			const held = new Promise<void>((done) => {
				release = done;
			});
			let atTheSeam!: () => void;
			const seam = new Promise<void>((done) => {
				atTheSeam = done;
			});
			const recovery = recover(mail("bob"), {
				seams: {
					locked: async () => {
						atTheSeam();
						await held;
					},
				},
			});
			try {
				await seam;
				// The password is the recovery's already, its sessions not ended yet.
				const signingIn = passwordCookie(gateway, mail("bob"), old);
				const early = await Promise.race([
					signingIn.then(
						() => "signed in",
						() => "refused",
					),
					new Promise<string>((done) => setTimeout(() => done("waiting"), 500)),
				]);
				assert.equal(early, "waiting", "the sign-in waits for the user's row");
				release();
				await recovery;
				// Once its wait is over the hash is read again: the recovery's password
				// stands, and that sign-in is refused.
				await assert.rejects(signingIn, /409/);
			} finally {
				release();
				await recovery.catch(() => undefined);
			}
		},
		30_000,
	);

	await scenario("an-address-stored-with-capitals", async () => {
		const password = newPassword();
		const context = await bootstrap.auth.$context;
		await owner`
			INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt")
			VALUES ('caps', 'Caps', 'Caps@Identity.invalid', true, now(), now())`;
		await owner`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
			VALUES ('caps-account', 'caps', 'credential', 'caps', ${await context.password.hash("another-password-1")}, now(), now())`;
		// Found whatever the case, and stored as sign-in looks for it.
		const made = await recover("Caps@Identity.invalid", { password });
		assert.equal(made.user, "caps");
		assert.equal(
			(await owner`SELECT email FROM "user" WHERE id = 'caps'`)[0].email,
			"caps@identity.invalid",
		);
		await passwordCookie(gateway, "caps@identity.invalid", password);
	});

	await scenario("somebody-new-and-somebody-of-another-org", async () => {
		const password = newPassword();
		const made = await recover("New.Person@identity.invalid", { password });
		assert.equal(made.created, true);
		assert.equal(await rolesOf(made.user), "owner");
		await passwordCookie(gateway, mail("new.person"), password);
		// She has a page that asks for another password, and a lock from before:
		// the recovery ends both, so none is carried over to its password.
		const tag = `email:${emailTag(await secrets(), mail("alice"))}`;
		await owner`INSERT INTO auth_password_token(token_hash, user_id, expires_at) VALUES ('a-page-for-alice', 'alice', now() + interval '1 day')`;
		await owner`INSERT INTO auth_signin_throttle(subject, device, failures, window_start, streak, updated_at) VALUES (${tag}, '', 10, now(), 10, now())`;
		const alice = await recover(mail("alice"));
		assert.equal(
			(
				await owner`SELECT count(*)::int AS n FROM auth_password_token WHERE user_id = 'alice'`
			)[0].n,
			0,
		);
		assert.equal(
			(
				await owner`SELECT count(*)::int AS n FROM auth_signin_throttle WHERE subject = ${tag}`
			)[0].n,
			0,
		);
		assert.deepEqual([alice.created, alice.owner], [false, true]);
		assert.equal(await rolesOf("alice"), "owner");
		// Only there: what she is elsewhere stays.
		const [{ role }] =
			await owner`SELECT role FROM member WHERE "userId"='alice' AND "organizationId"='acme'`;
		assert.equal(role, "engineer");
	});

	await scenario("another-database-is-not-read", async () => {
		const wrong = `inst_${"0b".repeat(16)}`;
		await owner.begin(async (tx) => {
			// Whoever reads one of these waits, and the case ends.
			await tx`LOCK TABLE "user", account, member, session, auth_platform, auth_audit IN ACCESS EXCLUSIVE MODE`;
			for (const args of [["--show"], said]) {
				const { code, out, err } = await cli(
					mail("owner"),
					["--instance", wrong, ...args],
					args === said ? newPassword() : "",
				);
				assert.deepEqual([code, out, err], [1, "", "wrong_instance\n"]);
			}
		});
		await refused(
			() => recover(mail("owner"), { origin: "https://copy.invalid" }),
			/^Error: This database belongs to /,
		);
		// Nor a restored one: first it is opened again.
		const [{ sealed_table }] =
			await owner`SELECT sealed_table FROM auth_instance`;
		await owner`UPDATE auth_instance SET sealed_table=0`;
		await refused(() => recover(mail("owner")), /database_restored/);
		await owner`UPDATE auth_instance SET sealed_table=${sealed_table}`;
	});

	await scenario(
		"what-is-refused-changes-nothing",
		async () => {
			for (const [more, reason] of [
				[{ by: "" }, /--by <your name> required/],
				[{ by: "rowan@example.com" }, /--by: a name/],
				[{ by: "a\nb" }, /--by: a name/],
				[{ reason: "" }, /invalid_reason/],
				[{ email: "nobody" }, /not an email sign-in accepts/],
				[{ password: "elevenchars" }, /at least 15 characters/],
				[{ password: "x".repeat(129) }, /128 characters/],
				[{ password: "with a\nline break" }, /line breaks/],
				[{ org: "acme" }, /platform_org_pinned/],
				[{ sql: runtimeSql }, /owner_login_required/],
			] as const)
				await refused(() => recover(mail("owner"), more), reason);
			await refused(
				() =>
					showOwner({
						sql: runtimeSql,
						origin,
						org: "platform-org",
						instance: String(instance),
						email: mail("owner"),
					}),
				/owner_login_required/,
			);
			const before = await state();
			const typed = newPassword();
			for (const args of [
				[],
				said,
				["--instance", instance],
				["--instance", instance, "--by", BY],
				["--instance", instance, "--reason", REASON],
				["--instance", instance, ...said, typed],
				["--instance", instance, ...said, "--password", typed],
			]) {
				const { code, out, err } = await cli(mail("owner"), args, typed);
				assert.equal(code, 1);
				assert.equal(out, "");
				assert.match(err, /^Usage: /);
				assert.ok(!err.includes(typed), "what was typed is not repeated");
			}
			// The service's own login.
			const theirs = await cli(
				mail("owner"),
				["--instance", instance, ...said],
				typed,
				{ STELLARC_AUTH_OWNER_DATABASE_URL: runtimeDsn },
			);
			assert.deepEqual(
				[theirs.code, theirs.out, theirs.err],
				[1, "", "owner_login_required\n"],
			);
			assert.deepEqual(await state(), before);
		},
		30_000,
	);

	await scenario("without-its-audit-row-nothing-changes", async () => {
		await cookie("bob");
		await owner`UPDATE "user" SET banned=true WHERE id='bob'`;
		for (const kind of ["owner.recover", "session.end"]) {
			await owner.unsafe(
				`ALTER TABLE auth_audit ADD CONSTRAINT never CHECK (kind <> '${kind}') NOT VALID`,
			);
			const before = await state();
			assert.equal(await sqlState(() => recover(mail("bob"))), "23514");
			assert.deepEqual(await state(), before, kind);
			// PostgreSQL's own words hold the row.
			const { err } = await cli(
				mail("bob"),
				["--instance", instance, ...said],
				newPassword(),
			);
			assert.equal(err, "Database error 23514\n");
			await owner`ALTER TABLE auth_audit DROP CONSTRAINT never`;
		}
		await owner`UPDATE "user" SET banned=false WHERE id='bob'`;
		// PostgreSQL keeps the number of the undone delete in the rows, where the look at
		// all audit rows would read when they were written.
		await owner`DELETE FROM session WHERE "userId"='bob'`;
	});

	await scenario("two-at-once-make-two-owners-in-turn", async () => {
		await owner`UPDATE member SET role='member' WHERE "organizationId"='platform-org' AND "userId" <> 'owner-user'`;
		const waiting = async (n: number) => {
			for (let i = 0; i < 100; i++) {
				const [row] = await owner`
					SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted`;
				if (row.n === n) return;
				await Bun.sleep(20);
			}
			throw new Error(`not ${n} waiting`);
		};
		const other = await openDatabase(ownerDsn, { maxConnections: 2 });
		try {
			let both: ReturnType<typeof recover>[] = [];
			await owner.begin(async (tx) => {
				// A change to the platform org's members: the first waits for it, and the
				// second for the first.
				await orgLock("platform-org")(tx);
				both = [recover(mail("one")), recover(mail("two"), { sql: other.sql })];
				await waiting(2);
				const [{ n }] = await tx`
					SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted
						AND objid = (hashtext('stellarc-auth:owner-bootstrap')::bigint & 4294967295)::oid`;
				assert.equal(n, 1, "one lock for whoever makes an owner");
			});
			const answers = await Promise.all(both);
			assert.deepEqual(answers.map((one) => one.other_owners).sort(), [1, 2]);
			for (const { user } of answers) {
				assert.equal(await rolesOf(user), "owner");
				assert.ok(await passwordOf(user));
			}
		} finally {
			await other.close();
		}
	});

	await scenario(
		"a-migration-makes-the-first-owner-only",
		async () => {
			await owner.unsafe("CREATE DATABASE door");
			const dsn = inDatabase(ownerDsn, "door");
			const door = postgres(dsn, { max: 1, onnotice: () => {} });
			const { sql, close } = await openDatabase(dsn, { maxConnections: 2 });
			const database = new Pool({ connectionString: dsn, max: 1 });
			const first = "first@identity.invalid";
			const migrate = (email: string) =>
				migrateAuth({
					origin,
					secret,
					database,
					sql,
					runtimeRole: roleName,
					platformOrg: "platform-org",
					owner: { email, password: newPassword() },
				});
			const members = () =>
				door`SELECT u.email, m.role FROM member m JOIN "user" u ON u.id = m."userId"`.then(
					(all) => all.map(({ email, role }) => `${email} ${role}`),
				);
			try {
				await migrate(first);
				assert.deepEqual(await members(), [`${first} owner`]);
				for (const lost of [
					"DELETE FROM member",
					`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") SELECT 'm', 'platform-org', id, 'admin,member', now() FROM "user"`,
				]) {
					await door.unsafe(lost);
					const before = await members();
					for (const email of [first, "second@identity.invalid"])
						await assert.rejects(migrate(email), /owner_recovery_required/);
					assert.deepEqual(await members(), before);
				}
				// Without an owner's address it migrates as always.
				await migrateAuth({
					origin,
					secret,
					database,
					sql,
					runtimeRole: roleName,
					platformOrg: "platform-org",
				});
				const [{ id }] = await door`SELECT id FROM auth_instance`;
				await recover(first, { sql, database, instance: String(id) });
				assert.deepEqual(await members(), [`${first} admin,member,owner`]);
				// The owner's own address again changes nothing, as before.
				await migrate(first);
				await assert.rejects(
					migrate("second@identity.invalid"),
					/platform_owner_exists/,
				);
				// Also when the only record of an owner is a recovery.
				await door`DELETE FROM auth_audit WHERE kind='owner.bootstrap'`;
				await door`DELETE FROM member`;
				await assert.rejects(migrate(first), /owner_recovery_required/);
				assert.deepEqual(await auditFaults(door), []);
			} finally {
				await door.end();
				await close();
				await database.end();
			}
		},
		30_000,
	);
});
