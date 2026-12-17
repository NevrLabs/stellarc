import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import postgres from "postgres";
import { z } from "zod";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import {
	gatewaySchema,
	gatewayStore,
} from "../../../packages/core-auth/src/store";
import { toolApprovalSchema } from "../../../packages/core-auth/src/tool-approval-schema";
import {
	upstreamConnectionGrants,
	upstreamConnectionSchema,
} from "../../../packages/core-auth/src/upstream-connection-schema";
import { gmail } from "../../toolgw/src/integrations/gmail";
import {
	type UpstreamConnectionConfig,
	upstreamConnections,
} from "../../toolgw/src/upstream-connections";
import { gatewayApp, maintenanceTick } from "./main";

// S6 fixture half. ONE loopback Bun.serve stands in for every external
// endpoint (OAuth authorize, token, refresh, JWKS, the Gmail-like API and the
// OTLP sink); there is no Google endpoint, no real mailbox, and every secret
// below is a fixture value.
const origin = "https://gateway.invalid";
const issuer = "https://issuer.invalid";
const googleIssuer = "https://accounts.fixture.invalid";
const clientId = "fixture-google-client";
const clientSecret = "fixture-google-client-secret-4c11";
const connectionKey = Buffer.alloc(32, 9).toString("base64");
const allowedDomain = "corp.example";
const ownerDsn = process.env.SPIKE_OWNER_DSN;
if (typeof ownerDsn !== "string" || !ownerDsn)
	throw new Error("SPIKE_OWNER_DSN required");
const checks: string[] = [];
const pass = (name: string) => {
	checks.push(name);
	console.log(`PASS ${name}`);
};

// ---- the one fixture server ------------------------------------------------
const googleKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const googleJwk = {
	...googleKeys.publicKey.export({ format: "jwk" }),
	kid: "g1",
	alg: "RS256",
	use: "sig",
};
const encode = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");
type Grant = {
	email: string;
	hd: string | undefined;
	aud: string;
	expOffset: number;
	badSignature: boolean;
	scope: string;
	refreshToken: boolean;
};
const fullScope =
	"openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send";
const grant = (over: Partial<Grant> = {}): Grant => ({
	email: "alice@corp.example",
	hd: allowedDomain,
	aud: clientId,
	expOffset: 600,
	badSignature: false,
	scope: fullScope,
	refreshToken: true,
	...over,
});
let nextGrant: Grant = grant();
let tokenSerial = 0;
const secrets = new Set<string>([clientSecret, connectionKey]);
const codes = new Map<string, { challenge: string; grant: Grant }>();
const liveRefresh = new Set<string>();
const accessTokens = new Set<string>();
const tokenCalls: { grant: string }[] = [];
const refreshCalls = () =>
	tokenCalls.filter((call) => call.grant === "refresh").length;
let refreshMode: "ok" | "invalid_grant" = "ok";
const otlp: string[] = [];
type Hit = { path: string; query: string; auth: string; body: string };
// While set, a refresh_token grant parks at the fixture until released: a
// deterministic gate for the single-flight and caller-abort stages.
let refreshHold: { promise: Promise<void>; release: () => void } | undefined;
const holdRefreshes = () => {
	let release: () => void = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	refreshHold = { promise, release };
	return refreshHold;
};
const hits: Hit[] = [];
let sendMode: "ok" | "unauthorized-once" | "bad-request" = "ok";
let unauthorizedServed = 0;
const mint = () => {
	tokenSerial++;
	const access = `fx-access-${tokenSerial}-${crypto.randomUUID()}`;
	const refresh = `fx-refresh-${tokenSerial}-${crypto.randomUUID()}`;
	secrets.add(access);
	secrets.add(refresh);
	accessTokens.add(access);
	return { access, refresh };
};
const idToken = (g: Grant) => {
	const now = Math.floor(Date.now() / 1000);
	const head = encode({ alg: "RS256", kid: "g1" });
	const body = encode({
		iss: googleIssuer,
		sub: `sub-${g.email}`,
		aud: g.aud,
		email: g.email,
		email_verified: true,
		...(g.hd === undefined ? {} : { hd: g.hd }),
		iat: now,
		exp: now + g.expOffset,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${head}.${body}`),
		g.badSignature ? otherKeys.privateKey : googleKeys.privateKey,
	).toString("base64url");
	return `${head}.${body}.${signature}`;
};
const fixture = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/v1/logs") {
			otlp.push(await request.text());
			return Response.json({});
		}
		if (url.pathname === "/authorize") {
			// The "browser at Google": records the grant to give and redirects
			// back with a code and the state it was handed.
			const code = crypto.randomUUID();
			codes.set(code, {
				challenge: url.searchParams.get("code_challenge") ?? "",
				grant: nextGrant,
			});
			const back = new URL(url.searchParams.get("redirect_uri") ?? "");
			back.searchParams.set("code", code);
			back.searchParams.set("state", url.searchParams.get("state") ?? "");
			return new Response(null, {
				status: 302,
				headers: { location: back.toString() },
			});
		}
		if (url.pathname === "/jwks") return Response.json({ keys: [googleJwk] });
		if (url.pathname === "/token") {
			const form = new URLSearchParams(await request.text());
			if (
				form.get("client_id") !== clientId ||
				form.get("client_secret") !== clientSecret
			)
				return Response.json({ error: "invalid_client" }, { status: 401 });
			if (form.get("grant_type") === "authorization_code") {
				const entry = codes.get(form.get("code") ?? "");
				const verifier = form.get("code_verifier") ?? "";
				tokenCalls.push({ grant: "code" });
				codes.delete(form.get("code") ?? "");
				if (
					!entry ||
					createHash("sha256").update(verifier).digest("base64url") !==
						entry.challenge
				)
					return Response.json({ error: "invalid_grant" }, { status: 400 });
				const tokens = mint();
				if (entry.grant.refreshToken) liveRefresh.add(tokens.refresh);
				return Response.json({
					access_token: tokens.access,
					expires_in: 3600,
					scope: entry.grant.scope,
					token_type: "Bearer",
					id_token: idToken(entry.grant),
					...(entry.grant.refreshToken
						? { refresh_token: tokens.refresh }
						: {}),
				});
			}
			if (form.get("grant_type") === "refresh_token") {
				const presented = form.get("refresh_token") ?? "";
				tokenCalls.push({ grant: "refresh" });
				if (refreshHold) await refreshHold.promise;
				// Rotation: only the current refresh token works, once.
				if (refreshMode === "invalid_grant" || !liveRefresh.has(presented))
					return Response.json({ error: "invalid_grant" }, { status: 400 });
				liveRefresh.delete(presented);
				const tokens = mint();
				liveRefresh.add(tokens.refresh);
				return Response.json({
					access_token: tokens.access,
					expires_in: 3600,
					token_type: "Bearer",
					refresh_token: tokens.refresh,
				});
			}
			return Response.json(
				{ error: "unsupported_grant_type" },
				{ status: 400 },
			);
		}
		if (url.pathname.startsWith("/gmail/v1/users/me/messages")) {
			const body = await request.text();
			const auth = request.headers.get("authorization") ?? "";
			hits.push({ path: url.pathname, query: url.search, auth, body });
			if (!accessTokens.has(auth.replace(/^Bearer /, "")))
				return Response.json({ error: "unauthenticated" }, { status: 401 });
			if (url.pathname.endsWith("/send")) {
				if (sendMode === "unauthorized-once" && unauthorizedServed++ === 0)
					return Response.json({ error: "expired" }, { status: 401 });
				if (sendMode === "bad-request")
					return Response.json({ error: "bad" }, { status: 400 });
				return Response.json({ id: `sent-${hits.length}` });
			}
			if (url.pathname.endsWith("/trash") || url.pathname.endsWith("/untrash"))
				return Response.json({ id: "m1" });
			return Response.json({ messages: [{ id: "m1" }, { id: "m2" }] });
		}
		return new Response("not found", { status: 404 });
	},
});
const fixtureOrigin = `http://127.0.0.1:${fixture.port}`;
const sends = () => hits.filter((hit) => hit.path.endsWith("/send"));

// ---- D13: the compiled input surface ---------------------------------------
// No property of any compiled Gmail input resolves to an account, connection,
// credential, token or mailbox concept: an exact allowlist over the compiled
// JSON Schema, not a name blocklist.
const allowedProperties = new Set([
	"maxResults",
	"to",
	"cc",
	"bcc",
	"subject",
	"text",
	"id",
]);
const offSurface = (schema: z.ZodType) =>
	Object.keys(
		(z.toJSONSchema(schema) as { properties?: object }).properties ?? {},
	).filter((name) => !allowedProperties.has(name));
for (const operation of gmail.operations)
	assert.deepEqual(
		offSurface(operation.inputSchema),
		[],
		`D13 input-surface-allowlist: gmail.${operation.name} names only fixed fields`,
	);
assert.deepEqual(
	offSurface(z.strictObject({ id: z.string(), account: z.string() })),
	["account"],
	"D13 input-surface-allowlist: a fixture schema with an account property fails the same rule",
);
assert.deepEqual(
	gmail.operations.map((operation) => operation.name),
	["listMessages", "send", "trash", "untrash"],
	"D13 no-permanent-delete: the registry holds exactly these four Gmail operations",
);
pass("input-surface-allowlist-and-no-delete");

// ---- database + gateway ----------------------------------------------------
const owner = postgres(ownerDsn, { max: 3, onnotice: () => {} });
const pool = new Pool({ connectionString: ownerDsn, max: 2 });
await owner.unsafe(gatewaySchema);
await owner.unsafe(toolApprovalSchema);
await owner.unsafe(upstreamConnectionSchema);
await bindIdentity(owner, issuer, "fixture", true);
const config = {
	origin,
	issuer,
	clientId: "fixture",
	clientSecret: "fixture-secret",
	secret: "fixture-secret-long-enough-for-library-checks",
	database: pool,
	authorizationEndpoint: `${issuer}/authorize`,
	tokenEndpoint: `${issuer}/token`,
	jwksUri: `${issuer}/keys`,
	audit: gatewayStore(owner).securityEvent,
	approved: gatewayStore(owner).human,
};
await (await getMigrations(gatewayAuth(config).auth.options)).runMigrations();
await pool.end();
await gatewayStore(owner).bootstrap("operator", "approved-sub", "alpha");
await owner`CREATE ROLE gateway_runtime LOGIN PASSWORD 'disposable-only'`;
await owner`GRANT USAGE ON SCHEMA public TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE ON gw_principal,gw_credential,gw_delegation,gw_run,gw_audit_state,gw_tool_approval TO gateway_runtime`;
await owner`GRANT SELECT ON gw_installation,gw_identity_binding TO gateway_runtime`;
await owner`GRANT SELECT,INSERT ON gw_audit TO gateway_runtime`;
await owner`GRANT SELECT,INSERT,UPDATE,DELETE ON "user",account,session,verification TO gateway_runtime`;
await owner.unsafe(upstreamConnectionGrants("gateway_runtime"));
// The bootstrap operator is prelinked to its login identity, as the owner
// CLI does (migrate.ts).
await owner`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('operator','operator','operator@identity.invalid',true,now(),now()) ON CONFLICT (id) DO NOTHING`;
await owner`INSERT INTO account(id,"userId","accountId","providerId","createdAt","updatedAt") VALUES ('linked-operator','operator','approved-sub','zitadel',now(),now()) ON CONFLICT (id) DO NOTHING`;
for (const [id, subject, permissions] of [
	["operator2", "operator2-sub", ["manage", "llm:stream", "mcp:status"]],
	["viewer", "viewer-sub", ["llm:stream", "mcp:status"]],
] as const) {
	await owner`INSERT INTO gw_principal(id,kind,org,subject,permissions) VALUES (${id},'human','alpha',${subject},${JSON.stringify(permissions)}::text::jsonb)`;
	await owner`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES (${id},${id},${`${id}@identity.invalid`},true,now(),now()) ON CONFLICT (id) DO NOTHING`;
	await owner`INSERT INTO account(id,"userId","accountId","providerId","createdAt","updatedAt") VALUES (${`linked-${id}`},${id},${subject},'zitadel',now(),now()) ON CONFLICT (id) DO NOTHING`;
}
const oidcKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const oidcJwk = {
	...oidcKeys.publicKey.export({ format: "jwk" }),
	kid: "fixture",
	alg: "RS256",
	use: "sig",
};
const app = await gatewayApp({
	GATEWAY_ORIGIN: origin,
	GATEWAY_OIDC_ISSUER: issuer,
	GATEWAY_OIDC_CLIENT: "fixture",
	GATEWAY_OIDC_SECRET: "fixture-secret",
	GATEWAY_AUTH_SECRET: config.secret,
	GATEWAY_OIDC_AUTHORIZE: config.authorizationEndpoint,
	GATEWAY_OIDC_TOKEN: config.tokenEndpoint,
	GATEWAY_OIDC_JWKS: config.jwksUri,
	GATEWAY_DATABASE_URL: process.env.SPIKE_RUNTIME_DSN,
	OTEL_EXPORTER_OTLP_ENDPOINT: fixtureOrigin,
	GATEWAY_APPROVAL_KEY: Buffer.alloc(32, 7).toString("base64"),
	GATEWAY_CONNECTION_KEY: connectionKey,
	GATEWAY_GMAIL_ORG: "alpha",
	GATEWAY_GMAIL_CONNECTION: "gmail-1",
	GATEWAY_GMAIL_ORIGIN: fixtureOrigin,
	GATEWAY_GMAIL_LOOPBACK: "1",
	GATEWAY_GOOGLE_CLIENT_ID: clientId,
	GATEWAY_GOOGLE_CLIENT_SECRET: clientSecret,
	GATEWAY_GOOGLE_HOSTED_DOMAINS: allowedDomain,
	GATEWAY_GOOGLE_AUTHORIZE: `${fixtureOrigin}/authorize`,
	GATEWAY_GOOGLE_TOKEN: `${fixtureOrigin}/token`,
	GATEWAY_GOOGLE_JWKS: `${fixtureOrigin}/jwks`,
	GATEWAY_GOOGLE_ISSUER: googleIssuer,
	GATEWAY_GOOGLE_LOOPBACK: "1",
});
const connections = app.connections;
assert.ok(connections, "the shipped gateway wires the connection service");

// ---- helpers ---------------------------------------------------------------
const observed: string[] = [];
const send = async (
	path: string,
	init: RequestInit & {
		cookie?: string;
		headers?: Record<string, string>;
	} = {},
) => {
	const { cookie, headers: extra, ...rest } = init;
	const response = await app.handler(
		new Request(`${origin}${path}`, {
			...rest,
			headers: {
				...(cookie ? { cookie } : {}),
				...(path.startsWith("/manage/") && rest.method === "POST"
					? { origin }
					: {}),
				"content-type": "application/json",
				...(extra ?? {}),
			},
		}),
	);
	observed.push(
		await response.clone().text(),
		...[...response.headers].map(([k, v]) => `${k}:${v}`),
	);
	return response;
};
const signIn = async (subject: string) => {
	let loginNonce = "";
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (
		input: RequestInfo | URL,
		options?: RequestInit,
	) => {
		const url = String(input);
		if (url === `${issuer}/keys`) return Response.json({ keys: [oidcJwk] });
		if (url !== `${issuer}/token`) return originalFetch(input, options);
		const verifier = new URLSearchParams(String(options?.body ?? "")).get(
			"code_verifier",
		);
		assert.ok(verifier);
		assert.equal(
			createHash("sha256").update(verifier).digest("base64url"),
			loginNonce,
		);
		const seconds = Math.floor(Date.now() / 1000);
		const unsigned = `${encode({ alg: "RS256", kid: "fixture" })}.${encode({
			iss: issuer,
			sub: subject,
			aud: "fixture",
			nonce: loginNonce,
			iat: seconds,
			exp: seconds + 60,
		})}`;
		return Response.json({
			access_token: "PRIVATE_UPSTREAM_TOKEN",
			id_token: `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), oidcKeys.privateKey).toString("base64url")}`,
			token_type: "Bearer",
			expires_in: 60,
		});
	}) as typeof fetch;
	try {
		const start = await app.handler(
			new Request(`${origin}/auth/login`, {
				method: "POST",
				headers: { origin, "content-type": "application/json" },
				body: "{}",
			}),
		);
		assert.equal(start.status, 200);
		const loginUrl = new URL((await start.json()).url);
		loginNonce = loginUrl.searchParams.get("nonce") ?? "";
		const stateCookie = start.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.join("; ");
		const callback = await app.handler(
			new Request(
				`${origin}/api/auth/callback/zitadel?code=fixture&state=${loginUrl.searchParams.get("state")}&iss=${issuer}`,
				{ headers: { cookie: stateCookie } },
			),
		);
		assert.equal(
			callback.status,
			302,
			`sign-in callback for ${subject}: ${callback.status}`,
		);
		assert.doesNotMatch(
			callback.headers.get("location") ?? "",
			/error/,
			`sign-in callback for ${subject} redirected to ${callback.headers.get("location")}`,
		);
		return (
			callback.headers
				.getSetCookie()
				.find((c) => c.includes("session_token="))
				?.split(";")[0] ?? ""
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
};
const operatorCookie = await signIn("approved-sub");
const operator2Cookie = await signIn("operator2-sub");
const viewerCookie = await signIn("viewer-sub");
assert.ok(operatorCookie, "operator session cookie");
assert.ok(operator2Cookie, "operator2 session cookie");
assert.ok(viewerCookie, "viewer session cookie");

const status = await (
	await send("/manage/status", { cookie: operatorCookie })
).json();
const scopeOf = (operation: string) => {
	const found = status.mcpOperations.find(
		(entry: { integration: string; operation: string }) =>
			entry.integration === "gmail" && entry.operation === operation,
	);
	assert.ok(found, `gmail.${operation} is listed to its org operator`);
	return found.action as string;
};
const allScopes = ["listMessages", "send", "trash", "untrash"].map(scopeOf);
const newAgent = async (): Promise<{ id: string; key: string }> => {
	const minted = await send("/manage/agents", {
		method: "POST",
		cookie: operatorCookie,
		body: JSON.stringify({ actions: ["mcp:status", ...allScopes] }),
	});
	assert.equal(minted.status, 200);
	const id = (await minted.json()).id as string;
	return { id, key: (await app.store.issue("operator", id)).raw };
};
const initPayload = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: {
		protocolVersion: "2025-11-25",
		capabilities: {},
		clientInfo: { name: "fixture", version: "1" },
	},
};
const mcp = async (key: string) => {
	const headers = {
		authorization: `Bearer ${key}`,
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": "2025-11-25",
	};
	const opened = await send("/mcp", {
		method: "POST",
		headers,
		body: JSON.stringify(initPayload),
	});
	assert.equal(opened.status, 200);
	const id = opened.headers.get("mcp-session-id") ?? "";
	let n = 10;
	return async (params: unknown) =>
		(
			await send("/mcp", {
				method: "POST",
				headers: { ...headers, "mcp-session-id": id },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: ++n,
					method: "tools/call",
					params,
				}),
			})
		).text();
};
const metaCall = (path: string, input: unknown = {}) => ({
	name: "call",
	arguments: { calls: { path, input } },
});
const resume = (caller: Awaited<ReturnType<typeof mcp>>, id: string) =>
	caller({ name: "resume", arguments: { requestId: id } });
const requestIdOf = (text: string): string => {
	const id = /requestId\\?":\\?"([0-9a-f-]{36})/.exec(text)?.[1];
	assert.ok(id, `a requestId is returned: ${text.slice(0, 120)}`);
	return id;
};
const approvalCount = async () =>
	(await owner`SELECT count(*)::int AS n FROM gw_tool_approval`)[0].n as number;
const connectionOf = async (agent: string) =>
	(
		await owner`SELECT * FROM gw_upstream_connection WHERE principal_id=${agent}`
	)[0];
const connectionCount = async () =>
	(await owner`SELECT count(*)::int AS n FROM gw_upstream_connection`)[0]
		.n as number;
const auditRows = async (kind: string) =>
	owner`SELECT payload FROM gw_audit WHERE kind=${kind} ORDER BY seq`;
const stateHashOf = (state: string) =>
	createHash("sha256").update(state).digest("hex");
const consentRowCount = async (state: string) =>
	(
		await owner`SELECT count(*)::int AS n FROM gw_connection_consent WHERE state_hash=${stateHashOf(state)}`
	)[0].n as number;
const decide = (id: string, action: string, cookie = operatorCookie) =>
	send(`/manage/approvals/${id}/decide`, {
		method: "POST",
		cookie,
		body: JSON.stringify({ action }),
	});

/** The operator's consent as a browser does it: start, the Google redirect,
 * then the callback (`call`, run as `callbackAs`). */
const consent = async (
	agent: string,
	as: string,
	over: Partial<Grant> = {},
	callbackAs: string = as,
) => {
	nextGrant = grant(over);
	const started = await send("/manage/connections/start", {
		method: "POST",
		cookie: as,
		body: JSON.stringify({ agent }),
	});
	assert.equal(started.status, 200, "consent start");
	const { authorizeUrl } = await started.json();
	const authorized = await fetch(authorizeUrl, { redirect: "manual" });
	const back = new URL(authorized.headers.get("location") ?? "");
	return {
		call: () => send(`${back.pathname}${back.search}`, { cookie: callbackAs }),
		state: back.searchParams.get("state") ?? "",
		authorizeUrl: new URL(authorizeUrl),
	};
};
const resultOf = (response: Response) =>
	new URL(response.headers.get("location") ?? "x:/").hash;
const connect = async (
	agent: string,
	over: Partial<Grant> = {},
	as = operatorCookie,
) => resultOf(await (await consent(agent, as, over)).call());

// ---- 1: no connection -------------------------------------------------------
const none = await newAgent();
const asNone = await mcp(none.key);
{
	const approvalsBefore = await approvalCount();
	assert.match(
		await asNone(metaCall("tools.gmail.listMessages", {})),
		/ToolFailure/,
		"no connection: a read fails",
	);
	assert.match(
		await asNone(
			metaCall("tools.gmail.send", {
				to: ["bob@elsewhere.example"],
				subject: "hello",
				text: "hi",
			}),
		),
		/ToolFailure/,
		"no connection: a send fails",
	);
	assert.equal(hits.length, 0, "no connection: zero upstream dispatch");
	assert.equal(
		(
			await owner`SELECT count(*)::int AS n FROM gw_run WHERE outcome='running'`
		)[0].n,
		0,
		"no-connection-send: a refused enqueue leaves no run open",
	);
	assert.equal(
		await approvalCount(),
		approvalsBefore,
		"no connection: no approval row is queued",
	);
	assert.equal(
		await connections.resolveCredential({
			org: "alpha",
			subject: none.id,
			delegated: false,
		}),
		"",
		"a caller with no connection resolves nothing",
	);
}
pass("no-connection-is-unavailable-with-zero-dispatch");

// ---- 2: input never names an account --------------------------------------
{
	const before = await approvalCount();
	for (const extra of [
		{ from: "x@corp.example" },
		{ account: "x" },
		{ mailbox: "x" },
	])
		assert.match(
			await asNone(
				metaCall("tools.gmail.send", {
					to: ["bob@elsewhere.example"],
					subject: "s",
					text: "t",
					...extra,
				}),
			),
			/InvalidInput/,
			`rejected by schema: ${Object.keys(extra)}`,
		);
	assert.equal(await approvalCount(), before, "refused input queues nothing");
}
pass("input-naming-an-account-or-from-is-rejected-by-schema");

// ---- 3: consent start -------------------------------------------------------
{
	const noOrigin = await app.handler(
		new Request(`${origin}/manage/connections/start`, {
			method: "POST",
			headers: { cookie: operatorCookie, "content-type": "application/json" },
			body: JSON.stringify({ agent: none.id }),
		}),
	);
	assert.equal(noOrigin.status, 403, "no Origin, no consent");
	for (const [who, cookie, expected] of [
		["anonymous", undefined, 401],
		["no manage", viewerCookie, 403],
	] as const) {
		const refused = await send("/manage/connections/start", {
			method: "POST",
			...(cookie ? { cookie } : {}),
			body: JSON.stringify({ agent: none.id }),
		});
		assert.equal(
			refused.status,
			expected,
			`consent-start-authority: ${who} is refused`,
		);
	}
	for (const [who, cookie, expected] of [
		["anonymous", undefined, 401],
		["no manage", viewerCookie, 403],
	] as const) {
		const refused = await send("/manage/connections/callback?state=x&code=y", {
			...(cookie ? { cookie } : {}),
		});
		assert.equal(
			refused.status,
			expected,
			`consent-callback-authority: ${who} is refused`,
		);
	}
	const unknown = await send("/manage/connections/start", {
		method: "POST",
		cookie: operatorCookie,
		body: JSON.stringify({ agent: "no-such-agent" }),
	});
	const human = await send("/manage/connections/start", {
		method: "POST",
		cookie: operatorCookie,
		body: JSON.stringify({ agent: "operator2" }),
	});
	assert.equal(unknown.status, 404);
	assert.equal(
		await unknown.text(),
		await human.text(),
		"consent-start-parity: an unknown agent and a non-agent target are one answer",
	);
	assert.equal(
		(await owner`SELECT count(*)::int AS n FROM gw_connection_consent`)[0].n,
		0,
		"refused starts store no consent",
	);
	const started = await consent(none.id, operatorCookie);
	const q = started.authorizeUrl.searchParams;
	assert.equal(
		q.get("code_challenge_method"),
		"S256",
		"D5 pkce-s256: the authorize request uses an S256 challenge",
	);
	assert.equal(q.get("access_type"), "offline", "D5 offline access requested");
	assert.equal(q.get("prompt"), "consent", "D5 prompt=consent requested");
	assert.equal(
		q.get("redirect_uri"),
		`${origin}/manage/connections/callback`,
		"D5 the redirect is the fixed callback route",
	);
	assert.equal(
		q.get("scope"),
		"openid email https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send",
		"D3 requested-scopes: openid email, gmail.modify, gmail.send and nothing else",
	);
	assert.match(q.get("state") ?? "", /^[A-Za-z0-9_-]{43}$/);
	await owner`DELETE FROM gw_connection_consent`;
}
pass("consent-start-authority-and-authorize-request-shape");

// ---- 4: connect agent A; INV1 replay; INV4 encryption at rest --------------
const agentA = await newAgent();
const asA = await mcp(agentA.key);
let connectionA: Record<string, unknown>;
{
	const first = await consent(agentA.id, operatorCookie);
	const done = await first.call();
	assert.equal(done.status, 302);
	assert.equal(resultOf(done), "#connections=connected", "operator connects");
	assert.equal(
		done.headers.get("location"),
		`${origin}/#connections=connected`,
		"the post-consent redirect is the fixed path and a closed code",
	);
	connectionA = await connectionOf(agentA.id);
	// A connected agent resolves its own credential; the same agent reached
	// through a delegation resolves nothing and cannot even be linked.
	const ownWho = { org: "alpha", subject: agentA.id, delegated: false };
	assert.match(
		await connections.resolveCredential(ownWho),
		/^Bearer fx-access-/,
		"a connected caller resolves its own credential",
	);
	assert.equal(
		await connections.resolveCredential({ ...ownWho, delegated: true }),
		"",
		"D2 delegated-caller-resolves-nothing: a delegated caller never gets a credential",
	);
	assert.equal(
		await connections.link({ ...ownWho, delegated: true }),
		undefined,
		"D2 delegated-caller-resolves-nothing: a delegated caller cannot bind an approval",
	);
	assert.equal(
		await connections.resolveCredential({ ...ownWho, org: "beta" }),
		"",
		"D1 org-scoped-resolution: a caller of another org resolves nothing",
	);
	assert.equal(connectionA.state, "active");
	assert.equal(connectionA.external_subject, "alice@corp.example");
	assert.equal(connectionA.hosted_domain, allowedDomain);
	assert.equal(connectionA.identity_version, 1);
	assert.equal(connectionA.secret_version, 1);
	// INV1: a replay of the same state.
	const secretBefore = (await connectionOf(agentA.id)).secret_version;
	const connectionsBefore = await connectionCount();
	const tokenCallsBefore = tokenCalls.length;
	const replay = await first.call();
	assert.equal(
		resultOf(replay),
		"#connections=refused",
		"INV1 consent-replay-refused: a second callback with the same state is refused",
	);
	assert.equal(
		tokenCalls.length,
		tokenCallsBefore,
		"INV1 consent-replay-refused: a replayed state exchanges no code",
	);
	assert.equal(
		await connectionCount(),
		connectionsBefore,
		"INV1 consent-replay-refused: a replay links nothing",
	);
	assert.equal(
		(await connectionOf(agentA.id)).secret_version,
		secretBefore,
		"INV1 consent-replay-refused: a replay writes no secret",
	);
	assert.equal(
		await consentRowCount(first.state),
		0,
		"INV1 consent-replay-refused: the state stays consumed",
	);
	// The post-consent redirect is the fixed path and a closed code: nothing
	// in the request can steer it.
	const steered = await send(
		`/manage/connections/callback?code=x&state=${first.state}&return=${encodeURIComponent("https://evil.invalid/x")}`,
		{ cookie: operatorCookie },
	);
	assert.equal(
		steered.headers.get("location"),
		`${origin}/#connections=refused`,
		"D5 fixed-redirect: a return parameter never steers the post-consent redirect",
	);
	assert.ok(
		(await auditRows("connection.consent_refused")).some(
			(row) => row.payload.reason === "state_invalid",
		),
		"the replay is audited with a closed reason",
	);
	pass("consent-replay-refused-and-links-nothing");
	// INV4: no readable token material at rest.
	const cipher = String(
		(
			await owner`SELECT secret_cipher FROM gw_upstream_connection WHERE principal_id=${agentA.id}`
		)[0].secret_cipher,
	);
	const tokens = [...secrets].filter((secret) => secret.startsWith("fx-"));
	assert.ok(tokens.length >= 2, "fixture tokens exist");
	for (const secret of tokens)
		for (const form of [
			secret,
			Buffer.from(secret).toString("base64"),
			Buffer.from(secret).toString("hex"),
			Buffer.from(secret).toString("base64url"),
		])
			assert.equal(
				cipher.includes(form),
				false,
				"INV4 tokens-encrypted-at-rest: the DB row holds no readable token material",
			);
	assert.equal(
		(JSON.parse(cipher) as { alg?: string }).alg,
		"aes-256-gcm",
		"INV4 tokens-encrypted-at-rest: the row is an AES-256-GCM envelope",
	);
	const runtimeSql = postgres(process.env.SPIKE_RUNTIME_DSN as string, {
		max: 1,
		onnotice: () => {},
	});
	try {
		const outcome = (work: PromiseLike<unknown>) =>
			Promise.resolve(work).then(
				() => "executed",
				(error: { message?: string }) => String(error.message),
			);
		assert.match(
			await outcome(
				runtimeSql`DELETE FROM gw_upstream_connection WHERE id=${connectionA.id as string}`,
			),
			/permission denied/,
			"runtime-grants: the runtime role cannot DELETE a connection",
		);
		assert.match(
			await outcome(
				runtimeSql`UPDATE gw_upstream_connection SET principal_id='x' WHERE id=${connectionA.id as string}`,
			),
			/permission denied/,
			"runtime-grants: the runtime role cannot change a connection's owner",
		);
		assert.match(
			await outcome(
				runtimeSql`UPDATE gw_upstream_connection SET org='beta' WHERE id=${connectionA.id as string}`,
			),
			/permission denied/,
			"runtime-grants: the runtime role cannot change a connection's org",
		);
	} finally {
		await runtimeSql.end();
	}
	pass("tokens-encrypted-at-rest-and-runtime-grants-are-column-scoped");
}

// ---- 5: INV2 session mismatch; INV3 hd mismatch; token verification --------
const agentB = await newAgent();
{
	const connectionsBefore = await connectionCount();
	const tokenBefore = tokenCalls.length;
	const foreign = await consent(
		agentB.id,
		operatorCookie,
		{ email: "mallory@corp.example" },
		operator2Cookie,
	);
	assert.equal(
		resultOf(await foreign.call()),
		"#connections=refused",
		"INV2 foreign-session-links-nothing: another operator's session is refused",
	);
	assert.equal(
		await connectionCount(),
		connectionsBefore,
		"INV2 foreign-session-links-nothing: no connection is stored",
	);
	assert.equal(
		(await connectionOf(agentB.id)) === undefined,
		true,
		"INV2 foreign-session-links-nothing: the agent stays unconnected",
	);
	assert.equal(
		tokenCalls.length,
		tokenBefore,
		"INV2 foreign-session-links-nothing: the code is never exchanged",
	);
	assert.equal(
		await consentRowCount(foreign.state),
		0,
		"INV2 foreign-session-links-nothing: the state is consumed anyway",
	);
	assert.equal(
		resultOf(
			await send(`/manage/connections/callback?code=x&state=${foreign.state}`, {
				cookie: operatorCookie,
			}),
		),
		"#connections=refused",
		"the rightful operator cannot reuse a burnt state",
	);
	pass("foreign-browser-session-links-nothing-and-burns-state");

	for (const [name, over] of [
		[
			"hd on no allowlist",
			{ email: "mallory@evil.example", hd: "evil.example" },
		],
		["hd absent", { email: "mallory@gmail.com", hd: undefined }],
		[
			"email domain disagrees with hd",
			{ email: "mallory@evil.example", hd: allowedDomain },
		],
	] as const) {
		assert.equal(
			await connect(agentB.id, over),
			"#connections=refused",
			`INV3 hd-mismatch-links-nothing: ${name}`,
		);
		assert.equal(
			await connectionCount(),
			connectionsBefore,
			`INV3 hd-mismatch-links-nothing: ${name} stores nothing`,
		);
	}
	pass("hosted-domain-mismatch-links-nothing");

	for (const [name, over] of [
		["bad id-token signature", { badSignature: true }],
		["wrong audience", { aud: "someone-else" }],
		["expired id token", { expOffset: -3600 }],
		[
			"a required scope not granted",
			{
				scope: fullScope.replace(
					" https://www.googleapis.com/auth/gmail.send",
					"",
				),
			},
		],
		["no refresh token", { refreshToken: false }],
	] as const) {
		assert.equal(
			await connect(agentB.id, over),
			"#connections=refused",
			`consent-token-verification: ${name} is refused`,
		);
		assert.equal(
			await connectionCount(),
			connectionsBefore,
			`consent-token-verification: ${name} stores nothing`,
		);
	}
	// Wrong PKCE verifier: the provider refuses the exchange.
	nextGrant = grant();
	const started = await send("/manage/connections/start", {
		method: "POST",
		cookie: operatorCookie,
		body: JSON.stringify({ agent: agentB.id }),
	});
	const authorizeUrl = new URL((await started.json()).authorizeUrl);
	authorizeUrl.searchParams.set(
		"code_challenge",
		createHash("sha256").update("another-verifier").digest("base64url"),
	);
	const back = new URL(
		(await fetch(authorizeUrl, { redirect: "manual" })).headers.get(
			"location",
		) ?? "",
	);
	assert.equal(
		resultOf(
			await send(`${back.pathname}${back.search}`, { cookie: operatorCookie }),
		),
		"#connections=refused",
		"consent-token-verification: a wrong PKCE verifier is refused",
	);
	// An expired state.
	const stale = await consent(agentB.id, operatorCookie);
	await owner`UPDATE gw_connection_consent SET expires_at=now()-interval '1 minute'`;
	assert.equal(
		resultOf(await stale.call()),
		"#connections=refused",
		"consent-token-verification: an expired state is refused",
	);
	assert.equal(
		await connectionCount(),
		connectionsBefore,
		"consent-token-verification: nothing was stored by any refused consent",
	);
	pass("consent-token-verification-pkce-and-expiry-link-nothing");
}

// ---- 6: approval-gated send (INV7), injection, retry bounds ----------------
const mimeOf = (hit: Hit) => {
	const raw = (JSON.parse(hit.body) as { raw?: unknown }).raw;
	assert.equal(
		typeof raw,
		"string",
		"INV7 send-dispatches-once-with-server-built-mime: the upstream receives built MIME in `raw`",
	);
	return Buffer.from(raw as string, "base64url").toString("utf8");
};
const sendInput = {
	to: ["bob@elsewhere.example"],
	cc: ["carol@elsewhere.example"],
	subject: "hello there",
	text: "line one\nline two",
};
let sendBinding = "";
{
	const first = await asA(metaCall("tools.gmail.send", sendInput));
	assert.match(first, /approval-required/);
	const id = requestIdOf(first);
	assert.equal(sends().length, 0, "zero sends while pending");
	const [pending] =
		await owner`SELECT state,binding,projection FROM gw_tool_approval WHERE id=${id}`;
	assert.equal(pending.state, "pending");
	assert.equal(
		pending.projection.mailbox,
		"alice@corp.example",
		"the approval projection shows the mailbox",
	);
	assert.equal(
		pending.projection.to,
		"bob@elsewhere.example",
		"the approval projection shows the recipients",
	);
	assert.doesNotMatch(
		JSON.stringify(pending.projection),
		/line one|hello there/,
		"the approval projection never shows the subject or text",
	);
	sendBinding = pending.binding;
	assert.match(sendBinding, /^[a-f0-9]{64}$/);
	assert.equal((await decide(id, "accept")).status, 200);
	assert.equal(sends().length, 0, "approval alone sends nothing");
	assert.match(
		await resume(asA, id),
		/completed/,
		"INV7 send-dispatches-once-with-server-built-mime: the approved send completes",
	);
	assert.equal(
		sends().length,
		1,
		"INV7 send-dispatches-once-with-server-built-mime: exactly one upstream send",
	);
	const hit = sends()[0];
	assert.match(hit.auth, /^Bearer fx-access-/);
	const mime = mimeOf(hit);
	assert.match(
		mime,
		/^From: alice@corp\.example\r\nTo: bob@elsewhere\.example\r\nCc: carol@elsewhere\.example\r\nSubject: hello there\r\n/,
		"INV7 send-dispatches-once-with-server-built-mime: From is the connection mailbox",
	);
	assert.match(mime, /Content-Transfer-Encoding: base64/);
	assert.equal(
		Buffer.from(
			(mime.split("\r\n\r\n")[1] ?? "").replace(/\r\n/g, ""),
			"base64",
		).toString("utf8"),
		"line one\r\nline two",
		"INV7 send-dispatches-once-with-server-built-mime: the body is the typed text",
	);
	assert.match(await resume(asA, id), /settled/);
	assert.equal(sends().length, 1, "a second resume never sends again");
	pass("send-dispatches-once-with-server-built-mime");

	// The binding field carries the connection identity, not its secret.
	const second = requestIdOf(
		await asA(metaCall("tools.gmail.send", sendInput)),
	);
	const [again] =
		await owner`SELECT binding FROM gw_tool_approval WHERE id=${second}`;
	assert.equal(
		again.binding,
		sendBinding,
		"INV7 binding-carries-approval-link: same connection identity, same binding",
	);
	await decide(second, "decline");
	await owner`UPDATE gw_upstream_connection SET expires_at=now()-interval '1 hour' WHERE principal_id=${agentA.id}`;
	const versionBefore = (await connectionOf(agentA.id)).secret_version;
	assert.match(
		await asA(metaCall("tools.gmail.listMessages", {})),
		/m1/,
		"an expired access token refreshes and the read goes through",
	);
	const refreshed = await connectionOf(agentA.id);
	assert.equal(refreshed.secret_version, versionBefore + 1);
	assert.equal(
		refreshed.identity_version,
		1,
		"a refresh never moves identity_version",
	);
	const third = requestIdOf(await asA(metaCall("tools.gmail.send", sendInput)));
	const [afterRefresh] =
		await owner`SELECT binding FROM gw_tool_approval WHERE id=${third}`;
	assert.equal(
		afterRefresh.binding,
		sendBinding,
		"INV7 binding-carries-approval-link: a refresh does not change the binding",
	);
	await decide(third, "decline");
	pass("binding-is-identity-not-secret-and-refresh-keeps-it");
}
{
	// Injection and oversize are refused before approval, run and audit.
	const approvalsBefore = await approvalCount();
	const runsBefore = (await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n;
	const auditBefore = (
		await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind IN ('call.admit','tool.approval.enqueue')`
	)[0].n;
	for (const [name, input] of [
		[
			"CRLF in the subject",
			{ ...sendInput, subject: "hi\r\nBcc: evil@elsewhere.example" },
		],
		["LF in the subject", { ...sendInput, subject: "hi\nX-Injected: 1" }],
		[
			"header text in a recipient",
			{ ...sendInput, to: ["a@b.example>\r\nBcc: evil@x.example"] },
		],
		[
			"a display name in a recipient",
			{ ...sendInput, to: ["Bob <bob@elsewhere.example>"] },
		],
		["a text over the schema bound", { ...sendInput, text: "x".repeat(3001) }],
		["a MIME over the size bound", { ...sendInput, text: "é".repeat(2900) }],
		["an empty recipient list", { ...sendInput, to: [] }],
	] as const)
		assert.match(
			await asA(metaCall("tools.gmail.send", input)),
			/InvalidInput/,
			`send-input-refusals: ${name} is refused before approval`,
		);
	assert.equal(
		await approvalCount(),
		approvalsBefore,
		"send-input-refusals: refusals queue nothing",
	);
	assert.equal(
		(await owner`SELECT count(*)::int AS n FROM gw_run`)[0].n,
		runsBefore,
		"send-input-refusals: refusals open no run",
	);
	assert.equal(
		(
			await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind IN ('call.admit','tool.approval.enqueue')`
		)[0].n,
		auditBefore,
		"send-input-refusals: refusals write no admission audit",
	);
	pass("typed-send-refuses-injection-and-oversize-before-approval");
}
{
	// 401 -> one refreshed retry: two upstream attempts, one send. Any other
	// refusal is never retried.
	sendMode = "unauthorized-once";
	unauthorizedServed = 0;
	const before = sends().length;
	const queued = requestIdOf(
		await asA(metaCall("tools.gmail.send", sendInput)),
	);
	await decide(queued, "accept");
	assert.match(
		await resume(asA, queued),
		/completed/,
		"upstream-401-retries-once: the retried send completes",
	);
	const attempts = sends().slice(before);
	assert.equal(
		attempts.length,
		2,
		"upstream-401-retries-once: two upstream attempts",
	);
	assert.notEqual(
		attempts[0].auth,
		attempts[1].auth,
		"upstream-401-retries-once: the retry carries a refreshed credential",
	);
	sendMode = "bad-request";
	const beforeBad = sends().length;
	const bad = requestIdOf(await asA(metaCall("tools.gmail.send", sendInput)));
	await decide(bad, "accept");
	assert.doesNotMatch(await resume(asA, bad), /completed/);
	assert.equal(
		sends().length - beforeBad,
		1,
		"upstream-400-never-retries: exactly one attempt",
	);
	sendMode = "ok";
	pass("upstream-401-retries-once-and-other-refusals-never-retry");
}
{
	// PR489-R1-2: a 401 is a definite refusal — nothing ran — so when the
	// refreshed credential then cannot be resolved, the approval settles
	// failed, never outcome_unknown: the operator is never asked to
	// reconcile a send that certainly did not happen.
	sendMode = "unauthorized-once";
	unauthorizedServed = 0;
	refreshMode = "invalid_grant";
	const before = sends().length;
	const refreshesBefore = refreshCalls();
	const queued = requestIdOf(
		await asA(metaCall("tools.gmail.send", sendInput)),
	);
	await decide(queued, "accept");
	const answer = await resume(asA, queued);
	assert.doesNotMatch(
		answer,
		/outcome-unknown/,
		"upstream-401-refresh-failure: never outcome_unknown",
	);
	assert.doesNotMatch(answer, /completed/);
	assert.equal(
		sends().length - before,
		1,
		"upstream-401-refresh-failure: exactly one attempt (the refused 401)",
	);
	assert.equal(
		refreshCalls() - refreshesBefore,
		1,
		"upstream-401-refresh-failure: one refresh was attempted",
	);
	assert.equal(
		(await owner`SELECT state FROM gw_tool_approval WHERE id=${queued}`)[0]
			.state,
		"failed",
		"upstream-401-refresh-failure: the approval settles failed",
	);
	sendMode = "ok";
	refreshMode = "ok";
	// The refresh refusal marked the connection refresh_failed; the operator
	// reconnects it (the same mailbox, so identity_version is unchanged) so
	// the following stages start from an active connection again.
	assert.equal(
		await connect(agentA.id),
		"#connections=connected",
		"upstream-401-refresh-failure: the operator reconnects the failed connection",
	);
	assert.equal(
		(await connectionOf(agentA.id)).state,
		"active",
		"upstream-401-refresh-failure: the reconnect restores an active connection",
	);
	pass("upstream-401-with-unresolvable-refresh-settles-failed");
}

// ---- 7: reconnect in place; a changed mailbox fails a pending approval -----
{
	const idBefore = connectionA.id as string;
	const pending = requestIdOf(
		await asA(metaCall("tools.gmail.send", sendInput)),
	);
	await decide(pending, "accept");
	const identityBefore = (await connectionOf(agentA.id)).identity_version;
	assert.equal(
		await connect(agentA.id),
		"#connections=connected",
		"reconnect-in-place: an operator reconnects the same agent",
	);
	const reconnected = await connectionOf(agentA.id);
	assert.equal(reconnected.id, idBefore, "reconnect keeps the row id");
	assert.equal(
		reconnected.identity_version,
		identityBefore,
		"reconnecting the same mailbox keeps identity_version",
	);
	assert.equal(
		(
			await owner`SELECT count(*)::int AS n FROM gw_upstream_connection WHERE principal_id=${agentA.id}`
		)[0].n,
		1,
		"reconnect upserts, it never adds a second row",
	);
	const sentBefore = sends().length;
	assert.match(
		await resume(asA, pending),
		/completed/,
		"reconnecting the same mailbox keeps the pending approval valid",
	);
	assert.equal(sends().length, sentBefore + 1);
	const stale = requestIdOf(await asA(metaCall("tools.gmail.send", sendInput)));
	await decide(stale, "accept");
	assert.equal(
		await connect(agentA.id, { email: "bob@corp.example" }),
		"#connections=connected",
		"reconnect-in-place: an operator reconnects a different mailbox",
	);
	const changed = await connectionOf(agentA.id);
	assert.equal(changed.id, idBefore, "a new mailbox still reuses the row");
	assert.equal(
		changed.identity_version,
		identityBefore + 1,
		"reconnect-identity: a new mailbox bumps identity_version",
	);
	const sentMid = sends().length;
	assert.doesNotMatch(
		await resume(asA, stale),
		/completed/,
		"mailbox-change-fails-pending-approval: the pending approval fails",
	);
	assert.equal(
		sends().length,
		sentMid,
		"mailbox-change-fails-pending-approval: zero dispatch",
	);
	assert.ok(
		(await auditRows("tool.approval.claim_denied")).length >= 1,
		"mailbox-change-fails-pending-approval: the refusal is audited",
	);
	pass("reconnect-upserts-in-place-and-mailbox-change-fails-approval");
}

// ---- 8: two waiters, one token call ---------------------------------------
{
	await owner`UPDATE gw_upstream_connection SET expires_at=now()-interval '1 hour' WHERE principal_id=${agentA.id}`;
	const before = refreshCalls();
	const who = { org: "alpha", subject: agentA.id, delegated: false };
	const hold = holdRefreshes();
	try {
		const one = connections.resolveCredential(who);
		while (refreshCalls() === before)
			await new Promise((resolve) => setTimeout(resolve, 10));
		// The first token call is parked at the provider; the second waiter
		// arrives while it is in flight.
		const two = connections.resolveCredential(who);
		await new Promise((resolve) => setTimeout(resolve, 300));
		hold.release();
		const [first, second] = await Promise.all([one, two]);
		assert.match(first, /^Bearer fx-access-/, "the first waiter is served");
		assert.equal(
			first,
			second,
			"refresh-single-flight: both waiters get the same refreshed credential",
		);
		assert.equal(
			refreshCalls() - before,
			1,
			"refresh-single-flight: two waiters, one token call",
		);
	} finally {
		hold.release();
		refreshHold = undefined;
	}
	pass("refresh-two-waiters-one-token-call");
}

// ---- 8a: a caller abort ends only its own wait ----------------------------
{
	await owner`UPDATE gw_upstream_connection SET expires_at=now()-interval '1 hour' WHERE principal_id=${agentA.id}`;
	const before = refreshCalls();
	const versionBefore = (await connectionOf(agentA.id)).secret_version;
	const who = { org: "alpha", subject: agentA.id, delegated: false };
	const hold = holdRefreshes();
	try {
		const stayer = connections.resolveCredential(who);
		while (refreshCalls() === before)
			await new Promise((resolve) => setTimeout(resolve, 10));
		const leaving = new AbortController();
		const leaver = connections.resolveCredential(
			who,
			undefined,
			leaving.signal,
		);
		leaving.abort();
		assert.equal(
			await Promise.race([
				leaver.then(
					() => "resolved",
					(error: { reason?: string }) => String(error.reason),
				),
				new Promise<string>((resolve) =>
					setTimeout(() => resolve("still waiting"), 2000),
				),
			]),
			"cancelled",
			"refresh-caller-abort: a leaving caller ends only its own wait",
		);
		hold.release();
		assert.match(await stayer, /^Bearer fx-access-/);
		assert.equal(
			(await connectionOf(agentA.id)).secret_version,
			versionBefore + 1,
			"refresh-caller-abort: the server-side refresh finished",
		);
	} finally {
		hold.release();
		refreshHold = undefined;
	}
	pass("refresh-caller-abort-ends-only-its-own-wait");
}

// ---- 8b: trash and untrash are approval-gated, typed by id --------------------
{
	const asAgain = asA;
	for (const operation of ["trash", "untrash"] as const) {
		const queued = requestIdOf(
			await asAgain(metaCall(`tools.gmail.${operation}`, { id: "m1" })),
		);
		const [row] =
			await owner`SELECT projection FROM gw_tool_approval WHERE id=${queued}`;
		assert.equal(
			row.projection.message,
			"m1",
			`gmail-${operation}: the approval projection shows the message id`,
		);
		const gateBefore: number = hits.length;
		await decide(queued, "accept");
		assert.equal(
			hits.length,
			gateBefore,
			`gmail-${operation}: approval alone sends nothing`,
		);
		assert.match(await resume(asAgain, queued), /completed/);
		assert.equal(hits.length, gateBefore + 1);
		assert.match(
			hits[hits.length - 1].path,
			new RegExp(`/gmail/v1/users/me/messages/m1/${operation}$`),
			`gmail-${operation}: one POST to the message's ${operation} path`,
		);
	}
	await asA(metaCall("tools.gmail.listMessages", { maxResults: 2 }));
	assert.match(
		hits[hits.length - 1].query,
		/maxResults=2/,
		"gmail-list: the typed maxResults reaches the upstream query",
	);
	pass("trash-untrash-and-list-are-typed-and-gated");
}

// ---- 9: INV5 refresh rotation lost commit -> reaper -----------------------
const agentD = await newAgent();
{
	assert.equal(
		await connect(agentD.id, { email: "dora@corp.example" }),
		"#connections=connected",
	);
	const asD = await mcp(agentD.key);
	const d = await connectionOf(agentD.id);
	// An approval accepted while the connection was healthy.
	const acceptedBeforeFailure = requestIdOf(
		await asD(metaCall("tools.gmail.send", sendInput)),
	);
	await decide(acceptedBeforeFailure, "accept");
	// The same typed request from a different connection binds differently.
	const dSend = requestIdOf(await asD(metaCall("tools.gmail.send", sendInput)));
	const [dRow] =
		await owner`SELECT binding FROM gw_tool_approval WHERE id=${dSend}`;
	assert.notEqual(
		dRow.binding,
		sendBinding,
		"INV7 binding-carries-approval-link: another connection's identity binds differently",
	);
	await decide(dSend, "decline");
	await owner.unsafe(`
		CREATE OR REPLACE FUNCTION gw_block_secret_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture: secret commit blocked'; END $$;
		CREATE TRIGGER gw_block_secret_commit BEFORE UPDATE OF secret_cipher ON gw_upstream_connection FOR EACH ROW
		WHEN (OLD.state='active' AND NEW.state='active' AND NEW.secret_version=OLD.secret_version+1 AND NEW.id='${d.id}') EXECUTE FUNCTION gw_block_secret_commit();`);
	try {
		await owner`UPDATE gw_upstream_connection SET expires_at=now()-interval '1 hour' WHERE id=${d.id}`;
		const refreshesBefore = refreshCalls();
		const hitsBefore = hits.length;
		assert.match(
			await asD(metaCall("tools.gmail.listMessages", {})),
			/ToolFailure/,
			"a lost commit fails the call",
		);
		assert.equal(
			refreshCalls() - refreshesBefore,
			1,
			"the provider rotated the refresh token exactly once",
		);
		const stuck = await connectionOf(agentD.id);
		assert.notEqual(
			stuck.refresh_intent_at,
			null,
			"INV5 lost-commit-reaped: the refresh intent was committed before the token call",
		);
		assert.equal(
			stuck.secret_version,
			d.secret_version,
			"no partial secret write",
		);
		assert.match(
			await asD(metaCall("tools.gmail.listMessages", {})),
			/ToolFailure/,
		);
		assert.equal(
			refreshCalls() - refreshesBefore,
			1,
			"the former refresh token is not replayed",
		);
		assert.equal(hits.length, hitsBefore, "zero dispatch with either token");
		await owner`UPDATE gw_upstream_connection SET refresh_intent_at=now()-interval '1 hour' WHERE id=${d.id}`;
		// The shipped maintenance loop runs the reaper (every few seconds);
		// poll for the effect, never call it directly.
		for (
			let wait = 0;
			wait < 400 && (await connectionOf(agentD.id)).state !== "refresh_failed";
			wait++
		)
			await new Promise((resolve) => setTimeout(resolve, 100));
		const repaired = await connectionOf(agentD.id);
		assert.equal(
			repaired.state,
			"refresh_failed",
			"INV5 lost-commit-reaped: the connection is marked refresh_failed by the maintenance loop",
		);
		assert.equal(
			repaired.secret_cipher,
			null,
			"INV5 lost-commit-reaped: the secret is cleared",
		);
		assert.equal(repaired.fault_code, "refresh_commit_lost");
		assert.equal(
			repaired.refresh_intent_at,
			null,
			"INV5 lost-commit-reaped: no half-state intent remains",
		);
		assert.ok(
			(await auditRows("connection.refresh_failed")).some(
				(row) =>
					row.payload.connection === d.id &&
					row.payload.fault === "refresh_commit_lost",
			),
			"INV5 lost-commit-reaped: the transition is audited",
		);
		assert.match(
			await asD(metaCall("tools.gmail.listMessages", {})),
			/ToolFailure/,
		);
		assert.equal(hits.length, hitsBefore, "zero dispatch after the reaper ran");
		// The accepted approval cannot be claimed against a failed connection.
		assert.doesNotMatch(await resume(asD, acceptedBeforeFailure), /completed/);
		assert.equal(
			(
				await owner`SELECT state FROM gw_tool_approval WHERE id=${acceptedBeforeFailure}`
			)[0].state,
			"approved",
			"approval-fails-when-connection-not-active: the claim is refused and the row stays approved",
		);
		assert.equal(
			hits.length,
			hitsBefore,
			"approval-fails-when-connection-not-active: zero dispatch",
		);
	} finally {
		await owner.unsafe(
			"DROP TRIGGER IF EXISTS gw_block_secret_commit ON gw_upstream_connection",
		);
	}
	assert.equal(
		await connect(agentD.id, { email: "dora@corp.example" }),
		"#connections=connected",
		"an operator can reconnect a refresh_failed connection in place",
	);
	assert.equal((await connectionOf(agentD.id)).state, "active");
	// A provider-side revocation shows up as refresh_failed, never a retry.
	refreshMode = "invalid_grant";
	await owner`UPDATE gw_upstream_connection SET expires_at=now()-interval '1 hour' WHERE id=${d.id}`;
	assert.match(
		await asD(metaCall("tools.gmail.listMessages", {})),
		/ToolFailure/,
	);
	refreshMode = "ok";
	const revoked = await connectionOf(agentD.id);
	assert.equal(revoked.state, "refresh_failed");
	assert.equal(revoked.fault_code, "invalid_grant");
	assert.equal(revoked.secret_cipher, null);
	pass("refresh-lost-commit-is-repaired-by-the-reaper");
}

// ---- 10: INV6 disconnect through the cancel primitive ---------------------
{
	const idA = (await connectionOf(agentA.id)).id as string;
	const pending = requestIdOf(
		await asA(metaCall("tools.gmail.send", sendInput)),
	);
	const accepted = requestIdOf(
		await asA(metaCall("tools.gmail.send", sendInput)),
	);
	await decide(accepted, "accept");
	const sentBefore = sends().length;
	// Self-verifying: every not-yet-claimed approval this agent holds, counted
	// from the table (an earlier stage can leave an approved row behind).
	const open =
		await owner`SELECT id FROM gw_tool_approval WHERE actor=${agentA.id} AND state IN ('pending','approved')`;
	assert.ok(
		open.some((r) => r.id === pending) && open.some((r) => r.id === accepted),
		"both of this stage's approvals are open before disconnect",
	);
	for (const [who, cookie, expected] of [
		["anonymous", undefined, 401],
		["no manage", viewerCookie, 403],
	] as const) {
		const refused = await send(`/manage/connections/${idA}/disconnect`, {
			method: "POST",
			...(cookie ? { cookie } : {}),
			body: "{}",
		});
		assert.equal(
			refused.status,
			expected,
			`disconnect-authority: ${who} is refused`,
		);
	}
	assert.equal((await connectionOf(agentA.id)).state, "active");
	const done = await send(`/manage/connections/${idA}/disconnect`, {
		method: "POST",
		cookie: operatorCookie,
		body: "{}",
	});
	assert.equal(done.status, 200);
	assert.deepEqual(
		await done.json(),
		{ cancelled: open.length },
		"disconnect cancels every open approval of the connection",
	);
	assert.equal(
		(
			await owner`SELECT count(*)::int AS n FROM gw_tool_approval WHERE actor=${agentA.id} AND state IN ('pending','approved')`
		)[0].n,
		0,
		"INV6 disconnect-is-terminal-and-audited: no open approval survives a disconnect",
	);
	const row = await connectionOf(agentA.id);
	assert.equal(
		row.state,
		"disabled",
		"INV6 disconnect-is-terminal-and-audited: the row is terminal",
	);
	assert.equal(
		row.secret_cipher,
		null,
		"INV6 disconnect-is-terminal-and-audited: the secret is cleared",
	);
	for (const { id } of open) {
		const [approval] =
			await owner`SELECT state,decided_by FROM gw_tool_approval WHERE id=${id}`;
		assert.equal(
			approval.state,
			"cancelled",
			"INV6 disconnect-is-terminal-and-audited: pending approvals are cancelled",
		);
		assert.equal(
			approval.decided_by,
			"gateway-internal",
			"INV6 disconnect-is-terminal-and-audited: cancelled through the S2b primitive (its decider)",
		);
	}
	const cancels =
		await owner`SELECT payload FROM gw_audit WHERE kind='tool.approval.cancel' AND payload->>'approval' = ANY(${open.map((r) => r.id as string)})`;
	assert.equal(
		cancels.length,
		open.length,
		"INV6 disconnect-is-terminal-and-audited: each cancel carries the primitive's audit row",
	);
	assert.ok(
		cancels.every(
			(c) =>
				c.payload.deciderKind === "system" && c.payload.internal === "true",
		),
		"INV6 disconnect-is-terminal-and-audited: the decider audit is the system kind",
	);
	assert.equal(
		(await auditRows("connection.disconnect")).filter(
			(r) => r.payload.connection === idA,
		).length,
		1,
		"INV6 disconnect-is-terminal-and-audited: one disconnect audit",
	);
	assert.match(await resume(asA, accepted), /cancelled/);
	assert.equal(sends().length, sentBefore, "zero dispatch after disconnect");
	assert.match(
		await asA(metaCall("tools.gmail.send", sendInput)),
		/ToolFailure/,
		"a disconnected agent can neither queue nor send",
	);
	const again = await send(`/manage/connections/${idA}/disconnect`, {
		method: "POST",
		cookie: operatorCookie,
		body: "{}",
	});
	assert.equal(again.status, 200);
	assert.equal(
		(await auditRows("connection.disconnect")).filter(
			(r) => r.payload.connection === idA,
		).length,
		1,
		"a second disconnect audits nothing more",
	);
	const unknown = await send(
		`/manage/connections/${crypto.randomUUID()}/disconnect`,
		{ method: "POST", cookie: operatorCookie, body: "{}" },
	);
	const malformed = await send("/manage/connections/not-an-id/disconnect", {
		method: "POST",
		cookie: operatorCookie,
		body: "{}",
	});
	assert.equal(unknown.status, 404);
	assert.equal(
		await unknown.text(),
		await malformed.text(),
		"disconnect-parity: an unknown id and a malformed id are one answer",
	);
	pass("disconnect-is-terminal-audited-and-cancels-through-the-primitive");
}

// ---- 11: no secret appears anywhere ---------------------------------------
{
	const list = await (
		await send("/manage/connections", { cookie: operatorCookie })
	).json();
	assert.equal(
		list.connections.length,
		await connectionCount(),
		"the operator list shows every connection of the org, and only those",
	);
	assert.equal(
		JSON.stringify(list).includes("secret_cipher"),
		false,
		"the operator list names no secret column",
	);
	// Let the audit exporter deliver at least one batch to the fixture sink.
	for (let wait = 0; wait < 100 && otlp.length === 0; wait++)
		await new Promise((resolve) => setTimeout(resolve, 100));
	assert.ok(otlp.length > 0, "the OTLP export reached the fixture sink");
	const haystack = [
		...observed,
		...otlp,
		JSON.stringify(await owner`SELECT * FROM gw_audit`),
		JSON.stringify(
			await owner`SELECT projection,envelope,operation FROM gw_tool_approval`,
		),
		JSON.stringify(await owner`SELECT * FROM gw_connection_consent`),
		JSON.stringify(
			await owner`SELECT id,org,principal_id,provider,external_subject,hosted_domain,scopes,state,fault_code FROM gw_upstream_connection`,
		),
	].join("\n");
	assert.ok(secrets.size >= 6, "the scan covered many fixture secrets");
	for (const secret of secrets)
		assert.equal(
			haystack.includes(secret),
			false,
			"INV4 tokens-encrypted-at-rest: no fixture secret appears in any output, audit row, export or projection",
		);
	pass("no-fixture-secret-appears-in-any-output-audit-or-projection");
}

// ---- 12: the maintenance fixes ----------------------------------------------
{
	// PR489-R1-1: the shipped tick reaps connections with no approval host at
	// all — a Gmail-only gateway. This is the same factory the loop runs,
	// driven directly with approvals absent; the lost-commit effect itself is
	// proven against the shipped loop in the reaper stage above.
	let reaped = 0;
	await maintenanceTick({
		audit: { exportOnce: async () => {} },
		approvals: undefined,
		connections: { reap: async () => void reaped++ },
		store: app.store,
		warn: () => {},
	})();
	assert.equal(
		reaped,
		1,
		"maintenance-tick-without-approvals: connection reaping runs with no approval host",
	);
	pass("connection-reaping-runs-without-an-approval-host");
}
{
	// PR489-R1-4: the stale-intent threshold must dominate the token timeout,
	// or the reaper can clear a secret mid-refresh and permanently drop the
	// rotated token. The configuration itself is refused at construction.
	const config = (
		over: Partial<UpstreamConnectionConfig> = {},
	): UpstreamConnectionConfig => ({
		org: "alpha",
		key: Buffer.alloc(32, 9),
		clientId,
		clientSecret,
		hostedDomains: [allowedDomain],
		redirectUri: `${fixtureOrigin}/callback`,
		endpoints: {
			authorize: `${fixtureOrigin}/authorize`,
			token: `${fixtureOrigin}/token`,
			jwks: `${fixtureOrigin}/jwks`,
			issuer: googleIssuer,
		},
		...over,
	});
	assert.throws(
		() =>
			upstreamConnections(
				app.store,
				undefined,
				config({
					refreshStaleSeconds: 1,
					timeoutMillis: 5000,
				}),
			),
		/refreshStaleSeconds must exceed/,
		"connection-config-guard: staleSeconds <= timeoutMillis is refused",
	);
	// The default configuration (30 s stale, 5 s timeout) constructs.
	assert.doesNotThrow(
		() => upstreamConnections(app.store, undefined, config()),
		"connection-config-guard: the default configuration constructs",
	);
	pass("connection-config-requires-stale-above-token-timeout");
}

console.log(`DONE ${checks.length} checks`);
await app.dispose();
fixture.stop(true);
await owner.end();
