import type { BetterAuthPlugin } from "better-auth/types";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import { authApps } from "./apps";
import {
	type Client,
	type Context,
	json,
	Refused,
	type Route,
	SECURITY,
	type Server,
} from "./area";
import { areas } from "./areas";
import { hashClientSecret, stellarcIssuer } from "./issuer";
import { assertMigrated } from "./migrations";
import { sessionSeconds } from "./sign-in";

const BODY_LIMIT = 64 * 1024;
const BODY_MILLIS = 10_000;
/** The token and sign-in forms are short; Better Auth reads them unbounded. */
const TOKEN_BODY_LIMIT = 16 * 1024;
const MAX_ACTIVE = 64;

/** The runtime connection must be a plain role: no createdb or createrole, no
 * membership that reaches the owner, no DDL, and no way to rewrite the audit
 * trail, the platform pin, the signing keys or the record of migrations. Then
 * each area's own rules. */
export async function assertAuthRuntimeDatabase(sql: Sql) {
	const [role] = await sql`
		SELECT r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
			OR EXISTS (SELECT 1 FROM pg_roles parent WHERE parent.oid <> r.oid AND pg_has_role(r.oid, parent.oid, 'MEMBER'))
			OR has_database_privilege(current_database(), 'CREATE')
			OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' AND has_schema_privilege(n.oid, 'CREATE'))
			OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND pg_has_role(r.oid, c.relowner, 'MEMBER'))
			OR has_table_privilege('auth_audit', 'UPDATE,DELETE,TRUNCATE,TRIGGER')
			OR has_any_column_privilege('auth_audit', 'UPDATE')
			OR has_table_privilege('auth_migration', 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
			OR has_any_column_privilege('auth_migration', 'INSERT,UPDATE')
			OR has_table_privilege('auth_platform', 'INSERT,UPDATE,DELETE,TRUNCATE')
			OR has_table_privilege('jwks', 'INSERT,UPDATE,DELETE,TRUNCATE')
			OR current_schemas(false) <> ARRAY['public']::name[]
		AS unsafe
		FROM pg_roles r WHERE r.rolname = current_user`;
	if (!role || role.unsafe)
		throw new Error("Unsafe stellarc-auth runtime database privileges");
	for (const area of areas) await area.assertReady?.(sql);
}

const required = (env: Record<string, string | undefined>, key: string) => {
	const value = env[key];
	if (typeof value !== "string" || !value) throw new Error(`Missing ${key}`);
	return value;
};
const audiences = (value: unknown, audience: string) =>
	value === audience || (Array.isArray(value) && value.includes(audience));

/** Whether some path fits both: every segment is equal, or a name in one. */
const overlap = (a: string[], b: string[]) =>
	a.length === b.length &&
	a.every((s, i) => s === b[i] || s[0] === ":" || b[i]?.[0] === ":");

/** Every area's routes, each with the pattern of its path. Two that could
 * answer one request are a mistake, found at startup: no route depends on the
 * order of the areas. */
function routesOf(server: Server) {
	const routes: { route: Route; at: RegExp }[] = [];
	for (const route of areas.flatMap((area) => area.routes?.(server) ?? [])) {
		const { method, path } = route;
		if (!/^\/v1(\/(:[a-z]+|[a-z0-9-]+))+$/.test(path))
			throw new Error(`Bad route path: ${path}`);
		for (const { route: other } of routes)
			if (
				other.method === method &&
				overlap(other.path.split("/"), path.split("/"))
			)
				throw new Error(`Two routes for ${method}: ${other.path}, ${path}`);
		const at = path.replace(/:([a-z]+)/g, (_, name) =>
			name === "app"
				? "(?<app>[a-z0-9-]{1,63})"
				: `(?<${name}>[A-Za-z0-9_-]{1,64})`,
		);
		routes.push({ route, at: new RegExp(`^${at}$`) });
	}
	return routes;
}

/** Stellarc's issuer: the App registry and its HTTP surface. An
 * unauthenticated authorize request is redirected to the sign-in page at
 * `/v1/sign-in`; signing in there resumes it. There is no consent page. */
export async function stellarcAuthApp(
	env: Record<string, string | undefined> = process.env,
	{
		plugins = [],
		afterEligibilityRead,
	}: {
		plugins?: BetterAuthPlugin[];
		/** Test seam: runs in decide() between eligibility and permissions. */
		afterEligibilityRead?: () => Promise<void>;
	} = {},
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
	// Without a listener, a connection the database closes while idle (a
	// restart does) ends the process. The pool replaces it.
	pool.on("error", (error) =>
		console.error("Idle database connection lost:", error.message),
	);
	let apps: ReturnType<typeof authApps>;
	let issuer: ReturnType<typeof stellarcIssuer>;
	let routes: ReturnType<typeof routesOf>;
	try {
		// First, or a missing table would be reported as a missing privilege.
		for (const step of await assertMigrated(sql))
			console.log(`Database has a later step this build can run with: ${step}`);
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
			sessionSeconds: () => sessionSeconds(apps),
			plugins,
		});
		routes = routesOf({
			origin,
			secret,
			sql,
			issuer,
			apps,
			userToken,
			afterEligibilityRead,
		});
	} catch (error) {
		await sql.end();
		await pool.end();
		throw error;
	}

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
		// Reads too, and never another host under the same domain. A browser
		// that does not say where a request comes from is refused.
		if (request.headers.get("sec-fetch-site") !== "same-origin")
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
	async function machine(request: Request): Promise<Client> {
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
	/** A user token the calling app holds: issued to its own client and
	 * audience, unexpired, for a user and bound to a session. */
	async function userToken(client: Client, token: unknown, context: Context) {
		if (typeof token !== "string" || token.length > 4096)
			throw new Refused(401, "invalid_token");
		const payload = await issuer.verifyAccessToken(token).catch(() => null);
		if (!payload) throw new Refused(401, "invalid_token");
		context.subject =
			typeof payload.sub === "string" ? `user:${payload.sub}` : "token";
		if (
			payload.azp !== client.clientId ||
			!audiences(payload.aud, client.audience)
		)
			throw new Refused(401, "token_client_mismatch");
		if (typeof payload.sub !== "string" || typeof payload.sid !== "string")
			throw new Refused(403, "user_token_required");
		if (typeof payload.jti !== "string" || !payload.jti)
			throw new Refused(401, "invalid_token");
		return {
			sub: payload.sub,
			sid: payload.sid,
			jti: payload.jti,
			exp: Number(payload.exp),
		};
	}
	/** The routes of every area: found, their caller authenticated, their
	 * refusals answered here and nowhere else. A refusal is recorded against
	 * what was known of the caller when it happened; the record is its own
	 * transaction. */
	async function v1(request: Request): Promise<Response> {
		const path = new URL(request.url).pathname;
		let route: Route | undefined;
		let params: Record<string, string> = {};
		// ponytail: a scan of every route; index them by method if it ever shows.
		for (const each of routes) {
			const found = each.route.method === request.method && each.at.exec(path);
			if (!found) continue;
			route = each.route;
			params = { ...found.groups };
			break;
		}
		if (!route) return refuse(new Refused(404, "not_found"));
		const about = route.about?.(params);
		const context: Context = {
			actor: "anonymous",
			subject: about?.subject ?? path,
			org: about?.org ?? "",
		};
		const ask = {
			request,
			params,
			context,
			body: () => body(request),
			form: async () =>
				new URLSearchParams(
					(await bytes(request, TOKEN_BODY_LIMIT)).toString("utf8"),
				),
		};
		try {
			if (route.caller === "app") {
				const client = await machine(request);
				context.actor = `client:${client.clientId}`;
				return await route.answer({ ...ask, client });
			}
			if (request.method !== "GET") sameOrigin(request);
			if (route.caller === "browser") return await route.answer(ask);
			const userId = await session(request);
			context.actor = userId;
			return await route.answer({ ...ask, userId });
		} catch (error) {
			if (!(error instanceof Refused)) throw error;
			if (error.status === 401 || error.status === 403)
				try {
					await apps.record(route.deny, context.actor, context.subject, {
						reason: error.reason,
						...(context.org ? { org: context.org } : {}),
					});
				} catch {
					throw new Refused(503, "audit_unavailable");
				}
			const page = await context.page?.(error);
			if (page) return page;
			const refusal = refuse(error);
			const retryAfter = error.detail?.retry_after;
			if (error.status === 429 && retryAfter !== undefined)
				refusal.headers.set("retry-after", String(retryAfter));
			return refusal;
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
