import assert from "node:assert/strict";
import {
	call,
	check,
	claims,
	code,
	cookie,
	decision,
	env,
	exchange,
	expect,
	fixture,
	grantAlice,
	joinBeta,
	json,
	live,
	machine,
	origin,
	owner,
	pass,
	start,
	userToken,
	withGateway,
} from "./check-harness";
import { stellarcAuthApp } from "./main";

await check(async () => {
	const { apps, bootstrap } = await start();
	const { gateway, gatewayToken, ownerCookie, consoleApp } =
		await withGateway();
	await grantAlice(apps);
	const aliceCookie = await cookie("alice");
	const aliceToken = await userToken(gateway, aliceCookie);
	const access = await claims(aliceToken);
	const bobCookie = await cookie("bob");
	const consoleToken = await machine(consoleApp);
	const sid = String(access.sid);
	const [before] = await owner`SELECT "expiresAt" FROM session WHERE id=${sid}`;

	// A user without membership: empty orgs, decision refused.
	const bobCode = await code(gateway, bobCookie);
	const bobToken = (await exchange(gateway, bobCode)).access_token as string;
	const bobClaims = await claims(bobToken);
	assert.deepEqual(bobClaims.orgs, []);
	const outsider = await decision(gatewayToken, bobToken, "acme");
	await expect(outsider, 403);
	assert.equal((await json(outsider)).error, "not_a_member");
	pass("refuse-non-member-empty-orgs-and-decision");

	// Live decisions: ceiling removal is immediate; tokens bind to the client.
	const granted = await decision(gatewayToken, aliceToken, "acme");
	await expect(granted, 200);
	const d = await json(granted);
	assert.deepEqual(
		{ subject: d.subject, org: d.org, permissions: d.permissions },
		{ subject: "alice", org: "acme", permissions: ["gateway:llm:stream"] },
	);
	assert.ok(
		(d.expires_at as number) > Math.floor(Date.now() / 1000) &&
			(d.expires_at as number) <= (access.exp as number),
	);
	await apps.setCeiling("owner-user", "acme", { permissions: [] });
	const emptied = await decision(gatewayToken, aliceToken, "acme");
	await expect(emptied, 200);
	assert.deepEqual((await json(emptied)).permissions, []);
	await apps.setCeiling("owner-user", "acme", {
		permissions: ["gateway:llm:stream"],
	});
	assert.deepEqual(
		(await json(await decision(gatewayToken, aliceToken, "acme"))).permissions,
		["gateway:llm:stream"],
	);
	// A decision reads session, ban, membership and permissions in one
	// snapshot: a ban and a widened ceiling committed after the eligibility
	// reads give the pre-change answer, never "not banned" with the new grant.
	const [{ id: instance }] = await owner`SELECT id FROM auth_instance`;
	let raced = false;
	const racing = await stellarcAuthApp(env, {
		plugins: [fixture],
		afterEligibilityRead: async () => {
			raced = true;
			await owner`UPDATE "user" SET banned=true WHERE id='alice'`;
			await owner`UPDATE auth_instance SET id=${`inst_${"0".repeat(32)}`}`;
			await apps.setCeiling("owner-user", "acme", {
				permissions: ["gateway:llm:stream", "gateway:mcp:status"],
			});
		},
	});
	try {
		const snapshot = await racing.handler(
			new Request(`${origin}/v1/decisions/authorization`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${gatewayToken}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ token: aliceToken, org: "acme" }),
			}),
		);
		await expect(snapshot, 200);
		assert.ok(raced, "the change landed after the eligibility reads");
		const { permissions, instance: told } = await json(snapshot);
		assert.deepEqual(
			{ permissions, told },
			{ permissions: ["gateway:llm:stream"], told: instance },
			"one snapshot for the whole decision",
		);
		const after = await decision(gatewayToken, aliceToken, "acme");
		await expect(after, 403);
		assert.equal((await json(after)).error, "user_banned", "and committed");
	} finally {
		await racing.dispose();
		await owner`UPDATE auth_instance SET id=${instance}`;
		await owner`UPDATE "user" SET banned=false WHERE id='alice'`;
		await apps.setCeiling("owner-user", "acme", {
			permissions: ["gateway:llm:stream"],
		});
	}
	// The decision expires with the session, and an expired session ends
	// authority exactly like a deleted one.
	const soon = new Date(Date.now() + 60_000);
	await owner`UPDATE session SET "expiresAt"=${soon} WHERE id=${sid}`;
	const bounded = await decision(gatewayToken, aliceToken, "acme");
	await expect(bounded, 200);
	const boundedAt = (await json(bounded)).expires_at as number;
	assert.ok(
		boundedAt > Math.floor(Date.now() / 1000) &&
			boundedAt <= Math.ceil(soon.getTime() / 1000),
		"expires_at is bounded by the session",
	);
	await owner`UPDATE session SET "expiresAt"=${new Date(Date.now() - 3_600_000)} WHERE id=${sid}`;
	const expired = await decision(gatewayToken, aliceToken, "acme");
	await expect(expired, 403);
	assert.equal((await json(expired)).error, "session_not_live");
	await owner`UPDATE session SET "expiresAt"=${before?.expiresAt} WHERE id=${sid}`;
	// Permissions are computed per call, never read from the token: an org the
	// user joined after issuance is decided from current rows.
	await joinBeta(bootstrap, apps);
	const unceiled = await decision(gatewayToken, aliceToken, "beta");
	await expect(unceiled, 200);
	assert.deepEqual(
		(await json(unceiled)).permissions,
		[],
		"a member of an org without a ceiling is granted nothing",
	);
	await apps.setCeiling("owner-user", "beta", {
		permissions: ["gateway:llm:stream"],
	});
	const joined = await decision(gatewayToken, aliceToken, "beta");
	await expect(joined, 200);
	assert.deepEqual((await json(joined)).permissions, ["gateway:llm:stream"]);
	assert.ok(
		!JSON.stringify(access.orgs).includes("beta"),
		"beta is not in the token snapshot",
	);
	const badOrg = await decision(gatewayToken, aliceToken, "not an org");
	await expect(badOrg, 400);
	assert.equal((await json(badOrg)).error, "invalid_org");
	// Another app's client presenting this token, a tampered token, a user
	// token used as the caller: all 401, each for its own reason.
	const otherClient = await decision(consoleToken, aliceToken, "acme");
	await expect(otherClient, 401);
	assert.equal((await json(otherClient)).error, "token_client_mismatch");
	// Tamper a signature bit that is significant: the last base64url character
	// of an Ed25519 signature carries padding bits decoders ignore.
	const [header, payload, signature] = aliceToken.split(".");
	const tampered = `${header}.${payload}.${signature.at(0) === "A" ? "B" : "A"}${signature.slice(1)}`;
	const tamperedDecision = await decision(gatewayToken, tampered, "acme");
	await expect(tamperedDecision, 401);
	assert.equal((await json(tamperedDecision)).error, "invalid_token");
	// A valid signature over different claims is not this token: permissions
	// cannot be forged into the payload.
	const forged = `${header}.${Buffer.from(
		JSON.stringify({
			...JSON.parse(Buffer.from(payload, "base64url").toString()),
			orgs: [{ id: "acme", permissions: ["gateway:llm:admin"] }],
		}),
	).toString("base64url")}.${signature}`;
	const forgedDecision = await decision(gatewayToken, forged, "acme");
	await expect(forgedDecision, 401);
	assert.equal((await json(forgedDecision)).error, "invalid_token");
	const userAsCaller = await call("POST", "/v1/decisions/authorization", {
		headers: { authorization: `Bearer ${aliceToken}` },
		body: { token: aliceToken, org: "acme" },
	});
	await expect(userAsCaller, 401);
	assert.equal(
		(await json(userAsCaller)).error,
		"client_credentials_token_required",
	);
	const machineAsUser = await decision(gatewayToken, gatewayToken, "acme");
	await expect(machineAsUser, 403);
	assert.equal((await json(machineAsUser)).error, "user_token_required");
	const [own] = await owner`
		SELECT actor, subject FROM auth_audit WHERE kind='decision.deny' ORDER BY id DESC LIMIT 1`;
	assert.match(own.subject, /^client:./, "an app's own token is about the app");
	assert.equal(own.subject, own.actor);
	assert.equal((await decision(gatewayToken, bobToken, "acme")).status, 403);
	// A deleted session or a banned user ends live authority immediately.
	await (await live().auth.$context).adapter.delete({
		model: "session",
		where: [{ field: "id", value: String(bobClaims.sid) }],
	});
	const ended = await decision(gatewayToken, bobToken, "acme");
	await expect(ended, 403);
	assert.equal((await json(ended)).error, "session_not_live");
	await owner`UPDATE "user" SET banned=true WHERE id='alice'`;
	const banned = await decision(gatewayToken, aliceToken, "acme");
	await expect(banned, 403);
	assert.equal((await json(banned)).error, "user_banned");
	await owner`UPDATE "user" SET "banExpires"='infinity' WHERE id='alice'`;
	const forever = await decision(gatewayToken, aliceToken, "acme");
	await expect(forever, 403);
	assert.equal((await json(forever)).error, "user_banned", "without an end");
	await owner`UPDATE "user" SET banned=false, "banExpires"=NULL WHERE id='alice'`;
	// A banned platform owner loses management authority at once too.
	for (const end of [null, "infinity"]) {
		await owner`UPDATE "user" SET banned=true, "banExpires"=${end} WHERE id='owner-user'`;
		const bannedOwner = await call("GET", "/v1/apps", {
			headers: { cookie: ownerCookie },
		});
		await expect(bannedOwner, 403);
		assert.equal((await json(bannedOwner)).error, "user_banned", String(end));
	}
	await owner`UPDATE "user" SET banned=false, "banExpires"=NULL WHERE id='owner-user'`;
	pass("decision-live-ceiling-session-ban-and-token-binding");
});
