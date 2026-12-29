import assert from "node:assert/strict";
import {
	as,
	check,
	cookie,
	decision,
	expect,
	grantAlice,
	json,
	manifest,
	minuteLater,
	owner,
	pass,
	provision,
	roleName,
	runtime,
	start,
	userToken,
	withGateway,
} from "./check-harness";

await check(async () => {
	await start();
	const { gateway, gatewayToken, ownerCookie } = await withGateway();
	await grantAlice();
	const aliceCookie = await cookie("alice");
	const aliceToken = await userToken(gateway, aliceCookie);
	const bobCookie = await cookie("bob");
	const bobToken = await userToken(gateway, bobCookie);
	// One refusal of each kind, and the catalog at version 2.
	await expect(await decision(gatewayToken, bobToken, "acme"), 403);
	await expect(
		await provision(
			{ app: "x", audience: "https://x.test" },
			as({ cookie: bobCookie }),
		),
		403,
	);
	await expect(
		await manifest(
			gatewayToken,
			"gateway",
			{ permissions: ["gateway:llm:stream"] },
			'"1"',
		),
		200,
	);

	// Audit rows exist for every change and deny; the runtime cannot
	// rewrite history, the platform pin or signing keys.
	const kinds = (await owner`SELECT kind FROM auth_audit ORDER BY id`).map(
		(r) => r.kind,
	);
	for (const kind of [
		"platform.pin",
		"app.provision",
		"app.manifest",
		"org.ceiling",
		"org.role_grants",
		"decision.deny",
		"manage.deny",
	])
		assert.ok(kinds.includes(kind), kind);
	const [deniedRow] = await owner`
		SELECT actor, subject, detail FROM auth_audit WHERE kind='decision.deny' ORDER BY id LIMIT 1`;
	assert.equal(deniedRow?.actor, `client:${gateway.client_id}`);
	assert.equal(deniedRow?.subject, "user:bob");
	assert.equal(deniedRow?.detail?.reason, "not_a_member");
	const auditText = JSON.stringify(await owner`SELECT detail FROM auth_audit`);
	assert.ok(!auditText.includes(gateway.client_secret), "no secret in audit");
	assert.ok(!auditText.includes(aliceToken), "no bearer token in audit");
	for (const statement of [
		() => runtime`UPDATE auth_audit SET actor='x' WHERE false`,
		() => runtime`DELETE FROM auth_audit WHERE false`,
		() => runtime`TRUNCATE auth_audit`,
		() =>
			runtime`INSERT INTO auth_platform(one, org_id) VALUES (true, 'other-org')`,
		() =>
			runtime`INSERT INTO jwks(id, "publicKey", "privateKey", "createdAt") VALUES ('x', '{}', '{}', now())`,
		() => runtime`DELETE FROM auth_app WHERE false`,
		() => runtime`UPDATE account SET "userId"='x' WHERE false`,
		() => runtime`DELETE FROM account WHERE false`,
		() => runtime`ALTER TABLE auth_audit ADD COLUMN x integer`,
		() => runtime`CREATE TABLE shadow(i integer)`,
	]) {
		await assert.rejects(
			statement(),
			(e: { code?: string }) => e?.code === "42501",
		);
	}
	pass("audit-rows-and-append-only-runtime-privileges");

	// A change and its audit row commit together. With the audit insert
	// refused, no change lands, and a refusal that cannot be recorded is
	// not answered as a refusal. Bob's was, less than a minute ago.
	await minuteLater();
	await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
	const audited = Number(
		(await owner`SELECT count(*)::int AS n FROM auth_audit`)[0].n,
	);
	const unrecorded = await provision(
		{ app: "noaudit", audience: "https://noaudit.test" },
		as({ cookie: ownerCookie }),
	);
	await expect(unrecorded, 503);
	assert.equal((await json(unrecorded)).error, "unavailable");
	for (const left of [
		() => owner`SELECT count(*)::int AS n FROM auth_app WHERE app='noaudit'`,
		() =>
			owner`SELECT count(*)::int AS n FROM "oauthClient" WHERE name='noaudit'`,
		() =>
			owner`SELECT count(*)::int AS n FROM "oauthResource" WHERE identifier='https://noaudit.test'`,
		() =>
			owner`SELECT count(*)::int AS n FROM "oauthClientResource" l LEFT JOIN "oauthClient" c ON c."clientId"=l."clientId" WHERE c.id IS NULL`,
	])
		assert.equal(Number((await left())[0].n), 0);
	// One name comes, one comes back and one goes.
	const catalog = async () => [
		...(await owner`SELECT version FROM auth_app WHERE app='gateway'`),
		...(await owner`SELECT * FROM auth_permission ORDER BY permission`),
	];
	const before = await catalog();
	const unlogged = await manifest(
		gatewayToken,
		"gateway",
		{ permissions: ["gateway:mcp:status", "gateway:new:use"] },
		'"2"',
	);
	await expect(unlogged, 503);
	assert.deepEqual(
		await catalog(),
		before,
		"an unrecorded change of a list does not land",
	);
	const silentDeny = await decision(gatewayToken, bobToken, "acme");
	await expect(silentDeny, 503);
	assert.equal((await json(silentDeny)).error, "audit_unavailable");
	await expect(await decision(gatewayToken, aliceToken, "acme"), 200);
	assert.equal(
		Number((await owner`SELECT count(*)::int AS n FROM auth_audit`)[0].n),
		audited,
	);
	await owner.unsafe(
		`GRANT INSERT (actor, kind, subject, detail) ON auth_audit TO "${roleName}"`,
	);
	const recordedAgain = await decision(gatewayToken, bobToken, "acme");
	await expect(recordedAgain, 403);
	const logged = await manifest(
		gatewayToken,
		"gateway",
		{ permissions: ["gateway:mcp:status", "gateway:new:use"] },
		'"2"',
	);
	await expect(logged, 200);
	assert.equal((await json(logged)).version, 3);
	assert.equal(
		Number((await owner`SELECT count(*)::int AS n FROM auth_audit`)[0].n),
		audited + 2,
	);
	pass("audit-failure-rolls-back-changes-and-refuses-silent-denials");
});
