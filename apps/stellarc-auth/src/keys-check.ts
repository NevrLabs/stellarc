import assert from "node:assert/strict";
import { connect, createServer, type Socket } from "node:net";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { decodeJwt, exportJWK, generateKeyPair } from "jose";
import {
	basic,
	build,
	check,
	cookie,
	decision,
	env,
	expect,
	form,
	grantAlice,
	json,
	live,
	machine,
	manifest,
	migrate,
	mint,
	origin,
	owner,
	ownerDsn,
	ownerPool,
	roleName,
	rows,
	runtimeDsn,
	scenario,
	secret,
	start,
	userToken,
	why,
	withGateway,
} from "./check-harness";
import { openDatabase } from "./db";
import { stellarcIssuer } from "./issuer";
import { assertSigns, PROBE } from "./keys";
import { migrateAuth } from "./migrate";

type Env = Record<string, string | undefined>;
/** `bun main.ts` itself, and everything it says. */
function run(change: Env = {}) {
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", `${import.meta.dir}/main.ts`],
		{
			env: { ...env, STELLARC_AUTH_PORT: "0", ...change },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stop = setTimeout(() => child.kill("SIGKILL"), 40_000);
	let said = "";
	const read = async (stream: ReadableStream<Uint8Array>) => {
		for await (const part of stream) said += new TextDecoder().decode(part);
	};
	const done = Promise.all([
		read(child.stdout),
		read(child.stderr),
		child.exited,
	]).then(([, , exit]) => {
		clearTimeout(stop);
		return { exit, said };
	});
	return {
		done,
		/** Its port, once it listens. */
		async port() {
			for (;;) {
				const port = /127\.0\.0\.1:(\d+)/.exec(said)?.[1];
				if (port) return Number(port);
				if (child.exitCode !== null)
					throw new Error(`it did not start: ${(await done).said}`);
				await Bun.sleep(20);
			}
		},
		stop() {
			child.kill("SIGTERM");
			return done;
		},
	};
}

await check(async () => {
	const { apps } = await start();
	const { gateway, gatewayToken } = await withGateway();
	await grantAlice(apps);
	const alice = await cookie("alice");
	const [key] =
		await owner`SELECT id, "publicKey", "privateKey", alg, crv FROM jwks`;
	assert.ok(key, "the owner migration made the signing key");
	const stored = String(key.privateKey);
	const plain = await symmetricDecrypt({
		key: secret,
		data: JSON.parse(stored),
	});
	const otherSecret = "another-secret-9876543210-zyxwvutsrqponmlkjihgfedcba";
	const leaks = [
		secret,
		otherSecret,
		JSON.parse(stored) as string,
		(JSON.parse(plain) as { d: string }).d,
		// Any JWT: each begins with `{"`.
		"eyJ",
	];
	const quiet = (said: string, more: string[] = []) => {
		for (const [i, leak] of [...leaks, ...more].entries())
			assert.ok(!said.includes(leak), `it said secret ${i}`);
	};
	const seal = async (text: string) =>
		JSON.stringify(await symmetricEncrypt({ key: secret, data: text }));
	const restoreKey = () =>
		owner`UPDATE jwks SET "publicKey" = ${key.publicKey}, "privateKey" = ${stored}, alg = ${key.alg}, crv = ${key.crv}, "expiresAt" = NULL`;
	const refused = async (why: RegExp, change: Env = {}, more?: string[]) => {
		const one = run(change);
		// One that starts after all is stopped, and fails here.
		await one.port().then(one.stop, () => {});
		const { exit, said } = await one.done;
		assert.equal(exit, 1, said);
		// The message itself, not the source that Bun prints around the line.
		assert.match(said, new RegExp(`^error: .*${why.source}`, "m"));
		quiet(said, more);
	};

	await scenario(
		"two-at-once-start-with-the-right-secret-and-say-nothing-of-it",
		async () => {
			const both = [run(), run()];
			try {
				for (const port of await Promise.all(both.map((one) => one.port()))) {
					const headers = { host: new URL(origin).host };
					const at = `http://127.0.0.1:${port}`;
					await expect(await fetch(`${at}/health`, { headers }), 200);
					// Another process takes the token it signs: they share one key.
					const answer = await fetch(`${at}/api/auth/oauth2/token`, {
						method: "POST",
						headers: {
							...headers,
							authorization: basic(gateway),
							"content-type": "application/x-www-form-urlencoded",
						},
						body: form({
							grant_type: "client_credentials",
							resource: gateway.audience,
							scope: "apps:register",
						}),
					});
					const { access_token } = await json(await expect(answer, 200));
					assert.equal(
						await why(await decision(String(access_token), "x", "acme"), 401),
						"invalid_token",
						"past the App's own token, to the one it asks about",
					);
				}
			} finally {
				for (const { exit, said } of await Promise.all(
					both.map((one) => one.stop()),
				)) {
					assert.equal(exit, 0, said);
					quiet(said);
				}
			}
			assert.equal(await rows(owner`SELECT count(*)::int AS n FROM jwks`), 1);
		},
		30_000,
	);

	await scenario("another-secret-does-not-start", async () => {
		const other = { STELLARC_AUTH_SECRET: otherSecret };
		await refused(/Cannot sign: STELLARC_AUTH_SECRET is not the one/, other);
		// The library finds our key with ours and signs sessions with the other.
		for (const [name, value] of [
			["BETTER_AUTH_SECRETS", `1:${otherSecret}`],
			["BETTER_AUTH_TRUSTED_ORIGINS", "https://x.auth.invalid"],
		]) {
			const why = new RegExp(`${name} must not be set`);
			await refused(why, { [name]: value });
			process.env[name] = value;
			try {
				await assert.rejects(migrate(), why);
			} finally {
				delete process.env[name];
			}
		}
		// Nothing of it stays behind for the right one.
		await (await build()).dispose();
	});

	await scenario(
		"a-damaged-or-mismatched-key-does-not-start",
		async () => {
			const cipher = JSON.parse(stored) as string;
			const flipped = `${cipher.slice(0, -1)}${cipher.endsWith("0") ? "1" : "0"}`;
			const pair = await generateKeyPair("EdDSA", { extractable: true });
			const otherPrivate = JSON.stringify(await exportJWK(pair.privateKey));
			const otherPublic = JSON.stringify(await exportJWK(pair.publicKey));
			// A parser quotes the word it stumbled over.
			const marker = "privatekeymaterial";
			const sign = /Cannot sign: /;
			const halves = /do not belong together/;
			for (const [column, value, why] of [
				["privateKey", "", sign],
				["privateKey", marker, sign],
				["privateKey", JSON.stringify(flipped), sign],
				["privateKey", await seal(marker), sign],
				["privateKey", await seal(`{"kty":"${marker}"}`), sign],
				["privateKey", await seal(otherPrivate), halves],
				["publicKey", otherPublic, halves],
				// Published for everyone to read.
				["publicKey", plain, halves],
				["publicKey", marker, /Cannot publish the signing keys: /],
			] as const) {
				await owner`UPDATE jwks SET ${owner({ [column]: value })}`;
				try {
					// The router prints what it could not parse of a public one.
					await refused(why, {}, column === "privateKey" ? [marker] : []);
				} finally {
					await restoreKey();
				}
			}
			// It signs and verifies, but nobody takes it: tokens here are EdDSA.
			const other = await generateKeyPair("ES256", { extractable: true });
			await owner`UPDATE jwks SET ${owner({
				publicKey: JSON.stringify(await exportJWK(other.publicKey)),
				privateKey: await seal(
					JSON.stringify(await exportJWK(other.privateKey)),
				),
				alg: "ES256",
				crv: "P-256",
			})}`;
			try {
				await refused(/or it is not an EdDSA key/);
			} finally {
				await restoreKey();
			}
			// The library would make a new one. The runtime role cannot.
			await owner`UPDATE jwks SET "expiresAt" = now() - interval '1 day'`;
			try {
				await refused(/Cannot sign: .* or past its end/);
			} finally {
				await restoreKey();
			}
			await owner`CREATE TABLE kept AS SELECT * FROM jwks`;
			await owner`DELETE FROM jwks`;
			try {
				await refused(/No signing key: run the owner migration/);
				assert.equal(
					await rows(owner`SELECT count(*)::int AS n FROM jwks`),
					0,
					"the service makes no key",
				);
			} finally {
				await owner`INSERT INTO jwks SELECT * FROM kept`;
				await owner`DROP TABLE kept`;
			}
			await (await build()).dispose();
		},
		60_000,
	);

	await scenario(
		"any-right-but-reading-does-not-start-and-the-migration-takes-it-back",
		async () => {
			const role = `"${roleName}"`;
			const [server] =
				await owner`SELECT current_setting('server_version_num')::int >= 170000 AS maintain`;
			const columns = { jwks: '"privateKey"', auth_platform: "org_id" };
			// Written out: a table that left the code's own list would not be missed.
			for (const table of ["jwks", "auth_platform"] as const)
				for (const grant of [
					...["INSERT", "UPDATE", "REFERENCES"].flatMap((right) => [
						`GRANT ${right} ON ${table} TO ${role}`,
						`GRANT ${right} (${columns[table]}) ON ${table} TO ${role}`,
					]),
					...["DELETE", "TRUNCATE", "TRIGGER"].map(
						(right) => `GRANT ${right} ON ${table} TO ${role}`,
					),
					...(server?.maintain
						? [`GRANT MAINTAIN ON ${table} TO ${role}`]
						: []),
					`GRANT SELECT ON ${table} TO ${role} WITH GRANT OPTION`,
					`GRANT UPDATE ON ${table} TO PUBLIC`,
					`GRANT UPDATE (${columns[table]}) ON ${table} TO PUBLIC`,
					// Too little is not ready either.
					`REVOKE SELECT ON ${table} FROM ${role}`,
				]) {
					await owner.unsafe(grant);
					await assert.rejects(
						build(),
						new RegExp(`stellarc-auth ${table} privileges`),
						grant,
					);
					await migrate();
					await (await build()).dispose();
				}
			// Not the owner itself, who would lose the right to write them.
			await owner`CREATE ROLE ordinary NOLOGIN`;
			const ordinary = await openDatabase(ownerDsn, {
				maxConnections: 1,
				startupParameters: { role: "ordinary" },
			});
			try {
				await assert.rejects(
					migrateAuth({
						origin,
						secret,
						database: ownerPool,
						sql: ordinary.sql,
						runtimeRole: "ordinary",
					}),
					/a privileged role, or the owner/,
				);
			} finally {
				await ordinary.close();
			}
			// What the role passed on goes with it.
			await owner.unsafe(`CREATE ROLE passed_on NOLOGIN;
				GRANT SELECT ON jwks TO ${role} WITH GRANT OPTION`);
			await owner.unsafe(
				`SET ROLE ${role}; GRANT SELECT ON jwks TO passed_on; RESET ROLE`,
			);
			await migrate();
			const [passed] =
				await owner`SELECT has_table_privilege('passed_on', 'jwks', 'SELECT') AS on`;
			assert.equal(passed?.on, false);
			await (await build()).dispose();
		},
		60_000,
	);

	await scenario("the-probe-is-no-token-for-anyone", async () => {
		// The probe itself, as the proof signs it.
		const issuer = stellarcIssuer({
			origin,
			secret,
			database: ownerPool,
			resources: [],
			isPlatformOwner: async () => false,
			effectivePermissions: async () => [],
		});
		const sign = issuer.auth.api.signJWT;
		const probes: string[] = [];
		const spied = {
			...issuer,
			auth: {
				...issuer.auth,
				api: {
					...issuer.auth.api,
					signJWT: async (ask: Parameters<typeof sign>[0]) => {
						const answer = await sign(ask);
						probes.push(answer.token);
						return answer;
					},
				},
			},
		} as unknown as typeof issuer;
		await assertSigns(spied, origin);
		const [probe] = probes;
		assert.ok(probe);
		assert.equal(probes.length, 1);
		// Written out: whatever joins these must be weighed here.
		assert.deepEqual(decodeJwt(probe), {
			aud: "stellarc-auth:startup",
			exp: 1,
			iss: origin,
		});

		const user = await userToken(gateway, alice);
		/** As a user's token, as an App's own, and at userinfo. */
		const taken = async (bearer: string) => [
			(await decision(gatewayToken, bearer, "acme")).status,
			(await manifest(bearer, "gateway", { permissions: [] }, "*")).status,
			(
				await live().handler(
					new Request(`${origin}/api/auth/oauth2/userinfo`, {
						headers: { authorization: `Bearer ${bearer}` },
					}),
				)
			).status,
		];
		assert.equal((await decision(gatewayToken, user, "acme")).status, 200);
		assert.deepEqual(await taken(probe), [401, 401, 401]);
		// Either half is enough: with the claims of a user's token it has still
		// run out, and with time left it still names nobody.
		const ended = await mint(user, { exp: PROBE.exp });
		assert.deepEqual(await taken(ended), [401, 401, 401]);
		const later = Math.floor(Date.now() / 1000) + 300;
		const { token: lasting } = await sign({
			body: { payload: { ...PROBE, exp: later } },
		});
		assert.deepEqual(await taken(lasting), [401, 401, 401]);
	});

	await scenario("the-proof-leaves-no-keys-with-the-verifier", async () => {
		// A key that is replaced after the start, before the first token: a
		// verifier that had the old set would not look again for 30 seconds.
		const app = await build();
		const pair = await generateKeyPair("EdDSA", { extractable: true });
		await owner`UPDATE jwks SET ${owner({
			id: "replaced",
			publicKey: JSON.stringify(await exportJWK(pair.publicKey)),
			privateKey: await seal(JSON.stringify(await exportJWK(pair.privateKey))),
		})}`;
		try {
			const asked = await app.handler(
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
			const { access_token } = await json(await expect(asked, 200));
			const answer = await app.handler(
				new Request(`${origin}/v1/decisions/authorization`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${access_token}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ token: "x", org: "acme" }),
				}),
			);
			assert.equal(await why(answer, 401), "invalid_token");
		} finally {
			await restoreKey();
			await owner`UPDATE jwks SET id = ${key.id}`;
			await app.dispose();
		}
	});

	await scenario(
		"a-database-that-goes-silent-ends-the-start",
		async () => {
			// In front of PostgreSQL: from Better Auth's `nth` look at the keys on,
			// nothing passes any more, and no connection closes.
			const to = new URL(runtimeDsn);
			for (const nth of [1, 2]) {
				let looks = 0;
				const sockets = new Set<Socket>();
				const proxy = createServer({ allowHalfOpen: true }, (client) => {
					const server = connect(Number(to.port), to.hostname);
					for (const socket of [client, server]) {
						sockets.add(socket);
						socket.on("error", () => {});
					}
					client.on("data", (part) => {
						if (part.includes('from "jwks"')) looks++;
						if (looks < nth) server.write(part);
					});
					server.on("data", (part) => {
						if (looks < nth) client.write(part);
					});
				});
				await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
				const through = new URL(runtimeDsn);
				through.port = String((proxy.address() as { port: number }).port);
				const began = Date.now();
				try {
					await refused(
						/Cannot publish the signing keys: the database did not answer/,
						{ STELLARC_AUTH_DATABASE_URL: through.toString() },
					);
					assert.ok(looks >= nth, "it got as far as the proof");
					const took = Date.now() - began;
					assert.ok(took < 15_000, `ended after ${took} ms`);
				} finally {
					for (const socket of sockets) socket.destroy();
					proxy.close();
				}
			}
		},
		60_000,
	);
	// Still the same issuer, for everyone who was there before.
	await scenario("the-running-issuer-is-untouched", async () => {
		assert.equal(
			(
				await decision(
					await machine(gateway),
					await userToken(gateway, alice),
					"acme",
				)
			).status,
			200,
		);
	});
});
