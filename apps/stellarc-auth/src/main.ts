import type { BetterAuthPlugin } from "better-auth/types";
import { Pool } from "pg";
import { ORG_ID } from "../../../packages/core-auth/src/identity";
import { authApps } from "./apps";
import {
	type Client,
	type Context,
	full,
	isBanned,
	json,
	noMachine,
	Refused,
	type Route,
	SECURITY,
	type Server,
	type Who,
} from "./area";
import { areas } from "./areas";
import { LIMITS, openDatabase, run, type Sql, transaction } from "./db";
import { assertInstance, checkOrigin, signingInstance } from "./instance";
import { assertNoOverrides, MAX_TOKEN, stellarcIssuer } from "./issuer";
import { assertExpiries, jobRunner, jobsOf } from "./jobs";
import { assertSigns } from "./keys";
import { smtp } from "./mail";
import { assertMigrated } from "./migrations";
import { places } from "./places";
import { refusals } from "./refusals";
import { assertNoStrangers, assertRights } from "./rights";
import { loadSecrets, outerSecret } from "./secrets";
import { newSession } from "./sign-in";
import { passwordTries } from "./signin-throttle";

const BODY_LIMIT = 64 * 1024;
const BODY_MILLIS = 10_000;
/** The token and sign-in forms are short; Better Auth reads them unbounded. */
const FORM_LIMIT = 16 * 1024;
/** Anyone can begin one, and it holds a place until it is in. */
const FORM_MILLIS = 5_000;
/** The most a route may ask for. */
const MAX_BODY_LIMIT = 1024 * 1024;
/** The same for everyone, and without a body. */
const PUBLISHED = [
	"/.well-known/oauth-authorization-server",
	"/.well-known/openid-configuration",
	"/api/auth/jwks",
];

/** What the token route may say is wrong (RFC 6749 section 5.2, RFC 8707). */
const TOKEN_ERRORS = [
	"invalid_request",
	"invalid_client",
	"invalid_grant",
	"unauthorized_client",
	"unsupported_grant_type",
	"invalid_scope",
	"invalid_target",
];

/** The runtime connection must be a plain role: no createdb or createrole, no
 * membership that reaches the owner, no DDL. It holds the rights that the areas
 * list and nobody else holds any. Then each area's own rules. `newer`: the
 * database has steps of a later build. */
export async function assertAuthRuntimeDatabase(sql: Sql, newer = false) {
	const [role] = await run(sql`
		SELECT r.rolname::text AS name, r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
			OR EXISTS (SELECT 1 FROM pg_roles parent WHERE parent.oid <> r.oid AND pg_has_role(r.oid, parent.oid, 'MEMBER'))
			OR has_database_privilege(current_database(), 'CREATE')
			OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' AND has_schema_privilege(n.oid, 'CREATE'))
			OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND pg_has_role(r.oid, c.relowner, 'MEMBER'))
		AS unsafe
		FROM pg_roles r WHERE r.rolname = current_user`);
	if (role?.unsafe !== false)
		throw new Error("Unsafe stellarc-auth runtime database privileges");
	await transaction(sql, assertRights(sql, String(role.name), newer));
	for (const area of areas) await area.assertReady?.(sql);
	// A later build answers for its own columns.
	if (!newer) await assertExpiries(sql, areas);
}

const required = (env: Record<string, string | undefined>, key: string) => {
	const value = env[key];
	if (typeof value !== "string" || !value) throw new Error(`Missing ${key}`);
	return value;
};
/** Nothing in it counts, unless nobody could look. */
const badToken = (error: unknown) => {
	if (error instanceof Refused) throw error;
	return null;
};
const audiences = (value: unknown, audience: string) =>
	value === audience || (Array.isArray(value) && value.includes(audience));

/** One segment of a route's path: the values it takes, and one or more that
 * stand for all of them. A literal and a `:file` list every value. A pattern
 * needs one value that every pattern it shares any with takes too. So two
 * segments share a value exactly when one takes a value listed by the other. */
type Segment = {
	name?: string;
	takes: (value: string) => boolean;
	like: readonly string[];
};
/** What a route says about its body. */
type Limits = Pick<Route, "body" | "types">;
const LITERAL = /^(?!\.{1,2}$)[A-Za-z0-9.-]+$/;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const ID = { is: /^[A-Za-z0-9_-]{1,64}$/, like: "a" };
const NAMED = new Map([
	["app", { is: /^[a-z0-9-]{1,63}$/, like: "a" }],
	// Two labels at least, and no IP address: the last is not a number, which
	// for a URL parser includes `0x1` and a bare `0x`.
	[
		"domain",
		{
			is: new RegExp(
				`^(?=.{1,253}$)(?:${LABEL}\\.)+(?!(?:\\d+|0x[0-9a-f]*)$)${LABEL}$`,
			),
			like: "a.a",
		},
	],
	["hash", { is: /^[0-9a-f]{64}$/, like: "0".repeat(64) }],
	["org", { is: ORG_ID, like: "a" }],
]);
/** A segment, or nothing when a path may not hold it. */
function segment(text: string, files: readonly string[]): Segment | undefined {
	if (text[0] !== ":")
		return LITERAL.test(text)
			? { takes: (value) => value === text, like: [text] }
			: undefined;
	const name = text.slice(1);
	if (!/^[a-z]+$/.test(name)) return undefined;
	if (name === "file")
		return files.length > 0 && files.every((file) => LITERAL.test(file))
			? { name, takes: (value) => files.includes(value), like: files }
			: undefined;
	const { is, like } = NAMED.get(name) ?? ID;
	return { name, takes: (value) => is.test(value), like: [like] };
}
/** Whether some path fits both. */
const overlap = (a: Segment[], b: Segment[]) =>
	a.length === b.length &&
	a.every((s, i) => s.like.some(b[i].takes) || b[i].like.some(s.takes));

/** The routes, each with what finds it: the values of its `:names` when a path
 * is its own. Two that could answer one request are a mistake, found at
 * startup: no route depends on the order of the areas. */
export function routeTable(list: readonly Route[]) {
	const routes: {
		route: Route;
		segments: Segment[];
		/** Of a path under `/v1/`. */
		match: (path: string) => Record<string, string> | undefined;
	}[] = [];
	for (const route of list) {
		const { method, path, files = [], body } = route;
		const segments = path
			.split("/")
			.slice(2)
			.map((text) => segment(text, files));
		const names = segments.flatMap((s) => s?.name ?? []);
		if (
			!path.startsWith("/v1/") ||
			!segments.every((s) => s !== undefined) ||
			new Set(names).size < names.length ||
			(route.files && !names.includes("file"))
		)
			throw new Error(`Bad route path: ${path}`);
		if (
			body !== undefined &&
			!(Number.isInteger(body) && body > 0 && body <= MAX_BODY_LIMIT)
		)
			throw new Error(`Bad body limit: ${path}`);
		for (const other of routes)
			if (other.route.method === method && overlap(other.segments, segments))
				throw new Error(
					`Two routes for ${method}: ${other.route.path}, ${path}`,
				);
		routes.push({
			route,
			segments,
			match(asked) {
				const values = asked.split("/").slice(2);
				return values.length === segments.length &&
					segments.every((s, i) => s.takes(values[i]))
					? Object.fromEntries(
							segments.flatMap((s, i) => (s.name ? [[s.name, values[i]]] : [])),
						)
					: undefined;
			},
		});
	}
	return routes;
}
const routesOf = (server: Server) =>
	routeTable(areas.flatMap((area) => area.routes?.(server) ?? []));

/** Stellarc's issuer: the App registry and its HTTP surface. An
 * unauthenticated authorize request is redirected to the sign-in page at
 * `/v1/sign-in`; signing in there resumes it. There is no consent page. */
export async function stellarcAuthApp(
	env: Record<string, string | undefined> = process.env,
	{
		plugins = [],
		sessionCreating,
		afterEligibilityRead,
	}: {
		plugins?: BetterAuthPlugin[];
		/** Test seam: runs where Better Auth writes the session of a sign-in. */
		sessionCreating?: () => Promise<void>;
		/** Test seam: runs in decide() between eligibility and permissions. */
		afterEligibilityRead?: () => Promise<void>;
	} = {},
) {
	assertNoOverrides();
	const origin = required(env, "STELLARC_AUTH_ORIGIN");
	const outer = outerSecret(env);
	const databaseUrl = required(env, "STELLARC_AUTH_DATABASE_URL");
	if (checkOrigin(origin).loopback && env.STELLARC_AUTH_LOOPBACK_DEV !== "1")
		throw new Error(
			"An HTTPS origin is required; loopback development needs STELLARC_AUTH_LOOPBACK_DEV=1",
		);
	const send = smtp(env, origin);

	const { sql, close } = await openDatabase(databaseUrl, LIMITS);
	const pool = new Pool({
		connectionString: databaseUrl,
		max: 4,
		connectionTimeoutMillis: 3000,
		idleTimeoutMillis: 10000,
		statement_timeout: 3000,
		lock_timeout: 2000,
		// For a database that is gone without a word. Everyone who asks for the
		// keys shares one read, so it must end.
		query_timeout: 4000,
		// A query that timed out stays on its connection, which goes back into the
		// pool; steady use would keep a dead one there.
		maxLifetimeSeconds: 60,
	});
	// Without a listener, a connection the database closes while idle (a
	// restart does) ends the process. The pool replaces it.
	pool.on("error", (error) =>
		console.error("Idle database connection lost:", error.message),
	);
	// Nor does the pool listen on a connection that is in use: the query on it
	// fails, and that is enough.
	pool.on("connect", (client) => client.on("error", () => {}));
	let apps: ReturnType<typeof authApps>;
	let issuer: ReturnType<typeof stellarcIssuer>;
	let routes: ReturnType<typeof routesOf>;
	let jobs: ReturnType<typeof jobRunner>;
	try {
		await transaction(sql, assertNoStrangers(sql));
		// Before the rights, or a missing table would be reported as a missing one.
		const later = await assertMigrated(sql);
		for (const step of later)
			console.log(`Database has a later step this build can run with: ${step}`);
		await assertAuthRuntimeDatabase(sql, later.length > 0);
		const instance = await run(assertInstance(sql, origin));
		const [pin] = await run(sql`
			SELECT p.org_id FROM auth_platform p JOIN organization o ON o.id = p.org_id`);
		if (!pin)
			throw new Error(
				"Platform org not pinned: run the owner migration with STELLARC_AUTH_PLATFORM_ORG",
			);
		const secrets = await loadSecrets(sql, outer);
		const [key] = await run(sql`SELECT 1 FROM jwks LIMIT 1`);
		if (!key) throw new Error("No signing key: run the owner migration first");
		apps = authApps(sql, {
			issuerOrigin: origin,
			hashSecret: (clientSecret) =>
				Promise.resolve(secrets.hashClientSecret(clientSecret)),
		});
		await apps.readClientSecrets();
		issuer = stellarcIssuer({
			origin,
			secrets,
			database: pool,
			resources: await apps.audiences(),
			isPlatformOwner: apps.isPlatformOwner,
			effectivePermissions: apps.effectivePermissions,
			sessionCreating,
			newSession: (session) => newSession(sql, apps, session),
			instance: { id: instance, current: () => signingInstance(pool) },
			plugins,
		});
		await assertSigns(issuer, origin);
		// Once before any token: a service that signed nothing yet would learn of a
		// restore at its first signing, which is too late for a person.
		await signingInstance(pool);
		routes = routesOf({
			origin,
			secrets,
			sql,
			issuer,
			apps,
			passwords: passwordTries(sql),
			send,
			userToken,
			afterEligibilityRead,
		});
		// Last, because it has a timer.
		jobs = jobRunner(sql, jobsOf(areas));
	} catch (error) {
		// Nothing runs any more, so this waits for no answer: a database that went
		// silent never says goodbye.
		await close();
		await pool.end();
		throw error;
	}

	const refused = refusals(sql);
	const refuse = ({ status, reason, detail }: Refused) => {
		const refusal = Response.json(
			{ error: reason, ...detail },
			{ status, headers: SECURITY },
		);
		if (status === 429 && detail?.retry_after !== undefined)
			refusal.headers.set("retry-after", String(detail.retry_after));
		return refusal;
	};
	const sameOrigin = (request: Request) => {
		if (request.headers.get("origin") !== origin)
			throw new Refused(403, "origin_denied");
	};
	/** Who is signed in here, or a refusal. Asked again, with what they may do,
	 * in the transaction of what they ask for. */
	async function session(request: Request): Promise<Who> {
		// Reads too, and never another host under the same domain. A browser
		// that does not say where a request comes from is refused.
		if (request.headers.get("sec-fetch-site") !== "same-origin")
			throw new Refused(403, "cross_site_refused");
		const found = await issuer.auth.api.getSession({
			headers: request.headers,
		});
		if (!found) throw new Refused(401, "sign_in_required");
		if (isBanned(found.user)) throw new Refused(403, "user_banned");
		return { sub: found.user.id, sid: found.session.id };
	}
	/** At most `limit` bytes, all of them within `millis`. */
	async function bytes(
		request: Request,
		limit: number,
		millis: number,
	): Promise<Buffer> {
		if (Number(request.headers.get("content-length") ?? 0) > limit)
			throw new Refused(413, "body_limit");
		const reader = request.body?.getReader();
		if (!reader) return Buffer.alloc(0);
		const abort = new AbortController();
		const stop = () => abort.abort();
		const timer = setTimeout(stop, millis);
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
	/** A body as text: of the route's own size and media types when it names
	 * them, else at most `limit` bytes, and of `type` when there is one. */
	async function text(
		request: Request,
		{ body: most, types }: Limits,
		limit: number,
		millis: number,
		type?: string,
	) {
		// Media types ignore case, and allow a space before the parameters.
		const sent = (request.headers.get("content-type") ?? "")
			.split(";")[0]
			.trim()
			.toLowerCase();
		if (types ? !types.some((t) => t === sent) : type && sent !== type)
			throw new Refused(
				415,
				types ? "unsupported_media_type" : "json_required",
			);
		return (await bytes(request, most ?? limit, millis)).toString("utf8");
	}
	/** A JSON object of at most 64 KiB, or what the route says. */
	async function body(
		request: Request,
		limits: Limits,
	): Promise<Record<string, unknown>> {
		const sent = await text(
			request,
			limits,
			BODY_LIMIT,
			BODY_MILLIS,
			"application/json",
		);
		let parsed: unknown;
		try {
			parsed = sent ? JSON.parse(sent) : {};
		} catch {
			throw new Refused(400, "invalid_json");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			throw new Refused(400, "object_required");
		return parsed as Record<string, unknown>;
	}
	/** A client_credentials token this issuer signed: its subject is the client
	 * itself, and it has no session. Anyone can make this run, so it asks the
	 * database nothing but the keys: one read at a time for everyone. */
	async function machineToken(request: Request) {
		const bearer =
			/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
				request.headers.get("authorization") ?? "",
			)?.[1];
		const payload = bearer
			? await issuer.verifyAccessToken(bearer).catch(badToken)
			: null;
		return payload?.azp &&
			payload.sub === payload.azp &&
			payload.sid === undefined
			? { clientId: payload.sub, claims: payload }
			: undefined;
	}
	type MachineToken = Awaited<ReturnType<typeof machineToken>>;
	/** The calling app, by its token: a client that is registered. Whether it may be
	 * answered now is `callingApp`'s to say, in the transaction of the answer. */
	async function machine(token: MachineToken): Promise<Client> {
		const app = token && (await apps.appForClient(token.clientId));
		if (!app || !audiences(token.claims.aud, app.audience)) throw noMachine();
		const { scope } = token.claims;
		return {
			clientId: token.clientId,
			app: app.app,
			audience: app.audience,
			scopes: typeof scope === "string" ? scope.split(" ") : [],
		};
	}
	/** A user token the calling app holds: issued to its own client and
	 * audience, unexpired, for a user and bound to a session. */
	async function userToken(client: Client, token: unknown, context: Context) {
		if (typeof token !== "string" || token.length > MAX_TOKEN)
			throw new Refused(401, "invalid_token");
		const payload = await issuer.verifyAccessToken(token).catch(badToken);
		if (!payload) throw new Refused(401, "invalid_token");
		// The subject of an app's own token is its client.
		context.subject = `${payload.sub === payload.azp ? "client" : "user"}:${payload.sub}`;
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
	type Found = { route?: Route; params: Record<string, string> };
	/** The route for a path under `/v1/`, and the values of its `:names`. */
	function find(method: string, path: string): Found {
		// ponytail: a scan of every route; index them by method if it ever shows.
		for (const { route, match } of routes) {
			const params = route.method === method && match(path);
			if (params) return { route, params };
		}
		return { params: {} };
	}
	/** The routes of every area: their caller authenticated, their refusals
	 * answered here and nowhere else. A refusal is recorded against what was
	 * known of the caller when it happened; the record is its own
	 * transaction. */
	async function v1(
		request: Request,
		{ route, params }: Found,
		token: MachineToken,
	): Promise<Response> {
		if (!route) return refuse(new Refused(404, "not_found"));
		const about = route.about?.(params);
		const context: Context = {
			actor: "anonymous",
			// Not the path itself: anyone can write anything in one.
			subject: about?.subject ?? route.path,
			org: about?.org ?? "",
		};
		const limits: Limits = route;
		const ask = {
			request,
			params,
			context,
			query: new URL(request.url).searchParams,
			body: () => body(request, limits),
			form: async () =>
				new URLSearchParams(
					await text(request, limits, FORM_LIMIT, FORM_MILLIS),
				),
		};
		try {
			if (route.caller === "public") {
				// Its own copy: no cookie, so nothing it calls can find the session,
				// and no body, which only body() and form() read, within the limits.
				const headers = new Headers(request.headers);
				headers.delete("cookie");
				headers.delete("content-length");
				headers.delete("transfer-encoding");
				const { method, signal, url } = request;
				return await route.answer({
					...ask,
					request: new Request(url, { method, headers, signal }),
				});
			}
			if (route.caller === "app") {
				const client = await machine(token);
				context.actor = `client:${client.clientId}`;
				return await route.answer({ ...ask, client });
			}
			if (request.method !== "GET") sameOrigin(request);
			if (route.caller === "browser") return await route.answer(ask);
			const who = await session(request);
			context.actor = `user:${who.sub}`;
			return await route.answer({ ...ask, who });
		} catch (error) {
			if (!(error instanceof Refused)) throw error;
			// Before it is recorded: this may fail, and then the answer is a 503.
			const answer = (await context.page?.(error)) || refuse(error);
			if (error.status === 401 || error.status === 403)
				await refused.record({
					actor: context.actor,
					kind: route.deny,
					subject: context.subject,
					reason: error.reason,
					org: context.org || undefined,
					at: route.path,
					tried: context.tried,
				});
			return answer;
		}
	}

	/** Records what Better Auth refuses at the token route, before it is answered:
	 * which client and which standard error, never the words beside it. `client` is
	 * who has shown its secret. */
	async function tokenRefused(
		answer: Response,
		client: string | undefined,
		request: Request,
		form: string,
	) {
		const said = (await answer
			.clone()
			.json()
			.catch(() => null)) as { error?: unknown } | null;
		const named =
			client ??
			apps.registeredClient(request.headers.get("authorization"), form);
		const subject = `client:${named ?? "unknown"}`;
		await refused.record({
			actor: client ? subject : "anonymous",
			kind: "token.deny",
			subject,
			reason: TOKEN_ERRORS.find((error) => error === said?.error) ?? "other",
			at: subject,
		});
	}

	/** A published document. Everyone who asks meanwhile gets the same answer, so
	 * however many ask, it is one read, and nobody has to be refused. Asked for
	 * by path alone: nothing a stranger sends can end up in it. */
	const publishing = new Map<string, Promise<[ArrayBuffer, ResponseInit]>>();
	async function published(method: string, path: string) {
		const key = `${method} ${path}`;
		let reading = publishing.get(key);
		if (!reading) {
			reading = (async (): Promise<[ArrayBuffer, ResponseInit]> => {
				const answer = await issuer.handler(
					new Request(`${origin}${path}`, { method }),
				);
				const { status, headers } = answer;
				return [await answer.arrayBuffer(), { status, headers }];
			})().finally(() => publishing.delete(key));
			publishing.set(key, reading);
		}
		return new Response(...(await reading));
	}

	const take = places();
	let stopping = false;
	let stopped: Promise<void> | undefined;
	const requests = new Set<Promise<Response>>();
	/** Finds out who asks, takes their place and answers. Until there is a place
	 * no body is read and nobody's own question reaches the database: an App must
	 * be told from a stranger while strangers hold every place of theirs. */
	async function handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const { method } = request;
		if (url.origin !== origin)
			return new Response("wrong origin", { status: 400, headers: SECURITY });
		if (url.pathname === "/health" && method === "GET")
			return json({ service: "stellarc-auth", status: "ready" });
		// One guard for every surface: an unexpected failure is a 503, never a
		// rejected promise (which the HTTP layer would answer with a bare 500).
		try {
			if (PUBLISHED.includes(url.pathname) && ["GET", "HEAD"].includes(method))
				return await published(method, url.pathname);
			const isToken =
				url.pathname === "/api/auth/oauth2/token" && method === "POST";
			const isV1 = url.pathname.startsWith("/v1/");
			const found: Found = isV1 ? find(method, url.pathname) : { params: {} };
			const forApp = found.route?.caller === "app";
			const token = forApp ? await machineToken(request) : undefined;
			const client = isToken
				? await apps.clientWithSecret(request.headers.get("authorization"))
				: token?.clientId;
			// The cookie may be of a session that has ended, so not where a body is
			// read without asking: a slow one would hold the place. Nor for what
			// another host's page loads with it, a picture or a frame.
			const { headers } = request;
			const byThem =
				headers.get("sec-fetch-site") === "same-origin" ||
				(headers.get("sec-fetch-dest") ?? "document") === "document";
			const person =
				byThem && (method === "GET" || found.route?.caller === "person")
					? await issuer.signedSession(request)
					: undefined;
			// Someone with many tabs open goes on in the strangers' places. By what is
			// asked for, not by the cookie: one of a session that has ended must
			// still find the sign-in page.
			const release = client
				? take(found.route?.share ?? "app", client)
				: (person && take("person", person)) ||
					take(
						"stranger",
						found.route?.caller === "person" ? "management" : "",
					);
			if (!release)
				// Not recorded, for want of a place, but the same 401 as always: it is
				// what tells an App to get a new token, and 429 would not.
				throw forApp && !token ? noMachine() : full();
			try {
				if (isV1) return await v1(request, found, token);
				const headers = new Headers(request.headers);
				headers.delete("content-length");
				headers.delete("transfer-encoding");
				// Better Auth reads a body without a limit, a GET's too. Only the
				// token route needs one.
				const body = isToken
					? await bytes(request, FORM_LIMIT, FORM_MILLIS)
					: undefined;
				const answer = await issuer.handler(
					new Request(request.url, {
						method,
						headers,
						body: body && new Uint8Array(body),
					}),
				);
				if (body && [400, 401, 403].includes(answer.status))
					await tokenRefused(answer, client, request, body.toString("utf8"));
				// The library answers its own failures: keys that cannot be read are
				// a 503 here as a decision's are, and its words are not the caller's.
				return answer.status >= 500
					? refuse(new Refused(503, "unavailable"))
					: answer;
			} finally {
				release();
			}
		} catch (error) {
			return refuse(
				error instanceof Refused ? error : new Refused(503, "unavailable"),
			);
		}
	}
	function handler(request: Request): Promise<Response> {
		if (stopping) return Promise.resolve(refuse(new Refused(503, "stopping")));
		const pending = handle(request);
		requests.add(pending);
		const done = () => requests.delete(pending);
		void pending.then(done, done);
		return pending;
	}

	return {
		handler,
		auth: issuer.auth,
		apps,
		refusals: refused,
		/** Runs every job once, for a host that has no timer of its own running (`jobs.ts`). */
		jobs: jobs.runOnce,
		/** Asked again, it is the same one. */
		dispose() {
			stopping = true;
			stopped ??= (async () => {
				await Promise.allSettled([...requests, jobs.stop()]);
				await refused.close();
				await close();
				await pool.end();
			})();
			return stopped;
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
	const stop = async () => {
		server.stop(true);
		// When the network to the database is silent, a statement that is under way
		// has no end, and closing waits for it, as for every request. What would have
		// ended later is cut off too.
		setTimeout(() => {
			console.error("Stopped after 15 seconds with work under way");
			app.refusals.warn();
			process.exit(1);
		}, 15_000);
		await app.dispose();
		process.exit(0);
	};
	process.on("SIGTERM", () => void stop());
	process.on("SIGINT", () => void stop());
	// Said last: whoever stops the service on this line needs the handlers in place.
	console.log(
		`stellarc-auth listening on http://${server.hostname}:${server.port} for ${configured.origin}`,
	);
}
