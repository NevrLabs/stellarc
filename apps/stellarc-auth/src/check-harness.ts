import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { Effect } from "effect";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { Pool } from "pg";
import postgres from "postgres";
import { z } from "zod";
import { authApps } from "./apps";
import { Refused, type Who } from "./area";
import { areas } from "./areas";
import { standInArgs, standInEnv } from "./breach-fixture";
import { managed, openDatabase, run, transaction } from "./db";
import { assertInstance, signingInstance } from "./instance";
import { stellarcIssuer } from "./issuer";
import { newKey } from "./keys";
import { stellarcAuthApp } from "./main";
import { migrateAuth, ownerIssuer } from "./migrate";
import { applySteps } from "./migrations";
import { loadSecrets, secretsOf } from "./secrets";

// What every `*-check.ts` here shares: the issuer, its people and clients, and
// the PASS/FAIL list. Each check runs alone, on its own empty cluster.
// Disposable PostgreSQL only. Every token is issued and verified by the local
// issuer; nothing here reaches a live IdP, a deploy or a shared credential.
export const origin = "https://auth.invalid";
export const secret =
	"issuer-check-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
export const callback = "https://gateway.test/callback";
const required = (name: string) => {
	const value = process.env[name];
	if (typeof value !== "string" || !value) throw new Error(`${name} required`);
	return value;
};
export const ownerDsn = required("SPIKE_OWNER_DSN");
export const runtimeDsn = required("SPIKE_RUNTIME_DSN");
const runtimeUrl = new URL(runtimeDsn);
export const roleName = decodeURIComponent(runtimeUrl.username);
const rolePassword = decodeURIComponent(runtimeUrl.password);
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(roleName) || !rolePassword)
	throw new Error("SPIKE_RUNTIME_DSN must name a role and a password");
export const owner = postgres(ownerDsn, { max: 2, onnotice: () => {} });
export const runtime = postgres(runtimeDsn, { max: 2, onnotice: () => {} });
/** The same two roles, as the issuer's own code connects. */
const ownerDb = await openDatabase(ownerDsn, { maxConnections: 2 });
const runtimeDb = await openDatabase(runtimeDsn, { maxConnections: 2 });
export const ownerSql = ownerDb.sql;
export const runtimeSql = runtimeDb.sql;
/** The instance secret of a migrated database, as the issuer has it. */
export const secrets = () => loadSecrets(ownerSql, secret);
export const ownerPool = new Pool({ connectionString: ownerDsn, max: 2 });

export type Client = {
	app: string;
	audience: string;
	client_id: string;
	client_secret: string;
	instance: string;
};
export type Issuer = ReturnType<typeof stellarcIssuer>;
export type App = Awaited<ReturnType<typeof stellarcAuthApp>>;
let started: App | undefined;
export const live = () => {
	if (!started) throw new Error("issuer not started");
	return started;
};
/** Asks another issuer from now on; the one before, which the caller puts back or
 * stops. */
export const askInstead = (app: App) => {
	const before = live();
	started = app;
	return before;
};

// Test-only session creation through the Better Auth internal adapter, as a
// server-only endpoint: it is never registered on the HTTP router.
export const fixture = {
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
export const env = {
	STELLARC_AUTH_ORIGIN: origin,
	STELLARC_AUTH_SECRET: secret,
	STELLARC_AUTH_DATABASE_URL: runtimeDsn,
};
export const build = () => stellarcAuthApp(env, { plugins: [fixture] });

/** What must never be in an audit row, by what it is: every address, name and
 * credential that a request or an answer of `call` held, and what the database
 * keeps of them. */
type Kept =
	| "email"
	| "name"
	| "password"
	| "secret"
	| "token"
	| "cookie"
	| "key"
	| "code"
	| "reason";
export const handedOut = new Map<string, Kept>();
/** Shorter ones are nobody's credential, and are found in anything. */
const handOut = (kind: Kept, value: unknown) => {
	if (typeof value !== "string" || !value) return;
	if (kind !== "name" && value.length < 8) return;
	handedOut.set(value, kind);
	if (kind === "email") handedOut.set(value.toLowerCase(), kind);
};
/** The fields of a form, an answer or a JSON body that hold one. */
const FIELDS: Record<string, Kept> = {
	email: "email",
	password: "password",
	confirm: "password",
	current: "password",
	client_secret: "secret",
	access_token: "token",
	id_token: "token",
	token: "token",
	session: "key",
	code: "code",
	code_verifier: "code",
	// What somebody typed; an answer has no such field.
	reason: "reason",
};
const handOutFields = (fields: Iterable<[string, unknown]>) => {
	for (const [field, value] of fields) {
		if (Object.hasOwn(FIELDS, field)) handOut(FIELDS[field], value);
		// An invitation's, which is told there alone.
		if (field === "link")
			handOut("token", new URL(String(value)).searchParams.get("token"));
	}
};
/** A cookie's value, and what its signature is of. */
const handOutCookies = (cookies: string[]) => {
	for (const cookie of cookies) {
		const value = cookie.split(";")[0].replace(/^[^=]*=/, "");
		handOut("cookie", value);
		handOut("cookie", decodeURIComponent(value).split(".")[0]);
	}
};

type Call = { body?: unknown; headers?: Record<string, string> };
export async function call(method: string, path: string, init: Call = {}) {
	const headers = new Headers(init.headers);
	// A browser says where a request comes from; a case about that sets it.
	if (!headers.has("authorization") && !headers.has("sec-fetch-site"))
		headers.set("sec-fetch-site", "same-origin");
	let body: string | undefined;
	if (typeof init.body === "string") body = init.body;
	else if (init.body !== undefined) {
		headers.set("content-type", "application/json");
		body = JSON.stringify(init.body);
		handOutFields(Object.entries(init.body ?? {}));
	}
	if (headers.get("content-type")?.includes("form"))
		handOutFields(new URLSearchParams(body));
	const [scheme, credential] = (headers.get("authorization") ?? "").split(" ");
	if (scheme === "Bearer") handOut("token", credential);
	if (scheme === "Basic")
		handOut(
			"secret",
			Buffer.from(credential ?? "", "base64")
				.toString()
				.split(":")[1],
		);
	const answer = await live().handler(
		new Request(`${origin}${path}`, { method, headers, body }),
	);
	handOutCookies(answer.headers.getSetCookie());
	const to = answer.headers.get("location");
	if (to) handOutFields(new URL(to, origin).searchParams);
	if (answer.headers.get("content-type")?.includes("json"))
		handOutFields(
			Object.entries(
				((await answer
					.clone()
					.json()
					.catch(() => null)) as object | null) ?? {},
			),
		);
	return answer;
}
export const json = async (r: Response) =>
	(await r.json()) as Record<string, unknown>;
/** What a wrong reply says is wrong. Never the reply: it can hold a token. */
const wrong = (raw: string) => {
	try {
		return String(JSON.parse(raw).error);
	} catch {
		return "no JSON";
	}
};
/** Status first; the body is read only to explain a wrong one. */
export async function expect(r: Response, status: number) {
	if (r.status !== status)
		throw new assert.AssertionError({
			message: `${r.status} (expected ${status}) ${wrong(await r.text())}`,
			expected: status,
			actual: r.status,
		});
	return r;
}
/** Collected cases: one run reports every failing case, and the list is
 *  asserted empty after them. A hang ends the file instead: what it left
 *  running would spoil the cases after it. */
export const failures: string[] = [];
let passed = 0;
export function pass(name: string) {
	passed++;
	console.log(`PASS ${name}`);
}
export async function scenario(
	name: string,
	run: () => Promise<void>,
	ms = 8_000,
) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const inTime = await Promise.race([
			run().then(() => true),
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), ms);
			}),
		]);
		if (!inTime) {
			console.log(`FAIL ${name}: timed out after ${ms} ms`);
			await printWaiting();
			process.exit(1);
		}
		pass(name);
	} catch (error) {
		failures.push(name);
		console.log(
			`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		clearTimeout(timer);
	}
}

/** A check file is one call of this. Its exit status is a failure until the
 * end, so a check that stops early, or never runs a case, fails too. */
process.exitCode = 1;
/** Kinds that only a check writes. Every other one is in an area's `events`. */
export const fixtureKinds = new Set<string>();
/** A name counts as a word only: three letters are in many an id. */
const holds = (text: string, value: string, what: Kept) => {
	if (what !== "name") return text.includes(value);
	const inWord = (c?: string) => !!c && /[A-Za-z0-9]/.test(c);
	for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1))
		if (!inWord(text[at - 1]) && !inWord(text[at + value.length])) return true;
	return false;
};
/** What an audit row is about: ids, or the path of a refused request. */
const SUBJECT =
	/^(anonymous|platform|email:(invalid|erased|[0-9a-f]{32})|(user|client|agent|service|directory|app|org|role|connection|system):[^\s@]+)$/;
/** All that is wrong with the audit rows, without the values. Runs after every
 * check. */
export async function auditFaults(db = owner) {
	const faults: string[] = [];
	const declared = new Set([
		...areas.flatMap((area) => Object.keys(area.events ?? {})),
		...fixtureKinds,
	]);
	for (const row of await db`SELECT name, email FROM "user"`) {
		handOut("name", row.name);
		handOut("email", row.email);
	}
	// Not a name that is also somebody's id, which may be there.
	for (const row of await db`
		SELECT name FROM auth_agent WHERE name NOT IN (SELECT id FROM "user")`)
		handOut("name", row.name);
	for (const row of await db`SELECT name FROM auth_role WHERE name <> role`)
		handOut("name", row.name);
	for (const row of await db`SELECT name FROM auth_app WHERE name <> app`)
		handOut("name", row.name);
	for (const row of await db`
		SELECT name FROM organization WHERE name NOT IN (SELECT id FROM organization)`)
		handOut("name", row.name);
	for (const row of await db`SELECT password AS hash FROM account`)
		handOut("password", row.hash);
	for (const row of await db`SELECT token FROM session`)
		handOut("cookie", row.token);
	for (const row of await db`SELECT token_hash AS hash FROM auth_password_token`)
		handOut("token", row.hash);
	for (const row of await db`SELECT "clientSecret" AS hash FROM "oauthClient"`)
		handOut("secret", row.hash);
	for (const row of await db`SELECT key_hash AS hash FROM auth_app_session`)
		handOut("key", row.hash);
	handOut("secret", secret);
	for (const row of await db`SELECT wrapped, slot FROM auth_secret`)
		handOut("secret", row.wrapped);
	for (const row of await db`SELECT "privateKey" AS key FROM jwks`)
		handOut("secret", row.key);
	if (db === owner)
		for (const { value } of (await secrets()).library.secrets)
			handOut("secret", value);
	for (const { id, kind, actor, subject, detail } of await db`
		SELECT id, kind, actor, subject, detail FROM auth_audit ORDER BY id`) {
		const row = `${kind} (${id})`;
		if (!declared.has(kind)) faults.push(`${row}: no area names this kind`);
		if (
			!SUBJECT.test(subject) &&
			!(kind.endsWith(".deny") && subject.startsWith("/v1/"))
		)
			faults.push(`${row}: a malformed subject`);
		// As written: JSON would escape some of it.
		const texts: string[] = [actor, subject];
		JSON.stringify(detail, (key, value) => {
			texts.push(key, String(value));
			return value;
		});
		for (const [value, what] of handedOut)
			if (texts.some((text) => holds(text, value, what)))
				faults.push(`${row}: holds a ${what}`);
	}
	// It comes last in its transaction. PostgreSQL numbers a transaction's
	// statements, and a row keeps the number of the one that wrote it. A step may
	// rewrite old audit rows before it is itself written down, and before the
	// installation gets its id and secret. So one of those written after that migration's own row is
	// not seen here; nothing else runs beside it. `auth_audit_private` is written by the
	// audit row's own trigger.
	for (const { name } of await db`
		SELECT oid::regclass::text AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
			AND relname NOT IN ('auth_audit', 'auth_audit_head', 'auth_audit_private', 'auth_migration') ORDER BY 1`)
		for (const { kind } of await db`
			SELECT DISTINCT a.kind FROM auth_audit a JOIN ${db.unsafe(name)} t ON t.xmin = a.xmin
			WHERE t.cmin::text::bigint > a.cmin::text::bigint
				AND (${name} <> 'auth_instance' OR a.kind LIKE 'instance.%')
				AND (${name} <> 'auth_secret' OR a.kind LIKE 'secret.%')`)
			faults.push(`${kind}: ${name} is written after it`);
	return faults;
}
export async function check(run: () => Promise<void>) {
	try {
		await run();
		assert.deepEqual(failures, [], "failed cases");
		assert.ok(passed > 0, "a check has cases");
		// First, so that the counts it writes are looked at too.
		await started?.dispose();
		started = undefined;
		assert.deepEqual(await auditFaults(), [], "the audit trail");
	} finally {
		await started?.dispose();
		await owner.end();
		await runtime.end();
		await ownerDb.close();
		await runtimeDb.close();
		await ownerPool.end();
	}
	process.exitCode = 0;
}

export async function cookie(userId: string) {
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
	handOutCookies(r.headers.getSetCookie());
	const value = r.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	assert.ok(value.includes("session_token="), "fixture session cookie");
	return value;
}
/** Someone with a browser session, as the store takes them: one they have, or a
 * new one. */
export async function who(sub: string): Promise<Who> {
	const held = () =>
		owner`SELECT id FROM session WHERE "userId"=${sub} AND "expiresAt">now() LIMIT 1`;
	let [session] = await held();
	if (!session) {
		await cookie(sub);
		[session] = await held();
	}
	return { sub, sid: session.id };
}
// Bootstrap identity rows are written through the owner role's adapter.
export async function create(
	issuer: Issuer,
	model: "user" | "organization" | "member",
	data: Record<string, unknown>,
) {
	if (model === "user") {
		handOut("name", data.name);
		handOut("email", data.email);
	}
	// forceAllowId: the adapter otherwise generates its own id and drops ours.
	await (await issuer.auth.$context).adapter.create({
		model,
		data,
		forceAllowId: true,
	});
}
export const basic = (client: Client) =>
	`Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`;
export const form = (params: Record<string, string>) =>
	new URLSearchParams(params).toString();
export async function token(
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
	assert.equal(
		r.status,
		status,
		`${r.status} (expected ${status}) ${wrong(raw)}`,
	);
	return JSON.parse(raw) as Record<string, unknown>;
}
export async function machine(client: Client) {
	const t = await token(client, {
		grant_type: "client_credentials",
		resource: client.audience,
		scope: "apps:register",
	});
	assert.equal(typeof t.access_token, "string");
	return t.access_token as string;
}
export const decision = (caller: string, bearer: string, org: string) =>
	call("POST", "/v1/decisions/authorization", {
		headers: { authorization: `Bearer ${caller}` },
		body: { token: bearer, org },
	});
export const manifest = (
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
/** The list an app has, as the app reads it. */
export const readManifest = (bearer: string, app: string) =>
	call("GET", `/v1/apps/${app}/manifest`, {
		headers: { authorization: `Bearer ${bearer}` },
	});
/** The app sends another list, made for the version it has now. */
export async function relist(
	bearer: string,
	app: string,
	permissions: string[],
) {
	const { etag } = await json(
		await expect(await readManifest(bearer, app), 200),
	);
	return manifest(bearer, app, { permissions }, String(etag));
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
export const claims = (bearer: string, audience?: string) => {
	if (!jwks) throw new Error("issuer not started");
	return jwtVerify(bearer, jwks, {
		issuer: origin,
		algorithms: ["EdDSA"],
		clockTolerance: 0,
		...(audience ? { audience } : {}),
	}).then((v) => v.payload);
};

export async function authorize(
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
		// An app on another site sends the browser here.
		headers: {
			cookie: session,
			"sec-fetch-site": "cross-site",
			"sec-fetch-mode": "navigate",
			"sec-fetch-dest": "document",
		},
	});
	await expect(r, 302);
	const location = r.headers.get("location");
	assert.ok(location, "authorize must redirect");
	return { verifier, nonce, target: new URL(location, origin) };
}
export async function code(client: Client, session: string, resource?: string) {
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
export const exchange = (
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
export const as = (headers: Record<string, string>) => ({ origin, ...headers });
export const provision = (body: unknown, headers: Record<string, string>) =>
	call("POST", "/v1/apps", { headers, body });
/** Names that nobody can read, or that show as something else. */
export const badNames: readonly unknown[] = [
	"",
	" ",
	" x",
	"x ",
	"x\u00a0",
	"a\nb",
	"a\0b",
	"a\u0085b",
	"a\u2028b",
	"crew\u200b",
	"\u202ewerc",
	"a\u2066b",
	"a\u061cb",
	"\u3164",
	"crew\u034f",
	"\u200d",
	"\ufe0f \u200c",
	"\ud83d",
	"n".repeat(65),
	null,
	7,
	["x"],
];
export const rows = async (
	query: PromiseLike<readonly Record<string, unknown>[]>,
) => Number((await query)[0]?.n);
export const sqlState = (run: () => PromiseLike<unknown>) =>
	Promise.resolve()
		.then(run)
		.then(
			() => "allowed",
			(e: { code?: string }) => e?.code ?? String(e),
		);
export const rootEmail = "root@identity.invalid";
export const rootPassword = randomBytes(18).toString("base64url");
export const signIn = (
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
/** The session's cookie of somebody who signs in for `client` with their password. */
export async function passwordCookie(
	client: Client,
	email: string,
	password: string,
) {
	const { target } = await authorize(client, "");
	const answer = await expect(
		await signIn({
			email,
			password,
			oauth_query: target.search.slice(1),
		}),
		303,
	);
	return answer.headers
		.getSetCookie()
		.map((line) => line.split(";")[0])
		.join("; ");
}
/** Another database of this cluster, as a connection string. */
export const inDatabase = (dsn: string, name: string) => {
	const url = new URL(dsn);
	url.pathname = `/${name}`;
	return url.toString();
};
/** Runs one of the owner's commands as it is run by hand, with these settings alone. */
export async function ownerCommand(
	file: string,
	args: string[],
	env: Record<string, string>,
	stdin = "",
) {
	const child = Bun.spawn(
		// Nobody here asks the real list of stolen passwords.
		[
			process.execPath,
			"--no-env-file",
			...standInArgs,
			`${import.meta.dir}/${file}`,
			...args,
		],
		{
			env: { ...standInEnv, ...env },
			stdin: new Blob([stdin]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [code, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, out, err };
}
export const why = async (r: Response, status: number) =>
	(await json(await expect(r, status))).error;
export const userToken = async (client: Client, session: string) =>
	String((await exchange(client, await code(client, session))).access_token);
/** The issuer's own signature over a real token's claims, changed. */
export const mint = async (bearer: string, edit: Record<string, unknown>) => {
	const { token } = await (
		live().auth.api as unknown as {
			signJWT(args: {
				body: { payload: Record<string, unknown> };
				headers: Headers;
			}): Promise<{ token: string }>;
		}
	).signJWT({
		body: { payload: { ...(await claims(bearer)), ...edit } },
		headers: new Headers(),
	});
	handOut("token", token);
	return token;
};
/** Until this many statements wait for a lock. Bounded by the issuer's
 * own two-second lock timeout. Not joined to pg_stat_activity: a
 * transaction sees that as at its first read, without newer
 * connections. */
export const queued = async (tx: postgres.TransactionSql, count: number) => {
	let n = 0;
	for (let i = 0; i < 100 && n < count; i++) {
		if (i) await Bun.sleep(5);
		const [row] =
			await tx`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
		n = Number(row?.n);
	}
	assert.equal(n, count, "statements waiting for a lock");
};
export const signedIn = async (session: string) =>
	(await json(
		await expect(
			await call("GET", "/api/auth/get-session", {
				headers: { cookie: session },
			}),
			200,
		),
	).catch(() => null)) !== null;
/** Runtime-role backends of this database waiting on a lock: at least `n`, or
 * how many there were when `stop` said so or the time was up. */
export const lockWaiters = async (n: number, stop = () => false) => {
	let seen = 0;
	for (let i = 0; i < 50 && seen < n && !stop(); i++) {
		seen = await rows(owner`
			SELECT count(*)::int AS n FROM pg_stat_activity
			WHERE usename=${roleName} AND datname=current_database()
				AND cardinality(pg_blocking_pids(pid)) > 0`);
		if (seen < n) await Bun.sleep(25);
	}
	return seen;
};
type Hold = (tx: postgres.TransactionSql) => PromiseLike<unknown>;
/** Runs the calls while the owner connection holds `lock`: each starts once
 * the one before it waits, and all go on when `change` is done and the lock is
 * released. Never returns or throws while a call still runs. */
async function whileHeld<T>(
	lock: Hold,
	calls: (() => PromiseLike<T>)[],
	change: Hold = async () => {},
): Promise<T[]> {
	const running: Promise<T>[] = [];
	const early: string[] = [];
	const allWait = async () => {
		const n = await lockWaiters(running.length, () => early.length > 0);
		if (early.length)
			throw new Error(`finished before the release: ${early.join(", ")}`);
		if (n !== running.length)
			throw new Error(`${n} of ${running.length} calls wait for a lock`);
	};
	try {
		await owner.begin(async (tx) => {
			await lock(tx);
			for (const call of calls) {
				const n = running.push(Promise.resolve().then(call));
				// Only the status: an answer can hold a secret.
				running[n - 1].then(
					(r) =>
						early.push(
							`call ${n}: ${r instanceof Response ? r.status : "done"}`,
						),
					(e) => early.push(`call ${n}: ${e?.code ?? e}`),
				);
				await allWait();
			}
			await change(tx);
			await allWait();
		});
	} finally {
		await Promise.allSettled(running);
	}
	return Promise.all(running);
}
/** Two or three changes at the same moment; their answers, in order. Writes to
 * `table` wait until every call has done its checks, so without a lock of
 * their own all of them pass. Every audited change writes `auth_audit` last:
 * hold that. For a write by Better Auth, hold its own table (`session`). Fails
 * if a call never waits. A refusal (401 or 403) is recorded there too, so it
 * waits even if it came too early: check its `error`, not only the status. At
 * most three calls, because the issuer has four connections and recording a
 * refusal takes one; two when people make them, because no more are `managed` at
 * once. */
export async function overlap<T>(
	table: string,
	calls: (() => PromiseLike<T>)[],
) {
	assert.ok(calls.length === 2 || calls.length === 3, "two or three calls");
	return whileHeld(
		(tx) => tx`LOCK TABLE ${tx(table)} IN SHARE ROW EXCLUSIVE MODE`,
		calls,
	);
}
/** One call whose right is taken away while it waits for `lock`; its answer.
 * `change` is committed before the call goes on: with the lock if it uses the
 * `tx` it is given (it must for a row that is locked), or by itself. */
export async function during<T>(
	lock: Hold,
	call: () => PromiseLike<T>,
	change: Hold,
) {
	const [answer] = await whileHeld(lock, [call], change);
	return answer;
}
/** Runs `work` while both turns of `managed` are taken, on connections that are
 * not the issuer's. */
export async function withoutTurns<T>(work: () => Promise<T>): Promise<T> {
	const gate = Promise.withResolvers<void>();
	const taken = [0, 1].map(() => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const over = managed(
			runtimeSql,
			Effect.promise(() => {
				resolve();
				return gate.promise;
			}),
		);
		return { promise, over };
	});
	try {
		await Promise.all(
			taken.map(({ promise, over }) => Promise.race([promise, over])),
		);
		return await work();
	} finally {
		gate.resolve();
		await Promise.all(taken.map(({ over }) => over));
	}
}
/** What `lockOrg` takes, for `during`: whoever changes the org waits. The
 * platform org's is also what every change by a platform owner waits for. */
export const orgLock =
	(org: string): Hold =>
	(tx) =>
		tx`SELECT pg_advisory_xact_lock(hashtextextended(${`stellarc-auth:org:${org}`}, 0))`;
/** All that is in the database, but for who is signed in, the tries of a password and the
 * audit trail: to say that nothing was changed. */
export async function everything() {
	const found: Record<string, unknown> = {};
	for (const { name } of await owner`
		SELECT oid::regclass::text AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
			AND relname NOT IN ('session', 'auth_signin_throttle', 'auth_audit', 'auth_audit_head') ORDER BY 1`)
		found[name] = (
			await owner`SELECT to_jsonb(t) AS row FROM ${owner.unsafe(name)} t ORDER BY 1`
		).map(({ row }) => row);
	return found;
}
/** Tries every way in which someone can lose the right to a change while it waits
 * for the org's lock, and gives it back after each. `attempt` is told what goes
 * wrong, and the reason that it has to be refused with. */
export async function losing(
	userId: string,
	org: string,
	/** What somebody who is no more than a member is told; and who is none. */
	reasons: { demoted?: string; removed: string },
	attempt: (how: string, error: string, lose: Hold) => Promise<void>,
) {
	// As text: a JavaScript date would round its time.
	const [{ member }] = await owner`
		SELECT to_jsonb(m)::text AS member FROM member m WHERE "userId"=${userId} AND "organizationId"=${org}`;
	const { id } = JSON.parse(member);
	const [{ banned }] =
		await owner`SELECT banned FROM "user" WHERE id=${userId}`;
	const ways: [string, string | undefined, Hold][] = [
		[
			"demoted",
			reasons.demoted,
			() => owner`UPDATE member SET role='member' WHERE id=${id}`,
		],
		[
			"removed",
			reasons.removed,
			() => owner`DELETE FROM member WHERE id=${id}`,
		],
		[
			"banned",
			"user_banned",
			() => owner`UPDATE "user" SET banned=true WHERE id=${userId}`,
		],
		[
			"signed out",
			"sign_in_required",
			() => owner`DELETE FROM session WHERE "userId"=${userId}`,
		],
		[
			"out of time",
			"sign_in_required",
			() =>
				owner`UPDATE session SET "expiresAt"=now() WHERE "userId"=${userId}`,
		],
	];
	for (const [how, error, lose] of ways) {
		if (!error) continue;
		try {
			await attempt(how, error, lose);
		} finally {
			await owner`
				INSERT INTO member SELECT * FROM jsonb_populate_record(null::member, ${member}::text::jsonb)
				ON CONFLICT (id) DO UPDATE SET role=excluded.role`;
			await owner`UPDATE "user" SET banned=${banned} WHERE id=${userId}`;
		}
	}
}
/** The minute is over in which the same refusal is only counted: the counts are
 * written, and the next one of each kind is written again. */
export const minuteLater = () =>
	live().refusals.sweep(performance.now() + 61_000);
/** How many refusals the trail has with this in their rows, counted ones too. */
export const denials = async (where: postgres.PendingQuery<postgres.Row[]>) => {
	await minuteLater();
	return rows(owner`
		SELECT coalesce(sum(coalesce((detail->>'repeated')::int, 1)), 0)::int AS n FROM auth_audit
		WHERE kind LIKE '%.deny' AND ${where}`);
};
/** Who waits for whom, in any database of the cluster (some cases make their
 * own), for a case that hangs. On a connection of its own: the others may be
 * what hangs. PostgreSQL keeps `$1` in a statement's text, never
 * its value. */
async function printWaiting() {
	const sql = postgres(ownerDsn, {
		max: 1,
		connect_timeout: 2,
		connection: { statement_timeout: 2000 },
	});
	try {
		const waiting = await sql`
			SELECT w.pid, w.query, b.pid AS by, b.state, b.query AS holder
			FROM pg_stat_activity w CROSS JOIN unnest(pg_blocking_pids(w.pid)) AS p(pid)
				LEFT JOIN pg_stat_activity b ON b.pid = p.pid
			ORDER BY w.pid, b.pid`;
		const line = (text: unknown) => String(text).replace(/\s+/g, " ").trim();
		for (const w of waiting)
			console.log(
				`  ${w.pid} waits: ${line(w.query)}\n    for ${w.by} (${w.state}): ${line(w.holder)}`,
			);
		if (!waiting.length) console.log("  no statement waits for a lock");
	} catch (error) {
		console.log(`  what waits is unknown: ${error}`);
	}
}
export const aliceRole = (role: string) =>
	owner`UPDATE member SET role=${role} WHERE "userId"='alice' AND "organizationId"='acme'`;

/** The runtime role, with no grant yet, or another one with its password. */
export const createRuntimeRole = (name = roleName) =>
	owner.unsafe(
		`CREATE ROLE "${name}" LOGIN PASSWORD '${rolePassword.replaceAll("'", "''")}'`,
	);
export const migrate = () =>
	migrateAuth({
		origin,
		secret,
		database: ownerPool,
		sql: ownerSql,
		runtimeRole: roleName,
	});

/** Only the steps up to and including this one, with no key and no grant: rows
 * can go in before a later step, which `migrate()` then runs. */
export const migrateTo = (step: string) =>
	transaction(ownerSql, applySteps(ownerSql, step));

/** A signing key as the service made it before the step `instance-secret`: with the
 * outer secret, which is that step's first inner one. A database with a client and
 * no key cannot be checked at an update, and is refused. */
export const aKeyFromBefore = async () => {
	const key = await newKey(
		ownerIssuer({
			origin,
			secrets: secretsOf([{ version: 1, value: secret }]),
			database: memoryAdapter({ jwks: [] }),
		}),
	);
	await owner`
		INSERT INTO jwks(id, "publicKey", "privateKey", alg, crv, "createdAt")
		VALUES (${key.id}, ${key.publicKey}, ${key.privateKey}, ${key.alg ?? null}, ${key.crv ?? null}, now() - interval '1 day')`;
	return key;
};

/** On a migrated database: people, orgs, the platform pin and a running
 * issuer. `bob` belongs to the platform org without owning it; `alice` is an
 * engineer in `acme`. */
export async function seed() {
	const bootstrap: Issuer = stellarcIssuer({
		origin,
		secrets: await secrets(),
		database: ownerPool,
		resources: [],
		isPlatformOwner: async () => false,
		effectivePermissions: async () => [],
		instance: {
			id: await run(assertInstance(ownerSql, origin)),
			current: () => signingInstance(ownerPool),
		},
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
	const ownerApps = authApps(ownerSql, {
		issuerOrigin: origin,
		hashSecret: async (v) => (await secrets()).hashClientSecret(v),
	});
	await ownerApps.pinPlatformOrg("platform-org");
	started = await build();
	jwks = createRemoteJWKSet(new URL("/api/auth/jwks", origin), {
		[customFetch]: (input, init) => live().handler(new Request(input, init)),
	});
	return { apps: live().apps, bootstrap, ownerApps };
}

/** A running issuer on an empty database. */
export async function start() {
	await createRuntimeRole();
	await migrate();
	return seed();
}

/** `gateway` with its catalog, and `console`, an app without a callback. */
export async function withGateway() {
	const ownerCookie = await cookie("owner-user");
	const made = async (body: unknown) =>
		(await (
			await expect(await provision(body, as({ cookie: ownerCookie })), 201)
		).json()) as Client;
	const gateway = await made({
		app: "gateway",
		audience: "https://gateway.test",
		redirects: [callback],
	});
	const consoleApp = await made({
		app: "console",
		audience: "https://console.test",
	});
	const gatewayToken = await machine(gateway);
	await expect(
		await manifest(
			gatewayToken,
			"gateway",
			{ permissions: ["gateway:llm:stream", "gateway:mcp:status"] },
			'"0"',
		),
		200,
	);
	return { ownerCookie, gateway, gatewayToken, consoleApp };
}

/** What an org may be granted from now on, whatever it was before. */
export const setCeiling = async (
	actor: string,
	org: string,
	body: Record<string, unknown>,
) => live().apps.setCeiling(await who(actor), org, body, { match: "*" });

/** What a role grants from now on, whether the org had it or not. */
export async function setRoleGrants(
	actor: string,
	org: string,
	role: string,
	permissions: unknown,
) {
	const by = await who(actor);
	const set = (sent: { match: string } | { noneMatch: string }) =>
		live().apps.setRole(by, org, role, { permissions }, sent);
	try {
		return await set({ match: "*" });
	} catch (error) {
		if (error instanceof Refused && error.reason === "unknown_role")
			return set({ noneMatch: "*" });
		throw error;
	}
}

/** `alice` may do one thing through `gateway`: her role grants more than the
 * ceiling lets through. */
export async function grantAlice() {
	await setRoleGrants("owner-user", "acme", "engineer", [
		"gateway:llm:stream",
		"gateway:mcp:status",
	]);
	await setRoleGrants("owner-user", "acme", "viewer", ["gateway:llm:stream"]);
	await setCeiling("owner-user", "acme", {
		permissions: ["gateway:llm:stream"],
	});
}

/** A second org for `alice`, with a role grant and no ceiling. */
export async function joinBeta(bootstrap: Issuer) {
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
	await setRoleGrants("owner-user", "beta", "engineer", ["gateway:llm:stream"]);
}

/** `kernel`, an app with app sessions off, and its settings; `sam`, who may
 * read through it in `harbor`; `kim`, who has a password. */
export async function withKernel(bootstrap: Issuer) {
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
	await setCeiling("owner-user", "harbor", { permissions: [read] });
	await setRoleGrants("owner-user", "harbor", "crew", [read]);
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
	return { owner1, kernel, read, patch, appSettings };
}
