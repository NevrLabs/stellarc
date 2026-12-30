import assert from "node:assert/strict";
import { symmetricDecrypt } from "better-auth/crypto";
import { decodeProtectedHeader, importJWK, SignJWT } from "jose";
import {
	as,
	build,
	call,
	check,
	claims,
	cookie,
	decision,
	everything,
	expect,
	grantAlice,
	json,
	machine,
	manifest,
	owner,
	ownerDsn,
	rows,
	runtimeDsn,
	scenario,
	secret,
	secrets,
	start,
	userToken,
	why,
	withGateway,
} from "./check-harness";
import { getJwks } from "./keys";
import { keysCommand } from "./keys-command";

const BY = ["--by", "Rowan of operations"];
const env = {
	STELLARC_AUTH_OWNER_DATABASE_URL: ownerDsn,
	STELLARC_AUTH_SECRET: secret,
};
type Reply = Record<string, unknown> & { id: string; created: string };
const command = async (...args: string[]) =>
	(await keysCommand(args, env)) as Reply;
/** `bun keys-command.ts` itself, as another process, and what it says. */
async function spawned(...args: string[]) {
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			`${import.meta.dir}/keys-command.ts`,
			...args,
		],
		{ env, stdout: "pipe", stderr: "pipe" },
	);
	const [out, err, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { out, err, exit };
}
/** As if so many hours had gone by, for the keys alone. */
const later = (hours: number) => owner`
	UPDATE jwks SET "createdAt" = "createdAt" - make_interval(secs => ${hours * 3600}),
		"expiresAt" = "expiresAt" - make_interval(secs => ${hours * 3600})`;
const kid = (token: string) => decodeProtectedHeader(token).kid;
const published = async () =>
	(
		(await json(await expect(await call("GET", "/api/auth/jwks"), 200)))
			.keys as { kid: string }[]
	).map((key) => key.kid);
const audited = async (kind: string) =>
	(
		await owner`SELECT actor, subject, detail FROM auth_audit WHERE kind = ${kind} ORDER BY id`
	).map((row) => ({ ...row }));

await check(async () => {
	await start();
	const { gateway, ownerCookie } = await withGateway();
	await grantAlice();
	const alice = await cookie("alice");
	await expect(
		await call("PATCH", "/v1/apps/gateway/settings", {
			headers: as({ cookie: ownerCookie }),
			body: { app_sessions: true },
		}),
		200,
	);
	const session = String(
		(
			await json(
				await expect(
					await call("POST", "/v1/sessions", {
						headers: { authorization: `Bearer ${await machine(gateway)}` },
						body: { token: await userToken(gateway, alice) },
					}),
					201,
				),
			)
		).session,
	);
	const bySession = async () =>
		call("POST", "/v1/decisions/authorization", {
			headers: { authorization: `Bearer ${await machine(gateway)}` },
			body: { session, org: "acme" },
		});
	const [first] = await owner`SELECT id FROM jwks`;
	/** How many audit rows there are: a failed command writes none. */
	const trail = () => rows(owner`SELECT count(*)::int AS n FROM auth_audit`);

	await scenario("what-is-not-asked-for-exactly-changes-nothing", async () => {
		const before = [await everything(), await trail()];
		for (const [args, change, reason] of [
			[[], {}, /Usage/],
			[["turn", ...BY], {}, /Usage/],
			[["secret", ...BY], {}, /Usage/],
			[["rotate"], {}, /Usage/],
			[["replace", "--yes"], {}, /Usage/],
			[["rotate", "--yes", ...BY], {}, /Usage/],
			[["replace", "--after", "2", "--yes", ...BY], {}, /Usage/],
			[["replace", ...BY], {}, /Say --yes/],
			...["0", "169", "1.5", "", "1h", "1000"].map(
				(after) =>
					[["rotate", "--after", after, ...BY], {}, /1 to 168/] as const,
			),
			// A name, never an address: with that login anybody can write any name.
			...["alice@identity.invalid", "bob@identity.invalid"].map(
				(by) => [["rotate", "--by", by], {}, /--by: a name/] as const,
			),
			...["rotate", "replace", "secret add", "secret drop"].map(
				(what) =>
					[
						[
							...what.split(" "),
							...(what === "replace" ? ["--yes"] : []),
							...BY,
						],
						{
							STELLARC_AUTH_OWNER_DATABASE_URL: runtimeDsn,
							STELLARC_AUTH_SECRET_NEW: `${secret}-new`,
						},
						/wrong_owner/,
					] as const,
			),
			[
				["list"],
				{ STELLARC_AUTH_OWNER_DATABASE_URL: runtimeDsn },
				/wrong_owner/,
			],
			...[["rotate"], ["replace", "--yes"]].map(
				(what) =>
					[
						[...what, ...BY],
						{ STELLARC_AUTH_SECRET: `${secret}.` },
						/does not open this database/,
					] as const,
			),
			[["rotate", ...BY], { STELLARC_AUTH_SECRET: "short" }, /32 characters/],
			[["rotate", ...BY], { STELLARC_AUTH_SECRET: undefined }, /Missing/],
		] as const)
			await assert.rejects(
				keysCommand([...args], { ...env, ...change }),
				reason,
				args.join(" "),
			);
		assert.deepEqual([await everything(), await trail()], before);
	});

	await scenario(
		"a-new-key-is-published-now-and-signs-later-without-a-restart",
		async () => {
			const old = await userToken(gateway, alice);
			assert.equal(kid(old), first.id);
			const at = Date.now();
			const { id: next, ...said } = await command("rotate", ...BY);
			const from = (said.signs_from as Date).getTime();
			assert.ok(Math.abs(from - at - 24 * 3600_000) < 10_000, "in 24 hours");
			assert.deepEqual((await published()).sort(), [first.id, next].sort());
			assert.equal(kid(await userToken(gateway, alice)), first.id);
			assert.deepEqual(await audited("key.rotate"), [
				{
					actor: "system:owner-command",
					subject: "platform",
					detail: {
						by: "Rowan of operations",
						id: next,
						previous: first.id,
						signs_from: new Date(from).toISOString(),
					},
				},
			]);
			// Nobody makes a third one meanwhile.
			const whole = await everything();
			await assert.rejects(command("rotate", ...BY), /rotation_pending/);
			assert.deepEqual(await everything(), whole);

			const states = async () =>
				((await command("list")).keys as { id: string; state: string }[]).map(
					(key) => [key.id, key.state],
				);
			assert.deepEqual(await states(), [
				[next, "next"],
				[first.id, "signing"],
			]);
			await later(23.9);
			assert.equal(kid(await machine(gateway)), first.id);
			await later(0.2);
			const young = await userToken(gateway, alice);
			assert.equal(kid(young), next);
			assert.deepEqual(await states(), [
				[next, "signing"],
				[first.id, "retired"],
			]);
			// Both are good, as a person's token and as an app's own.
			for (const token of [old, young])
				assert.equal(
					(await decision(await machine(gateway), token, "acme")).status,
					200,
				);
			assert.equal(kid(await machine(gateway)), next);

			await later(30 * 24 - 1);
			assert.deepEqual((await published()).sort(), [first.id, next].sort());
			await later(2);
			assert.deepEqual(await published(), [next]);
			// The next one takes the row away.
			const { id: third } = await command("rotate", "--after", "1", ...BY);
			assert.deepEqual(
				(await owner`SELECT id FROM jwks`).map((row) => row.id).sort(),
				[next, third].sort(),
			);
			await later(1);
			assert.equal(kid(await machine(gateway)), third);
		},
		30_000,
	);

	await scenario("no-token-fails-while-the-key-changes", async () => {
		const { id: next } = await command("rotate", ...BY);
		const at = new Date(Date.now() + 1500);
		await owner`UPDATE jwks SET "createdAt" = ${at} WHERE id = ${next}`;
		await owner`UPDATE jwks SET "expiresAt" = ${at} WHERE id <> ${next} AND "expiresAt" > now()`;
		const seen: unknown[] = [];
		while (Date.now() < at.getTime() + 500)
			seen.push(
				...(await Promise.all([1, 2, 3].map(() => machine(gateway)))).map(kid),
			);
		const turned = seen.indexOf(next);
		assert.ok(turned > 0, "it began with the old one");
		assert.ok(
			seen.slice(turned + 3).every((id) => id === next),
			"and went over once",
		);
	});

	await scenario("the-key-that-signs-has-no-end-in-sight", async () => {
		// Better Auth asks for the end twice. Between the two it may have come, and
		// then it would make a key.
		const now = Date.now();
		const read = async (keys: [string, number, number | null][]) =>
			(
				(await getJwks({
					context: {
						adapter: {
							findMany: async () =>
								keys.map(([id, from, until]) => ({
									id,
									createdAt: new Date(now + from),
									expiresAt: until === null ? null : new Date(now + until),
								})),
						},
					},
				} as unknown as Parameters<typeof getJwks>[0])) ?? []
			).map(({ id, createdAt, expiresAt }) => [
				id,
				createdAt.getTime() && createdAt.getTime() - now,
				expiresAt && expiresAt.getTime() - now,
			]);
		assert.deepEqual(
			await read([
				["retired", -9e6, -8e6],
				["signing", -8e6, 5e6],
				["next", 5e6, null],
			]),
			[
				["retired", -9e6, -8e6],
				["signing", -8e6, undefined],
				["next", 0, null],
			],
		);
		// With nobody else left, one that waits signs early.
		const [, early] = await read([
			["retired", -9e6, -8e6],
			["next", 5e6, null],
		]);
		assert.deepEqual(early, ["next", 5e6, undefined]);
	});

	/** What both do, stopped after their checks and before their commit. `inTurn`: the
	 * second begins when the first waits. */
	const together = async <T>(works: (() => Promise<T>)[], inTurn = false) => {
		const running: Promise<T>[] = [];
		const waiting = async (n: number) => {
			let seen = 0;
			for (let i = 0; i < 500 && seen < n; i++) {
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
				for (const work of works) {
					const one = work();
					one.catch(() => {});
					running.push(one);
					if (inTurn) await waiting(running.length);
				}
				await waiting(works.length);
			});
		} finally {
			await Promise.allSettled(running);
		}
		return Promise.all(running);
	};
	await scenario(
		"of-two-processes-at-once-one-makes-a-key",
		async () => {
			const before = await rows(owner`SELECT count(*)::int AS n FROM jwks`);
			const answers = await together(
				[1, 2].map(() => () => spawned("rotate", ...BY)),
			);
			answers.sort((a, b) => a.exit - b.exit);
			assert.deepEqual(
				answers.map(({ exit }) => exit),
				[0, 1],
				answers.map(({ err }) => err).join(),
			);
			assert.equal(JSON.parse(answers[1].out).error, "rotation_pending");
			assert.equal(
				JSON.parse(answers[1].out).id,
				JSON.parse(answers[0].out).id,
			);
			assert.equal(
				await rows(owner`SELECT count(*)::int AS n FROM jwks`),
				before + 1,
			);
		},
		30_000,
	);

	await scenario("a-change-without-its-audit-row-is-none", async () => {
		await later(25);
		await owner`ALTER TABLE auth_audit ADD CONSTRAINT no_keys CHECK (kind NOT LIKE 'key.%') NOT VALID`;
		try {
			const before = await everything();
			for (const args of [["rotate"], ["replace", "--yes"]])
				await assert.rejects(
					command(...args, ...BY),
					/Nothing was changed: database error 23514/,
				);
			assert.deepEqual(await everything(), before);
		} finally {
			await owner`ALTER TABLE auth_audit DROP CONSTRAINT no_keys`;
		}
	});

	await scenario(
		"after-a-hundred-turns-the-key-that-signs-is-still-read",
		async () => {
			const [signs] = await owner`
				SELECT id, "publicKey", "privateKey", alg, crv FROM jwks ORDER BY "createdAt" DESC LIMIT 1`;
			await owner`
				INSERT INTO jwks(id, "publicKey", "privateKey", alg, crv, "createdAt", "expiresAt")
				SELECT 'old-' || g, ${signs.publicKey}, ${signs.privateKey}, ${signs.alg}, ${signs.crv},
					now() - interval '2 days', now() + interval '20 days'
				FROM generate_series(1, 101) AS g`;
			try {
				const shown = await published();
				assert.equal(
					shown.length,
					(await owner`SELECT count(*)::int AS n FROM jwks`)[0].n,
					"all of them are published",
				);
				assert.ok(
					shown.includes(signs.id),
					"and the one that signs among them",
				);
				const keys = await owner`SELECT count(*)::int AS n FROM jwks`;
				const rows =
					await owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind = 'key.rotate'`;
				const turned = await command("rotate", ...BY);
				assert.ok(turned.id, "it turns");
				assert.equal(
					(await owner`SELECT count(*)::int AS n FROM jwks`)[0].n,
					keys[0].n + 1,
					"one key more, not one the library made on its own",
				);
				assert.equal(
					(
						await owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind = 'key.rotate'`
					)[0].n,
					rows[0].n + 1,
					"with its row",
				);
			} finally {
				await owner`DELETE FROM jwks WHERE id LIKE 'old-%'`;
			}
		},
	);

	await scenario(
		"a-replaced-key-is-worth-nothing-within-5-seconds",
		async () => {
			// Whoever stole the key signs what they like with it.
			const stolen = await machine(gateway);
			const [leaked] =
				await owner`SELECT id, "privateKey" FROM jwks WHERE id = ${String(kid(stolen))}`;
			const inner = await secrets();
			const jwk = JSON.parse(
				await symmetricDecrypt({
					key: { keys: new Map([[1, inner.signing]]), currentVersion: 1 },
					data: JSON.parse(leaked.privateKey),
				}),
			);
			const forge = async (real: string) =>
				new SignJWT({ ...(await claims(real)) })
					.setProtectedHeader({ alg: "EdDSA", kid: leaked.id })
					.sign(await importJWK(jwk, "EdDSA"));
			const person = await userToken(gateway, alice);
			const asPerson = await forge(person);
			const asApp = await forge(stolen);
			const userinfo = async (bearer: string) =>
				(
					await call("GET", "/api/auth/oauth2/userinfo", {
						headers: { authorization: `Bearer ${bearer}` },
					})
				).status;
			const app = async (bearer: string) =>
				(await manifest(bearer, "gateway", { permissions: [] }, "*")).status;
			const asked = async (bearer: string) =>
				(await decision(await machine(gateway), bearer, "acme")).status;
			assert.equal(await asked(asPerson), 200, "it is a good forgery");
			assert.equal(await userinfo(asPerson), 200);
			assert.notEqual(await app(asApp), 401);

			const old = (await owner`SELECT id FROM jwks`).map((row) => row.id);
			assert.ok(old.length > 1, "a waiting or a retired one too");
			// A read of the keys that the database holds for a while is thrown away,
			// not published: jose would count its five seconds from when it came
			// back. A decision that waited for it gets a 503, never a verdict on a token.
			const caller = await machine(gateway);
			const held = owner.begin(async (tx) => {
				await tx`LOCK TABLE jwks IN ACCESS EXCLUSIVE MODE`;
				// Under the owner command's own wait for a lock, over the read's budget.
				await Bun.sleep(1_500);
			});
			await Bun.sleep(300);
			const unknown = await new SignJWT({ ...(await claims(person)) })
				.setProtectedHeader({ alg: "EdDSA", kid: "nobody" })
				.sign(await importJWK(jwk, "EdDSA"));
			// Through the decision, which reads the keys as an app does, for a kid
			// it does not know: that reads again at once.
			const [slow, done] = await Promise.all([
				decision(caller, unknown, "acme").then((answer) => answer.status),
				command("replace", "--yes", ...BY),
			]);
			await held;
			assert.equal(slow, 503, "the held read is not published");
			assert.deepEqual(done.deleted, old.sort());
			const at = Date.now();
			assert.ok(String(done.reaches).includes("up to 10 minutes"));
			assert.deepEqual(await published(), [done.created]);
			// Nobody shows a new token, which would make the issuer look sooner.
			while (Date.now() < at + 5_000) await Bun.sleep(100);
			for (const bearer of [stolen, asApp])
				assert.equal(await app(bearer), 401);
			for (const bearer of [person, asPerson]) {
				assert.equal(await asked(bearer), 401);
				assert.equal(await userinfo(bearer), 401);
			}
			// Nobody signs in again.
			await expect(await bySession(), 200);
			assert.equal(await asked(await userToken(gateway, alice)), 200);
			assert.deepEqual((await audited("key.replace")).at(-1), {
				actor: "system:owner-command",
				subject: "platform",
				detail: {
					by: "Rowan of operations",
					deleted: old.sort(),
					created: done.created,
				},
			});
			// Another one is good at once, though the keys were read just now.
			const { created } = await command("replace", "--yes", ...BY);
			const fresh = await userToken(gateway, alice);
			assert.equal(kid(fresh), created);
			assert.equal(await asked(fresh), 200);
			await (await build()).dispose();
		},
		30_000,
	);

	await scenario("replace-leaves-no-key-that-is-made-meanwhile", async () => {
		const [rotated, replaced] = await together(
			[
				() => command("rotate", ...BY),
				() => command("replace", "--yes", ...BY),
			],
			true,
		);
		// The one that waited to sign may have leaked as well.
		assert.ok((replaced.deleted as string[]).includes(rotated.id));
		assert.deepEqual(
			(await owner`SELECT id FROM jwks`).map((key) => key.id),
			[replaced.created],
		);
	});

	await scenario(
		"a-damaged-key-or-none-is-replaced-and-not-rotated",
		async () => {
			await owner`UPDATE jwks SET "privateKey" = '"00"'`;
			let before = await everything();
			await assert.rejects(command("rotate", ...BY), /Cannot sign/);
			assert.deepEqual(await everything(), before);
			await command("replace", "--yes", ...BY);
			await machine(gateway);
			// Better Auth would make one here, which no audit row has.
			await owner`UPDATE jwks SET "expiresAt" = now() - interval '1 second'`;
			before = await everything();
			await assert.rejects(command("rotate", ...BY), /no_signing_key/);
			await owner`DELETE FROM jwks`;
			await assert.rejects(command("rotate", ...BY), /no_signing_key/);
			assert.equal(await rows(owner`SELECT count(*)::int AS n FROM jwks`), 0);
			const { deleted } = await command("replace", "--yes", ...BY);
			assert.deepEqual(deleted, []);
			await machine(gateway);
			await (await build()).dispose();
		},
		30_000,
	);

	await scenario("only-a-platform-owner-sees-the-keys", async () => {
		await command("rotate", ...BY);
		const read = (headers: Record<string, string>, query = "") =>
			call("GET", `/v1/keys${query}`, { headers });
		const answer = await expect(await read({ cookie: ownerCookie }), 200);
		const text = await answer.text();
		const { keys } = JSON.parse(text);
		assert.deepEqual(
			keys.map((key: { state: string }) => key.state),
			["next", "signing"],
		);
		for (const key of keys)
			assert.deepEqual(Object.keys(key), [
				"id",
				"algorithm",
				"state",
				"signs_from",
				"signs_until",
				"published_until",
			]);
		assert.equal(keys[0].signs_from, keys[1].signs_until);
		assert.equal(keys[0].algorithm, "EdDSA");
		assert.equal(
			new Date(keys[1].published_until).getTime() -
				new Date(keys[1].signs_until).getTime(),
			30 * 24 * 3600_000,
		);
		// The command says the same, and neither has a private half.
		const { out } = await spawned("list");
		assert.deepEqual(JSON.parse(out).keys, keys);
		for (const { privateKey } of await owner`SELECT "privateKey" FROM jwks`)
			for (const said of [text, out])
				assert.ok(
					!said.includes("private") && !said.includes(JSON.parse(privateKey)),
				);

		const no = "platform_owner_required";
		for (const [headers, status, error] of [
			[{}, 401, "sign_in_required"],
			[{ cookie: alice }, 403, no],
			[{ cookie: await cookie("bob") }, 403, no],
			[
				{
					authorization: `Bearer ${await machine(gateway)}`,
					"sec-fetch-site": "same-origin",
				},
				401,
				"sign_in_required",
			],
			[
				{ cookie: ownerCookie, "sec-fetch-site": "same-site" },
				403,
				"cross_site_refused",
			],
		] as [Record<string, string>, number, string][])
			assert.equal(await why(await read(headers), status), error);
		await expect(await read({ cookie: ownerCookie }, "?limit=5"), 400);
	});

	await scenario(
		"keys-that-cannot-be-read-are-no-bad-token",
		async () => {
			const app = await machine(gateway);
			const person = await userToken(gateway, alice);
			assert.equal((await decision(app, person, "acme")).status, 200);
			// Longer than the issuer keeps them, and than it waits for a lock.
			await Bun.sleep(5_100);
			const statuses: number[] = [];
			await owner.begin(async (tx) => {
				await tx`LOCK TABLE jwks IN ACCESS EXCLUSIVE MODE`;
				statuses.push((await decision(app, person, "acme")).status);
				statuses.push((await manifest(app, "gateway", {}, "*")).status);
			});
			assert.deepEqual(statuses, [503, 503]);
			assert.equal((await decision(app, person, "acme")).status, 200);
			// One that names no key is bad all the same, while there are two.
			const [, body, signature] = person.split(".");
			const header = Buffer.from('{"alg":"EdDSA"}').toString("base64url");
			const nameless = `${header}.${body}.${signature}`;
			assert.equal((await published()).length, 2);
			assert.equal((await decision(app, nameless, "acme")).status, 401);
		},
		30_000,
	);
});
