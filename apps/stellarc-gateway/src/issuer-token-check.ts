import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { getMigrations } from "better-auth/db/migration";
import { SignJWT } from "jose";
import { Pool } from "pg";
import postgres from "postgres";
import { z } from "zod";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { authApps } from "../../stellarc-auth/src/apps";
import {
	hashClientSecret,
	stellarcIssuer,
} from "../../stellarc-auth/src/issuer";
import { stellarcAuthApp } from "../../stellarc-auth/src/main";
import { migrateAuth } from "../../stellarc-auth/src/migrate";
import { gatewayApp } from "./main";

// Disposable PostgreSQL only, both apps in one fixture process, each against
// its OWN database in the same cluster (their Better Auth tables share names).
// The issuer is reached only through the injected in-process fetch; nothing
// here reaches a live IdP, a deploy or a shared credential.
const authOrigin = "https://auth.invalid";
const gatewayOrigin = "https://gateway.invalid";
const oidcIssuer = "https://issuer.invalid";
const authSecret =
	"issuer-fixture-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
const callback = "https://gateway.test/callback";
const audience = "https://gateway.test";
const messagesEndpoint = "https://provider.invalid/v1/messages";
const messagesAlias = "opus";
const upstreamMessagesModel = "claude-opus-5-5";
const messagesSecret = "messages-upstream-fixture-secret";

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
const withDatabase = (dsn: string, database: string) => {
	const url = new URL(dsn);
	url.pathname = `/${database}`;
	return url.toString();
};
const authRuntimeDsn = withDatabase(runtimeDsn, "stellarc_auth");
const owner = postgres(ownerDsn, { max: 2, onnotice: () => {} });

await owner.unsafe(
	`CREATE ROLE "${roleName}" LOGIN PASSWORD '${rolePassword.replaceAll("'", "''")}'`,
);
await owner.unsafe("CREATE DATABASE stellarc_auth");
const ownerAuth = postgres(withDatabase(ownerDsn, "stellarc_auth"), {
	max: 2,
	onnotice: () => {},
});
const ownerAuthPool = new Pool({
	connectionString: withDatabase(ownerDsn, "stellarc_auth"),
	max: 2,
});

// ---- Issuer bootstrap (the issuer-check pattern) ----
const fixture = {
	id: "issuer-token-check-fixture",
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

await migrateAuth({
	origin: authOrigin,
	secret: authSecret,
	database: ownerAuthPool,
	sql: ownerAuth,
	runtimeRole: roleName,
});
const bootstrap = stellarcIssuer({
	origin: authOrigin,
	secret: authSecret,
	database: ownerAuthPool,
	resources: [],
	isPlatformOwner: async () => false,
	effectivePermissions: async () => [],
	plugins: [fixture],
});
type Issuer = ReturnType<typeof stellarcIssuer>;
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
await create(bootstrap, "member", {
	organizationId: "acme",
	userId: "alice",
	role: "engineer",
	createdAt: now,
});
const ownerApps = authApps(ownerAuth, {
	issuerOrigin: authOrigin,
	hashSecret: (v) => Promise.resolve(hashClientSecret(authSecret, v)),
});
await ownerApps.pinPlatformOrg("platform-org");
await migrateAuth({
	origin: authOrigin,
	secret: authSecret,
	database: ownerAuthPool,
	sql: ownerAuth,
	runtimeRole: roleName,
	platformOrg: "platform-org",
});

type AuthApp = Awaited<ReturnType<typeof stellarcAuthApp>>;
let authStarted: AuthApp | undefined;
const live = () => {
	if (!authStarted) throw new Error("issuer not started");
	return authStarted;
};
const authEnv = {
	STELLARC_AUTH_ORIGIN: authOrigin,
	STELLARC_AUTH_SECRET: authSecret,
	STELLARC_AUTH_DATABASE_URL: authRuntimeDsn,
};
authStarted = await stellarcAuthApp(authEnv, { plugins: [fixture] });

type Call = { body?: unknown; headers?: Record<string, string> };
async function authCall(method: string, path: string, init: Call = {}) {
	const headers = new Headers(init.headers);
	let body: string | undefined;
	if (typeof init.body === "string") body = init.body;
	else if (init.body !== undefined) {
		headers.set("content-type", "application/json");
		body = JSON.stringify(init.body);
	}
	return live().handler(
		new Request(`${authOrigin}${path}`, { method, headers, body }),
	);
}
async function expect(r: Response, status: number) {
	if (r.status !== status)
		throw new assert.AssertionError({
			message: `${r.status} (expected ${status}) ${await r.text()}`,
			expected: status,
			actual: r.status,
		});
	return r;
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
type Client = {
	app: string;
	audience: string;
	client_id: string;
	client_secret: string;
};
const basic = (client: Client) =>
	`Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`;
const form = (params: Record<string, string>) =>
	new URLSearchParams(params).toString();
async function token(
	client: Client,
	params: Record<string, string>,
	status = 200,
) {
	const r = await authCall("POST", "/api/auth/oauth2/token", {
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
async function provision(body: unknown) {
	const ownerCookie = await cookie("owner-user");
	return authCall("POST", "/v1/apps", {
		headers: { cookie: ownerCookie, origin: authOrigin },
		body,
	});
}
async function authorize(
	client: Client,
	session: string,
	options: { resource?: string | null } = {},
) {
	const verifier = randomBytes(32).toString("base64url");
	const url = new URL("/api/auth/oauth2/authorize", authOrigin);
	const query: Record<string, string> = {
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: callback,
		scope: "openid",
		state: "fixture-state",
		nonce: randomBytes(12).toString("hex"),
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
	};
	const resource =
		options.resource === undefined ? client.audience : options.resource;
	if (resource) query.resource = resource;
	url.search = new URLSearchParams(query).toString();
	const r = await authCall("GET", `${url.pathname}${url.search}`, {
		headers: { cookie: session },
	});
	await expect(r, 302);
	const location = r.headers.get("location");
	assert.ok(location, "authorize must redirect");
	return { verifier, target: new URL(location, authOrigin) };
}
async function userToken(
	client: Client,
	userId: string,
	options: { resource?: string | null } = {},
) {
	const session = await cookie(userId);
	const a = await authorize(client, session, options);
	const codeValue = a.target.searchParams.get("code");
	assert.ok(codeValue, "authorization code");
	const params: Record<string, string> = {
		grant_type: "authorization_code",
		code: codeValue,
		code_verifier: a.verifier,
		redirect_uri: callback,
	};
	const resource =
		options.resource === undefined ? client.audience : options.resource;
	if (resource) params.resource = resource;
	const t = await token(client, params);
	assert.equal(typeof t.access_token, "string");
	return t.access_token as string;
}

// Provision the gateway app, register its manifest, ceiling and role grants.
const provisioned = await provision({
	app: "gateway",
	audience,
	redirects: [callback],
});
await expect(provisioned, 201);
const gateway = (await provisioned.json()) as Client;
const gatewayMachine = await machine(gateway);
const registered = await authCall("PUT", "/v1/apps/gateway/manifest", {
	headers: { authorization: `Bearer ${gatewayMachine}`, "if-match": '"0"' },
	body: { permissions: ["gateway:llm:stream", "gateway:mcp:status"] },
});
await expect(registered, 200);
const apps = live().apps;
await apps.setCeiling("owner-user", "acme", [
	"gateway:llm:stream",
	"gateway:mcp:status",
]);
await apps.setRoleGrants("owner-user", "acme", "engineer", [
	"gateway:llm:stream",
	"gateway:mcp:status",
]);
console.log("PASS issuer-bootstrapped-gateway-provisioned-and-granted");

// ---- Gateway database and fixture, against the OTHER database ----
await owner.unsafe(gatewaySchema);
await bindIdentity(owner, oidcIssuer, "fixture", true);
const authConfig = {
	origin: gatewayOrigin,
	issuer: oidcIssuer,
	clientId: "fixture",
	clientSecret: "fixture",
	secret: "fixture-secret-long-enough-for-library-checks",
	database: new Pool({ connectionString: ownerDsn, max: 2 }),
	authorizationEndpoint: `${oidcIssuer}/authorize`,
	tokenEndpoint: `${oidcIssuer}/token`,
	jwksUri: `${oidcIssuer}/keys`,
	audit: gatewayStore(owner).securityEvent,
	approved: gatewayStore(owner).human,
};
await (
	await getMigrations(gatewayAuth(authConfig).auth.options)
).runMigrations();
await authConfig.database.end();
await gatewayStore(owner).bootstrap("operator", "acme-operator", "acme");
await owner.unsafe(`GRANT USAGE ON SCHEMA public TO "${roleName}"`);
await owner.unsafe(
	`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state TO "${roleName}"`,
);
await owner.unsafe(
	`GRANT SELECT ON gw_installation,gw_identity_binding TO "${roleName}"`,
);
await owner.unsafe(`GRANT SELECT,INSERT ON gw_audit TO "${roleName}"`);
await owner.unsafe(
	`GRANT SELECT,INSERT,UPDATE,DELETE ON "user",account,session,verification TO "${roleName}"`,
);
await owner`CREATE TABLE IF NOT EXISTS gw_model_share (
	id uuid PRIMARY KEY, org text NOT NULL,
	principal text NOT NULL REFERENCES gw_principal(id),
	connection text NOT NULL, expires_at timestamptz NOT NULL,
	remaining integer NOT NULL CHECK (remaining >= 0),
	revoked boolean NOT NULL DEFAULT false,
	issued_by text NOT NULL REFERENCES gw_principal(id)
)`;
await owner`CREATE UNIQUE INDEX IF NOT EXISTS gw_model_share_current
	ON gw_model_share(org,principal,connection) WHERE NOT revoked`;
await owner.unsafe(
	`GRANT SELECT,INSERT,UPDATE (remaining,revoked) ON gw_model_share TO "${roleName}"`,
);

const sink = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: () => Response.json({}),
});
const messagesWire = `event: message_start
data: {"type":"message_start","message":{"id":"msg_fixture","type":"message","role":"assistant","model":"${upstreamMessagesModel}","content":[],"stop_reason":null,"usage":{"input_tokens":3,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"fixture only"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}

event: message_stop
data: {"type":"message_stop"}

`;
const sse = (wire: string) =>
	new Response(wire, { headers: { "content-type": "text/event-stream" } });
type Send = { endpoint: string; bodyText: string };
const sends: Send[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = ((input, init) => {
	const endpoint = String(input);
	if (endpoint.startsWith(`http://127.0.0.1:${sink.port}/`))
		return originalFetch(input, init);
	if (endpoint !== messagesEndpoint) return originalFetch(input, init);
	sends.push({ endpoint, bodyText: String(init?.body ?? "{}") });
	return Promise.resolve(sse(messagesWire));
}) as typeof fetch;

// The issuer is injected in-process; a mutable flag simulates its outage and
// a mutable clock drives the expired-token case.
let issuerDown: "throw" | "500" | false = false;
const issuerFetch = (input: RequestInfo | URL, init?: RequestInit) => {
	if (issuerDown === "throw") return Promise.reject(new Error("issuer down"));
	if (issuerDown === "500")
		return Promise.resolve(new Response("down", { status: 500 }));
	return live().handler(new Request(input, init));
};
let verifyClock: Date | undefined;

const gatewayEnv = {
	GATEWAY_ORIGIN: gatewayOrigin,
	GATEWAY_OIDC_ISSUER: oidcIssuer,
	GATEWAY_OIDC_CLIENT: "fixture",
	GATEWAY_OIDC_SECRET: "fixture",
	GATEWAY_AUTH_SECRET: authConfig.secret,
	GATEWAY_OIDC_AUTHORIZE: `${oidcIssuer}/authorize`,
	GATEWAY_OIDC_TOKEN: `${oidcIssuer}/token`,
	GATEWAY_OIDC_JWKS: `${oidcIssuer}/keys`,
	GATEWAY_DATABASE_URL: runtimeDsn,
	OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
	GATEWAY_MESSAGES_PROVIDER_URL: messagesEndpoint,
	GATEWAY_MESSAGES_PROVIDER_MODEL: upstreamMessagesModel,
	GATEWAY_MESSAGES_MODEL_ALIAS: messagesAlias,
	GATEWAY_MESSAGES_PROVIDER_SECRET: messagesSecret,
	GATEWAY_ENABLE_LIVE: "approved",
	GATEWAY_MODEL_SHARE_CONNECTION: "acme-pool",
	GATEWAY_MODEL_SHARE_ORG: "acme",
	GATEWAY_STELLARC_AUTH_ORIGIN: authOrigin,
	GATEWAY_STELLARC_AUTH_AUDIENCE: audience,
	GATEWAY_STELLARC_AUTH_CLIENT_ID: gateway.client_id,
	GATEWAY_STELLARC_AUTH_CLIENT_SECRET: gateway.client_secret,
};

let app: Awaited<ReturnType<typeof gatewayApp>> | undefined;
try {
	// Optional configuration is all-or-nothing.
	for (const missing of [
		"GATEWAY_STELLARC_AUTH_ORIGIN",
		"GATEWAY_STELLARC_AUTH_AUDIENCE",
		"GATEWAY_STELLARC_AUTH_CLIENT_ID",
		"GATEWAY_STELLARC_AUTH_CLIENT_SECRET",
	] as const) {
		const partial = { ...gatewayEnv } as Record<string, string | undefined>;
		delete partial[missing];
		await assert.rejects(gatewayApp(partial), {
			message: "Invalid stellarc-auth issuer configuration",
		});
	}
	await assert.rejects(
		gatewayApp({
			...gatewayEnv,
			GATEWAY_STELLARC_AUTH_ORIGIN: "http://auth.invalid",
		}),
		{ message: "Invalid stellarc-auth issuer configuration" },
	);
	await assert.rejects(
		gatewayApp({
			...gatewayEnv,
			GATEWAY_STELLARC_AUTH_CLIENT_SECRET: "bad\r\nsecret",
		}),
		{ message: "Invalid stellarc-auth issuer configuration" },
	);
	console.log("PASS issuer-config-partial-http-and-crlf-refused-at-startup");

	const gw = await gatewayApp(gatewayEnv, {
		issuerFetch,
		issuerDecisionTtlMs: 1000,
		issuerVerifyDate: () => verifyClock,
	});
	app = gw;
	assert.ok(gw.stellarcAuth, "issuer integration configured");
	const store = gatewayStore(owner);
	const agentId = await store.createAgent("operator", ["llm:stream"]);
	const agentKey = await store.issue("operator", agentId);
	const sharePolicy = gw.messagesModelShares;
	assert.ok(sharePolicy, "messages share policy configured");
	await sharePolicy.issue("operator", agentId, 300, 200);

	const aliceToken = await userToken(gateway, "alice");
	const payloadOf = (t: string) =>
		JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString());
	assert.deepEqual(
		(payloadOf(aliceToken).orgs as { id: string }[]).map((o) => o.id),
		["acme"],
	);

	type Headers2 = Record<string, string>;
	const messagesRequest = (
		credential: { bearer?: string; apiKey?: string },
		headers: Headers2 = {},
	) => {
		const h = new Headers(headers);
		if (credential.bearer)
			h.set("authorization", `Bearer ${credential.bearer}`);
		if (credential.apiKey) h.set("x-api-key", credential.apiKey);
		h.set("content-type", "application/json");
		return gw.handler(
			new Request(`${gatewayOrigin}/v1/messages`, {
				method: "POST",
				headers: h,
				body: JSON.stringify({
					model: messagesAlias,
					messages: [
						{ role: "user", content: [{ type: "text", text: "fixture only" }] },
					],
					max_tokens: 8,
					stream: true,
				}),
			}),
		);
	};
	const countSends = () => sends.length;
	const countRuns = async () =>
		(await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n;
	const countDenies = async () =>
		(
			await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind='call.deny'`
		)[0].n;

	// (a) A user token completes a streamed Messages request through the share.
	{
		const sentBefore = countSends();
		const response = await messagesRequest({ bearer: aliceToken });
		const text = await response.text();
		assert.equal(response.status, 200, text);
		assert.match(text, /event: message_stop/);
		assert.equal(countSends(), sentBefore + 1);
		const admits =
			await owner`SELECT actor FROM gw_audit WHERE kind='call.admit' AND actor LIKE 'sa_%'`;
		assert.equal(admits.length, 1, "exactly one issuer admit");
		assert.match(admits[0].actor, /^sa_[0-9a-f]{24}$/);
		const [p] =
			await owner`SELECT kind,org,subject,permissions FROM gw_principal WHERE id=${admits[0].actor}`;
		assert.equal(p.kind, "human");
		assert.equal(p.org, "acme");
		assert.equal(p.subject, "stellarc-auth:acme:alice");
		assert.deepEqual([...p.permissions].sort(), ["llm:stream", "mcp:status"]);
	}
	console.log("PASS issuer-token-streamed-messages-admit-sa-principal");

	// (b) The same token in x-api-key; mismatched Bearer/x-api-key is a 401.
	{
		const response = await messagesRequest({ apiKey: aliceToken });
		assert.equal(response.status, 200);
		assert.match(await response.text(), /event: message_stop/);
		const both = await messagesRequest({
			bearer: aliceToken,
			apiKey: aliceToken,
		});
		assert.equal(both.status, 200);
		await both.text();
		const deniesBefore = await countDenies();
		const sentBefore = countSends();
		const mismatched = await messagesRequest({
			bearer: aliceToken,
			apiKey: `${aliceToken.slice(0, -1)}${aliceToken.at(-1) === "A" ? "B" : "A"}`,
		});
		assert.equal(mismatched.status, 401);
		await mismatched.text();
		assert.equal(countSends(), sentBefore);
		assert.equal(await countDenies(), deniesBefore + 1);
	}
	console.log("PASS issuer-token-x-api-key-and-mismatched-dual-auth-401");

	// (c) /mcp status succeeds with the issuer token.
	{
		const rpc = {
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2025-11-25",
			"content-type": "application/json",
			authorization: `Bearer ${aliceToken}`,
		};
		const init = await gw.handler(
			new Request(`${gatewayOrigin}/mcp`, {
				method: "POST",
				headers: rpc,
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-11-25",
						capabilities: {},
						clientInfo: { name: "issuer-fixture", version: "1" },
					},
				}),
			}),
		);
		assert.equal(init.status, 200);
		const session = init.headers.get("mcp-session-id");
		assert.ok(session);
		await init.text();
		const called = await gw.handler(
			new Request(`${gatewayOrigin}/mcp`, {
				method: "POST",
				headers: { ...rpc, "mcp-session-id": session },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "stellarc_status", arguments: {} },
				}),
			}),
		);
		assert.equal(called.status, 200);
		assert.match(await called.text(), /LOCAL FIXTURE ONLY/);
	}
	console.log("PASS issuer-token-mcp-status-succeeds");

	// (k) Permission revocation lands on the next admission, with an audit row.
	{
		await apps.setCeiling("owner-user", "acme", ["gateway:llm:stream"]);
		gw.stellarcAuth?.resetCaches();
		const [before] =
			await owner`SELECT permissions FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
		assert.deepEqual([...before.permissions].sort(), [
			"llm:stream",
			"mcp:status",
		]);
		const response = await messagesRequest({ bearer: aliceToken });
		assert.equal(response.status, 200);
		await response.text();
		const [after] =
			await owner`SELECT permissions FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
		assert.deepEqual(after.permissions, ["llm:stream"]);
		const syncs =
			await owner`SELECT payload FROM gw_audit WHERE kind='principal.sync'`;
		assert.equal(syncs.length, 1, "one principal.sync audit row");
		assert.equal(syncs[0].payload.permissions, "llm:stream");
		await apps.setCeiling("owner-user", "acme", [
			"gateway:llm:stream",
			"gateway:mcp:status",
		]);
		gw.stellarcAuth?.resetCaches();
		const restored = await messagesRequest({ bearer: aliceToken });
		assert.equal(restored.status, 200);
		await restored.text();
		const [back] =
			await owner`SELECT permissions FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
		assert.deepEqual([...back.permissions].sort(), [
			"llm:stream",
			"mcp:status",
		]);
	}
	console.log(
		"PASS issuer-permission-revocation-rewrites-principal-with-audit",
	);

	// (d) The ceiling removed: the live decision grants nothing, so the call is
	// a 403 with no upstream send and no run; cache reset + regrant succeeds.
	{
		await apps.setCeiling("owner-user", "acme", []);
		gw.stellarcAuth?.resetCaches();
		const sentBefore = countSends();
		const runsBefore = await countRuns();
		const denied = await messagesRequest({ bearer: aliceToken });
		assert.equal(denied.status, 403);
		await denied.text();
		assert.equal(countSends(), sentBefore);
		assert.equal(await countRuns(), runsBefore);
		await apps.setCeiling("owner-user", "acme", [
			"gateway:llm:stream",
			"gateway:mcp:status",
		]);
		gw.stellarcAuth?.resetCaches();
		const granted = await messagesRequest({ bearer: aliceToken });
		assert.equal(granted.status, 200);
		await granted.text();
	}
	console.log("PASS issuer-ceiling-removal-live-decision-403-and-regrant");

	// (e) Session deleted: 403 even though the JWT has not expired.
	{
		const sid = payloadOf(aliceToken).sid as string;
		await ownerAuth`DELETE FROM session WHERE id=${sid}`;
		gw.stellarcAuth?.resetCaches();
		const sentBefore = countSends();
		const ended = await messagesRequest({ bearer: aliceToken });
		assert.equal(ended.status, 403);
		await ended.text();
		assert.equal(countSends(), sentBefore);
	}
	console.log("PASS issuer-deleted-session-403-despite-live-jwt");

	// (f) Refusal battery: each is a 401 with zero upstream sends.
	const refusals: [string, () => Promise<string> | string][] = [
		["machine-token-no-sid", () => machine(gateway)],
		[
			"tampered-signature",
			() => {
				const [h, p, s] = aliceToken.split(".");
				return `${h}.${p}.${s.at(0) === "A" ? "B" : "A"}${s.slice(1)}`;
			},
		],
		[
			"hs256-forgery",
			async () =>
				new SignJWT(payloadOf(aliceToken))
					.setProtectedHeader({ alg: "HS256" })
					.sign(new TextEncoder().encode("forgery-key")),
		],
		[
			"alg-none-forgery",
			() => {
				const [, p] = aliceToken.split(".");
				const header = Buffer.from(
					JSON.stringify({ alg: "none", typ: "JWT" }),
				).toString("base64url");
				return `${header}.${p}.x`;
			},
		],
	];
	// A token for another app's audience and client.
	const consoleProvision = await provision({
		app: "console",
		audience: "https://console.test",
		redirects: [callback],
	});
	await expect(consoleProvision, 201);
	const consoleClient = (await consoleProvision.json()) as Client;
	refusals.push([
		"other-app-audience-and-client",
		() => userToken(consoleClient, "alice"),
	]);
	// A resource-less opaque token.
	refusals.push([
		"resource-less-opaque-token",
		() => userToken(gateway, "alice", { resource: null }),
	]);
	for (const [name, mint] of refusals) {
		const bad = await mint();
		const sentBefore = countSends();
		const response = await messagesRequest({ bearer: bad });
		assert.equal(response.status, 401, name);
		await response.text();
		assert.equal(countSends(), sentBefore, name);
	}
	// An expired token: the verify clock is moved past the token's 5-minute life.
	verifyClock = new Date(Date.now() + 6 * 60_000);
	{
		const sentBefore = countSends();
		const response = await messagesRequest({ bearer: aliceToken });
		assert.equal(response.status, 401, "expired token");
		await response.text();
		assert.equal(countSends(), sentBefore);
	}
	verifyClock = undefined;
	console.log("PASS issuer-refusal-tokens-401-with-zero-upstream-sends");

	// (g) Two orgs: no header is org_required; a non-member header is refused.
	{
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
		await apps.setCeiling("owner-user", "beta", ["gateway:llm:stream"]);
		await apps.setRoleGrants("owner-user", "beta", "engineer", [
			"gateway:llm:stream",
		]);
		const twoOrgToken = await userToken(gateway, "alice");
		assert.equal(
			(payloadOf(twoOrgToken).orgs as { id: string }[]).length,
			2,
			"token snapshot carries both orgs",
		);
		const sentBefore = countSends();
		const noHeader = await messagesRequest({ bearer: twoOrgToken });
		assert.equal(noHeader.status, 403);
		assert.match(await noHeader.text(), /org_required/);
		const foreign = await messagesRequest(
			{ bearer: twoOrgToken },
			{ "x-stellarc-org": "platform-org" },
		);
		assert.equal(foreign.status, 403);
		await foreign.text();
		assert.equal(countSends(), sentBefore);
		const selected = await messagesRequest(
			{ bearer: twoOrgToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(selected.status, 200);
		await selected.text();
	}
	console.log("PASS issuer-org-selection-required-and-membership-enforced");

	// (h) Issuer outage: 503 issuer_unavailable, no stale-cache use past TTL,
	// and a static credential still works while the issuer is down.
	{
		// aliceToken's session was deleted in the sign-out case; mint a live one.
		const liveToken = await userToken(gateway, "alice");
		gw.stellarcAuth?.resetCaches();
		issuerDown = "throw";
		const outage = await messagesRequest(
			{ bearer: liveToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(outage.status, 503);
		assert.match(await outage.text(), /issuer_unavailable/);
		issuerDown = "500";
		const fiveHundred = await messagesRequest(
			{ bearer: liveToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(fiveHundred.status, 503);
		await fiveHundred.text();
		issuerDown = false;

		// Prime the decision cache with a good call, wait past the 1 s fixture
		// TTL, then take the issuer down: the expired cache entry must not serve.
		const primed = await messagesRequest(
			{ bearer: liveToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(primed.status, 200);
		await primed.text();
		await new Promise((resolve) => setTimeout(resolve, 1100));
		issuerDown = "throw";
		const stale = await messagesRequest(
			{ bearer: liveToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(stale.status, 503);
		await stale.text();

		const staticCall = await messagesRequest({ bearer: agentKey.raw });
		assert.equal(staticCall.status, 200, "static credential works in outage");
		await staticCall.text();
		issuerDown = false;
	}
	console.log("PASS issuer-outage-503-no-stale-cache-static-credential-works");

	// (i) gateway:manage granted by the issuer never yields manage.
	{
		// aliceToken's session was deleted in the sign-out case; mint a live one.
		const manageToken = await userToken(gateway, "alice");
		await ownerAuth`INSERT INTO auth_permission(app, permission) VALUES ('gateway', 'gateway:manage') ON CONFLICT DO NOTHING`;
		await ownerAuth`INSERT INTO auth_org_ceiling(org_id, permission) VALUES ('acme', 'gateway:manage') ON CONFLICT DO NOTHING`;
		await ownerAuth`INSERT INTO auth_role_grant(org_id, role, permission) VALUES ('acme', 'engineer', 'gateway:manage') ON CONFLICT DO NOTHING`;
		gw.stellarcAuth?.resetCaches();
		const response = await messagesRequest(
			{ bearer: manageToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(response.status, 200);
		await response.text();
		const [p] =
			await owner`SELECT permissions FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
		assert.ok(
			!(p.permissions as string[]).includes("manage"),
			"manage never reaches the principal",
		);
		await ownerAuth`DELETE FROM auth_permission WHERE app='gateway' AND permission='gateway:manage'`;
		await ownerAuth`DELETE FROM auth_org_ceiling WHERE org_id='acme' AND permission='gateway:manage'`;
		await ownerAuth`DELETE FROM auth_role_grant WHERE org_id='acme' AND permission='gateway:manage'`;
		gw.stellarcAuth?.resetCaches();
	}
	console.log("PASS issuer-granted-manage-never-reaches-principal");

	// (j) Unconfigured: a JWT bearer is just an invalid credential, as today.
	{
		const plainEnv = { ...gatewayEnv } as Record<string, string | undefined>;
		for (const key of [
			"GATEWAY_STELLARC_AUTH_ORIGIN",
			"GATEWAY_STELLARC_AUTH_AUDIENCE",
			"GATEWAY_STELLARC_AUTH_CLIENT_ID",
			"GATEWAY_STELLARC_AUTH_CLIENT_SECRET",
		])
			delete plainEnv[key];
		const plain = await gatewayApp(plainEnv);
		try {
			const deniesBefore = await countDenies();
			const sentBefore = countSends();
			const response = await plain.handler(
				new Request(`${gatewayOrigin}/v1/messages`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${aliceToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: messagesAlias,
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "fixture only" }],
							},
						],
						max_tokens: 8,
						stream: true,
					}),
				}),
			);
			assert.equal(response.status, 401);
			assert.match(await response.text(), /invalid_credential/);
			assert.equal(countSends(), sentBefore);
			assert.equal(await countDenies(), deniesBefore + 1);
			const staticOk = await plain.handler(
				new Request(`${gatewayOrigin}/v1/messages`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${agentKey.raw}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: messagesAlias,
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "fixture only" }],
							},
						],
						max_tokens: 8,
						stream: true,
					}),
				}),
			);
			assert.equal(staticOk.status, 200, "static credentials unchanged");
			await staticOk.text();
		} finally {
			await plain.dispose();
		}
	}
	console.log("PASS issuer-unconfigured-jwt-is-plain-invalid-credential");
} finally {
	globalThis.fetch = originalFetch;
	await app?.dispose();
	await authStarted?.dispose();
	sink.stop(true);
	await ownerAuthPool.end();
	await ownerAuth.end();
	await owner.end();
}
