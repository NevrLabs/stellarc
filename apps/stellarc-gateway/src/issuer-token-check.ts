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
	type Principal,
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

// The issuer is injected in-process. One mutable fault at a time stands in
// for outages and stalls, a rewriter edits the decision reply, and every call
// is counted and must refuse redirects. A mutable clock drives the
// expired-token case.
type Fault =
	| "down" // transport failure on every call
	| "500" // 500 on every call
	| "stall-jwks" // headers at once, then a body that never arrives
	| "stall-token"
	| "stall-decision"
	| "token-500"
	| "token-401"
	| "token-429"
	| "token-malformed"
	| "token-no-access-token"
	| "decision-401" // every decision refuses the gateway's machine token
	| "stale-machine"; // the first machine bearer seen is refused after that call
let issuerFault: Fault | false = false;
let rewriteDecision:
	| ((body: Record<string, unknown>) => Record<string, unknown>)
	| undefined;
let refusedMachine: string | undefined;
const issuerCalls = { jwks: 0, token: 0, decision: 0, unredirected: 0 };
const refuseMachine = () =>
	Response.json({ error: "invalid_client" }, { status: 401 });
// Like a real fetch, the body errors as soon as the request's signal aborts.
const stalled = (init?: RequestInit) => {
	const signal = init?.signal;
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				signal?.addEventListener(
					"abort",
					() => controller.error(signal.reason),
					{ once: true },
				);
			},
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
};
const issuerFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
	if (init?.redirect !== "error") issuerCalls.unredirected++;
	if (issuerFault === "down") throw new Error("issuer down");
	if (issuerFault === "500") return new Response("down", { status: 500 });
	const path = new URL(String(input)).pathname;
	if (path === "/api/auth/jwks") {
		issuerCalls.jwks++;
		if (issuerFault === "stall-jwks") return stalled(init);
	}
	if (path === "/api/auth/oauth2/token") {
		issuerCalls.token++;
		if (issuerFault === "stall-token") return stalled(init);
		if (issuerFault === "token-500")
			return new Response("down", { status: 500 });
		if (issuerFault === "token-401") return refuseMachine();
		if (issuerFault === "token-429") return new Response(null, { status: 429 });
		if (issuerFault === "token-malformed")
			return new Response("not json", { status: 200 });
		if (issuerFault === "token-no-access-token")
			return Response.json({}, { status: 200 });
	}
	let decision = false;
	if (path === "/v1/decisions/authorization") {
		issuerCalls.decision++;
		decision = true;
		const bearer = new Headers(init?.headers).get("authorization") ?? "";
		if (issuerFault === "decision-401") return refuseMachine();
		if (issuerFault === "stale-machine") {
			const known = refusedMachine !== undefined;
			refusedMachine ??= bearer;
			if (known && bearer === refusedMachine) return refuseMachine();
		}
		if (issuerFault === "stall-decision") return stalled(init);
	}
	const response = await live().handler(new Request(input, init));
	if (decision && rewriteDecision && response.ok)
		return Response.json(rewriteDecision(await response.json()), {
			status: response.status,
		});
	return response;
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
		via: typeof gw = gw,
		options: { signal?: AbortSignal } = {},
	) => {
		const h = new Headers(headers);
		if (credential.bearer)
			h.set("authorization", `Bearer ${credential.bearer}`);
		if (credential.apiKey) h.set("x-api-key", credential.apiKey);
		h.set("content-type", "application/json");
		return via.handler(
			new Request(`${gatewayOrigin}/v1/messages`, {
				method: "POST",
				headers: h,
				signal: options.signal,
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

	// ---- r2: the independent review's battery ----
	// One issuer fault and one rewriter at a time, and every refusal asserts
	// its reason, not only its status. A case is bounded so a stalled issuer
	// fails that case instead of the run.
	const acmeOrg = { "x-stellarc-org": "acme" };
	const platformOrg = { "x-stellarc-org": "platform-org" };
	const r2: string[] = [];
	const check = async (
		name: string,
		run: () => Promise<void>,
		boundMs = 8000,
	) => {
		let expire: () => void = () => undefined;
		const bound = new Promise<never>((_, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`case exceeded ${boundMs} ms`)),
				boundMs,
			);
			expire = () => clearTimeout(timer);
		});
		try {
			await Promise.race([run(), bound]);
			console.log(`PASS issuer-r2-${name}`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			r2.push(`${name}: ${message}`);
			console.log(`FAIL issuer-r2-${name}: ${message}`);
		} finally {
			expire();
			issuerFault = false;
			rewriteDecision = undefined;
		}
	};
	// One body read serves both assertions; the reason tells refusals apart.
	const refusal = async (
		response: Response,
		status: number,
		reason: string,
		name: string,
	) => {
		const text = await response.text();
		assert.equal(response.status, status, `${name}: ${text}`);
		const body = JSON.parse(text) as { error?: { message?: string } | string };
		assert.equal(
			typeof body.error === "object" ? body.error?.message : body.error,
			reason,
			name,
		);
	};
	const admitted = async (response: Response, name: string) => {
		const text = await response.text();
		assert.equal(response.status, 200, `${name}: ${text}`);
	};
	// Tokens signed with the issuer's own key through its own signer: one
	// changed claim is the only difference from a token the issuer issued.
	const liveClaims = payloadOf(await userToken(gateway, "alice")) as Record<
		string,
		unknown
	>;
	const mint = async (edit?: (claims: Record<string, unknown>) => void) => {
		const nowSeconds = Math.floor(Date.now() / 1000);
		const claims: Record<string, unknown> = {
			...liveClaims,
			iat: nowSeconds,
			exp: nowSeconds + 300,
			jti: randomBytes(16).toString("hex"),
		};
		edit?.(claims);
		const signer = live().auth.api as unknown as {
			signJWT(args: {
				body: { payload: Record<string, unknown> };
				headers: Headers;
			}): Promise<{ token: string }>;
		};
		return (
			await signer.signJWT({
				body: { payload: claims },
				headers: new Headers(),
			})
		).token;
	};

	await check("claim-isolation-401-with-zero-upstream-sends", async () => {
		// Control: the minting path alone is admitted, so each refusal below
		// is owed to its one changed claim.
		await admitted(
			await messagesRequest({ bearer: await mint() }, acmeOrg),
			"unchanged minted token",
		);
		const refusals: [string, (claims: Record<string, unknown>) => void][] = [
			[
				"foreign-iss",
				(claims) => {
					claims.iss = "https://evil.invalid";
				},
			],
			[
				"missing-jti",
				(claims) => {
					delete claims.jti;
				},
			],
			[
				"wrong-azp-with-correct-aud-and-client-id",
				(claims) => {
					claims.azp = "another-client";
				},
			],
			[
				"wrong-client-id-with-correct-azp",
				(claims) => {
					claims.client_id = "another-client";
				},
			],
			// The org header keeps org selection out of the picture: without
			// sid the refusal must still be 401, not the collateral 403.
			[
				"missing-sid",
				(claims) => {
					delete claims.sid;
				},
			],
		];
		for (const [name, edit] of refusals) {
			const sent = countSends();
			const response = await messagesRequest(
				{ bearer: await mint(edit) },
				acmeOrg,
			);
			await refusal(response, 401, "issuer_token_invalid", name);
			assert.equal(countSends(), sent, name);
		}
	});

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
		issuerFault = "down";
		const outage = await messagesRequest(
			{ bearer: liveToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(outage.status, 503);
		assert.match(await outage.text(), /issuer_unavailable/);
		issuerFault = "500";
		const fiveHundred = await messagesRequest(
			{ bearer: liveToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(fiveHundred.status, 503);
		await fiveHundred.text();
		issuerFault = false;

		// Prime the decision cache with a good call, wait past the 1 s fixture
		// TTL, then take the issuer down: the expired cache entry must not serve.
		const primed = await messagesRequest(
			{ bearer: liveToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(primed.status, 200);
		await primed.text();
		await new Promise((resolve) => setTimeout(resolve, 1100));
		issuerFault = "down";
		const stale = await messagesRequest(
			{ bearer: liveToken },
			{ "x-stellarc-org": "acme" },
		);
		assert.equal(stale.status, 503);
		await stale.text();

		const staticCall = await messagesRequest({ bearer: agentKey.raw });
		assert.equal(staticCall.status, 200, "static credential works in outage");
		await staticCall.text();
		issuerFault = false;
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

	// ---- r2, continued: these cases use the sessions, orgs and audit rows
	// the cases above set up ----
	await check(
		"decision-rewrite-subject-or-org-mismatch-fails-closed",
		async () => {
			for (const [name, edit] of [
				["subject", { subject: "someone-else" }],
				["org", { org: "beta" }],
			] as const) {
				rewriteDecision = (body) => ({ ...body, ...edit });
				const decided = issuerCalls.decision;
				const sent = countSends();
				// Twice: an incoherent answer is never cached either.
				for (let i = 0; i < 2; i++) {
					const response = await messagesRequest(
						{ bearer: await mint() },
						acmeOrg,
					);
					await refusal(
						response,
						503,
						"issuer_unavailable",
						`${name} mismatch`,
					);
				}
				assert.equal(countSends(), sent, name);
				assert.equal(issuerCalls.decision, decided + 2, name);
				rewriteDecision = undefined;
			}
		},
	);

	await check("decision-rewrite-expires-at-below-ttl-binds-cache", async () => {
		// A 5 s fixture TTL makes the rewritten expires_at (2 s) the term that
		// ends the entry; under the usual 1 s TTL the TTL would always end it.
		const slow = await gatewayApp(gatewayEnv, {
			issuerFetch,
			issuerDecisionTtlMs: 5000,
		});
		try {
			const bearer = await mint();
			rewriteDecision = (body) => ({
				...body,
				expires_at: Math.floor(Date.now() / 1000) + 2,
			});
			const decided = issuerCalls.decision;
			const call = async (name: string) =>
				admitted(await messagesRequest({ bearer }, acmeOrg, slow), name);
			await call("first");
			await call("second");
			assert.equal(
				issuerCalls.decision,
				decided + 1,
				"the second call was served from the cache",
			);
			await new Promise((resolve) => setTimeout(resolve, 2300));
			await call("third");
			assert.equal(
				issuerCalls.decision,
				decided + 2,
				"expires_at, not the TTL, ended the entry",
			);
		} finally {
			await slow.dispose();
		}
	});

	await check(
		"disabled-principal-stays-disabled-after-a-valid-admission",
		async () => {
			// Permissions differ from the live decision, so the sync's UPDATE runs.
			await owner`UPDATE gw_principal SET enabled=false,permissions='["llm:stream"]' WHERE subject='stellarc-auth:acme:alice'`;
			try {
				gw.stellarcAuth?.resetCaches();
				const sent = countSends();
				const response = await messagesRequest(
					{ bearer: await mint() },
					acmeOrg,
				);
				await refusal(
					response,
					403,
					"principal_inactive",
					"disabled issuer principal",
				);
				assert.equal(countSends(), sent);
				const [row] =
					await owner`SELECT enabled,permissions FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
				assert.equal(row.enabled, false, "a sync never re-enables");
				assert.deepEqual(
					[...(row.permissions as string[])].sort(),
					["llm:stream", "mcp:status"],
					"permissions were still rewritten",
				);
			} finally {
				await owner`UPDATE gw_principal SET enabled=true WHERE subject='stellarc-auth:acme:alice'`;
				gw.stellarcAuth?.resetCaches();
			}
		},
	);

	await check(
		"cache-bound-1025-keys-evict-the-oldest",
		async () => {
			const auth = gw.stellarcAuth;
			assert.ok(auth, "issuer integration configured");
			auth.resetCaches();
			assert.equal(auth.cacheSize(), 0);
			const bearers: string[] = [];
			for (let i = 0; i < 1025; i++) bearers.push(await mint());
			for (const bearer of bearers) {
				const identity = await auth.admit(bearer, "acme");
				assert.equal(identity.failure, undefined, "admitted");
			}
			assert.equal(auth.cacheSize(), 1024, "held to the bound");
			const decided = issuerCalls.decision;
			await auth.admit(bearers[1024], "acme"); // newest: still held
			await auth.admit(bearers[0], "acme"); // oldest: evicted, asked again
			assert.equal(
				issuerCalls.decision,
				decided + 1,
				"exactly the oldest entry was evicted",
			);
		},
		30_000,
	);

	// Its own instance: no later case may clear or flood this cache before the
	// window has been checked.
	let refusalGw: Awaited<ReturnType<typeof gatewayApp>> | undefined;
	let refusedAt = 0;
	let refusedBearer = "";
	await check("refused-decision-costs-one-issuer-call-per-window", async () => {
		const holder = await gatewayApp(gatewayEnv, { issuerFetch });
		refusalGw = holder;
		// Valid and live, but alice is not a member of the platform org.
		refusedBearer = await mint();
		refusedAt = Date.now();
		const decided = issuerCalls.decision;
		for (let i = 1; i <= 3; i++) {
			const sent = countSends();
			const response = await messagesRequest(
				{ bearer: refusedBearer },
				platformOrg,
				holder,
			);
			await refusal(
				response,
				403,
				"issuer_decision_denied",
				`refused request ${i}`,
			);
			assert.equal(countSends(), sent);
		}
		assert.equal(
			issuerCalls.decision,
			decided + 1,
			"one issuer round trip for the window",
		);
		assert.equal(
			holder.stellarcAuth?.cacheSize(),
			1,
			"the refusal occupies the bounded map",
		);
	});

	await check(
		"machine-token-endpoint-failure-is-503-never-the-callers-403",
		async () => {
			for (const fault of [
				"token-500",
				"token-401",
				"token-429",
				"token-malformed",
				"token-no-access-token",
			] as const) {
				gw.stellarcAuth?.resetCaches();
				issuerFault = fault;
				const sent = countSends();
				const response = await messagesRequest(
					{ bearer: await mint() },
					acmeOrg,
				);
				await refusal(response, 503, "issuer_unavailable", fault);
				assert.equal(countSends(), sent, fault);
			}
		},
	);

	await check(
		"decision-401-drops-the-machine-token-and-retries-once",
		async () => {
			const counts = () => [issuerCalls.token, issuerCalls.decision];
			let [token, decision] = counts();
			const spent = (name: string, tokens: number, decisions: number) => {
				assert.deepEqual(
					counts(),
					[token + tokens, decision + decisions],
					name,
				);
				[token, decision] = counts();
			};
			gw.stellarcAuth?.resetCaches();
			// Warm: one machine token, which the issuer accepts.
			await admitted(
				await messagesRequest({ bearer: await mint() }, acmeOrg),
				"warm",
			);
			spent("warm", 1, 1);
			// From now on the issuer refuses that token; the call that shows
			// it to the fixture still succeeds.
			issuerFault = "stale-machine";
			refusedMachine = undefined;
			await admitted(
				await messagesRequest({ bearer: await mint() }, acmeOrg),
				"last call on the stale token",
			);
			spent("last call on the stale token", 0, 1);
			await admitted(
				await messagesRequest({ bearer: await mint() }, acmeOrg),
				"after the stale token",
			);
			spent("one fresh machine token, two decisions", 1, 2);
			// A machine token the issuer keeps refusing: exactly one retry,
			// then the caller's 403, which is remembered like any refusal.
			issuerFault = "decision-401";
			const bearer = await mint();
			const response = await messagesRequest({ bearer }, acmeOrg);
			await refusal(
				response,
				403,
				"issuer_decision_denied",
				"machine token refused for good",
			);
			spent("one retry only", 1, 2);
			const again = await messagesRequest({ bearer }, acmeOrg);
			await refusal(again, 403, "issuer_decision_denied", "remembered refusal");
			spent("the remembered refusal costs nothing", 0, 0);
		},
	);

	await check(
		"anonymous-refusal-audits-its-reason-and-first-insert-creates-the-principal",
		async () => {
			const lastAnonymousDeny = async () =>
				(
					await owner`SELECT payload FROM gw_audit WHERE org='system' AND kind='call.deny' ORDER BY seq DESC LIMIT 1`
				)[0].payload as Record<string, unknown>;
			const audited = async (
				response: Response,
				status: number,
				reason: string,
			) => {
				await refusal(response, status, reason, reason);
				assert.equal(
					(await lastAnonymousDeny()).reason,
					reason,
					"audited reason",
				);
			};
			gw.stellarcAuth?.resetCaches();
			issuerFault = "down";
			const outage = await messagesRequest({ bearer: await mint() }, acmeOrg);
			await audited(outage, 503, "issuer_unavailable");
			issuerFault = false;
			const badAzp = await mint((claims) => {
				claims.azp = "another-client";
			});
			await audited(
				await messagesRequest({ bearer: badAzp }, acmeOrg),
				401,
				"issuer_token_invalid",
			);
			await audited(
				await messagesRequest({ bearer: await mint() }, platformOrg),
				403,
				"issuer_decision_denied",
			);
			const noOrgs = await mint((claims) => {
				claims.orgs = [];
			});
			await audited(
				await messagesRequest({ bearer: noOrgs }),
				403,
				"org_required",
			);
			// The first insert of an issuer principal is evidenced exactly once.
			const [alice] =
				await owner`SELECT id FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
			const created =
				await owner`SELECT payload FROM gw_audit WHERE kind='principal.create' AND actor=${alice.id}`;
			assert.equal(created.length, 1, "one principal.create row");
			assert.deepEqual(created[0].payload, {
				permissions: "llm:stream mcp:status",
			});
		},
	);

	await check(
		"issuer-principal-lookup-binds-id-subject-org-and-human-kind",
		async () => {
			const issuerId = (org: string, subject: string) =>
				`sa_${createHash("sha256").update(`${org}\0${subject}`).digest("hex").slice(0, 24)}`;
			// One row per mismatch, each already owning the id an issuer user
			// maps to: another kind, another org, another subject.
			for (const [user, row] of [
				["bob", "'agent', 'acme', 'stellarc-auth:acme:bob'"],
				["carol", "'human', 'beta', 'stellarc-auth:acme:carol'"],
				["dave", "'human', 'acme', 'someone-else'"],
			] as const) {
				await create(bootstrap, "user", {
					id: user,
					name: user,
					email: `${user}@identity.invalid`,
					emailVerified: true,
					createdAt: now,
					updatedAt: now,
				});
				await create(bootstrap, "member", {
					organizationId: "acme",
					userId: user,
					role: "engineer",
					createdAt: new Date(),
				});
				const id = issuerId("acme", user);
				await owner.unsafe(
					`INSERT INTO gw_principal(id,kind,org,subject,permissions) VALUES ('${id}', ${row}, '["llm:stream"]')`,
				);
				const bearer = await userToken(gateway, user);
				const response = await gw.handler(
					new Request(`${gatewayOrigin}/mcp`, {
						method: "POST",
						headers: {
							accept: "application/json, text/event-stream",
							"content-type": "application/json",
							authorization: `Bearer ${bearer}`,
						},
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
				await refusal(
					response,
					403,
					"issuer_principal_conflict",
					`${user}: ${row}`,
				);
				const [untouched] =
					await owner`SELECT kind,org,subject,permissions FROM gw_principal WHERE id=${id}`;
				assert.deepEqual(
					untouched.permissions,
					["llm:stream"],
					"the conflicting row was not rewritten",
				);
				const audited =
					await owner`SELECT 1 FROM gw_audit WHERE actor=${id} AND kind IN ('principal.sync','principal.create')`;
				assert.equal(
					audited.length,
					0,
					"nothing was audited for the conflicting row",
				);
			}
		},
	);

	await check(
		"share-use-is-org-scoped-only-for-issuer-principals",
		async () => {
			const policy = gw.messagesModelShares;
			assert.ok(policy, "messages share policy configured");
			// Policy level: no credential path lets any other human reach it.
			const use = (id: string) =>
				gw.store.admissionTransaction(async (tx, run) => {
					const [row] =
						await tx`SELECT id,kind,org,permissions FROM gw_principal WHERE id=${id}`;
					const actor = {
						id: row.id,
						kind: row.kind,
						org: row.org,
						permissions: row.permissions as string[],
					} as Principal;
					return {
						seen: await policy.check(run, actor),
						taken: (await policy.reserve(run, actor)) !== false,
					};
				});
			// The bootstrap operator: a human of the share org who is not an
			// issuer principal, so keeps principal-scoped share use.
			assert.deepEqual(
				await use("operator"),
				{ seen: false, taken: false },
				"a non-issuer human cannot use an agent share",
			);
			const [issuerUser] =
				await owner`SELECT id FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
			assert.deepEqual(
				await use(issuerUser.id),
				{ seen: true, taken: true },
				"an issuer principal uses the org's current share",
			);
		},
	);

	await check("every-issuer-fetch-refuses-redirects", async () => {
		assert.ok(
			issuerCalls.jwks > 0 && issuerCalls.token > 0 && issuerCalls.decision > 0,
			"the JWKS, token and decision endpoints were all fetched",
		);
		assert.equal(
			issuerCalls.unredirected,
			0,
			"every issuer fetch carried redirect: error",
		);
	});

	await check(
		"cold-jwks-failure-is-503-and-recovers-without-restart",
		async () => {
			const fresh = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				const bearer = await mint();
				for (const fault of ["down", "500"] as const) {
					issuerFault = fault;
					const sent = countSends();
					const response = await messagesRequest({ bearer }, acmeOrg, fresh);
					await refusal(
						response,
						503,
						"issuer_unavailable",
						`cold JWKS ${fault}`,
					);
					assert.equal(countSends(), sent, fault);
				}
				// The issuer is back and nothing was restarted.
				issuerFault = false;
				await admitted(
					await messagesRequest({ bearer }, acmeOrg, fresh),
					"recovered",
				);
			} finally {
				await fresh.dispose();
			}
		},
	);

	// Stalls. A fresh verifier per case; the body arrives never, so only the
	// gateway's own bound, or the request's abort, can end the wait.
	await check("stalled-issuer-body-is-503-within-3s", async () => {
		const slow = await gatewayApp(gatewayEnv, { issuerFetch });
		try {
			for (const [fault, name] of [
				["stall-jwks", "JWKS"],
				["stall-token", "machine token"],
			] as const) {
				const bearer = await mint();
				issuerFault = fault;
				const sent = countSends();
				const started = Date.now();
				const response = await messagesRequest({ bearer }, acmeOrg, slow);
				const elapsed = Date.now() - started;
				await refusal(
					response,
					503,
					"issuer_unavailable",
					`${name} body stalled`,
				);
				assert.ok(elapsed < 3500, `${name} stall lasted ${elapsed} ms`);
				assert.equal(countSends(), sent, name);
			}
		} finally {
			await slow.dispose();
		}
	});

	await check("eight-stalled-decisions-free-every-slot", async () => {
		const slow = await gatewayApp(gatewayEnv, { issuerFetch });
		try {
			// Warm: JWKS and machine token held, so the eight below all stall
			// in the decision, one per request slot.
			await admitted(
				await messagesRequest({ bearer: await mint() }, acmeOrg, slow),
				"warm",
			);
			const bearers: string[] = [];
			for (let i = 0; i < 8; i++) bearers.push(await mint());
			issuerFault = "stall-decision";
			const started = Date.now();
			const stalledResponses = await Promise.all(
				bearers.map((bearer) => messagesRequest({ bearer }, acmeOrg, slow)),
			);
			const elapsed = Date.now() - started;
			for (const response of stalledResponses)
				await refusal(response, 503, "issuer_unavailable", "stalled decision");
			assert.ok(elapsed < 3500, `eight stalled decisions took ${elapsed} ms`);
			issuerFault = false;
			// Every slot is back: a ninth request is admitted, not 429.
			await admitted(
				await messagesRequest({ bearer: await mint() }, acmeOrg, slow),
				"ninth request after eight stalls",
			);
		} finally {
			await slow.dispose();
		}
	});

	// Each stall waits on a different per-request fetch: the machine token
	// (none is held yet on a fresh verifier), then the decision (one is held).
	await check("request-abort-reaches-every-issuer-fetch", async () => {
		const slow = await gatewayApp(gatewayEnv, { issuerFetch });
		try {
			for (const fault of ["stall-token", "stall-decision"] as const) {
				if (fault === "stall-decision")
					await admitted(
						await messagesRequest({ bearer: await mint() }, acmeOrg, slow),
						"warm",
					);
				const caller = new AbortController();
				const bearer = await mint();
				issuerFault = fault;
				const started = Date.now();
				const pending = messagesRequest({ bearer }, acmeOrg, slow, {
					signal: caller.signal,
				});
				await new Promise<void>((resolve) =>
					setTimeout(() => {
						caller.abort();
						resolve();
					}, 300),
				);
				const response = await pending;
				const elapsed = Date.now() - started;
				await refusal(
					response,
					408,
					"request_deadline",
					`caller left during a stalled ${fault}`,
				);
				assert.ok(
					elapsed < 2000,
					`${fault}: settled after ${elapsed} ms; the request's abort did not reach the issuer fetch`,
				);
				issuerFault = false;
			}
		} finally {
			await slow.dispose();
		}
	});

	await check("refused-decision-is-forgotten-after-10s", async () => {
		try {
			const decided = issuerCalls.decision;
			await new Promise((resolve) =>
				setTimeout(resolve, Math.max(0, refusedAt + 10_400 - Date.now())),
			);
			// Still refused, from a map that still holds exactly that entry:
			// only its age can have ended it.
			assert.ok(refusalGw, "the window case ran");
			assert.equal(
				refusalGw.stellarcAuth?.cacheSize(),
				1,
				"nothing else cleared or flooded this cache",
			);
			const response = await messagesRequest(
				{ bearer: refusedBearer },
				platformOrg,
				refusalGw,
			);
			await refusal(
				response,
				403,
				"issuer_decision_denied",
				"refused again after the window",
			);
			assert.equal(
				issuerCalls.decision,
				decided + 1,
				"the issuer is asked again once the window has passed",
			);
		} finally {
			await refusalGw?.dispose();
		}
	});

	assert.equal(r2.length, 0, r2.join("\n"));
} finally {
	globalThis.fetch = originalFetch;
	await app?.dispose();
	await authStarted?.dispose();
	sink.stop(true);
	await ownerAuthPool.end();
	await ownerAuth.end();
	await owner.end();
}
