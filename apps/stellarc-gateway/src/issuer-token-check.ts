import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { getMigrations } from "better-auth/db/migration";
import { Effect } from "effect";
import { SignJWT } from "jose";
import { Pool } from "pg";
import postgres from "postgres";
import { z } from "zod";
import { gatewayAuth } from "../../../packages/core-auth/src/auth";
import { bindIdentity } from "../../../packages/core-auth/src/database";
import { bindGatewayIssuer } from "../../../packages/core-auth/src/issuer-binding";
import {
	issuerConfig,
	issuerTokens,
} from "../../../packages/core-auth/src/issuer-tokens";
import {
	gatewaySchema,
	gatewayStore,
	type Principal,
} from "../../../packages/core-auth/src/store";
import { toolApprovalSchema } from "../../../packages/core-auth/src/tool-approval-schema";
import { migrate } from "../../../packages/db/src/migrate";
import {
	Authz,
	AuthzLive,
	authzIssuer,
	KERNEL_APP,
	kernelIssuer,
} from "../../../packages/domain/src/authz";
import { writeProbe } from "../../../packages/domain/src/index";
import { ShapeEngine } from "../../../packages/sync/src/index";
import { TelemetryTest } from "../../../packages/telemetry/src/index";
import { foundationHandler } from "../../stellarc-api/src/http";
import {
	browserOrigin,
	browserSignIn,
	withoutCors,
} from "../../stellarc-api/src/sign-in";
import { authApps } from "../../stellarc-auth/src/apps";
import { openDatabase } from "../../stellarc-auth/src/db";
import { stellarcIssuer } from "../../stellarc-auth/src/issuer";
import { stellarcAuthApp } from "../../stellarc-auth/src/main";
import { migrateAuth } from "../../stellarc-auth/src/migrate";
import { loadSecrets } from "../../stellarc-auth/src/secrets";
import { configuredIntegration } from "../../toolgw/src/integrations";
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
const countTokensEndpoint = `${messagesEndpoint}/count_tokens`;
const resendEndpoint = "https://api.resend.com/domains";
const resendSecret = "only-the-intercepted-resend-may-see-this";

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
const ownerAuthDb = await openDatabase(
	withDatabase(ownerDsn, "stellarc_auth"),
	{ maxConnections: 2 },
);
const ownerAuthPool = new Pool({
	connectionString: withDatabase(ownerDsn, "stellarc_auth"),
	max: 2,
});

// ---- Issuer bootstrap (as in the Stellarc Auth check-harness) ----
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
	sql: ownerAuthDb.sql,
	runtimeRole: roleName,
});
const authSecrets = await loadSecrets(ownerAuthDb.sql, authSecret);
const bootstrap = stellarcIssuer({
	origin: authOrigin,
	secrets: authSecrets,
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
const ownerApps = authApps(ownerAuthDb.sql, {
	issuerOrigin: authOrigin,
	hashSecret: (v) => Promise.resolve(authSecrets.hashClientSecret(v)),
});
await ownerApps.pinPlatformOrg("platform-org");
await migrateAuth({
	origin: authOrigin,
	secret: authSecret,
	database: ownerAuthPool,
	sql: ownerAuthDb.sql,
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
	// As a browser on the issuer's own page.
	if (headers.has("cookie")) headers.set("sec-fetch-site", "same-origin");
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
/** Strangers with sign-in and token forms that never end: every place at the
 * issuer that is not kept for Apps. They hold them for five seconds. */
function floodIssuer() {
	const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
	const answers = Array.from({ length: 100 }, (_, i) =>
		live().handler(
			new Request(
				`${authOrigin}${i % 2 ? "/v1/sign-in" : "/api/auth/oauth2/token"}`,
				{
					method: "POST",
					headers: {
						origin: authOrigin,
						"content-type": "application/x-www-form-urlencoded",
					},
					body: new ReadableStream<Uint8Array>({
						start: (controller) => void bodies.push(controller),
					}),
					duplex: "half",
				} as RequestInit,
			),
		),
	);
	return {
		/** They hold them now. */
		async full() {
			await expect(await authCall("GET", "/v1/sign-in"), 429);
		},
		async end() {
			for (const body of bodies)
				try {
					body.close();
				} catch {
					// Refused at once, so nobody reads it.
				}
			await Promise.all(answers);
			await expect(await authCall("GET", "/v1/sign-in"), 400);
		},
	};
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
	instance: string;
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
/** The platform owner, with the browser session that added the app. */
const [{ id: ownerSession }] = await ownerAuth`
	SELECT id FROM session WHERE "userId" = 'owner-user' LIMIT 1`;
const platformOwner = { sub: "owner-user", sid: String(ownerSession) };
/** What an org may be granted from now on, whatever it was before. */
const setCeiling = (org: string, body: { permissions: string[] }) =>
	apps.setCeiling(platformOwner, org, body, { match: "*" });
/** What a role grants from now on, whether the org had it or not. */
const setRole = (org: string, role: string, permissions: string[]) => {
	const set = (sent: { match: string } | { noneMatch: string }) =>
		apps.setRole(platformOwner, org, role, { permissions }, sent);
	return set({ match: "*" }).catch((error) => {
		if (error?.reason !== "unknown_role") throw error;
		return set({ noneMatch: "*" });
	});
};
await setCeiling("acme", {
	permissions: ["gateway:llm:stream", "gateway:mcp:status"],
});
await setRole("acme", "engineer", ["gateway:llm:stream", "gateway:mcp:status"]);
console.log("PASS issuer-bootstrapped-gateway-provisioned-and-granted");

// ---- Gateway database and fixture, against the OTHER database ----
// An S2-era principal table (no origin column) with a row already in it: the
// schema must add the issuer marker in place and keep that row. That is
// judged the moment the schema has run, before anything below needs the
// column: with that ALTER gone nothing below runs, so an S3 case is reached
// only here. The final assert reads what it records.
await owner.unsafe(
	`CREATE TABLE gw_principal(id text PRIMARY KEY,kind text NOT NULL CHECK(kind IN ('human','agent')),org text NOT NULL,subject text UNIQUE,enabled boolean NOT NULL DEFAULT true,permissions jsonb NOT NULL)`,
);
await owner`INSERT INTO gw_principal(id,kind,org,subject,permissions) VALUES ('legacy-agent','agent','acme','legacy','["llm:stream"]')`;
const early: string[] = [];
const legacyTable = async () => {
	try {
		// The table above was created as S2 wrote it, with one row already
		// in it, before the schema ran (twice).
		const [column] =
			await owner`SELECT data_type,is_nullable,column_default FROM information_schema.columns WHERE table_name='gw_principal' AND column_name='origin'`;
		assert.deepEqual(
			column,
			{
				data_type: "text",
				is_nullable: "NO",
				column_default: "'local'::text",
			},
			"origin column",
		);
		const [legacy] =
			await owner`SELECT kind,origin FROM gw_principal WHERE id='legacy-agent'`;
		assert.deepEqual(
			legacy,
			{ kind: "agent", origin: "local" },
			"a row that predates the column is local",
		);
		await assert.rejects(
			() =>
				Promise.resolve().then(
					() =>
						owner`INSERT INTO gw_principal(id,kind,org,subject,permissions,origin) VALUES ('bad-origin','agent','acme','bad','[]','bogus')`,
				),
			/gw_principal_origin_check/,
			"only the two origins are accepted",
		);
		// The marker is for humans, and the database holds it so.
		const [marker] =
			await owner`SELECT 1 FROM pg_constraint WHERE conname='gw_principal_issuer_human' AND conrelid='gw_principal'::regclass`;
		assert.ok(marker, "the constraint exists, after two schema runs");
		await assert.rejects(
			() =>
				Promise.resolve().then(
					() =>
						owner`INSERT INTO gw_principal(id,kind,org,subject,permissions,origin) VALUES ('marked-agent','agent','acme','marked-agent','[]','stellarc-auth')`,
				),
			/gw_principal_issuer_human/,
			"an agent cannot carry the issuer marker",
		);
		await owner`INSERT INTO gw_principal(id,kind,org,subject,permissions,origin) VALUES ('marked-human','human','acme','marked-human','[]','stellarc-auth')`;
		// The marked human is this case's own; nothing else reads it.
		await owner`DELETE FROM gw_principal WHERE id='marked-human'`;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		early.push(
			`s3-legacy-principal-table-gains-the-origin-marker-in-place: ${message}`,
		);
		console.log(
			`FAIL issuer-s3-legacy-principal-table-gains-the-origin-marker-in-place: ${message}`,
		);
		return;
	}
	console.log(
		"PASS issuer-s3-legacy-principal-table-gains-the-origin-marker-in-place",
	);
};
try {
	await owner.unsafe(gatewaySchema);
	await owner.unsafe(gatewaySchema);
} catch {
	// The schema itself did not run on the legacy table. That is this case's
	// subject too; the case then reports what the table is missing.
	early.push(
		"s3-legacy-principal-table-gains-the-origin-marker-in-place: the schema does not run on the legacy table",
	);
	console.log(
		"FAIL issuer-s3-legacy-principal-table-gains-the-origin-marker-in-place: the schema does not run on the legacy table",
	);
}
await legacyTable();
await bindIdentity(owner, oidcIssuer, "fixture", true);
await bindGatewayIssuer(
	gatewayStore(owner),
	{ origin: authOrigin, audience, instance: gateway.instance },
	undefined,
);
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
	`GRANT SELECT ON gw_installation,gw_identity_binding,gw_issuer_binding TO "${roleName}"`,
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
const countAsks: string[] = [];
let resendSends = 0;
const resendList = (name = "fixture.invalid") =>
	Response.json({
		object: "list",
		data: [{ id: "domain-fixture", name, ignored: "not public" }],
	});
let resendUpstream: () => Response | Promise<Response> = () => resendList();
// One held upstream at a time: the next Messages send answers with this
// stream instead of the whole wire, so output can stop mid-reply.
let nextUpstream: ReadableStream<Uint8Array> | undefined;
let upstreamCancelled = false;
const originalFetch = globalThis.fetch;
globalThis.fetch = ((input, init) => {
	const endpoint = String(input);
	if (endpoint.startsWith(`http://127.0.0.1:${sink.port}/`))
		return originalFetch(input, init);
	if (endpoint === countTokensEndpoint) {
		countAsks.push(endpoint);
		return Promise.resolve(Response.json({ input_tokens: 11 }));
	}
	if (endpoint === resendEndpoint) {
		resendSends++;
		return Promise.resolve(resendUpstream());
	}
	if (endpoint !== messagesEndpoint) return originalFetch(input, init);
	sends.push({ endpoint, bodyText: String(init?.body ?? "{}") });
	if (nextUpstream) {
		const body = nextUpstream;
		nextUpstream = undefined;
		return Promise.resolve(
			new Response(body, {
				headers: { "content-type": "text/event-stream" },
			}),
		);
	}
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
	| "stale-machine" // the first machine bearer seen is refused after that call
	| "slow" // every call answers, late but under the per-call bound
	| "chunked-oversized" // a decision body over 64 KiB, in two chunks neither over it alone
	| "jwks-garbage" // a JWKS 200 that is not JSON
	| "jwks-not-a-set" // a JWKS 200 whose JSON has no keys array
	| "jwks-not-keys" // a JWKS 200 whose keys are not objects
	| "jwks-wrong-status";
let issuerFault: Fault | false = false;
let slowMs = 1500;
/** A decision answer the fixture states itself, for its next `left` calls. */
let decisionAnswer: { status: number; error: string; left: number } | undefined;
/** The next decision call waits for this before it answers: a decision
 * that lands late. */
let decisionGate: Promise<void> | undefined;
/** The next decision is made at once and delivered only after this: an
 * answer on its way. */
let answerGate: Promise<void> | undefined;
/** The issuer never decides about this person; everyone else is answered. */
let stallFor: string | undefined;
/** Keys are handed out only after this. */
let jwksGate: Promise<void> | undefined;
/** Pad the next issuer reply with spaces to exactly this many bytes. */
let bodyBytes: number | undefined;
let rewriteDecision:
	| ((body: Record<string, unknown>) => Record<string, unknown>)
	| undefined;
/** The next token reply only. */
let rewriteToken:
	| ((body: Record<string, unknown>) => Promise<Record<string, unknown>>)
	| undefined;
/** Replies of the issuer that named the installation, by path. */
const named = new Map<string, Set<unknown>>();
let refusedMachine: string | undefined;
const issuerCalls = { jwks: 0, token: 0, decision: 0, unredirected: 0 };
// The issuer's own reason for a refused bearer: the token endpoint blames
// the client, the decision endpoint its machine token.
const refuseMachine = (
	reason: "invalid_client" | "client_credentials_token_required",
) => Response.json({ error: reason }, { status: 401 });
const KIB = 64 * 1024;
const chunked = (total: number) =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				const half = Math.floor(total / 2);
				controller.enqueue(new Uint8Array(half).fill(0x20));
				controller.enqueue(new Uint8Array(total - half).fill(0x20));
				controller.close();
			},
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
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
	// Counted when the call is sent, whatever answers it (or stalls it).
	const path = new URL(String(input)).pathname;
	if (path === "/api/auth/jwks") issuerCalls.jwks++;
	else if (path === "/api/auth/oauth2/token") issuerCalls.token++;
	else if (path === "/v1/decisions/authorization") issuerCalls.decision++;
	if (issuerFault === "slow") {
		// Like a real fetch, the call ends as soon as its signal aborts.
		await new Promise<void>((resolve, reject) => {
			const stop = () => reject(init?.signal?.reason);
			setTimeout(() => {
				init?.signal?.removeEventListener("abort", stop);
				resolve();
			}, slowMs);
			init?.signal?.addEventListener("abort", stop, { once: true });
			if (init?.signal?.aborted) stop();
		});
	}
	if (issuerFault === "down") throw new Error("issuer down");
	if (issuerFault === "500") return new Response("down", { status: 500 });
	if (path === "/api/auth/jwks" && issuerFault === "jwks-garbage")
		return new Response("not json", { status: 200 });
	if (path === "/api/auth/jwks" && issuerFault === "jwks-not-a-set")
		return Response.json({ keys: "not a list" });
	if (path === "/api/auth/jwks" && issuerFault === "jwks-not-keys")
		return Response.json({ keys: ["not an object"] });
	if (path === "/api/auth/jwks" && issuerFault === "jwks-wrong-status")
		return Response.json({ keys: [] }, { status: 202 });
	if (path === "/api/auth/jwks" && issuerFault === "stall-jwks")
		return stalled(init);
	if (path === "/api/auth/jwks" && jwksGate) await jwksGate;
	if (path === "/api/auth/oauth2/token") {
		if (issuerFault === "stall-token") return stalled(init);
		if (issuerFault === "token-500")
			return new Response("down", { status: 500 });
		if (issuerFault === "token-401") return refuseMachine("invalid_client");
		if (issuerFault === "token-429") return new Response(null, { status: 429 });
		if (issuerFault === "token-malformed")
			return new Response("not json", { status: 200 });
		if (issuerFault === "token-no-access-token")
			return Response.json({}, { status: 200 });
	}
	let decision = false;
	if (path === "/v1/decisions/authorization") {
		decision = true;
		const bearer = new Headers(init?.headers).get("authorization") ?? "";
		if (issuerFault === "decision-401")
			return refuseMachine("client_credentials_token_required");
		if (issuerFault === "stale-machine") {
			const known = refusedMachine !== undefined;
			refusedMachine ??= bearer;
			if (known && bearer === refusedMachine)
				return refuseMachine("client_credentials_token_required");
		}
		if (issuerFault === "stall-decision") return stalled(init);
		if (stallFor !== undefined) {
			const { token } = JSON.parse(String(init?.body)) as { token: string };
			const { sub } = JSON.parse(
				Buffer.from(token.split(".")[1], "base64url").toString(),
			) as { sub: string };
			if (sub === stallFor) return stalled(init);
		}
		if (issuerFault === "chunked-oversized") return chunked(KIB + 1);
		if (decisionGate) {
			const gate = decisionGate;
			decisionGate = undefined;
			await gate;
		}
		if (decisionAnswer && decisionAnswer.left > 0) {
			decisionAnswer.left--;
			return Response.json(
				{ error: decisionAnswer.error },
				{ status: decisionAnswer.status },
			);
		}
	}
	let response = await live().handler(new Request(input, init));
	if (path.startsWith("/v1/") && response.ok) {
		const { instance } = (await response.clone().json()) as {
			instance?: unknown;
		};
		named.set(path, (named.get(path) ?? new Set()).add(instance));
	}
	if (path === "/api/auth/oauth2/token" && rewriteToken && response.ok) {
		const rewrite = rewriteToken;
		rewriteToken = undefined;
		response = Response.json(await rewrite(await response.json()));
	}
	if (decision && answerGate) {
		const gate = answerGate;
		answerGate = undefined;
		await gate;
	}
	if (decision && rewriteDecision && response.ok)
		response = Response.json(rewriteDecision(await response.json()), {
			status: response.status,
		});
	if (bodyBytes !== undefined) {
		const total = bodyBytes;
		bodyBytes = undefined;
		const reply = new Uint8Array(await response.arrayBuffer());
		assert.ok(reply.byteLength <= total, "the real reply already fits");
		const padded = new Uint8Array(total).fill(0x20);
		padded.set(reply);
		response = new Response(padded, {
			status: response.status,
			headers: (() => {
				const headers = new Headers(response.headers);
				headers.delete("content-length");
				return headers;
			})(),
		});
	}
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
	GATEWAY_STELLARC_AUTH_INSTANCE: gateway.instance,
};

let app: Awaited<ReturnType<typeof gatewayApp>> | undefined;
try {
	// Optional configuration is all-or-nothing.
	for (const missing of [
		"GATEWAY_STELLARC_AUTH_ORIGIN",
		"GATEWAY_STELLARC_AUTH_AUDIENCE",
		"GATEWAY_STELLARC_AUTH_CLIENT_ID",
		"GATEWAY_STELLARC_AUTH_CLIENT_SECRET",
		"GATEWAY_STELLARC_AUTH_INSTANCE",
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
	for (const bad of ["", "inst_", `${gateway.instance}0`, "INST_1", "*"])
		await assert.rejects(
			gatewayApp({ ...gatewayEnv, GATEWAY_STELLARC_AUTH_INSTANCE: bad }),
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
	const resourceMetadata = await gw.handler(
		new Request(`${gatewayOrigin}/.well-known/oauth-protected-resource/mcp`),
	);
	assert.equal(resourceMetadata.status, 200);
	assert.deepEqual(await resourceMetadata.json(), {
		resource: `${gatewayOrigin}/mcp`,
		authorization_servers: [authOrigin],
		bearer_methods_supported: ["header"],
		resource_name: "Stellarc Gateway",
	});
	const unauthenticatedMcp = await gw.handler(
		new Request(`${gatewayOrigin}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		}),
	);
	assert.equal(unauthenticatedMcp.status, 401);
	assert.equal(
		unauthenticatedMcp.headers.get("www-authenticate"),
		`Bearer resource_metadata="${gatewayOrigin}/.well-known/oauth-protected-resource/mcp"`,
	);
	// A 401 body is the one opaque reason and nothing else, with or without
	// a static-shaped bearer.
	assert.deepEqual(await unauthenticatedMcp.json(), {
		error: "invalid_credential",
	});
	for (const authorization of ["Bearer invalid", `Bearer ${"A".repeat(43)}`]) {
		const refused = await gw.handler(
			new Request(`${gatewayOrigin}/mcp`, {
				method: "POST",
				headers: {
					authorization,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			}),
		);
		assert.equal(refused.status, 401, authorization);
		assert.equal(
			refused.headers.get("www-authenticate"),
			`Bearer resource_metadata="${gatewayOrigin}/.well-known/oauth-protected-resource/mcp"`,
			authorization,
		);
		assert.deepEqual(
			await refused.json(),
			{ error: "invalid_credential" },
			authorization,
		);
	}
	console.log("PASS oauth-protected-resource-metadata-and-issuer-401");
	const store = gatewayStore(owner);
	const agentId = await store.createAgent("operator", ["llm:stream"]);
	const agentKey = await store.issue("operator", agentId);
	const sharePolicy = gw.messagesModelShares;
	assert.ok(sharePolicy, "messages share policy configured");
	await sharePolicy.issue("operator", agentId, 300, 200);

	const aliceToken = await userToken(gateway, "alice");
	const payloadOf = (t: string) =>
		JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString());
	assert.deepEqual(payloadOf(aliceToken).orgs, [{ id: "acme" }]);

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

	// Another person in the same org: what one person does must not reach her.
	await create(bootstrap, "user", {
		id: "dora",
		name: "Dora",
		email: "dora@identity.invalid",
		emailVerified: true,
		createdAt: now,
		updatedAt: now,
	});
	await create(bootstrap, "member", {
		organizationId: "acme",
		userId: "dora",
		role: "engineer",
		createdAt: now,
	});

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
		round: "" | "r2" | "s3" = "r2",
	) => {
		let expire: () => void = () => undefined;
		const bound = new Promise<never>((_, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`case exceeded ${boundMs} ms`)),
				boundMs,
			);
			expire = () => clearTimeout(timer);
		});
		// A collected case never stops the run: one RED run shows every
		// failing case, and an earlier case's failure cannot hide a later
		// one's own symptom.
		const label = round ? `${round}-` : "";
		try {
			await Promise.race([run(), bound]);
			console.log(`PASS issuer-${label}${name}`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			r2.push(`${label}${name}: ${message}`);
			console.log(`FAIL issuer-${label}${name}: ${message}`);
		} finally {
			expire();
			issuerFault = false;
			rewriteDecision = undefined;
			decisionAnswer = undefined;
			bodyBytes = undefined;
			stallFor = undefined;
			jwksGate = undefined;
			slowMs = 1500;
			resendUpstream = () => resendList();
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
	const sleep = (ms: number) =>
		new Promise<void>((resolve) => setTimeout(resolve, ms));
	// Every issuer call, keys included; then the two a request costs once
	// its keys are cached.
	const calls = () => [
		issuerCalls.jwks,
		issuerCalls.token,
		issuerCalls.decision,
	];
	const traffic = () => [issuerCalls.token, issuerCalls.decision];
	// A signature changed in a significant character (the first: the last
	// one of an EdDSA signature is padding, which decoders ignore).
	const tamper = (token: string) => {
		const [h, p, s] = token.split(".");
		return `${h}.${p}.${s.at(0) === "A" ? "B" : "A"}${s.slice(1)}`;
	};
	/** A request body in two parts. `taken` resolves when the gateway,
	 * having read the first, asks for the rest: by then the request's first
	 * authorization is done and nothing that follows its body has run. */
	const slowBody = (text: string) => {
		const encoder = new TextEncoder();
		const cut = Math.floor(text.length / 2);
		const taken = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let asked = false;
		const body = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(encoder.encode(text.slice(0, cut)));
			},
			async pull(c) {
				if (asked) return;
				asked = true;
				taken.resolve();
				await gate.promise;
				c.enqueue(encoder.encode(text.slice(cut)));
				c.close();
			},
		});
		return { body, taken: taken.promise, release: () => gate.resolve() };
	};
	/** An MCP tool reply is one JSON body or one SSE data line. */
	const replyText = async (response: Response) => {
		const raw = await response.text();
		return raw.startsWith("{")
			? raw
			: (raw.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(
					6,
				);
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

	/** Tokens of that many different people. Nobody outside this file knows
	 * them, so they serve only where the issuer never gets to decide. */
	const crowd = (size: number) =>
		Promise.all(
			Array.from({ length: size }, (_, i) =>
				mint((claims) => {
					claims.sub = `person-${i}`;
				}),
			),
		);

	await check(
		"token-streamed-messages-admit-sa-principal",
		async () => {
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
		},
		8000,
		"",
	);

	await check(
		"token-x-api-key-and-mismatched-dual-auth-401",
		async () => {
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
		},
		8000,
		"",
	);

	await check(
		"token-mcp-status-succeeds",
		async () => {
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
						params: {
							name: "call",
							arguments: {
								calls: { path: "tools.stellarc.status", input: {} },
							},
						},
					}),
				}),
			);
			assert.equal(called.status, 200);
			assert.match(await called.text(), /configured-not-canary-verified/);
		},
		8000,
		"",
	);

	await check(
		"permission-revocation-rewrites-principal-with-audit",
		async () => {
			await setCeiling("acme", {
				permissions: ["gateway:llm:stream"],
			});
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
			await setCeiling("acme", {
				permissions: ["gateway:llm:stream", "gateway:mcp:status"],
			});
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
		},
		8000,
		"",
	);

	await check(
		"ceiling-removal-live-decision-403-and-regrant",
		async () => {
			await setCeiling("acme", { permissions: [] });
			gw.stellarcAuth?.resetCaches();
			const sentBefore = countSends();
			const runsBefore = await countRuns();
			const denied = await messagesRequest({ bearer: aliceToken });
			assert.equal(denied.status, 403);
			await denied.text();
			assert.equal(countSends(), sentBefore);
			assert.equal(await countRuns(), runsBefore);
			await setCeiling("acme", {
				permissions: ["gateway:llm:stream", "gateway:mcp:status"],
			});
			gw.stellarcAuth?.resetCaches();
			const granted = await messagesRequest({ bearer: aliceToken });
			assert.equal(granted.status, 200);
			await granted.text();
		},
		8000,
		"",
	);

	await check(
		"deleted-session-403-despite-live-jwt",
		async () => {
			const sid = payloadOf(aliceToken).sid as string;
			await ownerAuth`DELETE FROM session WHERE id=${sid}`;
			gw.stellarcAuth?.resetCaches();
			const sentBefore = countSends();
			const ended = await messagesRequest({ bearer: aliceToken });
			assert.equal(ended.status, 403);
			await ended.text();
			assert.equal(countSends(), sentBefore);
		},
		8000,
		"",
	);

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

	await check(
		"refusal-tokens-401-with-zero-upstream-sends",
		async () => {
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
			// An opaque token. The issuer makes none: a request that names no
			// app is refused there.
			await assert.rejects(
				userToken(gateway, "alice", { resource: null }),
				/invalid_target/,
			);
			refusals.push(["opaque-token", () => randomBytes(24).toString("hex")]);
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
		},
		8000,
		"",
	);

	await check(
		"org-selection-required-and-membership-enforced",
		async () => {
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
			await setCeiling("beta", {
				permissions: ["gateway:llm:stream"],
			});
			await setRole("beta", "engineer", ["gateway:llm:stream"]);
			const twoOrgToken = await userToken(gateway, "alice");
			assert.deepEqual(
				payloadOf(twoOrgToken).orgs,
				[],
				"the token chooses neither",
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
		},
		8000,
		"",
	);

	await check("one-person-in-two-orgs-that-differ-in-case", async () => {
		await create(bootstrap, "user", {
			id: "cass",
			name: "Cass",
			email: "cass@identity.invalid",
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		});
		const rights = { Abc_1: "llm:stream", abc_1: "mcp:status" };
		for (const [id, right] of Object.entries(rights)) {
			await create(bootstrap, "organization", {
				id,
				name: id,
				slug: `slug-of-${right.replace(":", "-")}`,
				createdAt: now,
			});
			await create(bootstrap, "member", {
				organizationId: id,
				userId: "cass",
				role: "engineer",
				createdAt: now,
			});
			await setCeiling(id, { permissions: [`gateway:${right}`] });
			await setRole(id, "engineer", [`gateway:${right}`]);
		}
		const bearer = await userToken(gateway, "cass");
		const auth = gw.stellarcAuth;
		assert.ok(auth);
		// Twice each, so the second answers are the ones that were kept.
		const asked = issuerCalls.decision;
		for (const org of ["Abc_1", "abc_1", "Abc_1", "abc_1"] as const) {
			const { org: decided, permissions } = await auth.admit(bearer, org);
			assert.deepEqual([decided, permissions], [org, [rights[org]]]);
		}
		assert.equal(issuerCalls.decision, asked + 2, "each asked for once");
	});

	await check(
		"outage-503-no-stale-cache-static-credential-works",
		async () => {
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
		},
		8000,
		"",
	);

	await check(
		"granted-manage-never-reaches-principal",
		async () => {
			// aliceToken's session was deleted in the sign-out case; mint a live one.
			const manageToken = await userToken(gateway, "alice");
			await ownerAuth`INSERT INTO auth_permission(app, permission) VALUES ('gateway', 'gateway:manage') ON CONFLICT DO NOTHING`;
			await ownerAuth`INSERT INTO auth_org_ceiling(org_id, permission) VALUES ('acme', 'gateway:manage') ON CONFLICT DO NOTHING`;
			await ownerAuth`INSERT INTO auth_role_grant(org_id, role, permission) VALUES ('acme', 'engineer', 'gateway:manage') ON CONFLICT DO NOTHING`;
			// PR470-R1-3: the issuer filter strips approvals:accept the same way.
			// Both grants are held, then both must be absent from the principal.
			await ownerAuth`INSERT INTO auth_permission(app, permission) VALUES ('gateway', 'gateway:approvals:accept') ON CONFLICT DO NOTHING`;
			await ownerAuth`INSERT INTO auth_org_ceiling(org_id, permission) VALUES ('acme', 'gateway:approvals:accept') ON CONFLICT DO NOTHING`;
			await ownerAuth`INSERT INTO auth_role_grant(org_id, role, permission) VALUES ('acme', 'engineer', 'gateway:approvals:accept') ON CONFLICT DO NOTHING`;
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
			assert.ok(
				!(p.permissions as string[]).includes("approvals:accept"),
				"approvals:accept never reaches the principal",
			);
			// PR470-R1-3: the adapter's own strip, asserted before the store's
			// second line of defence: what admit() returns carries neither
			// protected permission, so nothing downstream ever sees them.
			const auth = gw.stellarcAuth;
			assert.ok(auth, "issuer adapter configured");
			const admitted = await auth.admit(manageToken, "acme");
			assert.ok(
				!admitted.permissions.includes("manage"),
				"the issuer adapter strips manage before anything downstream",
			);
			assert.ok(
				!admitted.permissions.includes("approvals:accept"),
				"the issuer adapter strips approvals:accept before anything downstream",
			);
			await ownerAuth`DELETE FROM auth_org_ceiling WHERE org_id='acme' AND permission IN ('gateway:manage','gateway:approvals:accept')`;
			await ownerAuth`DELETE FROM auth_role_grant WHERE org_id='acme' AND permission IN ('gateway:manage','gateway:approvals:accept')`;
			await ownerAuth`DELETE FROM auth_permission WHERE app='gateway' AND permission IN ('gateway:manage','gateway:approvals:accept')`;
			gw.stellarcAuth?.resetCaches();
		},
		8000,
		"",
	);

	await check(
		"unconfigured-jwt-is-plain-invalid-credential",
		async () => {
			const plainEnv = { ...gatewayEnv } as Record<string, string | undefined>;
			for (const key of [
				"GATEWAY_STELLARC_AUTH_ORIGIN",
				"GATEWAY_STELLARC_AUTH_AUDIENCE",
				"GATEWAY_STELLARC_AUTH_CLIENT_ID",
				"GATEWAY_STELLARC_AUTH_CLIENT_SECRET",
				"GATEWAY_STELLARC_AUTH_INSTANCE",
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
		},
		8000,
		"",
	);

	// ---- r2, continued: these cases use the sessions, orgs and audit rows
	// the cases above set up ----
	await check(
		"decision-rewrite-subject-or-org-mismatch-fails-closed",
		async () => {
			const failing = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				for (const [name, edit] of [
					["subject", { subject: "someone-else" }],
					["org", { org: "beta" }],
				] as const) {
					const decided = issuerCalls.decision;
					// Twice: an incoherent answer is never cached either. It is
					// also one issuer failure, so a healthy answer sits between
					// the two: the breaker belongs to other cases.
					for (let i = 1; i <= 2; i++) {
						rewriteDecision = (body) => ({ ...body, ...edit });
						const unsent = countSends();
						const response = await messagesRequest(
							{ bearer: await mint() },
							acmeOrg,
							failing,
						);
						await refusal(
							response,
							503,
							"issuer_unavailable",
							`${name} mismatch, request ${i}`,
						);
						assert.equal(
							countSends(),
							unsent,
							`${name} mismatch: nothing was sent`,
						);
						rewriteDecision = undefined;
						if (i === 1)
							await admitted(
								await messagesRequest(
									{ bearer: await mint() },
									acmeOrg,
									failing,
								),
								`${name} mismatch: a healthy answer in between`,
							);
					}
					assert.equal(
						issuerCalls.decision,
						decided + 3,
						`${name}: the issuer was asked for each of the three`,
					);
				}
			} finally {
				await failing.dispose();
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

	await check(
		"a-forged-or-refused-token-cannot-crowd-out-anyone-else",
		async () => {
			const crowded = await gatewayApp(gatewayEnv, { issuerFetch });
			const cold = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				const auth = crowded.stellarcAuth;
				assert.ok(auth, "issuer integration configured");
				const why = async (bearer: string, org = "acme") =>
					(await auth.admit(bearer, org)).failure?.message;
				const good = await mint();
				assert.equal(await why(good), undefined, "warm");

				// An answer belongs to one person's session, not to a token id
				// alone, and an empty id is no id.
				const { jti } = payloadOf(good) as { jti: string };
				assert.equal(
					await why(
						await mint((claims) => {
							claims.jti = jti;
							claims.sid = "another-session";
						}),
					),
					"issuer_decision_denied",
					"a repeated id does not borrow the answer",
				);
				assert.equal(
					await why(
						await mint((claims) => {
							claims.jti = "";
						}),
					),
					"issuer_token_invalid",
				);

				// A dead session is dead in every org: asked about once.
				const dead = await mint((claims) => {
					claims.sid = "gone";
				});
				let decided = issuerCalls.decision;
				for (const org of ["acme", "globex", "initech"])
					assert.equal(await why(dead, org), "issuer_decision_denied", org);
				assert.equal(issuerCalls.decision, decided + 1, "one call, not three");

				// One person trying many orgs evicts nobody's grant.
				decisionAnswer = {
					status: 403,
					error: "not_a_member",
					left: Number.POSITIVE_INFINITY,
				};
				const nosy = await mint();
				for (let i = 0; i < 1025; i++) await auth.admit(nosy, `org-${i}`);
				decisionAnswer = undefined;
				decided = issuerCalls.decision;
				assert.equal(await why(good), undefined, "still admitted");
				assert.equal(issuerCalls.decision, decided, "from the cache");

				// With the breaker open nobody may wait on the issuer. These are
				// refused as forged, so they never asked for a place.
				issuerFault = "down";
				for (let i = 0; i < 3; i++) await auth.admit(await mint(), "acme");
				assert.equal(await why(await mint()), "issuer_unavailable", "open");
				const [head, ...rest] = good.split(".");
				const real = JSON.parse(Buffer.from(head, "base64url").toString());
				const before = calls();
				const forged = (header: object) =>
					[
						Buffer.from(JSON.stringify(header)).toString("base64url"),
						...rest,
					].join(".");
				const unknown = forged({ ...real, kid: "x" });
				assert.equal(await why(unknown), "issuer_token_invalid", "unknown key");
				// Nor on a server that has no keys yet and would have to fetch.
				for (const [name, header] of [
					["unsigned", { ...real, alg: "none" }],
					["another algorithm", { ...real, alg: "HS256" }],
					["no key id", { ...real, kid: undefined }],
					["oversized", { ...real, kid: "x".repeat(4096) }],
				] as const)
					for (const target of [auth, cold.stellarcAuth])
						assert.equal(
							(await target?.admit(forged(header), "acme"))?.failure?.message,
							"issuer_token_invalid",
							name,
						);
				assert.deepEqual(calls(), before, "no issuer call for any of them");
			} finally {
				decisionAnswer = undefined;
				issuerFault = false;
				await crowded.dispose();
				await cold.dispose();
			}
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
			// An instance per fault. Each fault is one issuer failure and
			// three in a row open the breaker (the S3 battery covers that),
			// so each 503 below is owed to its fault alone.
			for (const fault of [
				"token-500",
				"token-401",
				"token-429",
				"token-malformed",
				"token-no-access-token",
			] as const) {
				const failing = await gatewayApp(gatewayEnv, { issuerFetch });
				try {
					issuerFault = fault;
					const sent = countSends();
					const [token, decision] = traffic();
					const response = await messagesRequest(
						{ bearer: await mint() },
						acmeOrg,
						failing,
					);
					await refusal(response, 503, "issuer_unavailable", fault);
					assert.equal(countSends(), sent, fault);
					assert.deepEqual(
						traffic(),
						[token + 1, decision],
						`${fault}: the token endpoint was asked once, and nothing else`,
					);
				} finally {
					issuerFault = false;
					await failing.dispose();
				}
			}
		},
	);

	await check(
		"decision-401-drops-the-machine-token-and-retries-twice",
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
			// A machine token the issuer keeps refusing: two retries, each with a
			// fresh one, then a 503. It is the gateway's own fault, so it is never
			// remembered as this caller's refusal: the next call asks again.
			issuerFault = "decision-401";
			const bearer = await mint();
			await refusal(
				await messagesRequest({ bearer }, acmeOrg),
				503,
				"issuer_unavailable",
				"machine token refused for good",
			);
			spent("a machine token refused for good: two retries only", 2, 3);
			await refusal(
				await messagesRequest({ bearer }, acmeOrg),
				503,
				"issuer_unavailable",
				"asked again, still refused",
			);
			spent("nothing was remembered, nor the token kept", 3, 3);
			// Two refused admissions are two issuer failures: one
			// healthy answer keeps the breaker out of the cases below.
			issuerFault = false;
			await admitted(
				await messagesRequest({ bearer }, acmeOrg),
				"healthy after the refused machine tokens",
			);
			// A machine token that does not say which installation made it: nothing
			// of a person's is sent with it, and it is not kept.
			gw.stellarcAuth?.resetCaches();
			[token, decision] = counts();
			rewriteToken = async (body) => {
				const { instance, ...before } = payloadOf(
					String(body.access_token),
				) as Record<string, unknown>;
				assert.match(String(instance), /^inst_/);
				const access_token = await mint((claims) => {
					for (const name of Object.keys(claims)) delete claims[name];
					Object.assign(claims, before);
				});
				return { ...body, access_token };
			};
			await refusal(
				await messagesRequest({ bearer: await mint() }, acmeOrg),
				503,
				"issuer_unavailable",
				"a machine token without an id",
			);
			assert.equal(rewriteToken, undefined, "it was the one that was sent");
			spent("no question with it", 1, 0);
			await admitted(
				await messagesRequest({ bearer: await mint() }, acmeOrg),
				"the next one has it",
			);
			spent("a new one was asked for", 1, 1);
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
			// The origin is stated as the store now reads it.
			const use = (id: string, origin: "local" | "stellarc-auth") =>
				gw.store.admissionTransaction(async (tx, run) => {
					const [row] =
						await tx`SELECT id,kind,org,permissions FROM gw_principal WHERE id=${id}`;
					const actor = {
						id: row.id,
						kind: row.kind,
						org: row.org,
						permissions: row.permissions as string[],
						origin,
					} as Principal;
					return {
						seen: await policy.check(run, actor),
						taken: (await policy.reserve(run, actor)) !== false,
					};
				});
			// The bootstrap operator: a human of the share org who is not an
			// issuer principal, so keeps principal-scoped share use.
			assert.deepEqual(
				await use("operator", "local"),
				{ seen: false, taken: false },
				"a non-issuer human cannot use an agent share",
			);
			const [issuerUser] =
				await owner`SELECT id FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
			assert.deepEqual(
				await use(issuerUser.id, "stellarc-auth"),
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
			const bearers = await crowd(8);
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
			// Every slot is back at once: a static credential is admitted, not
			// 429. (The issuer itself just failed four times in a row, so an
			// issuer request here is refused by the breaker; see the S3 case.)
			await admitted(
				await messagesRequest({ bearer: agentKey.raw }, {}, slow),
				"static credential after eight stalls",
			);
		} finally {
			await slow.dispose();
		}
	});

	// Each stall is another fetch: the machine token (none is held yet on a
	// fresh verifier), which goes on without the request, then the decision (one
	// is held).
	await check("a-request-that-ends-waits-for-no-issuer-fetch", async () => {
		for (const fault of ["stall-token", "stall-decision"] as const) {
			const slow = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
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
					`${fault}: settled after ${elapsed} ms; the request went on waiting for the issuer`,
				);
			} finally {
				issuerFault = false;
				await slow.dispose();
			}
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

	// ---- S3: the gates the r2 review left open ----
	const lastSystemDenyReason = async () =>
		(
			await owner`SELECT payload->>'reason' AS reason FROM gw_audit WHERE org='system' AND kind='call.deny' ORDER BY seq DESC LIMIT 1`
		)[0].reason as string;
	const issued = (org: string, subject: string) =>
		`sa_${createHash("sha256").update(`${org}\0${subject}`).digest("hex").slice(0, 24)}`;
	type Ask = { response: Response; elapsed: number };
	const settleEight = async (name: string, outstanding: Promise<Ask>[]) => {
		// Eight callers, more than the cap, sent together: exactly four wait
		// on the issuer; the others are refused at once.
		const outcomes = await Promise.all(outstanding);
		for (const { response } of outcomes)
			await refusal(response, 503, "issuer_unavailable", `stalled ${name}`);
		const waited = outcomes.filter((o) => o.elapsed >= 2500).length;
		const refused = outcomes.filter((o) => o.elapsed < 1500).length;
		assert.deepEqual(
			[waited, refused],
			[4, 4],
			`${name}: four wait on the issuer, four are refused at once (${outcomes.map((o) => o.elapsed).join(", ")} ms)`,
		);
	};

	await check(
		"org-header-outside-the-issuer-pattern-is-400-before-any-issuer-call",
		async () => {
			const before = calls();
			const bearer = await mint();
			for (const bad of [
				"",
				"acme org",
				"a".repeat(65),
				"acme/x",
				"acme.org",
				"acmeé",
			]) {
				await refusal(
					await messagesRequest({ bearer }, { "x-stellarc-org": bad }),
					400,
					"invalid_org",
					`x-stellarc-org ${JSON.stringify(bad)}`,
				);
			}
			assert.deepEqual(calls(), before, "no issuer call for a bad org header");
			assert.equal(
				await lastSystemDenyReason(),
				"invalid_org",
				"audited reason",
			);
			// The bound is inclusive: 64 characters still reach the decision.
			await refusal(
				await messagesRequest({ bearer }, { "x-stellarc-org": "a".repeat(64) }),
				403,
				"issuer_decision_denied",
				"a 64-character org",
			);
		},
		8000,
		"s3",
	);

	await check(
		"decision-reasons-are-the-callers-refusal-or-a-never-remembered-503",
		async () => {
			const mapped = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				const spent = async (
					name: string,
					run: () => Promise<unknown>,
					tokens: number,
					decisions: number,
					cached: number,
				) => {
					const [token, decision] = traffic();
					const size = mapped.stellarcAuth?.cacheSize() ?? 0;
					await run();
					assert.deepEqual(
						traffic(),
						[token + tokens, decision + decisions],
						`${name}: issuer calls (token, decision)`,
					);
					assert.equal(
						mapped.stellarcAuth?.cacheSize(),
						size + cached,
						`${name}: cached answers`,
					);
				};
				const twice =
					(bearer: string, status: number, reason: string, label: string) =>
					async () => {
						for (let i = 1; i <= 2; i++)
							await refusal(
								await messagesRequest({ bearer }, acmeOrg, mapped),
								status,
								reason,
								`${label}, request ${i}`,
							);
					};
				const asked = async (name: string) =>
					admitted(
						await messagesRequest({ bearer: await mint() }, acmeOrg, mapped),
						name,
					);
				await asked("warm");
				// The issuer's own reason, not the fixture's: a banned user.
				const bannedBearer = await mint();
				await ownerAuth`UPDATE "user" SET banned=true WHERE id='alice'`;
				try {
					await spent(
						"user_banned from the issuer",
						twice(bannedBearer, 403, "issuer_decision_denied", "banned"),
						0,
						1,
						1,
					);
				} finally {
					await ownerAuth`UPDATE "user" SET banned=false WHERE id='alice'`;
				}
				// The user's own reasons are the user's refusal, and only
				// they are remembered. A user-token 401 costs no machine token.
				for (const [status, error] of [
					[401, "invalid_token"],
					[401, "token_client_mismatch"],
					[403, "user_token_required"],
					[403, "session_not_live"],
					[403, "user_banned"],
					[403, "not_a_member"],
				] as const) {
					const bearer = await mint();
					decisionAnswer = { status, error, left: Number.POSITIVE_INFINITY };
					try {
						await spent(
							`${error}: the user's refusal, remembered`,
							twice(bearer, 403, "issuer_decision_denied", error),
							0,
							1,
							1,
						);
					} finally {
						decisionAnswer = undefined;
					}
				}
				// A reason about opening a session key says nothing of a token.
				decisionAnswer = { status: 403, error: "session_limit", left: 1 };
				await spent(
					"session_limit: not this user's refusal",
					async () =>
						refusal(
							await messagesRequest({ bearer: await mint() }, acmeOrg, mapped),
							503,
							"issuer_unavailable",
							"session_limit",
						),
					0,
					1,
					0,
				);
				decisionAnswer = undefined;
				// The gateway's own machine token refused once: asked again
				// with a fresh one.
				decisionAnswer = {
					status: 401,
					error: "client_credentials_token_required",
					left: 1,
				};
				try {
					await spent(
						"client_credentials_token_required: retried once",
						() => asked("admitted after the retry"),
						1,
						2,
						1,
					);
				} finally {
					decisionAnswer = undefined;
				}
				// Refused for good: two retries, then a 503 that is never
				// remembered. A reason this gateway does not know is never
				// taken for the user's.
				for (const [status, error] of [
					[401, "client_credentials_token_required"],
					[401, "a_reason_no_gateway_knows"],
					[403, "a_reason_no_gateway_knows"],
					[403, "app_off"],
					[400, "invalid_org"],
				] as const) {
					// Each refusal for good is an issuer failure, and three in
					// a row open the breaker: a healthy answer keeps this
					// case to its own question.
					await asked(`healthy before ${status} ${error}`);
					const bearer = await mint();
					decisionAnswer = { status, error, left: Number.POSITIVE_INFINITY };
					try {
						await spent(
							`${status} ${error}: never remembered`,
							twice(bearer, 503, "issuer_unavailable", `${status} ${error}`),
							// The first of the two finds a token that was kept.
							status === 401 ? 5 : 0,
							status === 401 ? 6 : 2,
							0,
						);
					} finally {
						decisionAnswer = undefined;
					}
				}
				// A decision the issuer could not give is neither: a 503 that
				// is never remembered, and nothing of it lingers.
				for (const [status, error] of [
					[408, "request_deadline"],
					[429, "capacity"],
					[503, "audit_unavailable"],
				] as const) {
					await asked(`healthy before a ${status}`);
					const bearer = await mint();
					decisionAnswer = { status, error, left: Number.POSITIVE_INFINITY };
					try {
						await spent(
							`${status}: never remembered`,
							twice(bearer, 503, "issuer_unavailable", `${status} ${error}`),
							0,
							2,
							0,
						);
					} finally {
						decisionAnswer = undefined;
					}
					await asked(`admitted right after a ${status}`);
				}
			} finally {
				await mapped.dispose();
			}
		},
		30000,
		"s3",
	);

	await check(
		"issuer-body-over-64kib-is-503-and-64kib-exactly-is-read",
		async () => {
			const capped = await gatewayApp(gatewayEnv, { issuerFetch });
			const over = async (name: string) => {
				bodyBytes = KIB + 1;
				await refusal(
					await messagesRequest({ bearer: await mint() }, acmeOrg, capped),
					503,
					"issuer_unavailable",
					`${name} body over the cap`,
				);
			};
			const fits = async (name: string) => {
				bodyBytes = KIB;
				await admitted(
					await messagesRequest({ bearer: await mint() }, acmeOrg, capped),
					`${name} body of exactly 64 KiB`,
				);
			};
			try {
				// A cold verifier reads the JWKS, then the machine token, then
				// the decision: each in turn over the cap, then exactly at it.
				await over("JWKS");
				await fits("JWKS");
				await over("machine token");
				await fits("machine token");
				await over("decision");
				await fits("decision");
				// No declared length, and no single chunk over the cap.
				issuerFault = "chunked-oversized";
				await refusal(
					await messagesRequest({ bearer: await mint() }, acmeOrg, capped),
					503,
					"issuer_unavailable",
					"decision body over the cap in two chunks",
				);
			} finally {
				await capped.dispose();
			}
		},
		8000,
		"s3",
	);

	await check(
		"a-stalled-issuer-holds-at-most-four-slots-so-static-credentials-still-run",
		async () => {
			const starved = await gatewayApp(gatewayEnv, { issuerFetch });
			const ask = async (bearer: string): Promise<Ask> => {
				const started = Date.now();
				const response = await messagesRequest({ bearer }, acmeOrg, starved);
				return { response, elapsed: Date.now() - started };
			};
			const staticCall = async (name: string) => {
				const started = Date.now();
				const response = await messagesRequest(
					{ bearer: agentKey.raw },
					{},
					starved,
				);
				const elapsed = Date.now() - started;
				await admitted(response, `${name}: the static credential is admitted`);
				assert.ok(
					elapsed < 1500,
					`${name}: the static credential waited ${elapsed} ms`,
				);
			};
			let outstanding: Promise<Ask>[] = [];
			try {
				// The cap is for admissions that wait on the issuer. On an
				// instance of its own (this one's keys must stay cold), eight
				// requests answered from the decision cache all run: four each of
				// two people, as many as one person may have.
				const cached = await gatewayApp(gatewayEnv, { issuerFetch });
				try {
					const shared = [await mint(), await userToken(gateway, "dora")];
					for (const bearer of shared)
						await admitted(
							await messagesRequest({ bearer }, acmeOrg, cached),
							"warm",
						);
					const decided = issuerCalls.decision;
					const served = await Promise.all(
						Array.from({ length: 8 }, (_, i) =>
							messagesRequest({ bearer: shared[i % 2] }, acmeOrg, cached),
						),
					);
					for (const response of served)
						await admitted(response, "served from the decision cache");
					assert.equal(
						issuerCalls.decision,
						decided,
						"no issuer call for an answer served from the cache",
					);
				} finally {
					await cached.dispose();
				}
				// Anyone can start this one: a JWT-shaped bearer needs no
				// valid signature to send the gateway to the JWKS endpoint.
				issuerFault = "stall-jwks";
				const forged = (await crowd(8)).map(tamper);
				outstanding = forged.map((bearer) => ask(bearer));
				await sleep(300);
				await staticCall("during a stalled JWKS");
				await settleEight("JWKS", outstanding);
				// A valid token whose decision stalls: warm first, so the
				// stall is in the decision alone.
				issuerFault = false;
				await admitted((await ask(await mint())).response, "warm");
				issuerFault = "stall-decision";
				const valid = await crowd(8);
				outstanding = valid.map((bearer) => ask(bearer));
				await sleep(300);
				await staticCall("during stalled decisions");
				await settleEight("decision", outstanding);
			} finally {
				await Promise.allSettled(outstanding);
				await starved.dispose();
			}
		},
		30000,
		"s3",
	);

	await check(
		"breaker-opens-after-three-failures-refuses-without-the-issuer-then-lets-one-probe-through",
		async () => {
			const breaking = await gatewayApp(gatewayEnv, { issuerFetch });
			const ask = async (): Promise<Ask> => {
				const bearer = await mint();
				const started = Date.now();
				const response = await messagesRequest({ bearer }, acmeOrg, breaking);
				return { response, elapsed: Date.now() - started };
			};
			// Refused without any issuer call.
			const fast = async (name: string) => {
				const before = traffic();
				const { response, elapsed } = await ask();
				await refusal(response, 503, "issuer_unavailable", name);
				assert.deepEqual(traffic(), before, `${name}: no issuer call`);
				assert.ok(elapsed < 1500, `${name}: refused after ${elapsed} ms`);
			};
			// The decision count is what separates the two.
			const down = async (name: string) => {
				const decision = issuerCalls.decision;
				const { response } = await ask();
				await refusal(response, 503, "issuer_unavailable", name);
				assert.equal(
					issuerCalls.decision,
					decision + 1,
					`${name}: the issuer was asked once`,
				);
			};
			const up = async (name: string) => {
				const decision = issuerCalls.decision;
				const { response } = await ask();
				await admitted(response, name);
				assert.equal(
					issuerCalls.decision,
					decision + 1,
					`${name}: the issuer was asked once`,
				);
			};
			// The issuer answering 503 is an issuer failure (and is counted).
			const failing = (on: boolean) => {
				decisionAnswer = on
					? {
							status: 503,
							error: "audit_unavailable",
							left: Number.POSITIVE_INFINITY,
						}
					: undefined;
			};
			// The issuer shedding load says so too.
			const shedding = (on: boolean) => {
				decisionAnswer = on
					? { status: 429, error: "capacity", left: Number.POSITIVE_INFINITY }
					: undefined;
			};
			try {
				await up("warm");
				failing(true);
				await down("failure 1");
				await down("failure 2");
				await down("failure 3");
				const openedAt = Date.now();
				await fast("open: refused at once");
				await fast("open: still refused at once");
				await admitted(
					await messagesRequest({ bearer: agentKey.raw }, {}, breaking),
					"a static credential is served while the breaker is open",
				);
				// The window passes: exactly one request is let through.
				// While that probe waits on the issuer, every other is still
				// refused. It fails, so the breaker opens again.
				await sleep(openedAt + 5200 - Date.now());
				issuerFault = "stall-decision";
				const decided = issuerCalls.decision;
				const probe = ask();
				await sleep(300);
				await fast("open: a second request during the probe is refused");
				const probed = await probe;
				await refusal(
					probed.response,
					503,
					"issuer_unavailable",
					"the probe reached the issuer and failed",
				);
				assert.equal(
					issuerCalls.decision,
					decided + 1,
					"exactly one request probed the issuer",
				);
				issuerFault = false;
				const reopenedAt = Date.now();
				await fast("open again: refused at once");
				// The window passes once more: the probe succeeds, which
				// closes it. Concurrent requests are then asked like any.
				await sleep(reopenedAt + 5200 - Date.now());
				failing(false);
				await up("the probe was admitted");
				const closed = issuerCalls.decision;
				const pair = await Promise.all([ask(), ask()]);
				for (const { response } of pair)
					await admitted(response, "closed: concurrent requests are asked");
				assert.equal(issuerCalls.decision, closed + 2, "both were asked");
				// Two failures are not three.
				failing(true);
				await down("failure after the close 1");
				await down("failure after the close 2");
				failing(false);
				await up("two failures do not reopen it");
				// Three 429s are three failures.
				shedding(true);
				await down("429 1");
				await down("429 2");
				await down("429 3");
				shedding(false);
				await fast("open after three 429s: refused at once");
			} finally {
				await breaking.dispose();
			}
		},
		30000,
		"s3",
	);

	await check(
		"a-decision-that-lands-while-the-breaker-is-open-closes-it",
		async () => {
			const late = await gatewayApp(gatewayEnv, { issuerFetch });
			const ask = async (bearer: string) =>
				messagesRequest({ bearer }, acmeOrg, late);
			try {
				const decided = issuerCalls.decision;
				// A call that begins before the breaker opens, held at the
				// issuer until the test lets it answer.
				let land!: () => void;
				decisionGate = new Promise<void>((resolve) => {
					land = resolve;
				});
				const held = ask(await mint());
				const until = Date.now() + 4000;
				while (issuerCalls.decision < decided + 1) {
					assert.ok(Date.now() < until, "the held call reached the issuer");
					await sleep(20);
				}
				decisionAnswer = {
					status: 503,
					error: "audit_unavailable",
					left: 3,
				};
				for (let i = 1; i <= 3; i++)
					await refusal(
						await ask(await mint()),
						503,
						"issuer_unavailable",
						`failure ${i}`,
					);
				decisionAnswer = undefined;
				// Open: a cold request is refused without an issuer call.
				const before = traffic();
				await refusal(
					await ask(await mint()),
					503,
					"issuer_unavailable",
					"open: refused at once",
				);
				assert.deepEqual(traffic(), before, "open: no issuer call");
				// The held call is answered. Its decision closes the breaker
				// then and there, not when the window runs out.
				land();
				await admitted(await held, "the call that began earlier is admitted");
				const asked = issuerCalls.decision;
				await admitted(
					await ask(await mint()),
					"closed by the decision that landed while open",
				);
				assert.equal(issuerCalls.decision, asked + 1, "that request was asked");
			} finally {
				decisionGate = undefined;
				decisionAnswer = undefined;
				await late.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"one-4s-budget-covers-every-leg-of-one-admission",
		async () => {
			const budgeted = await gatewayApp(gatewayEnv, { issuerFetch });
			const over = async (name: string) => {
				const bearer = await mint();
				const started = Date.now();
				const response = await messagesRequest({ bearer }, acmeOrg, budgeted);
				const elapsed = Date.now() - started;
				await refusal(response, 503, "issuer_unavailable", name);
				assert.ok(
					elapsed >= 3800 && elapsed < 4800,
					`${name}: the admission ended after ${elapsed} ms`,
				);
			};
			try {
				// Each leg answers 1.5 s late, under the per-call bound. Together
				// they overrun the budget, so the decision gets only what is left.
				slowMs = 1500;
				issuerFault = "slow";
				await over("three slow legs");
				// The retry spends the same budget: a machine token refused
				// once. The second token call would end at 4.2 s, so the
				// budget cuts it and the retried decision never starts.
				budgeted.stellarcAuth?.resetCaches();
				slowMs = 1400;
				decisionAnswer = {
					status: 401,
					error: "client_credentials_token_required",
					left: 1,
				};
				const decided = issuerCalls.decision;
				await over("a retry inside the same budget");
				assert.equal(
					issuerCalls.decision,
					decided + 1,
					"the retried decision never started: the call before it used what was left",
				);
			} finally {
				await budgeted.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"issuer-principal-lookup-requires-the-issuer-origin",
		async () => {
			for (const user of ["erin", "frank"]) {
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
			}
			// What the S2 code wrote for an issuer user: this human's row,
			// with no marker. It is not the issuer's, so it is a conflict.
			await owner.unsafe(
				`INSERT INTO gw_principal(id,kind,org,subject,permissions) VALUES ('${issued("acme", "erin")}','human','acme','stellarc-auth:acme:erin','["llm:stream","mcp:status"]')`,
			);
			await refusal(
				await messagesRequest(
					{ bearer: await userToken(gateway, "erin") },
					acmeOrg,
				),
				403,
				"issuer_principal_conflict",
				"a row without the issuer origin",
			);
			const [untouched] =
				await owner`SELECT origin,permissions FROM gw_principal WHERE id=${issued("acme", "erin")}`;
			assert.deepEqual(
				untouched,
				{ origin: "local", permissions: ["llm:stream", "mcp:status"] },
				"the row was not adopted or rewritten",
			);
			// A first admission writes the marker, and the next one finds it.
			await admitted(
				await messagesRequest(
					{ bearer: await userToken(gateway, "frank") },
					acmeOrg,
				),
				"frank's first admission",
			);
			const [created] =
				await owner`SELECT kind,origin FROM gw_principal WHERE subject='stellarc-auth:acme:frank'`;
			assert.deepEqual(
				created,
				{ kind: "human", origin: "stellarc-auth" },
				"an issuer upsert sets the origin",
			);
			await admitted(
				await messagesRequest(
					{ bearer: await userToken(gateway, "frank") },
					acmeOrg,
				),
				"frank's second admission",
			);
		},
		8000,
		"s3",
	);

	await check(
		"share-use-follows-the-origin-marker-and-the-human-kind",
		async () => {
			const policy = gw.messagesModelShares;
			assert.ok(policy, "messages share policy configured");
			// Policy level: the actor is stated as the store reads a principal.
			const use = (id: string, origin: "local" | "stellarc-auth") =>
				gw.store.admissionTransaction(async (tx, run) => {
					const [row] =
						await tx`SELECT id,kind,org,permissions FROM gw_principal WHERE id=${id}`;
					assert.ok(row, `principal ${id} exists`);
					const actor = {
						id: row.id,
						kind: row.kind,
						org: row.org,
						permissions: row.permissions as string[],
						origin,
					} as Principal;
					return {
						seen: await policy.check(run, actor),
						taken: (await policy.reserve(run, actor)) !== false,
					};
				});
			const [issuerUser] =
				await owner`SELECT id FROM gw_principal WHERE subject='stellarc-auth:acme:alice'`;
			assert.deepEqual(
				await use(issuerUser.id, "stellarc-auth"),
				{ seen: true, taken: true },
				"an issuer human uses the org's current share",
			);
			// The bootstrap operator: a local human, principal-scoped as before.
			assert.deepEqual(
				await use("operator", "local"),
				{ seen: false, taken: false },
				"a local human cannot use an agent share",
			);
			// An id prefix is only a name.
			const lookalike = `sa_${"f".repeat(24)}`;
			await owner.unsafe(
				`INSERT INTO gw_principal(id,kind,org,subject,permissions) VALUES ('${lookalike}','human','acme','local-lookalike','["llm:stream"]')`,
			);
			assert.deepEqual(
				await use(lookalike, "local"),
				{ seen: false, taken: false },
				"an sa_ id alone does not widen share use",
			);
			// No credential path issues a share to a human; should one ever
			// point at a local human, it still gives nothing.
			await owner`INSERT INTO gw_model_share(id,org,principal,connection,expires_at,remaining,revoked,issued_by) VALUES (${crypto.randomUUID()},'acme','operator',${policy.connection},clock_timestamp()+interval '60 seconds',5,false,'operator')`;
			try {
				assert.deepEqual(
					await use("operator", "local"),
					{ seen: false, taken: false },
					"a share row does not make a local human a share user",
				);
			} finally {
				await owner`DELETE FROM gw_model_share WHERE principal='operator'`;
			}
			// The marker alone is not enough either. (The database no longer
			// lets an agent carry it, so here only the policy is stated.)
			const agentLookalike = crypto.randomUUID();
			await owner.unsafe(
				`INSERT INTO gw_principal(id,kind,org,subject,permissions) VALUES ('${agentLookalike}','agent','acme','stellarc-auth:acme:agent-lookalike','["llm:stream"]')`,
			);
			assert.deepEqual(
				await use(agentLookalike, "stellarc-auth"),
				{ seen: false, taken: false },
				"an agent with the marker stays principal-scoped",
			);
		},
		8000,
		"s3",
	);

	await check(
		"a-held-stream-reasks-the-decision-and-withholds-what-was-held-once-it-is-refused",
		async () => {
			const encoder = new TextEncoder();
			const decoder = new TextDecoder();
			const cut = messagesWire.indexOf("\n\n") + 2;
			// An upstream that answers with the first event, then waits.
			const held = () => {
				let controller!: ReadableStreamDefaultController<Uint8Array>;
				let enter!: () => void;
				const entered = new Promise<void>((resolve) => {
					enter = resolve;
				});
				upstreamCancelled = false;
				nextUpstream = new ReadableStream<Uint8Array>(
					{
						start(c) {
							controller = c;
							c.enqueue(encoder.encode(messagesWire.slice(0, cut)));
						},
						pull() {
							enter();
						},
						cancel() {
							upstreamCancelled = true;
						},
					},
					{ highWaterMark: 0 },
				);
				return {
					entered,
					release: () =>
						controller.enqueue(encoder.encode(messagesWire.slice(cut))),
				};
			};
			const frame = (type: string, reason: string) =>
				`event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message: reason } })}\n\n`;
			// The first event is released; then the decision is revoked and
			// the rest of the reply arrives. What was held must not come out.
			const withheld = async (
				name: string,
				bearer: string,
				type: string,
				reason: string,
				revoke: () => Promise<void>,
				via: typeof gw = gw,
			) => {
				const sent = countSends();
				const stream = held();
				const response = await messagesRequest({ bearer }, acmeOrg, via);
				assert.equal(response.status, 200, `${name}: admitted`);
				assert.ok(response.body, `${name}: a stream body`);
				const reader = response.body.getReader();
				const first = await reader.read();
				assert.equal(first.done, false, `${name}: a first event`);
				assert.match(
					decoder.decode(first.value),
					/event: message_start/,
					`${name}: the first event was released`,
				);
				const second = reader.read();
				await stream.entered;
				await revoke();
				stream.release();
				const text = decoder.decode((await second).value);
				assert.equal(text, frame(type, reason), `${name}: withheld`);
				assert.equal(
					(await reader.read()).done,
					true,
					`${name}: the stream ended there`,
				);
				assert.equal(
					upstreamCancelled,
					true,
					`${name}: the upstream was cancelled`,
				);
				assert.equal(
					countSends(),
					sent + 1,
					`${name}: one upstream send, no retry`,
				);
				const run = response.headers.get("x-stellarc-run-id");
				const [outcome] =
					await owner`SELECT outcome FROM gw_run WHERE id=${run}`;
				assert.equal(outcome.outcome, "failed", `${name}: the run failed`);
			};
			// Control: released while the decision still stands. The whole
			// reply arrives, on one decision: the rechecks read the cache.
			{
				const decided = issuerCalls.decision;
				const stream = held();
				const response = await messagesRequest(
					{ bearer: await mint() },
					acmeOrg,
				);
				void stream.entered.then(() => stream.release());
				const text = await response.text();
				assert.match(
					text,
					/fixture only[\s\S]*event: message_stop/,
					"the whole reply arrived",
				);
				assert.equal(
					issuerCalls.decision,
					decided + 1,
					"one decision served the whole stream",
				);
			}
			// The ceiling removed after the cache window: the live decision
			// then grants nothing, and the gateway's own scope check ends it.
			try {
				await withheld(
					"ceiling removed",
					await mint(),
					"permission_error",
					"scope_denied",
					async () => {
						await sleep(1100);
						await setCeiling("acme", { permissions: [] });
					},
				);
			} finally {
				await setCeiling("acme", {
					permissions: ["gateway:llm:stream", "gateway:mcp:status"],
				});
				gw.stellarcAuth?.resetCaches();
			}
			// The session ended: the issuer itself refuses.
			{
				const bearer = await userToken(gateway, "alice");
				const sid = payloadOf(bearer).sid as string;
				await withheld(
					"session ended",
					bearer,
					"permission_error",
					"issuer_decision_denied",
					async () => {
						gw.stellarcAuth?.resetCaches();
						await ownerAuth`DELETE FROM session WHERE id=${sid}`;
					},
				);
			}
			// The issuer cannot be asked at all.
			await withheld(
				"issuer unavailable",
				await mint(),
				"api_error",
				"issuer_unavailable",
				async () => {
					gw.stellarcAuth?.resetCaches();
					issuerFault = "down";
				},
			);
			issuerFault = false;
			// The access token itself runs out: the re-ask verifies it again.
			{
				const bearer = await mint();
				try {
					await withheld(
						"token expired",
						bearer,
						"authentication_error",
						"issuer_token_invalid",
						async () => {
							verifyClock = new Date(Date.now() + 6 * 60_000);
						},
					);
				} finally {
					verifyClock = undefined;
				}
			}
			// Through the breaker: three failures elsewhere open it. A request
			// that would ask the issuer is refused at once; a fresh cache
			// answer is still served, grant or refusal, and the held stream
			// reads one.
			{
				// Its decisions stay fresh for 5 s: across the window below.
				const breaking = await gatewayApp(gatewayEnv, {
					issuerFetch,
					issuerDecisionTtlMs: 5000,
				});
				const ask = async (bearer: string): Promise<Ask> => {
					const started = Date.now();
					const response = await messagesRequest({ bearer }, acmeOrg, breaking);
					return { response, elapsed: Date.now() - started };
				};
				const failing = (on: boolean) => {
					decisionAnswer = on
						? {
								status: 503,
								error: "audit_unavailable",
								left: Number.POSITIVE_INFINITY,
							}
						: undefined;
				};
				try {
					// A refusal the issuer already gave is remembered too.
					const refused = await mint();
					decisionAnswer = {
						status: 403,
						error: "not_a_member",
						left: 1,
					};
					await refusal(
						(await ask(refused)).response,
						403,
						"issuer_decision_denied",
						"a refusal to remember",
					);
					const stream = held();
					const streamBearer = await mint();
					const response = await messagesRequest(
						{ bearer: streamBearer },
						acmeOrg,
						breaking,
					);
					assert.equal(
						response.status,
						200,
						"admitted before the breaker opens",
					);
					assert.ok(response.body, "a stream body");
					const reader = response.body.getReader();
					await reader.read();
					const second = reader.read();
					await stream.entered;
					failing(true);
					for (let i = 1; i <= 3; i++)
						await refusal(
							(await ask(await mint())).response,
							503,
							"issuer_unavailable",
							`failure ${i}`,
						);
					const decided = issuerCalls.decision;
					// Cold: refused at once, without asking.
					const cold = await ask(await mint());
					await refusal(
						cold.response,
						503,
						"issuer_unavailable",
						"a cold request while the breaker is open",
					);
					assert.ok(
						cold.elapsed < 1500,
						`the cold request was refused after ${cold.elapsed} ms`,
					);
					// Warm: the grant and the remembered refusal are served.
					await admitted(
						(await ask(streamBearer)).response,
						"a warm grant while the breaker is open",
					);
					await refusal(
						(await ask(refused)).response,
						403,
						"issuer_decision_denied",
						"a warm refusal while the breaker is open",
					);
					assert.equal(
						issuerCalls.decision,
						decided,
						"nothing was asked while the breaker is open",
					);
					// The held stream's rechecks read the same warm grant.
					stream.release();
					let text = decoder.decode((await second).value);
					for (;;) {
						const next = await reader.read();
						if (next.done) break;
						text += decoder.decode(next.value);
					}
					assert.match(
						text,
						/fixture only[\s\S]*event: message_stop/,
						"the whole rest of the reply was released",
					);
					assert.equal(
						issuerCalls.decision,
						decided,
						"the held stream's rechecks read the cache: nothing was asked",
					);
				} finally {
					failing(false);
					await breaking.dispose();
				}
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-caller-that-leaves-during-an-issuer-call-is-counted-and-audited-nothing",
		async () => {
			const counting = await gatewayApp(gatewayEnv, { issuerFetch });
			const counted = async () => (await counting.issuerRequestAborts()).count;
			try {
				const before = await counted();
				const denies = await countDenies();
				issuerFault = "stall-token";
				for (let i = 1; i <= 3; i++) {
					const caller = new AbortController();
					const pending = messagesRequest(
						{ bearer: await mint() },
						acmeOrg,
						counting,
						{ signal: caller.signal },
					);
					await sleep(300);
					caller.abort();
					await refusal(
						await pending,
						408,
						"request_deadline",
						`caller ${i} left`,
					);
					assert.equal(
						await counted(),
						before + i,
						`counter after caller ${i} left`,
					);
				}
				assert.equal(
					await countDenies(),
					denies,
					"nothing is recorded against a caller that is gone",
				);
				issuerFault = false;
				// All three waited for one fetch, which ends by its own bound.
				await sleep(2500);
				// Three departed callers are not three issuer failures.
				const decided = issuerCalls.decision;
				await admitted(
					await messagesRequest({ bearer: await mint() }, acmeOrg, counting),
					"the issuer is still asked",
				);
				assert.equal(issuerCalls.decision, decided + 1);
				assert.equal(
					await counted(),
					before + 3,
					"a completed request is not counted",
				);
			} finally {
				await counting.dispose();
			}
		},
		8000,
		"s3",
	);

	// ---- r2 of the independent review: what the breaker counts -------------

	await check(
		"a-refused-gateway-client-opens-the-breaker",
		async () => {
			// The gateway's own client being refused was never counted. Each
			// admission that ends in it is one issuer failure, so three open
			// the breaker like any other.
			const openedBy = async (
				name: string,
				arm: () => void,
				asked: (before: number[]) => number[],
				fresh = false,
			) => {
				const refusing = await gatewayApp(gatewayEnv, { issuerFetch });
				const ask = async (): Promise<Ask> => {
					const started = Date.now();
					const response = await messagesRequest(
						{ bearer: await mint() },
						acmeOrg,
						refusing,
					);
					return { response, elapsed: Date.now() - started };
				};
				try {
					await admitted((await ask()).response, `${name}: warm`);
					arm();
					for (let i = 1; i <= 3; i++) {
						// A machine token held from before is never shown to the
						// token endpoint: drop it, so that endpoint is asked.
						if (fresh) refusing.stellarcAuth?.resetCaches();
						const before = traffic();
						await refusal(
							(await ask()).response,
							503,
							"issuer_unavailable",
							`${name}, admission ${i}`,
						);
						assert.deepEqual(
							traffic(),
							asked(before),
							`${name}, admission ${i}: issuer calls (token, decision)`,
						);
					}
					const before = traffic();
					const { response, elapsed } = await ask();
					await refusal(response, 503, "issuer_unavailable", `${name}: open`);
					assert.deepEqual(
						traffic(),
						before,
						`${name}: open, and the issuer was not asked`,
					);
					assert.ok(elapsed < 1500, `${name}: refused after ${elapsed} ms`);
				} finally {
					issuerFault = false;
					decisionAnswer = undefined;
					await refusing.dispose();
				}
			};
			await openedBy(
				"the token endpoint refuses the gateway's client",
				() => {
					issuerFault = "token-401";
				},
				([token, decision]) => [token + 1, decision],
				true,
			);
			await openedBy(
				"the decision endpoint keeps refusing the machine token",
				() => {
					decisionAnswer = {
						status: 401,
						error: "client_credentials_token_required",
						left: Number.POSITIVE_INFINITY,
					};
				},
				([token, decision]) => [token + 3, decision + 3],
				true,
			);
		},
		30000,
		"s3",
	);

	await check(
		"an-uncached-machine-token-does-not-hide-consecutive-failures",
		async () => {
			const uncached = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				// The token endpoint is healthy and asked before each dead
				// decision (the machine token is dropped every time). Leg by
				// leg that reads as success, failure, success: per admission
				// it is three failures.
				decisionAnswer = {
					status: 503,
					error: "audit_unavailable",
					left: Number.POSITIVE_INFINITY,
				};
				for (let i = 1; i <= 3; i++) {
					uncached.stellarcAuth?.resetCaches();
					const [token, decision] = traffic();
					await refusal(
						await messagesRequest({ bearer: await mint() }, acmeOrg, uncached),
						503,
						"issuer_unavailable",
						`dead decision ${i}`,
					);
					assert.deepEqual(
						traffic(),
						[token + 1, decision + 1],
						`dead decision ${i}: a token was fetched, then the decision failed`,
					);
				}
				const before = traffic();
				await refusal(
					await messagesRequest({ bearer: await mint() }, acmeOrg, uncached),
					503,
					"issuer_unavailable",
					"open after three",
				);
				assert.deepEqual(traffic(), before, "open after three: no issuer call");
			} finally {
				await uncached.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-healthy-jwks-reply-alone-does-not-restart-the-failure-count",
		async () => {
			const keying = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				// Cold keys: each of two requests fetches the JWKS and fails.
				issuerFault = "down";
				for (let i = 1; i <= 2; i++)
					await refusal(
						await messagesRequest({ bearer: await mint() }, acmeOrg, keying),
						503,
						"issuer_unavailable",
						`keys down ${i}`,
					);
				issuerFault = false;
				// A JWKS reply jose reads, then a signature that fails: keys
				// alone are no decision, so the two failures still stand.
				const jwks = issuerCalls.jwks;
				await refusal(
					await messagesRequest(
						{ bearer: tamper(await mint()) },
						acmeOrg,
						keying,
					),
					401,
					"issuer_token_invalid",
					"keys read, signature refused",
				);
				assert.equal(issuerCalls.jwks, jwks + 1, "the JWKS was fetched");
				// One more is the third.
				decisionAnswer = {
					status: 503,
					error: "audit_unavailable",
					left: Number.POSITIVE_INFINITY,
				};
				await refusal(
					await messagesRequest({ bearer: await mint() }, acmeOrg, keying),
					503,
					"issuer_unavailable",
					"the third failure",
				);
				const before = traffic();
				await refusal(
					await messagesRequest({ bearer: await mint() }, acmeOrg, keying),
					503,
					"issuer_unavailable",
					"open: refused at once",
				);
				assert.deepEqual(traffic(), before, "open: no issuer call");
			} finally {
				await keying.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"an-open-breaker-is-not-bypassed-by-a-cold-key-set",
		async () => {
			const cold = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				// Keys never arrived: three admissions fail at the JWKS fetch.
				issuerFault = "down";
				for (let i = 1; i <= 3; i++)
					await refusal(
						await messagesRequest({ bearer: await mint() }, acmeOrg, cold),
						503,
						"issuer_unavailable",
						`keys down ${i}`,
					);
				issuerFault = false;
				// The issuer is back, the keys are still cold and the breaker
				// is open: nothing reaches the issuer, keys included.
				const before = calls();
				const started = Date.now();
				await refusal(
					await messagesRequest({ bearer: await mint() }, acmeOrg, cold),
					503,
					"issuer_unavailable",
					"cold keys while the breaker is open",
				);
				assert.ok(Date.now() - started < 1500, "refused at once");
				assert.deepEqual(
					calls(),
					before,
					"the keys were fetched while the breaker is open",
				);
			} finally {
				await cold.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-jwks-reply-that-is-not-a-key-set-is-503-and-is-one-issuer-failure",
		async () => {
			const unreadable = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				// jose would surface an unreadable set as a failed
				// verification, which is the caller's 401.
				let i = 0;
				for (const fault of [
					"jwks-garbage",
					"jwks-not-a-set",
					"jwks-not-keys",
				] as const) {
					issuerFault = fault;
					const sent = countSends();
					const jwks = issuerCalls.jwks;
					i++;
					await refusal(
						await messagesRequest(
							{ bearer: await mint() },
							acmeOrg,
							unreadable,
						),
						503,
						"issuer_unavailable",
						`a 200 that is not a key set, reply ${i}`,
					);
					assert.equal(countSends(), sent, fault);
					assert.equal(issuerCalls.jwks, jwks + 1, `${fault}: fetched`);
				}
				// Three of them are three failures.
				const jwks = issuerCalls.jwks;
				await refusal(
					await messagesRequest({ bearer: await mint() }, acmeOrg, unreadable),
					503,
					"issuer_unavailable",
					"open after three unreadable replies",
				);
				assert.equal(issuerCalls.jwks, jwks, "open: the issuer was not asked");
			} finally {
				await unreadable.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-jwks-reply-without-http-200-is-issuer-unavailability",
		async () => {
			const cold = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				issuerFault = "jwks-wrong-status";
				const before = calls();
				for (let i = 0; i < 4; i++) {
					await refusal(
						await messagesRequest({ bearer: await mint() }, acmeOrg, cold),
						503,
						"issuer_unavailable",
						"the issuer did not return 200 OK",
					);
				}
				assert.deepEqual(calls(), [before[0] + 3, before[1], before[2]]);
			} finally {
				await cold.dispose();
			}
		},
		20000,
		"s3",
	);

	for (const cut of ["timeout", "last-waiter"] as const) {
		await check(
			`a-cut-issuer-wait-does-not-commit-a-result-${cut}`,
			async () => {
				const reply = Promise.withResolvers<void>();
				const entered = Promise.withResolvers<void>();
				const ended = Promise.withResolvers<void>();
				const caller = new AbortController();
				let hold = true;
				const bounded = await gatewayApp(gatewayEnv, {
					issuerFetch: async (input, init) => {
						if (!hold || !String(input).endsWith("/v1/decisions/authorization"))
							return issuerFetch(input, init);
						hold = false;
						const response = await issuerFetch(input, init);
						entered.resolve();
						await reply.promise;
						ended.resolve();
						return response;
					},
				});
				try {
					const issuer = bounded.stellarcAuth;
					assert.ok(issuer);
					const bearer = await mint();
					const pending = issuer.admit(bearer, "acme", caller.signal);
					await entered.promise;
					if (cut === "last-waiter") caller.abort();
					const result = await Promise.race([pending, sleep(4000)]);
					assert.equal(result?.failure?.reason, "issuer_unavailable", cut);
					if (cut === "last-waiter") {
						// Work for a new waiter can start before the old transport exits.
						const before = issuerCalls.decision;
						const retry = issuer.admit(bearer, "acme");
						const result = await Promise.race([retry, sleep(1000)]);
						assert.ok(
							result && !result.failure,
							"fresh decision, not the old flight",
						);
						assert.equal(issuerCalls.decision, before + 1);
						issuer.resetCaches();
					}
					reply.resolve();
					await ended.promise;
					await sleep(0);
					assert.equal(issuer.cacheSize(), 0, cut);
				} finally {
					reply.resolve();
					await bounded.dispose();
				}
			},
			7000,
			"s3",
		);
	}

	for (const cut of ["reading-body", "before-headers"] as const) {
		await check(
			`issuer-permits-cover-response-cleanup-${cut}`,
			async () => {
				const cleanup = Promise.withResolvers<void>();
				let hold:
					| ((signal?: AbortSignal | null) => Promise<Response>)
					| undefined;
				let sent = 0;
				const app = await gatewayApp(gatewayEnv, {
					issuerFetch: async (input, init) => {
						if (String(input).endsWith("/v1/decisions/authorization")) {
							sent++;
							if (hold) return hold(init?.signal);
						}
						return issuerFetch(input, init);
					},
				});
				try {
					const issuer = app.stellarcAuth;
					assert.ok(issuer);
					assert.equal(
						(await issuer.admit(await mint(), "acme")).failure,
						undefined,
					);
					// Four people: one of them alone may hold only two permits.
					for (const token of await crowd(4)) {
						const entered = Promise.withResolvers<void>();
						const cancelled = Promise.withResolvers<void>();
						const caller = new AbortController();
						hold = async (signal) => {
							if (cut === "before-headers") {
								assert.ok(signal);
								entered.resolve();
								await new Promise<void>((resolve) =>
									signal.addEventListener("abort", () => resolve(), {
										once: true,
									}),
								);
							}
							return new Response(
								new ReadableStream(
									{
										pull() {
											entered.resolve();
										},
										cancel() {
											cancelled.resolve();
											return cleanup.promise;
										},
									},
									{ highWaterMark: 0 },
								),
							);
						};
						const pending = issuer.admit(token, "acme", caller.signal);
						await entered.promise;
						caller.abort();
						assert.equal((await pending).failure?.reason, "issuer_unavailable");
						await cancelled.promise;
					}
					hold = undefined;
					await sleep(0);
					const sentBefore = sent;
					const bearer = await mint();
					assert.equal(
						(await issuer.admit(bearer, "acme")).failure?.reason,
						"issuer_unavailable",
						"no permit while response cleanup is pending",
					);
					assert.equal(sent, sentBefore);
					cleanup.resolve();
					await sleep(0);
					assert.equal((await issuer.admit(bearer, "acme")).failure, undefined);
					assert.equal(sent, sentBefore + 1);
				} finally {
					cleanup.resolve();
					await app.dispose();
				}
			},
			7000,
			"s3",
		);
	}

	// ---- every place that re-asks, each on its own seam ---------------------

	await check(
		"a-later-tool-call-reasks-the-decision-before-it-runs",
		async () => {
			// Each tools/call is one request, authorized once before its body
			// is read. This body arrives in two parts, so the decision changes
			// between that authorization and the tool's own.
			const rpc = {
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-11-25",
				"content-type": "application/json",
			};
			const init = await gw.handler(
				new Request(`${gatewayOrigin}/mcp`, {
					method: "POST",
					headers: { ...rpc, authorization: `Bearer ${await mint()}` },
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
			assert.equal(init.status, 200, "initialize");
			const session = init.headers.get("mcp-session-id");
			assert.ok(session, "a session");
			await init.text();
			const toolCall = async (bearer: string, revoke?: () => Promise<void>) => {
				const decided = issuerCalls.decision;
				const runs = await countRuns();
				const body = slowBody(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: {
							name: "call",
							arguments: {
								calls: { path: "tools.stellarc.status", input: {} },
							},
						},
					}),
				);
				const pending = gw.handler(
					new Request(`${gatewayOrigin}/mcp`, {
						method: "POST",
						headers: {
							...rpc,
							"mcp-session-id": session,
							authorization: `Bearer ${bearer}`,
						},
						body: body.body,
					}),
				);
				// The gateway authorizes before it reads the body.
				await body.taken;
				await revoke?.();
				body.release();
				return { raw: await replyText(await pending), decided, runs };
			};
			// Control: nothing changes and the tool runs.
			{
				const { raw, runs } = await toolCall(await mint());
				assert.match(
					raw,
					/configured-not-canary-verified/,
					"control: the tool ran",
				);
				assert.equal(await countRuns(), runs + 1, "control: one run");
			}
			const revoke = async () => {
				await setCeiling("acme", {
					permissions: ["gateway:llm:stream"],
				});
				gw.stellarcAuth?.resetCaches();
			};
			try {
				const { raw, decided, runs } = await toolCall(await mint(), revoke);
				assert.match(raw, /Tool denied or unavailable/, "the tool was denied");
				assert.ok(
					!/configured-not-canary-verified/.test(raw),
					"the tool ran on the admitted identity",
				);
				assert.equal(
					issuerCalls.decision,
					decided + 2,
					"asked once at admission and again before the tool ran",
				);
				assert.equal(
					await countRuns(),
					runs,
					"a run was admitted for the tool all the same",
				);
			} finally {
				await setCeiling("acme", {
					permissions: ["gateway:llm:stream", "gateway:mcp:status"],
				});
				gw.stellarcAuth?.resetCaches();
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-tool-recheck-reasks-the-decision-before-releasing-what-was-read",
		async () => {
			const resendEnv = {
				GATEWAY_RESEND_ORG: "acme",
				GATEWAY_RESEND_CONNECTION: "fixture-project",
				GATEWAY_RESEND_SECRET: resendSecret,
			};
			const integration = configuredIntegration(resendEnv);
			assert.ok(integration, "the integration is configured");
			const listDomains = integration.operations.find(
				(operation) => operation.key === "resend.listDomains",
			);
			assert.ok(listDomains, "the registry operation is configured");
			const scoped = await gatewayApp(
				{ ...gatewayEnv, ...resendEnv },
				{ issuerFetch },
			);
			// The fixture states the issuer's answer: the live decision
			// grants the integration's scope.
			const grant = (body: Record<string, unknown>) => ({
				...body,
				permissions: [
					...((body.permissions as string[]) ?? []),
					`gateway:${listDomains.scope}`,
				],
			});
			try {
				rewriteDecision = grant;
				const rpc = {
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": "2025-11-25",
					"content-type": "application/json",
				};
				const headers = { ...rpc, authorization: `Bearer ${await mint()}` };
				const init = await scoped.handler(
					new Request(`${gatewayOrigin}/mcp`, {
						method: "POST",
						headers,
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
				assert.equal(init.status, 200, "initialize");
				const session = init.headers.get("mcp-session-id");
				assert.ok(session, "a session");
				await init.text();
				// One user, so one session binding; a fresh token each time, so
				// every call starts with a cold decision.
				const call = (bearer: string) =>
					scoped.handler(
						new Request(`${gatewayOrigin}/mcp`, {
							method: "POST",
							headers: {
								...rpc,
								"mcp-session-id": session,
								authorization: `Bearer ${bearer}`,
							},
							body: JSON.stringify({
								jsonrpc: "2.0",
								id: 2,
								method: "tools/call",
								params: {
									name: "call",
									arguments: {
										calls: { path: "tools.resend.listDomains", input: {} },
									},
								},
							}),
						}),
					);
				// Control: the read is released while the scope stands.
				resendSends = 0;
				{
					const control = await replyText(await call(await mint()));
					assert.match(
						control,
						/fixture\.invalid/,
						"control: the domains were read",
					);
					assert.equal(resendSends, 1, "control: one upstream read");
				}
				// The upstream is asked, then holds its reply.
				const reading = Promise.withResolvers<void>();
				const reply = Promise.withResolvers<Response>();
				resendUpstream = () => {
					reading.resolve();
					return reply.promise;
				};
				const decided = issuerCalls.decision;
				const pending = call(await mint());
				await Promise.race([
					reading.promise,
					pending.then(() =>
						assert.fail("the tool returned before the upstream was asked"),
					),
				]);
				// The scope is gone by the time the reply arrives.
				rewriteDecision = undefined;
				scoped.stellarcAuth?.resetCaches();
				reply.resolve(resendList("withheld-after-revocation.invalid"));
				const raw = await replyText(await pending);
				assert.match(raw, /Tool denied or unavailable/, "the tool was denied");
				assert.ok(
					!/withheld-after-revocation/.test(raw),
					"the read was released although the scope was revoked",
				);
				assert.equal(
					issuerCalls.decision,
					decided + 2,
					"asked once at admission and again before the release",
				);
				assert.equal(resendSends, 2, "one upstream read, no retry");
			} finally {
				await scoped.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"count-tokens-reasks-the-decision-before-the-upstream-call",
		async () => {
			// Authorized once before its body is read, which is where the
			// decision changes: the body arrives in two parts.
			const ask = async (bearer: string, revoke?: () => Promise<void>) => {
				const body = slowBody(
					JSON.stringify({
						model: messagesAlias,
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "fixture only" }],
							},
						],
					}),
				);
				const pending = gw.handler(
					new Request(`${gatewayOrigin}/v1/messages/count_tokens`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${bearer}`,
							"content-type": "application/json",
						},
						body: body.body,
					}),
				);
				await body.taken;
				await revoke?.();
				body.release();
				return pending;
			};
			// Control: nothing changes.
			{
				const control = await ask(await mint());
				const text = await control.text();
				assert.equal(control.status, 200, text);
				assert.deepEqual(JSON.parse(text), { input_tokens: 11 });
			}
			const revoke = async () => {
				await setCeiling("acme", {
					permissions: ["gateway:mcp:status"],
				});
				gw.stellarcAuth?.resetCaches();
			};
			try {
				const counted = countAsks.length;
				const decided = issuerCalls.decision;
				const response = await ask(await mint(), revoke);
				await refusal(
					response,
					403,
					"scope_denied",
					"count_tokens after llm:stream was removed",
				);
				assert.equal(
					countAsks.length,
					counted,
					"the upstream was called on the admitted identity",
				);
				assert.equal(
					issuerCalls.decision,
					decided + 2,
					"asked once at admission and again before the upstream call",
				);
			} finally {
				await setCeiling("acme", {
					permissions: ["gateway:llm:stream", "gateway:mcp:status"],
				});
				gw.stellarcAuth?.resetCaches();
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-run-admission-reasks-the-decision-before-the-run",
		async () => {
			const ask = async (bearer: string, revoke?: () => Promise<void>) => {
				const body = slowBody(
					JSON.stringify({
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
				);
				const pending = gw.handler(
					new Request(`${gatewayOrigin}/v1/messages`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${bearer}`,
							"content-type": "application/json",
						},
						body: body.body,
					}),
				);
				await body.taken;
				await revoke?.();
				body.release();
				return pending;
			};
			// Control: nothing changes.
			{
				const control = await ask(await mint());
				assert.equal(control.status, 200, "control: admitted");
				assert.match(await control.text(), /event: message_stop/);
			}
			const revoke = async () => {
				await setCeiling("acme", {
					permissions: ["gateway:mcp:status"],
				});
				gw.stellarcAuth?.resetCaches();
			};
			try {
				const sent = countSends();
				const runs = await countRuns();
				const decided = issuerCalls.decision;
				const response = await ask(await mint(), revoke);
				await refusal(
					response,
					403,
					"scope_denied",
					"the run after llm:stream was removed",
				);
				assert.equal(
					countSends(),
					sent,
					"the upstream was sent on the admitted identity",
				);
				assert.equal(
					await countRuns(),
					runs,
					"a run was admitted on the admitted identity",
				);
				assert.equal(
					issuerCalls.decision,
					decided + 2,
					"asked once at admission and again before the run",
				);
			} finally {
				await setCeiling("acme", {
					permissions: ["gateway:llm:stream", "gateway:mcp:status"],
				});
				gw.stellarcAuth?.resetCaches();
			}
		},
		20000,
		"s3",
	);

	// ---- shared decisions, departed callers, the migration ------------------

	await check(
		"parallel-requests-for-one-decision-share-one-issuer-call-and-one-cap-place",
		async () => {
			const shared = await gatewayApp(gatewayEnv, {
				issuerFetch,
				issuerDecisionTtlMs: 1000,
			});
			const ask = async (bearer: string): Promise<Ask> => {
				const started = Date.now();
				const response = await messagesRequest({ bearer }, acmeOrg, shared);
				return { response, elapsed: Date.now() - started };
			};
			let outstanding: Promise<Ask>[] = [];
			try {
				const bearer = await mint();
				await admitted((await ask(bearer)).response, "warm");
				// The entry passes its TTL: four requests, as many as one person
				// may have, then arrive cold together, at the window's edge.
				await sleep(1100);
				issuerFault = "stall-decision";
				// Three other people already hold places.
				const others = await crowd(3);
				outstanding = others.map((other) => ask(other));
				await sleep(300);
				const decided = issuerCalls.decision;
				// One place was left: either the four share it, or all but
				// one of them are refused at once.
				const four = Array.from({ length: 4 }, () => ask(bearer));
				const all = await Promise.all(four);
				for (const { response } of all)
					await refusal(
						response,
						503,
						"issuer_unavailable",
						"the stalled shared decision",
					);
				assert.ok(
					all.every((outcome) => outcome.elapsed >= 2500),
					`the four all waited on the one call (${all.map((outcome) => outcome.elapsed).join(", ")} ms)`,
				);
				assert.equal(
					issuerCalls.decision,
					decided + 1,
					"one decision call for the four",
				);
				const rest = await Promise.all(outstanding);
				outstanding = [];
				for (const { response } of rest)
					await refusal(
						response,
						503,
						"issuer_unavailable",
						"the three others",
					);
			} finally {
				await Promise.allSettled(outstanding);
				await shared.dispose();
			}
		},
		30000,
		"s3",
	);

	await check(
		"a-request-ended-by-shutdown-is-not-counted-as-a-client-leaving",
		async () => {
			const closing = await gatewayApp(gatewayEnv, { issuerFetch });
			const counted = async () => (await closing.issuerRequestAborts()).count;
			try {
				const before = await counted();
				issuerFault = "stall-token";
				const pending = messagesRequest(
					{ bearer: await mint() },
					acmeOrg,
					closing,
				);
				await sleep(300);
				await closing.dispose();
				issuerFault = false;
				await refusal(
					await pending,
					408,
					"request_deadline",
					"ended by shutdown",
				);
				assert.equal(
					await counted(),
					before,
					"shutdown was counted as a client leaving",
				);
			} finally {
				issuerFault = false;
			}
		},
		20000,
		"s3",
	);

	await check(
		"every-cap-place-a-departed-caller-held-is-free-again",
		async () => {
			const leaking = await gatewayApp(gatewayEnv, { issuerFetch });
			const ask = async (
				bearer: string,
				signal?: AbortSignal,
			): Promise<Ask> => {
				const started = Date.now();
				const response = await messagesRequest({ bearer }, acmeOrg, leaking, {
					signal,
				});
				return { response, elapsed: Date.now() - started };
			};
			let outstanding: Promise<Ask>[] = [];
			try {
				await admitted((await ask(await mint())).response, "warm");
				issuerFault = "stall-decision";
				// Twice: four callers hold all four places, a fifth is refused
				// at once, then the four leave. Eight callers in all.
				for (let round = 1; round <= 2; round++) {
					const bearers = await crowd(5);
					const callers = bearers.slice(0, 4).map(() => new AbortController());
					outstanding = bearers
						.slice(0, 4)
						.map((bearer, i) => ask(bearer, callers[i].signal));
					await sleep(300);
					const fifth = await ask(bearers[4]);
					await refusal(
						fifth.response,
						503,
						"issuer_unavailable",
						`round ${round}: a fifth caller while four wait`,
					);
					assert.ok(
						fifth.elapsed < 1500,
						`round ${round}: the fifth waited ${fifth.elapsed} ms`,
					);
					for (const caller of callers) caller.abort();
					const left = await Promise.all(outstanding);
					outstanding = [];
					for (const { response, elapsed } of left) {
						await refusal(
							response,
							408,
							"request_deadline",
							`round ${round}: a caller that left`,
						);
						assert.ok(
							elapsed < 2000,
							`round ${round}: settled after ${elapsed} ms`,
						);
					}
				}
				issuerFault = false;
				// All four places are free: four wait again, and no more.
				const bearers = await crowd(5);
				issuerFault = "stall-decision";
				outstanding = bearers.slice(0, 4).map((bearer) => ask(bearer));
				await sleep(300);
				const fifth = await ask(bearers[4]);
				await refusal(
					fifth.response,
					503,
					"issuer_unavailable",
					"a fifth caller while four wait",
				);
				const four = await Promise.all(outstanding);
				outstanding = [];
				for (const { response, elapsed } of four) {
					await refusal(response, 503, "issuer_unavailable", "stalled");
					assert.ok(
						elapsed >= 2500,
						`a place was not free again: one caller waited only ${elapsed} ms (${four.map((outcome) => outcome.elapsed).join(", ")} ms)`,
					);
				}
				issuerFault = false;
				await admitted(
					await messagesRequest({ bearer: agentKey.raw }, {}, leaking),
					"a static credential still runs",
				);
			} finally {
				await Promise.allSettled(outstanding);
				await leaking.dispose();
			}
		},
		30000,
		"s3",
	);

	await check(
		"the-migration-refuses-at-once-behind-a-lock-on-gw-principal",
		async () => {
			// What the owner CLI reads. Nothing here reaches beyond this
			// disposable cluster.
			const env = {
				...process.env,
				GATEWAY_OWNER_DATABASE_URL: ownerDsn,
				GATEWAY_BOOTSTRAP_SUBJECT: "issuer-fixture-migration",
				GATEWAY_RUNTIME_ROLE: "stellarc_gateway_runtime",
				GATEWAY_ORIGIN: gatewayOrigin,
				GATEWAY_OIDC_ISSUER: oidcIssuer,
				GATEWAY_OIDC_CLIENT: "fixture",
				GATEWAY_OIDC_SECRET: "fixture",
				GATEWAY_AUTH_SECRET: authConfig.secret,
				GATEWAY_OIDC_AUTHORIZE: `${oidcIssuer}/authorize`,
				GATEWAY_OIDC_TOKEN: `${oidcIssuer}/token`,
				GATEWAY_OIDC_JWKS: `${oidcIssuer}/keys`,
			};
			await owner.begin(async (tx) => {
				// Every admission reads gw_principal: a lock held on it is
				// what the migration must not queue behind.
				await tx`LOCK TABLE gw_principal IN ACCESS EXCLUSIVE MODE`;
				const started = Date.now();
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						"packages/core-auth/src/migrate.ts",
					],
					{ env, stdout: "pipe", stderr: "pipe" },
				);
				const killer = setTimeout(() => child.kill(), 12_000);
				try {
					const [code, err] = await Promise.all([
						child.exited,
						new Response(child.stderr).text(),
					]);
					const elapsed = Date.now() - started;
					assert.notEqual(code, 0, "the migration succeeded behind the lock");
					assert.match(
						err,
						/lock timeout/,
						`it ended for another reason after ${elapsed} ms: ${err.slice(0, 300)}`,
					);
					assert.ok(
						elapsed < 10_000,
						`the migration waited ${elapsed} ms behind the lock`,
					);
				} finally {
					clearTimeout(killer);
				}
			});
		},
		30000,
		"s3",
	);

	await check(
		"elicitation-mode-refused-before-issuer-audit-and-body",
		async () => {
			const bearer = await mint();
			const headers = {
				authorization: `Bearer ${bearer}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-11-25",
			};
			const initialize = JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-11-25",
					capabilities: {},
					clientInfo: { name: "issuer-fixture", version: "1" },
				},
			});
			const events = async () =>
				(await owner`SELECT count(*)::int AS n FROM gw_audit`)[0].n;
			const before = {
				calls: calls(),
				denies: await countDenies(),
				runs: await countRuns(),
				events: await events(),
			};
			// A valid issuer token: before the fix each of these asked the
			// issuer for a decision, and the body was read first.
			for (const query of [
				"?elicitation_mode=model",
				"?elicitation_mode=",
				"?elicitation_mode=Browser",
				"?elicitation_mode=default&elicitation_mode=default",
			]) {
				const body = slowBody(initialize);
				let taken = false;
				void body.taken.then(() => {
					taken = true;
				});
				const response = await gw.handler(
					new Request(`${gatewayOrigin}/mcp${query}`, {
						method: "POST",
						headers,
						body: body.body,
					}),
				);
				assert.equal(response.status, 400, query);
				assert.deepEqual(
					await response.json(),
					{ error: "unsupported_elicitation_mode" },
					query,
				);
				body.release();
				assert.equal(taken, false, `${query}: the body was read`);
			}
			assert.deepEqual(calls(), before.calls, "no issuer call");
			assert.equal(await countDenies(), before.denies, "no denial row");
			assert.equal(await countRuns(), before.runs, "no run");
			assert.equal(await events(), before.events, "no audit row");
			// Control: the same token under a valid mode is decided by the
			// issuer, and its body is read.
			const decided = issuerCalls.decision;
			const control = slowBody(initialize);
			const response = gw.handler(
				new Request(`${gatewayOrigin}/mcp?elicitation_mode=browser`, {
					method: "POST",
					headers,
					body: control.body,
				}),
			);
			const first = await Promise.race([
				control.taken.then(() => "taken" as const),
				response.then(
					() => "answered" as const,
					() => "answered" as const,
				),
			]);
			control.release();
			assert.equal(first, "taken", "answered before reading the body");
			assert.equal((await response).status, 200);
			await (await response).text();
			assert.equal(issuerCalls.decision, decided + 1, "the issuer was asked");
		},
		20000,
		"s3",
	);

	await check(
		"mcp-401-for-a-refused-issuer-token-is-exact-and-opaque",
		async () => {
			const token = tamper(await mint());
			const refused = await gw.handler(
				new Request(`${gatewayOrigin}/mcp`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
				}),
			);
			assert.equal(refused.status, 401);
			assert.equal(
				refused.headers.get("www-authenticate"),
				`Bearer resource_metadata="${gatewayOrigin}/.well-known/oauth-protected-resource/mcp"`,
			);
			const text = await refused.text();
			assert.deepEqual(JSON.parse(text), { error: "issuer_token_invalid" });
			assert.deepEqual(Object.keys(JSON.parse(text)), ["error"]);
			assert.ok(
				!text.includes("alice") &&
					!text.includes("acme") &&
					!text.includes(token),
				"no claim or token is echoed",
			);
		},
	);

	// ---- One person cannot fill the Gateway ----------------------------------

	const callerFull = async (response: Response, name: string) => {
		assert.equal(response.headers.get("retry-after"), "1", name);
		assert.match(response.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
		await refusal(response, 429, "caller_capacity", name);
	};
	/** A reply that has begun and never ends by itself. */
	const openStream = async (
		via: typeof gw,
		bearer: string,
		signal?: AbortSignal,
	) => {
		nextUpstream = new ReadableStream<Uint8Array>({
			start: (c) =>
				c.enqueue(
					new TextEncoder().encode(
						messagesWire.slice(0, messagesWire.indexOf("\n\n") + 2),
					),
				),
		});
		const response = await messagesRequest({ bearer }, acmeOrg, via, {
			signal,
		});
		if (response.status !== 200) nextUpstream = undefined;
		return response;
	};
	const close = (responses: Response[]) =>
		Promise.all(
			responses.map((response) =>
				response.body?.locked ? undefined : response.body?.cancel(),
			),
		);
	/** A request whose body stops halfway: it has its place and keeps it. */
	const stuck = async (
		via: typeof gw,
		path: string,
		headers: Headers2,
		signal?: AbortSignal,
	) => {
		const body = slowBody(JSON.stringify({ stuck: true }));
		const response = via.handler(
			new Request(`${gatewayOrigin}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: body.body,
				signal,
			}),
		);
		await Promise.race([
			body.taken,
			response.then(({ status }) => {
				throw new Error(`${path} did not wait for its body: ${status}`);
			}),
		]);
		return { response, release: body.release };
	};
	const alice = (bearer: string, org = "acme") => ({
		authorization: `Bearer ${bearer}`,
		"x-stellarc-org": org,
	});
	/** Asks for a place and gives it back: this admits no run. */
	const listModels = async (via: typeof gw, bearer: string) => {
		const response = await via.handler(
			new Request(`${gatewayOrigin}/v1/models`, { headers: alice(bearer) }),
		);
		await response.text();
		return response.status;
	};

	await check(
		"one-person-at-every-limit-leaves-room-for-another-and-for-a-static-credential",
		async () => {
			const fair = await gatewayApp(gatewayEnv, { issuerFetch });
			const streams: Response[] = [];
			const waiting: Awaited<ReturnType<typeof stuck>>[] = [];
			try {
				// Four places with two tokens in two orgs: two principals here, but
				// one person.
				const [one, two] = [await mint(), await mint()];
				for (const bearer of [one, two])
					streams.push(await openStream(fair, bearer));
				for (const response of streams) assert.equal(response.status, 200);
				for (const bearer of [one, two])
					waiting.push(
						await stuck(fair, "/v1/messages", alice(bearer, "beta")),
					);
				const before = {
					calls: calls(),
					sends: countSends(),
					runs: await countRuns(),
					denies: await countDenies(),
				};
				for (const [name, bearer, org] of [
					["the first token", one, "acme"],
					["the second token, the other org", two, "beta"],
					["a token never seen", await mint(), "acme"],
				] as const)
					await callerFull(
						await messagesRequest({ bearer }, { "x-stellarc-org": org }, fair),
						name,
					);
				await callerFull(
					await messagesRequest({ apiKey: one }, acmeOrg, fair),
					"the same token as an API key",
				);
				for (const [path, method] of [
					["/mcp", "POST"],
					["/v1/models", "GET"],
				])
					await callerFull(
						await fair.handler(
							new Request(`${gatewayOrigin}${path}`, {
								method,
								headers: alice(one),
							}),
						),
						path,
					);
				// And as somebody else, by name only: no body is waited for.
				for (let i = 0; i < 3; i++)
					assert.equal(
						(
							await fair.handler(
								new Request(`${gatewayOrigin}/api/auth/sign-out`, {
									method: "POST",
									headers: { origin: gatewayOrigin },
									body: slowBody("{}").body,
								}),
							)
						).status,
						200,
					);
				assert.deepEqual(
					{
						calls: calls(),
						sends: countSends(),
						runs: await countRuns(),
						denies: await countDenies(),
					},
					before,
					"a refusal for being full asks, sends, runs and records nothing",
				);
				// Eight more of their tokens and another person's request arrive
				// together: four places are held, and none of the eight takes one.
				const crowded = await Promise.all(
					Array.from({ length: 8 }, () => mint()),
				);
				const dora = await userToken(gateway, "dora");
				assert.deepEqual(
					await Promise.all(
						[...crowded, dora].map((bearer) => listModels(fair, bearer)),
					),
					[...crowded.map(() => 429), 200],
				);
				// Everyone else, for the first time, while all of that is held.
				await admitted(
					await messagesRequest(
						{ bearer: await userToken(gateway, "dora") },
						acmeOrg,
						fair,
					),
					"another person's first call",
				);
				await admitted(
					await messagesRequest({ bearer: agentKey.raw }, {}, fair),
					"a static credential",
				);
			} finally {
				await close(streams);
				for (const { release } of waiting) release();
				await Promise.all(waiting.map(({ response }) => response));
				await fair.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-burst-of-one-caller-leaves-room-for-the-request-behind-it",
		async () => {
			const burst = await gatewayApp(gatewayEnv, { issuerFetch });
			try {
				const dora = await userToken(gateway, "dora");
				const one = await mint();
				for (const bearer of [one, dora])
					assert.equal(await listModels(burst, bearer), 200, "warm");
				for (const bearer of [one, agentKey.raw]) {
					// All nine are here before any has been looked at.
					const all = await Promise.all([
						...Array.from({ length: 8 }, () => listModels(burst, bearer)),
						listModels(burst, dora),
					]);
					assert.deepEqual(all, [200, 200, 200, 200, 429, 429, 429, 429, 200]);
				}
				// Eight tokens of one person: each looks like someone else until it
				// is verified. Four places, two of them with a question.
				const denies = await countDenies();
				const tokens = await Promise.all(
					Array.from({ length: 8 }, () => mint()),
				);
				const all = await Promise.all(
					tokens.map((bearer) => listModels(burst, bearer)),
				);
				assert.deepEqual(all.sort(), [200, 200, 429, 429, 429, 429, 503, 503]);
				assert.equal(
					await countDenies(),
					denies + 2,
					"only what stellarc-auth could not answer is recorded",
				);
			} finally {
				await burst.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-place-comes-back-however-the-request-ends",
		async () => {
			const fair = await gatewayApp(gatewayEnv, { issuerFetch });
			const { finish, authorize } = fair.store;
			const bearer = await mint();
			const ask = (body: string, more: Headers2 = {}, signal?: AbortSignal) =>
				fair.handler(
					new Request(`${gatewayOrigin}/v1/messages`, {
						method: "POST",
						headers: {
							...alice(bearer),
							"content-type": "application/json",
							...more,
						},
						body,
						signal,
					}),
				);
			const upstreamOnce = (body: () => ReadableStream<Uint8Array>) => {
				nextUpstream = body();
			};
			const ways: Record<string, () => Promise<number | string>> = {
				"answered to the end": async () => {
					const response = await messagesRequest({ bearer }, acmeOrg, fair);
					assert.match(await response.text(), /message_stop/);
					return response.status;
				},
				"the reader stops": async () => {
					const response = await openStream(fair, bearer);
					await response.body?.cancel();
					return response.status;
				},
				"disconnected during the answer": async () => {
					const caller = new AbortController();
					const response = await openStream(fair, bearer, caller.signal);
					caller.abort();
					return response.status;
				},
				"disconnected during the body": async () => {
					const caller = new AbortController();
					const sending = await stuck(
						fair,
						"/v1/messages",
						alice(bearer),
						caller.signal,
					);
					caller.abort();
					return (await sending.response).status;
				},
				"disconnected while the issuer is asked": async () => {
					stallFor = "alice";
					const caller = new AbortController();
					const asked = issuerCalls.decision;
					const pending = messagesRequest(
						{ bearer: await mint() },
						acmeOrg,
						fair,
						{ signal: caller.signal },
					);
					while (issuerCalls.decision === asked) await sleep(5);
					caller.abort();
					stallFor = undefined;
					return (await pending).status;
				},
				"a body that is no JSON": async () => (await ask("{")).status,
				"a body that is too large": async () =>
					(await ask("{}", { "content-length": String(33 * 1024 * 1024) }))
						.status,
				"a body that breaks off": async () =>
					(
						await fair.handler(
							new Request(`${gatewayOrigin}/v1/messages`, {
								method: "POST",
								headers: alice(bearer),
								body: new ReadableStream({
									pull: (c) => c.error(new Error("gone")),
								}),
							}),
						)
					).status,
				"the issuer refuses": async () => {
					decisionAnswer = { status: 403, error: "not_a_member", left: 1 };
					const response = await messagesRequest(
						{ bearer: await mint() },
						acmeOrg,
						fair,
					);
					return response.status;
				},
				"the upstream breaks off": async () => {
					upstreamOnce(
						() =>
							new ReadableStream({
								pull: (c) => c.error(new Error("upstream gone")),
							}),
					);
					const response = await messagesRequest({ bearer }, acmeOrg, fair);
					await response.text().catch(() => {});
					return response.status;
				},
				"the upstream cannot be reached": async () => {
					const before = globalThis.fetch;
					globalThis.fetch = (() =>
						Promise.reject(
							new Error("unreachable"),
						)) as unknown as typeof fetch;
					try {
						return (await messagesRequest({ bearer }, acmeOrg, fair)).status;
					} finally {
						globalThis.fetch = before;
					}
				},
				"the upstream answers 500": async () => {
					const before = globalThis.fetch;
					globalThis.fetch = (() =>
						Promise.resolve(
							new Response("down", { status: 500 }),
						)) as unknown as typeof fetch;
					try {
						return (await messagesRequest({ bearer }, acmeOrg, fair)).status;
					} finally {
						globalThis.fetch = before;
					}
				},
				"the handler crashes at once": async () => {
					fair.store.authorize = () => {
						throw new TypeError("a bug");
					};
					return (await messagesRequest({ bearer }, acmeOrg, fair)).status;
				},
				"the handler crashes once the run is admitted": async () => {
					let runId: string | undefined;
					fair.store.authorize = async (...args) => {
						const admitted = await authorize(...args);
						runId = admitted.runId ?? runId;
						if (runId && !admitted.runId) throw new TypeError("a bug");
						return admitted;
					};
					const { status } = await messagesRequest({ bearer }, acmeOrg, fair);
					assert.ok(runId, "the run was admitted");
					return status;
				},
				"the end of the run cannot be recorded": async () => {
					fair.store.finish = async (id, outcome) => {
						await finish(id, outcome).catch(() => {});
						throw new Error("database gone");
					};
					const response = await messagesRequest({ bearer }, acmeOrg, fair);
					await response.text().catch(() => {});
					return response.status;
				},
			};
			// A stream settles a moment after its reader has gone; a place that
			// never comes back refuses for good.
			const placeFree = async (name: string) => {
				const until = Date.now() + 3000;
				while ((await listModels(fair, bearer)) === 429) {
					assert.ok(Date.now() < until, `${name}: its place never came back`);
					await sleep(20);
				}
			};
			const streams: Response[] = [];
			try {
				for (let i = 0; i < 3; i++)
					streams.push(await openStream(fair, bearer));
				for (const response of streams) assert.equal(response.status, 200);
				const ended: string[] = [];
				for (const [name, run] of Object.entries(ways)) {
					const status = await run().finally(() => {
						fair.store.authorize = authorize;
						fair.store.finish = finish;
						decisionAnswer = undefined;
					});
					assert.notEqual(status, 429, `${name}: it had the fourth place`);
					await placeFree(name);
					const fourth = await openStream(fair, bearer);
					assert.equal(fourth.status, 200, `${name}: a fourth again`);
					// Exactly one place came back, not two.
					await callerFull(await openStream(fair, bearer), name);
					await fourth.body?.cancel();
					await placeFree(`the stream after ${name}`);
					ended.push(`${name} ${status}`);
				}
				console.log(`     ${ended.join(", ")}`);
			} finally {
				await close(streams);
				await fair.dispose();
			}
			// The deadline ends four that hang, and four fit again.
			const hasty = await gatewayApp(gatewayEnv, {
				issuerFetch,
				requestDeadlineMs: 700,
			});
			try {
				assert.equal(await listModels(hasty, bearer), 200, "warm");
				for (let round = 1; round <= 2; round++) {
					const hanging = await Promise.all(
						Array.from({ length: 4 }, () =>
							stuck(hasty, "/v1/messages", alice(bearer)),
						),
					);
					await callerFull(
						await messagesRequest({ bearer }, acmeOrg, hasty),
						`round ${round}: a fifth`,
					);
					for (const { response } of hanging)
						await refusal(
							await response,
							408,
							"request_deadline",
							`round ${round}`,
						);
					for (const { release } of hanging) release();
				}
			} finally {
				await hasty.dispose();
			}
		},
		60000,
		"s3",
	);

	await check(
		"one-person-asks-two-questions-at-once-and-their-refusals-leave-the-breaker-closed",
		async () => {
			const fair = await gatewayApp(gatewayEnv, { issuerFetch });
			const caller = new AbortController();
			let outstanding: Promise<Response>[] = [];
			const others = [
				await userToken(gateway, "dora"),
				await userToken(gateway, "dora"),
			];
			try {
				await admitted(
					await messagesRequest({ bearer: await mint() }, acmeOrg, fair),
					"warm",
				);
				stallFor = "alice";
				const asked = issuerCalls.decision;
				const [one, two] = [await mint(), await mint()];
				// Two questions, one of them for two requests.
				outstanding = [one, one, two].map((bearer) =>
					messagesRequest({ bearer }, acmeOrg, fair, {
						signal: caller.signal,
					}),
				);
				while (issuerCalls.decision < asked + 2) await sleep(5);
				const before = calls();
				for (let i = 1; i <= 10; i++)
					await refusal(
						await messagesRequest({ bearer: await mint() }, acmeOrg, fair),
						503,
						"issuer_unavailable",
						`a third question, refusal ${i}`,
					);
				assert.deepEqual(calls(), before, "the issuer was not asked");
				await admitted(
					await messagesRequest({ bearer: others[0] }, acmeOrg, fair),
					"another person's first call",
				);
				await admitted(
					await messagesRequest({ bearer: agentKey.raw }, {}, fair),
					"a static credential",
				);
				// And ten for having no place left.
				outstanding.push(
					messagesRequest({ bearer: two }, acmeOrg, fair, {
						signal: caller.signal,
					}),
				);
				await sleep(50);
				for (let i = 1; i <= 10; i++)
					await callerFull(
						await messagesRequest({ bearer: await mint() }, acmeOrg, fair),
						`a fifth request, refusal ${i}`,
					);
				const cold = issuerCalls.decision;
				await admitted(
					await messagesRequest({ bearer: others[1] }, acmeOrg, fair),
					"the breaker is closed",
				);
				assert.equal(issuerCalls.decision, cold + 1, "the issuer was asked");
				// Leaving is not the issuer failing either, and gives both back.
				caller.abort();
				for (const response of await Promise.all(outstanding))
					await refusal(response, 408, "request_deadline", "left");
				stallFor = undefined;
				await Promise.all(
					[await mint(), await mint()].map(async (bearer) =>
						admitted(
							await messagesRequest({ bearer }, acmeOrg, fair),
							"both questions are free again",
						),
					),
				);
			} finally {
				caller.abort();
				await Promise.allSettled(outstanding);
				await fair.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"a-flood-of-strangers-at-the-issuer-leaves-the-gateway-working",
		async () => {
			// Once, its machine token has gone bad on the way.
			let spoil = false;
			const fair = await gatewayApp(gatewayEnv, {
				issuerFetch: (input, init) => {
					const headers = new Headers(init?.headers);
					if (spoil && String(input).endsWith("/v1/decisions/authorization")) {
						spoil = false;
						headers.set(
							"authorization",
							`Bearer ${tamper((headers.get("authorization") ?? "").slice(7))}`,
						);
					}
					return issuerFetch(input, { ...init, headers });
				},
			});
			const people = [
				await mint(),
				await userToken(gateway, "dora"),
				await mint(),
				await userToken(gateway, "dora"),
			];
			const flood = floodIssuer();
			try {
				await flood.full();
				// Nothing is cached: the keys, a machine token and each decision
				// are asked for now.
				const [jwks, token, decision] = calls();
				for (const bearer of people.slice(0, 3))
					await admitted(
						await messagesRequest({ bearer }, acmeOrg, fair),
						"a first call",
					);
				assert.deepEqual(calls(), [jwks + 1, token + 1, decision + 3]);
				// A token refused is a 401 even now, so it gets a new one.
				spoil = true;
				await admitted(
					await messagesRequest({ bearer: people[3] }, acmeOrg, fair),
					"a call after its own token went bad",
				);
				assert.deepEqual(calls(), [jwks + 1, token + 2, decision + 5]);
				// Theirs last minutes, so people get new ones during a flood too.
				await admitted(
					await messagesRequest(
						{ bearer: await userToken(gateway, "dora") },
						acmeOrg,
						fair,
					),
					"a call with a token from during the flood",
				);
				await flood.full();
			} finally {
				await flood.end();
				await fair.dispose();
			}
		},
		60000,
		"s3",
	);

	await check(
		"one-persons-tokens-leave-room-while-the-keys-are-fetched",
		async () => {
			const cold = await gatewayApp(gatewayEnv, { issuerFetch });
			const keys = Promise.withResolvers<void>();
			let outstanding: Promise<Response>[] = [];
			try {
				const fetched = issuerCalls.jwks;
				jwksGate = keys.promise;
				// One at a time, so that each finds the ones before it waiting.
				const first = await mint();
				outstanding = [first, await mint()].map((bearer) =>
					messagesRequest({ bearer }, acmeOrg, cold),
				);
				while (issuerCalls.jwks === fetched) await sleep(5);
				for (let i = 1; i <= 2; i++)
					await refusal(
						await messagesRequest({ bearer: await mint() }, acmeOrg, cold),
						503,
						"issuer_unavailable",
						`one person's request ${i + 2} for the keys`,
					);
				const dora = messagesRequest(
					{ bearer: await userToken(gateway, "dora") },
					acmeOrg,
					cold,
				);
				await admitted(
					await messagesRequest({ bearer: agentKey.raw }, {}, cold),
					"a static credential meanwhile",
				);
				keys.resolve();
				await admitted(await dora, "another person's first call");
				for (const response of await Promise.all(outstanding))
					await admitted(response, "the two that waited");
				assert.equal(issuerCalls.jwks, fetched + 1, "one fetch for all");
			} finally {
				keys.resolve();
				await Promise.allSettled(outstanding);
				await cold.dispose();
			}
		},
		20000,
		"s3",
	);

	await check(
		"one-persons-mcp-sessions-count-together-in-every-org",
		async () => {
			const mcp = async (
				bearer: string,
				org: string,
				method: string,
				session?: string,
			) => {
				const response = await gw.handler(
					new Request(`${gatewayOrigin}/mcp`, {
						method: "POST",
						headers: {
							...alice(bearer, org),
							accept: "application/json, text/event-stream",
							"mcp-protocol-version": "2025-11-25",
							"content-type": "application/json",
							...(session ? { "mcp-session-id": session } : {}),
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 1,
							method,
							params: session
								? {}
								: {
										protocolVersion: "2025-11-25",
										capabilities: {},
										clientInfo: { name: "issuer-fixture", version: "1" },
									},
						}),
					}),
				);
				await response.text();
				return response;
			};
			const bearer = await mint();
			const open = async (org: string) => {
				const response = await mcp(bearer, org, "initialize");
				assert.equal(response.status, 200);
				return response.headers.get("mcp-session-id") ?? "";
			};
			const both = ["gateway:llm:stream", "gateway:mcp:status"];
			await setCeiling("beta", { permissions: both });
			await setRole("beta", "engineer", both);
			const first = await open("acme");
			for (let i = 1; i < 100; i++) await open("beta");
			const again = () => mcp(bearer, "acme", "tools/list", first);
			assert.equal((await again()).status, 200, "a hundred fit");
			for (let i = 0; i < 100; i++) await open("beta");
			assert.equal((await again()).status, 404, "a hundred newer ones");
		},
		20000,
		"s3",
	);

	await check(
		"a-persons-approval-decision-is-judged-after-its-body-and-records-nothing-before",
		async () => {
			await create(bootstrap, "user", {
				id: "gail",
				name: "Gail",
				email: "gail@identity.invalid",
				emailVerified: true,
				createdAt: now,
				updatedAt: now,
			});
			await create(bootstrap, "member", {
				organizationId: "acme",
				userId: "gail",
				role: "engineer",
				createdAt: now,
			});
			await owner.unsafe(toolApprovalSchema);
			await owner`GRANT SELECT,INSERT,UPDATE ON gw_tool_approval TO gateway_runtime`;
			const deciding = await gatewayApp(
				{
					...gatewayEnv,
					GATEWAY_APPROVAL_KEY: Buffer.alloc(32, 7).toString("base64"),
				},
				{ issuerFetch, issuerDecisionTtlMs: 1 },
			);
			const decide = (bearer: string, body: BodyInit) =>
				deciding.handler(
					new Request(
						`${gatewayOrigin}/v1/approvals/00000000-0000-4000-8000-000000000000/decide`,
						{
							method: "POST",
							headers: {
								...alice(bearer),
								"content-type": "application/json",
							},
							body,
						},
					),
				);
			const recorded = async () =>
				(
					await owner`SELECT count(*)::int AS n FROM gw_audit WHERE kind LIKE 'principal.%' OR kind='call.deny'`
				)[0].n;
			try {
				const gail = await userToken(gateway, "gail");
				const before = await recorded();
				await refusal(await decide(gail, "{}"), 400, "invalid_action", "{}");
				assert.equal(await recorded(), before, "nothing is recorded");
				const cancel = JSON.stringify({ action: "cancel" });
				await refusal(await decide(gail, cancel), 404, "not_found", "unknown");
				// They lose their access while the body is on its way.
				const slow = slowBody(cancel);
				const pending = decide(gail, slow.body);
				await slow.taken;
				await sleep(20);
				decisionAnswer = { status: 403, error: "not_a_member", left: 1 };
				slow.release();
				await refusal(await pending, 403, "issuer_decision_denied", "slow");
				// A token nobody signed is refused without its body.
				const denies = await countDenies();
				const forged = await decide(tamper(gail), slowBody(cancel).body);
				assert.equal(forged.status, 401);
				await forged.text();
				assert.equal(await countDenies(), denies + 1, "and recorded");
			} finally {
				await deciding.dispose();
			}
		},
		20000,
		"s3",
	);

	// ---- The kernel, a second App of the same issuer (ADR 0018 step 8) ----
	const kernelOrigin = "https://kernel.test";
	let kernelApp: Client | undefined;
	await check(
		"kernel-domain-read-is-decided-by-the-issuer",
		async () => {
			for (const id of ["globex", "initech"])
				await create(bootstrap, "organization", {
					id,
					name: id,
					slug: id,
					createdAt: now,
				});
			for (const [id, org, role] of [
				["kim", "globex", "engineer"],
				["gus", "globex", "guest"],
				["ivy", "initech", "engineer"],
			]) {
				await create(bootstrap, "user", {
					id,
					name: id,
					email: `${id}@identity.invalid`,
					emailVerified: true,
					createdAt: now,
					updatedAt: now,
				});
				await create(bootstrap, "member", {
					organizationId: org,
					userId: id,
					role,
					createdAt: now,
				});
			}
			const made = await provision({
				app: KERNEL_APP,
				audience: "https://kernel.test",
				redirects: [callback, `${kernelOrigin}/auth/callback`],
			});
			await expect(made, 201);
			const kernel = (await made.json()) as Client;
			kernelApp = kernel;
			await expect(
				await authCall("PUT", `/v1/apps/${KERNEL_APP}/manifest`, {
					headers: {
						authorization: `Bearer ${await machine(kernel)}`,
						"if-match": '"0"',
					},
					body: { permissions: ["kernel:shape:other", "kernel:shape:read"] },
				}),
				200,
			);
			for (const org of ["globex", "initech"]) {
				await setCeiling(org, {
					permissions: [
						"kernel:shape:other",
						"kernel:shape:read",
						"gateway:llm:stream",
					],
				});
				await setRole(org, "engineer", [
					"kernel:shape:read",
					"gateway:llm:stream",
				]);
				await setRole(org, "guest", ["kernel:shape:other"]);
			}

			await owner.unsafe("CREATE DATABASE stellarc_kernel");
			const sql = postgres(withDatabase(ownerDsn, "stellarc_kernel"), {
				max: 4,
				onnotice: () => {},
			});
			const env = {
				KERNEL_STELLARC_AUTH_ORIGIN: authOrigin,
				KERNEL_STELLARC_AUTH_AUDIENCE: kernel.audience,
				KERNEL_STELLARC_AUTH_CLIENT_ID: kernel.client_id,
				KERNEL_STELLARC_AUTH_CLIENT_SECRET: kernel.client_secret,
				KERNEL_STELLARC_AUTH_INSTANCE: kernel.instance,
			};
			const configured = issuerConfig(env, "KERNEL_STELLARC_AUTH", KERNEL_APP);
			assert.ok(configured);
			assert.equal(
				issuerConfig({}, "KERNEL_STELLARC_AUTH", KERNEL_APP),
				undefined,
			);
			for (const name of Object.keys(env))
				assert.throws(
					() =>
						issuerConfig(
							{ ...env, [name]: undefined },
							"KERNEL_STELLARC_AUTH",
							KERNEL_APP,
						),
					/Invalid stellarc-auth issuer configuration/,
					name,
				);
			// As in production, but answers are reused for 2 s, not 60.
			const reuseMs = 2000;
			const tokens = kernelIssuer(configured, issuerFetch, {
				decisionTtlMs: reuseMs,
			});
			const authz = Effect.runSync(
				Authz.pipe(Effect.provide(authzIssuer(tokens))),
			);
			const engine = new ShapeEngine(sql);
			const web = foundationHandler(sql, engine, authz.authorize);
			try {
				await migrate(sql);
				await writeProbe(sql, "globex", "fixture", "one", "for-globex");
				await writeProbe(sql, "initech", "fixture", "two", "for-initech");
				const read = async (
					org: string,
					authorization?: string,
					query = "offset=-1",
				) => {
					const response = await web.handler(
						new Request(
							`https://kernel.test/orgs/${org}/v1/shape?table=sync_probe&${query}`,
							{ headers: authorization ? { authorization } : {} },
						),
					);
					return { response, text: await response.text() };
				};
				const refusal = async (
					what: string,
					status: number,
					org: string,
					authorization?: string,
				) => {
					let looked = false;
					engine.afterProjectionRead = async () => {
						looked = true;
					};
					const { response, text } = await read(org, authorization);
					engine.afterProjectionRead = undefined;
					assert.equal(response.status, status, `${what}: ${text}`);
					assert.equal(looked, false, `${what}: refused before any read`);
					assert.ok(!text.includes("for-"), `${what}: no data`);
					assert.equal(response.headers.get("x-stellarc-principal"), null);
					assert.equal(response.headers.get("electric-handle"), null);
				};
				const kim = `Bearer ${await userToken(kernel, "kim")}`;
				const allowed = await read("globex", kim);
				assert.equal(allowed.response.status, 200, allowed.text);
				assert.ok(allowed.text.includes("for-globex"), "own org's rows");
				assert.ok(!allowed.text.includes("for-initech"), "and no other's");
				assert.equal(
					allowed.response.headers.get("x-stellarc-principal"),
					"kim",
				);

				await refusal("no token", 401, "globex");
				await refusal("not a token", 401, "globex", "Bearer globex kim");
				await refusal("a forged token", 401, "globex", tamper(kim));
				await refusal(
					"a token for the Gateway, from someone the kernel would allow",
					401,
					"globex",
					`Bearer ${await userToken(gateway, "kim")}`,
				);
				await refusal(
					"the kernel's own machine token",
					401,
					"globex",
					`Bearer ${await machine(kernel)}`,
				);
				await refusal("another org", 403, "initech", kim);
				await refusal(
					"a member whose role holds only another permission",
					403,
					"globex",
					`Bearer ${await userToken(kernel, "gus")}`,
				);
				const asked = calls();
				await refusal("an org id the issuer cannot hold", 403, "a.b", kim);
				assert.deepEqual(calls(), asked, "and the issuer is not asked");

				tokens.resetCaches();
				issuerFault = "down";
				try {
					await refusal("the issuer is down", 503, "globex", kim);
				} finally {
					issuerFault = false;
				}

				tokens.resetCaches();
				rewriteDecision = (body) => ({
					...body,
					permissions: [...(body.permissions as string[]), 7],
				});
				try {
					await refusal("an answer the issuer garbled", 503, "globex", kim);
				} finally {
					rewriteDecision = undefined;
				}

				const mangled = await read("%ZZ", kim);
				assert.ok(
					[400, 403, 404].includes(mangled.response.status),
					`a malformed org is refused, not a crash: ${mangled.response.status}`,
				);

				// Another org's member holding a handle still gets nothing of it.
				const start = await read("globex", kim);
				const at = `offset=${start.response.headers.get("electric-offset")}&handle=${start.response.headers.get("electric-handle")}`;
				const ivy = `Bearer ${await userToken(kernel, "ivy")}`;
				const borrowed = await read("initech", ivy, at);
				assert.equal(borrowed.response.status, 409, borrowed.text);
				assert.ok(!borrowed.text.includes("for-"), "a borrowed handle");

				// Removed while a live read waits. The answer it started with
				// is reused until it runs out, and not a moment longer.
				tokens.resetCaches();
				const decided = issuerCalls.decision;
				const live = read("globex", kim, `${at}&live=true`);
				// Until the answer is in, not just asked for.
				while (!tokens.cacheSize()) await Bun.sleep(5);
				await ownerAuth`DELETE FROM member WHERE "userId" = 'kim'`;
				const within = await read("globex", kim);
				assert.equal(within.response.status, 200, "inside the window");
				assert.equal(issuerCalls.decision, decided + 1, "one answer, reused");
				await Bun.sleep(reuseMs + 200);
				await writeProbe(sql, "globex", "fixture", "late", "for-late");
				const late = await live;
				assert.equal(late.response.status, 403, late.text);
				assert.equal(issuerCalls.decision, decided + 2, "asked again");
				assert.ok(!late.text.includes("for-late"), "the late row stays");

				// Without an issuer the same request is refused.
				const closed = Effect.runSync(Authz.pipe(Effect.provide(AuthzLive)));
				assert.equal(
					closed.authorize(
						"initech",
						{
							authorization: ivy,
						},
						"shape:read",
					),
					"forbidden",
				);
			} finally {
				await web.dispose();
				await sql.end();
			}
		},
		60000,
	);

	await check(
		"kernel-browser-sign-in",
		async () => {
			const kernel = kernelApp;
			assert.ok(kernel, "the kernel case provisioned it");
			for (const [id, role] of [
				["bea", "engineer"],
				["cal", "engineer"],
				["dee", "guest"],
			]) {
				await create(bootstrap, "user", {
					id,
					name: id,
					email: `${id}@identity.invalid`,
					emailVerified: true,
					createdAt: now,
					updatedAt: now,
				});
				await create(bootstrap, "member", {
					organizationId: "globex",
					userId: id,
					role,
					createdAt: now,
				});
			}
			const settings = async (change: Record<string, unknown>) =>
				expect(
					await authCall("PATCH", `/v1/apps/${KERNEL_APP}/settings`, {
						headers: { cookie: await cookie("owner-user"), origin: authOrigin },
						body: change,
					}),
					200,
				);
			await settings({ app_sessions: true });

			for (const bad of ["http://kernel.test", "https://kernel.test/", "x"])
				assert.throws(() => browserOrigin(bad), /exact https origin/, bad);
			assert.equal(browserOrigin(undefined), undefined);
			const configured = {
				app: KERNEL_APP,
				origin: authOrigin,
				audience: kernel.audience,
				clientId: kernel.client_id,
				clientSecret: kernel.client_secret,
				instance: kernel.instance,
			};
			const tokens = kernelIssuer(configured, issuerFetch);
			const browserSide = browserSignIn(kernelOrigin, configured, tokens);
			const authz = Effect.runSync(
				Authz.pipe(Effect.provide(authzIssuer(tokens, browserSide))),
			);
			const sql = postgres(withDatabase(ownerDsn, "stellarc_kernel"), {
				max: 4,
				onnotice: () => {},
			});
			const telemetry = TelemetryTest();
			const web = foundationHandler(
				sql,
				new ShapeEngine(sql),
				authz.authorize,
				undefined,
				telemetry.layer,
				undefined,
				authz.principals,
			);
			/** Everything the traces and logs hold, as text. */
			const kernelTraces = () =>
				JSON.stringify([
					telemetry.spans
						.getFinishedSpans()
						.map((s) => [s.name, s.attributes, s.events, s.status]),
					telemetry.logs
						.getFinishedLogRecords()
						.map((l) => [l.body, l.attributes]),
				]);

			/** One browser: its cookies here, and its sign-in at the issuer. */
			class Browser {
				jar = new Map<string, string>();
				constructor(readonly issuer = "") {}
				get cookie() {
					return [...this.jar].map(([n, v]) => `${n}=${v}`).join("; ");
				}
				async send(
					path: string,
					headers: Record<string, string> = {},
					method = "GET",
					sent?: string,
				) {
					const all: Record<string, string> = {
						host: "kernel.test",
						"sec-fetch-site": "same-origin",
						...(this.jar.size ? { cookie: this.cookie } : {}),
						...headers,
					};
					for (const name of Object.keys(all))
						if (all[name] === "") delete all[name];
					const request = new Request(`${kernelOrigin}${path}`, {
						method,
						headers: all,
						body: sent,
					});
					const response = path.startsWith("/auth")
						? await browserSide.handle(request)
						: await web.handler(request);
					for (const line of response.headers.getSetCookie()) {
						assert.match(
							line,
							/^__Host-[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/,
						);
						const [pair] = line.split(";");
						const at = pair.indexOf("=");
						if (line.endsWith("Max-Age=0")) this.jar.delete(pair.slice(0, at));
						else this.jar.set(pair.slice(0, at), pair.slice(at + 1));
					}
					return response;
				}
				open(path: string, headers: Record<string, string> = {}) {
					return this.send(path, {
						"sec-fetch-mode": "navigate",
						"sec-fetch-dest": "document",
						...headers,
					});
				}
				/** Up to the address Stellarc Auth sends the browser back to. */
				async begin(back?: string) {
					const start = await expect(
						await this.open(
							`/auth/sign-in${back === undefined ? "" : `?return=${encodeURIComponent(back)}`}`,
						),
						303,
					);
					const to = new URL(start.headers.get("location") ?? "");
					assert.equal(to.origin, authOrigin);
					const code = await expect(
						await authCall("GET", `${to.pathname}${to.search}`, {
							headers: { cookie: this.issuer },
						}),
						302,
					);
					const returned = new URL(code.headers.get("location") ?? "");
					assert.equal(
						`${returned.origin}${returned.pathname}`,
						`${kernelOrigin}/auth/callback`,
					);
					return `${returned.pathname}${returned.search}`;
				}
				/** From Stellarc Auth, so from another site. */
				land(path: string) {
					return this.open(path, { "sec-fetch-site": "cross-site" });
				}
				async signIn(back?: string) {
					const done = await expect(
						await this.land(await this.begin(back)),
						303,
					);
					assert.ok(this.jar.has("__Host-stellarc"));
					return done.headers.get("location");
				}
				read(headers = {}, query = "offset=-1") {
					return this.send(
						`/orgs/globex/v1/shape?table=sync_probe&${query}`,
						headers,
					);
				}
				signOut(headers: Record<string, string> = {}) {
					return this.send(
						"/auth/sign-out",
						{ origin: kernelOrigin, ...headers },
						"POST",
					);
				}
			}
			const as = async (person: string) => new Browser(await cookie(person));
			const body = async (r: Response) =>
				(await r.json()) as Record<string, unknown>;

			try {
				const bea = await as("bea");
				assert.equal(
					await bea.signIn("/board?view=list#top"),
					`${kernelOrigin}/board?view=list#top`,
				);
				assert.equal(bea.jar.size, 1, "the attempt is used up");
				const first = await expect(await bea.read(), 200);
				assert.equal(first.headers.get("x-stellarc-principal"), "bea");
				assert.ok((await first.text()).includes("for-globex"));
				const who = await expect(await bea.send("/auth/session"), 200);
				assert.equal(who.headers.get("cache-control"), "no-store");
				const person = await body(who);
				assert.equal(typeof person.expires_at, "number");
				assert.deepEqual(
					{ ...person, expires_at: 0 },
					{
						id: "bea",
						name: "bea",
						email: "bea@identity.invalid",
						orgs: [{ id: "globex", name: "globex" }],
						expires_at: 0,
					},
				);
				// Allowed to sign in, but not to read; and no other org.
				const dee = await as("dee");
				await dee.signIn();
				await expect(await dee.read(), 403);
				await expect(
					await bea.send("/orgs/initech/v1/shape?table=sync_probe&offset=-1"),
					403,
				);
				await expect(await new Browser().read(), 401);
				await expect(await new Browser().send("/auth/session"), 401);
				// Who is in her org she may know all the same, as tickets name them.
				const named = (who: Browser, org: string, asked: unknown, from = {}) =>
					who.send(
						`/orgs/${org}/v1/principals`,
						{
							origin: kernelOrigin,
							"content-type": "application/json",
							...from,
						},
						"POST",
						JSON.stringify(asked),
					);
				const beaIs = { id: "bea", name: "bea", picture: null, active: true };
				for (const [ids, principals] of [
					[["bea", "kaneo:unknown", "made-up"], [beaIs]],
					[["kaneo:unknown"], []],
				])
					assert.deepEqual(
						await body(await expect(await named(dee, "globex", { ids }), 200)),
						{ principals, next: null },
					);
				const all = await body(
					await expect(await named(dee, "globex", {}), 200),
				);
				assert.ok(JSON.stringify(all.principals).includes('"dee"'));
				await expect(await named(dee, "initech", { ids: ["bea"] }), 403);
				await expect(
					await named(new Browser(), "globex", { ids: ["bea"] }),
					401,
				);
				for (const from of [
					{ origin: authOrigin },
					{ origin: "" },
					{ "sec-fetch-site": "same-site" },
				])
					await expect(await named(dee, "globex", { ids: ["bea"] }, from), 403);

				// A cookie counts only from this origin's own pages.
				for (const site of ["same-site", "cross-site", "none", ""]) {
					const from = { "sec-fetch-site": site };
					await expect(await bea.read(from), 403);
					await expect(await bea.send("/auth/session", from), 403);
					await expect(await bea.signOut(from), 403);
				}
				for (const origin of [authOrigin, "null", ""])
					await expect(await bea.signOut({ origin }), 403);
				for (const host of ["evil.test", "kernel.test:8443", ""]) {
					await expect(await bea.read({ host }), 403);
					for (const path of [
						"/auth/session",
						"/auth/sign-in",
						"/auth/callback",
					])
						await expect(await bea.open(path, { host }), 421);
					await expect(await bea.signOut({ host }), 421);
				}
				const bearer = `Bearer ${await userToken(kernel, "bea")}`;
				await expect(await bea.read({ authorization: bearer }), 403);
				await expect(
					await bea.send("/auth/session", { authorization: bearer }),
					403,
				);
				await expect(
					await new Browser().read({
						authorization: bearer,
						host: "",
						"sec-fetch-site": "",
					}),
					200,
				);
				await expect(await bea.send("/auth/sign-out"), 405);
				await expect(await bea.send("/auth/other"), 404);
				await expect(await bea.read(), 200);

				// Sign-in is a page load from here or typed in.
				const loads: Record<string, string>[] = [
					{ "sec-fetch-dest": "image" },
					{ "sec-fetch-dest": "iframe" },
					{ "sec-fetch-mode": "no-cors" },
					{ "sec-fetch-site": "cross-site" },
					{ "sec-fetch-site": "same-site" },
					{ "sec-fetch-site": "" },
				];
				for (const headers of loads) {
					const r = await expect(await bea.open("/auth/sign-in", headers), 403);
					assert.deepEqual(r.headers.getSetCookie(), []);
				}
				await expect(
					await new Browser().open("/auth/sign-in", {
						"sec-fetch-site": "none",
					}),
					303,
				);

				// Made-up, changed and swapped cookies, without asking.
				const real = bea.jar.get("__Host-stellarc") ?? "";
				const trying = new Browser(bea.issuer);
				const landing = await trying.begin();
				const [[tryName, tryValue]] = [...trying.jar];
				const [realBody, realMac] = real.split(".");
				const other = Buffer.from(realBody, "base64url")
					.toString()
					.replace('"bea"', '"cal"');
				const asked = [...calls()];
				for (const [what, value] of [
					["made up", "x.y"],
					["empty", ""],
					[
						"another person",
						`${Buffer.from(other).toString("base64url")}.${realMac}`,
					],
					["unsigned", realBody],
					["with a part added", `${real}.x`],
					["padded", `${real}=`],
					[
						"the same bytes, spelled differently",
						real.slice(0, -1) +
							String.fromCharCode(real.charCodeAt(real.length - 1) + 1),
					],
					["the attempt's", tryValue],
				]) {
					const thief = new Browser();
					thief.jar.set("__Host-stellarc", value);
					assert.equal((await thief.read()).status, 401, what);
					assert.equal((await thief.send("/auth/session")).status, 401, what);
					const out = await expect(await thief.signOut(), 401);
					assert.equal((await body(out)).error, "sign_out_unconfirmed", what);
				}
				await expect(
					await new Browser().read({
						cookie: `__Host-stellarc=${real}; __Host-stellarc=${real}`,
					}),
					401,
				);
				trying.jar.set(tryName, real);
				await expect(await trying.land(landing), 400);
				assert.deepEqual(calls(), asked, "the issuer was not asked");

				// `state`: missing, wrong, another browser's, used twice.
				const tab = new Browser(bea.issuer);
				const back = await tab.begin();
				const query = new URLSearchParams(back.split("?")[1]);
				const at = (change: Record<string, string>) =>
					`/auth/callback?${new URLSearchParams({ ...Object.fromEntries(query), ...change })}`;
				for (const state of ["", "x", "A".repeat(43)])
					await expect(await tab.land(at({ state })), 400);
				await expect(await new Browser().land(back), 400);
				await expect(await tab.open(back, { "sec-fetch-dest": "image" }), 403);
				const kept = new Map(tab.jar);
				await expect(await tab.land(back), 303);
				await expect(await tab.land(back), 400);
				tab.jar = kept;
				const twice = await tab.land(back);
				assert.equal(twice.status, 401, "a code works once");
				assert.ok(!tab.jar.has("__Host-stellarc"));
				// An error's text never reaches the page.
				const denied = new Browser(bea.issuer);
				const state = new URLSearchParams(
					(await denied.begin()).split("?")[1],
				).get("state");
				const shown = await expect(
					await denied.land(
						`/auth/callback?state=${state}&error=x&error_description=${encodeURIComponent("<b>call this number")}`,
					),
					400,
				);
				assert.ok(!(await shown.text()).includes("call this"));
				assert.equal(denied.jar.size, 0);

				// Where signing in may lead.
				for (const [to, lands] of [
					["/orgs/globex?tab=a%20b", "/orgs/globex?tab=a%20b"],
					["", "/"],
					["board", "/"],
					["//evil.test", "/"],
					["https://evil.test/", "/"],
					["/\\evil.test", "/"],
					["/\t/evil.test", "/"],
					["/a\r\nset-cookie: x=1", "/"],
					["/auth/sign-out", "/"],
					["/x/../auth/session", "/"],
					["/%61uth/session", "/"],
					["/a/..%2fauth/session", "/"],
					["/a/%2e%2e%5capi", "/"],
					["/%2fauth/session", "/"],
					["/api", "/"],
					["/API/x", "/"],
					["/%zz", "/"],
					[`/${"a".repeat(1023)}`, `/${"a".repeat(1023)}`],
					[`/${"a".repeat(1024)}`, "/"],
					[`/${"é".repeat(300)}`, "/"],
				])
					assert.equal(
						await (await as("bea")).signIn(to).catch(String),
						`${kernelOrigin}${lands}`,
						JSON.stringify(to.slice(0, 40)),
					);

				// Two tabs at once, whichever comes back first; at most four
				// attempts, and the oldest goes.
				const tabs = await as("bea");
				const [one, two] = [await tabs.begin("/one"), await tabs.begin("/two")];
				for (const [path, to] of [
					[two, "/two"],
					[one, "/one"],
				])
					assert.equal(
						(await expect(await tabs.land(path), 303)).headers.get("location"),
						`${kernelOrigin}${to}`,
					);
				const many = await as("bea");
				const started: string[] = [];
				for (let i = 0; i < 5; i++) started.push(await many.begin());
				assert.equal(many.jar.size, 4);
				await expect(await many.land(started[0]), 400);
				await expect(await many.land(started[1]), 303);

				// Signing out: the cookie goes, the key is refused at once, and
				// so is the person's other app session in this browser.
				const ends = async (r: Response, how: string, message?: string) =>
					assert.deepEqual(await body(await expect(r, 200)), {
						ended: how,
						...(message ? { message } : {}),
					});
				const out = await as("bea");
				await out.signIn();
				const elsewhere = await as("bea");
				await elsewhere.signIn();
				const stolen = new Browser();
				stolen.jar = new Map(out.jar);
				await expect(await out.read(), 200);
				await ends(await out.signOut(), "all");
				assert.equal(out.jar.size, 0);
				const before = issuerCalls.decision;
				await expect(await stolen.read(), 401);
				await expect(await stolen.send("/auth/session"), 401);
				assert.equal(issuerCalls.decision, before, "refused here");
				await expect(await elsewhere.read(), 200);
				await ends(await stolen.signOut(), "already");
				await ends(await out.signOut(), "already");
				// So does the key an earlier tab of this browser got, its saved
				// answer and one on its way included.
				for (const onItsWay of [false, true]) {
					const second = await as("bea");
					await second.signIn();
					const first = new Browser();
					first.jar = new Map(second.jar);
					await second.signIn();
					const late = Promise.withResolvers<void>();
					if (onItsWay) answerGate = late.promise;
					const reading = first.read();
					if (!onItsWay) await expect(await reading, 200);
					while (answerGate) await Bun.sleep(5);
					await ends(await second.signOut(), "all");
					late.resolve();
					if (onItsWay) await expect(await reading, 401);
					await expect(await first.read(), 401);
				}
				await expect(await elsewhere.read(), 200);

				// An answer that was already on its way comes too late.
				const racing = await as("bea");
				await racing.signIn();
				const gate = Promise.withResolvers<void>();
				answerGate = gate.promise;
				const reading = racing.read();
				const copy = new Browser();
				copy.jar = new Map(racing.jar);
				while (answerGate) await Bun.sleep(5);
				await ends(await racing.signOut(), "all");
				gate.resolve();
				await expect(await reading, 401);
				await expect(await copy.read(), 401);
				// Nor is it kept: the key is remembered as signed out only briefly.
				const quitting = await as("bea");
				await quitting.signIn();
				const mine = browserSide.held(
					{
						host: "kernel.test",
						"sec-fetch-site": "same-origin",
						cookie: quitting.cookie,
					},
					false,
				);
				assert.ok(mine && typeof mine === "object");
				const slow = Promise.withResolvers<void>();
				answerGate = slow.promise;
				const size = tokens.cacheSize();
				const answer = tokens.admitSession(mine, "globex");
				while (answerGate) await Bun.sleep(5);
				await ends(await quitting.signOut(), "all");
				slow.resolve();
				assert.equal((await answer).failure?.status, 401);
				assert.equal(tokens.cacheSize(), size, "not kept");

				// A waiting live read stops at once, not after its 20 seconds.
				const waiting = await as("bea");
				await waiting.signIn();
				const start = await waiting.read();
				const live = waiting.read(
					{},
					`offset=${start.headers.get("electric-offset")}&handle=${start.headers.get("electric-handle")}&live=true`,
				);
				await Bun.sleep(300);
				const began = performance.now();
				await ends(await waiting.signOut(), "all");
				await expect(await live, 401);
				assert.ok(performance.now() - began < 5000, "stopped at once");

				// Not confirmed: it says so, keeps the cookie, and works later.
				const unsure = await as("bea");
				await unsure.signIn();
				await expect(await unsure.read(), 200);
				for (const fault of ["down", "500"] as const) {
					issuerFault = fault;
					const r = await expect(await unsure.signOut(), 503);
					const said = await body(r);
					assert.equal(said.error, "sign_out_unconfirmed");
					assert.match(String(said.message), /may still be signed in/);
					assert.deepEqual(r.headers.getSetCookie(), []);
					await expect(await unsure.read(), 503);
				}
				issuerFault = false;
				await ends(await unsure.signOut(), "all");

				// "This app only": Stellarc Auth stays signed in, and it says so.
				await settings({ sign_out: "app" });
				const only = await as("bea");
				await only.signIn();
				const APP_ONLY = "You are still signed in to Stellarc Auth.";
				await ends(await only.signOut(), "app", APP_ONLY);
				await expect(await only.read(), 401);
				await only.signIn();
				await expect(await only.read(), 200);
				await settings({ sign_out: "all" });
				// As it was when this one signed in.
				await ends(await only.signOut(), "app", APP_ONLY);

				// While strangers hold every place of theirs at Stellarc Auth, nobody
				// gets to its sign-in page; everyone signed in here goes on, and so
				// does a sign-in that is past it.
				const calm = await as("bea");
				await calm.signIn();
				const past = await as("bea");
				const landed = await past.begin();
				const flood = floodIssuer();
				try {
					await flood.full();
					tokens.resetCaches();
					await expect(await calm.read(), 200);
					await expect(await calm.send("/auth/session"), 200);
					await expect(await past.land(landed), 303);
					await expect(await past.read(), 200);
					await ends(await calm.signOut(), "all");
					await flood.full();
				} finally {
					await flood.end();
				}

				// An answer about someone else is no answer.
				const mixed = await as("bea");
				await mixed.signIn();
				rewriteDecision = (answer) => ({ ...answer, subject: "cal" });
				await expect(await mixed.read(), 503);
				rewriteDecision = undefined;
				await expect(await mixed.read(), 200);

				// Nothing of a sign-in, a session or its key in any trace or log.
				const secrets = [mixed.jar.get("__Host-stellarc") ?? ""];
				const held = browserSide.held(
					{
						host: "kernel.test",
						"sec-fetch-site": "same-origin",
						cookie: mixed.cookie,
					},
					false,
				);
				assert.ok(held && typeof held === "object");
				secrets.push(held.key);

				// A ban learned in one org ends the answers saved for the others.
				await ownerAuth`UPDATE "user" SET banned = true WHERE id = 'bea'`;
				for (const org of ["initech", "globex"])
					assert.equal(
						(await tokens.admitSession(held, org)).failure?.status,
						401,
						org,
					);
				await ownerAuth`UPDATE "user" SET banned = false WHERE id = 'bea'`;

				// An answer that ran out on its way is no sign-in.
				const stale = issuerTokens(configured, async (input, init) => {
					const r = await issuerFetch(input, init);
					return String(input).endsWith("/v1/decisions/orgs")
						? Response.json({ ...(await body(r)), expires_at: 1 })
						: r;
				});
				await assert.rejects(stale.person(held), { status: 401 });
				// A key in use keeps its signal, however many others come by.
				const signal = stale.ending("in use");
				for (let i = 0; i < 1023; i++) stale.ending(`other ${i}`);
				stale.ending("in use");
				stale.ending("one more");
				assert.equal(stale.ending("in use"), signal, "still the same signal");
				const seen = kernelTraces();
				assert.ok(seen.includes("/orgs/:org/v1/shape"), "traces were taken");
				for (const secret of secrets) {
					assert.ok(secret.length > 40);
					assert.ok(!seen.includes(secret), "a key or cookie in a trace");
				}
				assert.ok(!seen.includes("/auth/callback"), "a code's address");

				// No other origin may read what this cookie was sent with.
				const cors = async (cookieHeader?: string) =>
					(
						await withoutCors(
							new Request(`${kernelOrigin}/api/x`, {
								headers: cookieHeader ? { cookie: cookieHeader } : {},
							}),
							Promise.resolve(
								new Response("x", {
									headers: {
										"access-control-allow-origin": "https://b.test",
										"access-control-allow-credentials": "true",
										"x-kept": "1",
									},
								}),
							),
						)
					).headers;
				const bare = await cors(`a=b; ${mixed.cookie}`);
				assert.equal(bare.get("x-kept"), "1");
				assert.equal(bare.get("access-control-allow-origin"), null);
				assert.equal(bare.get("access-control-allow-credentials"), null);
				assert.ok((await cors("a=b")).get("access-control-allow-origin"));

				// Turned off, the sign-in is no longer usable, but can be ended.
				await settings({ app_sessions: false });
				tokens.resetCaches();
				await expect(await mixed.read(), 503);
				const late = await as("bea");
				await expect(await late.land(await late.begin()), 503);
				assert.equal(late.jar.size, 0, "no session was opened");
				await ends(await mixed.signOut(), "all");
			} finally {
				await web.dispose();
				await sql.end();
			}
		},
		60000,
	);

	// All that passed above was read from replies that name the installation.
	const [{ id: instance }] = await ownerAuth`SELECT id FROM auth_instance`;
	assert.deepEqual([...named.keys()].sort(), [
		"/v1/decisions/authorization",
		"/v1/decisions/orgs",
		"/v1/decisions/principals",
		"/v1/sessions",
		"/v1/sessions/end",
	]);
	for (const [path, told] of named)
		assert.deepEqual(
			[...told],
			[path === "/v1/sessions/end" ? undefined : instance],
			path,
		);
	console.log("PASS issuer-replies-name-the-installation");

	const failed = [...early, ...r2];
	assert.equal(failed.length, 0, failed.join("\n"));
} finally {
	globalThis.fetch = originalFetch;
	await app?.dispose();
	await authStarted?.dispose();
	sink.stop(true);
	await ownerAuthPool.end();
	await ownerAuthDb.close();
	await ownerAuth.end();
	await owner.end();
}
