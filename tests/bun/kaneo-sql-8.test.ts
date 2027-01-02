import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import nodemailer from "nodemailer";
import { disposablePostgres } from "../helpers/postgres";

/**
 * Signing in, through every Better Auth route the app uses: status, body,
 * cookies and stored rows. The snapshots were recorded from Better Auth's
 * Drizzle adapter; its own PostgreSQL adapter (ADR 0022) has to answer and
 * store the same.
 *
 * The process and the database are both outside UTC, and not in the same zone:
 * Kaneo stores UTC in `timestamp` columns, so a time that is hours away shows
 * up in a snapshot as `<+7h>`.
 */
const L = "../../packages/kaneo-legacy/src";
const ORIGIN = "http://localhost:5273";
const AT = "2020-01-02 03:04:05.678";
const resources: Array<() => Promise<unknown> | unknown> = [];
let pg: Awaited<ReturnType<typeof disposablePostgres>>["sql"];

const sha = (key: string) =>
	createHash("sha256").update(key).digest("base64url");
const load = (path: string) => import(`${L}/${path}`);
type Auth = {
	handler: (request: Request) => Promise<Response>;
	options: { hooks: { after: (context: object) => Promise<unknown> } };
};
/** Read with the settings of this file; `closed` lets nobody register. */
let api: (path: string, init?: RequestInit, env?: object) => Promise<Response>;
let open: Auth;
let closed: Auth;
let noPasswords: Auth;

/** Sets variables and puts back what was there. */
const env = (values: Record<string, string | undefined>) => {
	const before = Object.fromEntries(
		Object.keys(values).map((name) => [name, process.env[name]]),
	);
	const set = (all: Record<string, string | undefined>) => {
		for (const [name, value] of Object.entries(all))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	};
	set(values);
	return () => set(before);
};

/** `hours` from now, as the UTC text that Kaneo stores. */
const inHours = (hours: number) =>
	new Date(Date.now() + hours * 3_600_000).toISOString().replace("Z", "");

// ---- What is said, without what differs from run to run. ----

const lines: string[] = [];
const names = new Map<string, string>();
/** The transcript is recorded in the order the requests were made. */
let turn = Promise.resolve();
const called = (value: string, kind: string) => {
	if (!names.has(value)) names.set(value, `<${kind} ${names.size + 1}>`);
	return names.get(value) as string;
};
const when = (text: string) => {
	const time = Date.parse(text.replace(" ", "T").replace(/Z?$/, "Z"));
	const minutes = Math.round((time - Date.now()) / 60_000);
	if (Math.abs(minutes) > 400 * 24 * 60) return text;
	if (Math.abs(minutes) <= 1) return "<now>";
	const hours = Math.round(minutes / 60);
	const about = Math.abs(minutes) < 90 ? `${minutes}m` : `${hours}h`;
	return `<${minutes > 0 ? "+" : ""}${about}>`;
};
const plain = (text: string) =>
	text
		.replace(/\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}/g, "<bcrypt>")
		.replace(/\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?Z?(?![\d+-])/g, when)
		.replace(/temp-[A-Za-z0-9]{20,}@/g, "<temp>@")
		.replace(/"name":"[a-z]+-[a-z]+"/g, '"name":"<guest>"')
		.replace(/"start":"[A-Za-z]{6}"/g, '"start":"<start>"')
		// The whole seconds left of 7 days, when no millisecond has passed yet.
		.replace(/"expires_in":604800\b/g, '"expires_in":604799')
		.replace(/\b9(?:\.\d+){3}\b/g, "<ip>")
		.replace(/((?:[?&]|\\u0026)(?:state|code_challenge)=)[^&"\\\s]*/g, "$1…")
		// With a digit in it, or as long as Better Auth's ids, or Kaneo's — and
		// whatever a device_code holds, by its name.
		.replace(
			/(?<![\w-])(?:(?=[\w-]*\d)[\w-]{24,}|(?:kaneo_)?(?=[A-Z]*[a-z])(?:[A-Za-z]{32}){1,2}|[a-z]{24})(?![\w-])|(?<="device_code":")[^"]+(?=")/g,
			(value) => called(value, "id"),
		);
/** What was said since the last time. */
const said = () => lines.splice(0).join("\n");

let address = 0;
/** A browser, which keeps its cookies. */
const browser = (auth: () => Auth = () => open) => {
	const jar = new Map<string, string>();
	const send = async (
		who: string | null,
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) => {
		address++;
		const res = await auth().handler(
			new Request(
				path.startsWith("http") ? path : `http://localhost/api/auth${path}`,
				{
					method,
					headers: {
						origin: ORIGIN,
						// The limits count by address, and are other tests' business.
						"cf-connecting-ip": `9.${address >> 16}.${(address >> 8) & 255}.${address & 255}`,
						...(who ? { authorization: `Bearer tok-${who}` } : {}),
						...(jar.size
							? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }
							: {}),
						...(body === undefined
							? {}
							: { "content-type": "application/json" }),
						...headers,
					},
					body: body === undefined ? undefined : JSON.stringify(body),
				},
			),
		);
		const cookies: string[] = [];
		for (const cookie of res.headers.getSetCookie()) {
			const [pair, ...attributes] = cookie.split("; ");
			const at = pair.indexOf("=");
			const [name, value] = [pair.slice(0, at), pair.slice(at + 1)];
			if (value && !attributes.includes("Max-Age=0")) jar.set(name, value);
			else jar.delete(name);
			cookies.push(`${name}${value ? "" : "="} ${attributes.join(" ")}`);
		}
		const text = await res.text();
		const to = res.headers.get("location");
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {}
		return {
			// Written out when the turn comes, so the placeholders are numbered in
			// the order the requests were made, not the order the answers arrived.
			record: () => [
				plain(
					`${who ?? "-"} ${method} ${path}${body === undefined ? "" : ` ${JSON.stringify(body)}`}`,
				),
				plain(`  ${res.status} ${text}${to ? ` -> ${to}` : ""}`),
				...cookies.map((cookie) => `  cookie ${cookie}`),
			],
			answer: {
				status: res.status,
				text,
				to: to ?? "",
				// biome-ignore lint/suspicious/noExplicitAny: whatever the route answers
				json: json as any,
			},
		};
	};
	const go = async (
		who: string | null,
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) => {
		const after = turn;
		let done!: () => void;
		const mine = new Promise<void>((resolve) => {
			done = resolve;
		});
		turn = mine;
		try {
			const { record, answer } = await send(who, method, path, body, headers);
			await after;
			lines.push(...record());
			return answer;
		} finally {
			// Even a failed request keeps its place: the next one waits for the
			// one before it, not for this one's answer.
			await after;
			done();
		}
	};
	return { jar, go };
};
const ask = browser().go;

/** Rows as they are stored, without the columns that are empty. */
const stored = async (table: string, where = "true") => {
	const rows = await pg.unsafe(
		`SELECT row_to_json(t)::text AS row FROM (SELECT * FROM ${table} WHERE ${where} ORDER BY ctid) t`,
	);
	lines.push(
		`${table} (${rows.length})`,
		...rows
			.map(({ row }) => {
				const kept = Object.entries(JSON.parse(row)).filter(
					([, value]) => value !== null,
				);
				return plain(`  ${JSON.stringify(Object.fromEntries(kept))}`);
			})
			.sort(),
	);
};
/** Makes every row old, so that a time that is written shows. */
const old = async (...tables: string[]) => {
	for (const table of tables)
		await pg.unsafe(`UPDATE ${table} SET updated_at = '${AT}'`);
};

// ---- The outside world. ----

const mails: Array<{ to: string; subject: string; html: string }> = [];
const lastMail = () => mails.at(-1) ?? { to: "", subject: "", html: "" };
const jwt = (claims: object) =>
	`${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;
/** What the company's own provider says in its token. */
let roles: string[] | null = ["dev"];
const idpKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
let person = { id: 77, login: "octo", email: "octo@sql8.test", verified: true };
const world = async (input: string | URL | Request) => {
	const url = String(input instanceof Request ? input.url : input);
	if (url.startsWith("https://github.com/login/oauth/access_token"))
		return Response.json({
			access_token: `gh-access-${person.id}`,
			token_type: "bearer",
			scope: "user:email",
			expires_in: 28_800,
			refresh_token: `gh-refresh-${person.id}`,
		});
	if (url === "https://api.github.com/user")
		return Response.json({
			id: person.id,
			login: person.login,
			name: "Octo Cat",
			email: null,
			avatar_url: "https://img.test/octo",
		});
	if (url === "https://api.github.com/user/emails")
		return Response.json([
			{ email: person.email, primary: true, verified: person.verified },
		]);
	if (url === "https://idp.test/token")
		return Response.json({
			access_token: "idp-access",
			token_type: "bearer",
			expires_in: 3600,
			// Not every provider sends one.
			...(roles && { id_token: jwt({ sub: `idp-${person.id}`, roles }) }),
		});
	if (url === "https://idp.test/discovery")
		return Response.json({
			issuer: "https://idp.test",
			jwks_uri: "https://idp.test/jwks",
			id_token_signing_alg_values_supported: ["RS256"],
		});
	if (url === "https://idp.test/jwks")
		return Response.json({
			keys: [{ ...idpKey.publicKey.export({ format: "jwk" }), kid: "k" }],
		});
	if (url === "https://idp.test/userinfo")
		return Response.json({
			sub: `idp-${person.id}`,
			id: `idp-${person.id}`,
			name: "Ida Pea",
			email: person.email,
			email_verified: person.verified,
		});
	throw new Error(`unexpected request to ${new URL(url).host}`);
};

const people = async (...list: Array<[string, Record<string, unknown>?]>) => {
	for (const [id, more] of list) {
		const row = {
			id,
			name: `Name ${id}`,
			email: `${id}@sql8.test`,
			email_verified: true,
			created_at: AT,
			updated_at: AT,
			role: "user",
			...more,
		};
		await pg`INSERT INTO "user" ${pg(row)}`;
		await pg`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
			VALUES (${`s-${id}`}, ${`tok-${id}`}, ${id}, ${inHours(200)}, ${inHours(0)}, ${inHours(0)})`;
	}
};
const password = "correct horse battery";
const HASH = Bun.password.hashSync(password, { algorithm: "bcrypt", cost: 4 });
const credential = (id: string) =>
	pg`INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at)
		VALUES (${`a-${id}`}, ${id}, 'credential', ${id}, ${HASH}, ${AT}, ${AT})`;
/** Nobody, nothing. */
const empty = async () => {
	await pg`TRUNCATE "user", organization, verification CASCADE`;
	names.clear();
	lines.length = 0;
	mails.length = 0;
};

beforeAll(async () => {
	const db = await disposablePostgres();
	resources.push(db.close);
	pg = db.sql;
	await pg`ALTER DATABASE postgres SET timezone TO 'Asia/Jakarta'`;
	const { host, user } = pg.options as unknown as {
		host: string[];
		user: string;
	};
	resources.push(
		env({
			TZ: "America/New_York",
			DATABASE_URL: `postgresql://${user}@localhost/postgres?host=${encodeURIComponent(host[0])}`,
			AUTH_SECRET: "kaneo-sql-8-0123456789abcdef0123",
			KANEO_CLIENT_URL: ORIGIN,
			KANEO_API_URL: "http://localhost",
			KANEO_CLOUD: undefined,
			DISABLE_REGISTRATION: undefined,
			DISABLE_PASSWORD_REGISTRATION: undefined,
			DISABLE_LOGIN_FORM: undefined,
			DISABLE_GUEST_ACCESS: undefined,
			DISABLE_EMAIL_OTP_SIGN_IN: undefined,
			DEVICE_AUTH_CLIENT_IDS: undefined,
			TRUSTED_PROXIES: undefined,
			COOKIE_DOMAIN: undefined,
			SINGLE_ORG_MODE: undefined,
			GITHUB_OAUTH_CLIENT_ID: "oauth-id",
			GITHUB_OAUTH_CLIENT_SECRET: "oauth-secret",
			CUSTOM_OAUTH_CLIENT_ID: "idp-id",
			CUSTOM_OAUTH_CLIENT_SECRET: "idp-secret",
			CUSTOM_OAUTH_AUTHORIZATION_URL: "https://idp.test/authorize",
			CUSTOM_OAUTH_TOKEN_URL: "https://idp.test/token",
			CUSTOM_OAUTH_USER_INFO_URL: "https://idp.test/userinfo",
			SMTP_HOST: "mail.test",
			SMTP_FROM: "kaneo@mail.test",
		}),
	);
	expect(new Date(0).getTimezoneOffset()).toBe(300);
	const mail = Object.getPrototypeOf(nodemailer.createTransport({}));
	const send = mail.sendMail;
	mail.sendMail = async (message: (typeof mails)[number]) => {
		mails.push(message);
	};
	const fetched = globalThis.fetch;
	globalThis.fetch = world as typeof fetch;
	resources.push(() => {
		mail.sendMail = send;
		globalThis.fetch = fetched;
	});
	const legacy = await load("index.ts");
	const { __resetPluginRegistryForTests } = await load("plugins/registry.ts");
	__resetPluginRegistryForTests();
	await legacy.runStartupTasks();
	resources.push(async () => {
		await (await load("database/index.ts")).getDatabasePool().end();
		await (await load("database/effect-sql.ts")).closeSql();
		(await load("scheduler/index.ts")).shutdownScheduler();
	});
	api = async (path, init, env) =>
		legacy.default.fetch(new Request(`http://localhost/api${path}`, init), env);
	open = (await load("auth.ts?sql8")).auth;
	const reopen = env({ DISABLE_REGISTRATION: "true" });
	closed = (await load("auth.ts?sql8-closed")).auth;
	reopen();
	const again = env({ DISABLE_PASSWORD_REGISTRATION: "true" });
	noPasswords = (await load("auth.ts?sql8-no-passwords")).auth;
	again();
}, 120_000);

afterAll(async () => {
	while (resources.length) await resources.pop()?.();
});

test("A1 the first person becomes the admin, also where registration is closed", async () => {
	await empty();
	const register = (auth: Auth, id: string, more: object = {}) =>
		browser(() => auth).go(null, "POST", "/sign-up/email", {
			name: `Name ${id}`,
			email: `${id}@SQL8.test`,
			password,
			...more,
		});
	const guest = browser();
	await guest.go(null, "POST", "/sign-in/anonymous", {});
	await stored('"user"');
	await pg`DELETE FROM "user"`;
	const restore = env({ DISABLE_REGISTRATION: "true" });
	await register(closed, "first", { locale: "de-DE" });
	await register(closed, "second");
	restore();
	await register(open, "third", { image: "https://img.test/3" });
	await register(open, "third");
	await register(open, "short", { password: "short" });
	await register(open, "bad", { email: "not an email" });
	await register(open, "role", { role: "admin" });
	await register(open, "guest", { isAnonymous: true });
	for (const table of ['"user"', "account", "session"]) await stored(table);
	expect(said()).toMatchSnapshot();
});

test("A2 the promotion waits for its turn, and counts and writes in it", async () => {
	await empty();
	await pg`CREATE FUNCTION alone() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
		IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 2026
			AND granted AND pid = pg_backend_pid())
		THEN RAISE EXCEPTION 'not alone'; END IF;
		RETURN NEW; END $$`;
	await pg`CREATE TRIGGER alone BEFORE UPDATE OF role ON "user" FOR EACH ROW EXECUTE FUNCTION alone()`;
	const register = (id: string) =>
		ask(null, "POST", "/sign-up/email", {
			name: id,
			email: `${id}@sql8.test`,
			password,
		});
	const waiting = await pg.begin(async (tx) => {
		await tx`SELECT pg_advisory_xact_lock(2026)`;
		const waiting = register("one");
		for (let n = 0; !n; await Bun.sleep(10))
			n = (
				await pg`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
			).length;
		expect([...(await pg`SELECT role FROM "user"`)]).toEqual([
			{ role: "user" },
		]);
		return { waiting };
	});
	expect((await waiting.waiting).status).toBe(200);
	await pg`DROP TRIGGER alone ON "user"`;
	await pg`DROP FUNCTION alone`;
	expect([...(await pg`SELECT role FROM "user"`)]).toEqual([{ role: "admin" }]);
	// Several at once: never two admins.
	await empty();
	const all = await Promise.all(["a", "b", "c", "d"].map(register));
	expect(all.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
	const admins = await pg`SELECT 1 FROM "user" WHERE role = 'admin'`;
	expect(admins.length).toBeLessThan(2);
	// The same address twice at once: one person.
	await pg`DELETE FROM "user"`;
	const twice = await Promise.all([register("same"), register("same")]);
	expect(twice.map(({ status }) => status).sort()).toEqual([200, 422]);
	expect(await pg`SELECT role FROM "user"`).toHaveLength(1);
});

test("A3 where registration is closed, an open invitation lets its own person in", async () => {
	await empty();
	await people(["boss", { role: "admin" }]);
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT})`;
	const invited = (id: string, status: string, hours: number) =>
		pg`INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id)
			VALUES (${id}, 'o', ${`${id}@sql8.test`}, 'member', ${status}, ${inHours(hours)}, ${AT}, 'boss')`;
	await invited("mine", "pending", 1);
	await invited("late", "pending", -1);
	await invited("gone", "canceled", 1);
	const restore = env({ DISABLE_REGISTRATION: "true" });
	try {
		const register = (id: string, more: object = {}, headers = {}) =>
			browser(() => closed).go(
				null,
				"POST",
				"/sign-up/email",
				{ name: id, email: `${id}@sql8.test`, password, ...more },
				headers,
			);
		await register("mine");
		await register("other", { invitationId: "mine" });
		await register("late", { invitationId: "late" });
		await register("gone", { invitationId: "gone" });
		await register("mine", {}, { "x-invitation-id": "mine" });
		// By a provider it is the address that counts.
		const github = async (email: string, id: number) => {
			person = { id, login: "octo", email, verified: true };
			const visit = browser(() => closed);
			const { json } = await visit.go(null, "POST", "/sign-in/social", {
				provider: "github",
				callbackURL: `${ORIGIN}/done`,
			});
			const state = new URL(json.url).searchParams.get("state");
			await visit.go(null, "GET", `/callback/github?code=c&state=${state}`);
		};
		await github("nobody@sql8.test", 1);
		await invited("byname", "pending", 1);
		await github("ByName@sql8.test", 2);
	} finally {
		restore();
	}
	await stored('"user"');
	await stored("account");
	expect(said()).toMatchSnapshot();
});

test("A4 what is asked of everybody but the first person", async () => {
	const register = (auth: Auth, id: string, email = `${id}@sql8.test`) =>
		browser(() => auth).go(null, "POST", "/sign-up/email", {
			name: id,
			email,
			password,
		});
	await empty();
	await register(noPasswords, "one");
	await register(noPasswords, "two");
	await pg`DELETE FROM "user"`;
	const restore = env({ KANEO_CLOUD: "true", TURNSTILE_SECRET_KEY: undefined });
	try {
		await register(open, "one", "one@mailinator.com");
		await register(open, "two", "two@mailinator.com");
	} finally {
		restore();
	}
	expect(said()).toMatchSnapshot();
});

test("B1 signing in with a password, the session, and signing out", async () => {
	await empty();
	await people(["ann"], ["ben", { banned: true, ban_reason: "spam" }]);
	await credential("ann");
	await credential("ben");
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT}), ('p', 'P', 'p', ${AT})`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('n', 'p', 'ben', 'owner', ${AT}), ('m', 'o', 'ann', 'owner', ${AT})`;
	const web = browser();
	const signIn = (email: string, word: string, more = {}) =>
		web.go(null, "POST", "/sign-in/email", { email, password: word, ...more });
	await signIn("ann@sql8.test", "wrong wrong");
	await signIn("nobody@sql8.test", password);
	await signIn("ben@sql8.test", password);
	expect(web.jar.size).toBe(0);
	await signIn("ANN@sql8.test", password);
	await web.go(null, "GET", "/get-session");
	await stored("session");
	const second = browser();
	await second.go(null, "POST", "/sign-in/email", {
		email: "ann@sql8.test",
		password,
		rememberMe: false,
	});
	await web.go(null, "GET", "/list-sessions");
	await web.go("nobody", "GET", "/list-sessions", undefined, { cookie: "" });
	await web.go(null, "POST", "/sign-out", {});
	await web.go(null, "GET", "/get-session");
	await second.go(null, "GET", "/get-session");
	const [{ token }] =
		await pg`SELECT token FROM session WHERE token NOT LIKE 'tok-%'`;
	await ask("ben", "POST", "/revoke-session", { token });
	await stored("session", "token NOT LIKE 'tok-%'");
	await second.go(null, "POST", "/revoke-other-sessions", {});
	await stored("session");
	await second.go(null, "POST", "/revoke-sessions", {});
	await stored("session");
	expect(said()).toMatchSnapshot();
});

test("B2 a session is extended when it is old, and ends when it is over", async () => {
	await empty();
	await people(["ann"], ["ben"], ["cy"], ["new", { created_at: inHours(0) }]);
	const age = (id: string, expires: number) =>
		pg`UPDATE session SET expires_at = ${inHours(expires)}, updated_at = ${AT},
			active_organization_id = 'o', active_team_id = 't', impersonated_by = 'x',
			ip_address = '1.2.3.4', user_agent = 'ua' WHERE id = ${id}`;
	await age("s-ann", 24 * 5);
	await age("s-ben", 24 * 6.5);
	// Less than the zone of the process and of the database are apart from UTC.
	await age("s-cy", -1);
	await age("s-new", 1);
	for (const who of ["ann", "ben", "cy", "new"])
		await ask(who, "GET", "/get-session");
	await ask("ann", "POST", "/update-session", { activeTeamId: "mine" });
	await stored("session");
	expect(said()).toMatchSnapshot();
});

test("B3 one's own account: name, language, password and address", async () => {
	await empty();
	await people(["ann"], ["ben"]);
	await credential("ann");
	await old('"user"', "account");
	await ask("ann", "POST", "/update-user", { name: "Ann", locale: "de" });
	await ask("ann", "POST", "/update-user", { image: null });
	await ask("ann", "POST", "/update-user", { role: "admin" });
	await ask("ann", "POST", "/update-user", { email: "x@sql8.test" });
	await ask("ann", "POST", "/update-user", {});
	await stored('"user"');
	await ask("ann", "POST", "/change-password", {
		currentPassword: "wrong wrong",
		newPassword: "another password",
	});
	await ask("ann", "POST", "/verify-password", { password });
	await ask("ann", "POST", "/change-password", {
		currentPassword: password,
		newPassword: "another password",
		revokeOtherSessions: true,
	});
	await stored("account");
	await stored("session");
	await ask(null, "POST", "/sign-in/email", {
		email: "ann@sql8.test",
		password: "another password",
	});
	await ask("ben", "GET", "/list-accounts");
	await ask("ben", "POST", "/delete-user", {});
	await ask("ben", "POST", "/change-email", { newEmail: "new@sql8.test" });
	await ask(null, "POST", "/request-password-reset", {
		email: "ben@sql8.test",
	});
	expect(said()).toMatchSnapshot();
});

test("C1 a magic link lets in once, and only while it lasts", async () => {
	await empty();
	await people(
		["ann", { locale: "de" }],
		["ben", { banned: true, ban_expires: inHours(1) }],
	);
	const link = async (email: string) => {
		await ask(null, "POST", "/sign-in/magic-link", {
			email,
			name: "New One",
			callbackURL: `${ORIGIN}/in`,
		});
		const { to, subject, html } = lastMail();
		lines.push(`  mail ${to} ${subject}`);
		return new URL(
			(html.match(/href="([^"]*magic-link[^"]*)"/)?.[1] ?? "").replaceAll(
				"&amp;",
				"&",
			),
		).searchParams.get("token");
	};
	const visit = (token: string | null) =>
		browser().go(
			null,
			"GET",
			`/magic-link/verify?token=${token}&callbackURL=${encodeURIComponent(`${ORIGIN}/in`)}`,
		);
	const ann = await link("ann@sql8.test");
	await stored("verification");
	await visit(ann);
	await visit(ann);
	await visit(await link("New@sql8.test"));
	await visit(await link("ben@sql8.test"));
	const late = await link("ann@sql8.test");
	await pg`UPDATE verification SET expires_at = ${inHours(-0.1)}`;
	await visit(late);
	for (const table of ['"user"', "session", "verification", "account"])
		await stored(table);
	expect(said()).toMatchSnapshot();
});

test("C3 who proves that an address is theirs ends what was made with it before", async () => {
	await empty();
	await people(["ann", { email_verified: false }], ["ben"]);
	await credential("ann");
	await credential("ben");
	for (const email of ["ann@sql8.test", "ben@sql8.test"]) {
		await ask(null, "POST", "/sign-in/magic-link", { email });
		const token = lastMail().html.match(/token=([A-Za-z0-9]+)/)?.[1];
		await browser().go(null, "GET", `/magic-link/verify?token=${token}`);
	}
	for (const table of ['"user"', "account", "session"]) await stored(table);
	expect(said()).toMatchSnapshot();
});

test("C2 a code by mail: the right one, a few tries, once", async () => {
	await empty();
	await people(["ann", { email_verified: false }]);
	const code = async (email: string) => {
		await ask(null, "POST", "/email-otp/send-verification-otp", {
			email,
			type: "sign-in",
		});
		const { to, subject, html } = lastMail();
		lines.push(`  mail ${to} ${subject}`);
		return html.match(/>\s*(\d{6})\s*</)?.[1] ?? "";
	};
	const enter = async (email: string, otp: string) => {
		const answer = await browser().go(null, "POST", "/sign-in/email-otp", {
			email,
			otp,
		});
		const at = lines.length - 1;
		for (let i = at; i > at - 6 && i >= 0; i--)
			lines[i] = lines[i].replace(/"otp":"\d{6}"/, '"otp":"…"');
		return answer.status;
	};
	const rows = async () => {
		await stored("verification");
		for (const [i, line] of lines.entries())
			lines[i] = line.replace(/"value":"\d{6}:/, '"value":"…:');
	};
	const ann = await code("ann@sql8.test");
	expect(ann).toHaveLength(6);
	const wrong = ann === "000000" ? "111111" : "000000";
	expect(await enter("ann@sql8.test", wrong)).toBe(400);
	await old("verification");
	await enter("ann@sql8.test", wrong);
	await rows();
	expect(await enter("ann@sql8.test", ann)).toBe(200);
	expect(await enter("ann@sql8.test", ann)).toBe(400);
	const again = await code("ann@sql8.test");
	const no = again === "000000" ? "111111" : "000000";
	for (let i = 0; i < 3; i++) await enter("ann@sql8.test", no);
	expect(await enter("ann@sql8.test", again)).not.toBe(200);
	const late = await code("ann@sql8.test");
	await pg`UPDATE verification SET expires_at = ${inHours(-0.1)}`;
	expect(await enter("ann@sql8.test", late)).toBe(400);
	expect(await enter("fresh@sql8.test", await code("Fresh@sql8.test"))).toBe(
		200,
	);
	await rows();
	await stored('"user"');
	await stored("session");
	expect(said()).toMatchSnapshot();
});

test("D1 a guest: comes, becomes somebody, or goes", async () => {
	await empty();
	await people(["ann"]);
	await credential("ann");
	const web = browser();
	await web.go(null, "POST", "/sign-in/anonymous", {});
	await web.go(null, "POST", "/sign-in/anonymous", {});
	await stored('"user"', "id <> 'ann'");
	await stored("session", "user_id <> 'ann'");
	await web.go(null, "POST", "/sign-in/email", {
		email: "ann@sql8.test",
		password,
	});
	expect([...(await pg`SELECT id FROM "user"`)]).toEqual([{ id: "ann" }]);
	const second = browser();
	await second.go(null, "POST", "/sign-in/anonymous", {});
	await second.go(null, "POST", "/delete-anonymous-user", {});
	await stored('"user"', "id <> 'ann'");
	const third = browser();
	await third.go(null, "POST", "/sign-in/anonymous", {});
	await third.go(null, "POST", "/sign-up/email", {
		name: "Real",
		email: "real@sql8.test",
		password,
	});
	await third.go(null, "GET", "/get-session");
	await stored('"user"', "id <> 'ann'");
	await stored("account");
	expect(said()).toMatchSnapshot();
});

test("E1 GitHub: a new person, the same one again, and an account that is linked", async () => {
	await empty();
	await people(
		["ann"],
		["ben", { email_verified: false }],
		["cy"],
		["dan", { banned: true, ban_reason: "no" }],
	);
	const github = async (
		email: string,
		id: number,
		{ verified = true, start = "/sign-in/social", who = null } = {} as {
			verified?: boolean;
			start?: string;
			who?: string | null;
		},
	) => {
		person = { id, login: "octo", email, verified };
		const visit = browser();
		const { json } = await visit.go(who, "POST", start, {
			provider: "github",
			callbackURL: `${ORIGIN}/done`,
		});
		const state = new URL(json.url).searchParams.get("state");
		await visit.go(null, "GET", `/callback/github?code=c&state=${state}`);
		return { visit, state };
	};
	const { visit, state } = await github("Octo@sql8.test", 10);
	await visit.go(null, "GET", "/get-session");
	await visit.go(null, "GET", `/callback/github?code=c&state=${state}`);
	await stored("account");
	await old("account", '"user"');
	await github("octo@sql8.test", 10);
	await github("ann@sql8.test", 11);
	await github("ben@sql8.test", 12);
	await github("dan@sql8.test", 13);
	await github("cy@sql8.test", 14, { start: "/link-social", who: "cy" });
	const [{ id }] = (await ask("cy", "GET", "/list-accounts")).json;
	await ask("cy", "GET", `/account-info?accountId=${id}`);
	await ask("ann", "GET", `/account-info?accountId=${id}`);
	await old("account");
	await ask("cy", "POST", "/get-access-token", { accountId: id });
	await pg`UPDATE account SET access_token = 'old', access_token_expires_at = ${inHours(-0.1)} WHERE id = ${id}`;
	await ask("cy", "POST", "/get-access-token", { accountId: id });
	await ask("cy", "POST", "/refresh-token", { accountId: id });
	await stored("account");
	await ask("cy", "POST", "/unlink-account", { accountId: id });
	await credential("cy");
	await ask("ann", "POST", "/unlink-account", { accountId: id });
	await ask("cy", "POST", "/unlink-account", { accountId: id });
	for (const table of ['"user"', "account", "session", "verification"])
		await stored(table);
	expect(said()).toMatchSnapshot();
});

/** Signs in with the company's own provider, up to the way back to the app. */
const atIdp = async () => {
	const visit = browser();
	const { json } = await visit.go(null, "POST", "/sign-in/social", {
		provider: "custom",
		callbackURL: `${ORIGIN}/done`,
	});
	const state = new URL(json.url).searchParams.get("state");
	return () => visit.go(null, "GET", `/callback/custom?code=c&state=${state}`);
};

test("E2 the company's own provider: a new person, and the same one again", async () => {
	await empty();
	await people(["boss", { role: "admin" }]);
	person = { id: 5, login: "ida", email: "ida@sql8.test", verified: true };
	await (await atIdp())();
	await old("account");
	await (await atIdp())();
	await stored("account");
	await stored("session", "user_id <> 'boss'");
	expect(said()).toMatchSnapshot();
});

test("E3 signing in at the company's own provider moves a person between its teams", async () => {
	await empty();
	await people(["boss", { role: "admin" }]);
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT})`;
	await pg`INSERT INTO team (id, name, organization_id, source, created_at) VALUES
		('dev', 'Dev', 'o', 'oidc', ${AT}), ('ops', 'Ops', 'o', 'oidc', ${AT}), ('own', 'Own', 'o', 'manual', ${AT})`;
	await pg`INSERT INTO oidc_team_sync_config (organization_id, claim_path, role_mappings)
		VALUES ('o', 'roles', '[{"role":"dev","teamId":"dev"},{"role":"ops","teamId":"ops"}]')`;
	const teams = async () =>
		(await pg`SELECT team_id FROM team_member ORDER BY 1`).map(
			(t) => t.team_id,
		);
	const signIn = async (...now: string[]) => {
		roles = now;
		return (await atIdp())();
	};
	const restore = env({ SINGLE_ORG_MODE: "true" });
	try {
		person = { id: 5, login: "ida", email: "ida@sql8.test", verified: true };
		// Not in the organization yet, so in none of its teams.
		await signIn("dev");
		expect(await teams()).toEqual([]);
		const [{ id }] = await pg`SELECT id FROM "user" WHERE id <> 'boss'`;
		await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at) VALUES ('m', 'o', ${id}, 'member', ${AT})`;
		await pg`INSERT INTO team_member (id, team_id, user_id) VALUES ('by-hand', 'own', ${id})`;
		// Tokens of somebody else, of another provider and of an older account.
		const other = jwt({ roles: ["ops"] });
		await pg`INSERT INTO account (id, account_id, provider_id, user_id, id_token, updated_at) VALUES
			('a-boss', '1', 'custom', 'boss', ${other}, ${inHours(1)}),
			('a-google', '1', 'google', ${id}, ${other}, ${inHours(1)}),
			('a-older', '2', 'custom', ${id}, ${other}, ${AT})`;
		// The one that is used now was made first.
		await pg`UPDATE account SET created_at = ${AT} WHERE account_id = 'idp-5'`;
		await signIn("dev");
		expect(await teams()).toEqual(["dev", "own"]);
		await signIn("ops");
		expect(await teams()).toEqual(["ops", "own"]);

		// Without a token nothing is known of the roles.
		await pg`UPDATE account SET id_token = NULL WHERE account_id = 'idp-5'`;
		roles = null;
		expect((await (await atIdp())()).status).toBe(302);
		expect(await teams()).toEqual(["ops", "own"]);

		// Another provider says nothing about the teams.
		roles = [];
		await pg`DELETE FROM team_member WHERE team_id = 'ops'`;
		const visit = browser();
		const { json } = await visit.go(null, "POST", "/sign-in/social", {
			provider: "github",
			callbackURL: `${ORIGIN}/done`,
		});
		const state = new URL(json.url).searchParams.get("state");
		await visit.go(null, "GET", `/callback/github?code=c&state=${state}`);
		expect(
			await pg`SELECT 1 FROM account WHERE provider_id = 'github' AND user_id = ${id}`,
		).toHaveLength(1);
		expect(await teams()).toEqual(["own"]);

		// Two at once: in each team once.
		await pg.unsafe(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$;
			CREATE TRIGGER slow BEFORE INSERT ON team_member FOR EACH ROW EXECUTE FUNCTION slow()`);
		roles = ["dev", "ops"];
		const both = [await atIdp(), await atIdp()];
		const answers = await Promise.all(both.map((back) => back()));
		expect(answers.map((answer) => answer.status)).toEqual([302, 302]);
		await pg`DROP TRIGGER slow ON team_member`;
		expect(await teams()).toEqual(["dev", "ops", "own"]);

		// One that waits for another applies the token that was stored last.
		let waited: Promise<unknown> | undefined;
		await pg.begin(async (tx) => {
			await tx`SELECT 1 FROM "user" WHERE id = ${id} FOR NO KEY UPDATE`;
			waited = signIn("dev");
			const blocked = () =>
				pg`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'`;
			for (let i = 0; i < 200 && !(await blocked()).length; i++)
				await Bun.sleep(20);
			expect(await blocked()).toHaveLength(1);
			await tx`UPDATE account SET id_token = ${jwt({ roles: ["ops"] })} WHERE account_id = 'idp-5'`;
		});
		await waited;
		expect(await teams()).toEqual(["ops", "own"]);

		// A person whose teams cannot be set does not get in with the old ones.
		const sessions = async () =>
			(await pg`SELECT id FROM session ORDER BY id`).map((s) => s.id);
		const before = await sessions();
		await pg.unsafe(`CREATE FUNCTION no() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$;
			CREATE TRIGGER no BEFORE DELETE ON team_member FOR EACH ROW EXECUTE FUNCTION no()`);
		lines.length = 0;
		expect((await signIn()).status).toBe(500);
		expect(said()).not.toContain("session_token");
		expect(await sessions()).toEqual(before);
		await pg`DROP TRIGGER no ON team_member`;
		await signIn();
		expect(await teams()).toEqual(["own"]);
	} finally {
		restore();
		roles = ["dev"];
	}
	// With several organizations a role does not say which one it is for.
	await signIn("dev");
	expect(await teams()).toEqual(["own"]);

	// An app that holds a token of the provider signs in with that.
	const reset = env({
		SINGLE_ORG_MODE: "true",
		CUSTOM_OAUTH_DISCOVERY_URL: "https://idp.test/discovery",
	});
	try {
		const { auth } = await load("auth.ts?sql8-discovery");
		const withToken = (provider: string, ...now: string[]) => {
			const part = (value: object) =>
				Buffer.from(JSON.stringify(value)).toString("base64url");
			const seconds = Math.floor(Date.now() / 1000);
			const signed = `${part({ alg: "RS256", kid: "k" })}.${part({
				iss: "https://idp.test",
				aud: "idp-id",
				iat: seconds,
				exp: seconds + 60,
				sub: "idp-5",
				email: person.email,
				email_verified: true,
				name: "Ida Pea",
				roles: now,
			})}`;
			const by = sign("RSA-SHA256", Buffer.from(signed), idpKey.privateKey);
			return browser(() => auth).go(null, "POST", "/sign-in/social", {
				provider,
				idToken: { token: `${signed}.${by.toString("base64url")}` },
			});
		};
		expect((await withToken("custom", "ops")).status).toBe(200);
		expect(await teams()).toEqual(["ops", "own"]);
		expect((await withToken("custom")).status).toBe(200);
		expect(await teams()).toEqual(["own"]);
	} finally {
		reset();
	}
});

const org = async () => {
	await empty();
	await people(
		["boss", { role: "admin" }],
		["ann"],
		["ben"],
		["cy", { image: "pic" }],
		["eve"],
	);
};

test("F1 organizations: made by the instance admin, seen and changed by their own", async () => {
	await org();
	const make = (who: string, body: object) =>
		ask(who, "POST", "/organization/create", body);
	const made = await make("boss", {
		name: "Acme",
		slug: "acme",
		logo: "l",
		metadata: { a: [1, "x"] },
		description: "d",
		reposEnabled: true,
	});
	const id = made.json.id;
	await stored("organization");
	await stored("organization_role");
	await stored("organization_member");
	await stored("session", "user_id = 'boss'");
	await make("ann", { name: "Ann", slug: "ann" });
	await make("boss", { name: "Acme", slug: "acme" });
	await make("boss", { name: "ACME", slug: "ACME" });
	await make("boss", { name: "https://spam.test", slug: "spam" });
	await make("boss", { name: "Beta", slug: "beta" });
	await stored("organization_role");
	const restore = env({ SINGLE_ORG_MODE: "true" });
	await make("boss", { name: "Gamma", slug: "gamma" });
	restore();
	await ask("boss", "POST", "/organization/check-slug", { slug: "acme" });
	await ask("boss", "POST", "/organization/check-slug", { slug: "free" });
	await ask("boss", "GET", "/organization/list");
	await ask("ann", "GET", "/organization/list");
	const change = (who: string, data: object) =>
		ask(who, "POST", "/organization/update", { organizationId: id, data });
	await change("boss", {
		name: "Acme 2",
		tablesEnabled: true,
		description: null,
	});
	await change("boss", { slug: "acme-2", metadata: { b: null } });
	await change("boss", { slug: "beta" });
	await change("ann", { name: "Mine" });
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-ann', ${id}, 'ann', 'admin', ${AT}), ('m-ben', ${id}, 'ben', 'member', ${AT})`;
	await change("ann", { slug: "mine" });
	await change("ann", { logo: "new" });
	await change("ben", { logo: "no" });
	await old("session");
	await ask("ann", "POST", "/organization/set-active", { organizationId: id });
	await ask("eve", "POST", "/organization/set-active", { organizationId: id });
	await stored("session", "user_id IN ('ann', 'eve')");
	for (const query of ["", `?organizationId=${id}`, "?organizationSlug=acme-2"])
		await ask("ann", "GET", `/organization/get-full-organization${query}`);
	await ask(
		"eve",
		"GET",
		`/organization/get-full-organization?organizationId=${id}`,
	);
	await ask("ann", "POST", "/organization/set-active", {
		organizationId: null,
	});
	await ask("ann", "GET", "/organization/get-full-organization");
	await ask("ann", "POST", "/organization/delete", { organizationId: id });
	await ask("boss", "POST", "/organization/delete", { organizationId: id });
	await stored("organization");
	await stored("organization_member");
	expect(said()).toMatchSnapshot();
});

test("F2 members: listed as asked, their roles, and out", async () => {
	await org();
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT}), ('p', 'P', 'p', ${AT})`;
	const joined = (n: number) => AT.replace("05.678", `0${n}.000`);
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-ben', 'o', 'ben', 'member', ${joined(3)}), ('m-boss', 'o', 'boss', 'owner', ${joined(1)}),
			('m-ann', 'o', 'ann', 'admin', ${joined(2)}), ('m-cy', 'o', 'cy', 'viewer', ${joined(4)}),
			('m-eve', 'p', 'eve', 'owner', ${joined(5)})`;
	await (
		await load("utils/seed-default-organization-roles.ts")
	).seedDefaultOrganizationRoles();
	const list = (query: string, who = "ann") =>
		ask(who, "GET", `/organization/list-members?organizationId=o${query}`);
	for (const query of [
		"",
		"&limit=2",
		"&limit=2&offset=3",
		"&sortBy=createdAt&sortDirection=desc",
		"&sortBy=createdAt&sortDirection=asc&limit=2&offset=1",
		"&sortBy=role",
		"&sortBy=nothing",
		"&filterField=role&filterValue=member",
		"&filterField=role&filterOperator=ne&filterValue=member",
		"&filterField=role&filterOperator=in&filterValue=member&filterValue=owner",
		"&filterField=role&filterOperator=not_in&filterValue=member&filterValue=owner",
		"&filterField=role&filterOperator=contains&filterValue=m",
		"&filterField=role&filterOperator=starts_with&filterValue=%25",
		"&filterField=role&filterOperator=ends_with&filterValue=er",
		"&filterField=role&filterOperator=gt&filterValue=member&sortBy=role",
		"&filterField=userId&filterValue=eve",
		"&filterField=nothing&filterValue=x",
	])
		await list(query);
	await list("", "eve");
	await ask("ann", "GET", "/organization/get-active-member");
	await pg`UPDATE session SET active_organization_id = 'o' WHERE user_id IN ('ann', 'cy')`;
	await ask("ann", "GET", "/organization/get-active-member");
	await ask("ann", "GET", "/organization/get-active-member-role");
	await ask(
		"ann",
		"GET",
		"/organization/get-active-member-role?userId=ben&organizationId=o",
	);
	for (const [who, permissions] of [
		["ann", { board: ["create"] }],
		["cy", { board: ["create"] }],
		["ann", { organization: ["delete"] }],
	] as const)
		await ask(who, "POST", "/organization/has-permission", { permissions });
	const role = (who: string, memberId: string, role: string | string[]) =>
		ask(who, "POST", "/organization/update-member-role", {
			organizationId: "o",
			memberId,
			role,
		});
	await role("ann", "m-ben", "viewer");
	await role("ann", "m-ben", ["viewer", "member"]);
	await role("ann", "m-ben", "nothing");
	await role("ann", "m-ben", "owner");
	await role("cy", "m-ben", "admin");
	await role("ann", "m-eve", "member");
	await role("boss", "m-boss", "member");
	const remove = (who: string, member: string) =>
		ask(who, "POST", "/organization/remove-member", {
			organizationId: "o",
			memberIdOrEmail: member,
		});
	await remove("cy", "m-ben");
	await remove("ann", "m-boss");
	await remove("ann", "BEN@sql8.test");
	await remove("ann", "m-eve");
	await ask("cy", "POST", "/organization/leave", { organizationId: "o" });
	await ask("boss", "POST", "/organization/leave", { organizationId: "o" });
	await stored("organization_member");
	await stored("session", "user_id = 'cy'");
	expect(said()).toMatchSnapshot();
});

test("F3 roles of an organization", async () => {
	await org();
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT})`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-boss', 'o', 'boss', 'owner', ${AT}), ('m-ben', 'o', 'ben', 'member', ${AT})`;
	await (
		await load("utils/seed-default-organization-roles.ts")
	).seedDefaultOrganizationRoles();
	const roles = (who: string, method: string, path: string, body?: object) =>
		ask(
			who,
			method,
			`/organization/${path}`,
			body && { organizationId: "o", ...body },
		);
	await roles("boss", "POST", "create-role", {
		role: "Tester",
		permission: { task: ["create", "read"] },
	});
	await roles("boss", "POST", "create-role", {
		role: "tester",
		permission: { task: ["read"] },
	});
	await roles("ben", "POST", "create-role", {
		role: "mine",
		permission: { task: ["read"] },
	});
	await old("organization_role");
	await roles("boss", "POST", "update-role", {
		roleName: "tester",
		data: { permission: { task: ["read"] } },
	});
	await stored("organization_role", "role = 'tester'");
	await pg`UPDATE organization_member SET role = 'viewer,tester' WHERE user_id = 'ben'`;
	await roles("boss", "POST", "update-role", {
		roleName: "tester",
		data: { roleName: "checker" },
	});
	await stored("organization_member");
	await roles("boss", "GET", "list-roles?organizationId=o");
	await roles("boss", "GET", "get-role?organizationId=o&roleName=checker");
	await roles("ben", "GET", "list-roles?organizationId=o");
	await roles("boss", "POST", "delete-role", { roleName: "checker" });
	await pg`UPDATE organization_member SET role = 'member' WHERE user_id = 'ben'`;
	await roles("boss", "POST", "delete-role", { roleName: "checker" });
	await roles("ben", "POST", "delete-role", { roleName: "viewer" });
	await stored("organization_role");
	expect(said()).toMatchSnapshot();
});

test("F4 teams and who is in them", async () => {
	await org();
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT})`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-boss', 'o', 'boss', 'owner', ${AT}), ('m-ben', 'o', 'ben', 'member', ${AT}),
			('m-ann', 'o', 'ann', 'member', ${AT})`;
	await pg`INSERT INTO team (id, name, organization_id, source, created_at, member_count)
		VALUES ('old', 'Old', 'o', 'kaneo', ${AT}, 0)`;
	await pg`INSERT INTO team_member (id, team_id, user_id, created_at) VALUES ('tm-ann', 'old', 'ann', ${AT})`;
	await pg`UPDATE session SET active_organization_id = 'o'`;
	await (
		await load("utils/seed-default-organization-roles.ts")
	).seedDefaultOrganizationRoles();
	const team = (who: string, path: string, body: object) =>
		ask(who, "POST", `/organization/${path}`, body);
	const made = await team("boss", "create-team", {
		name: "Core",
		organizationId: "o",
		icon: "rocket",
	});
	const id = made.json.id;
	await stored("team");
	await team("ben", "create-team", { name: "No", organizationId: "o" });
	await team("boss", "update-team", {
		teamId: id,
		data: { name: "Kernel", icon: "🦀", parentTeamId: "old", memberCount: 9 },
	});
	await old("team");
	await team("boss", "update-team", { teamId: "old", data: { icon: "x" } });
	await ask("ann", "GET", "/organization/list-teams?organizationId=o");
	for (const userId of ["ben", "ben", "ann", "eve"])
		await team("boss", "add-team-member", { teamId: id, userId });
	await team("boss", "add-team-member", { teamId: "old", userId: "ben" });
	await team("ben", "add-team-member", { teamId: id, userId: "boss" });
	await stored("team");
	await stored("team_member");
	await ask("ben", "GET", `/organization/list-team-members?teamId=${id}`);
	await ask("eve", "GET", `/organization/list-team-members?teamId=${id}`);
	await ask("ben", "GET", "/organization/list-user-teams");
	await team("ben", "set-active-team", { teamId: id });
	await team("eve", "set-active-team", { teamId: id });
	await stored("session", "user_id = 'ben'");
	await ask(
		"boss",
		"GET",
		"/organization/get-full-organization?organizationId=o",
	);
	await team("boss", "remove-team-member", { teamId: id, userId: "ben" });
	await team("boss", "remove-team-member", { teamId: id, userId: "ben" });
	await stored("team");
	await ask("boss", "POST", "/organization/remove-member", {
		organizationId: "o",
		memberIdOrEmail: "m-ann",
	});
	await stored("team");
	await stored("team_member");
	await team("boss", "remove-team", { teamId: id, organizationId: "o" });
	await team("boss", "remove-team", { teamId: "old", organizationId: "o" });
	await stored("team");
	expect(said()).toMatchSnapshot();
});

test("F5 the same person is put into a team twice at once", async () => {
	await org();
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT})`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-boss', 'o', 'boss', 'owner', ${AT}), ('m-ben', 'o', 'ben', 'member', ${AT})`;
	await pg`INSERT INTO team (id, name, organization_id, source, created_at)
		VALUES ('t', 'T', 'o', 'kaneo', ${AT})`;
	await pg`UPDATE session SET active_organization_id = 'o'`;
	const answers: number[] = [];
	for (let round = 0; round < 5; round++) {
		await pg`DELETE FROM team_member`;
		const both = await Promise.all(
			[1, 2, 3].map(() =>
				ask("boss", "POST", "/organization/add-team-member", {
					teamId: "t",
					userId: "ben",
				}),
			),
		);
		answers.push(...both.map(({ status }) => status));
		expect(await pg`SELECT user_id FROM team_member`).toHaveLength(1);
	}
	expect(answers).toEqual(answers.map(() => 200));
	said();
});

test("G1 invitations: sent, seen, taken, refused and withdrawn", async () => {
	await org();
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT})`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-boss', 'o', 'boss', 'owner', ${AT}), ('m-ben', 'o', 'ben', 'member', ${AT})`;
	await pg`INSERT INTO team (id, name, organization_id, source, created_at)
		VALUES ('t', 'T', 'o', 'kaneo', ${AT}), ('u', 'U', 'o', 'kaneo', ${AT})`;
	await (
		await load("utils/seed-default-organization-roles.ts")
	).seedDefaultOrganizationRoles();
	const invite = async (who: string, email: string, more: object = {}) => {
		const count = mails.length;
		const answer = await ask(who, "POST", "/organization/invite-member", {
			organizationId: "o",
			email,
			role: "member",
			...more,
		});
		for (const { to, subject, html } of mails.slice(count))
			lines.push(
				`  mail ${to} ${subject} ${html.includes(`/invitation/accept/${answer.json.id}`)}`,
			);
		return answer.json?.id;
	};
	const ann = await invite("boss", "ANN@sql8.test", { teamId: ["t", "u"] });
	await stored("invitation");
	await invite("boss", "ann@sql8.test");
	await invite("boss", "ann@sql8.test", { resend: true });
	await invite("boss", "ben@sql8.test");
	await invite("boss", "x@sql8.test", { role: "nothing" });
	await invite("ben", "x@sql8.test");
	const cy = await invite("boss", "cy@sql8.test", {
		role: ["viewer", "member"],
	});
	const eve = await invite("boss", "eve@sql8.test");
	const late = await invite("boss", "late@sql8.test");
	await ask("ann", "GET", `/organization/get-invitation?id=${ann}`);
	await ask("eve", "GET", `/organization/get-invitation?id=${ann}`);
	await ask("ann", "GET", "/organization/list-user-invitations");
	await ask("boss", "GET", "/organization/list-invitations?organizationId=o");
	await ask("eve", "GET", "/organization/list-invitations?organizationId=o");
	const take = (who: string, what: string, invitationId: string) =>
		ask(who, "POST", `/organization/${what}-invitation`, { invitationId });
	await take("eve", "accept", ann);
	await take("ann", "accept", ann);
	await take("ann", "accept", ann);
	await take("cy", "reject", cy);
	await take("cy", "accept", cy);
	await take("ben", "cancel", eve);
	await take("boss", "cancel", eve);
	await take("eve", "accept", eve);
	await pg`UPDATE invitation SET email = 'eve@sql8.test', expires_at = ${inHours(-1)} WHERE id = ${late}`;
	await take("eve", "accept", late);
	await ask("eve", "GET", "/organization/list-user-invitations");
	for (const table of [
		"invitation",
		"organization_member",
		"team",
		"team_member",
	])
		await stored(table);
	await stored("session", "user_id IN ('ann', 'cy')");
	expect(said()).toMatchSnapshot();
});

test("G2 an invitation that is taken twice at once makes one member", async () => {
	await org();
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT})`;
	await pg`INSERT INTO team (id, name, organization_id, source, created_at)
		VALUES ('t', 'T', 'o', 'kaneo', ${AT})`;
	for (let round = 0; round < 5; round++) {
		await pg`DELETE FROM team_member`;
		await pg`DELETE FROM organization_member`;
		await pg`UPDATE team SET member_count = 0`;
		await pg`DELETE FROM invitation`;
		await pg`INSERT INTO invitation (id, organization_id, email, role, team_id, status, expires_at, created_at, inviter_id)
			VALUES ('i', 'o', 'ann@sql8.test', 'member', 't', 'pending', ${inHours(1)}, ${AT}, 'boss')`;
		const both = await Promise.all(
			[1, 2, 3].map(() =>
				ask("ann", "POST", "/organization/accept-invitation", {
					invitationId: "i",
				}),
			),
		);
		expect(both.map(({ status }) => status).sort()).toEqual([200, 400, 400]);
		expect(await pg`SELECT user_id FROM organization_member`).toHaveLength(1);
		expect(await pg`SELECT user_id FROM team_member`).toHaveLength(1);
		expect([...(await pg`SELECT member_count FROM team`)]).toEqual([
			{ member_count: 1 },
		]);
	}
	said();
});

test("H1 API keys: made, listed, changed, used and taken back", async () => {
	await empty();
	await people(["ann"], ["ben"]);
	const make = (who: string, body: object) =>
		ask(who, "POST", "/api-key/create", body);
	const key = await make("ann", {
		name: "ci",
		prefix: "kaneo_",
		expiresIn: 7 * 24 * 3600,
	});
	await make("ann", { name: "plain" });
	await make("ann", { name: "no", expiresIn: 1 });
	await make("ann", { name: "no", permissions: { task: ["read"] } });
	await make("ann", { name: "no", metadata: { a: 1 } });
	await stored("apikey");
	const { id } = key.json;
	await ask("ann", "GET", `/api-key/get?id=${id}`);
	await ask("ben", "GET", `/api-key/get?id=${id}`);
	await ask("ann", "GET", "/api-key/list");
	await ask(
		"ann",
		"GET",
		"/api-key/list?limit=1&offset=1&sortBy=name&sortDirection=desc",
	);
	await ask("ben", "GET", "/api-key/list");
	await old("apikey");
	await ask("ann", "POST", "/api-key/update", { keyId: id, name: "CI" });
	await ask("ben", "POST", "/api-key/update", { keyId: id, name: "mine" });
	await stored("apikey", "name = 'CI'");
	const use = (raw: string, path = "/get-session") =>
		ask(null, "GET", path, undefined, { "x-api-key": raw });
	// A key as an older version stored it, with limits of its own.
	const long = "k".repeat(64);
	await pg`INSERT INTO apikey (id, key, reference_id, enabled, permissions, metadata, remaining, refill_interval,
			refill_amount, last_refill_at, rate_limit_enabled, rate_limit_time_window, rate_limit_max, request_count,
			last_request, expires_at, created_at, updated_at)
		VALUES ('k-old', ${sha(long)}, 'ben', true, '{"task":["read"]}', '{"type":"agent"}', 2, 3600000, 2, ${inHours(-0.5)},
			true, 600000, 3, 1, ${inHours(-0.05)}, ${inHours(1)}, ${AT}, ${AT})`;
	await use(long, "/organization/list");
	await stored("apikey", "id = 'k-old'");
	await use(long);
	await use(long);
	await stored("apikey", "id = 'k-old'");
	await pg`UPDATE apikey SET remaining = 0, last_refill_at = ${inHours(-1.5)}, request_count = 9, last_request = ${inHours(-1)} WHERE id = 'k-old'`;
	await use(long);
	await stored("apikey", "id = 'k-old'");
	for (const change of [
		{ expires_at: inHours(-1) },
		{ expires_at: null, enabled: false },
		{ enabled: true, remaining: null, rate_limit_enabled: false },
	]) {
		await pg`UPDATE apikey SET ${pg(change)} WHERE id = 'k-old'`;
		await use(long);
	}
	await use("x".repeat(64));
	await use(key.json.key);
	await ask("ben", "POST", "/api-key/delete", { keyId: id });
	await ask("ann", "POST", "/api-key/delete", { keyId: id });
	await use(key.json.key);
	await stored("apikey");
	expect(said()).toMatchSnapshot();
});

test("I1 a device: asks for a code, waits, is let in once or refused", async () => {
	await empty();
	await people(["ann"], ["ben"]);
	const start = async (client = "kaneo-cli") =>
		(
			await ask(null, "POST", "/device/code", {
				client_id: client,
				scope: "all",
			})
		).json;
	const codes = () => {
		for (const [i, line] of lines.entries())
			lines[i] = line.replace(
				/((?:"user_?[cC]ode":"|user_code=))[A-Z0-9-]{6,9}/g,
				"$1…",
			);
	};
	const poll = (device_code: string, client_id = "kaneo-cli") =>
		ask(null, "POST", "/device/token", {
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			device_code,
			client_id,
		});
	await start("stranger");
	const first = await start();
	await old("device_code");
	await stored("device_code");
	await poll(first.device_code, "kaneo-mcp");
	await poll(first.device_code);
	await stored("device_code");
	await poll(first.device_code);
	await old("device_code");
	await ask("ann", "GET", `/device?user_code=${first.user_code}`);
	await stored("device_code");
	await ask("ben", "POST", "/device/approve", { userCode: first.user_code });
	await ask("ann", "POST", "/device/approve", { userCode: first.user_code });
	await ask("ann", "POST", "/device/approve", { userCode: first.user_code });
	await stored("device_code");
	await pg`UPDATE device_code SET last_polled_at = ${inHours(-0.1)}`;
	const { json } = await poll(first.device_code);
	await poll(first.device_code);
	await ask(null, "GET", "/get-session", undefined, {
		authorization: `Bearer ${json.access_token}`,
	});
	const second = await start();
	await ask("ann", "GET", `/device?user_code=${second.user_code}`);
	await old("device_code");
	await ask("ann", "POST", "/device/deny", { userCode: second.user_code });
	await stored("device_code");
	await poll(second.device_code);
	const third = await start();
	await pg`UPDATE device_code SET expires_at = ${inHours(-0.1)}`;
	await ask("ann", "GET", `/device?user_code=${third.user_code}`);
	await poll(third.device_code);
	await stored("device_code");
	await stored("session");
	codes();
	expect(said()).toMatchSnapshot();
});

test("J1 the instance admin: finds, bans, lets in again, acts for and removes", async () => {
	await empty();
	const day = (n: number) => AT.replace("-02 ", `-1${n} `);
	await people(
		["boss", { role: "admin", created_at: day(1) }],
		["ann", { created_at: day(3), is_anonymous: false }],
		["ben", { created_at: day(2), name: "100% _ben_" }],
		["cy", { created_at: day(4), role: null, banned: null }],
	);
	await credential("ben");
	const list = (query: string, who = "boss") =>
		ask(who, "GET", `/admin/list-users?${query}`);
	for (const query of [
		"sortBy=createdAt",
		"limit=2&offset=1&sortBy=createdAt&sortDirection=desc",
		"searchValue=ann",
		"searchValue=%25&searchField=name",
		"searchValue=Name&searchField=name&searchOperator=starts_with&sortBy=email",
		"searchValue=sql8.test&searchOperator=ends_with&sortBy=name&limit=1",
		"filterField=role&filterValue=admin",
		"filterField=role&filterOperator=ne&filterValue=admin",
		"filterField=banned&filterValue=false&sortBy=email",
		"filterField=emailVerified&filterValue=true&sortBy=email&limit=1",
		"filterField=id&filterOperator=in&filterValue=ann&filterValue=ben&sortBy=email",
		"filterField=nothing&filterValue=1",
	])
		await list(query);
	await list("", "ann");
	const admin = (path: string, body: object, who = "boss") =>
		ask(who, "POST", `/admin/${path}`, body);
	await ask("boss", "GET", "/admin/get-user?id=ann");
	await admin("create-user", {
		name: "Made",
		email: "Made@sql8.test",
		password,
		role: "user",
		data: { locale: "de" },
	});
	await admin("create-user", {
		name: "Made",
		email: "made@sql8.test",
		password,
	});
	await admin(
		"create-user",
		{ name: "No", email: "no@sql8.test", password },
		"ann",
	);
	await stored('"user"', "name = 'Made'");
	await old('"user"', "account");
	await admin("set-role", { userId: "cy", role: "admin" });
	await admin("set-role", { userId: "ann", role: "admin" }, "ann");
	await admin("set-role", { userId: "cy", role: "user" });
	await admin("update-user", { userId: "cy", data: { name: "Cy" } });
	await admin("set-user-password", {
		userId: "ben",
		newPassword: "new password",
	});
	await stored("account");
	await admin("ban-user", {
		userId: "ben",
		banReason: "spam",
		banExpiresIn: 3600,
	});
	await admin("ban-user", { userId: "boss" });
	await stored('"user"');
	await stored("session");
	const signIn = () =>
		ask(null, "POST", "/sign-in/email", {
			email: "ben@sql8.test",
			password: "new password",
		});
	await signIn();
	await ask("ben", "GET", "/get-session");
	await pg`UPDATE "user" SET ban_expires = ${inHours(-0.5)} WHERE id = 'ben'`;
	await signIn();
	await stored('"user"', "id = 'ben'");
	await admin("ban-user", { userId: "ben" });
	await signIn();
	await admin("unban-user", { userId: "ben" });
	await signIn();
	await stored('"user"', "id = 'ben'");
	await admin("list-user-sessions", { userId: "ben" });
	const [{ token }] = await pg`SELECT token FROM session WHERE user_id = 'ben'`;
	await admin("revoke-user-session", { sessionToken: token });
	await admin("revoke-user-sessions", { userId: "cy" });
	await stored("session");
	const web = browser();
	await pg`UPDATE account SET user_id = 'boss', account_id = 'boss' WHERE user_id = 'ben'`;
	await web.go(null, "POST", "/sign-in/email", {
		email: "boss@sql8.test",
		password: "new password",
	});
	await web.go(null, "POST", "/admin/impersonate-user", { userId: "ann" });
	await web.go(null, "GET", "/get-session");
	await stored("session");
	await web.go(null, "POST", "/admin/stop-impersonating", {});
	await web.go(null, "GET", "/get-session");
	await admin("remove-user", { userId: "boss" });
	await admin("remove-user", { userId: "ann" });
	await admin("remove-user", { userId: "ann" });
	for (const table of ['"user"', "account", "session"]) await stored(table);
	expect(said()).toMatchSnapshot();
});

test("J2 lists filtered by a date or by one value to leave out, which Drizzle's adapter refused", async () => {
	await empty();
	await people(["boss", { role: "admin" }], ["ann", { banned: true }]);
	await pg`UPDATE "user" SET created_at = '2020-01-02 23:30:00' WHERE id = 'ann'`;
	const found = async (query: string) =>
		(
			await ask("boss", "GET", `/admin/list-users?sortBy=email&${query}`)
		).json.users.map(({ id }: { id: string }) => id);
	const at = "filterField=createdAt&filterOperator=gt&filterValue=";
	expect(await found(`${at}2020-01-02T23:29:59.000Z`)).toEqual(["ann"]);
	expect(await found(`${at}2020-01-02T23:30:01.000Z`)).toEqual([]);
	expect(await found(`${at}never`)).toEqual([]);
	expect(
		await found("filterField=id&filterOperator=not_in&filterValue=ann"),
	).toEqual(["boss"]);
	said();
});

test("J3 every table and column that Better Auth asks for is there, and no other has to be filled", async () => {
	const { getAuthTables } = await import("better-auth/db");
	const { auth } = await load("auth.ts");
	// Better Auth's own comparison would refuse every request after a difference.
	expect(auth.options.advanced.database.validateSchema).toBe(false);
	const columns =
		await pg`SELECT table_name AS "table", column_name AS "column",
			is_nullable = 'NO' AND column_default IS NULL AS required
		FROM information_schema.columns WHERE table_schema = 'public'`;
	const wrong: string[] = [];
	for (const { modelName, fields } of Object.values(
		getAuthTables(auth.options),
	)) {
		const written = Object.entries(fields).map(
			([name, field]) => field.fieldName || name,
		);
		const stored = columns.filter(({ table }) => table === modelName);
		for (const name of written)
			if (!stored.some(({ column }) => column === name))
				wrong.push(`${modelName}.${name} is not there`);
		for (const { column, required } of stored)
			if (required && column !== "id" && !written.includes(column))
				wrong.push(`${modelName}.${column} is never written`);
	}
	expect(wrong).toEqual([]);
});

// ---- The two routes of `index.ts` that ask the database themselves. ----

const boards = async () => {
	await org();
	await pg`INSERT INTO organization (id, name, slug, created_at) VALUES ('o', 'O', 'o', ${AT}), ('p', 'P', 'p', ${AT})`;
	await pg`INSERT INTO organization_member (id, organization_id, user_id, role, joined_at)
		VALUES ('m-ann', 'o', 'ann', 'member', ${AT}), ('m-ben', 'o', 'ben', 'owner', ${AT}), ('m-eve', 'p', 'eve', 'owner', ${AT})`;
	await pg`INSERT INTO board (id, name, slug, organization_id, org_privilege, is_public)
		VALUES ('open', 'open', 'open', 'o', NULL, false), ('hidden', 'hidden', 'hidden', 'o', 'none', false),
			('public', 'public', 'public', 'o', 'none', true)`;
};
const status = async (who: string | null, path: string, env?: object) =>
	(
		await api(
			path,
			{ headers: who ? { authorization: `Bearer tok-${who}` } : {} },
			env,
		)
	).status;

test("K1 an image: who may see its board sees it, and anybody one of a repo", async () => {
	await boards();
	const files = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () =>
			new Response("bytes", { headers: { "content-type": "image/png" } }),
	});
	const restore = env({
		S3_ENDPOINT: files.url.origin,
		S3_BUCKET: "b",
		S3_ACCESS_KEY_ID: "k",
		S3_SECRET_ACCESS_KEY: "s",
	});
	try {
		await pg`INSERT INTO repo (id, organization_id, provider, owner, name, url)
			VALUES ('r', 'o', 'github', 'own', 'rep', 'https://github.com/own/rep')`;
		for (const [id, board, repo] of [
			["open", "open", null],
			["hidden", "hidden", null],
			["public", "public", null],
			["repo", null, "r"],
		])
			await pg`INSERT INTO asset (id, organization_id, board_id, repo_id, object_key, filename, mime_type, size, kind, surface)
				VALUES (${id}, 'o', ${board}, ${repo}, ${`key-${id}`}, 'a.png', 'image/png', 5, 'image', 'description')`;
		const seen: Record<string, number[]> = {};
		for (const who of [null, "ann", "ben", "eve"]) {
			const list: number[] = [];
			for (const id of ["open", "hidden", "public", "repo", "gone"])
				list.push(await status(who, `/asset/${id}`));
			seen[who ?? "-"] = list;
		}
		expect(seen).toMatchSnapshot();
		const image = await api("/asset/repo");
		expect(await image.text()).toBe("bytes");
		expect(image.headers.get("cache-control")).toBe("private, max-age=120");
		expect(image.headers.get("content-disposition")).toContain("a.png");
		const shown = await api("/asset/public", {
			headers: { authorization: "Bearer tok-ben" },
		});
		expect(shown.headers.get("cache-control")).toBe("public, max-age=300");
	} finally {
		restore();
		files.stop(true);
	}
});

test("K2 a board's live connection is for who may see the board", async () => {
	await boards();
	const server = { upgrade: () => true };
	const seen: Record<string, number[]> = {};
	for (const who of [null, "ann", "ben", "eve"]) {
		const list: number[] = [];
		for (const id of ["open", "hidden", "gone"])
			list.push(await status(who, `/ws/${id}`, server));
		seen[who ?? "-"] = list;
	}
	expect(seen).toMatchSnapshot();
});

test("a device code is a placeholder also when it has no digit in it", () => {
	names.clear();
	const code = "JULLnudSnxGySQaDOqFMYHJPymYqyzCHzklLtroG";
	expect(plain(`{"device_code":"${code}","id":"${"a".repeat(32)}"}`)).toBe(
		'{"device_code":"<id 1>","id":"<id 2>"}',
	);
});

test("two browsers record their requests in the order they were made", async () => {
	said();
	// The first answer is held until the second answer is ready (and its
	// handler has had a turn to hand it back), so an arrival-order recorder
	// would record the second first.
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const slow = {
		...open,
		handler: async (request: Request) => {
			const response = await open.handler(request);
			if (request.url.includes("slow=1")) {
				await held;
				return response;
			}
			setTimeout(release, 20);
			return response;
		},
	};
	const first = browser(() => slow);
	const second = browser(() => slow);
	const answers = await Promise.all([
		first.go(null, "GET", "/get-session?slow=1"),
		second.go(null, "GET", "/get-session?fast=1"),
	]);
	expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
	const transcript = said();
	expect(transcript).toContain("GET /get-session?slow=1");
	expect(transcript).toContain("GET /get-session?fast=1");
	expect(transcript.indexOf("GET /get-session?slow=1")).toBeLessThan(
		transcript.indexOf("GET /get-session?fast=1"),
	);
});
