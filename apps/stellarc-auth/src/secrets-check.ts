import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { exportJWK, generateKeyPair } from "jose";
import { Pool } from "pg";
import postgres from "postgres";
import {
	type App,
	as,
	authorize,
	basic,
	call,
	callback,
	check,
	cookie,
	createRuntimeRole,
	env,
	everything,
	exchange,
	expect,
	fixture,
	form,
	grantAlice,
	json,
	live,
	machine,
	migrate,
	migrateTo,
	origin,
	owner,
	ownerDsn,
	ownerPool,
	ownerSql,
	roleName,
	rootEmail,
	rootPassword,
	rows,
	runtime,
	runtimeDsn,
	scenario,
	secret,
	seed,
	sqlState,
	userToken,
	withGateway,
} from "./check-harness";
import { openDatabase, transaction } from "./db";
import { stellarcIssuer } from "./issuer";
import { keysCommand } from "./keys-command";
import { stellarcAuthApp } from "./main";
import { migrateAuth } from "./migrate";
import {
	addSecret,
	dropSecrets,
	loadSecrets,
	secretsOf,
	slotOf,
	wrap,
} from "./secrets";

const second = "the-second-secret-9876543210-zyxwvutsrqponmlkjihgf";
const third = "the-third-secret-1357924680-qwertyuiopasdfghjklzxcv";
const BY = ["--by", "Rowan of operations"];
const command = (
	args: string[],
	outer: string | undefined,
	next?: string,
	extra = {},
) =>
	keysCommand(args, {
		STELLARC_AUTH_OWNER_DATABASE_URL: ownerDsn,
		STELLARC_AUTH_SECRET: outer,
		STELLARC_AUTH_SECRET_NEW: next,
		...extra,
	}) as Promise<Record<string, unknown>>;
const add = (outer: string, next?: string) =>
	command(["secret", "add", ...BY], outer, next);
const drop = (outer: string) => command(["secret", "drop", ...BY], outer);
const slots = async () =>
	(
		await owner`SELECT version, slot FROM auth_secret ORDER BY version, slot`
	).map((row) => `${row.version} ${row.slot}`);
const starts = (outer: string) =>
	stellarcAuthApp(
		{ ...env, STELLARC_AUTH_SECRET: outer },
		{ plugins: [fixture] },
	);
const refusal = /STELLARC_AUTH_SECRET does not open this database/;
/** Every row of a database, as text. */
const dump = async (db: postgres.Sql) => {
	let all = "";
	for (const { name } of await db`
		SELECT oid::regclass::text AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)
		for (const {
			row,
		} of await db`SELECT t::text AS row FROM ${db.unsafe(name)} t`)
			all += `${name} ${row}\n`;
	return all;
};
/** The first bytes too, and as hex: a part of a secret is one as well. */
const inside = (text: string, value: string) =>
	[
		value,
		value.slice(0, 20),
		Buffer.from(value).toString("hex"),
		Buffer.from(value).toString("base64").slice(0, 24),
	].some((form) => text.includes(form));

await check(async () => {
	await createRuntimeRole();
	// As the build before the step left it: everything made with the one secret.
	await migrateTo("import-links");
	const pair = await generateKeyPair("EdDSA", { extractable: true });
	const privateKey = await exportJWK(pair.privateKey);
	await owner`INSERT INTO jwks ${owner({
		id: "early",
		publicKey: JSON.stringify(await exportJWK(pair.publicKey)),
		privateKey: JSON.stringify(
			await symmetricEncrypt({ key: secret, data: JSON.stringify(privateKey) }),
		),
		alg: "EdDSA",
		crv: "Ed25519",
		createdAt: new Date(),
	})}`;

	await scenario(
		"an-update-with-the-wrong-secret-changes-nothing",
		async () => {
			const before = await everything();
			const wrong = (outer: string) =>
				migrateAuth({
					origin,
					secret: outer,
					database: ownerPool,
					sql: ownerSql,
					runtimeRole: roleName,
				});
			await assert.rejects(
				wrong(second),
				/not the one that the signing key was/,
			);
			await assert.rejects(wrong("short"), /at least 32 characters/);
			assert.deepEqual(await everything(), before);
		},
	);

	await scenario("two-secrets-made-these-keys-changes-nothing", async () => {
		// The newest key under the right secret, an older one under another:
		// the newest opening says nothing about the rest, and an app's secret
		// may have been made with the one that made the older key. Nothing is
		// written, with either secret.
		const other = await generateKeyPair("EdDSA", { extractable: true });
		await owner`INSERT INTO jwks ${owner({
			id: "older",
			publicKey: JSON.stringify(await exportJWK(other.publicKey)),
			privateKey: JSON.stringify(
				await symmetricEncrypt({
					key: second,
					data: JSON.stringify(await exportJWK(other.privateKey)),
				}),
			),
			alg: "EdDSA",
			crv: "Ed25519",
			createdAt: new Date(Date.now() - 60_000),
		})}`;
		const before = await everything();
		for (const outer of [secret, second])
			await assert.rejects(
				migrateAuth({
					origin,
					secret: outer,
					database: ownerPool,
					sql: ownerSql,
					runtimeRole: roleName,
				}),
				/signing key|not an older one/,
			);
		assert.deepEqual(await everything(), before);
		await owner`DELETE FROM jwks WHERE id = 'older'`;
	});

	await migrate();
	await scenario(
		"a-database-in-use-keeps-its-secret-as-the-first",
		async () => {
			assert.deepEqual(await slots(), [`1 ${slotOf(secret)}`]);
			const inner = await loadSecrets(ownerSql, secret);
			assert.deepEqual(inner.library, {
				secrets: [{ version: 1, value: secret }],
				secret,
			});
			// As the build before stored it, so that a secret of then is good.
			assert.equal(
				inner.hashClientSecret("x"),
				createHmac("sha256", secret)
					.update("stellarc-auth client secret: x")
					.digest("base64url"),
			);
			// Again, and nothing is written. With another secret nothing runs.
			const before = await everything();
			await migrate();
			await assert.rejects(
				migrateAuth({
					origin,
					secret: second,
					database: ownerPool,
					sql: ownerSql,
					runtimeRole: roleName,
				}),
				refusal,
			);
			assert.deepEqual(await everything(), before);
		},
	);

	await scenario("a-new-database-gets-a-secret-of-its-own", async () => {
		await owner`CREATE DATABASE fresh`;
		const url = new URL(ownerDsn);
		url.pathname = "/fresh";
		const fresh = postgres(url.toString(), { max: 1, onnotice: () => {} });
		const { sql, close } = await openDatabase(url.toString(), {
			maxConnections: 1,
		});
		const pool = new Pool({ connectionString: url.toString(), max: 1 });
		try {
			await migrateAuth({
				origin,
				secret,
				database: pool,
				sql,
				platformOrg: "platform-org",
				owner: { email: rootEmail, password: rootPassword },
			});
			const inner = await loadSecrets(sql, secret);
			assert.match(inner.signing, /^[0-9a-f]{64}$/);
			const [key] = await fresh`SELECT "privateKey" FROM jwks`;
			await assert.rejects(
				symmetricDecrypt({
					key: { keys: new Map([[1, secret]]), currentVersion: 1 },
					data: JSON.parse(key.privateKey),
				}),
			);
			const text = await dump(fresh);
			assert.ok(text.includes(slotOf(secret)), "the whole database");
			for (const value of [secret, inner.signing])
				assert.ok(!inside(text, value), "a secret is in the database");
			await fresh`DELETE FROM auth_secret`;
			await assert.rejects(
				loadSecrets(sql, secret),
				/has no instance secret: run the owner migration/,
			);
			// Lost, it is not made again: the key would be of no use.
			await assert.rejects(
				migrateAuth({ origin, secret, database: pool, sql }),
				/not the one that the signing key was/,
			);
		} finally {
			await fresh.end();
			await close();
			await pool.end();
		}
	});

	await seed();
	const { gateway, ownerCookie } = await withGateway();
	await grantAlice();
	await expect(
		await call("PATCH", "/v1/apps/gateway/settings", {
			headers: as({ cookie: ownerCookie }),
			body: { app_sessions: true },
		}),
		200,
	);
	const inner = await loadSecrets(ownerSql, secret);

	await scenario("a-sealed-value-opens-for-its-own-row-only", async () => {
		const sealed = await inner.seal("connection:a", "hunter2-hunter2");
		assert.ok(!inside(sealed, "hunter2-hunter2"));
		assert.equal(await inner.open("connection:a", sealed), "hunter2-hunter2");
		assert.notEqual(
			await inner.seal("connection:a", "hunter2-hunter2"),
			sealed,
		);
		for (const purpose of ["connection:b", "authenticator:a", "connection:a "])
			await assert.rejects(inner.open(purpose, sealed), /./, purpose);
		for (const purpose of ["connection", "connection:", ":a", ""]) {
			await assert.rejects(inner.seal(purpose, "x"), /for one row/, purpose);
			await assert.rejects(inner.open(purpose, sealed), /for one row/, purpose);
		}
		// With a second version: each value with the one that it names, or not at all.
		const newer = "a-second-inner-one-0123456789-abcdefghij";
		const both = secretsOf([
			...inner.library.secrets,
			{ version: 2, value: newer },
		]);
		assert.equal(await both.open("connection:a", sealed), "hunter2-hunter2");
		const later = await both.seal("connection:a", "x");
		assert.match(later, /^\$ba\$2\$/);
		assert.equal(await both.open("connection:a", later), "x");
		await assert.rejects(inner.open("connection:a", later), /version 2/);
		for (const moved of [
			sealed.replace("$ba$1$", "$ba$2$"),
			later.replace("$ba$2$", "$ba$1$"),
			sealed.replace("$ba$1$", ""),
			later.replace("$ba$2$", ""),
			"",
		])
			await assert.rejects(both.open("connection:a", moved), /./, moved);
		// What is compared with what was made before never changes; what signs does.
		assert.equal(both.hashClientSecret("x"), inner.hashClientSecret("x"));
		assert.deepEqual(both.stableKey("a cookie"), inner.stableKey("a cookie"));
		assert.notDeepEqual(inner.stableKey("a cookie"), inner.stableKey("a tag"));
		assert.equal(both.signing, newer);
		assert.equal(both.library.secrets[0].version, 2);
		assert.equal(both.library.secret, secret);
	});

	await scenario("what-does-not-fit-adds-and-drops-nothing", async () => {
		const before = [
			await everything(),
			await rows(owner`SELECT count(*)::int AS n FROM auth_audit`),
		];
		for (const [work, why] of [
			[() => add(second, third), refusal],
			[() => add(secret, "too-short"), /SECRET_NEW must be at least 32/],
			[() => add(secret), /Missing STELLARC_AUTH_SECRET_NEW/],
			[() => add(secret, secret), /same_secret/],
			[() => drop(second), refusal],
			// Spaces count: this is another secret.
			[() => drop(`${secret} `), refusal],
			[() => drop(secret), /nothing_to_drop/],
			// Asked again in the transaction: the command looked before it.
			[
				() => transaction(ownerSql, dropSecrets(ownerSql, second, "user:x")),
				refusal,
			],
			[() => command(["secret", "add"], secret, second), /Usage/],
			[() => command(["secret", "drop"], secret), /Usage/],
		] as const)
			await assert.rejects(work(), why);
		await assert.rejects(starts(second), refusal);
		assert.deepEqual(
			[
				await everything(),
				await rows(owner`SELECT count(*)::int AS n FROM auth_audit`),
			],
			before,
		);
	});

	await scenario(
		"nobody-notices-that-the-secret-changes",
		async () => {
			const alice = await cookie("alice");
			// A page that somebody has open, at the sign-in.
			const { target, verifier } = await authorize(gateway, "");
			assert.equal(target.pathname, "/v1/sign-in");
			const key = String(
				(
					await json(
						await expect(
							await call("POST", "/v1/sessions", {
								headers: {
									authorization: `Bearer ${await machine(gateway)}`,
								},
								body: { token: await userToken(gateway, alice) },
							}),
							201,
						),
					)
				).session,
			);
			const sealed = await inner.seal("connection:a", "kept");
			const token = await userToken(gateway, alice);
			const ask = (app: App, path: string, init: RequestInit) =>
				app.handler(new Request(`${origin}${path}`, init));
			/** All that was there before, at this process. */
			const works = async (app: App, outer: string) => {
				const signedIn = await ask(app, "/api/auth/get-session", {
					headers: { cookie: alice, "sec-fetch-site": "same-origin" },
				});
				assert.ok(await signedIn.json(), "the session cookie");
				await expect(await ask(app, `/v1/sign-in${target.search}`, {}), 200);
				const own = await expect(
					await ask(app, "/api/auth/oauth2/token", {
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
					200,
				);
				const { access_token } = await json(own);
				for (const body of [
					{ session: key, org: "acme" },
					{ token, org: "acme" },
				])
					await expect(
						await ask(app, "/v1/decisions/authorization", {
							method: "POST",
							headers: {
								authorization: `Bearer ${access_token}`,
								"content-type": "application/json",
							},
							body: JSON.stringify(body),
						}),
						200,
					);
				const now = await loadSecrets(ownerSql, outer);
				assert.equal(await now.open("connection:a", sealed), "kept");
			};
			await works(live(), secret);

			const added = await add(secret, second);
			assert.equal(added.added, slotOf(second));
			const two = [slotOf(secret), slotOf(second)].sort();
			assert.deepEqual(
				await slots(),
				two.map((slot) => `1 ${slot}`),
			);
			await assert.rejects(add(secret, second), /already_added/);
			// One process on each, and what one signs the other takes.
			const [old, young] = await Promise.all([secret, second].map(starts));
			try {
				await works(old, secret);
				await works(young, second);
			} finally {
				await old.dispose();
			}
			await drop(second);
			assert.deepEqual(await slots(), [`1 ${slotOf(second)}`]);
			await assert.rejects(starts(secret), refusal);
			try {
				await works(young, second);
			} finally {
				await young.dispose();
			}
			const after = await starts(second);
			try {
				await works(after, second);
				// The page from the beginning: they sign in on it, and it goes on.
				await owner`
					INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
					VALUES ('alice', 'alice', 'credential', 'alice', ${await (await live().auth.$context).password.hash(rootPassword)}, now(), now())`;
				const signedIn = await ask(after, "/v1/sign-in", {
					method: "POST",
					headers: {
						origin,
						"sec-fetch-site": "same-origin",
						"content-type": "application/x-www-form-urlencoded",
					},
					body: form({
						email: "alice@identity.invalid",
						password: rootPassword,
						oauth_query: target.search.slice(1),
					}),
				});
				const to = new URL(
					String((await expect(signedIn, 303)).headers.get("location")),
				);
				assert.equal(`${to.origin}${to.pathname}`, callback);
				await exchange(gateway, {
					code: String(to.searchParams.get("code")),
					verifier,
				});
			} finally {
				await after.dispose();
			}
			// The migration goes on with it too, and makes no second one.
			await migrateAuth({
				origin,
				secret: second,
				database: ownerPool,
				sql: ownerSql,
				runtimeRole: roleName,
			});
			assert.deepEqual(await slots(), [`1 ${slotOf(second)}`]);
			assert.deepEqual(
				(
					await owner`SELECT actor, kind, subject, detail FROM auth_audit WHERE kind LIKE 'secret.%' ORDER BY id`
				).map((row) => ({ ...row })),
				[
					{
						actor: "system:owner-command",
						kind: "secret.add",
						subject: "platform",
						detail: {
							by: "Rowan of operations",
							slot: slotOf(second),
							beside: [slotOf(secret)],
						},
					},
					{
						actor: "system:owner-command",
						kind: "secret.drop",
						subject: "platform",
						detail: {
							by: "Rowan of operations",
							kept: slotOf(second),
							dropped: [slotOf(secret)],
						},
					},
				],
			);
		},
		60_000,
	);

	await scenario("every-version-has-every-slot-or-none-goes", async () => {
		// As a break-in would add one (23-5).
		const value = "a-second-inner-one-0123456789-abcdefghij";
		await owner`INSERT INTO auth_secret(version, slot, wrapped) VALUES (2, ${slotOf(second)}, ${await wrap(second, { version: 2, value })})`;
		await add(second, third);
		assert.deepEqual(
			await slots(),
			[1, 2].flatMap((version) =>
				[slotOf(second), slotOf(third)]
					.sort()
					.map((slot) => `${version} ${slot}`),
			),
		);
		const now = await loadSecrets(ownerSql, third);
		assert.equal(now.signing, value);
		assert.equal(now.library.secret, secret);
		await owner`DELETE FROM auth_secret WHERE version = 1 AND slot = ${slotOf(third)}`;
		const before = await everything();
		await assert.rejects(drop(third), refusal);
		await assert.rejects(starts(third), refusal);
		assert.deepEqual(await everything(), before);
		await drop(second);
		// Moved to another version, a row opens nothing.
		await owner`DELETE FROM auth_secret WHERE version = 2`;
		await owner`UPDATE auth_secret SET version = 2`;
		await assert.rejects(loadSecrets(ownerSql, second), /is damaged/);
		await owner`UPDATE auth_secret SET version = 1`;
		assert.equal((await loadSecrets(ownerSql, second)).signing, secret);
	});

	await scenario("no-slot-is-added-behind-a-drop", async () => {
		// `third` is there beside `second`. While all but `third` goes, `second` adds.
		await add(second, third);
		const by = "Rowan of operations";
		const { sql: other, close } = await openDatabase(ownerDsn, {
			maxConnections: 1,
		});
		let running: Promise<PromiseSettledResult<unknown>[]> | undefined;
		const waiting = async (n: number) => {
			let seen = 0;
			for (let i = 0; i < 100 && seen < n; i++) {
				await Bun.sleep(20);
				seen = await rows(owner`
					SELECT count(*)::int AS n FROM pg_stat_activity
					WHERE application_name = 'stellarc-auth' AND cardinality(pg_blocking_pids(pid)) > 0`);
			}
			assert.equal(seen, n, "they wait");
		};
		try {
			await owner.begin(async (tx) => {
				await tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`;
				const dropping = transaction(
					ownerSql,
					dropSecrets(ownerSql, third, by),
				);
				await waiting(1);
				const adding = transaction(other, addSecret(other, second, secret, by));
				running = Promise.allSettled([dropping, adding]);
				await waiting(2);
			});
			const [dropped, added] = (await running) ?? [];
			assert.equal(dropped?.status, "fulfilled");
			assert.equal(added?.status, "rejected");
			assert.deepEqual(await slots(), [`1 ${slotOf(third)}`]);
		} finally {
			await close();
		}
		await add(third, secret);
		await drop(secret);
	});

	await scenario("the-environment-of-better-auth-changes-nothing", async () => {
		const name = "BETTER_AUTH_SECRETS";
		process.env[name] = `7:${third}`;
		try {
			await assert.rejects(starts(secret), /BETTER_AUTH_SECRETS must not/);
			await assert.rejects(add(secret, second), /BETTER_AUTH_SECRETS must not/);
			// And if nobody refused it:
			const { auth } = stellarcIssuer({
				origin,
				secrets: inner,
				database: ownerPool,
				resources: [],
				isPlatformOwner: async () => false,
				effectivePermissions: async () => [],
			});
			const context = await auth.$context;
			assert.equal(context.secret, inner.signing);
			assert.deepEqual(context.secretConfig, {
				keys: new Map([[1, inner.signing]]),
				currentVersion: 1,
				legacySecret: inner.signing,
			});
		} finally {
			delete process.env[name];
		}
	});

	await scenario("the-service-only-reads-it", async () => {
		assert.equal(
			await rows(runtime`SELECT count(*)::int AS n FROM auth_secret`),
			1,
		);
		for (const statement of [
			"INSERT INTO auth_secret VALUES (2, '0000000000000000', 'x')",
			...[
				"version = 2",
				"slot = slot",
				"wrapped = 'x'",
				"created_at = now()",
			].map((set) => `UPDATE auth_secret SET ${set}`),
			"DELETE FROM auth_secret",
			"TRUNCATE auth_secret",
		])
			assert.equal(
				await sqlState(() => runtime.unsafe(statement)),
				"42501",
				statement,
			);
	});

	await scenario(
		"no-secret-is-in-the-database-or-in-what-is-said",
		async () => {
			// The commands and the service as processes, with all that they print.
			let said = "";
			const run = async (file: string, args: string[], change = {}) => {
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						`${import.meta.dir}/${file}`,
						...args,
					],
					{
						env: {
							...env,
							STELLARC_AUTH_PORT: "0",
							STELLARC_AUTH_OWNER_DATABASE_URL: ownerDsn,
							...change,
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const read = async (stream: ReadableStream<Uint8Array>) => {
					for await (const part of stream) {
						const text = new TextDecoder().decode(part);
						said += text;
						if (text.includes("listening on")) child.kill("SIGTERM");
					}
				};
				await Promise.all([read(child.stdout), read(child.stderr)]);
				return child.exited;
			};
			const both = { STELLARC_AUTH_SECRET_NEW: second };
			const next = { STELLARC_AUTH_SECRET: second };
			assert.equal(
				await run("keys-command.ts", ["secret", "add", ...BY], both),
				0,
				said,
			);
			assert.equal(
				await run("keys-command.ts", ["secret", "add", ...BY], both),
				1,
			);
			assert.equal(await run("keys-command.ts", ["rotate", ...BY]), 0);
			assert.equal(
				await run("keys-command.ts", ["replace", "--yes", ...BY]),
				0,
			);
			assert.equal(await run("main.ts", [], next), 0, said);
			assert.equal(
				await run("keys-command.ts", ["secret", "drop", ...BY], next),
				0,
			);
			assert.equal(await run("main.ts", []), 1);
			assert.equal(await run("keys-command.ts", ["secret", "drop", ...BY]), 1);
			assert.match(said, /already_added/);
			assert.match(said, refusal);
			assert.match(said, /listening on/);

			const [key] = await owner`SELECT "privateKey" FROM jwks`;
			const plain = await symmetricDecrypt({
				key: { keys: new Map([[1, inner.signing]]), currentVersion: 1 },
				data: JSON.parse(key.privateKey),
			});
			const wrapped = (await owner`SELECT wrapped FROM auth_secret`).map(
				(row) => String(row.wrapped),
			);
			const text = await dump(owner);
			assert.ok(text.includes(wrapped[0]), "the whole database");
			// The first inner one is `secret` here.
			for (const value of [secret, second, third, JSON.parse(plain).d]) {
				assert.ok(!inside(text, value), "in the database");
				assert.ok(!inside(said, value), "in what was said");
			}
			for (const value of [...wrapped, JSON.parse(key.privateKey)])
				assert.ok(!said.includes(value), "a wrapped one was said");
			assert.ok(!text.includes(runtimeDsn));
			await add(second, secret);
			await drop(secret);
		},
		60_000,
	);
});
