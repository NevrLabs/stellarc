import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { Pool } from "pg";
import postgres from "postgres";
import { z } from "zod";
import { authApps } from "./apps";
import { openDatabase, transaction } from "./db";
import { hashClientSecret, stellarcIssuer } from "./issuer";
import { stellarcAuthApp } from "./main";
import { migrateAuth } from "./migrate";
import { applySteps } from "./migrations";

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
export const ownerPool = new Pool({ connectionString: ownerDsn, max: 2 });

export type Client = {
	app: string;
	audience: string;
	client_id: string;
	client_secret: string;
};
export type Issuer = ReturnType<typeof stellarcIssuer>;
export type App = Awaited<ReturnType<typeof stellarcAuthApp>>;
let started: App | undefined;
export const live = () => {
	if (!started) throw new Error("issuer not started");
	return started;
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
	}
	return live().handler(
		new Request(`${origin}${path}`, { method, headers, body }),
	);
}
export const json = async (r: Response) =>
	(await r.json()) as Record<string, unknown>;
/** Status first; the body is read only to explain a wrong one. */
export async function expect(r: Response, status: number) {
	if (r.status !== status)
		throw new assert.AssertionError({
			message: `${r.status} (expected ${status}) ${await r.text()}`,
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
export async function check(run: () => Promise<void>) {
	try {
		await run();
		assert.deepEqual(failures, [], "failed cases");
		assert.ok(passed > 0, "a check has cases");
		const audit = JSON.stringify(
			await owner`SELECT actor, subject, detail FROM auth_audit`,
		);
		assert.ok(
			!issued.some((secret) => audit.includes(secret)),
			"no credential in the audit trail",
		);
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
	const value = r.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	assert.ok(value.includes("session_token="), "fixture session cookie");
	return value;
}
// Bootstrap identity rows are written through the owner role's adapter.
export async function create(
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
export const basic = (client: Client) =>
	`Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`;
export const form = (params: Record<string, string>) =>
	new URLSearchParams(params).toString();
/** Every credential handed out: none may reach the audit trail. */
const issued: string[] = [];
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
	assert.equal(r.status, status, raw);
	const answer = JSON.parse(raw) as Record<string, unknown>;
	if (answer.access_token) issued.push(String(answer.access_token));
	return answer;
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
export const provision = async (
	body: unknown,
	headers: Record<string, string>,
) => {
	const r = await call("POST", "/v1/apps", { headers, body });
	if (r.status === 201)
		issued.push(((await r.clone().json()) as Client).client_secret);
	return r;
};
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
export const why = async (r: Response, status: number) =>
	(await json(await expect(r, status))).error;
export const userToken = async (client: Client, session: string) =>
	String((await exchange(client, await code(client, session))).access_token);
/** The issuer's own signature over a real token's claims, changed. */
export const mint = async (bearer: string, edit: Record<string, unknown>) =>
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
 * refusal takes one. */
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

/** The runtime role, with no grant yet. */
export const createRuntimeRole = () =>
	owner.unsafe(
		`CREATE ROLE "${roleName}" LOGIN PASSWORD '${rolePassword.replaceAll("'", "''")}'`,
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

/** On a migrated database: people, orgs, the platform pin and a running
 * issuer. `bob` belongs to the platform org without owning it; `alice` is an
 * engineer in `acme`. */
export async function seed() {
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
	const ownerApps = authApps(ownerSql, {
		issuerOrigin: origin,
		hashSecret: (v) => Promise.resolve(hashClientSecret(secret, v)),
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

/** `alice` may do one thing through `gateway`: her role grants more than the
 * ceiling and the catalog let through. */
export async function grantAlice(apps: App["apps"]) {
	await apps.setRoleGrants("owner-user", "acme", "engineer", [
		"gateway:llm:stream",
		"gateway:mcp:status",
		"gateway:unregistered:thing",
	]);
	await apps.setRoleGrants("owner-user", "acme", "viewer", [
		"gateway:llm:stream",
	]);
	await apps.setCeiling("owner-user", "acme", ["gateway:llm:stream"]);
}

/** A second org for `alice`, with a role grant and no ceiling. */
export async function joinBeta(bootstrap: Issuer, apps: App["apps"]) {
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
}

/** `kernel`, an app with app sessions off, and its settings; `sam`, who may
 * read through it in `harbor`; `kim`, who has a password. */
export async function withKernel(bootstrap: Issuer, apps: App["apps"]) {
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
