import { AsyncLocalStorage } from "node:async_hooks";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth/types";
import { Pool } from "pg";
import postgres, { type Sql } from "postgres";
import {
	appSession,
	appSessions,
	liveSession,
	sessionKey,
} from "./app-sessions";
import { agentFinalBody, authApps, Refused, signInEmail } from "./apps";
import { hashClientSecret, SESSION_COOKIE, stellarcIssuer } from "./issuer";

const BODY_LIMIT = 64 * 1024;
const BODY_MILLIS = 10_000;
/** The token and sign-in forms are short; Better Auth reads them unbounded. */
const TOKEN_BODY_LIMIT = 16 * 1024;
const MAX_ACTIVE = 64;
/** Sign-ins hashing a password at once: scrypt must not starve the rest. */
const MAX_SIGNIN_ACTIVE = 4;
const ORG = /^[A-Za-z0-9_-]{1,64}$/;
const SECURITY = {
	"cache-control": "no-store",
	// Not no-referrer: under it a browser posts a same-origin form with
	// `Origin: null`, which sameOrigin() refuses. same-origin still sends
	// nothing cross-origin, so URLs carrying requests and codes stay here.
	"referrer-policy": "same-origin",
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
	// Agents: disable is final and its metadata paired at the database, and
	// the runtime role holds exactly the agent privileges the issuer uses.
	// A database the agent migration has not reached is not ready either.
	// pg_trigger.tgtype 19 = row (1) + before (2) + update (16), no WHEN or column filter.
	const [agents] = await sql`
		SELECT CASE WHEN to_regclass('auth_agent') IS NULL OR to_regclass('auth_agent_role') IS NULL THEN false ELSE
			has_table_privilege('auth_agent', 'SELECT')
			AND has_table_privilege('auth_agent', 'INSERT')
			AND has_column_privilege('auth_agent', 'status', 'UPDATE')
			AND has_column_privilege('auth_agent', 'disabled_by', 'UPDATE')
			AND has_column_privilege('auth_agent', 'disabled_at', 'UPDATE')
			AND NOT has_table_privilege('auth_agent', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
			AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass('auth_agent') AND a.attnum > 0 AND NOT a.attisdropped AND a.attname NOT IN ('status', 'disabled_by', 'disabled_at') AND has_column_privilege('auth_agent', a.attnum, 'UPDATE'))
			AND has_table_privilege('auth_agent_role', 'SELECT')
			AND has_table_privilege('auth_agent_role', 'INSERT')
			AND has_table_privilege('auth_agent_role', 'DELETE')
			AND NOT has_table_privilege('auth_agent_role', 'TRUNCATE,REFERENCES,TRIGGER')
			AND NOT has_any_column_privilege('auth_agent_role', 'UPDATE')
			AND current_setting('session_replication_role') = 'origin'
			AND NOT has_parameter_privilege('session_replication_role', 'SET')
			AND NOT EXISTS (
				SELECT 1 FROM pg_class c WHERE c.oid IN (to_regclass('auth_agent'), to_regclass('auth_agent_role'))
				AND (has_any_column_privilege(c.oid, 'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
					OR has_table_privilege(c.oid, 'DELETE WITH GRANT OPTION'))
			)
			AND EXISTS (
				SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
				WHERE t.tgrelid = to_regclass('auth_agent') AND t.tgname = 'auth_agent_final'
					AND t.tgenabled = 'A' AND t.tgfoid = to_regprocedure('auth_agent_final()')
					AND t.tgtype = 19 AND t.tgattr = ''::int2vector AND t.tgqual IS NULL
					AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql') AND p.prosrc = ${agentFinalBody}
			)
			AND EXISTS (
				SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass('auth_agent')
					AND c.conname = 'auth_agent_disabled_paired' AND c.convalidated AND c.contype = 'c'
					AND pg_get_expr(c.conbin, c.conrelid) = $expr$(((status = 'disabled'::text) = (disabled_by IS NOT NULL)) AND ((status = 'disabled'::text) = (disabled_at IS NOT NULL)))$expr$
			)
		END AS ready`;
	if (!agents?.ready)
		throw new Error(
			"Unsafe or incomplete stellarc-auth agent privileges: run the owner migration",
		);
	// App sessions: never rewritten, a used token never forgotten, and both
	// gone with their browser session (confdeltype 'c' = cascade).
	const [sessions] = await sql`
		SELECT CASE WHEN to_regclass('auth_app_session') IS NULL OR to_regclass('auth_app_session_token') IS NULL OR to_regclass('auth_settings') IS NULL THEN false ELSE
			has_table_privilege('auth_app_session', 'SELECT')
			AND has_table_privilege('auth_app_session', 'INSERT')
			AND has_table_privilege('auth_app_session', 'DELETE')
			AND NOT has_any_column_privilege('auth_app_session', 'UPDATE,REFERENCES')
			AND NOT has_table_privilege('auth_app_session', 'TRUNCATE,TRIGGER')
			AND has_table_privilege('auth_app_session_token', 'SELECT')
			AND has_table_privilege('auth_app_session_token', 'INSERT')
			AND NOT has_any_column_privilege('auth_app_session_token', 'UPDATE,REFERENCES')
			AND NOT has_table_privilege('auth_app_session_token', 'DELETE,TRUNCATE,TRIGGER')
			AND has_table_privilege('auth_settings', 'SELECT')
			AND has_table_privilege('auth_settings', 'UPDATE')
			AND NOT has_table_privilege('auth_settings', 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER')
			AND NOT EXISTS (
				SELECT 1 FROM unnest(ARRAY[to_regclass('auth_app_session'), to_regclass('auth_app_session_token')]) t(of)
				WHERE NOT EXISTS (
					SELECT 1 FROM pg_constraint c
					WHERE c.conrelid = t.of AND c.confrelid = to_regclass('session') AND c.contype = 'f' AND c.confdeltype = 'c' AND c.convalidated
				)
			)
			-- An audience's token lifetime: always set, in range, and all the
			-- runtime may change about an audience.
			AND (SELECT a.attnotnull FROM pg_attribute a WHERE a.attrelid = to_regclass('"oauthResource"') AND a.attname = 'accessTokenTtl')
			AND EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass('"oauthResource"') AND c.conname = 'auth_token_lifetime' AND c.convalidated)
			AND NOT has_table_privilege('"oauthResource"', 'DELETE,TRUNCATE,TRIGGER')
			AND NOT EXISTS (
				SELECT 1 FROM pg_attribute a
				WHERE a.attrelid = to_regclass('"oauthResource"') AND a.attnum > 0 AND NOT a.attisdropped
					AND a.attname NOT IN ('accessTokenTtl', 'updatedAt') AND has_column_privilege(a.attrelid, a.attnum, 'UPDATE')
			)
		END AS ready`;
	if (!sessions?.ready)
		throw new Error(
			"Unsafe or incomplete stellarc-auth session privileges: run the owner migration",
		);
}

const escapeHtml = (text: string) =>
	text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** In the largest unit that says it exactly. */
const duration = (seconds: number) => {
	const [size, unit] = (
		[
			[86_400, "day"],
			[3600, "hour"],
			[60, "minute"],
			[1, "second"],
		] as const
	).find(([size]) => seconds % size === 0) ?? [1, "second"];
	const n = seconds / size;
	return `${n} ${unit}${n === 1 ? "" : "s"}`;
};
/** The sign-in page. `query` is the signed authorize request it resumes;
 * `stay` is how long "Stay signed in" lasts, null for no box. */
const signInPage = (query: string, stay: number | null, status = 200) =>
	new Response(
		`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · Stellarc</title></head>
<body><main>
<h1>Sign in to Stellarc</h1>
${status === 401 ? '<p role="alert">Email or password is incorrect.</p>\n' : ""}<form method="post" action="/v1/sign-in">
<input type="hidden" name="oauth_query" value="${escapeHtml(query)}">
<p><label>Email <input type="email" name="email" autocomplete="username" required></label></p>
<p><label>Password <input type="password" name="password" autocomplete="current-password" required></label></p>
${stay ? `<p><label><input type="checkbox" name="stay" value="1"> Stay signed in for ${duration(stay)}</label></p>\n` : ""}<p><button type="submit">Sign in</button></p>
</form>
</main></body>
</html>
`,
		{
			status,
			headers: {
				...SECURITY,
				// No form-action: the post-submit redirect goes to the App's
				// callback on another origin, which form-action would block.
				"content-security-policy":
					"default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
				"content-type": "text/html; charset=utf-8",
			},
		},
	);

/** Sign-in attempts per key: at most `limit` in `windowMs`. Returns 0 and
 * records the attempt, or the seconds until one is allowed.
 * ponytail: per-process memory only; per-IP limiting comes when the trusted
 * ingress IP is wired. */
export function signInWindow(
	limit = 10,
	windowMs = 15 * 60_000,
	maxKeys = 10_000,
) {
	const attempts = new Map<string, number[]>();
	return (key: string, now = Date.now()) => {
		const recent = (attempts.get(key) ?? []).filter(
			(at) => at >= now - windowMs,
		);
		attempts.set(key, recent);
		if (recent.length >= limit)
			return Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
		recent.push(now);
		if (attempts.size > maxKeys)
			attempts.delete(attempts.keys().next().value as string);
		return 0;
	};
}

const required = (env: Record<string, string | undefined>, key: string) => {
	const value = env[key];
	if (typeof value !== "string" || !value) throw new Error(`Missing ${key}`);
	return value;
};
const audiences = (value: unknown, audience: string) =>
	value === audience || (Array.isArray(value) && value.includes(audience));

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
	const sessions = appSessions(sql);
	/** This sign-in's "Stay signed in", and the length it was given. */
	const signingInAs = new AsyncLocalStorage<{
		stay: boolean;
		seconds: number;
	}>();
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
			sessionSeconds: async () => {
				const set = await apps.settings();
				const chosen = signingInAs.getStore();
				const seconds =
					(chosen?.stay && set.stay_signed_in_seconds) || set.session_seconds;
				if (chosen) chosen.seconds = seconds;
				return seconds;
			},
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
	type Caller = Awaited<ReturnType<typeof machine>>;
	type Context = { actor: string; subject: string; org: string };
	/** A user token the calling app holds: issued to its own client and
	 * audience, unexpired, for a user and bound to a session. */
	async function userToken(caller: Caller, token: unknown, context: Context) {
		if (typeof token !== "string" || token.length > 4096)
			throw new Refused(401, "invalid_token");
		const payload = await issuer.verifyAccessToken(token).catch(() => null);
		if (!payload) throw new Refused(401, "invalid_token");
		context.subject =
			typeof payload.sub === "string" ? `user:${payload.sub}` : "token";
		if (
			payload.azp !== caller.clientId ||
			!audiences(payload.aud, caller.audience)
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
	/** Live authorization for a person in an org, by the user token or the
	 * session key the calling app holds: a live session, a user who is a
	 * member of the org and not banned, and the permissions in force now. */
	async function decide(request: Request, context: Context) {
		const caller = await machine(request);
		context.actor = `client:${caller.clientId}`;
		const data = await body(request);
		const org =
			typeof data.org === "string" && ORG.test(data.org) ? data.org : "";
		context.org = org;
		if (data.session !== undefined && data.token !== undefined)
			throw new Refused(400, "token_or_session");
		const key = data.session === undefined ? null : sessionKey(data.session);
		const token = key ? null : await userToken(caller, data.token, context);
		if (!org) throw new Refused(400, "invalid_org");
		// Session, ban, membership and permissions: one snapshot.
		return sql.begin(
			"isolation level repeatable read read only",
			async (tx) => {
				const who = token ?? (await appSession(tx, caller.clientId, key ?? ""));
				context.subject = `user:${who.sub}`;
				const ends = await liveSession(tx, who);
				const [member] = await tx`
				SELECT 1 FROM member WHERE "organizationId" = ${org} AND "userId" = ${who.sub}`;
				if (!member) throw new Refused(403, "not_a_member");
				await afterEligibilityRead?.();
				const granted = await apps.effectivePermissions(
					who.sub,
					caller.audience,
					tx,
				);
				return {
					subject: who.sub,
					org,
					permissions:
						granted.find((entry) => entry.id === org)?.permissions ?? [],
					expires_at: token ? Math.min(token.exp, ends) : ends,
				};
			},
		);
	}
	/** Who a session key belongs to, and the orgs where they may do anything
	 * through the calling app. */
	async function orgs(request: Request, context: Context) {
		const caller = await machine(request);
		context.actor = `client:${caller.clientId}`;
		const key = sessionKey((await body(request)).session);
		return sql.begin(
			"isolation level repeatable read read only",
			async (tx) => {
				const who = await appSession(tx, caller.clientId, key);
				context.subject = `user:${who.sub}`;
				const ends = await liveSession(tx, who);
				const held = (
					await apps.effectivePermissions(who.sub, caller.audience, tx)
				).map((entry) => entry.id);
				const [user] = await tx`
				SELECT name, email FROM "user" WHERE id = ${who.sub}`;
				return {
					subject: who.sub,
					name: user.name,
					email: user.email,
					orgs: await tx`
					SELECT id, name FROM organization WHERE id = ANY(${held}::text[]) ORDER BY name, id`,
					expires_at: ends,
				};
			},
		);
	}
	/** The signed authorize request the sign-in page resumes, or 400. */
	async function signedQuery(query: string) {
		if (!(await verifyOAuthQueryParams(query, secret)))
			throw new Refused(400, "invalid_request");
		return query;
	}
	let signingIn = 0;
	const attempts = signInWindow();
	/** Email and password sign-in for the signed authorize request it
	 * resumes. Only these three fields reach Better Auth, whose JSON reply is
	 * never forwarded: the browser gets the session cookie and a redirect to
	 * the authorize result. Malformed input never reaches it; the concurrency
	 * cap and the per-email window are checked before the password hash,
	 * which runs here, in the request, outside any transaction. */
	async function signIn(form: URLSearchParams, query: string) {
		const email = signInEmail(form.get("email") ?? "");
		const password = form.get("password") ?? "";
		if (!email || password.length > 128)
			throw new Refused(401, "invalid_credentials");
		if (signingIn >= MAX_SIGNIN_ACTIVE)
			throw new Refused(429, "sign_in_busy", { retry_after: 1 });
		const wait = attempts(email);
		if (wait)
			throw new Refused(429, "sign_in_rate_limited", { retry_after: wait });
		const chosen = { stay: form.get("stay") === "1", seconds: 0 };
		signingIn++;
		let result: Response;
		try {
			// `oauth_query` is read by the provider's hook, not typed on the route.
			const body = { email, password, oauth_query: query };
			result = await signingInAs
				.run(chosen, () =>
					issuer.auth.api.signInEmail({
						body,
						headers: new Headers({ accept: "application/json" }),
						asResponse: true,
					}),
				)
				// An expired ban is lifted by a write to `user`, which the
				// runtime role cannot make: refuse it like an active ban.
				.catch(async (error: unknown) => {
					const [banned] = await sql`
						SELECT 1 FROM "user" WHERE email = ${email} AND banned`;
					if (banned) throw new Refused(403, "sign_in_refused");
					throw error;
				});
		} finally {
			signingIn--;
		}
		if (result.status === 401) throw new Refused(401, "invalid_credentials");
		if (result.status === 403) throw new Refused(403, "sign_in_refused");
		const next = (result.ok ? await result.json() : null) as {
			redirect?: unknown;
			url?: unknown;
		} | null;
		if (next?.redirect !== true || typeof next.url !== "string")
			throw new Error("Sign-in did not resume the authorize request");
		const response = new Response(null, {
			status: 303,
			headers: { ...SECURITY, location: next.url },
		});
		// Better Auth always writes its one configured length; the session
		// cookie must end with the session row.
		let dated = false;
		for (const cookie of result.headers.getSetCookie()) {
			const mine = cookie.startsWith(`${SESSION_COOKIE}=`);
			const line = mine
				? cookie.replace(/; Max-Age=\d+/i, `; Max-Age=${chosen.seconds}`)
				: cookie;
			dated ||= mine && chosen.seconds > 0 && /; Max-Age=/i.test(cookie);
			response.headers.append("set-cookie", line);
		}
		if (!dated) throw new Error("Sign-in set no session cookie to date");
		return response;
	}
	/** Management and machine routes. A refusal is recorded against what was
	 * known of the caller when it happened; the record is its own transaction. */
	async function v1(request: Request): Promise<Response> {
		const path = new URL(request.url).pathname;
		const method = request.method;
		const manifest = /^\/v1\/apps\/([a-z0-9-]{1,63})\/manifest$/.exec(
			path,
		)?.[1];
		const settings = /^\/v1\/apps\/([a-z0-9-]{1,63})\/settings$/.exec(
			path,
		)?.[1];
		const org = /^\/v1\/orgs\/([A-Za-z0-9_-]{1,64})\/ceiling$/.exec(path)?.[1];
		const agents =
			/^\/v1\/orgs\/([A-Za-z0-9_-]{1,64})\/agents(?:\/([A-Za-z0-9_-]{1,64})(?:\/(disable|roles|permissions))?)?$/.exec(
				path,
			);
		const context = { kind: "", actor: "anonymous", subject: path, org: "" };
		let signInQuery = "";
		try {
			if (path === "/v1/sign-in" && method === "GET")
				return signInPage(
					await signedQuery(new URL(request.url).search.slice(1)),
					(await apps.settings()).stay_signed_in_seconds,
				);
			if (path === "/v1/sign-in" && method === "POST") {
				context.kind = "signin.deny";
				sameOrigin(request);
				const form = new URLSearchParams(
					(await bytes(request, TOKEN_BODY_LIMIT)).toString("utf8"),
				);
				// Never raw input: a NUL cannot reach a text column.
				context.subject = `email:${signInEmail(form.get("email") ?? "") ?? "invalid"}`;
				signInQuery = form.get("oauth_query") ?? "";
				if (!signInQuery) throw new Refused(400, "oauth_query_required");
				return await signIn(form, await signedQuery(signInQuery));
			}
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
			if (path === "/v1/settings" && method === "GET") {
				context.kind = "manage.deny";
				const userId = await session(request);
				context.actor = userId;
				await apps.requirePlatformOwner(userId);
				return json(await apps.settings());
			}
			if ((path === "/v1/settings" || settings) && method === "PATCH") {
				context.kind = "manage.deny";
				sameOrigin(request);
				const userId = await session(request);
				context.actor = userId;
				const data = await body(request);
				return json(
					settings
						? await apps.setAppSettings(userId, settings, data)
						: await apps.setSettings(userId, data),
				);
			}
			if (path === "/v1/sessions" && method === "POST") {
				context.kind = "session.deny";
				const caller = await machine(request);
				context.actor = `client:${caller.clientId}`;
				const { token } = await body(request);
				return json(
					await sessions.open(
						caller.clientId,
						await userToken(caller, token, context),
					),
					201,
				);
			}
			if (path === "/v1/sessions/end" && method === "POST") {
				context.kind = "session.deny";
				const caller = await machine(request);
				context.actor = `client:${caller.clientId}`;
				// Also with app sessions off: signing out must always work.
				const key = sessionKey((await body(request)).session);
				return json(await sessions.end(caller.clientId, key));
			}
			if (path === "/v1/decisions/orgs" && method === "POST") {
				context.kind = "decision.deny";
				return json(await orgs(request, context));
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
			if (agents) {
				const [, agentOrg, agentId, action] = agents;
				context.kind = "manage.deny";
				context.org = agentOrg;
				if (agentId) context.subject = `agent:${agentId}`;
				if (!agentId && method === "POST") {
					sameOrigin(request);
					const userId = await session(request);
					context.actor = userId;
					const data = await body(request);
					return json(await apps.createAgent(userId, agentOrg, data.name), 201);
				}
				if (agentId && !action && method === "GET") {
					const userId = await session(request);
					context.actor = userId;
					return json(await apps.resolveAgent(userId, agentOrg, agentId));
				}
				if (agentId && action === "disable" && method === "POST") {
					sameOrigin(request);
					const userId = await session(request);
					context.actor = userId;
					return json(await apps.disableAgent(userId, agentOrg, agentId));
				}
				if (agentId && action === "roles" && method === "PUT") {
					sameOrigin(request);
					const userId = await session(request);
					context.actor = userId;
					const data = await body(request);
					return json(
						await apps.setAgentRoles(userId, agentOrg, agentId, data.roles),
					);
				}
				if (agentId && action === "permissions" && method === "GET") {
					const userId = await session(request);
					context.actor = userId;
					return json(
						await apps.agentPermissions(
							userId,
							agentOrg,
							agentId,
							new URL(request.url).searchParams.get("audience"),
						),
					);
				}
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
			// A wrong password gets the page again, still resuming the request.
			if (error.reason === "invalid_credentials")
				return signInPage(
					signInQuery,
					(await apps.settings()).stay_signed_in_seconds,
					401,
				);
			const refusal = refuse(error);
			if (error.status === 429)
				refusal.headers.set("retry-after", String(error.detail?.retry_after));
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
