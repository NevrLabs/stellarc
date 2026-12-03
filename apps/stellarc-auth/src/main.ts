import type { BetterAuthPlugin } from "better-auth/types";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import { authApps, Refused } from "./apps";
import { hashClientSecret, stellarcIssuer } from "./issuer";

const BODY_LIMIT = 64 * 1024;
const BODY_MILLIS = 10_000;
/** The token endpoint takes a short form; Better Auth reads it unbounded. */
const TOKEN_BODY_LIMIT = 16 * 1024;
const MAX_ACTIVE = 64;
const ORG = /^[A-Za-z0-9_-]{1,64}$/;
const SECURITY = {
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"content-security-policy":
		"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

/** The runtime connection must be a plain role: no createdb or createrole, no
 * membership that reaches the owner, no DDL, and no way to rewrite the audit
 * trail, the platform pin or the signing keys. */
export async function assertAuthRuntimeDatabase(sql: Sql) {
	const [role] = await sql`
		SELECT r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
			OR EXISTS (SELECT 1 FROM pg_roles parent WHERE parent.oid <> r.oid AND pg_has_role(r.oid, parent.oid, 'MEMBER'))
			OR has_database_privilege(current_database(), 'CREATE')
			OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' AND has_schema_privilege(n.oid, 'CREATE'))
			OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND pg_has_role(r.oid, c.relowner, 'MEMBER'))
			OR has_table_privilege('auth_audit', 'UPDATE,DELETE,TRUNCATE,TRIGGER')
			OR has_any_column_privilege('auth_audit', 'UPDATE')
			OR has_table_privilege('auth_platform', 'INSERT,UPDATE,DELETE,TRUNCATE')
			OR has_table_privilege('jwks', 'INSERT,UPDATE,DELETE,TRUNCATE')
			OR current_schemas(false) <> ARRAY['public']::name[]
		AS unsafe
		FROM pg_roles r WHERE r.rolname = current_user`;
	if (!role || role.unsafe)
		throw new Error("Unsafe stellarc-auth runtime database privileges");
}

const required = (env: Record<string, string | undefined>, key: string) => {
	const value = env[key];
	if (typeof value !== "string" || !value) throw new Error(`Missing ${key}`);
	return value;
};
const audiences = (value: unknown, audience: string) =>
	value === audience || (Array.isArray(value) && value.includes(audience));

/** Stellarc's issuer: the App registry and its HTTP surface. S1 is
 * fixture-only: there is no sign-in or consent page, so an unauthenticated
 * authorize request is redirected to `/v1/sign-in`, which answers 404. */
export async function stellarcAuthApp(
	env: Record<string, string | undefined> = process.env,
	{ plugins = [] }: { plugins?: BetterAuthPlugin[] } = {},
) {
	const origin = required(env, "STELLARC_AUTH_ORIGIN");
	const secret = required(env, "STELLARC_AUTH_SECRET");
	const databaseUrl = required(env, "STELLARC_AUTH_DATABASE_URL");
	const url = new URL(origin);
	const loopback =
		url.protocol === "http:" &&
		env.STELLARC_AUTH_LOOPBACK_DEV === "1" &&
		["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !loopback)
		throw new Error(
			"An HTTPS origin is required; loopback development needs STELLARC_AUTH_LOOPBACK_DEV=1",
		);
	if (url.origin !== origin || url.username || url.password)
		throw new Error("STELLARC_AUTH_ORIGIN must be an exact origin");
	if (secret.length < 32)
		throw new Error("STELLARC_AUTH_SECRET must be at least 32 characters");

	const sql = postgres(databaseUrl, {
		max: 4,
		connect_timeout: 3,
		idle_timeout: 10,
		onnotice: () => {},
		connection: { statement_timeout: 3000, lock_timeout: 2000 },
	});
	const pool = new Pool({
		connectionString: databaseUrl,
		max: 4,
		connectionTimeoutMillis: 3000,
		idleTimeoutMillis: 10000,
	});
	let apps: ReturnType<typeof authApps>;
	let issuer: ReturnType<typeof stellarcIssuer>;
	try {
		await assertAuthRuntimeDatabase(sql);
		const [pin] = await sql`
			SELECT p.org_id FROM auth_platform p JOIN organization o ON o.id = p.org_id`;
		if (!pin)
			throw new Error(
				"Platform org not pinned: run the owner migration with STELLARC_AUTH_PLATFORM_ORG",
			);
		const [key] = await sql`SELECT 1 FROM jwks LIMIT 1`;
		if (!key) throw new Error("No signing key: run the owner migration first");
		apps = authApps(sql, {
			issuerOrigin: origin,
			hashSecret: (clientSecret) =>
				Promise.resolve(hashClientSecret(secret, clientSecret)),
		});
		issuer = stellarcIssuer({
			origin,
			secret,
			database: pool,
			resources: await apps.audiences(),
			isPlatformOwner: apps.isPlatformOwner,
			effectivePermissions: apps.effectivePermissions,
			plugins,
		});
	} catch (error) {
		await sql.end();
		await pool.end();
		throw error;
	}

	const json = (value: unknown, status = 200) =>
		Response.json(value, { status, headers: SECURITY });
	const refuse = (error: Refused) =>
		Response.json(
			{ error: error.reason, ...error.detail },
			{ status: error.status, headers: SECURITY },
		);
	const sameOrigin = (request: Request) => {
		if (request.headers.get("origin") !== origin)
			throw new Refused(403, "origin_denied");
	};
	/** A browser session: the signed-in user, or a refusal. */
	async function session(request: Request) {
		if (request.headers.get("sec-fetch-site") === "cross-site")
			throw new Refused(403, "cross_site_refused");
		const found = await issuer.auth.api.getSession({
			headers: request.headers,
		});
		if (!found) throw new Refused(401, "sign_in_required");
		const { banned, banExpires } = found.user as {
			banned?: boolean | null;
			banExpires?: Date | string | null;
		};
		if (
			banned === true &&
			(!banExpires || new Date(banExpires).getTime() > Date.now())
		)
			throw new Refused(403, "user_banned");
		return found.user.id;
	}
	/** At most `limit` bytes, read under a deadline. */
	async function bytes(request: Request, limit: number): Promise<Buffer> {
		if (Number(request.headers.get("content-length") ?? 0) > limit)
			throw new Refused(413, "body_limit");
		const reader = request.body?.getReader();
		if (!reader) return Buffer.alloc(0);
		const abort = new AbortController();
		const stop = () => abort.abort();
		const timer = setTimeout(stop, BODY_MILLIS);
		request.signal.addEventListener("abort", stop, { once: true });
		let rejectAbort!: (error: Refused) => void;
		const interrupted = new Promise<never>((_, reject) => {
			rejectAbort = reject;
		});
		// Reject before cancelling: cancel() fulfils a pending read as "body
		// ended", and the race must settle on the deadline, not on whatever
		// prefix of the body arrived.
		const cancel = () => {
			rejectAbort(new Refused(408, "request_deadline"));
			void reader.cancel().catch(() => {});
		};
		abort.signal.addEventListener("abort", cancel, { once: true });
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			if (request.signal.aborted) abort.abort();
			for (;;) {
				const { done, value } = await Promise.race([
					reader.read(),
					interrupted,
				]);
				if (done) break;
				size += value.byteLength;
				if (size > limit) {
					void reader.cancel().catch(() => {});
					throw new Refused(413, "body_limit");
				}
				chunks.push(value);
			}
		} finally {
			clearTimeout(timer);
			request.signal.removeEventListener("abort", stop);
			abort.signal.removeEventListener("abort", cancel);
			reader.releaseLock();
		}
		return Buffer.concat(chunks);
	}
	/** A JSON object of at most 64 KiB, read under a deadline. */
	async function body(request: Request): Promise<Record<string, unknown>> {
		if (
			request.headers.get("content-type")?.split(";")[0] !== "application/json"
		)
			throw new Refused(415, "json_required");
		const text = (await bytes(request, BODY_LIMIT)).toString("utf8");
		let parsed: unknown;
		try {
			parsed = text ? JSON.parse(text) : {};
		} catch {
			throw new Refused(400, "invalid_json");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			throw new Refused(400, "object_required");
		return parsed as Record<string, unknown>;
	}
	/** The calling app: a client_credentials token this issuer signed for a
	 * registered client, whose subject is that client and with no session. */
	async function machine(request: Request) {
		const bearer =
			/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
				request.headers.get("authorization") ?? "",
			)?.[1];
		const payload = bearer
			? await issuer.verifyAccessToken(bearer).catch(() => null)
			: null;
		const clientId = typeof payload?.azp === "string" ? payload.azp : "";
		const app = clientId ? await apps.appForClient(clientId) : null;
		if (
			!payload ||
			!app ||
			payload.sub !== clientId ||
			payload.sid !== undefined ||
			!audiences(payload.aud, app.audience)
		)
			throw new Refused(401, "client_credentials_token_required");
		return {
			clientId,
			app: app.app,
			audience: app.audience,
			scopes: typeof payload.scope === "string" ? payload.scope.split(" ") : [],
		};
	}
	/** Live authorization for a user token the calling app holds: the same
	 * client and audience, an unexpired live session, a user who is a member
	 * of the org and not banned, and the permissions in force right now. */
	async function decide(
		request: Request,
		context: { actor: string; subject: string; org: string },
	) {
		const caller = await machine(request);
		context.actor = `client:${caller.clientId}`;
		const data = await body(request);
		const org =
			typeof data.org === "string" && ORG.test(data.org) ? data.org : "";
		context.org = org;
		if (typeof data.token !== "string" || data.token.length > 4096)
			throw new Refused(401, "invalid_token");
		const payload = await issuer
			.verifyAccessToken(data.token)
			.catch(() => null);
		if (!payload) throw new Refused(401, "invalid_token");
		context.subject =
			typeof payload.sub === "string" ? `user:${payload.sub}` : "token";
		if (
			payload.azp !== caller.clientId ||
			!audiences(payload.aud, caller.audience)
		)
			throw new Refused(401, "token_client_mismatch");
		if (!org) throw new Refused(400, "invalid_org");
		// A user token has a user subject and is bound to a session.
		if (typeof payload.sub !== "string" || typeof payload.sid !== "string")
			throw new Refused(403, "user_token_required");
		const [current] = await sql`
			SELECT "userId", "expiresAt" FROM session WHERE id = ${payload.sid}`;
		if (
			!current ||
			current.userId !== payload.sub ||
			new Date(current.expiresAt).getTime() <= Date.now()
		)
			throw new Refused(403, "session_not_live");
		const [user] = await sql`
			SELECT banned, "banExpires" FROM "user" WHERE id = ${payload.sub}`;
		const banned =
			user?.banned === true &&
			(!user.banExpires || new Date(user.banExpires).getTime() > Date.now());
		if (!user || banned) throw new Refused(403, "user_banned");
		const [member] = await sql`
			SELECT 1 FROM member WHERE "organizationId" = ${org} AND "userId" = ${payload.sub}`;
		if (!member) throw new Refused(403, "not_a_member");
		const granted =
			(await apps.effectivePermissions(payload.sub, caller.audience)).find(
				(entry) => entry.id === org,
			)?.permissions ?? [];
		return {
			subject: payload.sub,
			org,
			permissions: granted,
			expires_at: Math.min(
				Number(payload.exp),
				Math.floor(new Date(current.expiresAt).getTime() / 1000),
			),
		};
	}
	/** Management and machine routes. A refusal is recorded against what was
	 * known of the caller when it happened; the record is its own transaction. */
	async function v1(request: Request): Promise<Response> {
		const path = new URL(request.url).pathname;
		const method = request.method;
		const manifest = /^\/v1\/apps\/([a-z0-9-]{1,63})\/manifest$/.exec(
			path,
		)?.[1];
		const org = /^\/v1\/orgs\/([A-Za-z0-9_-]{1,64})\/ceiling$/.exec(path)?.[1];
		const context = { kind: "", actor: "anonymous", subject: path, org: "" };
		try {
			if (path === "/v1/apps" && method === "POST") {
				context.kind = "manage.deny";
				sameOrigin(request);
				const userId = await session(request);
				context.actor = userId;
				const data = await body(request);
				return json(
					await apps.provisionApp(userId, data.app, {
						audience: data.audience,
						redirects: data.redirects,
					}),
					201,
				);
			}
			if (path === "/v1/apps" && method === "GET") {
				context.kind = "manage.deny";
				const userId = await session(request);
				context.actor = userId;
				await apps.requirePlatformOwner(userId);
				return json({ apps: await apps.listApps() });
			}
			if (manifest && method === "PUT") {
				context.kind = "manage.deny";
				const caller = await machine(request);
				context.actor = `client:${caller.clientId}`;
				if (caller.app !== manifest)
					throw new Refused(403, "app_client_mismatch");
				if (!caller.scopes.includes("apps:register"))
					throw new Refused(403, "apps_register_scope_required");
				const data = await body(request);
				return json(
					await apps.registerManifest(
						caller.clientId,
						{
							permissions: data.permissions,
							confirm_removals: data.confirm_removals,
						},
						request.headers.get("if-match") ?? undefined,
					),
				);
			}
			if (org && method === "PUT") {
				context.kind = "manage.deny";
				sameOrigin(request);
				const userId = await session(request);
				context.actor = userId;
				const data = await body(request);
				return json(await apps.setCeiling(userId, org, data.permissions));
			}
			if (path === "/v1/decisions/authorization" && method === "POST") {
				context.kind = "decision.deny";
				return json(await decide(request, context));
			}
			throw new Refused(404, "not_found");
		} catch (error) {
			if (!(error instanceof Refused)) throw error;
			if (context.kind && (error.status === 401 || error.status === 403))
				try {
					await apps.record(context.kind, context.actor, context.subject, {
						reason: error.reason,
						...(context.org ? { org: context.org } : {}),
					});
				} catch {
					throw new Refused(503, "audit_unavailable");
				}
			return refuse(error);
		}
	}

	let active = 0;
	let stopping = false;
	const requests = new Set<Promise<Response>>();
	async function handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.origin !== origin)
			return new Response("wrong origin", { status: 400, headers: SECURITY });
		if (url.pathname === "/health" && request.method === "GET")
			return json({ service: "stellarc-auth", status: "ready" });
		// One guard for both surfaces: an unexpected failure is a 503, never a
		// rejected promise (which the HTTP layer would answer with a bare 500).
		try {
			if (url.pathname.startsWith("/v1/")) return await v1(request);
			if (
				url.pathname === "/api/auth/oauth2/token" &&
				request.method === "POST"
			) {
				const headers = new Headers(request.headers);
				headers.delete("content-length");
				headers.delete("transfer-encoding");
				return await issuer.handler(
					new Request(request.url, {
						method: "POST",
						headers,
						body: new Uint8Array(await bytes(request, TOKEN_BODY_LIMIT)),
					}),
				);
			}
			return await issuer.handler(request);
		} catch (error) {
			return refuse(
				error instanceof Refused ? error : new Refused(503, "unavailable"),
			);
		}
	}
	function handler(request: Request): Promise<Response> {
		if (stopping) return Promise.resolve(refuse(new Refused(503, "stopping")));
		if (active >= MAX_ACTIVE)
			return Promise.resolve(refuse(new Refused(429, "capacity")));
		active++;
		const pending = handle(request);
		requests.add(pending);
		const done = () => {
			active--;
			requests.delete(pending);
		};
		void pending.then(done, done);
		return pending;
	}

	return {
		handler,
		auth: issuer.auth,
		apps,
		async dispose() {
			stopping = true;
			await Promise.allSettled([...requests]);
			await sql.end();
			await pool.end();
		},
	};
}

if (import.meta.main) {
	const app = await stellarcAuthApp();
	const configured = new URL(required(process.env, "STELLARC_AUTH_ORIGIN"));
	// Only the loopback ingress may translate HTTP transport to the pinned
	// HTTPS application origin. Forwarded identity headers have no authority.
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: Number(process.env.STELLARC_AUTH_PORT ?? 1439),
		idleTimeout: 30,
		fetch: (request) => {
			if (request.headers.get("host") !== configured.host)
				return new Response("wrong host", { status: 400 });
			const url = new URL(request.url);
			return app.handler(
				new Request(configured.origin + url.pathname + url.search, request),
			);
		},
	});
	console.log(
		`stellarc-auth listening on http://${server.hostname}:${server.port} for ${configured.origin}`,
	);
	const stop = async () => {
		server.stop(true);
		await app.dispose();
		process.exit(0);
	};
	process.on("SIGTERM", () => void stop());
	process.on("SIGINT", () => void stop());
}
