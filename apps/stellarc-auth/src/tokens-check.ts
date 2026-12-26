import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
	as,
	authorize,
	type Client,
	call,
	callback,
	check,
	claims,
	code,
	cookie,
	decision,
	exchange,
	expect,
	grantAlice,
	json,
	machine,
	manifest,
	origin,
	owner,
	pass,
	provision,
	rows,
	scenario,
	setCeiling,
	setRoleGrants,
	start,
	token,
	userToken,
	withGateway,
	withKernel,
} from "./check-harness";

await check(async () => {
	const { bootstrap } = await start();
	const { gateway } = await withGateway();
	await grantAlice();

	// Authorization code + PKCE; access token verified against JWKS.
	const aliceCookie = await cookie("alice");
	const firstCode = await code(gateway, aliceCookie);
	const tokens = await exchange(gateway, firstCode);
	assert.equal(typeof tokens.access_token, "string");
	assert.equal(typeof tokens.id_token, "string");
	assert.equal(tokens.refresh_token, undefined, "no refresh tokens");
	assert.equal(tokens.token_type, "Bearer");
	const aliceToken = tokens.access_token as string;
	const access = await claims(aliceToken);
	// With the openid scope the provider adds its userinfo audience, which
	// is what a resource server must accept beside its own.
	assert.deepEqual(access.aud, [
		"https://gateway.test",
		`${origin}/api/auth/oauth2/userinfo`,
	]);
	assert.equal(access.azp, gateway.client_id);
	assert.equal(access.client_id, gateway.client_id);
	assert.equal(access.sub, "alice");
	assert.equal(typeof access.sid, "string");
	assert.equal(access.scope, "openid");
	assert.equal((access.exp as number) - (access.iat as number), 300);
	assert.deepEqual(access.orgs, [{ id: "acme" }]);
	assert.ok(!JSON.stringify(access).includes("gateway:"), "no permission");
	const id = await claims(tokens.id_token as string, gateway.client_id);
	assert.equal(id.nonce, firstCode.nonce);
	assert.equal(id.iss, origin);
	// ID token and userinfo carry identity only, never permissions.
	const userinfo = await call("GET", "/api/auth/oauth2/userinfo", {
		headers: { authorization: `Bearer ${aliceToken}` },
	});
	await expect(userinfo, 200);
	const info = await json(userinfo);
	assert.equal(info.sub, "alice");
	assert.ok(!("orgs" in info));
	pass("token-authorization-code-pkce-claims-verified-against-jwks");

	// No refresh tokens: every user grant ends with its fixed session.
	// offline_access is not offered, and the refresh grant is not allowed.
	const offline = await authorize(gateway, aliceCookie, {
		query: { scope: "openid offline_access" },
	});
	assert.equal(offline.target.searchParams.get("error"), "invalid_scope");
	assert.equal(offline.target.searchParams.get("code"), null);
	const refresh = await token(
		gateway,
		{ grant_type: "refresh_token", refresh_token: "x".repeat(32) },
		400,
	);
	assert.ok(
		["unsupported_grant_type", "unauthorized_client", "invalid_grant"].includes(
			String(refresh.error),
		),
		String(refresh.error),
	);
	pass("no-refresh-tokens-grants-end-with-session");

	// A second app's audience is refused for the gateway client.
	const foreignAudience = await authorize(gateway, aliceCookie, {
		resource: "https://console.test",
	});
	assert.equal(
		`${foreignAudience.target.origin}${foreignAudience.target.pathname}`,
		callback,
	);
	assert.equal(
		foreignAudience.target.searchParams.get("error"),
		"invalid_target",
	);
	assert.equal(foreignAudience.target.searchParams.get("code"), null);
	assert.equal(
		(
			await token(
				gateway,
				{ grant_type: "client_credentials", resource: "https://console.test" },
				400,
			)
		).error,
		"invalid_target",
	);
	pass("refuse-foreign-audience-for-gateway-client");

	// Code replay, mismatched PKCE, unauthenticated or misdirected authorize.
	assert.equal(
		(await exchange(gateway, firstCode, 400)).error,
		"invalid_grant",
	);
	const once = await code(gateway, aliceCookie);
	assert.equal(
		(
			await token(
				gateway,
				{
					grant_type: "authorization_code",
					code: once.code,
					code_verifier: randomBytes(32).toString("base64url"),
					redirect_uri: callback,
					resource: gateway.audience,
				},
				400,
			)
		).error,
		"invalid_grant",
	);
	const anonymous = await authorize(gateway, "");
	assert.ok(anonymous.target.pathname.startsWith("/v1/sign-in"));
	assert.equal(anonymous.target.searchParams.get("code"), null);
	const silent = await authorize(gateway, "", { query: { prompt: "none" } });
	assert.equal(silent.target.searchParams.get("error"), "login_required");
	const wrongRedirect = await authorize(gateway, aliceCookie, {
		redirect: "https://gateway.test/other",
	});
	assert.equal(wrongRedirect.target.searchParams.get("code"), null);
	pass("refuse-replay-mismatched-pkce-and-unauthenticated-authorize");

	const { kernel, appSettings } = await withKernel(bootstrap);
	await scenario(
		"a-token-is-short-whatever-its-person-holds",
		async () => {
			// As long as they can be: ids, the address of the app, its permissions.
			const app = "a".repeat(63);
			const audience = `https://long.test/${"p".repeat(494)}`;
			assert.equal(audience.length, 512);
			const made = await provision(
				{ app, audience, redirects: [callback] },
				as({ cookie: await cookie("owner-user") }),
			);
			const client = (await (await expect(made, 201)).json()) as Client;
			const all = Array.from({ length: 256 }, (_, i) =>
				[app, "r".repeat(63), `a${String(i).padStart(62, "0")}`].join(":"),
			);
			const caller = await machine(client);
			await expect(
				await manifest(caller, app, { permissions: all }, '"0"'),
				200,
			);
			await appSettings(app);
			const orgs = Array.from({ length: 100 }, (_, i) =>
				String(i).padStart(64, "o"),
			);
			const [large, small] = orgs;
			await owner`INSERT INTO organization(id, name, slug, "createdAt") SELECT id, id, id, now() FROM unnest(${orgs}::text[]) AS id`;
			const grants = (org: string) => (org === large ? all : all.slice(0, 1));
			for (const org of orgs) {
				await setCeiling("owner-user", org, { permissions: grants(org) });
				await setRoleGrants("owner-user", org, "crew", grants(org));
			}
			for (const [who, held] of [
				["one-large-org", [large]],
				// Of a list with permissions only the small one would fit. Nobody
				// chooses it for them.
				["two-orgs", [large, small]],
				["a-hundred-orgs", orgs],
			] as const) {
				await owner`
					INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt")
					VALUES (${who}, 'Someone', ${`${who}@identity.invalid`}, true, now())`;
				await owner`
					INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
					SELECT ${who} || org, org, ${who}, 'crew', now() FROM unnest(${[...held]}::text[]) AS org`;
				const bearer = await userToken(client, await cookie(who));
				console.log(`  ${who}: ${bearer.length} characters`);
				assert.ok(bearer.length <= 4096, `${who}: ${bearer.length}`);
				assert.deepEqual(
					(await claims(bearer)).orgs,
					held.length === 1 ? [{ id: large }] : [],
				);
				for (const org of held) {
					const decided = await expect(
						await decision(caller, bearer, org),
						200,
					);
					assert.deepEqual((await json(decided)).permissions, grants(org));
				}
				const ask = (path: string, body: unknown) =>
					call("POST", path, {
						headers: { authorization: `Bearer ${caller}` },
						body,
					});
				const opened = await ask("/v1/sessions", { token: bearer });
				const { session } = await json(await expect(opened, 201));
				const listed = await ask("/v1/decisions/orgs", { session });
				assert.deepEqual(
					((await json(await expect(listed, 200))).orgs as { id: string }[])
						.map(({ id }) => id)
						.sort(),
					[...held].sort(),
				);
			}
		},
		30_000,
	);
	await scenario("no-token-that-everybody-refuses-is-issued", async () => {
		const many = (scope: string) => Array(400).fill(scope).join(" ");
		const sent = await authorize(gateway, aliceCookie, {
			query: { scope: many("openid") },
		});
		const value = sent.target.searchParams.get("code");
		assert.ok(value, sent.target.toString());
		const refused = [
			await exchange(gateway, { code: value, verifier: sent.verifier }, 400),
			await token(
				gateway,
				{
					grant_type: "client_credentials",
					resource: gateway.audience,
					scope: many("apps:register"),
				},
				400,
			),
		];
		for (const body of refused) {
			assert.equal(body.error, "invalid_request");
			assert.ok(!("access_token" in body));
		}
	});
	await scenario("every-access-token-is-for-exactly-one-app", async () => {
		const browser = await cookie("sam");
		const userinfo = `${origin}/api/auth/oauth2/userinfo`;
		for (const resource of [undefined, userinfo]) {
			const verifier = randomBytes(32).toString("base64url");
			const url = new URL("/api/auth/oauth2/authorize", origin);
			url.search = new URLSearchParams({
				response_type: "code",
				client_id: kernel.client_id,
				redirect_uri: callback,
				scope: "openid email",
				state: "no-app",
				code_challenge: createHash("sha256")
					.update(verifier)
					.digest("base64url"),
				code_challenge_method: "S256",
				...(resource ? { resource } : {}),
			}).toString();
			const r = await expect(
				await call("GET", `${url.pathname}${url.search}`, {
					headers: { cookie: browser },
				}),
				302,
			);
			const location = new URL(r.headers.get("location") ?? "", origin);
			const refused = await token(
				kernel,
				{
					grant_type: "authorization_code",
					code: location.searchParams.get("code") ?? "",
					code_verifier: verifier,
					redirect_uri: callback,
					...(resource ? { resource } : {}),
				},
				400,
			);
			assert.equal(refused.error, "invalid_target", String(resource));
			assert.equal(refused.access_token, undefined);
		}
		assert.equal(
			(await token(kernel, { grant_type: "client_credentials" }, 400)).error,
			"invalid_target",
		);
		assert.equal(
			await rows(owner`SELECT count(*)::int AS n FROM "oauthAccessToken"`),
			0,
		);
	});
});
