import assert from "node:assert/strict";
import {
	aKeyFromBefore,
	authorize,
	badNames,
	basic,
	build,
	type Client,
	call,
	callback,
	check,
	code,
	cookie,
	createRuntimeRole,
	decision,
	during,
	everything,
	exchange,
	expect,
	handedOut,
	json,
	live,
	machine,
	manifest,
	migrate,
	migrateTo,
	origin,
	overlap,
	owner,
	provision,
	readManifest,
	roleName,
	rootPassword,
	rows,
	runtime,
	scenario,
	seed,
	signIn,
	sqlState,
	token,
	userToken,
	why,
	withKernel,
} from "./check-harness";

type App = {
	app: string;
	name: string;
	type: string;
	client_id: string;
	redirects: string[];
	off: { at: string; by: string; reason: string | null } | null;
};
const newest = async () =>
	String((await owner`SELECT max(id) AS id FROM auth_audit`)[0].id);
/** The rows of the trail about an app since then, refusals left out. */
const recorded = async (from: string) =>
	(
		await owner`
			SELECT actor, kind, subject, detail FROM auth_audit
			WHERE id > ${from} AND kind LIKE 'app.%' ORDER BY id`
	).map((row) => ({ ...row }));

await check(async () => {
	await createRuntimeRole();

	await scenario(
		"a-database-from-before-keeps-its-apps-and-says-which-were-stopped",
		async () => {
			await migrateTo("instance-seal");
			await aKeyFromBefore();
			await owner`INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt") VALUES ('early-person', 'Early Person', 'early@identity.invalid', true, now())`;
			await owner`INSERT INTO session(id, "expiresAt", token, "createdAt", "updatedAt", "userId") VALUES ('early-session', now() + interval '1 day', 'early-token', now(), now(), 'early-person')`;
			for (const [app, disabled] of [
				["running", false],
				["stopped", true],
				["unsaid", null],
			] as const) {
				await owner`
					INSERT INTO "oauthResource"(id, identifier, name, "accessTokenTtl", disabled) VALUES (${app}, ${`https://${app}.test`}, ${app}, 300, false)`;
				await owner`
					INSERT INTO "oauthClient"(id, "clientId", "clientSecret", name, disabled, "redirectUris") VALUES (${app}, ${`${app}-client`}, 'x', ${app}, ${disabled}, '[]')`;
				await owner`INSERT INTO auth_app(app, audience, client_id) VALUES (${app}, ${`https://${app}.test`}, ${`${app}-client`})`;
			}
			await owner`INSERT INTO auth_app_session(key_hash, client_id, session_id, user_id, sign_out) VALUES (${"a".repeat(64)}, 'running-client', 'early-session', 'early-person', 'all')`;
			await migrate();
			assert.deepEqual(
				(
					await owner`SELECT app, name, off_at IS NOT NULL AS off, off_by, off_reason FROM auth_app ORDER BY app`
				).map((row) => Object.values(row)),
				[
					["running", null, false, null, null],
					["stopped", null, true, "system:owner-command", null],
					["unsaid", null, false, null, null],
				],
			);
			assert.deepEqual(await recorded("0"), [
				{
					actor: "system:owner-command",
					kind: "app.off",
					subject: "app:stopped",
					detail: { why: "client_disabled" },
				},
			]);
			// The key that was there goes along with its app's client too.
			await owner`UPDATE auth_app SET client_id='moved-client' WHERE app='running'`;
			assert.equal(
				(await owner`SELECT client_id FROM auth_app_session`)[0]?.client_id,
				"moved-client",
			);
			await owner`DELETE FROM session`;
			await owner`DELETE FROM "user" WHERE id='early-person'`;
			await owner`DELETE FROM auth_app`;
			await owner`DELETE FROM "oauthClient"`;
			await owner`DELETE FROM "oauthResource"`;
		},
	);

	const { bootstrap } = await seed();
	const {
		owner1,
		kernel: first,
		read,
		appSettings,
	} = await withKernel(bootstrap);
	await appSettings("kernel");
	/** Changed by each case that replaces it. */
	let kernel: Client = first;
	const site = { origin, cookie: owner1 };
	const manage = (method: string, path: string, body?: unknown) =>
		call(method, `/v1/apps${path}`, { headers: site, body });
	const done = async (answer: Response, status = 200) =>
		(await (await expect(answer, status)).json()) as App;
	const seen = async (app: string) => done(await manage("GET", `/${app}`));
	const replace = (app: string, client_id: unknown) =>
		manage("POST", `/${app}/client`, { client_id });
	const replaced = async (client: Client): Promise<Client> => ({
		...client,
		...((await (
			await expect(await replace(client.app, client.client_id), 201)
		).json()) as Client),
	});
	const add = async (body: Record<string, unknown>) =>
		(await (await expect(await provision(body, site), 201)).json()) as Client;
	const post = (caller: string, path: string, body: unknown) =>
		call("POST", path, {
			headers: { authorization: `Bearer ${caller}` },
			body,
		});
	const userinfo = async (bearer: string) =>
		(
			await call("GET", "/api/auth/oauth2/userinfo", {
				headers: { authorization: `Bearer ${bearer}` },
			})
		).status;
	const forMachine = (client: Client) => ({
		grant_type: "client_credentials",
		resource: client.audience,
		scope: "apps:register",
	});
	/** All that an app may hold for a person who is signed in. */
	const holds = async (client: Client, browser: string) => {
		const caller = await machine(client);
		const opened = await json(
			await expect(
				await post(caller, "/v1/sessions", {
					token: await userToken(client, browser),
				}),
				201,
			),
		);
		return {
			caller,
			user: await userToken(client, browser),
			key: String(opened.session),
			waiting: await code(client, browser),
		};
	};
	/** What every route of the app says to it, but for signing out. */
	const asks = (
		client: Client,
		held: { caller: string; user: string; key: string },
	): [string, () => Promise<Response>][] => [
		["its list", () => readManifest(held.caller, client.app)],
		[
			"another list",
			() => manifest(held.caller, client.app, { permissions: [read] }, "*"),
		],
		["a decision by token", () => decision(held.caller, held.user, "harbor")],
		[
			"a decision by key",
			() =>
				post(held.caller, "/v1/decisions/authorization", {
					session: held.key,
					org: "harbor",
				}),
		],
		[
			"the orgs",
			() => post(held.caller, "/v1/decisions/orgs", { session: held.key }),
		],
		[
			"an app session",
			() => post(held.caller, "/v1/sessions", { token: held.user }),
		],
	];
	/** Asks a route of an app, and does `meanwhile` once the caller is known and
	 * before the transaction of the answer: nothing reads a body earlier. */
	const slowly = (
		caller: string,
		method: string,
		path: string,
		body: unknown,
		meanwhile: () => Promise<unknown>,
	) =>
		live().handler(
			new Request(`${origin}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${caller}`,
					"content-type": "application/json",
					"if-match": "*",
				},
				body: new ReadableStream<Uint8Array>(
					{
						async pull(controller) {
							await meanwhile();
							controller.enqueue(
								new TextEncoder().encode(JSON.stringify(body)),
							);
							controller.close();
						},
					},
					{ highWaterMark: 0 },
				),
				duplex: "half",
			} as RequestInit),
		);

	// --- 06-1: another client.

	await scenario("a-new-client-ends-all-that-the-old-one-had", async () => {
		const browser = await cookie("sam");
		const held = await holds(kernel, browser);
		assert.equal(await userinfo(held.user), 200);
		const from = await newest();
		const answer = await expect(await replace("kernel", kernel.client_id), 201);
		assert.equal(answer.headers.get("cache-control"), "no-store");
		const made = (await answer.json()) as Client;
		assert.deepEqual(Object.keys(made).sort(), [
			"app",
			"client_id",
			"client_secret",
		]);
		assert.match(made.client_id, /^[0-9a-f]{32}$/);
		assert.ok(made.client_secret.length >= 40);
		assert.notEqual(made.client_id, kernel.client_id);
		const old = kernel;
		kernel = { ...kernel, ...made };
		assert.deepEqual(await recorded(from), [
			{
				actor: "user:owner-user",
				kind: "app.client_replace",
				subject: "app:kernel",
				detail: { old: old.client_id, new: made.client_id },
			},
		]);
		assert.ok(
			!JSON.stringify(await everything()).includes(made.client_secret),
			"the secret is nowhere",
		);

		// The old one, at every way in.
		assert.equal(
			(await token(old, forMachine(old), 401)).error,
			"invalid_client",
		);
		await exchange(old, held.waiting, 401);
		await exchange(kernel, held.waiting, 400);
		for (const [what, ask] of asks(old, held))
			assert.equal(
				await why(await ask(), 401),
				"client_credentials_token_required",
				what,
			);
		assert.equal(
			await why(
				await post(held.caller, "/v1/sessions/end", { session: held.key }),
				401,
			),
			"client_credentials_token_required",
		);
		assert.equal(await userinfo(held.user), 401);
		const refusedAt = await authorize(old, browser);
		assert.equal(refusedAt.target.searchParams.get("code"), null);

		// The new one, without a restart. A user token of before is not its own.
		const caller = await machine(kernel);
		assert.equal(
			await why(await decision(caller, held.user, "harbor"), 401),
			"token_client_mismatch",
		);
		const now = await holds(kernel, browser);
		for (const [what, ask] of asks(kernel, now))
			assert.ok((await ask()).ok, what);
		await exchange(kernel, now.waiting);
		// A key of before is its app's still, or signing out would say that it had ended.
		assert.deepEqual(
			await json(
				await expect(
					await post(caller, "/v1/sessions/end", { session: held.key }),
					200,
				),
			),
			{ ended: "all" },
		);
	});

	await scenario("a-new-client-is-a-copy-but-for-its-secret", async () => {
		const of = async (clientId: string) => {
			const [{ row }] = await owner`
				SELECT to_jsonb(c) - ARRAY['id', 'clientId', 'clientSecret', 'createdAt', 'updatedAt'] AS row
				FROM "oauthClient" c WHERE "clientId"=${clientId}`;
			return row;
		};
		// A column that no code here names goes along too.
		await owner`UPDATE "oauthClient" SET metadata='{"kept": true}' WHERE "clientId"=${kernel.client_id}`;
		const before = await of(kernel.client_id);
		const old = kernel;
		kernel = await replaced(kernel);
		assert.deepEqual(await of(kernel.client_id), before);
		assert.equal(before.metadata.kept, true);
		assert.deepEqual(await of(old.client_id), { ...before, disabled: true });
		assert.deepEqual(
			(
				await owner`SELECT "resourceId" FROM "oauthClientResource" WHERE "clientId"=${kernel.client_id}`
			).map((row) => row.resourceId),
			[kernel.audience],
		);
	});

	await scenario("a-client-is-replaced-by-who-knows-which-it-is", async () => {
		const before = await everything();
		const from = await newest();
		for (const [app, sent, status, reason] of [
			["kernel", first.client_id, 412, "client_changed"],
			["kernel", "no-such-client", 412, "client_changed"],
			["kernel", undefined, 400, "invalid_client_id"],
			["kernel", 7, 400, "invalid_client_id"],
			["no-such-app", kernel.client_id, 404, "unknown_app"],
		] as const) {
			const answer = await expect(await replace(app, sent), status);
			assert.deepEqual(await answer.json(), { error: reason });
		}
		assert.deepEqual(await everything(), before, "nothing was changed");
		assert.equal(await newest(), from);
	});

	await scenario("two-replacements-leave-one-client-that-works", async () => {
		const old = kernel;
		const answers = await overlap("auth_audit", [
			() => replace("kernel", old.client_id),
			() => replace("kernel", old.client_id),
		]);
		assert.deepEqual(
			answers.map((r) => r.status),
			[201, 412],
		);
		kernel = { ...kernel, ...((await answers[0].json()) as Client) };
		await machine(kernel);
		await token(old, forMachine(old), 401);
		assert.equal(
			await rows(owner`
				SELECT count(*)::int AS n FROM "oauthClient" c JOIN "oauthClientResource" l USING ("clientId")
				WHERE l."resourceId"=${kernel.audience} AND c.disabled IS NOT TRUE`),
			1,
		);
	});

	await scenario("who-has-the-secret-is-known-without-a-restart", async () => {
		const { apps } = live();
		/** Its secrets are read again once a second at most, by whoever asks. */
		const known = async (client: Client) => {
			const began = Date.now();
			while (
				(await apps.clientWithSecret(basic(client))) !== client.client_id
			) {
				assert.ok(Date.now() - began < 3_000, "within a second or two");
				await Bun.sleep(50);
			}
		};
		const old = kernel;
		await known(old);
		kernel = await replaced(kernel);
		await known(kernel);
		assert.equal(await apps.clientWithSecret(basic(old)), undefined);
		// Better Auth asks the database, so the old one ended at once.
		await token(old, forMachine(old), 401);
	});

	await scenario(
		"a-client-replaced-while-it-asks-gets-no-answer",
		async () => {
			for (const [method, path, body] of [
				["PUT", "/v1/apps/kernel/manifest", () => ({ permissions: [read] })],
				[
					"POST",
					"/v1/decisions/authorization",
					(held: { key: string }) => ({ session: held.key, org: "harbor" }),
				],
				[
					"POST",
					"/v1/decisions/authorization",
					(held: { user: string }) => ({ token: held.user, org: "harbor" }),
				],
				[
					"POST",
					"/v1/decisions/orgs",
					(held: { key: string }) => ({ session: held.key }),
				],
				[
					"POST",
					"/v1/sessions",
					(held: { user: string }) => ({ token: held.user }),
				],
			] as const) {
				const held = await holds(kernel, await cookie("sam"));
				const open = () =>
					rows(owner`SELECT count(*)::int AS n FROM auth_app_session`);
				const before = await open();
				const answer = await slowly(
					held.caller,
					method,
					path,
					body(held),
					async () => {
						kernel = await replaced(kernel);
					},
				);
				assert.equal(
					await why(answer, 401),
					"client_credentials_token_required",
					path,
				);
				assert.equal(await open(), before);
			}
			// It has no body, so this is asked of the store.
			await assert.rejects(
				live().apps.readManifest(first.client_id, new URLSearchParams()),
				/client_credentials_token_required/,
			);
		},
		20_000,
	);

	await scenario(
		"an-app-session-that-opens-meanwhile-waits-for-the-new-client",
		async () => {
			const held = await holds(kernel, await cookie("sam"));
			const answer = await during(
				(tx) => tx`SELECT 1 FROM auth_app WHERE app='kernel' FOR UPDATE`,
				() => post(held.caller, "/v1/sessions", { token: held.user }),
				(tx) =>
					tx`UPDATE auth_app SET client_id='another-client' WHERE app='kernel'`,
			);
			await owner`UPDATE auth_app SET client_id=${kernel.client_id} WHERE app='kernel'`;
			// Not the 503 of its foreign key.
			assert.equal(await why(answer, 401), "client_credentials_token_required");
		},
	);

	// --- 06-2: off and on.

	const other = await add({
		app: "other",
		audience: "https://other.test",
		redirects: [callback],
	});
	await add({
		app: "service",
		audience: "https://service.test",
	});
	const off = (app: string, body: unknown = {}) =>
		manage("POST", `/${app}/off`, body);
	const on = (app: string) => manage("POST", `/${app}/on`);

	await scenario("an-app-that-is-off-gets-nothing-and-signs-out", async () => {
		const browser = await cookie("sam");
		const held = await holds(kernel, browser);
		const theirs = await holds(kernel, await cookie("sam"));
		assert.equal(await userinfo(held.user), 200);
		const signingIn = await authorize(kernel, "");
		assert.equal(signingIn.target.pathname, "/v1/sign-in");
		const from = await newest();
		const now = await done(
			await off("kernel", { reason: "it asks too much of everybody" }),
		);
		assert.equal(now.off?.by, "owner-user");
		assert.equal(now.off?.reason, "it asks too much of everybody");
		assert.ok(Math.abs(Date.parse(String(now.off?.at)) - Date.now()) < 60_000);
		assert.deepEqual(await seen("kernel"), now);
		assert.deepEqual(await recorded(from), [
			{
				actor: "user:owner-user",
				kind: "app.off",
				subject: "app:kernel",
				detail: {},
			},
		]);
		assert.deepEqual(
			(
				await owner`SELECT field, value FROM auth_audit_private WHERE audit_id > ${from}`
			).map((row) => Object.values(row)),
			[["reason", "it asks too much of everybody"]],
		);

		// Held from before.
		for (const [what, ask] of asks(kernel, held))
			assert.equal(await why(await ask(), 403), "app_off", what);
		assert.equal(await userinfo(held.user), 401);
		await exchange(kernel, held.waiting, 401);
		// And new ones.
		assert.equal(
			(await token(kernel, forMachine(kernel), 401)).error,
			"invalid_client",
		);
		const refusedAt = await authorize(kernel, browser);
		assert.equal(refusedAt.target.origin, origin);
		assert.equal(refusedAt.target.searchParams.get("code"), null);
		// Who was at the sign-in page gets no further than the issuer.
		const resumed = await expect(
			await signIn({
				email: "kim@identity.invalid",
				password: rootPassword,
				oauth_query: signingIn.target.search.slice(1),
			}),
			303,
		);
		const to = new URL(String(resumed.headers.get("location")), origin);
		assert.equal(to.origin, origin);
		assert.equal(to.searchParams.get("code"), null);

		// Signing out is the one thing left.
		assert.deepEqual(
			await json(
				await expect(
					await post(theirs.caller, "/v1/sessions/end", {
						session: theirs.key,
					}),
					200,
				),
			),
			{ ended: "all" },
		);
		// Another app notices nothing.
		await exchange(other, await code(other, browser));
		await expect(await readManifest(await machine(other), "other"), 200);

		const then = await newest();
		assert.equal((await done(await on("kernel"))).off, null);
		assert.deepEqual(await recorded(then), [
			{
				actor: "user:owner-user",
				kind: "app.on",
				subject: "app:kernel",
				detail: { previous: { off_at: now.off?.at, off_by: "owner-user" } },
			},
		]);
		// The same secret, the same key.
		await machine(kernel);
		assert.equal(await userinfo(held.user), 200);
		for (const [what, ask] of asks(kernel, held))
			assert.ok((await ask()).ok, what);
	});

	await scenario(
		"an-app-switched-off-while-it-asks-gets-no-answer",
		async () => {
			const held = await holds(kernel, await cookie("sam"));
			for (const [method, path, body] of [
				["PUT", "/v1/apps/kernel/manifest", { permissions: [read] }],
				[
					"POST",
					"/v1/decisions/authorization",
					{ session: held.key, org: "harbor" },
				],
				["POST", "/v1/decisions/orgs", { session: held.key }],
				["POST", "/v1/sessions", { token: held.user }],
			] as const) {
				const answer = await slowly(
					held.caller,
					method,
					path,
					body,
					async () => {
						await expect(await off("kernel"), 200);
					},
				);
				assert.equal(await why(answer, 403), "app_off", path);
				await expect(await on("kernel"), 200);
			}
			// A list that waits for whoever switches it off sees that.
			const answer = await during(
				(tx) => tx`SELECT 1 FROM auth_app WHERE app='kernel' FOR NO KEY UPDATE`,
				() =>
					manifest(held.caller, "kernel", { permissions: ["kernel:x:y"] }, "*"),
				(tx) =>
					tx`UPDATE auth_app SET off_at=now(), off_by='owner-user' WHERE app='kernel'`,
			);
			await owner`UPDATE auth_app SET off_at=NULL, off_by=NULL WHERE app='kernel'`;
			assert.equal(await why(answer, 403), "app_off");
		},
	);

	await scenario("an-app-that-is-off-can-get-a-new-client", async () => {
		await expect(await off("kernel"), 200);
		const old = kernel;
		kernel = await replaced(kernel);
		// It is off still.
		await token(kernel, forMachine(kernel), 401);
		await expect(await on("kernel"), 200);
		await machine(kernel);
		await token(old, forMachine(old), 401);
	});

	await scenario("the-last-app-that-people-sign-in-to-stays-on", async () => {
		// A service is none.
		await expect(await off("service"), 200);
		await expect(await on("service"), 200);
		await expect(await off("other"), 200);
		const before = await everything();
		assert.equal(await why(await off("kernel"), 409), "last_sign_in_app");
		assert.deepEqual(await everything(), before);
		// One whose client somebody disabled by hand lets nobody in either.
		await expect(await on("other"), 200);
		await owner`UPDATE "oauthClient" SET disabled=true WHERE "clientId"=${other.client_id}`;
		assert.equal(await why(await off("kernel"), 409), "last_sign_in_app");
		await owner`UPDATE "oauthClient" SET disabled=false WHERE "clientId"=${other.client_id}`;

		// Two owners, the last two, at once.
		await owner`UPDATE member SET role='owner' WHERE "userId"='bob' AND "organizationId"='platform-org'`;
		const second = { origin, cookie: await cookie("bob") };
		const answers = await overlap("auth_audit", [
			() => off("kernel"),
			() => call("POST", "/v1/apps/other/off", { headers: second, body: {} }),
		]);
		await owner`UPDATE member SET role='member' WHERE "userId"='bob' AND "organizationId"='platform-org'`;
		assert.equal(answers[0].status, 200);
		assert.equal(await why(answers[1], 409), "last_sign_in_app");
		await expect(await on("kernel"), 200);
	});

	await scenario(
		"switching-twice-or-without-sense-changes-nothing",
		async () => {
			await expect(await off("service", { reason: "r".repeat(200) }), 200);
			const before = await everything();
			const from = await newest();
			for (const [answer, status, reason] of [
				[await off("service"), 409, "already_off"],
				[await on("kernel"), 409, "already_on"],
				[await off("no-such-app"), 404, "unknown_app"],
				[await on("no-such-app"), 404, "unknown_app"],
			] as const)
				assert.equal(await why(answer, status), reason);
			for (const reason of ["", " ", "a\nb", "r".repeat(201), 7, null])
				assert.deepEqual(
					await json(await expect(await off("other", { reason }), 400)),
					{ error: "invalid_reason", max: 200 },
				);
			assert.deepEqual(await everything(), before);
			assert.equal(await newest(), from);
			await expect(await on("service"), 200);
			assert.equal(
				(await owner`SELECT off_reason FROM auth_app WHERE app='service'`)[0]
					?.off_reason,
				null,
				"and what somebody typed is gone",
			);
		},
	);

	// --- 06-3: view and edit.

	await scenario("an-app-is-shown-as-it-is-and-never-its-secret", async () => {
		const [{ created_at, audience }] =
			await owner`SELECT created_at, audience FROM auth_app WHERE app='kernel'`;
		const web = {
			app: "kernel",
			name: "kernel",
			type: "web",
			off: null,
			audience,
			client_id: kernel.client_id,
			redirects: [callback],
			app_sessions: true,
			sign_out: "all",
			access_token_seconds: 300,
			version: 1,
			created_at: created_at.toISOString(),
		};
		assert.deepEqual(await seen("kernel"), web);
		const plain = await seen("service");
		assert.equal(plain.type, "service");
		assert.deepEqual(plain.redirects, []);
		const listed = await manage("GET", "");
		assert.deepEqual(
			(await json(await expect(listed, 200))).apps,
			await Promise.all(["kernel", "other", "service"].map(seen)),
		);
		const text = JSON.stringify([
			await seen("kernel"),
			await json(await manage("GET", "")),
		]);
		for (const {
			clientSecret,
		} of await owner`SELECT "clientSecret" FROM "oauthClient"`)
			assert.ok(!text.includes(clientSecret), "a hash");
		for (const [value, what] of handedOut)
			if (what === "secret") assert.ok(!text.includes(value), "a secret");
		assert.equal(
			await why(await manage("GET", "/no-such-app"), 404),
			"unknown_app",
		);
	});

	await scenario("an-edited-app-signs-in-to-its-new-address-only", async () => {
		const browser = await cookie("sam");
		const next = "https://kernel.test/new/callback?from=stellarc";
		const from = await newest();
		const now = await done(
			await manage("PATCH", "/kernel", {
				name: "The Kernel \u2014 caf\u00e9",
				// Twice the same is once.
				redirects: [next, next],
			}),
		);
		assert.equal(now.name, "The Kernel \u2014 caf\u00e9");
		assert.deepEqual(now.redirects, [next]);
		assert.deepEqual(await seen("kernel"), now);
		// Not the names: somebody typed them.
		assert.deepEqual(await recorded(from), [
			{
				actor: "user:owner-user",
				kind: "app.change",
				subject: "app:kernel",
				detail: {
					renamed: true,
					redirect_uris: [next],
					previous: { redirect_uris: [callback] },
				},
			},
		]);
		const { target } = await authorize(kernel, browser, { redirect: next });
		assert.ok(target.href.startsWith(`${next}&`), "as it was given");
		assert.ok(target.searchParams.get("code"));
		const before = await authorize(kernel, browser);
		assert.equal(before.target.origin, origin);
		assert.equal(before.target.searchParams.get("code"), null);

		// The same again is no change, and one field leaves the other alone.
		const then = await newest();
		for (const body of [{}, { name: now.name }, { redirects: [next] }])
			assert.deepEqual(await done(await manage("PATCH", "/kernel", body)), now);
		assert.equal(await newest(), then);
		const back = await done(
			await manage("PATCH", "/kernel", { redirects: [callback] }),
		);
		assert.equal(back.name, now.name);
		assert.deepEqual((await recorded(then))[0]?.detail, {
			renamed: false,
			redirect_uris: [callback],
			previous: { redirect_uris: [next] },
		});
		await exchange(kernel, await code(kernel, browser));
		assert.deepEqual(
			(await done(await manage("PATCH", "/service", { name: "A service" })))
				.redirects,
			[],
		);
	});

	const wrongAddresses: Record<string, unknown> = {
		"not a string": 7,
		"no address": "kernel",
		"no https": "http://kernel.test/cb",
		"another scheme": "com.example.app:/cb",
		"a user": "https://user@kernel.test/cb",
		"a password alone": "https://:pw@kernel.test/cb",
		"a fragment": "https://kernel.test/cb#x",
		"an empty fragment": "https://kernel.test/cb#",
		"a space before": " https://kernel.test/cb",
		"a space inside": "https://kernel.test/a b",
		"a tab": "https://kernel.test/a\tb",
		"a line break": "https://kernel.test/cb\n",
		"a zero": "https://kernel.test/a\0b",
		"a DEL": "https://kernel.test/a\u007fb",
		"no ASCII": "https://kernel.test/caf\u00e9",
		"half a character": "https://kernel.test/\ud83d",
		"too long": `https://kernel.test/${"x".repeat(500)}`,
		"the issuer": `${origin}/cb`,
		"the issuer on another port": `${origin}:8443/cb`,
		"the issuer in capitals": "https://AUTH.Invalid/cb",
		"the issuer with a dot": "https://auth.invalid./cb",
		...Object.fromEntries(
			["code", "state", "iss", "error", "error_description", "error_uri"].map(
				(name) => [`its own ${name}`, `https://kernel.test/cb?a=1&${name}=x`],
			),
		),
		"an escaped code": "https://kernel.test/cb?%63ode=x",
	};
	await scenario("an-address-that-is-none-is-refused-everywhere", async () => {
		const before = await everything();
		for (const [what, address] of Object.entries(wrongAddresses))
			for (const answer of [
				await manage("PATCH", "/kernel", { redirects: [callback, address] }),
				await provision(
					{
						app: "wrong",
						audience: "https://wrong.test",
						redirects: [address],
					},
					site,
				),
			])
				assert.equal(await why(answer, 400), "invalid_redirect", what);
		for (const redirects of [
			"https://kernel.test/cb",
			null,
			{},
			Array.from({ length: 17 }, (_, i) => `https://kernel.test/${i}`),
		])
			assert.equal(
				await why(await manage("PATCH", "/kernel", { redirects }), 400),
				"invalid_redirect",
			);
		assert.deepEqual(await everything(), before);
		const most = Array.from({ length: 16 }, (_, i) => `https://k.test/${i}`);
		assert.deepEqual(
			(await done(await manage("PATCH", "/kernel", { redirects: most })))
				.redirects,
			most,
		);
		await done(await manage("PATCH", "/kernel", { redirects: [callback] }));
	});

	await scenario(
		"a-name-is-for-people-and-an-app-stays-what-it-is",
		async () => {
			const before = await everything();
			const from = await newest();
			for (const name of badNames) {
				assert.equal(
					await why(await manage("PATCH", "/kernel", { name }), 400),
					"invalid_name",
					JSON.stringify(name),
				);
				assert.equal(
					await why(
						await provision(
							{ app: "wrong", audience: "https://wrong.test", name },
							site,
						),
						400,
					),
					"invalid_name",
				);
			}
			for (const [app, body, reason] of [
				["service", { redirects: [callback] }, "not_a_web_app"],
				["service", { redirects: [] }, "not_a_web_app"],
				["kernel", { redirects: [] }, "redirect_required"],
			] as const)
				assert.equal(
					await why(await manage("PATCH", `/${app}`, body), 409),
					reason,
				);
			for (const field of [
				"app",
				"audience",
				"client_id",
				"client_secret",
				"type",
				"manifest",
			])
				assert.deepEqual(
					await json(
						await expect(
							await manage("PATCH", "/kernel", { name: "Other", [field]: "x" }),
							400,
						),
					),
					{ error: "unknown_field", field },
				);
			assert.equal(
				await why(await manage("PATCH", "/no-such-app", { name: "x" }), 404),
				"unknown_app",
			);
			assert.deepEqual(await everything(), before);
			assert.equal(await newest(), from);
			const named = await add({
				app: "named",
				audience: "https://named.test",
				// As without any.
				redirects: null,
				name: "A named one",
			});
			assert.equal((named as Client & { name: string }).name, "A named one");
			assert.equal((await seen("named")).name, "A named one");
		},
	);

	// --- What the database itself holds.

	const role = `"${roleName}"`;
	await scenario("an-app-keeps-its-id-and-audience", async () => {
		const asRuntime = (change: string, app = "kernel") =>
			sqlState(() =>
				runtime.unsafe(`UPDATE auth_app SET ${change} WHERE app='${app}'`),
			);
		// The runtime role has no right to these two at all.
		for (const change of ["app='x'", "audience='https://x.test'"])
			assert.equal(await asRuntime(change), "42501", change);
		await owner.unsafe(`GRANT UPDATE (app, audience) ON auth_app TO ${role}`);
		try {
			for (const change of [
				"app='x'",
				"audience='https://x.test'",
				"off_at=now()",
				"off_by='owner-user'",
				"audience='https://x.test', off_at=now(), off_by='owner-user'",
			]) {
				assert.equal(await asRuntime(change), "23001", change);
				// The owner's login too, and as a replica.
				assert.equal(
					await sqlState(() =>
						owner.begin(async (tx) => {
							await tx`SET LOCAL session_replication_role = replica`;
							await tx.unsafe(
								`UPDATE auth_app SET ${change} WHERE app='kernel'`,
							);
						}),
					),
					"23001",
					change,
				);
			}
			await expect(await off("other"), 200);
			for (const change of ["off_at=NULL", "off_by=NULL", "off_at=now()"])
				assert.equal(await asRuntime(change, "other"), "23001", change);
			await expect(await on("other"), 200);
		} finally {
			await owner.unsafe(
				`REVOKE UPDATE (app, audience) ON auth_app FROM ${role}`,
			);
		}
	});

	await scenario("no-start-without-what-holds-an-app", async () => {
		const [{ body }] = await owner`
			SELECT pg_get_functiondef('auth_app_fixed()'::regprocedure) AS body`;
		const made =
			"CREATE TRIGGER auth_app_fixed BEFORE UPDATE ON auth_app FOR EACH ROW EXECUTE FUNCTION auth_app_fixed(); ALTER TABLE auth_app ENABLE ALWAYS TRIGGER auth_app_fixed";
		const key = (how: string) =>
			`ALTER TABLE auth_app_session DROP CONSTRAINT auth_app_session_client_id_fkey, ADD CONSTRAINT auth_app_session_client_id_fkey FOREIGN KEY (client_id) REFERENCES auth_app(client_id)${how}`;
		const refused = /app privileges/;
		for (const [weaken, restore, said] of [
			["DROP TRIGGER auth_app_fixed ON auth_app", made, refused],
			[
				"ALTER TABLE auth_app ENABLE TRIGGER auth_app_fixed",
				"ALTER TABLE auth_app ENABLE ALWAYS TRIGGER auth_app_fixed",
				refused,
			],
			[
				"CREATE OR REPLACE FUNCTION auth_app_fixed() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
				body,
				refused,
			],
			[key(""), key(" ON UPDATE CASCADE"), /auth_app_session_client_id_fkey/],
			[
				`GRANT UPDATE (audience) ON auth_app TO ${role}`,
				`REVOKE UPDATE (audience) ON auth_app FROM ${role}`,
				/wrong_rights: auth_app\(audience\) UPDATE/,
			],
			[
				`GRANT UPDATE ("clientSecret") ON "oauthClient" TO ${role}`,
				`REVOKE UPDATE ("clientSecret") ON "oauthClient" FROM ${role}`,
				/wrong_rights: oauthClient\(clientSecret\) UPDATE/,
			],
		] as const) {
			await owner.unsafe(weaken);
			try {
				await assert.rejects(build(), said, weaken);
			} finally {
				await owner.unsafe(restore);
			}
		}
		await (await build()).dispose();
	});
});
