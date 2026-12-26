import assert from "node:assert/strict";
import { authApps } from "./apps";
import {
	as,
	type Client,
	call,
	callback,
	check,
	claims,
	cookie,
	expect,
	grantAlice,
	joinBeta,
	json,
	machine,
	manifest,
	origin,
	overlap,
	owner,
	pass,
	provision,
	roleName,
	rows,
	runtimeSql,
	secret,
	setCeiling,
	start,
	token,
	who,
} from "./check-harness";
import { hashClientSecret } from "./issuer";

await check(async () => {
	const { apps, bootstrap } = await start();

	// Provision gateway: secret once, client linked only to its resource.
	const ownerCookie = await cookie("owner-user");
	const provisioned = await provision(
		{ app: "gateway", audience: "https://gateway.test", redirects: [callback] },
		as({ cookie: ownerCookie }),
	);
	await expect(provisioned, 201);
	const gateway = (await provisioned.json()) as Client;
	assert.equal(gateway.app, "gateway");
	assert.equal(gateway.audience, "https://gateway.test");
	assert.ok(/^[0-9a-f]{32}$/.test(gateway.client_id), "client id shape");
	assert.ok(gateway.client_secret.length >= 40, "client secret entropy");
	const listed = await call("GET", "/v1/apps", {
		headers: { cookie: ownerCookie },
	});
	await expect(listed, 200);
	assert.equal(listed.headers.get("referrer-policy"), "same-origin");
	const list = (await json(listed)).apps as Record<string, unknown>[];
	assert.equal(list.length, 1);
	assert.equal(list[0]?.app, "gateway");
	assert.ok(!JSON.stringify(list).includes(gateway.client_secret));
	const twice = await provision(
		{ app: "gateway", audience: "https://gateway.test" },
		as({ cookie: ownerCookie }),
	);
	await expect(twice, 409);
	assert.ok(!(await twice.text()).includes(gateway.client_secret));
	const [client] = await owner`
		SELECT "tokenEndpointAuthMethod","requirePKCE","grantTypes","redirectUris",
			"clientSecret","clientCredentialsScopes","skipConsent" FROM "oauthClient"
		WHERE "clientId"=${gateway.client_id}`;
	assert.equal(client?.tokenEndpointAuthMethod, "client_secret_basic");
	assert.equal(client?.requirePKCE, true);
	assert.equal(client?.skipConsent, true);
	assert.deepEqual([...(client?.grantTypes ?? [])].sort(), [
		"authorization_code",
		"client_credentials",
	]);
	assert.deepEqual(client?.redirectUris, [callback]);
	assert.deepEqual(client?.clientCredentialsScopes, ["apps:register"]);
	assert.notEqual(client?.clientSecret, gateway.client_secret);
	assert.equal(
		client?.clientSecret,
		hashClientSecret(secret, gateway.client_secret),
	);
	const links = await owner`
		SELECT l."resourceId" AS audience, r.id IS NOT NULL AS registered
		FROM "oauthClientResource" l LEFT JOIN "oauthResource" r ON r.identifier = l."resourceId"
		WHERE l."clientId"=${gateway.client_id}`;
	assert.deepEqual(
		links.map((l) => ({ ...l })),
		[{ audience: "https://gateway.test", registered: true }],
	);
	const [appRow] =
		await owner`SELECT client_id FROM auth_app WHERE app='gateway'`;
	assert.equal(appRow?.client_id, gateway.client_id);
	pass("provision-gateway-secret-once-linked-only-to-its-resource");

	// Provision refusals.
	const bobCookie = await cookie("bob");
	const stranger = await provision(
		{ app: "x", audience: "https://x.test" },
		as({ cookie: bobCookie }),
	);
	await expect(stranger, 403);
	assert.equal((await json(stranger)).error, "platform_owner_required");
	assert.equal(
		(await provision({ app: "x", audience: "https://x.test" }, as({}))).status,
		401,
	);
	assert.equal(
		(
			await provision(
				{ app: "x", audience: "https://x.test" },
				{ cookie: ownerCookie },
			)
		).status,
		403,
		"a cookie-authenticated mutation without an origin header is refused",
	);
	for (const foreign of ["https://foreign.invalid", "null"])
		assert.equal(
			(
				await provision(
					{ app: "x", audience: "https://x.test" },
					{ cookie: ownerCookie, origin: foreign },
				)
			).status,
			403,
			`origin ${foreign}`,
		);
	for (const [body, reason] of [
		[{ app: "auth", audience: "https://x.test" }, "invalid_app_id"],
		[{ app: "platform", audience: "https://x.test" }, "invalid_app_id"],
		[{ app: "system", audience: "https://x.test" }, "invalid_app_id"],
		[{ app: "Gateway", audience: "https://x.test" }, "invalid_app_id"],
		[{ app: "x", audience: "http://x.test" }, "invalid_audience"],
		// Short as it is sent, and 1,815 characters as it is stored.
		[
			{ app: "x", audience: `https://x.test/${"€".repeat(200)}` },
			"invalid_audience",
		],
		[{ app: "x", audience: `${origin}/api` }, "issuer_audience_refused"],
		[{ app: "x", audience: "https://user:pw@x.test" }, "invalid_audience"],
		[{ app: "x", audience: "https://x.test?tenant=a" }, "invalid_audience"],
		[
			{ app: "x", audience: "https://x.test", redirects: ["http://x.test/cb"] },
			"invalid_redirect",
		],
	] as const) {
		const r = await provision(body, as({ cookie: ownerCookie }));
		await expect(r, 400);
		assert.equal((await json(r)).error, reason, JSON.stringify(body));
	}
	// One spelling per audience: a whole-origin audience is the bare origin,
	// so the other spelling is the same app, not a second one.
	const normalized = await provision(
		{ app: "root", audience: "https://root.test/" },
		as({ cookie: ownerCookie }),
	);
	await expect(normalized, 201);
	assert.equal((await normalized.json()).audience, "https://root.test");
	const respelled = await provision(
		{ app: "root-again", audience: "https://root.test" },
		as({ cookie: ownerCookie }),
	);
	await expect(respelled, 409);
	assert.equal((await json(respelled)).error, "audience_taken");
	assert.equal(
		(
			await call("GET", "/v1/apps", {
				headers: { cookie: ownerCookie, "sec-fetch-site": "cross-site" },
			})
		).status,
		403,
	);
	pass("provision-refuses-non-owner-reserved-and-insecure-input");

	// Manifest registration by the app's own client_credentials token.
	const gatewayToken = await machine(gateway);
	const machineClaims = await claims(gatewayToken);
	assert.equal(machineClaims.aud, "https://gateway.test");
	assert.equal(machineClaims.azp, gateway.client_id);
	assert.equal(machineClaims.sub, gateway.client_id);
	assert.equal(machineClaims.sid, undefined);
	assert.equal(machineClaims.scope, "apps:register");
	assert.equal(
		(machineClaims.exp as number) - (machineClaims.iat as number),
		300,
	);
	const missing = await manifest(gatewayToken, "gateway", {
		permissions: ["gateway:llm:stream"],
	});
	await expect(missing, 428);
	const prefix = await manifest(
		gatewayToken,
		"gateway",
		{ permissions: ["gateway:llm:stream", "other:llm:stream"] },
		'"0"',
	);
	await expect(prefix, 400);
	assert.equal((await json(prefix)).error, "invalid_permissions");
	const stale = await manifest(
		gatewayToken,
		"gateway",
		{ permissions: ["gateway:llm:stream"] },
		'"7"',
	);
	await expect(stale, 412);
	const registered = await manifest(
		gatewayToken,
		"gateway",
		{
			permissions: [
				"gateway:mcp:status",
				"gateway:llm:stream",
				"gateway:llm:stream",
			],
		},
		'"0"',
	);
	await expect(registered, 200);
	const first = await json(registered);
	assert.deepEqual(first.permissions, [
		"gateway:llm:stream",
		"gateway:mcp:status",
	]);
	assert.equal(first.version, 1);
	assert.equal(first.etag, '"1"');
	const staleAgain = await manifest(
		gatewayToken,
		"gateway",
		{ permissions: ["gateway:llm:stream"] },
		'"0"',
	);
	await expect(staleAgain, 412);
	const catalog =
		await owner`SELECT permission FROM auth_permission WHERE app='gateway' ORDER BY permission`;
	assert.deepEqual(
		catalog.map((c) => c.permission),
		["gateway:llm:stream", "gateway:mcp:status"],
	);
	// A second app: its client cannot touch gateway's manifest, and vice versa.
	const second = await provision(
		{ app: "console", audience: "https://console.test" },
		as({ cookie: ownerCookie }),
	);
	await expect(second, 201);
	const consoleApp = (await second.json()) as Client;
	const [consoleClient] =
		await owner`SELECT "grantTypes" FROM "oauthClient" WHERE "clientId"=${consoleApp.client_id}`;
	assert.deepEqual(consoleClient?.grantTypes, ["client_credentials"]);
	const consoleToken = await machine(consoleApp);
	const foreign = await manifest(
		consoleToken,
		"gateway",
		{ permissions: ["gateway:llm:stream"] },
		'"1"',
	);
	await expect(foreign, 403);
	assert.equal((await json(foreign)).error, "app_client_mismatch");
	const crossed = await manifest(
		gatewayToken,
		"console",
		{ permissions: ["console:x:y"] },
		'"0"',
	);
	await expect(crossed, 403);
	assert.equal((await json(crossed)).error, "app_client_mismatch");
	const anonymousManifest = await manifest(
		"",
		"gateway",
		{ permissions: [] },
		'"1"',
	);
	await expect(anonymousManifest, 401);
	const garbage = await call("PUT", "/v1/apps/gateway/manifest", {
		headers: { authorization: "Bearer not.a.jwt", "if-match": '"1"' },
		body: { permissions: [] },
	});
	await expect(garbage, 401);
	assert.equal(
		(await json(garbage)).error,
		"client_credentials_token_required",
	);
	// A machine token cannot carry user-delegated scopes.
	assert.equal(
		(
			await token(
				gateway,
				{
					grant_type: "client_credentials",
					resource: gateway.audience,
					scope: "openid",
				},
				400,
			)
		).error,
		"invalid_scope",
	);
	pass("manifest-precondition-prefix-and-client-binding");

	await grantAlice();
	await joinBeta(bootstrap);
	await setCeiling("owner-user", "beta", {
		permissions: ["gateway:llm:stream"],
	});

	// Removing a permission that is still granted needs confirmation.
	await setCeiling("owner-user", "acme", {
		permissions: ["gateway:llm:stream", "gateway:mcp:status"],
	});
	const unconfirmed = await manifest(
		gatewayToken,
		"gateway",
		{ permissions: ["gateway:llm:stream"] },
		'"1"',
	);
	await expect(unconfirmed, 409);
	const conflict = await json(unconfirmed);
	assert.equal(conflict.error, "removal_unconfirmed");
	assert.deepEqual(conflict.permissions, ["gateway:mcp:status"]);
	assert.deepEqual(
		(
			await owner`SELECT permission FROM auth_permission WHERE app='gateway' ORDER BY permission`
		).map((c) => c.permission),
		["gateway:llm:stream", "gateway:mcp:status"],
		"a refused removal changes nothing",
	);
	const confirmed = await manifest(
		gatewayToken,
		"gateway",
		{
			permissions: ["gateway:llm:stream"],
			confirm_removals: ["gateway:mcp:status"],
		},
		'"1"',
	);
	await expect(confirmed, 200);
	assert.equal((await json(confirmed)).version, 2);
	const aliceEverywhere = [
		{ id: "acme", permissions: ["gateway:llm:stream"] },
		{ id: "beta", permissions: ["gateway:llm:stream"] },
	];
	assert.deepEqual(
		await apps.effectivePermissions("alice", gateway.audience),
		aliceEverywhere,
	);
	const ceiling = (who: string, permissions: string[]) =>
		call("PUT", "/v1/orgs/acme/ceiling", {
			headers: { cookie: who, origin, "if-match": "*" },
			body: { permissions },
		});
	assert.equal(
		(await ceiling(ownerCookie, ["gateway:llm:stream", "gateway:mcp:status"]))
			.status,
		200,
	);
	// A signed-in non-owner (bob's earlier session was ended above).
	const deniedCeiling = await ceiling(await cookie("bob"), []);
	await expect(deniedCeiling, 403);
	assert.equal((await json(deniedCeiling)).error, "platform_owner_required");
	assert.deepEqual(
		await apps.effectivePermissions("alice", gateway.audience),
		aliceEverywhere,
		"the catalog, not only the ceiling, bounds permissions",
	);
	pass("manifest-removal-still-granted-requires-confirmation");

	// Version 3, so that both writers below name it.
	await expect(
		await manifest(
			gatewayToken,
			"gateway",
			{ permissions: ["gateway:llm:stream"] },
			"*",
		),
		200,
	);

	// Two writers presenting the same precondition: exactly one lands.
	const write = (permissions: string[]) => () =>
		manifest(gatewayToken, "gateway", { permissions }, '"3"');
	const writers = await overlap("auth_audit", [
		write(["gateway:llm:stream", "gateway:mcp:status"]),
		write(["gateway:llm:stream"]),
	]);
	assert.deepEqual(
		writers.map((r) => r.status),
		[200, 412],
	);
	assert.equal(
		Number(
			(await owner`SELECT version FROM auth_app WHERE app='gateway'`)[0]
				.version,
		),
		4,
	);
	pass("concurrent-manifest-writers-exactly-one-lands");

	// The database ends a transaction that waits three seconds for its issuer.
	let hashed = 0;
	const slow = authApps(runtimeSql, {
		issuerOrigin: origin,
		async hashSecret(value) {
			hashed++;
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM pg_stat_activity
					WHERE usename=${roleName} AND state LIKE 'idle in transaction%'`),
				0,
			);
			return hashClientSecret(secret, value);
		},
	});
	await slow.provisionApp(await who("owner-user"), {
		app: "slow",
		audience: "https://slow.test",
	});
	assert.equal(hashed, 1);
	pass("a-secret-is-hashed-before-the-transaction-begins");
});
