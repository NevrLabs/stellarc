import assert from "node:assert/strict";
import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	sign,
} from "node:crypto";
import { connect } from "node:net";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { Pool } from "pg";
import postgres from "postgres";
import { z } from "zod";
import { authApps, Refused } from "./apps";
import { hashClientSecret, stellarcIssuer } from "./issuer";
import { assertAuthRuntimeDatabase, stellarcAuthApp } from "./main";
import { migrateAuth } from "./migrate";
import { fixtureRunGrants } from "./run-grant-fixture";

// Disposable PostgreSQL only. Every token is issued and verified by the local
// issuer; nothing here reaches a live IdP, a deploy or a shared credential.
const origin = "https://auth.invalid";
const secret = "issuer-check-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
const callback = "https://gateway.test/callback";
const required = (name: string) => {
	const value = process.env[name];
	if (typeof value !== "string" || !value) throw new Error(`${name} required`);
	return value;
};
const ownerDsn = required("SPIKE_OWNER_DSN");
const runtimeDsn = required("SPIKE_RUNTIME_DSN");
const runtimeUrl = new URL(runtimeDsn);
const roleName = decodeURIComponent(runtimeUrl.username);
const rolePassword = decodeURIComponent(runtimeUrl.password);
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(roleName) || !rolePassword)
	throw new Error("SPIKE_RUNTIME_DSN must name a role and a password");
// A fresh process, verifier and connections. Only the disposable DB survives.
if (process.argv[2] === "--replay") {
	const db = postgres(runtimeDsn, { max: 1 });
	const pool = new Pool({ connectionString: runtimeDsn, max: 1 });
	try {
		const apps = authApps(db, {
			issuerOrigin: origin,
			hashSecret: async (v) => hashClientSecret(secret, v),
		});
		const issuer = stellarcIssuer({
			origin,
			secret,
			database: pool,
			resources: await apps.audiences(),
			isPlatformOwner: apps.isPlatformOwner,
			effectivePermissions: apps.effectivePermissions,
		});
		const execute = fixtureRunGrants(db, apps, issuer.verifyAccessToken, {
			fixture: true,
			origin,
		});
		const input = JSON.parse(await Bun.stdin.text());
		assert.equal(input.action, "consume");
		const result = await execute(input).then(
			() => "allow",
			(e: unknown) => (e instanceof Refused ? e.reason : "error"),
		);
		console.log(result);
	} finally {
		await db.end();
		await pool.end();
	}
	process.exit(0);
}
const owner = postgres(ownerDsn, { max: 2, onnotice: () => {} });
const runtime = postgres(runtimeDsn, { max: 2, onnotice: () => {} });
const ownerPool = new Pool({ connectionString: ownerDsn, max: 2 });

type Client = {
	app: string;
	audience: string;
	client_id: string;
	client_secret: string;
};
type Issuer = ReturnType<typeof stellarcIssuer>;
type App = Awaited<ReturnType<typeof stellarcAuthApp>>;
let started: App | undefined;
const live = () => {
	if (!started) throw new Error("issuer not started");
	return started;
};

// Test-only session creation through the Better Auth internal adapter, as a
// server-only endpoint: it is never registered on the HTTP router.
const fixture = {
	id: "issuer-check-fixture",
	endpoints: {
		checkSession: createAuthEndpoint.serverOnly(
			{
				method: "POST",
				requireHeaders: true,
				body: z.object({ userId: z.string().min(1) }),
			},
			async (ctx) => {
				const session = await ctx.context.internalAdapter.createSession(
					ctx.body.userId,
					false,
				);
				const user = await ctx.context.internalAdapter.findUserById(
					ctx.body.userId,
				);
				if (!user) throw new Error("unknown fixture user");
				await setSessionCookie(ctx, { session, user }, false);
				return ctx.json({ ok: true });
			},
		),
	},
};
const env = {
	STELLARC_AUTH_ORIGIN: origin,
	STELLARC_AUTH_SECRET: secret,
	STELLARC_AUTH_DATABASE_URL: runtimeDsn,
};
const build = () => stellarcAuthApp(env, { plugins: [fixture] });

type Call = { body?: unknown; headers?: Record<string, string> };
async function call(method: string, path: string, init: Call = {}) {
	const headers = new Headers(init.headers);
	// A browser says where a request comes from; a case about that sets it.
	if (!headers.has("authorization") && !headers.has("sec-fetch-site"))
		headers.set("sec-fetch-site", "same-origin");
	let body: string | undefined;
	if (typeof init.body === "string") body = init.body;
	else if (init.body !== undefined) {
		headers.set("content-type", "application/json");
		body = JSON.stringify(init.body);
	}
	return live().handler(
		new Request(`${origin}${path}`, { method, headers, body }),
	);
}
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
/** Status first; the body is read only to explain a wrong one. */
async function expect(r: Response, status: number) {
	if (r.status !== status)
		throw new assert.AssertionError({
			message: `${r.status} (expected ${status}) ${await r.text()}`,
			expected: status,
			actual: r.status,
		});
	return r;
}
/** Collected cases: one run reports every failing case, and a hang fails its
 *  case instead of the run. The list is asserted empty after them. */
const failures: string[] = [];
async function scenario(name: string, run: () => Promise<void>, ms = 8_000) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			run(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`timed out after ${ms} ms`)),
					ms,
				);
			}),
		]);
		console.log(`PASS ${name}`);
	} catch (error) {
		failures.push(name);
		console.log(
			`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		clearTimeout(timer);
	}
}

async function cookie(userId: string) {
	const api = live().auth.api as unknown as {
		checkSession(args: {
			body: { userId: string };
			headers: Headers;
			asResponse: true;
		}): Promise<Response>;
	};
	const r = await api.checkSession({
		body: { userId },
		headers: new Headers(),
		asResponse: true,
	});
	await expect(r, 200);
	const value = r.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	assert.ok(value.includes("session_token="), "fixture session cookie");
	return value;
}
// Bootstrap identity rows are written through the owner role's adapter.
async function create(
	issuer: Issuer,
	model: "user" | "organization" | "member",
	data: Record<string, unknown>,
) {
	// forceAllowId: the adapter otherwise generates its own id and drops ours.
	await (await issuer.auth.$context).adapter.create({
		model,
		data,
		forceAllowId: true,
	});
}
const basic = (client: Client) =>
	`Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`;
const form = (params: Record<string, string>) =>
	new URLSearchParams(params).toString();
async function token(
	client: Client,
	params: Record<string, string>,
	status = 200,
) {
	const r = await call("POST", "/api/auth/oauth2/token", {
		headers: {
			authorization: basic(client),
			"content-type": "application/x-www-form-urlencoded",
		},
		body: form(params),
	});
	const raw = await r.text();
	assert.equal(r.status, status, raw);
	return JSON.parse(raw) as Record<string, unknown>;
}
async function machine(client: Client) {
	const t = await token(client, {
		grant_type: "client_credentials",
		resource: client.audience,
		scope: "apps:register",
	});
	assert.equal(typeof t.access_token, "string");
	return t.access_token as string;
}
const decision = (caller: string, bearer: string, org: string) =>
	call("POST", "/v1/decisions/authorization", {
		headers: { authorization: `Bearer ${caller}` },
		body: { token: bearer, org },
	});
const manifest = (
	bearer: string,
	app: string,
	body: unknown,
	ifMatch?: string,
) =>
	call("PUT", `/v1/apps/${app}/manifest`, {
		headers: {
			authorization: `Bearer ${bearer}`,
			...(ifMatch ? { "if-match": ifMatch } : {}),
		},
		body,
	});

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
const claims = (bearer: string, audience?: string) => {
	if (!jwks) throw new Error("issuer not started");
	return jwtVerify(bearer, jwks, {
		issuer: origin,
		algorithms: ["EdDSA"],
		clockTolerance: 0,
		...(audience ? { audience } : {}),
	}).then((v) => v.payload);
};

async function authorize(
	client: Client,
	session: string,
	options: {
		resource?: string;
		redirect?: string;
		query?: Record<string, string>;
	} = {},
) {
	const verifier = randomBytes(32).toString("base64url");
	const nonce = randomBytes(12).toString("hex");
	const url = new URL("/api/auth/oauth2/authorize", origin);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: options.redirect ?? callback,
		scope: "openid",
		state: "fixture-state",
		nonce,
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		resource: options.resource ?? client.audience,
		...options.query,
	}).toString();
	const r = await call("GET", `${url.pathname}${url.search}`, {
		headers: { cookie: session },
	});
	await expect(r, 302);
	const location = r.headers.get("location");
	assert.ok(location, "authorize must redirect");
	return { verifier, nonce, target: new URL(location, origin) };
}
async function code(client: Client, session: string, resource?: string) {
	const a = await authorize(client, session, { resource });
	assert.equal(
		`${a.target.origin}${a.target.pathname}`,
		callback,
		a.target.toString(),
	);
	assert.equal(a.target.searchParams.get("state"), "fixture-state");
	assert.equal(a.target.searchParams.get("iss"), origin);
	const value = a.target.searchParams.get("code");
	assert.ok(value, "authorization code");
	return { code: value, verifier: a.verifier, nonce: a.nonce };
}
const exchange = (
	client: Client,
	c: { code: string; verifier: string },
	status = 200,
) =>
	token(
		client,
		{
			grant_type: "authorization_code",
			code: c.code,
			code_verifier: c.verifier,
			redirect_uri: callback,
			resource: client.audience,
		},
		status,
	);

try {
	// 1. Owner migrate: registry tables, Better Auth tables, one signing key,
	//    and grants for the runtime role.
	await owner.unsafe(
		`CREATE ROLE "${roleName}" LOGIN PASSWORD '${rolePassword.replaceAll("'", "''")}'`,
	);
	const migrate = () =>
		migrateAuth({
			origin,
			secret,
			database: ownerPool,
			sql: owner,
			runtimeRole: roleName,
		});
	await migrate();
	const [keys] = await owner`SELECT count(*)::int AS n FROM jwks`;
	assert.ok((keys?.n ?? 0) >= 1, "owner migrate must provision a signing key");
	// Safe to run again: no second signing key, the grants re-applied.
	await migrate();
	const [rekeys] = await owner`SELECT count(*)::int AS n FROM jwks`;
	assert.equal(rekeys?.n, keys?.n, "a second migrate mints no key");
	await runtime`SELECT 1 FROM auth_platform`;
	await runtime`SELECT 1 FROM jwks`;
	console.log("PASS owner-migrate-runtime-grants-and-signing-key");

	// 2. Startup refusals: http origin, owner connection, unpinned platform org.
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_ORIGIN: "http://auth.invalid" },
			{ plugins: [fixture] },
		),
		/https origin/i,
	);
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_ORIGIN: "http://127.0.0.1:1439" },
			{ plugins: [fixture] },
		),
		/https origin/i,
	);
	await assert.rejects(build(), /platform org/i);
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_DATABASE_URL: ownerDsn },
			{ plugins: [fixture] },
		),
		/privileges/i,
	);
	// Loopback development is an explicit flag, and it admits only loopback:
	// it passes the origin check and nothing else.
	await assert.rejects(
		stellarcAuthApp(
			{
				...env,
				STELLARC_AUTH_ORIGIN: "http://auth.invalid",
				STELLARC_AUTH_LOOPBACK_DEV: "1",
			},
			{ plugins: [fixture] },
		),
		/https origin/i,
	);
	await assert.rejects(
		stellarcAuthApp(
			{
				...env,
				STELLARC_AUTH_ORIGIN: "http://127.0.0.1:1439",
				STELLARC_AUTH_LOOPBACK_DEV: "1",
				STELLARC_AUTH_DATABASE_URL: ownerDsn,
			},
			{ plugins: [fixture] },
		),
		/privileges/i,
	);
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_SECRET: "short" },
			{ plugins: [fixture] },
		),
		/32 characters/,
	);
	await assert.rejects(
		stellarcAuthApp(
			{ ...env, STELLARC_AUTH_DATABASE_URL: undefined },
			{ plugins: [fixture] },
		),
		/Missing STELLARC_AUTH_DATABASE_URL/,
	);
	console.log(
		"PASS startup-refuses-http-origin-owner-unpinned-org-and-bad-config",
	);

	// 3. Bootstrap as the owner role: platform org, owner, members, the pin.
	const bootstrap: Issuer = stellarcIssuer({
		origin,
		secret,
		database: ownerPool,
		resources: [],
		isPlatformOwner: async () => false,
		effectivePermissions: async () => [],
		plugins: [fixture],
	});
	const now = new Date();
	await create(bootstrap, "user", {
		id: "owner-user",
		name: "Owner",
		email: "owner@identity.invalid",
		emailVerified: true,
		createdAt: now,
		updatedAt: now,
	});
	await create(bootstrap, "user", {
		id: "bob",
		name: "Bob",
		email: "bob@identity.invalid",
		emailVerified: true,
		createdAt: now,
		updatedAt: now,
	});
	await create(bootstrap, "user", {
		id: "alice",
		name: "Alice",
		email: "alice@identity.invalid",
		emailVerified: true,
		createdAt: now,
		updatedAt: now,
	});
	await create(bootstrap, "organization", {
		id: "platform-org",
		name: "Stellarc",
		slug: "platform",
		createdAt: now,
	});
	await create(bootstrap, "organization", {
		id: "acme",
		name: "Acme",
		slug: "acme",
		createdAt: now,
	});
	await create(bootstrap, "member", {
		organizationId: "platform-org",
		userId: "owner-user",
		role: "owner",
		createdAt: now,
	});
	// Platform-org membership without the owner role is not platform authority.
	await create(bootstrap, "member", {
		organizationId: "platform-org",
		userId: "bob",
		role: "member",
		createdAt: now,
	});
	await create(bootstrap, "member", {
		organizationId: "acme",
		userId: "alice",
		role: "engineer",
		createdAt: now,
	});
	const ownerApps = authApps(owner, {
		issuerOrigin: origin,
		hashSecret: (v) => Promise.resolve(hashClientSecret(secret, v)),
	});
	await ownerApps.pinPlatformOrg("platform-org");
	// The pin is write-once: a different, existing org is refused.
	await assert.rejects(
		ownerApps.pinPlatformOrg("acme"),
		(e: unknown) => e instanceof Refused && e.status === 409,
	);
	// Re-running the migrate with the same pin changes nothing.
	await migrateAuth({
		origin,
		secret,
		database: ownerPool,
		sql: owner,
		runtimeRole: roleName,
		platformOrg: "platform-org",
	});
	const [pins] = await owner`SELECT count(*)::int AS n FROM auth_platform`;
	const [pinAudits] = await owner`
		SELECT count(*)::int AS n FROM auth_audit WHERE kind = 'platform.pin'
	`;
	assert.equal(pins?.n, 1);
	assert.equal(pinAudits?.n, 1, "the pin is recorded once");
	started = await build();
	jwks = createRemoteJWKSet(new URL("/api/auth/jwks", origin), {
		[customFetch]: (input, init) => live().handler(new Request(input, init)),
	});
	const apps = live().apps;
	assert.deepEqual(await apps.effectivePermissions("owner-user", origin), []);
	console.log("PASS bootstrap-pins-platform-org-and-platform-owner");

	// 4. Provision gateway: secret once, client linked only to its resource.
	const ownerCookie = await cookie("owner-user");
	const as = (headers: Record<string, string>) => ({ origin, ...headers });
	const provision = (body: unknown, headers: Record<string, string>) =>
		call("POST", "/v1/apps", { headers, body });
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
	console.log("PASS provision-gateway-secret-once-linked-only-to-its-resource");

	// 5. Provision refusals.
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
	console.log("PASS provision-refuses-non-owner-reserved-and-insecure-input");

	// 6. Manifest registration by the app's own client_credentials token.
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
	console.log("PASS manifest-precondition-prefix-and-client-binding");

	// 7. Grants: role grants ∩ catalog ∩ ceiling, fail closed without a ceiling.
	const grants = [
		"gateway:llm:stream",
		"gateway:mcp:status",
		"gateway:unregistered:thing",
	];
	await assert.rejects(
		apps.setRoleGrants("alice", "acme", "engineer", grants),
		(e: unknown) => e instanceof Refused && e.status === 403,
	);
	await apps.setRoleGrants("owner-user", "acme", "engineer", grants);
	await assert.rejects(
		apps.setCeiling("owner-user", "acme", [
			"gateway:llm:stream",
			"bad permission",
		]),
		(e: unknown) => e instanceof Refused && e.status === 400,
	);
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
		"no ceiling row means nothing",
	);
	await apps.setCeiling("owner-user", "acme", ["gateway:llm:stream"]);
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
	);
	// Role names match whole, never by prefix: a grant on `engineer` must not
	// reach a member whose role is `engineer2`. A member may hold several.
	await apps.setRoleGrants("owner-user", "acme", "viewer", [
		"gateway:llm:stream",
	]);
	const aliceRole = (role: string) =>
		owner`UPDATE member SET role=${role} WHERE "userId"='alice' AND "organizationId"='acme'`;
	await aliceRole("engineer2");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
	);
	await aliceRole("engineer ,viewer");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
	);
	// Role names are tokenized as everywhere else: comma-separated, each
	// trimmed of whitespace (tabs too); an inner space is part of the name.
	await aliceRole("\tviewer\t");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
		"a tab-padded role",
	);
	await aliceRole("engi neer");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
		"an inner space is not removed",
	);
	// One snapshot for both reads: a membership revoke and a grant change
	// committed between them never mix into authority the user did not hold
	// at any one instant.
	await aliceRole("viewer");
	let between = false;
	const snapshotApps = authApps(runtime, {
		issuerOrigin: origin,
		hashSecret: (v) => Promise.resolve(hashClientSecret(secret, v)),
		afterMembershipRead: async () => {
			between = true;
			await aliceRole("engi neer");
			await apps.setRoleGrants("owner-user", "acme", "viewer", [
				"gateway:llm:stream",
				"gateway:mcp:status",
			]);
			await apps.setCeiling("owner-user", "acme", [
				"gateway:llm:stream",
				"gateway:mcp:status",
			]);
		},
	});
	assert.deepEqual(
		await snapshotApps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
		"one snapshot across both reads",
	);
	assert.ok(between, "the change landed between the reads");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
		"and was committed",
	);
	await apps.setRoleGrants("owner-user", "acme", "viewer", [
		"gateway:llm:stream",
	]);
	await apps.setCeiling("owner-user", "acme", ["gateway:llm:stream"]);
	await aliceRole("engineer");
	assert.deepEqual(
		await apps.effectivePermissions("bob", "https://gateway.test"),
		[],
	);
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://console.test"),
		[],
	);
	// Malformed input is refused at the store, whatever the route.
	const refused = (run: Promise<unknown>, status: number) =>
		assert.rejects(
			run,
			(e: unknown) => e instanceof Refused && e.status === status,
		);
	await refused(
		apps.registerManifest(
			gateway.client_id,
			{ permissions: "gateway:llm:stream" },
			"*",
		),
		400,
	);
	await refused(
		apps.registerManifest(gateway.client_id, { permissions: [42] }, "*"),
		400,
	);
	await refused(
		apps.registerManifest(
			gateway.client_id,
			{
				permissions: ["gateway:llm:stream"],
				confirm_removals: "gateway:mcp:status",
			},
			"*",
		),
		400,
	);
	await refused(
		apps.registerManifest("not-a-client", { permissions: [] }, "*"),
		403,
	);
	await refused(apps.setCeiling("owner-user", "no-such-org", []), 404);
	await refused(
		apps.setCeiling("owner-user", "'; DROP TABLE member; --", []),
		400,
	);
	await refused(apps.setRoleGrants("owner-user", "acme", "Bad Role", []), 400);
	console.log("PASS grants-role-intersected-by-catalog-and-ceiling");

	// 8. Authorization code + PKCE; access token verified against JWKS.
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
	assert.deepEqual(access.orgs, [
		{ id: "acme", permissions: ["gateway:llm:stream"] },
	]);
	assert.ok(!JSON.stringify(access).includes("mcp:status"));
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
	console.log(
		"PASS token-authorization-code-pkce-claims-verified-against-jwks",
	);

	// 9. No refresh tokens: every user grant ends with its fixed session.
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
	console.log("PASS no-refresh-tokens-grants-end-with-session");
	const sid = String(access.sid);
	const [before] = await owner`SELECT "expiresAt" FROM session WHERE id=${sid}`;

	// 10. A second app's audience is refused for the gateway client.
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
	console.log("PASS refuse-foreign-audience-for-gateway-client");

	// 11. A user without membership: empty orgs, decision refused.
	const bobCode = await code(gateway, bobCookie);
	const bobToken = (await exchange(gateway, bobCode)).access_token as string;
	const bobClaims = await claims(bobToken);
	assert.deepEqual(bobClaims.orgs, []);
	const outsider = await decision(gatewayToken, bobToken, "acme");
	await expect(outsider, 403);
	assert.equal((await json(outsider)).error, "not_a_member");
	console.log("PASS refuse-non-member-empty-orgs-and-decision");

	// 12. Live decisions: ceiling removal is immediate; tokens bind to the client.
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
	await apps.setCeiling("owner-user", "acme", []);
	const emptied = await decision(gatewayToken, aliceToken, "acme");
	await expect(emptied, 200);
	assert.deepEqual((await json(emptied)).permissions, []);
	await apps.setCeiling("owner-user", "acme", ["gateway:llm:stream"]);
	assert.deepEqual(
		(await json(await decision(gatewayToken, aliceToken, "acme"))).permissions,
		["gateway:llm:stream"],
	);
	// A decision reads session, ban, membership and permissions in one
	// snapshot: a ban and a widened ceiling committed after the eligibility
	// reads give the pre-change answer, never "not banned" with the new grant.
	let raced = false;
	const racing = await stellarcAuthApp(env, {
		plugins: [fixture],
		afterEligibilityRead: async () => {
			raced = true;
			await owner`UPDATE "user" SET banned=true WHERE id='alice'`;
			await apps.setCeiling("owner-user", "acme", [
				"gateway:llm:stream",
				"gateway:mcp:status",
			]);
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
		assert.deepEqual(
			(await json(snapshot)).permissions,
			["gateway:llm:stream"],
			"one snapshot for the whole decision",
		);
		const after = await decision(gatewayToken, aliceToken, "acme");
		await expect(after, 403);
		assert.equal((await json(after)).error, "user_banned", "and committed");
	} finally {
		await racing.dispose();
		await owner`UPDATE "user" SET banned=false WHERE id='alice'`;
		await apps.setCeiling("owner-user", "acme", ["gateway:llm:stream"]);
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
	await create(bootstrap, "organization", {
		id: "beta",
		name: "Beta",
		slug: "beta",
		createdAt: new Date(),
	});
	await create(bootstrap, "member", {
		organizationId: "beta",
		userId: "alice",
		role: "engineer",
		createdAt: new Date(),
	});
	await apps.setRoleGrants("owner-user", "beta", "engineer", [
		"gateway:llm:stream",
	]);
	const unceiled = await decision(gatewayToken, aliceToken, "beta");
	await expect(unceiled, 200);
	assert.deepEqual(
		(await json(unceiled)).permissions,
		[],
		"a member of an org without a ceiling is granted nothing",
	);
	await apps.setCeiling("owner-user", "beta", ["gateway:llm:stream"]);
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
	await owner`UPDATE "user" SET banned=false WHERE id='alice'`;
	// A banned platform owner loses management authority at once too.
	await owner`UPDATE "user" SET banned=true WHERE id='owner-user'`;
	const bannedOwner = await call("GET", "/v1/apps", {
		headers: { cookie: ownerCookie },
	});
	await expect(bannedOwner, 403);
	assert.equal((await json(bannedOwner)).error, "user_banned");
	await owner`UPDATE "user" SET banned=false WHERE id='owner-user'`;
	console.log("PASS decision-live-ceiling-session-ban-and-token-binding");

	// 13. Code replay, mismatched PKCE, unauthenticated or misdirected authorize.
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
	console.log(
		"PASS refuse-replay-mismatched-pkce-and-unauthenticated-authorize",
	);

	// 14. Removing a permission that is still granted needs confirmation.
	await apps.setCeiling("owner-user", "acme", [
		"gateway:llm:stream",
		"gateway:mcp:status",
	]);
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
			headers: { cookie: who, origin },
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
	console.log("PASS manifest-removal-still-granted-requires-confirmation");

	// 15. Route allowlist, discovery, bounded bodies and security headers.
	const config = await call("GET", "/.well-known/openid-configuration");
	assert.equal(config.status, 200);
	const metadata = await json(config);
	assert.equal(metadata.issuer, origin);
	assert.equal(metadata.jwks_uri, `${origin}/api/auth/jwks`);
	assert.equal(metadata.token_endpoint, `${origin}/api/auth/oauth2/token`);
	assert.deepEqual(
		String(metadata.scopes_supported)
			.split(/[,\s]+/)
			.filter(Boolean)
			.sort(),
		["apps:register", "email", "openid", "profile"],
	);
	assert.equal(metadata.registration_endpoint, undefined);
	assert.equal(
		(await call("GET", "/.well-known/oauth-authorization-server")).status,
		200,
	);
	const jwksResponse = await call("GET", "/api/auth/jwks");
	assert.equal(jwksResponse.status, 200);
	assert.deepEqual(jwksResponse.headers.getSetCookie(), []);
	const health = await call("GET", "/health");
	assert.equal(health.status, 200);
	assert.equal(health.headers.get("cache-control"), "no-store");
	for (const [method, path] of [
		["GET", "/api/auth/token"],
		["GET", "/api/auth/oauth2/token"],
		["POST", "/api/auth/sign-up/email"],
		["POST", "/api/auth/sign-in/email"],
		["POST", "/api/auth/oauth2/register"],
		["POST", "/api/auth/oauth2/create-client"],
		["POST", "/api/auth/oauth2/consent"],
		["POST", "/api/auth/oauth2/introspect"],
		["POST", "/api/auth/organization/create"],
		["GET", "/api/auth/admin/list-users"],
		["POST", "/api/auth/admin/ban-user"],
		["POST", "/api/auth/admin/set-role"],
		["GET", "/v1/apps/gateway/secret"],
		["POST", "/v1/unknown"],
		["GET", "/"],
	] as const) {
		const r = await call(method, path, {
			body: method === "POST" ? "{}" : undefined,
		});
		assert.equal(r.status, 404, `${method} ${path}`);
		assert.equal(r.headers.get("cache-control"), "no-store");
	}
	assert.equal(
		(await live().handler(new Request("http://auth.invalid/health"))).status,
		400,
	);
	// Bodies are bounded at 64 KiB, by the declared length and while reading a
	// body that declares none. Credentials are checked before any body is read.
	const oversized = (init: Record<string, unknown>) =>
		live()
			.handler(
				new Request(`${origin}/v1/apps`, {
					method: "POST",
					...init,
				} as RequestInit),
			)
			.then((r) => r.status);
	const tooBig = {
		origin,
		cookie: ownerCookie,
		"sec-fetch-site": "same-origin",
		"content-type": "application/json",
		"content-length": String(70 * 1024),
	};
	assert.equal(
		await oversized({ headers: tooBig, body: " ".repeat(70 * 1024) }),
		413,
	);
	assert.equal(
		await oversized({
			headers: { ...tooBig, cookie: "" },
			body: " ".repeat(70 * 1024),
		}),
		401,
		"credentials are checked before the body is read",
	);
	let pulled = 0;
	assert.equal(
		await oversized({
			headers: {
				origin,
				cookie: ownerCookie,
				"sec-fetch-site": "same-origin",
				"content-type": "application/json",
			},
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					pulled++;
					controller.enqueue(new Uint8Array(4096));
				},
			}),
			duplex: "half",
		}),
		413,
	);
	assert.ok(pulled <= 20, `an endless body stopped after ${pulled} chunks`);
	// A body that never finishes is cut off at the deadline: not held open,
	// and not accepted on whatever prefix arrived. This one is a complete
	// JSON object whose stream never closes.
	let sent = false;
	const stalledAt = Date.now();
	assert.equal(
		await oversized({
			headers: {
				origin,
				cookie: ownerCookie,
				"sec-fetch-site": "same-origin",
				"content-type": "application/json",
			},
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent) return new Promise<void>(() => {});
					sent = true;
					controller.enqueue(
						new TextEncoder().encode(
							'{"app":"stalled","audience":"https://stalled.test"}',
						),
					);
				},
			}),
			duplex: "half",
		}),
		408,
	);
	const stalledFor = Date.now() - stalledAt;
	assert.ok(stalledFor >= 9_000 && stalledFor < 30_000, `${stalledFor} ms`);
	assert.equal(
		Number(
			(
				await owner`SELECT count(*)::int AS n FROM auth_app WHERE app='stalled'`
			)[0].n,
		),
		0,
	);
	// The token endpoint is bounded too, before Better Auth reads the form.
	const tokenBody = (init: Record<string, unknown>) =>
		live()
			.handler(
				new Request(`${origin}/api/auth/oauth2/token`, {
					method: "POST",
					...init,
				} as RequestInit),
			)
			.then((r) => r.status);
	const form17 = `grant_type=client_credentials&x=${"a".repeat(17 * 1024)}`;
	assert.equal(
		await tokenBody({
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: form17,
		}),
		413,
	);
	let tokenPulled = 0;
	assert.equal(
		await tokenBody({
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					tokenPulled++;
					controller.enqueue(new Uint8Array(4096));
				},
			}),
			duplex: "half",
		}),
		413,
	);
	assert.ok(
		tokenPulled <= 20,
		`an endless token body stopped after ${tokenPulled}`,
	);
	console.log("PASS body-bounds-deadline-and-stalled-reader");

	// 16. Admission is bounded: 64 requests in flight, the rest refused at
	//     once, and the capacity comes back when they settle.
	const stalledBody = () =>
		new ReadableStream<Uint8Array>({
			pull: () => new Promise<void>(() => {}),
		});
	const flood = Array.from({ length: 70 }, () =>
		live()
			.handler(
				new Request(`${origin}/v1/apps`, {
					method: "POST",
					headers: {
						origin,
						cookie: ownerCookie,
						"sec-fetch-site": "same-origin",
						"content-type": "application/json",
					},
					body: stalledBody(),
					duplex: "half",
				} as RequestInit),
			)
			.then((r) => r.status),
	);
	const answered = await Promise.all(flood);
	assert.equal(answered.filter((status) => status === 429).length, 6);
	assert.equal(answered.filter((status) => status === 408).length, 64);
	assert.equal(
		(await live().handler(new Request(`${origin}/health`))).status,
		200,
		"settled requests release their place",
	);
	console.log("PASS admission-cap-refuses-the-rest-then-releases");
	const manifestHeaders = {
		authorization: `Bearer ${gatewayToken}`,
		"if-match": '"2"',
	};
	await expect(
		await call("PUT", "/v1/apps/gateway/manifest", {
			headers: { ...manifestHeaders, "content-type": "text/plain" },
			body: "{not json",
		}),
		415,
	);
	const badJson = await call("PUT", "/v1/apps/gateway/manifest", {
		headers: { ...manifestHeaders, "content-type": "application/json" },
		body: "{not json",
	});
	await expect(badJson, 400);
	assert.equal((await json(badJson)).error, "invalid_json");
	// same-origin, not no-referrer: under no-referrer a browser sends a
	// same-origin form post with `Origin: null`, which the exact check refuses.
	assert.equal(badJson.headers.get("referrer-policy"), "same-origin");
	const session = (await json(
		await call("GET", "/api/auth/get-session", {
			headers: { cookie: aliceCookie },
		}),
	)) as unknown as { user: { id: string }; session: { id: string } };
	assert.equal(session.user?.id, "alice");
	assert.equal(session.session?.id, sid);
	console.log("PASS route-allowlist-discovery-bounded-bodies-and-headers");

	// 17. Audit rows exist for every change and deny; the runtime cannot
	//     rewrite history, the platform pin or signing keys.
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
		() => runtime`UPDATE account SET password='x' WHERE false`,
		() =>
			runtime`INSERT INTO account(id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES ('x', 'x', 'credential', 'alice', now(), now())`,
		() => runtime`ALTER TABLE auth_audit ADD COLUMN x integer`,
		() => runtime`CREATE TABLE shadow(i integer)`,
	]) {
		await assert.rejects(
			statement(),
			(e: { code?: string }) => e?.code === "42501",
		);
	}
	console.log("PASS audit-rows-and-append-only-runtime-privileges");

	// 18. A change and its audit row commit together. With the audit insert
	//     refused, no change lands, and a refusal that cannot be recorded is
	//     not answered as a refusal.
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
	const unlogged = await manifest(
		gatewayToken,
		"gateway",
		{ permissions: ["gateway:llm:stream"] },
		'"2"',
	);
	await expect(unlogged, 503);
	assert.equal(
		Number(
			(await owner`SELECT version FROM auth_app WHERE app='gateway'`)[0]
				.version,
		),
		2,
		"an unrecorded manifest change does not land",
	);
	const silentDeny = await decision(gatewayToken, bobToken, "acme");
	await expect(silentDeny, 503);
	assert.equal((await json(silentDeny)).error, "audit_unavailable");
	await expect(await decision(gatewayToken, aliceToken, "acme"), 200);
	assert.equal(
		Number((await owner`SELECT count(*)::int AS n FROM auth_audit`)[0].n),
		audited,
	);
	await owner.unsafe(`GRANT SELECT,INSERT ON auth_audit TO "${roleName}"`);
	const recordedAgain = await decision(gatewayToken, bobToken, "acme");
	await expect(recordedAgain, 403);
	const anyMatch = await manifest(
		gatewayToken,
		"gateway",
		{ permissions: ["gateway:llm:stream"] },
		"*",
	);
	await expect(anyMatch, 200);
	assert.equal((await json(anyMatch)).version, 3);
	assert.equal(
		Number((await owner`SELECT count(*)::int AS n FROM auth_audit`)[0].n),
		audited + 2,
	);
	console.log(
		"PASS audit-failure-rolls-back-changes-and-refuses-silent-denials",
	);

	// 19. Two writers presenting the same precondition: exactly one lands.
	const [writerA, writerB] = await Promise.all([
		manifest(
			gatewayToken,
			"gateway",
			{ permissions: ["gateway:llm:stream", "gateway:mcp:status"] },
			'"3"',
		),
		manifest(
			gatewayToken,
			"gateway",
			{ permissions: ["gateway:llm:stream"] },
			'"3"',
		),
	]);
	assert.deepEqual([writerA.status, writerB.status].sort(), [200, 412]);
	assert.equal(
		Number(
			(await owner`SELECT version FROM auth_app WHERE app='gateway'`)[0]
				.version,
		),
		4,
	);
	console.log("PASS concurrent-manifest-writers-exactly-one-lands");

	// 20. The entry point itself: `bun src/main.ts` listens on loopback only,
	//     answers the pinned Host, and stops cleanly on SIGTERM.
	const others = (
		await owner`SELECT pid FROM pg_stat_activity WHERE usename=${roleName}`
	).map((row) => Number(row.pid));
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/main.ts`], {
		env: { ...env, STELLARC_AUTH_PORT: "0" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const kill = setTimeout(() => child.kill(), 30_000);
	try {
		const decoder = new TextDecoder();
		const reader = child.stdout.getReader();
		let said = "";
		while (!/127\.0\.0\.1:\d+/.test(said)) {
			const { value, done } = await reader.read();
			if (done)
				throw new Error(
					`entry point exited early: ${said}${await new Response(child.stderr).text()}`,
				);
			said += decoder.decode(value);
		}
		const port = Number(/127\.0\.0\.1:(\d+)/.exec(said)?.[1]);
		assert.ok(said.includes(`for ${origin}`), said.trim());
		const http = (host: string, path: string) =>
			new Promise<string>((ok, no) => {
				const socket = connect(port, "127.0.0.1", () =>
					socket.write(
						`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
					),
				);
				let text = "";
				socket.on("data", (d) => (text += d.toString()));
				socket.on("end", () => ok(text));
				socket.on("error", no);
			});
		const health = await http("auth.invalid", "/health");
		assert.match(health, /^HTTP\/1\.1 200 /);
		assert.match(health, /"service":"stellarc-auth"/);
		assert.match(health, /cache-control: no-store/i);
		const jwks = await http("auth.invalid", "/api/auth/jwks");
		assert.match(jwks, /^HTTP\/1\.1 200 /);
		assert.match(jwks, /"crv":"Ed25519"/);
		assert.doesNotMatch(jwks, /"d":/, "no private key material");
		assert.match(await http("evil.test", "/health"), /^HTTP\/1\.1 400 /);
		assert.match(await http("auth.invalid", "/v1/unknown"), /^HTTP\/1\.1 404 /);
		// The database closing its idle connections, as in a restart, does not
		// stop the issuer: it opens new ones.
		const closed = await owner`
			SELECT pg_terminate_backend(pid) FROM pg_stat_activity
			WHERE usename=${roleName} AND NOT (pid = ANY(${others}))`;
		assert.ok(closed.length > 0);
		await Bun.sleep(200);
		assert.equal(child.exitCode, null, "still running");
		assert.match(
			await http("auth.invalid", "/api/auth/jwks"),
			/^HTTP\/1\.1 200 /,
		);
		child.kill("SIGTERM");
		assert.equal(
			await child.exited,
			0,
			`exit code; stderr: ${await new Response(child.stderr).text()}`,
		);
	} finally {
		clearTimeout(kill);
		child.kill();
	}
	console.log("PASS entry-point-listens-loopback-pins-host-and-stops-clean");

	// 21. The first owner comes from the owner CLI, never from sign-up; the
	//     browser signs in with email and password on the issuer's page, and
	//     the authorize request resumes: code, PKCE exchange, token with `sid`.
	const rootEmail = "root@identity.invalid";
	const ownerEmail = "Root.Owner@Identity.Invalid";
	const rootPassword = randomBytes(18).toString("base64url");
	const bootstrapCli = async (
		email: string,
		password: string,
		org = "platform-org",
		dsn = ownerDsn,
		role = roleName,
	) => {
		const child = Bun.spawn(
			[process.execPath, "--no-env-file", `${import.meta.dir}/migrate.ts`],
			{
				env: {
					STELLARC_AUTH_OWNER_DATABASE_URL: dsn,
					STELLARC_AUTH_ORIGIN: origin,
					STELLARC_AUTH_SECRET: secret,
					STELLARC_AUTH_PLATFORM_ORG: org,
					STELLARC_AUTH_RUNTIME_ROLE: role,
					STELLARC_AUTH_OWNER_EMAIL: email,
				},
				stdin: new Blob([`${password}\n`]),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		return { code, stderr };
	};
	const rows = async (query: PromiseLike<readonly Record<string, unknown>[]>) =>
		Number((await query)[0]?.n);
	const sqlState = (run: () => PromiseLike<unknown>) =>
		Promise.resolve()
			.then(run)
			.then(
				() => "allowed",
				(e: { code?: string }) => e?.code ?? String(e),
			);
	let rootId = "";
	const rootSessions = () =>
		rows(
			owner`SELECT count(*)::int AS n FROM session WHERE "userId"=${rootId}`,
		);
	const signIn = (
		fields: Record<string, string>,
		headers: Record<string, string> = { origin },
	) =>
		call("POST", "/v1/sign-in", {
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				...headers,
			},
			body: form(fields),
		});
	const escaped = (query: string) =>
		`value="${query.replaceAll("&", "&#38;")}"`;
	let oauthQuery = "";
	let verifier = "";
	let signedInCode = "";
	let rootCookie = "";
	let rootSid = "";

	await scenario(
		"owner-cli-bootstraps-first-owner-only",
		async () => {
			// A fresh installation: the CLI makes the first owner.
			await owner.unsafe("CREATE DATABASE owner_bootstrap");
			const freshUrl = new URL(ownerDsn);
			freshUrl.pathname = "/owner_bootstrap";
			const freshDsn = freshUrl.toString();
			const fresh = postgres(freshDsn, { max: 2, onnotice: () => {} });
			const freshPool = new Pool({ connectionString: freshDsn, max: 1 });
			const users = (email: string) =>
				rows(fresh`SELECT count(*)::int AS n FROM "user" WHERE email=${email}`);
			try {
				// Bad configuration is refused before any table (and so any
				// signing key) is created in public on an unmigrated database.
				// Org id, owner email and password, runtime role (reserved,
				// missing, or itself or through membership privileged).
				const tables = () =>
					rows(fresh`
						SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`);
				assert.equal(await tables(), 0);
				const superuser = decodeURIComponent(new URL(ownerDsn).username);
				// An existing role whose name is not a plain identifier.
				await owner.unsafe(`CREATE ROLE "Quoted-Role" NOLOGIN`);
				// One role per refused attribute, and the same through
				// (nested) membership.
				await owner.unsafe(`
					CREATE ROLE s5_bypassrls NOLOGIN BYPASSRLS;
					CREATE ROLE s5_createrole NOLOGIN CREATEROLE;
					CREATE ROLE s5_createdb NOLOGIN CREATEDB;
					CREATE ROLE s5_replication NOLOGIN REPLICATION;
					CREATE ROLE s5_super_group NOLOGIN SUPERUSER;
					CREATE ROLE s5_mid NOLOGIN IN ROLE s5_super_group;
					CREATE ROLE s5_in_super NOLOGIN IN ROLE s5_mid;
					CREATE ROLE s5_createdb_group NOLOGIN CREATEDB;
					CREATE ROLE s5_in_createdb NOLOGIN IN ROLE s5_createdb_group;`);
				for (const [email, password, org, role, refusal] of [
					[
						rootEmail,
						rootPassword,
						"bad org!",
						roleName,
						/STELLARC_AUTH_PLATFORM_ORG/,
					],
					[
						rootEmail,
						rootPassword,
						"",
						roleName,
						/needs STELLARC_AUTH_PLATFORM_ORG/,
					],
					[
						` ${rootEmail}`,
						rootPassword,
						"platform-org",
						roleName,
						/STELLARC_AUTH_OWNER_EMAIL/,
					],
					[
						"not-an-email",
						rootPassword,
						"platform-org",
						roleName,
						/STELLARC_AUTH_OWNER_EMAIL/,
					],
					// The browser's own email grammar refuses a label ending in `-`.
					[
						"a@localhost",
						rootPassword,
						"platform-org",
						roleName,
						/STELLARC_AUTH_OWNER_EMAIL/,
					],
					[
						"r@b-.invalid",
						rootPassword,
						"platform-org",
						roleName,
						/STELLARC_AUTH_OWNER_EMAIL/,
					],
					[
						rootEmail,
						"too-short",
						"platform-org",
						roleName,
						/between 12 and 128 characters/,
					],
					[
						rootEmail,
						"x".repeat(129),
						"platform-org",
						roleName,
						/between 12 and 128 characters/,
					],
					// A browser password field strips line breaks: never typeable.
					[
						rootEmail,
						"line-break\nin-password",
						"platform-org",
						roleName,
						/line breaks/,
					],
					[
						rootEmail,
						"carriage-return\rin-password",
						"platform-org",
						roleName,
						/line breaks/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"Bad-Role",
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"Quoted-Role",
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"public",
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"pg_monitor",
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						"no_such_role",
						/STELLARC_AUTH_RUNTIME_ROLE: no such role/,
					],
					[
						rootEmail,
						rootPassword,
						"platform-org",
						superuser,
						/STELLARC_AUTH_RUNTIME_ROLE/,
					],
					...[
						"s5_bypassrls",
						"s5_createrole",
						"s5_createdb",
						"s5_replication",
						"s5_in_super",
						"s5_in_createdb",
					].map(
						(role) =>
							[
								rootEmail,
								rootPassword,
								"platform-org",
								role,
								/STELLARC_AUTH_RUNTIME_ROLE/,
							] as const,
					),
				] as const) {
					const bad = await bootstrapCli(email, password, org, freshDsn, role);
					// No password in the label: it may be the fixture's own.
					const label = JSON.stringify({
						email,
						org,
						role,
						refusal: String(refusal),
					});
					assert.notEqual(bad.code, 0, label);
					// The thrown message itself, not the source context Bun
					// prints around the failing line.
					assert.match(
						bad.stderr,
						new RegExp(`^error: .*${refusal.source}`, "m"),
						label,
					);
					assert.equal(
						await tables(),
						0,
						`no tables (so no keys) created in public: ${label}`,
					);
				}
				await migrateAuth({ origin, secret, database: freshPool, sql: fresh });
				// An existing user is never adopted as the owner.
				await fresh`
					INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt")
					VALUES ('taken', 'Taken', 'taken@identity.invalid', true, now(), now())`;
				const taken = await bootstrapCli(
					"taken@identity.invalid",
					rootPassword,
					"platform-org",
					freshDsn,
				);
				assert.notEqual(taken.code, 0);
				assert.match(taken.stderr, /user_exists/);
				assert.equal(
					await rows(fresh`SELECT count(*)::int AS n FROM member`),
					0,
				);
				// Two bootstraps at once are serialized by the bootstrap lock:
				// the first takes the org, the second finds an owner and stops.
				const waiting = () =>
					rows(fresh`
						SELECT count(*)::int AS n FROM pg_locks
						WHERE locktype='advisory' AND NOT granted`);
				const waitFor = async (n: number, children: Promise<unknown>[]) => {
					let exited = false;
					for (const child of children) void child.then(() => (exited = true));
					while ((await waiting()) < n) {
						if (exited) throw new Error("a bootstrap ran without the lock");
						await Bun.sleep(50);
					}
				};
				let winner: ReturnType<typeof bootstrapCli> | undefined;
				let loser: ReturnType<typeof bootstrapCli> | undefined;
				await fresh.begin(async (tx) => {
					await tx`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:owner-bootstrap'))`;
					winner = bootstrapCli(
						ownerEmail,
						rootPassword,
						"platform-org",
						freshDsn,
					);
					await waitFor(1, [winner]);
					loser = bootstrapCli(
						"second@identity.invalid",
						rootPassword,
						"platform-org",
						freshDsn,
					);
					await waitFor(2, [winner, loser]);
				});
				assert.ok(winner && loser);
				const first = await winner;
				assert.equal(first.code, 0, first.stderr);
				const raced = await loser;
				assert.notEqual(raced.code, 0);
				assert.match(raced.stderr, /platform_owner_exists/);
				assert.equal(await users("second@identity.invalid"), 0);
				// Stored lowercased, as Better Auth looks it up at sign-in.
				const [user] =
					await fresh`SELECT id FROM "user" WHERE email=${ownerEmail.toLowerCase()}`;
				assert.ok(user, "the owner user exists, lowercased");
				const ownerId = String(user.id);
				const accounts = await fresh`
					SELECT "providerId", password FROM account WHERE "userId"=${ownerId}`;
				assert.equal(accounts.length, 1);
				assert.equal(accounts[0]?.providerId, "credential");
				const stored = String(accounts[0]?.password ?? "");
				assert.ok(stored && !stored.includes(rootPassword), "stored hashed");
				const [member] = await fresh`
					SELECT role FROM member WHERE "userId"=${ownerId} AND "organizationId"='platform-org'`;
				assert.equal(member?.role, "owner");
				const [pin] = await fresh`SELECT org_id FROM auth_platform`;
				assert.equal(pin?.org_id, "platform-org");
				assert.equal(
					await rows(fresh`
						SELECT count(*)::int AS n FROM auth_audit WHERE kind='platform.pin'`),
					1,
					"the pin is recorded once",
				);
				// The owner signs in through the issuer's own page, typing the
				// email as configured (mixed case), and the request resumes.
				const gatewayApp = await authApps(fresh, {
					issuerOrigin: origin,
					hashSecret: (v) => Promise.resolve(hashClientSecret(secret, v)),
				}).provisionApp(ownerId, "gateway", {
					audience: "https://gateway.test",
					redirects: [callback],
				});
				const freshRuntime = new URL(runtimeDsn);
				freshRuntime.pathname = "/owner_bootstrap";
				const freshApp = await stellarcAuthApp({
					...env,
					STELLARC_AUTH_DATABASE_URL: freshRuntime.toString(),
				});
				try {
					const start = new URL("/api/auth/oauth2/authorize", origin);
					start.search = new URLSearchParams({
						response_type: "code",
						client_id: gatewayApp.client_id,
						redirect_uri: callback,
						scope: "openid",
						state: "fresh",
						code_challenge: createHash("sha256")
							.update(randomBytes(32).toString("base64url"))
							.digest("base64url"),
						code_challenge_method: "S256",
						resource: gatewayApp.audience,
					}).toString();
					const redirected = await expect(
						await freshApp.handler(new Request(start)),
						302,
					);
					const page = new URL(
						redirected.headers.get("location") ?? "",
						origin,
					);
					assert.equal(page.pathname, "/v1/sign-in");
					const signedIn = await expect(
						await freshApp.handler(
							new Request(`${origin}/v1/sign-in`, {
								method: "POST",
								headers: {
									origin,
									"content-type": "application/x-www-form-urlencoded",
								},
								body: form({
									email: ownerEmail,
									password: rootPassword,
									oauth_query: page.search.slice(1),
								}),
							}),
						),
						303,
					);
					const next = new URL(signedIn.headers.get("location") ?? "");
					assert.equal(`${next.origin}${next.pathname}`, callback);
					assert.ok(next.searchParams.get("code"), "a code for the owner");
				} finally {
					await freshApp.dispose();
				}
				// The production bootstrap end to end: the real entry (`bun
				// main.ts`, loopback plain HTTP for the HTTPS origin) and raw
				// HTTP/1.1 bytes, as a TCP forwarder delivers them.
				const entry = Bun.spawn(
					[process.execPath, "--no-env-file", `${import.meta.dir}/main.ts`],
					{
						env: {
							...env,
							STELLARC_AUTH_DATABASE_URL: freshRuntime.toString(),
							STELLARC_AUTH_PORT: "0",
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const stopEntry = setTimeout(() => entry.kill(), 60_000);
				try {
					const reader = entry.stdout.getReader();
					let said = "";
					while (!/127\.0\.0\.1:\d+/.test(said)) {
						const { value, done } = await reader.read();
						if (done) throw new Error(`entry point exited early: ${said}`);
						said += new TextDecoder().decode(value);
					}
					const entryPort = Number(/127\.0\.0\.1:(\d+)/.exec(said)?.[1]);
					const raw = (request: string) =>
						new Promise<{ head: string; body: string }>((ok, no) => {
							const socket = connect(entryPort, "127.0.0.1", () =>
								socket.write(request),
							);
							let text = "";
							socket.on("data", (d) => (text += d.toString()));
							socket.on("end", () => {
								const at = text.indexOf("\r\n\r\n");
								ok({ head: text.slice(0, at), body: text.slice(at + 4) });
							});
							socket.on("error", no);
						});
					const header = (head: string, name: string) =>
						new RegExp(`^${name}: (.*)$`, "im").exec(head)?.[1]?.trim() ?? "";
					const start = new URL("/api/auth/oauth2/authorize", origin);
					start.search = new URLSearchParams({
						response_type: "code",
						client_id: gatewayApp.client_id,
						redirect_uri: callback,
						scope: "openid",
						state: "entry",
						code_challenge: createHash("sha256")
							.update(randomBytes(32).toString("base64url"))
							.digest("base64url"),
						code_challenge_method: "S256",
						resource: gatewayApp.audience,
					}).toString();
					const anonymous = await raw(
						`GET ${start.pathname}${start.search} HTTP/1.1\r\nHost: auth.invalid\r\nConnection: close\r\n\r\n`,
					);
					assert.match(anonymous.head, /^HTTP\/1\.1 302 /);
					const page = new URL(header(anonymous.head, "location"), origin);
					assert.equal(page.pathname, "/v1/sign-in");
					const post = (password: string) => {
						const body = form({
							email: ownerEmail,
							password,
							oauth_query: page.search.slice(1),
						});
						return raw(
							`POST /v1/sign-in HTTP/1.1\r\nHost: auth.invalid\r\nOrigin: ${origin}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
						);
					};
					const wrong = await post("wrong-password-0123456789");
					assert.match(wrong.head, /^HTTP\/1\.1 401 /);
					assert.match(header(wrong.head, "content-type"), /^text\/html/);
					assert.ok(wrong.body.includes('role="alert"'), "the page, not JSON");
					const right = await post(rootPassword);
					assert.match(right.head, /^HTTP\/1\.1 303 /, right.body);
					const resumed = new URL(header(right.head, "location"));
					assert.equal(`${resumed.origin}${resumed.pathname}`, callback);
					assert.ok(resumed.searchParams.get("code"), "a code, via the entry");
					assert.match(header(right.head, "set-cookie"), /stellarc-auth/);
				} finally {
					clearTimeout(stopEntry);
					entry.kill("SIGTERM");
					await entry.exited;
				}
				// The same email again is a no-op: nothing added, password kept.
				const again = await bootstrapCli(
					ownerEmail.toUpperCase(),
					"another-password-0123456789",
					"platform-org",
					freshDsn,
				);
				assert.equal(again.code, 0, again.stderr);
				const [kept] =
					await fresh`SELECT password FROM account WHERE "userId"=${ownerId}`;
				assert.equal(kept?.password, stored, "a re-run keeps the password");
				assert.equal(
					await rows(fresh`SELECT count(*)::int AS n FROM member`),
					1,
				);
				assert.equal(
					await rows(fresh`
						SELECT count(*)::int AS n FROM auth_audit WHERE kind='owner.bootstrap'`),
					1,
					"the bootstrap is recorded once",
				);
				// Roles are parsed one way everywhere: a tab beside `owner` is
				// still the owner, so another email is refused and the same
				// email is still a no-op.
				await fresh`UPDATE member SET role=${"member,\towner"} WHERE "userId"=${ownerId}`;
				const tabbed = await bootstrapCli(
					"tabbed@identity.invalid",
					rootPassword,
					"platform-org",
					freshDsn,
				);
				assert.notEqual(tabbed.code, 0);
				assert.match(tabbed.stderr, /platform_owner_exists/);
				assert.equal(await users("tabbed@identity.invalid"), 0);
				const tabbedSame = await bootstrapCli(
					ownerEmail,
					rootPassword,
					"platform-org",
					freshDsn,
				);
				assert.equal(tabbedSame.code, 0, tabbedSame.stderr);
				await fresh`UPDATE member SET role='owner' WHERE "userId"=${ownerId}`;
				// Another org than the pinned one: refused before any write.
				const otherOrg = await bootstrapCli(
					"other@identity.invalid",
					rootPassword,
					"other-org",
					freshDsn,
				);
				assert.notEqual(otherOrg.code, 0);
				assert.match(otherOrg.stderr, /platform_org_pinned/);
				assert.equal(await users("other@identity.invalid"), 0);
				assert.equal(
					await rows(
						fresh`SELECT count(*)::int AS n FROM organization WHERE id='other-org'`,
					),
					0,
				);
			} finally {
				await fresh.end();
				await freshPool.end();
			}
			// This installation already has its owner (`owner-user`): another
			// email is refused, the owner's own email is a no-op.
			const memberships = () =>
				rows(owner`SELECT count(*)::int AS n FROM member`);
			const before = await memberships();
			const refused = await bootstrapCli(rootEmail, rootPassword);
			assert.notEqual(refused.code, 0);
			assert.match(refused.stderr, /platform_owner_exists/);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM "user" WHERE email=${rootEmail}`,
				),
				0,
			);
			const same = await bootstrapCli("owner@identity.invalid", rootPassword);
			assert.equal(same.code, 0, same.stderr);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM account WHERE "userId"='owner-user'`,
				),
				0,
				"a no-op adds no credential",
			);
			assert.equal(await memberships(), before);
		},
		120_000,
	);

	// The browser user: a platform-org member with a password credential,
	// written by the owner role's adapter like the other fixture users.
	rootId = "root";
	{
		const context = await bootstrap.auth.$context;
		await create(bootstrap, "user", {
			id: rootId,
			name: "Root",
			email: rootEmail,
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await create(bootstrap, "member", {
			organizationId: "platform-org",
			userId: rootId,
			role: "member",
			createdAt: new Date(),
		});
		await context.internalAdapter.linkAccount({
			userId: rootId,
			providerId: "credential",
			accountId: rootId,
			password: await context.password.hash(rootPassword),
		});
	}

	await scenario("anonymous-authorize-serves-the-sign-in-page", async () => {
		const start = await authorize(gateway, "");
		assert.equal(start.target.pathname, "/v1/sign-in");
		assert.ok(start.target.searchParams.get("sig"), "signed request");
		assert.equal(start.target.searchParams.get("code"), null);
		oauthQuery = start.target.search.slice(1);
		verifier = start.verifier;
		const page = await call("GET", `/v1/sign-in?${oauthQuery}`);
		await expect(page, 200);
		assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
		// No form-action: the post-submit redirect goes to the App's callback,
		// another origin, which a browser would block under form-action.
		assert.equal(page.headers.get("referrer-policy"), "same-origin");
		const csp = page.headers.get("content-security-policy") ?? "";
		assert.match(csp, /frame-ancestors 'none'/);
		assert.match(csp, /base-uri 'none'/);
		assert.doesNotMatch(csp, /form-action/);
		assert.equal(page.headers.get("cache-control"), "no-store");
		const html = await page.text();
		assert.ok(html.includes('<form method="post" action="/v1/sign-in">'));
		assert.ok(html.includes('type="password"'));
		// The request rides in an escaped attribute, never as markup.
		assert.ok(oauthQuery.includes("&"));
		assert.ok(html.includes(escaped(oauthQuery)), "escaped oauth_query");
		assert.ok(!html.includes('role="alert"'));
		// The page is served only for a request the issuer signed.
		for (const query of [
			"",
			oauthQuery.replace("state=fixture-state", "state=forged"),
		]) {
			const refused = await call("GET", `/v1/sign-in?${query}`);
			await expect(refused, 400);
			assert.equal((await json(refused)).error, "invalid_request");
		}
	});

	await scenario("sign-in-wrong-password-refused-and-audited", async () => {
		for (const [email, password] of [
			[rootEmail.toUpperCase(), "wrong-password-0123"],
			["nobody@identity.invalid", rootPassword],
		] as const) {
			const r = await signIn({ email, password, oauth_query: oauthQuery });
			await expect(r, 401);
			assert.deepEqual(r.headers.getSetCookie(), [], "no cookie");
			const html = await r.text();
			assert.ok(html.includes('role="alert"'), "the page again, with an error");
			assert.ok(html.includes(escaped(oauthQuery)), "the request is kept");
		}
		assert.equal(await rootSessions(), 0, "no session");
		const denied = await owner`
			SELECT subject, detail FROM auth_audit WHERE kind='signin.deny' ORDER BY id`;
		assert.deepEqual(
			denied.map((row) => [row.subject, row.detail?.reason]),
			[
				[`email:${rootEmail}`, "invalid_credentials"],
				["email:nobody@identity.invalid", "invalid_credentials"],
			],
		);
		assert.ok(
			!JSON.stringify(denied).includes("wrong-password"),
			"no password",
		);
	});

	await scenario(
		"sign-in-refuses-origin-missing-or-tampered-query-and-oversize",
		async () => {
			const credentials = { email: rootEmail, password: rootPassword };
			const origins: Record<string, string>[] = [
				{},
				{ origin: "https://foreign.invalid" },
				// What a browser sends under `referrer-policy: no-referrer`.
				{ origin: "null" },
			];
			for (const headers of origins) {
				const r = await signIn(
					{ ...credentials, oauth_query: oauthQuery },
					headers,
				);
				await expect(r, 403);
				assert.equal((await json(r)).error, "origin_denied");
			}
			const missing = await signIn(credentials);
			await expect(missing, 400);
			assert.equal((await json(missing)).error, "oauth_query_required");
			const tampered = await signIn({
				...credentials,
				oauth_query: oauthQuery.replace("state=fixture-state", "state=forged"),
			});
			await expect(tampered, 400);
			assert.equal((await json(tampered)).error, "invalid_request");
			const oversized = await call("POST", "/v1/sign-in", {
				headers: {
					origin,
					"content-type": "application/x-www-form-urlencoded",
				},
				body: `oauth_query=${"a".repeat(17 * 1024)}`,
			});
			await expect(oversized, 413);
			assert.equal(await rootSessions(), 0, "no refusal signs anyone in");
		},
	);

	await scenario("sign-in-malformed-input-gets-the-page", async () => {
		const invalidSubjects = () =>
			rows(owner`
				SELECT count(*)::int AS n FROM auth_audit
				WHERE kind='signin.deny' AND subject='email:invalid'`);
		const before = await invalidSubjects();
		// A NUL cannot reach a text column, and an address over 254 bytes is
		// no email: both are recorded as `email:invalid`, never as given.
		const long = `${"a".repeat(60)}@${Array.from({ length: 4 }, () => "b".repeat(60)).join(".")}.invalid`;
		for (const [email, password] of [
			["not-an-email", rootPassword],
			[rootEmail, "x".repeat(129)],
			["nul\u0000@identity.invalid", rootPassword],
			[long, rootPassword],
			// Not an email to the browser's form: never one here either.
			["r@b-.invalid", rootPassword],
			// Nor one Better Auth's own check refuses (no top-level domain).
			["a@localhost", rootPassword],
		] as const) {
			const r = await signIn({ email, password, oauth_query: oauthQuery });
			await expect(r, 401);
			assert.match(r.headers.get("content-type") ?? "", /^text\/html/);
			const html = await r.text();
			assert.ok(html.includes('role="alert"'), "the page, with the alert");
			assert.ok(html.includes(escaped(oauthQuery)), "the request is kept");
		}
		assert.equal(await invalidSubjects(), before + 5, "email:invalid subjects");
		assert.equal(await rootSessions(), 0);
	});

	await scenario(
		"sign-in-rate-limited-per-email-and-concurrency-capped",
		async () => {
			// At most four sign-ins hash a password at once; the rest are 429.
			const burst = await Promise.all(
				Array.from({ length: 8 }, (_, i) =>
					signIn({
						email: `burst-${i}@identity.invalid`,
						password: rootPassword,
						oauth_query: oauthQuery,
					}),
				),
			);
			assert.deepEqual(
				burst.map((r) => r.status).sort(),
				[401, 401, 401, 401, 429, 429, 429, 429],
			);
			for (const r of burst.filter((r) => r.status === 429))
				assert.equal(r.headers.get("retry-after"), "1");
			// Ten attempts per email in the window, counted case-insensitively.
			for (let i = 0; i < 10; i++)
				await expect(
					await signIn({
						email: "flood@identity.invalid",
						password: rootPassword,
						oauth_query: oauthQuery,
					}),
					401,
				);
			const limited = await signIn({
				email: "FLOOD@identity.invalid",
				password: rootPassword,
				oauth_query: oauthQuery,
			});
			await expect(limited, 429);
			assert.equal((await json(limited)).error, "sign_in_rate_limited");
			const retry = Number(limited.headers.get("retry-after"));
			assert.ok(retry > 0 && retry <= 15 * 60, `retry-after ${retry}`);
			// The window is bounded: 10,000 other emails evict the oldest.
			// (Imported here so a missing export fails this case, not the run.)
			const { signInWindow } = await import("./main");
			const hit = signInWindow();
			for (let i = 0; i < 10; i++) assert.equal(hit("victim", 0), 0);
			assert.ok(hit("victim", 0) > 0, "the victim is limited");
			for (let i = 0; i < 10_000; i++) hit(`other-${i}`, 0);
			assert.equal(hit("victim", 0), 0, "evicted, so the map stays bounded");
			// The window slides: an attempt older than 15 minutes is forgotten.
			const slide = signInWindow();
			for (let i = 0; i < 10; i++) slide("k", i * 1000);
			assert.ok(slide("k", 15 * 60 * 1000) > 0);
			assert.equal(slide("k", 15 * 60 * 1000 + 1), 0);
		},
		30_000,
	);

	await scenario("sign-up-stays-closed", async () => {
		const fields = {
			email: "new@identity.invalid",
			password: "new-user-password-0123",
			name: "New",
		};
		await expect(
			await call("POST", "/api/auth/sign-up/email", { body: fields }),
			404,
		);
		// Behind the allowlist, Better Auth itself refuses sign-up too.
		await assert.rejects(
			live().auth.api.signUpEmail({ body: fields, headers: new Headers() }),
			/sign up is not enabled/,
		);
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM "user" WHERE email=${fields.email}`,
			),
			0,
		);
	});

	await scenario(
		"sign-in-issues-8h-session-and-resumes-without-consent",
		async () => {
			const r = await signIn({
				email: rootEmail,
				password: rootPassword,
				oauth_query: oauthQuery,
			});
			await expect(r, 303);
			assert.equal(await r.text(), "", "the session token stays in the cookie");
			const next = new URL(r.headers.get("location") ?? "", origin);
			assert.equal(
				`${next.origin}${next.pathname}`,
				callback,
				"no consent page",
			);
			assert.equal(next.searchParams.get("state"), "fixture-state");
			assert.equal(next.searchParams.get("iss"), origin);
			signedInCode = next.searchParams.get("code") ?? "";
			assert.ok(signedInCode, "authorization code");
			const set = r.headers.getSetCookie();
			const session = set.find((c) => c.includes("session_token=")) ?? "";
			for (const attribute of [
				/; HttpOnly/i,
				/; Secure/i,
				/; SameSite=Lax/i,
				/; Path=\//i,
				/; Max-Age=28800/i,
			])
				assert.ok(attribute.test(session), `session cookie ${attribute}`);
			rootCookie = set.map((c) => c.split(";")[0]).join("; ");
			const sessions = await owner`
			SELECT id, "createdAt", "expiresAt" FROM session WHERE "userId"=${rootId}`;
			assert.equal(sessions.length, 1);
			rootSid = String(sessions[0]?.id);
			const lifetime =
				new Date(sessions[0]?.expiresAt).getTime() -
				new Date(sessions[0]?.createdAt).getTime();
			assert.equal(Math.round(lifetime / 1000), 8 * 60 * 60, "8 h session");
		},
	);

	await scenario(
		"signed-in-code-exchanges-for-5-minute-token-with-sid",
		async () => {
			const t = await exchange(gateway, { code: signedInCode, verifier });
			assert.equal(t.refresh_token, undefined);
			const access = await claims(String(t.access_token));
			assert.equal(access.sub, rootId);
			assert.equal(access.sid, rootSid);
			assert.equal(access.azp, gateway.client_id);
			assert.equal((access.exp as number) - (access.iat as number), 300);
			const me = (await json(
				await call("GET", "/api/auth/get-session", {
					headers: { cookie: rootCookie },
				}),
			)) as unknown as { user?: { id: string }; session?: { id: string } };
			assert.equal(me.user?.id, rootId);
			assert.equal(me.session?.id, rootSid);
			const d = await decision(
				await machine(gateway),
				String(t.access_token),
				"platform-org",
			);
			await expect(d, 200);
			const answer = await json(d);
			assert.deepEqual(
				{
					subject: answer.subject,
					org: answer.org,
					permissions: answer.permissions,
				},
				{ subject: rootId, org: "platform-org", permissions: [] },
			);
		},
	);

	await scenario(
		"signed-in-session-pkce-required-and-verifier-bound",
		async () => {
			// The session alone authorizes the next request; no second sign-in.
			const again = await code(gateway, rootCookie);
			const wrong = await exchange(
				gateway,
				{ code: again.code, verifier: randomBytes(32).toString("base64url") },
				400,
			);
			assert.equal(wrong.error, "invalid_grant");
			const url = new URL("/api/auth/oauth2/authorize", origin);
			url.search = new URLSearchParams({
				response_type: "code",
				client_id: gateway.client_id,
				redirect_uri: callback,
				scope: "openid",
				state: "no-pkce",
				resource: gateway.audience,
			}).toString();
			const bare = await call("GET", `${url.pathname}${url.search}`, {
				headers: { cookie: rootCookie },
			});
			await expect(bare, 302);
			const target = new URL(bare.headers.get("location") ?? "", origin);
			assert.equal(target.searchParams.get("error"), "invalid_request");
			assert.equal(target.searchParams.get("code"), null);
		},
	);

	await scenario("banned-user-cannot-sign-in", async () => {
		const before = await rootSessions();
		await owner`UPDATE "user" SET banned=true WHERE id=${rootId}`;
		try {
			const r = await signIn({
				email: rootEmail,
				password: rootPassword,
				oauth_query: oauthQuery,
			});
			await expect(r, 403);
			assert.equal((await json(r)).error, "sign_in_refused");
			assert.equal(await rootSessions(), before, "no new session");
			// An expired ban is lifted by a write to `user`, which the runtime
			// role cannot make: refused like an active ban, and audited.
			await owner`UPDATE "user" SET "banExpires"=${new Date(Date.now() - 60_000)} WHERE id=${rootId}`;
			const expired = await signIn({
				email: rootEmail,
				password: rootPassword,
				oauth_query: oauthQuery,
			});
			await expect(expired, 403);
			assert.equal((await json(expired)).error, "sign_in_refused");
			assert.equal(await rootSessions(), before, "still no new session");
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM auth_audit
					WHERE kind='signin.deny' AND subject=${`email:${rootEmail}`} AND detail->>'reason'='sign_in_refused'`),
				2,
				"both bans are recorded",
			);
		} finally {
			await owner`UPDATE "user" SET banned=false, "banExpires"=NULL WHERE id=${rootId}`;
		}
	});
	assert.deepEqual(failures, [], "browser sign-in cases");
	console.log("PASS browser-sign-in-bootstrap-and-authorization-code-flow");

	// 21b. App sessions, their settings and the cookie (ADR 0021 slice 1).
	{
		const owner1 = await cookie("owner-user");
		for (const id of ["sam", "kim"])
			await create(bootstrap, "user", {
				id,
				name: id === "sam" ? "Sam" : "Kim",
				email: `${id}@identity.invalid`,
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
		// Its own sign-in budget: ten attempts per email.
		const passwords = await bootstrap.auth.$context;
		await passwords.internalAdapter.linkAccount({
			userId: "kim",
			providerId: "credential",
			accountId: "kim",
			password: await passwords.password.hash(rootPassword),
		});
		await create(bootstrap, "organization", {
			id: "harbor",
			name: "Harbor",
			slug: "harbor",
			createdAt: new Date(),
		});
		for (const organizationId of ["harbor", "acme"])
			await create(bootstrap, "member", {
				organizationId,
				userId: "sam",
				role: "crew",
				createdAt: new Date(),
			});
		const made = await provision(
			{ app: "kernel", audience: "https://kernel.test", redirects: [callback] },
			as({ cookie: owner1 }),
		);
		await expect(made, 201);
		const kernel = (await made.json()) as Client;
		const read = "kernel:shape:read";
		await expect(
			await manifest(
				await machine(kernel),
				"kernel",
				{ permissions: [read] },
				'"0"',
			),
			200,
		);
		await apps.setCeiling("owner-user", "harbor", [read]);
		await apps.setRoleGrants("owner-user", "harbor", "crew", [read]);

		const why = async (r: Response, status: number) =>
			(await json(await expect(r, status))).error;
		const post = (caller: string, path: string, body: unknown) =>
			call("POST", path, {
				headers: { authorization: `Bearer ${caller}` },
				body,
			});
		const patch = (
			path: string,
			body: unknown,
			headers: Record<string, string> = as({ cookie: owner1 }),
		) => call("PATCH", path, { headers, body });
		const appSettings = async (app: string, change = {}) =>
			expect(
				await patch(`/v1/apps/${app}/settings`, {
					app_sessions: true,
					sign_out: "all",
					access_token_seconds: 300,
					...change,
				}),
				200,
			);
		const userToken = async (client: Client, session: string) =>
			String(
				(await exchange(client, await code(client, session))).access_token,
			);
		/** The issuer's own signature over a real token's claims, changed. */
		const mint = async (bearer: string, edit: Record<string, unknown>) =>
			(
				await (
					live().auth.api as unknown as {
						signJWT(args: {
							body: { payload: Record<string, unknown> };
							headers: Headers;
						}): Promise<{ token: string }>;
					}
				).signJWT({
					body: { payload: { ...(await claims(bearer)), ...edit } },
					headers: new Headers(),
				})
			).token;
		type Opened = {
			session: string;
			subject: string;
			expires_at: number;
			sign_out: string;
		};
		const open = async (client: Client, bearer: string) =>
			(await (
				await expect(
					await post(await machine(client), "/v1/sessions", { token: bearer }),
					201,
				)
			).json()) as Opened;
		const by = async (client: Client, session: string, org = "harbor") =>
			post(await machine(client), "/v1/decisions/authorization", {
				session,
				org,
			});
		const end = async (client: Client, session: string) =>
			post(await machine(client), "/v1/sessions/end", { session });
		/** Until this many statements wait for a lock. Bounded by the issuer's
		 * own two-second lock timeout. Not joined to pg_stat_activity: a
		 * transaction sees that as at its first read, without newer
		 * connections. */
		const queued = async (tx: postgres.TransactionSql, count: number) => {
			let n = 0;
			for (let i = 0; i < 100 && n < count; i++) {
				if (i) await Bun.sleep(5);
				const [row] =
					await tx`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
				n = Number(row?.n);
			}
			assert.equal(n, count, "statements waiting for a lock");
		};
		const signedIn = async (session: string) =>
			(await json(
				await expect(
					await call("GET", "/api/auth/get-session", {
						headers: { cookie: session },
					}),
					200,
				),
			).catch(() => null)) !== null;

		await scenario("app-sessions-are-off-until-turned-on", async () => {
			const bearer = await userToken(kernel, await cookie("sam"));
			const caller = await machine(kernel);
			const key = "k".repeat(43);
			for (const [path, body] of [
				["/v1/sessions", { token: bearer }],
				["/v1/decisions/authorization", { session: key, org: "harbor" }],
				["/v1/decisions/orgs", { session: key }],
			] as const)
				assert.equal(
					await why(await post(caller, path, body), 403),
					"app_sessions_off",
					path,
				);
			const [denied] = await owner`
				SELECT actor, detail FROM auth_audit WHERE kind='session.deny' ORDER BY id DESC LIMIT 1`;
			assert.equal(denied?.actor, `client:${kernel.client_id}`);
			assert.equal(denied?.detail?.reason, "app_sessions_off");
		});

		await scenario(
			"settings-are-the-platform-owners-and-in-range",
			async () => {
				const good = { session_seconds: 28_800, stay_signed_in_seconds: null };
				const app = {
					app_sessions: true,
					sign_out: "all",
					access_token_seconds: 300,
				};
				const sam = await cookie("sam");
				for (const [path, body] of [
					["/v1/settings", good],
					["/v1/apps/kernel/settings", app],
				] as const) {
					assert.equal(
						await why(await patch(path, body, as({ cookie: sam })), 403),
						"platform_owner_required",
					);
					assert.equal(
						await why(await patch(path, body, { cookie: owner1 }), 403),
						"origin_denied",
					);
					assert.equal(
						await why(await patch(path, body, as({})), 401),
						"sign_in_required",
					);
				}
				const reading = (session: string) =>
					call("GET", "/v1/settings", { headers: { cookie: session } });
				assert.equal(
					await why(await reading(sam), 403),
					"platform_owner_required",
				);
				assert.deepEqual(
					await json(await expect(await reading(owner1), 200)),
					good,
				);
				for (const change of [
					{ session_seconds: 299 },
					{ session_seconds: 2_592_001 },
					{ session_seconds: 600.5 },
					{ session_seconds: "600" },
					{ session_seconds: null },
					{ stay_signed_in_seconds: 28_799 },
					{ stay_signed_in_seconds: 7_776_001 },
					{ session_minutes: 5 },
				])
					assert.equal(
						await why(await patch("/v1/settings", { ...good, ...change }), 400),
						"invalid_settings",
						JSON.stringify(change),
					);
				for (const change of [
					{ app_sessions: "true" },
					{ app_sessions: null },
					{ sign_out: "none" },
					{ audience: "https://other.test" },
					{ access_token_seconds: 59 },
					{ access_token_seconds: 3601 },
					{ access_token_seconds: null },
				])
					assert.equal(
						await why(
							await patch("/v1/apps/kernel/settings", { ...app, ...change }),
							400,
						),
						"invalid_settings",
						JSON.stringify(change),
					);
				assert.equal(
					await why(await patch("/v1/apps/nobody/settings", app), 404),
					"unknown_app",
				);
				// Not even told what is wrong with it, and recorded.
				assert.equal(
					await why(
						await patch("/v1/settings", { x: 1 }, as({ cookie: sam })),
						403,
					),
					"platform_owner_required",
				);
				// Only what is given changes: two owners' forms do not undo
				// each other.
				for (const change of [
					{ app_sessions: true },
					{ access_token_seconds: 600 },
					{ access_token_seconds: 300 },
				])
					await expect(await patch("/v1/apps/kernel/settings", change), 200);
				// Also when they save at the same moment.
				const late: Promise<Response>[] = [];
				await owner.begin(async (tx) => {
					await tx`SELECT 1 FROM auth_app WHERE app='kernel' FOR UPDATE`;
					late.push(patch("/v1/apps/kernel/settings", { sign_out: "all" }));
					await queued(tx, 1);
					await tx`UPDATE "oauthResource" SET "accessTokenTtl"=900 WHERE identifier='https://kernel.test'`;
				});
				assert.equal(
					(await json(await expect(await late[0], 200))).access_token_seconds,
					900,
				);
				await appSettings("kernel");
				const audited = await owner`
					SELECT actor, subject, detail FROM auth_audit WHERE kind='app.settings' ORDER BY id`;
				assert.deepEqual(
					{ ...audited[1] },
					{
						actor: "owner-user",
						subject: "kernel",
						detail: { ...app, access_token_seconds: 600, previous: app },
					},
				);
				const listed = (await json(
					await call("GET", "/v1/apps", { headers: { cookie: owner1 } }),
				)) as { apps?: Record<string, unknown>[] };
				const row = listed.apps?.find((entry) => entry.app === "kernel");
				assert.equal(row?.app_sessions, true);
				assert.equal(row?.access_token_seconds, 300);
			},
		);

		await scenario(
			"an-app-session-opens-once-per-fresh-user-token",
			async () => {
				const browser = await cookie("sam");
				const bearer = await userToken(kernel, browser);
				const caller = await machine(kernel);
				const foreign = await userToken(gateway, browser);
				const past = Math.floor(Date.now() / 1000) - 1;
				for (const [label, token, status, reason] of [
					["expired", await mint(bearer, { exp: past }), 401, "invalid_token"],
					["no id", await mint(bearer, { jti: "" }), 401, "invalid_token"],
					["another app's", foreign, 401, "token_client_mismatch"],
					["machine", caller, 403, "user_token_required"],
					["none", undefined, 401, "invalid_token"],
					[
						"another person's session",
						await mint(bearer, { sub: "alice", jti: "swapped" }),
						403,
						"session_not_live",
					],
				] as const)
					assert.equal(
						await why(await post(caller, "/v1/sessions", { token }), status),
						reason,
						label,
					);
				assert.equal(
					await why(await post(bearer, "/v1/sessions", { token: bearer }), 401),
					"client_credentials_token_required",
				);
				const opened = await open(kernel, bearer);
				assert.match(opened.session, /^[A-Za-z0-9_-]{43}$/);
				assert.equal(opened.subject, "sam");
				assert.equal(opened.sign_out, "all");
				const { sid } = await claims(bearer);
				const [row] =
					await owner`SELECT "expiresAt" FROM session WHERE id=${String(sid)}`;
				assert.equal(
					opened.expires_at,
					Math.floor(new Date(row?.expiresAt).getTime() / 1000),
				);
				assert.equal(
					await why(await post(caller, "/v1/sessions", { token: bearer }), 401),
					"token_already_used",
				);
				// Only its hash is stored, and it is in no audit row.
				for (const stored of [
					await owner`SELECT * FROM auth_app_session`,
					await owner`SELECT * FROM auth_audit`,
				])
					assert.ok(!JSON.stringify(stored).includes(opened.session));
				// A banned person opens none.
				const again = await userToken(kernel, browser);
				await owner`UPDATE "user" SET banned=true WHERE id='sam'`;
				try {
					assert.equal(
						await why(
							await post(caller, "/v1/sessions", { token: again }),
							403,
						),
						"user_banned",
					);
				} finally {
					await owner`UPDATE "user" SET banned=false WHERE id='sam'`;
				}
			},
		);

		await scenario(
			"a-session-key-answers-live-after-its-token-expired",
			async () => {
				const browser = await cookie("sam");
				const real = await userToken(kernel, browser);
				const exp = Math.floor(Date.now() / 1000) + 4;
				const bearer = await mint(real, { exp, jti: "short-lived" });
				const { session, expires_at } = await open(kernel, bearer);
				await Bun.sleep(exp * 1000 - Date.now() + 50);
				const caller = await machine(kernel);
				await expect(await decision(caller, bearer, "harbor"), 401);
				const answer = await json(await expect(await by(kernel, session), 200));
				assert.deepEqual(answer, {
					subject: "sam",
					org: "harbor",
					permissions: [read],
					expires_at,
				});
				// Every refusal the token path has, and the key's own.
				assert.equal(
					await why(
						await post(caller, "/v1/decisions/authorization", {
							session,
							token: real,
							org: "harbor",
						}),
						400,
					),
					"token_or_session",
				);
				assert.equal(
					await why(
						await post(caller, "/v1/decisions/authorization", {
							org: "harbor",
						}),
						401,
					),
					"invalid_token",
				);
				assert.equal(
					await why(await by(kernel, session, "a b"), 400),
					"invalid_org",
				);
				assert.equal(
					await why(await by(kernel, session, "platform-org"), 403),
					"not_a_member",
				);
				for (const [key, status, reason] of [
					["short", 401, "invalid_session"],
					["k".repeat(43), 403, "session_not_live"],
				] as const)
					assert.equal(await why(await by(kernel, key), status), reason);
				await appSettings("gateway");
				for (const r of [
					await by(gateway, session),
					await post(await machine(gateway), "/v1/decisions/orgs", { session }),
					await end(gateway, session),
				])
					assert.equal(await why(r, 403), "session_client_mismatch");
				// Policy, membership and bans count at the next call.
				await apps.setCeiling("owner-user", "harbor", []);
				assert.deepEqual(
					(await json(await by(kernel, session))).permissions,
					[],
				);
				await apps.setCeiling("owner-user", "harbor", [read]);
				await owner`UPDATE "user" SET banned=true WHERE id='sam'`;
				try {
					assert.equal(
						await why(await by(kernel, session), 403),
						"user_banned",
					);
					assert.equal(
						await why(
							await post(caller, "/v1/decisions/orgs", { session }),
							403,
						),
						"user_banned",
					);
				} finally {
					await owner`UPDATE "user" SET banned=false WHERE id='sam'`;
				}
				// Turned off, an app's keys stop at once.
				await appSettings("kernel", { app_sessions: false });
				assert.equal(
					await why(await by(kernel, session), 403),
					"app_sessions_off",
				);
				await appSettings("kernel");
				await expect(await by(kernel, session), 200);
				// The session row decides when it ends, not the key.
				const sid = String((await claims(real)).sid);
				await owner`UPDATE session SET "expiresAt"=${new Date(Date.now() - 1000)} WHERE id=${sid}`;
				assert.equal(
					await why(await by(kernel, session), 403),
					"session_not_live",
				);
			},
		);

		await scenario(
			"a-session-lists-only-orgs-with-a-permission-here",
			async () => {
				const { session, expires_at } = await open(
					kernel,
					await userToken(kernel, await cookie("sam")),
				);
				const list = await post(await machine(kernel), "/v1/decisions/orgs", {
					session,
				});
				// Also a member of acme, but with nothing to do in this app there.
				assert.deepEqual(await json(await expect(list, 200)), {
					subject: "sam",
					name: "Sam",
					email: "sam@identity.invalid",
					orgs: [{ id: "harbor", name: "Harbor" }],
					expires_at,
				});
				const kim = await open(
					kernel,
					await userToken(kernel, await cookie("kim")),
				);
				const none = await post(await machine(kernel), "/v1/decisions/orgs", {
					session: kim.session,
				});
				assert.deepEqual((await json(none)).orgs, []);
			},
		);

		await scenario(
			"signing-out-ends-every-app-in-this-browser-only",
			async () => {
				const browser = await cookie("sam");
				const elsewhere = await cookie("sam");
				const mine = await open(kernel, await userToken(kernel, browser));
				const sibling = await open(gateway, await userToken(gateway, browser));
				const other = await open(kernel, await userToken(kernel, elsewhere));
				const bearer = await userToken(kernel, browser);
				// A banned person, and an app with app sessions off, can sign out.
				await owner`UPDATE "user" SET banned=true WHERE id='sam'`;
				await appSettings("kernel", { app_sessions: false });
				try {
					assert.deepEqual(
						await json(await expect(await end(kernel, mine.session), 200)),
						{ ended: "all" },
					);
				} finally {
					await owner`UPDATE "user" SET banned=false WHERE id='sam'`;
					await appSettings("kernel");
				}
				assert.equal(await signedIn(browser), false);
				for (const r of [
					await by(kernel, mine.session),
					await by(gateway, sibling.session),
				])
					assert.equal(await why(r, 403), "session_not_live");
				assert.equal(
					await why(
						await decision(await machine(kernel), bearer, "harbor"),
						403,
					),
					"session_not_live",
				);
				// A second try after a lost answer succeeds, and is not a second event.
				assert.deepEqual(await json(await end(kernel, mine.session)), {
					ended: "already",
				});
				assert.equal(
					await rows(owner`
					SELECT count(*)::int AS n FROM auth_audit
					WHERE kind='session.end' AND subject='user:sam'`),
					1,
				);
				assert.equal(
					await why(await end(kernel, "short"), 401),
					"invalid_session",
				);
				assert.equal(await signedIn(elsewhere), true, "another browser stays");
				await expect(await by(kernel, other.session), 200);
				// Two at once, as a retry beside a slow answer: one ends it.
				const both = await Promise.all(
					[1, 2].map(async () => json(await end(kernel, other.session))),
				);
				assert.deepEqual(both.map((answer) => answer.ended).sort(), [
					"all",
					"already",
				]);
				assert.equal(await signedIn(elsewhere), false);
			},
		);

		await scenario(
			"this-app-only-leaves-the-session-and-other-apps",
			async () => {
				const browser = await cookie("sam");
				const before = await open(kernel, await userToken(kernel, browser));
				await appSettings("kernel", { sign_out: "app" });
				const token = await userToken(kernel, browser);
				const mine = await open(kernel, token);
				assert.equal(mine.sign_out, "app");
				const sibling = await open(gateway, await userToken(gateway, browser));
				assert.deepEqual(await json(await end(kernel, mine.session)), {
					ended: "app",
				});
				assert.equal(
					await why(await by(kernel, mine.session), 403),
					"session_not_live",
				);
				assert.deepEqual(await json(await end(kernel, mine.session)), {
					ended: "already",
				});
				assert.equal(await signedIn(browser), true);
				await expect(await by(gateway, sibling.session, "acme"), 200);
				// The token that opened it is still spent.
				assert.equal(
					await why(
						await post(await machine(kernel), "/v1/sessions", { token }),
						401,
					),
					"token_already_used",
				);
				// One opened before the change still ends everything.
				assert.deepEqual(await json(await end(kernel, before.session)), {
					ended: "all",
				});
				assert.equal(await signedIn(browser), false);
				await appSettings("kernel");
			},
		);

		await scenario(
			"the-eleventh-app-session-ends-the-whole-session",
			async () => {
				const browser = await cookie("sam");
				const real = await userToken(kernel, browser);
				const caller = await machine(kernel);
				const attempt = async (i: number) =>
					post(caller, "/v1/sessions", {
						token: await mint(real, { jti: `many-${i}` }),
					});
				const keys: string[] = [];
				for (let i = 0; i < 9; i++)
					keys.push(
						String((await json(await expect(await attempt(i), 201))).session),
					);
				// Two more, each sent once the one before waits for the
				// session's row, then let go together: they are counted one by
				// one, so one fits and the next is over.
				const sid = String((await claims(real)).sid);
				const late: Promise<Response>[] = [];
				await owner.begin(async (tx) => {
					// Lets a foreign key's own lock through, so only the
					// explicit one waits.
					await tx`SELECT 1 FROM session WHERE id=${sid} FOR NO KEY UPDATE`;
					for (const jti of [9, 10]) {
						late.push(attempt(jti));
						await queued(tx, late.length);
					}
				});
				const outcomes: string[] = [];
				for (const r of await Promise.all(late)) {
					const answer = await json(r);
					if (r.status === 201) keys.push(String(answer.session));
					outcomes.push(r.status === 201 ? "opened" : String(answer.error));
				}
				assert.deepEqual(outcomes.sort(), ["opened", "session_limit"]);
				const [limit] =
					await owner`SELECT subject, detail FROM auth_audit WHERE kind='session.limit' ORDER BY id DESC LIMIT 1`;
				assert.deepEqual(
					{ ...limit },
					{ subject: "user:sam", detail: { ended: "all" } },
				);
				assert.equal(
					await signedIn(browser),
					false,
					"a password is needed again",
				);
				// So "already ended" is true for every one of them.
				for (const key of keys)
					assert.deepEqual(await json(await end(kernel, key)), {
						ended: "already",
					});
			},
		);

		await scenario("an-app-only-app-cannot-end-the-whole-session", async () => {
			const browser = await cookie("sam");
			const real = await userToken(kernel, browser);
			const sibling = await open(gateway, await userToken(gateway, browser));
			await appSettings("kernel", { sign_out: "app" });
			try {
				const keys: string[] = [];
				for (let i = 0; i < 12; i++)
					keys.push(
						(await open(kernel, await mint(real, { jti: `app-only-${i}` })))
							.session,
					);
				// The two oldest are gone, and say so truthfully.
				for (const [i, key] of keys.entries())
					if (i < 2)
						assert.deepEqual(await json(await end(kernel, key)), {
							ended: "already",
						});
					else await expect(await by(kernel, key), 200);
				// Nor when its last droppable key is signed out at that moment.
				await owner`
					UPDATE auth_app_session SET sign_out='all'
					WHERE client_id=${kernel.client_id} AND key_hash <> ${createHash("sha256").update(keys[11]).digest("hex")}`;
				const caller = await machine(kernel);
				const token = await mint(real, { jti: "app-only-late" });
				const late: Promise<Response>[] = [];
				await owner.begin(async (tx) => {
					// Holds the sign-out between its delete and its commit.
					await tx`LOCK TABLE auth_audit IN SHARE MODE`;
					late.push(post(caller, "/v1/sessions/end", { session: keys[11] }));
					await queued(tx, 1);
					late.push(post(caller, "/v1/sessions", { token }));
					await queued(tx, 2);
				});
				const [ended, opened] = await Promise.all(late);
				assert.deepEqual(await json(ended), { ended: "app" });
				await expect(opened, 201);
				// Nor when all its keys are from before it was limited.
				await owner`UPDATE auth_app_session SET sign_out='all' WHERE client_id=${kernel.client_id}`;
				const over = await mint(real, { jti: "app-only-over" });
				assert.equal(
					await why(await post(caller, "/v1/sessions", { token: over }), 403),
					"session_limit",
				);
				await expect(await by(kernel, keys[10]), 200);
				assert.equal(await signedIn(browser), true);
				await expect(await by(gateway, sibling.session, "acme"), 200);
			} finally {
				await appSettings("kernel");
			}
		});

		await scenario(
			"sign-in-length-and-stay-signed-in-are-settings",
			async () => {
				const attempt = async (extra: Record<string, string> = {}) => {
					const start = await authorize(gateway, "");
					const query = start.target.search.slice(1);
					const page = await (await call("GET", `/v1/sign-in?${query}`)).text();
					await owner`DELETE FROM session WHERE "userId"='kim'`;
					const r = await expect(
						await signIn({
							email: "kim@identity.invalid",
							password: rootPassword,
							oauth_query: query,
							...extra,
						}),
						303,
					);
					const set = r.headers
						.getSetCookie()
						.find((c) => c.includes("session_token="));
					const [row] = await owner`
					SELECT round(extract(epoch FROM "expiresAt" - "createdAt"))::int AS n FROM session WHERE "userId"='kim'`;
					return {
						box: /name="stay"[^\n]*/.exec(page)?.[0] ?? "",
						cookie: Number(/; Max-Age=(\d+)/i.exec(set ?? "")?.[1]),
						row: Number(row?.n),
					};
				};
				// Off: no box, and asking for it anyway changes nothing.
				assert.deepEqual(await attempt({ stay: "1" }), {
					box: "",
					cookie: 28_800,
					row: 28_800,
				});
				const earlier = await cookie("sam");
				const ends = async () =>
					(
						await owner`SELECT max("expiresAt") AS at FROM session WHERE "userId"='sam'`
					)[0]?.at;
				const unchanged = await ends();
				try {
					await expect(
						await patch("/v1/settings", {
							session_seconds: 600,
							stay_signed_in_seconds: 2_592_000,
						}),
						200,
					);
					const [changed] =
						await owner`SELECT actor, detail FROM auth_audit WHERE kind='platform.settings' ORDER BY id DESC LIMIT 1`;
					assert.deepEqual(
						{ ...changed },
						{
							actor: "owner-user",
							detail: {
								session_seconds: 600,
								stay_signed_in_seconds: 2_592_000,
								previous: {
									session_seconds: 28_800,
									stay_signed_in_seconds: null,
								},
							},
						},
					);
					const plain = await attempt();
					assert.match(plain.box, /Stay signed in for 30 days/);
					assert.deepEqual([plain.cookie, plain.row], [600, 600]);
					const stay = await attempt({ stay: "1" });
					assert.deepEqual([stay.cookie, stay.row], [2_592_000, 2_592_000]);
					// At the same moment, each gets the length it asked for.
					const query = (await authorize(gateway, "")).target.search.slice(1);
					const together = await Promise.all(
						["", "1", "", "1"].map(async (stay) => {
							const r = await signIn({
								email: "kim@identity.invalid",
								password: rootPassword,
								oauth_query: query,
								stay,
							});
							const set = (await expect(r, 303)).headers.getSetCookie();
							return Number(/; Max-Age=(\d+)/i.exec(set.join())?.[1]);
						}),
					);
					assert.deepEqual(together, [600, 2_592_000, 600, 2_592_000]);
					assert.deepEqual(
						await ends(),
						unchanged,
						"no existing sign-in changes",
					);
					assert.equal(await signedIn(earlier), true);
				} finally {
					await patch("/v1/settings", {
						session_seconds: 28_800,
						stay_signed_in_seconds: null,
					});
				}
			},
		);

		await scenario("an-apps-token-lifetime-is-its-own", async () => {
			const lasts = async (bearer: string) => {
				const { exp, iat } = await claims(bearer);
				return Number(exp) - Number(iat);
			};
			const browser = await cookie("sam");
			await appSettings("kernel", { access_token_seconds: 1800 });
			try {
				const t = await exchange(kernel, await code(kernel, browser));
				assert.equal(await lasts(String(t.access_token)), 1800);
				assert.equal(await lasts(String(t.id_token)), 300);
				assert.equal(await lasts(await machine(kernel)), 300, "its own token");
				assert.equal(await lasts(await userToken(gateway, browser)), 300);
			} finally {
				await appSettings("kernel");
			}
			assert.equal(await lasts(await userToken(kernel, browser)), 300);
			// No audience is ever without one: the provider's hour would apply.
			assert.equal(
				await sqlState(
					() => owner`UPDATE "oauthResource" SET "accessTokenTtl"=NULL`,
				),
				"23502",
			);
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

		await scenario(
			"the-session-cookie-is-this-host-and-same-origin-only",
			async () => {
				const r = await signIn({
					email: "kim@identity.invalid",
					password: rootPassword,
					oauth_query: (await authorize(gateway, "")).target.search.slice(1),
				});
				const set = r.headers.getSetCookie();
				assert.ok(set.length > 0);
				for (const line of set) {
					assert.match(line, /^__Host-stellarc-auth\./);
					assert.match(line, /; Secure/i);
					assert.match(line, /; Path=\/(;|$)/i);
					assert.doesNotMatch(line, /; Domain=/i);
				}
				// What another host under the same domain could plant is not read.
				for (const prefix of ["__Secure-", ""]) {
					const planted = owner1.replaceAll("__Host-", prefix);
					assert.notEqual(planted, owner1);
					assert.equal(await signedIn(planted), false);
				}
				assert.equal(await signedIn(owner1), true);
				for (const site of ["same-site", "cross-site", "none", ""])
					for (const path of [
						"/v1/apps",
						"/v1/settings",
						"/api/auth/get-session",
					])
						await expect(
							await call("GET", path, {
								headers: { cookie: owner1, "sec-fetch-site": site },
							}),
							403,
						);
			},
		);

		await scenario("app-session-and-audit-commit-together", async () => {
			const bearer = await userToken(kernel, await cookie("sam"));
			const caller = await machine(kernel);
			const held = () =>
				rows(owner`SELECT count(*)::int AS n FROM auth_app_session`);
			const before = await held();
			await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
			try {
				await expect(
					await post(caller, "/v1/sessions", { token: bearer }),
					503,
				);
			} finally {
				await owner.unsafe(`GRANT INSERT ON auth_audit TO "${roleName}"`);
			}
			assert.equal(await held(), before);
			const { session } = await open(kernel, bearer);
			await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
			try {
				await expect(await end(kernel, session), 503);
			} finally {
				await owner.unsafe(`GRANT INSERT ON auth_audit TO "${roleName}"`);
			}
			await expect(await by(kernel, session), 200);
		});

		await scenario(
			"app-session-privileges-and-upgrade-are-checked-at-startup",
			async () => {
				for (const statement of [
					() => runtime`UPDATE auth_app_session SET sign_out='app'`,
					() => runtime`DELETE FROM auth_app_session_token`,
					() => runtime`DELETE FROM auth_settings`,
					() => runtime`UPDATE "oauthResource" SET disabled=true`,
				])
					assert.equal(await sqlState(statement), "42501");
				const refusesToStart = () =>
					assert.rejects(build(), /session privileges/);
				const role = `"${roleName}"`;
				for (const [weaken, restore] of [
					[
						`GRANT UPDATE (sign_out) ON auth_app_session TO ${role}`,
						`REVOKE UPDATE (sign_out) ON auth_app_session FROM ${role}`,
					],
					[
						`GRANT DELETE ON auth_app_session_token TO ${role}`,
						`REVOKE DELETE ON auth_app_session_token FROM ${role}`,
					],
					[
						`REVOKE UPDATE ON auth_settings FROM ${role}`,
						`GRANT UPDATE ON auth_settings TO ${role}`,
					],
					[
						`GRANT UPDATE (disabled) ON "oauthResource" TO ${role}`,
						`REVOKE UPDATE (disabled) ON "oauthResource" FROM ${role}`,
					],
					[
						`ALTER TABLE "oauthResource" ALTER COLUMN "accessTokenTtl" DROP NOT NULL`,
						`ALTER TABLE "oauthResource" ALTER COLUMN "accessTokenTtl" SET NOT NULL`,
					],
				] as const) {
					await owner.unsafe(weaken);
					try {
						await assert.rejects(build(), /session privileges/, weaken);
					} finally {
						await owner.unsafe(restore);
					}
				}
				await owner`ALTER TABLE auth_app_session DROP CONSTRAINT auth_app_session_session_id_fkey`;
				try {
					await refusesToStart();
					// Nor with a link that would not end them together.
					await owner`ALTER TABLE auth_app_session ADD CONSTRAINT loose FOREIGN KEY (session_id) REFERENCES session(id)`;
					await refusesToStart();
				} finally {
					await owner`ALTER TABLE auth_app_session DROP CONSTRAINT IF EXISTS loose`;
					await owner`ALTER TABLE auth_app_session ADD CONSTRAINT auth_app_session_session_id_fkey FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE`;
				}
				// A database from before this change: refused until migrated,
				// then apps have the defaults and sign-ins survive.
				const survivor = await cookie("sam");
				await owner`DROP TABLE auth_app_session, auth_app_session_token, auth_settings`;
				await owner`ALTER TABLE auth_app DROP COLUMN app_sessions, DROP COLUMN sign_out`;
				await owner`ALTER TABLE "oauthResource" ALTER COLUMN "accessTokenTtl" DROP NOT NULL, ALTER COLUMN "accessTokenTtl" DROP DEFAULT, DROP CONSTRAINT auth_token_lifetime`;
				await owner`UPDATE "oauthResource" SET "accessTokenTtl"=NULL`;
				await refusesToStart();
				await migrate();
				await (await build()).dispose();
				assert.deepEqual(
					(
						await owner`
							SELECT DISTINCT a.app_sessions, a.sign_out, r."accessTokenTtl" AS ttl
							FROM auth_app a JOIN "oauthResource" r ON r.identifier = a.audience`
					).map((row) => ({ ...row })),
					[{ app_sessions: false, sign_out: "all", ttl: 300 }],
				);
				assert.equal(await signedIn(survivor), true);
			},
		);
	}
	assert.deepEqual(failures, [], "app session cases");
	console.log("PASS app-sessions-settings-and-host-cookie");

	// 22. Agent identities: org-scoped, managed by the platform owner only,
	//     never a human (no user, login, secret or grant), disabled for good.
	const agentOwner = await cookie("owner-user");
	const agentBob = await cookie("bob");
	const agentAlice = await cookie("alice");
	const agentPath = (org: string, agentId = "", action = "") =>
		`/v1/orgs/${org}/agents${agentId ? `/${agentId}` : ""}${action ? `/${action}` : ""}`;
	const createAgent = (
		org: string,
		body: unknown,
		headers: Record<string, string>,
	) => call("POST", agentPath(org), { headers, body });
	const resolveAgent = (org: string, agentId: string, session: string) =>
		call("GET", agentPath(org, agentId), { headers: { cookie: session } });
	const disableAgent = (
		org: string,
		agentId: string,
		headers: Record<string, string>,
	) => call("POST", agentPath(org, agentId, "disable"), { headers });
	const agentRow = async (agentId: string) =>
		(
			await owner`SELECT org_id, name, status, created_by, disabled_by FROM auth_agent WHERE id=${agentId}`
		)[0];
	const agentAudits = (kind: string, agentId: string) =>
		rows(owner`
			SELECT count(*)::int AS n FROM auth_audit
			WHERE kind=${kind} AND actor='owner-user' AND subject=${`agent:${agentId}`}`);
	const reason = async (r: Response) => (await json(r)).error;
	let builderId = "";

	await scenario(
		"agent-create-persists-org-scoped-identity-with-actor-audit",
		async () => {
			const before = await rows(
				owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind='agent.create'`,
			);
			const r = await createAgent(
				"acme",
				{ name: "builder" },
				as({ cookie: agentOwner }),
			);
			await expect(r, 201);
			const created = await json(r);
			builderId = String(created.id);
			assert.match(builderId, /^agent_[0-9a-f]{32}$/, "agent id shape");
			assert.deepEqual(
				Object.keys(created).sort(),
				[
					"created_at",
					"created_by",
					"disabled_at",
					"disabled_by",
					"id",
					"name",
					"org",
					"status",
				],
				"agent fields: no secret, token or credential",
			);
			assert.equal(created.org, "acme", "agent org");
			assert.equal(created.status, "active", "new agent is active");
			assert.equal(created.created_by, "owner-user", "created_by is the actor");
			assert.deepEqual(
				{ ...(await agentRow(builderId)) },
				{
					org_id: "acme",
					name: "builder",
					status: "active",
					created_by: "owner-user",
					disabled_by: null,
				},
				"agent row persisted",
			);
			assert.equal(
				await agentAudits("agent.create", builderId),
				1,
				"agent.create audit row attributed to the owner",
			);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind='agent.create'`,
				),
				before + 1,
				"exactly one agent.create row for one create",
			);
			// Resolved from the database by a later request.
			const resolved = await resolveAgent("acme", builderId, agentOwner);
			await expect(resolved, 200);
			assert.deepEqual(await json(resolved), created, "resolve reads it back");
		},
	);

	await scenario(
		"agent-name-unique-per-org-and-validated-before-write",
		async () => {
			const dup = await createAgent(
				"acme",
				{ name: "builder" },
				as({ cookie: agentOwner }),
			);
			await expect(dup, 409);
			assert.equal(await reason(dup), "agent_exists", "duplicate name refused");
			// The name is unique per org, not globally.
			const elsewhere = await createAgent(
				"platform-org",
				{ name: "builder" },
				as({ cookie: agentOwner }),
			);
			await expect(elsewhere, 201);
			assert.notEqual((await json(elsewhere)).id, builderId, "a distinct id");
			// Two creates racing for one name: exactly one lands.
			const raced = await Promise.all([
				createAgent("acme", { name: "racer" }, as({ cookie: agentOwner })),
				createAgent("acme", { name: "racer" }, as({ cookie: agentOwner })),
			]);
			assert.deepEqual(
				raced.map((r) => r.status).sort(),
				[201, 409],
				"one racing create lands",
			);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_agent WHERE org_id='acme' AND name='racer'`,
				),
				1,
				"one racer row",
			);
			const count = () =>
				rows(owner`SELECT count(*)::int AS n FROM auth_agent`);
			const stored = await count();
			// Never email-shaped: an agent name cannot be a sign-in.
			for (const name of [
				"Builder",
				"alice@identity.invalid",
				"",
				"a".repeat(64),
				42,
			]) {
				const bad = await createAgent(
					"acme",
					{ name },
					as({ cookie: agentOwner }),
				);
				await expect(bad, 400);
				assert.equal(
					await reason(bad),
					"invalid_agent_name",
					`invalid agent name ${JSON.stringify(name)} refused`,
				);
			}
			const unknown = await createAgent(
				"no-such-org",
				{ name: "ghost" },
				as({ cookie: agentOwner }),
			);
			await expect(unknown, 404);
			assert.equal(await reason(unknown), "unknown_org", "unknown org refused");
			assert.equal(await count(), stored, "refused creates write nothing");
		},
	);

	await scenario(
		"agent-management-refuses-non-owner-anonymous-and-foreign-origin",
		async () => {
			const stored = await rows(
				owner`SELECT count(*)::int AS n FROM auth_agent`,
			);
			for (const [who, session] of [
				["bob", agentBob],
				["alice", agentAlice],
			] as const) {
				const denials = () =>
					rows(owner`
						SELECT count(*)::int AS n FROM auth_audit
						WHERE kind='manage.deny' AND actor=${who} AND detail->>'org'='acme'
							AND detail->>'reason'='platform_owner_required'`);
				const denied = await denials();
				const create = await createAgent(
					"acme",
					{ name: `by-${who}` },
					as({ cookie: session }),
				);
				await expect(create, 403);
				assert.equal(
					await reason(create),
					"platform_owner_required",
					`non-owner ${who} create refused`,
				);
				const resolve = await resolveAgent("acme", builderId, session);
				await expect(resolve, 403);
				assert.equal(
					await reason(resolve),
					"platform_owner_required",
					`non-owner ${who} resolve refused`,
				);
				const disable = await disableAgent(
					"acme",
					builderId,
					as({ cookie: session }),
				);
				await expect(disable, 403);
				assert.equal(
					await reason(disable),
					"platform_owner_required",
					`non-owner ${who} disable refused`,
				);
				assert.equal(
					(await denials()) - denied,
					3,
					`non-owner ${who} denials recorded against the actor`,
				);
			}
			const anonymous = await createAgent("acme", { name: "anon" }, as({}));
			await expect(anonymous, 401);
			assert.equal(
				await reason(anonymous),
				"sign_in_required",
				"anonymous create refused",
			);
			const anonymousResolve = await call("GET", agentPath("acme", builderId));
			await expect(anonymousResolve, 401);
			for (const headers of [
				{ cookie: agentOwner },
				{ cookie: agentOwner, origin: "https://foreign.invalid" },
			] as Record<string, string>[]) {
				const create = await createAgent("acme", { name: "csrf" }, headers);
				await expect(create, 403);
				assert.equal(
					await reason(create),
					"origin_denied",
					"create without the exact origin refused",
				);
				const disable = await disableAgent("acme", builderId, headers);
				await expect(disable, 403);
				assert.equal(
					await reason(disable),
					"origin_denied",
					"disable without the exact origin refused",
				);
			}
			assert.equal(
				await rows(owner`SELECT count(*)::int AS n FROM auth_agent`),
				stored,
				"refused management writes nothing",
			);
			assert.equal(
				(await agentRow(builderId))?.status,
				"active",
				"refused disable leaves the agent active",
			);
		},
	);

	await scenario("agent-is-never-a-human-login-secret-or-grant", async () => {
		// Not a user, a credential, a session or a member: no login and no
		// role, so no permission through any app.
		for (const table of ["user", "account", "session", "member"]) {
			const column = table === "user" ? "id" : "userId";
			assert.equal(
				await rows(
					owner.unsafe(
						`SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = $1`,
						[builderId],
					),
				),
				0,
				`agent has no ${table} row`,
			);
		}
		assert.deepEqual(
			await live().apps.effectivePermissions(builderId, gateway.audience),
			[],
			"a new agent holds no permission",
		);
		// A human's id or name is no agent: no collision either way.
		const users = await rows(owner`SELECT count(*)::int AS n FROM "user"`);
		const named = await createAgent(
			"acme",
			{ name: "alice" },
			as({ cookie: agentOwner }),
		);
		await expect(named, 201);
		assert.notEqual(
			(await json(named)).id,
			"alice",
			"agent id is not a user id",
		);
		assert.equal(
			await rows(owner`SELECT count(*)::int AS n FROM "user"`),
			users,
			"creating an agent creates no user",
		);
		const human = await resolveAgent("acme", "alice", agentOwner);
		await expect(human, 404);
		assert.equal(
			await reason(human),
			"unknown_agent",
			"a human id does not resolve as an agent",
		);
		const columns = (
			await owner`
				SELECT column_name FROM information_schema.columns
				WHERE table_name='auth_agent' ORDER BY column_name`
		).map((c) => c.column_name);
		assert.deepEqual(
			columns,
			[
				"created_at",
				"created_by",
				"disabled_at",
				"disabled_by",
				"id",
				"name",
				"org_id",
				"status",
			],
			"no standing secret is stored for an agent",
		);
	});

	await scenario("agent-cross-org-resolve-and-disable-refused", async () => {
		const resolve = await resolveAgent("platform-org", builderId, agentOwner);
		await expect(resolve, 404);
		assert.equal(
			await reason(resolve),
			"unknown_agent",
			"another org's agent does not resolve",
		);
		const disable = await disableAgent(
			"platform-org",
			builderId,
			as({ cookie: agentOwner }),
		);
		await expect(disable, 404);
		assert.equal(
			await reason(disable),
			"unknown_agent",
			"another org's agent cannot be disabled",
		);
		assert.equal(
			(await agentRow(builderId))?.status,
			"active",
			"cross-org disable leaves the agent active",
		);
	});

	await scenario(
		"agent-disable-persists-denies-resolve-and-audits-actor",
		async () => {
			const r = await disableAgent(
				"acme",
				builderId,
				as({ cookie: agentOwner }),
			);
			await expect(r, 200);
			const disabled = await json(r);
			assert.equal(disabled.status, "disabled", "disable answers disabled");
			assert.equal(
				disabled.disabled_by,
				"owner-user",
				"disabled_by is the actor",
			);
			assert.equal(typeof disabled.disabled_at, "string", "disabled_at set");
			assert.equal(
				(await agentRow(builderId))?.status,
				"disabled",
				"disabled state persisted",
			);
			assert.equal(
				await agentAudits("agent.disable", builderId),
				1,
				"agent.disable audit row attributed to the owner",
			);
			const resolve = await resolveAgent("acme", builderId, agentOwner);
			await expect(resolve, 403);
			assert.equal(
				await reason(resolve),
				"agent_disabled",
				"a disabled agent does not resolve",
			);
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM auth_audit
					WHERE kind='manage.deny' AND actor='owner-user' AND subject=${`agent:${builderId}`}
						AND detail->>'reason'='agent_disabled'`),
				1,
				"the disabled-agent denial is recorded",
			);
			const again = await disableAgent(
				"acme",
				builderId,
				as({ cookie: agentOwner }),
			);
			await expect(again, 409);
			assert.equal(
				await reason(again),
				"agent_disabled",
				"a disabled agent is not disabled twice",
			);
			assert.equal(
				await agentAudits("agent.disable", builderId),
				1,
				"one agent.disable row after a refused second disable",
			);
			// Disabled is final: the name stays taken in its org.
			const reuse = await createAgent(
				"acme",
				{ name: "builder" },
				as({ cookie: agentOwner }),
			);
			await expect(reuse, 409);
			assert.equal(
				await reason(reuse),
				"agent_exists",
				"a disabled agent's name is not reissued",
			);
		},
	);

	await scenario("agent-change-and-audit-commit-together", async () => {
		await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
		try {
			const r = await createAgent(
				"acme",
				{ name: "unaudited" },
				as({ cookie: agentOwner }),
			);
			await expect(r, 503);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_agent WHERE name='unaudited'`,
				),
				0,
				"an unrecorded create does not land",
			);
		} finally {
			await owner.unsafe(`GRANT INSERT ON auth_audit TO "${roleName}"`);
		}
	});

	await scenario(
		"agent-runtime-role-cannot-delete-or-rewrite-identity",
		async () => {
			for (const [label, statement] of [
				["delete", () => runtime`DELETE FROM auth_agent WHERE false`],
				["truncate", () => runtime`TRUNCATE auth_agent`],
				["rename", () => runtime`UPDATE auth_agent SET name='x' WHERE false`],
				[
					"move org",
					() => runtime`UPDATE auth_agent SET org_id='x' WHERE false`,
				],
				[
					"rewrite creator",
					() => runtime`UPDATE auth_agent SET created_by='x' WHERE false`,
				],
			] as const) {
				const code = await statement().then(
					() => "allowed",
					(e: { code?: string }) => e?.code,
				);
				assert.equal(code, "42501", `runtime role cannot ${label} an agent`);
			}
		},
	);
	assert.deepEqual(failures, [], "agent identity cases");
	console.log("PASS agent-identity-lifecycle");

	// 23. Agent roles: assigned by the platform owner in the agent's org,
	//     resolved live as role grants ∩ the app catalog ∩ the org ceiling in
	//     one snapshot with the agent's own status; disable is final at the
	//     database, for the runtime role too.
	const agentApp = await provision(
		{ app: "agentapp", audience: "https://agentapp.test" },
		as({ cookie: agentOwner }),
	);
	await expect(agentApp, 201);
	const agentClient = (await agentApp.json()) as Client;
	const AUD = agentClient.audience;
	await expect(
		await manifest(
			await machine(agentClient),
			"agentapp",
			{
				permissions: [
					"agentapp:run:read",
					"agentapp:run:write",
					"agentapp:tool:call",
				],
			},
			"*",
		),
		200,
	);
	const READ_WRITE = ["agentapp:run:read", "agentapp:run:write"];
	await live().apps.setCeiling("owner-user", "acme", READ_WRITE);
	await live().apps.setRoleGrants("owner-user", "acme", "operator", [
		"agentapp:run:read",
		"agentapp:tool:call",
		"agentapp:unregistered:x",
	]);
	await live().apps.setRoleGrants("owner-user", "acme", "writer", [
		"agentapp:run:write",
	]);
	const newAgent = async (org: string, name: string) => {
		const r = await createAgent(org, { name }, as({ cookie: agentOwner }));
		await expect(r, 201);
		return String((await json(r)).id);
	};
	const setRoles = (
		org: string,
		agentId: string,
		roles: unknown,
		headers: Record<string, string>,
	) =>
		call("PUT", agentPath(org, agentId, "roles"), { headers, body: { roles } });
	const perms = (
		org: string,
		agentId: string,
		session: string,
		audience = AUD,
	) =>
		call(
			"GET",
			`${agentPath(org, agentId, "permissions")}?audience=${encodeURIComponent(audience)}`,
			{ headers: { cookie: session } },
		);
	const permsOf = async (agentId: string, audience = AUD) => {
		const r = await perms("acme", agentId, agentOwner, audience);
		await expect(r, 200);
		return (await json(r)).permissions;
	};
	const roleRows = async (agentId: string) =>
		(
			await owner`SELECT role FROM auth_agent_role WHERE agent_id=${agentId} ORDER BY role`
		).map((r) => r.role);
	const roleAudits = (agentId: string) =>
		rows(owner`
			SELECT count(*)::int AS n FROM auth_audit
			WHERE kind='agent.roles' AND actor='owner-user' AND subject=${`agent:${agentId}`}`);
	const lastRoleAudit = async (agentId: string) =>
		(
			await owner`
				SELECT detail FROM auth_audit WHERE kind='agent.roles' AND subject=${`agent:${agentId}`}
				ORDER BY id DESC LIMIT 1`
		)[0]?.detail;
	/** Runtime-role backends of this database waiting on a lock. */
	const lockWaiters = async (n: number) => {
		let seen = 0;
		for (let i = 0; i < 50 && seen < n; i++) {
			seen = await rows(owner`
				SELECT count(*)::int AS n FROM pg_stat_activity
				WHERE usename=${roleName} AND datname=current_database()
					AND cardinality(pg_blocking_pids(pid)) > 0`);
			if (seen < n) await Bun.sleep(25);
		}
		return seen;
	};
	const readiness = (db: typeof runtime) =>
		assertAuthRuntimeDatabase(db).then(
			() => "ready",
			(e: Error) => e.message,
		);
	/** The runtime role's grants on the agent tables, as `table:PRIV(col)`. */
	const agentGrants = async (db: typeof owner) =>
		(
			await db`
				SELECT table_name AS t, privilege_type AS p, '' AS c FROM information_schema.role_table_grants
				WHERE grantee=${roleName} AND table_name IN ('auth_agent', 'auth_agent_role')
				UNION ALL
				SELECT table_name, privilege_type, column_name FROM information_schema.column_privileges
				WHERE grantee=${roleName} AND table_name IN ('auth_agent', 'auth_agent_role') AND privilege_type='UPDATE'
				ORDER BY 1, 2, 3`
		).map((g) => `${g.t}:${g.p}${g.c ? `(${g.c})` : ""}`);
	const runnerId = await newAgent("acme", "runner");

	await scenario(
		"agent-roles-grant-resolves-through-catalog-and-ceiling",
		async () => {
			const none = await perms("acme", runnerId, agentOwner);
			await expect(none, 200);
			assert.deepEqual(
				await json(none),
				{
					id: runnerId,
					org: "acme",
					audience: AUD,
					roles: [],
					permissions: [],
				},
				"a new agent resolves to no role and no permission",
			);
			const r = await setRoles(
				"acme",
				runnerId,
				["operator"],
				as({ cookie: agentOwner }),
			);
			await expect(r, 200);
			assert.deepEqual(
				await json(r),
				{ id: runnerId, org: "acme", roles: ["operator"] },
				"the assignment answers the agent's roles",
			);
			assert.deepEqual(await roleRows(runnerId), ["operator"], "role stored");
			assert.equal(
				await roleAudits(runnerId),
				1,
				"agent.roles audit row attributed to the owner",
			);
			assert.deepEqual(
				await lastRoleAudit(runnerId),
				{ org: "acme", roles: ["operator"], previous: [] },
				"agent.roles audit detail",
			);
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:read"],
				"role grants ∩ catalog ∩ ceiling",
			);
			const both = await setRoles(
				"acme",
				runnerId,
				["writer", "operator", "writer"],
				as({ cookie: agentOwner }),
			);
			await expect(both, 200);
			assert.deepEqual(
				(await json(both)).roles,
				["operator", "writer"],
				"roles deduplicated and sorted",
			);
			assert.deepEqual(
				await permsOf(runnerId),
				READ_WRITE,
				"a second role adds its grants",
			);
			assert.deepEqual(
				await permsOf(runnerId, gateway.audience),
				[],
				"another app's audience gets nothing from these roles",
			);
		},
	);

	await scenario(
		"agent-roles-revoke-and-grant-or-ceiling-changes-apply-live",
		async () => {
			const apps = live().apps;
			const only = await setRoles(
				"acme",
				runnerId,
				["writer"],
				as({ cookie: agentOwner }),
			);
			await expect(only, 200);
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:write"],
				"a revoked role's grants are gone at the next resolution",
			);
			await apps.setRoleGrants("owner-user", "acme", "writer", []);
			assert.deepEqual(
				await permsOf(runnerId),
				[],
				"a role grant removed applies at the next resolution",
			);
			await apps.setRoleGrants("owner-user", "acme", "writer", [
				"agentapp:run:write",
				"agentapp:tool:call",
			]);
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:write"],
				"a grant outside the ceiling stays out",
			);
			await apps.setCeiling("owner-user", "acme", [
				...READ_WRITE,
				"agentapp:tool:call",
			]);
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:write", "agentapp:tool:call"],
				"a widened ceiling applies at the next resolution",
			);
			await apps.setCeiling("owner-user", "acme", ["agentapp:run:read"]);
			assert.deepEqual(
				await permsOf(runnerId),
				[],
				"a lowered ceiling applies at the next resolution",
			);
			await apps.setCeiling("owner-user", "acme", READ_WRITE);
			await apps.setRoleGrants("owner-user", "acme", "writer", [
				"agentapp:run:write",
			]);
			const cleared = await setRoles(
				"acme",
				runnerId,
				[],
				as({ cookie: agentOwner }),
			);
			await expect(cleared, 200);
			assert.deepEqual(await permsOf(runnerId), [], "no role, no permission");
			assert.deepEqual(
				await lastRoleAudit(runnerId),
				{ org: "acme", roles: [], previous: ["writer"] },
				"a revoke is audited with what it removed",
			);
			await expect(
				await setRoles(
					"acme",
					runnerId,
					["writer"],
					as({ cookie: agentOwner }),
				),
				200,
			);
		},
	);

	await scenario(
		"agent-roles-refuse-non-owner-cross-org-invalid-and-human-authority",
		async () => {
			const stored = await roleRows(runnerId);
			const audits = await roleAudits(runnerId);
			for (const [who, session] of [
				["bob", agentBob],
				["alice", agentAlice],
			] as const) {
				const put = await setRoles(
					"acme",
					runnerId,
					["operator"],
					as({ cookie: session }),
				);
				await expect(put, 403);
				assert.equal(
					await reason(put),
					"platform_owner_required",
					`non-owner ${who} role change refused`,
				);
				const read = await perms("acme", runnerId, session);
				await expect(read, 403);
				assert.equal(
					await reason(read),
					"platform_owner_required",
					`non-owner ${who} resolution refused`,
				);
			}
			const anonymous = await setRoles("acme", runnerId, ["operator"], as({}));
			await expect(anonymous, 401);
			for (const headers of [
				{ cookie: agentOwner },
				{ cookie: agentOwner, origin: "https://foreign.invalid" },
			] as Record<string, string>[]) {
				const put = await setRoles("acme", runnerId, ["operator"], headers);
				await expect(put, 403);
				assert.equal(
					await reason(put),
					"origin_denied",
					"role change without the exact origin refused",
				);
			}
			const crossPut = await setRoles(
				"platform-org",
				runnerId,
				["operator"],
				as({ cookie: agentOwner }),
			);
			await expect(crossPut, 404);
			assert.equal(
				await reason(crossPut),
				"unknown_agent",
				"another org's agent gets no role",
			);
			const crossRead = await perms("platform-org", runnerId, agentOwner);
			await expect(crossRead, 404);
			assert.equal(
				await reason(crossRead),
				"unknown_agent",
				"another org's agent resolves no permission",
			);
			const unknown = await perms(
				"acme",
				`agent_${"0".repeat(32)}`,
				agentOwner,
			);
			await expect(unknown, 404);
			for (const roles of [
				"operator",
				["Operator"],
				["owner"],
				["engi neer"],
				[42],
			]) {
				const bad = await setRoles(
					"acme",
					runnerId,
					roles,
					as({ cookie: agentOwner }),
				);
				await expect(bad, 400);
				assert.equal(
					await reason(bad),
					"invalid_role",
					`invalid roles ${JSON.stringify(roles)} refused`,
				);
			}
			const noAudience = await call(
				"GET",
				agentPath("acme", runnerId, "permissions"),
				{ headers: { cookie: agentOwner } },
			);
			await expect(noAudience, 400);
			assert.equal(
				await reason(noAudience),
				"invalid_audience",
				"a resolution names its app audience",
			);
			assert.deepEqual(
				await roleRows(runnerId),
				stored,
				"refused role changes write nothing",
			);
			assert.equal(
				await roleAudits(runnerId),
				audits,
				"refused role changes record no change",
			);
			// An agent is neither a member nor the platform owner: its roles
			// reach neither the human permission path nor platform authority.
			assert.deepEqual(
				await live().apps.effectivePermissions(runnerId, AUD),
				[],
				"agent roles never reach the human permission path",
			);
			assert.equal(
				await live().apps.isPlatformOwner(runnerId),
				false,
				"an agent is never the platform owner",
			);
		},
	);

	await scenario(
		"agent-resolution-reads-agent-roles-and-grants-in-one-snapshot",
		async () => {
			const snapId = await newAgent("acme", "snap");
			await expect(
				await setRoles(
					"acme",
					snapId,
					["operator"],
					as({ cookie: agentOwner }),
				),
				200,
			);
			let between = false;
			const snapshotApps = authApps(runtime, {
				issuerOrigin: origin,
				hashSecret: (v) => Promise.resolve(hashClientSecret(secret, v)),
				afterMembershipRead: async () => {
					if (between) return;
					between = true;
					await live().apps.disableAgent("owner-user", "acme", snapId);
					await live().apps.setCeiling("owner-user", "acme", [
						...READ_WRITE,
						"agentapp:tool:call",
					]);
				},
			});
			try {
				const inFlight = await snapshotApps.agentPermissions(
					"owner-user",
					"acme",
					snapId,
					AUD,
				);
				assert.ok(between, "the disable and the wider ceiling landed mid-read");
				assert.deepEqual(
					inFlight.permissions,
					["agentapp:run:read"],
					"one snapshot: the in-flight resolution never mixes in the wider ceiling",
				);
				const fresh = await perms("acme", snapId, agentOwner);
				await expect(fresh, 403);
				assert.equal(
					await reason(fresh),
					"agent_disabled",
					"the next resolution refuses the disabled agent",
				);
			} finally {
				await live().apps.setCeiling("owner-user", "acme", READ_WRITE);
			}
		},
	);

	await scenario(
		"agent-role-change-waits-for-a-concurrent-disable",
		async () => {
			const frozenId = await newAgent("acme", "frozen");
			let put: Promise<Response> | undefined;
			await owner.begin(async (tx) => {
				// Fixture writer: an owner-connection disable holding the row lock.
				await tx`
				UPDATE auth_agent SET status='disabled', disabled_by='owner-user', disabled_at=clock_timestamp()
				WHERE id=${frozenId}`;
				put = setRoles(
					"acme",
					frozenId,
					["operator"],
					as({ cookie: agentOwner }),
				);
				assert.equal(
					await lockWaiters(1),
					1,
					"the role change waits on the agent row",
				);
			});
			const r = await (put as Promise<Response>);
			await expect(r, 409);
			assert.equal(
				await reason(r),
				"agent_disabled",
				"a role change behind a disable sees the disable",
			);
			assert.deepEqual(
				await roleRows(frozenId),
				[],
				"no role lands on a disabled agent",
			);
		},
	);

	await scenario(
		"agent-disable-race-one-wins-one-conflicts-one-audit",
		async () => {
			const racedId = await newAgent("acme", "raced");
			let raced: Promise<Response>[] = [];
			await owner.begin(async (tx) => {
				await tx`SELECT 1 FROM auth_agent WHERE id=${racedId} FOR UPDATE`;
				raced = [
					disableAgent("acme", racedId, as({ cookie: agentOwner })),
					disableAgent("acme", racedId, as({ cookie: agentOwner })),
				];
				assert.equal(
					await lockWaiters(2),
					2,
					"both disables wait on the agent row",
				);
			});
			const done = await Promise.all(raced);
			assert.deepEqual(
				done.map((r) => r.status).sort(),
				[200, 409],
				"one disable wins, one conflicts",
			);
			const loser = done.find((r) => r.status === 409) as Response;
			assert.equal(
				await reason(loser),
				"agent_disabled",
				"the loser sees the agent disabled",
			);
			assert.equal(
				await agentAudits("agent.disable", racedId),
				1,
				"one agent.disable audit row for the race",
			);
			assert.equal(
				(await agentRow(racedId))?.disabled_by,
				"owner-user",
				"the winner's attribution stands",
			);
		},
	);

	await scenario("agent-disable-rolls-back-when-its-audit-fails", async () => {
		const keptId = await newAgent("acme", "kept");
		await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
		try {
			await expect(
				await disableAgent("acme", keptId, as({ cookie: agentOwner })),
				503,
			);
			await expect(
				await setRoles(
					"acme",
					keptId,
					["operator"],
					as({ cookie: agentOwner }),
				),
				503,
			);
		} finally {
			await owner.unsafe(`GRANT INSERT ON auth_audit TO "${roleName}"`);
		}
		assert.deepEqual(
			{
				...(
					await owner`SELECT status, disabled_by, disabled_at FROM auth_agent WHERE id=${keptId}`
				)[0],
			},
			{ status: "active", disabled_by: null, disabled_at: null },
			"an unrecorded disable does not land",
		);
		assert.equal(
			await agentAudits("agent.disable", keptId),
			0,
			"no agent.disable row for it",
		);
		assert.deepEqual(
			await roleRows(keptId),
			[],
			"an unrecorded role change does not land",
		);
	});

	await scenario(
		"agent-disable-revokes-resolution-and-freezes-roles",
		async () => {
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:write"],
				"the agent holds a permission before the disable",
			);
			await expect(
				await disableAgent("acme", runnerId, as({ cookie: agentOwner })),
				200,
			);
			const denied = () =>
				rows(owner`
					SELECT count(*)::int AS n FROM auth_audit
					WHERE kind='manage.deny' AND actor='owner-user' AND subject=${`agent:${runnerId}`}
						AND detail->>'reason'='agent_disabled' AND detail->>'org'='acme'`);
			const before = await denied();
			const after = await perms("acme", runnerId, agentOwner);
			await expect(after, 403);
			assert.equal(
				await reason(after),
				"agent_disabled",
				"a disabled agent resolves no permission",
			);
			assert.equal(
				(await denied()) - before,
				1,
				"the refused resolution is recorded",
			);
			const put = await setRoles(
				"acme",
				runnerId,
				["operator"],
				as({ cookie: agentOwner }),
			);
			await expect(put, 409);
			assert.equal(
				await reason(put),
				"agent_disabled",
				"a disabled agent's roles are frozen",
			);
			assert.deepEqual(
				await roleRows(runnerId),
				["writer"],
				"roles unchanged after the disable",
			);
		},
	);

	await scenario(
		"agent-runtime-sql-cannot-reverse-a-disable-or-split-its-metadata",
		async () => {
			const idleId = await newAgent("acme", "idle");
			const state = async () =>
				(
					await owner`
						SELECT id, status, disabled_by, disabled_at FROM auth_agent
						WHERE id IN (${runnerId}, ${idleId}) ORDER BY id`
				).map((r) => ({ ...r }));
			const before = await state();
			for (const [label, run, code] of [
				[
					"reactivate a disabled agent",
					() =>
						runtime`UPDATE auth_agent SET status='active', disabled_by=NULL, disabled_at=NULL WHERE id=${runnerId}`,
					"23001",
				],
				[
					"rewrite who disabled an agent",
					() =>
						runtime`UPDATE auth_agent SET disabled_by='mallory' WHERE id=${runnerId}`,
					"23001",
				],
				[
					"rewrite when an agent was disabled",
					() =>
						runtime`UPDATE auth_agent SET disabled_at=clock_timestamp() WHERE id=${runnerId}`,
					"23001",
				],
				[
					"set disabled_by alone on an active agent",
					() =>
						runtime`UPDATE auth_agent SET disabled_by='mallory' WHERE id=${idleId}`,
					"23514",
				],
				[
					"set disabled_at alone on an active agent",
					() =>
						runtime`UPDATE auth_agent SET disabled_at=clock_timestamp() WHERE id=${idleId}`,
					"23514",
				],
				[
					"disable an agent without attribution",
					() =>
						runtime`UPDATE auth_agent SET status='disabled' WHERE id=${idleId}`,
					"23514",
				],
				[
					"give an agent the owner role",
					() =>
						runtime`INSERT INTO auth_agent_role(agent_id, role) VALUES (${idleId}, 'owner')`,
					"23514",
				],
				[
					"rewrite an agent's role in place",
					() => runtime`UPDATE auth_agent_role SET role='operator' WHERE false`,
					"42501",
				],
				[
					"truncate agent roles",
					() => runtime`TRUNCATE auth_agent_role`,
					"42501",
				],
				[
					"switch off the final-disable trigger",
					() =>
						runtime`ALTER TABLE auth_agent DISABLE TRIGGER auth_agent_final`,
					"42501",
				],
			] as const)
				assert.equal(await sqlState(run), code, `runtime role cannot ${label}`);
			assert.deepEqual(await state(), before, "direct SQL changed no agent");
		},
	);

	async function replicationGuard(db: typeof runtime, id: string) {
		await owner.unsafe(
			`GRANT SET ON PARAMETER session_replication_role TO "${roleName}"`,
		);
		try {
			assert.match(
				await readiness(db),
				/agent privileges/,
				"refuse replication SET privilege",
			);
			assert.equal(
				await sqlState(() =>
					db.begin(async (tx) => {
						await tx`SET LOCAL session_replication_role = replica`;
						await tx`UPDATE auth_agent SET status='active', disabled_by=NULL, disabled_at=NULL WHERE id=${id}`;
					}),
				),
				"23001",
				"terminal disable survives replica mode",
			);
			await assert.rejects(
				migrate(),
				/privileged role/,
				"migration refuses replication SET privilege",
			);
		} finally {
			await owner.unsafe(
				`REVOKE SET ON PARAMETER session_replication_role FROM "${roleName}"`,
			);
		}
	}
	await scenario("agent-replication-guard", () =>
		replicationGuard(runtime, runnerId),
	);

	await scenario(
		"agent-readiness-refuses-missing-or-excess-agent-privileges",
		async () => {
			assert.deepEqual(
				await agentGrants(owner),
				[
					"auth_agent:INSERT",
					"auth_agent:SELECT",
					"auth_agent:UPDATE(disabled_at)",
					"auth_agent:UPDATE(disabled_by)",
					"auth_agent:UPDATE(status)",
					"auth_agent_role:DELETE",
					"auth_agent_role:INSERT",
					"auth_agent_role:SELECT",
				],
				"the runtime role holds exactly the agent grants the issuer uses",
			);
			assert.equal(
				await readiness(runtime),
				"ready",
				"a migrated database is ready",
			);
			const r = `"${roleName}"`;
			await owner.unsafe(
				`ALTER ROLE ${r} SET session_replication_role = replica`,
			);
			const replica = postgres(runtimeDsn, { max: 1 });
			try {
				assert.match(
					await readiness(replica),
					/agent privileges/,
					"refuse a replica session even without SET",
				);
			} finally {
				await replica.end();
				await owner.unsafe(`ALTER ROLE ${r} RESET session_replication_role`);
			}
			for (const [label, change, undo] of [
				[
					"DELETE on auth_agent",
					`GRANT DELETE ON auth_agent TO ${r}`,
					`REVOKE DELETE ON auth_agent FROM ${r}`,
				],
				[
					"UPDATE of an agent's name",
					`GRANT UPDATE (name) ON auth_agent TO ${r}`,
					`REVOKE UPDATE (name) ON auth_agent FROM ${r}`,
				],
				[
					"no UPDATE of disabled_at",
					`REVOKE UPDATE (disabled_at) ON auth_agent FROM ${r}`,
					`GRANT UPDATE (disabled_at) ON auth_agent TO ${r}`,
				],
				[
					"no INSERT on auth_agent",
					`REVOKE INSERT ON auth_agent FROM ${r}`,
					`GRANT INSERT ON auth_agent TO ${r}`,
				],
				[
					"no DELETE on auth_agent_role",
					`REVOKE DELETE ON auth_agent_role FROM ${r}`,
					`GRANT DELETE ON auth_agent_role TO ${r}`,
				],
				[
					"TRUNCATE on auth_agent_role",
					`GRANT TRUNCATE ON auth_agent_role TO ${r}`,
					`REVOKE TRUNCATE ON auth_agent_role FROM ${r}`,
				],
				[
					"UPDATE of an agent's role",
					`GRANT UPDATE (role) ON auth_agent_role TO ${r}`,
					`REVOKE UPDATE (role) ON auth_agent_role FROM ${r}`,
				],
				[
					"ordinary trigger",
					"ALTER TABLE auth_agent ENABLE TRIGGER auth_agent_final",
					"",
				],
				[
					"conditional trigger",
					"CREATE OR REPLACE TRIGGER auth_agent_final BEFORE UPDATE ON auth_agent FOR EACH ROW WHEN (false) EXECUTE FUNCTION auth_agent_final(); ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final",
					"",
				],
				[
					"ineffective function",
					"CREATE OR REPLACE FUNCTION auth_agent_final() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
					"",
				],
				[
					"ineffective constraint",
					"ALTER TABLE auth_agent DROP CONSTRAINT auth_agent_disabled_paired, ADD CONSTRAINT auth_agent_disabled_paired CHECK (true)",
					"",
				],
				[
					"REFERENCES (id) on auth_agent",
					`GRANT REFERENCES (id) ON auth_agent TO ${r}`,
					`REVOKE REFERENCES (id) ON auth_agent FROM ${r}`,
				],
				[
					"SELECT (id) WITH GRANT OPTION on auth_agent",
					`GRANT SELECT (id) ON auth_agent TO ${r} WITH GRANT OPTION`,
					`REVOKE GRANT OPTION FOR SELECT (id) ON auth_agent FROM ${r}`,
				],
				[
					"INSERT WITH GRANT OPTION on auth_agent",
					`GRANT INSERT ON auth_agent TO ${r} WITH GRANT OPTION`,
					`REVOKE GRANT OPTION FOR INSERT ON auth_agent FROM ${r}`,
				],
				[
					"REFERENCES (role) on auth_agent_role",
					`GRANT REFERENCES (role) ON auth_agent_role TO ${r}`,
					`REVOKE REFERENCES (role) ON auth_agent_role FROM ${r}`,
				],
				[
					"SELECT (role) WITH GRANT OPTION on auth_agent_role",
					`GRANT SELECT (role) ON auth_agent_role TO ${r} WITH GRANT OPTION`,
					`REVOKE GRANT OPTION FOR SELECT (role) ON auth_agent_role FROM ${r}`,
				],
				[
					"INSERT WITH GRANT OPTION on auth_agent_role",
					`GRANT INSERT ON auth_agent_role TO ${r} WITH GRANT OPTION`,
					`REVOKE GRANT OPTION FOR INSERT ON auth_agent_role FROM ${r}`,
				],
				[
					"the final-disable trigger switched off",
					"ALTER TABLE auth_agent DISABLE TRIGGER auth_agent_final",
					"ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final",
				],
				[
					"the paired-metadata constraint missing",
					"ALTER TABLE auth_agent DROP CONSTRAINT auth_agent_disabled_paired",
					"",
				],
			] as const) {
				await owner.unsafe(change);
				try {
					assert.match(
						await readiness(runtime),
						/agent privileges/,
						`readiness refuses ${label}`,
					);
				} finally {
					// The owner migration restores what it owns.
					if (undo) await owner.unsafe(undo);
					else await migrate();
				}
				assert.equal(
					await readiness(runtime),
					"ready",
					`ready again after restoring ${label}`,
				);
			}
			// Startup goes through the same gate.
			await owner.unsafe(
				"ALTER TABLE auth_agent DISABLE TRIGGER auth_agent_final",
			);
			try {
				const outcome = await build().then(
					async (app) => {
						await app.dispose();
						return "started";
					},
					(e: Error) => e.message,
				);
				assert.match(
					outcome,
					/agent privileges/,
					"startup refuses a database whose agent disable is not final",
				);
			} finally {
				await owner.unsafe(
					"ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final",
				);
			}
			// Idempotent on this database: the same grants, one of each guard.
			const granted = await agentGrants(owner);
			await migrate();
			assert.deepEqual(
				await agentGrants(owner),
				granted,
				"a re-run migration changes no agent grant",
			);
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM pg_constraint
					WHERE conrelid='auth_agent'::regclass AND conname='auth_agent_disabled_paired'`),
				1,
				"one paired-metadata constraint",
			);
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM pg_trigger
					WHERE tgrelid='auth_agent'::regclass AND tgname='auth_agent_final'`),
				1,
				"one final-disable trigger",
			);
		},
		30_000,
	);

	await scenario(
		"agent-schema-upgrades-a-554-database-in-place",
		async () => {
			const name = `agent_upgrade_${crypto.randomUUID().replaceAll("-", "")}`;
			const at = (dsn: string) => {
				const url = new URL(dsn);
				url.pathname = `/${name}`;
				return url.toString();
			};
			await owner.unsafe(`CREATE DATABASE ${name}`);
			const owner2 = postgres(at(ownerDsn), { max: 2, onnotice: () => {} });
			const runtime2 = postgres(at(runtimeDsn), { max: 2, onnotice: () => {} });
			const pool2 = new Pool({ connectionString: at(ownerDsn), max: 2 });
			// The forced drop below can reach a connection still closing.
			pool2.on("error", () => {});
			try {
				// The table and runtime grants exactly as #554 shipped them.
				await owner2.unsafe(`
					CREATE TABLE auth_agent(id text PRIMARY KEY CHECK (id ~ '^agent_[0-9a-f]{32}$'), org_id text NOT NULL, name text NOT NULL, status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')), created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), disabled_by text, disabled_at timestamptz, CHECK ((status = 'disabled') = (disabled_by IS NOT NULL AND disabled_at IS NOT NULL)), UNIQUE (org_id, name));
					GRANT USAGE ON SCHEMA public TO "${roleName}";
					GRANT SELECT, INSERT ON auth_agent TO "${roleName}";
					GRANT UPDATE (status, disabled_by, disabled_at) ON auth_agent TO "${roleName}";`);
				const kept = `agent_${"a".repeat(32)}`;
				const gone = `agent_${"b".repeat(32)}`;
				const split = `agent_${"c".repeat(32)}`;
				await runtime2`
					INSERT INTO auth_agent(id, org_id, name, created_by)
					VALUES (${kept}, 'acme', 'kept', 'owner-user'), (${gone}, 'acme', 'gone', 'owner-user'), (${split}, 'acme', 'split', 'owner-user')`;
				await runtime2`
					UPDATE auth_agent SET status='disabled', disabled_by='owner-user', disabled_at=clock_timestamp()
					WHERE id=${gone}`;
				// #554 let the runtime role set one disable field on an active agent.
				await runtime2`UPDATE auth_agent SET disabled_by='mallory' WHERE id=${split}`;
				const upgrade = () =>
					migrateAuth({
						origin,
						secret,
						database: pool2,
						sql: owner2,
						runtimeRole: roleName,
					});
				assert.equal(
					await sqlState(upgrade),
					"23514",
					"the upgrade refuses an agent with split disable metadata",
				);
				assert.equal(
					await rows(
						owner2`SELECT count(*)::int AS n FROM pg_class WHERE relname IN ('auth_agent_role', 'auth_app')`,
					),
					0,
					"a refused upgrade leaves no part of the schema",
				);
				// The operator repairs the row; the upgrade then lands, and again.
				await owner2`UPDATE auth_agent SET disabled_by=NULL WHERE id=${split}`;
				await upgrade();
				await replicationGuard(runtime2, gone);
				const granted = await agentGrants(owner2);
				await upgrade();
				assert.deepEqual(
					await agentGrants(owner2),
					granted,
					"a second upgrade changes no agent grant",
				);
				assert.equal(
					await rows(owner2`
						SELECT count(*)::int AS n FROM pg_constraint
						WHERE conrelid='auth_agent'::regclass AND conname='auth_agent_disabled_paired'`),
					1,
					"one paired-metadata constraint after two upgrades",
				);
				assert.equal(
					await rows(owner2`
						SELECT count(*)::int AS n FROM pg_trigger
						WHERE tgrelid='auth_agent'::regclass AND tgname='auth_agent_final'`),
					1,
					"one final-disable trigger after two upgrades",
				);
				assert.equal(
					await readiness(runtime2),
					"ready",
					"the upgraded database is ready",
				);
				assert.equal(
					await sqlState(
						() =>
							runtime2`UPDATE auth_agent SET status='active', disabled_by=NULL, disabled_at=NULL WHERE id=${gone}`,
					),
					"23001",
					"runtime role cannot reactivate an agent disabled before the upgrade",
				);
				assert.equal(
					await sqlState(
						() =>
							runtime2`UPDATE auth_agent SET disabled_by='mallory' WHERE id=${kept}`,
					),
					"23514",
					"runtime role cannot split disable metadata after the upgrade",
				);
				assert.deepEqual(
					(await owner2`SELECT name, status FROM auth_agent ORDER BY name`).map(
						(r) => `${r.name}:${r.status}`,
					),
					["gone:disabled", "kept:active", "split:active"],
					"the upgrade keeps every agent",
				);
			} finally {
				await owner2.end();
				await runtime2.end();
				await pool2.end();
				await owner.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
			}
		},
		60_000,
	);
	assert.deepEqual(failures, [], "agent role cases");
	console.log("PASS agent-roles-resolution-and-final-disable");

	// Disposable store only. Neither the issuer migration nor its HTTP router
	// knows about the assignment ledger.
	for (const action of ["issue", "consume", "revoke"]) {
		await expect(await call("POST", `/v1/run-grants/${action}`), 404);
	}
	assert.equal(
		(await owner`SELECT to_regclass('fixture_run') AS ledger`)[0].ledger,
		null,
	);
	await owner.unsafe(`
		CREATE TABLE fixture_pair(source text, target text, PRIMARY KEY(source,target));
		CREATE TABLE fixture_run(
			assignment uuid PRIMARY KEY DEFAULT gen_random_uuid(),
			sponsor text NOT NULL, agent text NOT NULL REFERENCES auth_agent(id), org text NOT NULL,
			run uuid NOT NULL, attempt int NOT NULL CHECK(attempt>0), runtime uuid NOT NULL,
			public_key text NOT NULL UNIQUE, lease timestamptz NOT NULL, UNIQUE(run,attempt),
			source text NOT NULL, source_aud text NOT NULL, target text NOT NULL, target_aud text NOT NULL,
			operation text NOT NULL CHECK(operation='gateway:mcp:status'),
			state text NOT NULL DEFAULT 'pending', locator uuid UNIQUE, sid text, expires timestamptz
		);
		CREATE FUNCTION fixture_transition() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF OLD.state='pending' AND NEW.state='issued' AND NEW.locator IS NOT NULL
				AND NEW.sid IS NOT NULL AND NEW.expires <= OLD.lease
				AND NEW.expires <= clock_timestamp()+interval '30 seconds'
				AND NEW.expires > clock_timestamp() THEN RETURN NEW; END IF;
			IF OLD.state IN ('pending','issued') AND (NEW.state='revoked' OR
				(OLD.state='issued' AND NEW.state='spent' AND OLD.expires>clock_timestamp()))
				AND (NEW.locator,NEW.sid,NEW.expires) IS NOT DISTINCT FROM (OLD.locator,OLD.sid,OLD.expires)
				THEN RETURN NEW; END IF;
			RAISE EXCEPTION 'illegal transition' USING ERRCODE='restrict_violation';
		END $$;
		CREATE TRIGGER fixture_transition BEFORE UPDATE ON fixture_run FOR EACH ROW EXECUTE FUNCTION fixture_transition();
		GRANT SELECT ON fixture_run, fixture_pair TO "${roleName}";
		GRANT UPDATE(state,locator,sid,expires) ON fixture_run TO "${roleName}";`);
	const harness = await apps.provisionApp("owner-user", "harness", {
		audience: "https://harness.test",
		redirects: [callback],
	});
	const source = await machine(harness);
	const target = await machine(gateway);
	const userToken = async (session: string) =>
		String(
			(await exchange(harness, await code(harness, session))).access_token,
		);
	const sponsor = await userToken(agentAlice);
	const ownerToken = await userToken(agentOwner);
	const delegate = "harness:gateway:delegate";
	const statusOp = "gateway:mcp:status";
	const wider = "gateway:llm:stream";
	await expect(
		await manifest(source, "harness", { permissions: [delegate] }, "*"),
		200,
	);
	await expect(
		await manifest(target, "gateway", { permissions: [statusOp, wider] }, "*"),
		200,
	);
	await expect(await decision(target, sponsor, "acme"), 401);
	assert.equal(
		(
			await authorize(harness, agentAlice, { resource: gateway.audience })
		).target.searchParams.get("error"),
		"invalid_target",
		"no resource bridge",
	);
	const bound = (list: string[]) => apps.setCeiling("owner-user", "acme", list);
	const policy = (role: string, list: string[]) =>
		apps.setRoleGrants("owner-user", "acme", role, list);
	await aliceRole("engineer");
	await bound([statusOp, delegate]);
	await policy("engineer", [statusOp, delegate, wider]);
	await policy("runner", [statusOp, wider]);
	const runner = await newAgent("acme", "one-shot");
	await apps.setAgentRoles("owner-user", "acme", runner, ["runner"]);
	const pair = () =>
		owner`INSERT INTO fixture_pair VALUES (${harness.client_id},${gateway.client_id})`;
	await pair();
	const assign = async (
		lease = new Date(Date.now() + 120_000),
		agent = runner,
	) => {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const key = publicKey.export({ format: "jwk" }).x as string;
		const [r] =
			await owner`INSERT INTO fixture_run(sponsor,agent,org,run,attempt,runtime,public_key,lease,source,source_aud,target,target_aud,operation)
		 VALUES ('alice',${agent},'acme',gen_random_uuid(),1,gen_random_uuid(),${key},${lease},${harness.client_id},${harness.audience},${gateway.client_id},${gateway.audience},${statusOp}) RETURNING *`;
		return { r, privateKey };
	};
	// A column grant alone would allow a terminal state to be undone.
	const { r: barrier } = await assign();
	await owner`UPDATE fixture_run SET state='revoked' WHERE assignment=${barrier.assignment}`;
	assert.equal(
		await sqlState(
			() =>
				runtime`UPDATE fixture_run SET state='pending' WHERE assignment=${barrier.assignment}`,
		),
		"23001",
		"runtime cannot reopen revoked assignment",
	);
	const runGrant = (db = runtime, afterEligibility?: () => Promise<void>) =>
		fixtureRunGrants(db, apps, bootstrap.verifyAccessToken, {
			fixture: true,
			origin,
			afterEligibility,
		});
	const act = runGrant();
	assert.throws(
		() =>
			fixtureRunGrants(runtime, apps, bootstrap.verifyAccessToken, {
				fixture: false as true,
				origin,
			}),
		/fixture_only/,
		"explicit opt-in",
	);
	type Input = Parameters<typeof act>[0];
	const issue = (id: string, user = sponsor, machine = source): Input => ({
		action: "issue",
		id,
		machine,
		user,
	});
	const revoke = (id: string, token: string): Input => ({
		action: "revoke",
		id,
		token,
	});
	const outcome = async (input: Input, check = act) =>
		check(input).then(
			() => "allow",
			(e: unknown) => (e instanceof Refused ? e.reason : "error"),
		);
	const denied = async (input: Input, reason: string, label: string) => {
		const count = () =>
			rows(
				owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind='run.deny' AND detail->>'reason'=${reason}`,
			);
		const n = await count();
		assert.equal(await outcome(input), reason, label);
		assert.equal(await count(), n + 1, `denial durable: ${label}`);
	};
	const mint = async (token: string, edit: Record<string, unknown>) => {
		const signer = live().auth.api as unknown as {
			signJWT(args: {
				body: { payload: Record<string, unknown> };
				headers: Headers;
			}): Promise<{ token: string }>;
		};
		return (
			await signer.signJWT({
				body: { payload: { ...(await claims(token)), ...edit } },
				headers: new Headers(),
			})
		).token;
	};
	const prepare = async (assignment = assign(), user = sponsor) => {
		const { r, privateKey } = await assignment;
		const { id, expires } = await act(issue(r.assignment, user));
		const proof = (
			override: Record<string, string | number> = {},
			key = privateKey,
		) => {
			const a: Record<string, unknown> = { ...r, locator: id, ...override };
			return sign(
				null,
				Buffer.from(
					JSON.stringify([
						"fixture/status/v1",
						a.locator,
						a.assignment,
						a.run,
						a.attempt,
						a.runtime,
						a.agent,
						a.org,
						a.sponsor,
						a.target,
						a.target_aud,
						a.operation,
					]),
				),
				key,
			).toString("base64url");
		};
		const use = {
			action: "consume" as const,
			id,
			machine: target,
			operation: statusOp,
			proof: proof(),
		};
		return { r, proof, use, expires };
	};
	await scenario("run-bindings", async () => {
		const { r } = await assign();
		const bob = await userToken(agentBob);
		const injected = {
			...issue(r.assignment),
			run: crypto.randomUUID(),
			public_key: "self-asserted",
		};
		await denied(injected, "command", "client cannot supply run or key");
		await denied(
			issue(
				r.assignment,
				await mint(sponsor, { aud: [harness.audience, gateway.audience] }),
			),
			"binding",
			"no second audience",
		);
		await denied(
			issue(
				r.assignment,
				await mint(sponsor, { aud: `${origin}/api/auth/oauth2/userinfo` }),
			),
			"binding",
			"userinfo alone",
		);
		await denied(
			issue(crypto.randomUUID()),
			"unknown",
			"no invented assignment",
		);
		await denied(
			issue(r.assignment, bob),
			"sponsor",
			"no sponsor substitution",
		);
		await denied(issue(r.assignment, source), "user", "machine is not sponsor");
		await denied(
			issue(r.assignment, sponsor, sponsor),
			"machine",
			"user is not harness",
		);
		await denied(issue(r.assignment, "opaque"), "token", "signature required");
		await denied(
			issue(
				r.assignment,
				await mint(sponsor, { sid: (await claims(bob)).sid }),
			),
			"session",
			"session ownership",
		);
		await denied(
			issue(r.assignment, await mint(sponsor, { sid: undefined })),
			"user",
			"session claim",
		);
		await denied(
			issue(r.assignment, await mint(sponsor, { scope: "apps:register" })),
			"user",
			"user scope",
		);
		const { use } = await prepare();
		for (const [side, token] of [
			["harness", source],
			["user", sponsor],
			["target", target],
		] as const) {
			const request = (t: string) =>
				side === "target"
					? { ...use, machine: t }
					: side === "user"
						? issue(r.assignment, t)
						: issue(r.assignment, sponsor, t);
			for (const key of ["azp", "client_id", "aud"]) {
				await denied(
					request(await mint(token, { [key]: "other" })),
					"binding",
					`${side} ${key}`,
				);
			}
			if (side !== "user")
				for (const [k, v] of Object.entries({
					scope: "openid",
					sid: "x",
					sub: "alice",
				}))
					await denied(
						request(await mint(token, { [k]: v })),
						"machine",
						`${side} ${k}`,
					);
		}
		await denied({ ...use, machine: source }, "binding", "no source as target");
		await denied(revoke(use.id, bob), "revoker", "not owner");
		await denied(revoke(use.id, target), "binding", "not harness");
		await act(
			issue(r.assignment, await mint(sponsor, {}), await mint(source, {})),
		);
		await act({ ...use, machine: await mint(target, {}) });
	});
	await scenario("run-possession-cap-and-restart", async () => {
		const { r, use, proof, expires } = await prepare();
		assert.ok(+expires <= Date.now() + 30_000, "short maximum");
		await denied({ ...use, proof: "" }, "proof", "locator alone");
		await denied(
			{ ...use, proof: proof({}, (await assign()).privateKey) },
			"proof",
			"wrong key",
		);
		for (const field of [
			"locator",
			"assignment",
			"run",
			"attempt",
			"runtime",
			"agent",
			"org",
			"sponsor",
			"target",
			"target_aud",
			"operation",
		]) {
			await denied(
				{
					...use,
					proof: proof({ [field]: field === "attempt" ? 2 : "other" }),
				},
				"proof",
				`proof ${field}`,
			);
		}
		await bound([statusOp, wider, delegate]);
		await denied(
			{ ...use, operation: wider },
			"operation",
			"rights expansion cannot widen cap",
		);
		await act(use);
		const child = Bun.spawn(
			[process.execPath, "--no-env-file", import.meta.path, "--replay"],
			{
				env: { SPIKE_OWNER_DSN: "unused", SPIKE_RUNTIME_DSN: runtimeDsn },
				stdin: new Blob([JSON.stringify(use)]),
				stdout: "pipe",
				stderr: "ignore",
				timeout: 5000,
			},
		);
		assert.equal(await child.exited, 0, "replay worker");
		assert.equal(
			(await new Response(child.stdout).text()).trim(),
			"terminal",
			"replay after restart",
		);
		await denied(issue(r.assignment), "terminal", "lost reply cannot reissue");
		await denied(revoke(use.id, source), "terminal", "spent stays spent");
		assert.equal(
			await sqlState(
				() =>
					runtime`UPDATE fixture_run SET state='issued' WHERE locator=${use.id}`,
			),
			"23001",
			"spent final SQL",
		);
		const audit =
			await owner`SELECT actor,subject,kind,detail FROM auth_audit WHERE detail->>'assignment'=${r.assignment} ORDER BY id`;
		const changes = audit.filter((x) => x.kind !== "run.deny");
		assert.deepEqual(
			changes.map((x) => [
				x.actor,
				x.subject,
				x.kind,
				x.detail.run,
				x.detail.locator,
			]),
			[
				[
					`client:${harness.client_id}`,
					"user:alice",
					"run.issue",
					r.run,
					use.id,
				],
				[`agent:${runner}`, "user:alice", "run.consume", r.run, use.id],
			],
			"one attributed issue and use",
		);
		assert.ok(
			![source, target, sponsor, use.proof].some((x) =>
				JSON.stringify(audit).includes(x),
			),
			"no secrets in audit",
		);
	});
	await scenario("run-live-authority", async () => {
		const { use } = await prepare();
		const { r } = await assign();
		const both = async (reason: string, label: string) => {
			await denied(issue(r.assignment), reason, `issue ${label}`);
			await denied(use, reason, `consume ${label}`);
		};
		await aliceRole("viewer");
		await both("delegate", "membership role lost");
		await aliceRole("engineer");
		await owner`DELETE FROM fixture_pair`;
		await both("pair", "no pair");
		await pair();
		await policy("engineer", [statusOp]);
		await both("delegate", "no delegation");
		await policy("engineer", [delegate]);
		await both("human", "no sponsor grant");
		await policy("engineer", [delegate, statusOp]);
		await policy("runner", []);
		await both("agent", "no agent grant");
		await policy("runner", [statusOp]);
		await apps.setAgentRoles("owner-user", "acme", runner, []);
		await both("agent", "no roles");
		await apps.setAgentRoles("owner-user", "acme", runner, ["runner"]);
		await owner`UPDATE "user" SET banned=true WHERE id='alice'`;
		await both("session", "ban");
		await owner`UPDATE "user" SET banned=false WHERE id='alice'`;
		await bound([delegate]);
		await both("human", "ceiling");
		await bound([delegate, statusOp]);
		await owner`DELETE FROM auth_permission WHERE permission=${statusOp}`;
		await both("human", "catalog");
		await owner`INSERT INTO auth_permission VALUES ('gateway',${statusOp})`;
		await owner`UPDATE "oauthClient" SET disabled=true WHERE "clientId"=${gateway.client_id}`;
		try {
			await both("registration", "disabled client");
			await act(revoke(use.id, ownerToken));
		} finally {
			await owner`UPDATE "oauthClient" SET disabled=false WHERE "clientId"=${gateway.client_id}`;
		}
		await denied(use, "terminal", "owner can revoke while target offline");
		const gone = await userToken(await cookie("alice"));
		const ended = await prepare(assign(), gone);
		await owner`DELETE FROM session WHERE id=${String((await claims(gone)).sid)}`;
		await denied(ended.use, "session", "session ended");
		const other = await newAgent("beta", "wrong-org");
		await apps.setAgentRoles("owner-user", "beta", other, ["runner"]);
		await denied(
			issue((await assign(undefined, other)).r.assignment),
			"unknown_agent",
			"org bound",
		);
	});
	await scenario("run-deadlines", async () => {
		const short = Math.floor(Date.now() / 1000) + 6;
		const jwt = await prepare(assign(), await mint(sponsor, { exp: short }));
		assert.equal(+jwt.expires, short * 1000, "token bound");
		const sessionUser = await userToken(await cookie("alice"));
		await owner`UPDATE session SET "expiresAt"=${new Date(short * 1000)} WHERE id=${String((await claims(sessionUser)).sid)}`;
		assert.equal(
			+(await prepare(assign(), sessionUser)).expires,
			short * 1000,
			"session bound",
		);
		const lease = new Date(Date.now() + 1400);
		const { use, expires } = await prepare(assign(lease));
		assert.equal(+expires, +lease, "lease bound");
		let wait: Promise<string> | undefined;
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM fixture_run WHERE locator=${use.id} FOR UPDATE`;
			wait = outcome(use);
			assert.equal(await lockWaiters(1), 1, "waiting past lease");
			await Bun.sleep(Math.max(0, +lease - Date.now() + 50));
		});
		assert.equal(await wait, "expired", "expired behind lock");
		await denied(
			issue((await assign(new Date(0))).r.assignment),
			"expired",
			"expired lease",
		);
	});
	await scenario("run-revokers-and-races", async () => {
		for (const [token, actor] of [
			[sponsor, "user:alice"],
			[source, `client:${harness.client_id}`],
			[ownerToken, "user:owner-user"],
		]) {
			const { use } = await prepare();
			await act(revoke(use.id, token));
			await denied(use, "terminal", "revoked");
			assert.equal(
				(
					await owner`SELECT actor FROM auth_audit WHERE kind='run.revoke' AND detail->>'locator'=${use.id}`
				)[0]?.actor,
				actor,
				"revoker attribution",
			);
		}
		const race = async (
			assignment: string,
			a: Input,
			b: Input,
			label: string,
		) => {
			const pending: Promise<string>[] = [];
			await owner.begin(async (tx) => {
				await tx`SELECT 1 FROM fixture_run WHERE assignment=${assignment} FOR UPDATE`;
				for (const input of [a, b]) {
					pending.push(outcome(input));
					assert.equal(
						await lockWaiters(pending.length),
						pending.length,
						"witness queued contenders",
					);
				}
			});
			assert.deepEqual(
				await Promise.all(pending),
				["allow", "conflict"],
				label,
			);
		};
		const pendingRun = await assign();
		await race(
			pendingRun.r.assignment,
			revoke(pendingRun.r.assignment, source),
			issue(pendingRun.r.assignment),
			"cancel before issue",
		);
		await denied(issue(pendingRun.r.assignment), "terminal", "cancel durable");
		const { r } = await assign();
		await race(
			r.assignment,
			issue(r.assignment),
			issue(r.assignment),
			"one issue",
		);
		await denied(issue(r.assignment), "terminal", "retry one grant");
		for (const order of ["use-use", "use-revoke", "revoke-use"]) {
			const { use, r } = await prepare();
			const cancel = revoke(use.id, source);
			await race(
				r.assignment,
				order.startsWith("use") ? use : cancel,
				order.endsWith("use") ? use : cancel,
				order,
			);
			await denied(use, "terminal", "no second use");
		}
	});
	await scenario("run-rollback-and-acls", async () => {
		for (const sql of [
			"DELETE FROM fixture_run",
			"TRUNCATE fixture_run",
			"UPDATE fixture_run SET public_key='x'",
			"INSERT INTO fixture_run DEFAULT VALUES",
			"DELETE FROM fixture_pair",
		]) {
			assert.equal(await sqlState(() => runtime.unsafe(sql)), "42501", sql);
		}
		const { r } = await assign();
		const { use } = await prepare();
		assert.equal(
			await sqlState(
				() =>
					runtime`UPDATE fixture_run SET expires=now()+interval '1 hour' WHERE locator=${use.id}`,
			),
			"23001",
			"no extension",
		);
		for (const input of [issue(r.assignment), use, revoke(use.id, source)]) {
			await owner`ALTER TABLE auth_audit ADD CONSTRAINT fixture_fault CHECK(kind<>${owner.unsafe(`'run.${input.action}'`)}) NOT VALID`;
			try {
				await denied(input, "unavailable", `audit failure ${input.action}`);
			} finally {
				await owner`ALTER TABLE auth_audit DROP CONSTRAINT fixture_fault`;
			}
		}
		await act(issue(r.assignment));
		await act(use);
	});
	await scenario("run-snapshot", async () => {
		const { use } = await prepare(); // Neither snapshot grants this operation.
		const { r } = await assign();
		for (const input of [issue(r.assignment), use]) {
			await bound([delegate]);
			let fired = false;
			const check = runGrant(runtime, async () => {
				fired = true;
				await owner`UPDATE "user" SET banned=true WHERE id='alice'`;
				await bound([delegate, statusOp]);
			});
			try {
				assert.equal(
					await outcome(input, check),
					"human",
					`never authorized ${input.action}`,
				);
				assert.ok(fired, "eligibility seam");
			} finally {
				await owner`UPDATE "user" SET banned=false WHERE id='alice'`;
			}
		}
		await policy("runner", []);
		const raced = runGrant(runtime, async () => {
			await apps.disableAgent("owner-user", "acme", runner);
			await policy("runner", [statusOp]);
		});
		assert.equal(
			await outcome(use, raced),
			"agent",
			"disable before widening agent rights",
		);
		await denied(use, "agent_disabled", "disable after issue");
		await denied(issue(r.assignment), "agent_disabled", "disable before issue");
	});
	assert.deepEqual(failures, [], "run grant cases");
} finally {
	await started?.dispose();
	await owner.end();
	await runtime.end();
	await ownerPool.end();
}
