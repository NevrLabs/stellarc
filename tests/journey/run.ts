/** One journey through the whole product: Stellarc Auth, the server and the
 * Gateway as separate production processes over HTTPS, in a real browser, on a
 * PostgreSQL that is deleted afterwards. See README.md beside this file. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type BrowserContext, chromium, type Page } from "@playwright/test";
import { hashPassword } from "better-auth/crypto";
import postgres from "postgres";
import { authApps } from "../../apps/stellarc-auth/src/apps";
// Nobody here asks the real list of stolen passwords.
import {
	standInArgs,
	standInEnv,
} from "../../apps/stellarc-auth/src/breach-fixture";
import { openDatabase } from "../../apps/stellarc-auth/src/db";
import { loadSecrets } from "../../apps/stellarc-auth/src/secrets";

/** The whole journey. Each step is walked, or a shortcut says why not. */
const PLAN = [
	"set up empty databases, start every service, the first owner signs in",
	"a second factor",
	"create an organization",
	"invite a person",
	"give them a role",
	"they read data and call the Gateway",
	"take the role away",
	"remove, deactivate, sign out",
	"back up, restore, sign in again",
];
/** What a person can't do yet, by step. Printed after every run. Make one real:
 * delete its line and what the script did instead. Never add one for something
 * that works today. */
const SHORTCUTS = {
	"first-app": [
		1,
		"the first app is registered with the owner's database login: signing in needs an app, and registering one needs a sign-in",
	],
	catalog: [
		1,
		"the script registers each app's permissions with that app's secret: neither service does it itself",
	],
	"server-login": [
		1,
		"the server's database login owns its tables, because it migrates when it starts: there is no runtime role for it",
	],
	"owner-pages": [
		1,
		"the owner has no pages at Stellarc Auth: the script calls the management routes from their browser",
	],
	kaneo: [1, "the server runs without Kaneo (STELLARC_KANEO=off)"],
	"gateway-console": [
		1,
		"the Gateway's own console sign-in is not walked: it needs Zitadel, and gets addresses that don't exist",
	],
	"second-factor": [2, "there is no second factor"],
	invitation: [
		4,
		"a link makes an account for an organization's first owner only, until invitations are mailed, so no mail catcher either",
	],
	"web-app": [
		6,
		"the page reads the server directly: the web app can't sign in yet",
	],
	data: [6, "the data they read is written with SQL"],
	"gateway-token": [
		6,
		"the script gets their Gateway token with the Gateway's own secret: no tool can sign a person in yet",
	],
	model: [
		6,
		"the Gateway answers from its built-in fixture: no model provider is set",
	],
} as const satisfies Record<string, readonly [number, string]>;
const taken = new Set<string>();
const shortcut = (name: keyof typeof SHORTCUTS) => void taken.add(name);

const walked = new Set<number>();
async function step(number: number, run: () => Promise<unknown>) {
	const began = Date.now();
	const name = `${number}. ${PLAN[number - 1]}`;
	try {
		await run();
	} catch (error) {
		console.error(`FAIL ${name}`);
		throw error;
	}
	walked.add(number);
	const short = Object.values(SHORTCUTS).filter(([n]) => n === number).length;
	console.log(
		`PASS ${name} (${((Date.now() - began) / 1000).toFixed(1)} s${short ? `, shortcuts: ${short}` : ""})`,
	);
}

const REPO = resolve(import.meta.dir, "../..");
const PG = process.env.PG_BIN ?? "/usr/lib/postgresql/16/bin";
const root = mkdtempSync(join(tmpdir(), "stellarc-journey-"));
const address = (name: string) => `https://${name}.stellarc.test:14443`;
const [APP, AUTH, GATEWAY, TOOL] = ["app", "auth", "gateway", "tool"].map(
	address,
);
/** The organization's id, which Stellarc Auth chooses in step 3. */
let ORG = "";
/** Every one is new for this run, and none may turn up in a log. */
const secrets = new Set<string>();
const secret = () => {
	const value = randomBytes(24).toString("hex");
	secrets.add(value);
	return value;
};
/** Whatever lets someone in and passes the front: OAuth codes, cookies, and the
 * credentials the services and people send. Shorter ones are flags, like "true". */
function keepSecrets({ headers }: Request, query: URLSearchParams) {
	const cookies = (headers.get("cookie") ?? "").split("; ");
	for (const value of [
		query.get("code"),
		headers.get("authorization")?.split(" ")[1],
		...cookies.map((cookie) => cookie.slice(cookie.indexOf("=") + 1)),
	])
		if (value && value.length >= 20) secrets.add(value);
}

const children: Bun.Subprocess[] = [];
process.on("exit", () => {
	// Each is its own process group: `bun run` starts another process.
	for (const { pid } of children)
		try {
			process.kill(-pid, "SIGKILL");
		} catch {}
	try {
		execFileSync(
			`${PG}/pg_ctl`,
			["-D", `${root}/data`, "-m", "immediate", "stop"],
			{ stdio: "ignore" },
		);
	} catch {}
	rmSync(root, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => process.exit(1));

/** A command as an operator types it, in its package, with only this
 * environment. */
function run(
	name: string,
	cwd: string,
	command: string[],
	env: Record<string, string>,
	stdin = "",
) {
	const child = Bun.spawn([process.execPath, ...command], {
		cwd: join(REPO, cwd),
		env: {
			PATH: process.env.PATH,
			HOME: root,
			NODE_ENV: "production",
			NODE_EXTRA_CA_CERTS: `${root}/cert.pem`,
			...env,
		},
		detached: true,
		stdin: new Blob([stdin]),
		stdout: Bun.file(join(root, `${name}.log`)),
		stderr: Bun.file(join(root, `${name}.err`)),
	});
	children.push(child);
	return child;
}
async function finished(name: string, child: Bun.Subprocess) {
	assert.equal(await child.exited, 0, `${name} failed`);
}
async function up(name: string, child: Bun.Subprocess, origin: string) {
	for (let i = 0; i < 150; i++) {
		assert.equal(child.exitCode, null, `${name} stopped while starting`);
		if (
			await call(`${origin}/health`).then(
				(r) => r.ok,
				() => false,
			)
		)
			return;
		await Bun.sleep(200);
	}
	throw new Error(`${name} did not start`);
}
/** From outside, through the front, trusting only its certificate. */
const call = (url: string, init: RequestInit = {}) =>
	fetch(url, {
		redirect: "manual",
		signal: AbortSignal.timeout(15_000),
		tls: { ca: readFileSync(`${root}/cert.pem`, "utf8") },
		...init,
	});
async function ok(response: Response) {
	const text = await response.text();
	assert(response.ok, `${response.status} ${text.slice(0, 200)}`);
	return JSON.parse(text);
}

type App = {
	client_id: string;
	client_secret: string;
	audience: string;
	/** Which Stellarc Auth made it: the services take no other. */
	instance: string;
};
const token = async (app: App, form: Record<string, string>) => {
	const { access_token } = await ok(
		await call(`${AUTH}/api/auth/oauth2/token`, {
			method: "POST",
			headers: {
				authorization: `Basic ${btoa(`${app.client_id}:${app.client_secret}`)}`,
			},
			body: new URLSearchParams({ ...form, resource: app.audience }),
		}),
	);
	return access_token as string;
};
async function registerCatalog(name: string, app: App, permission: string) {
	shortcut("catalog");
	const bearer = await token(app, {
		grant_type: "client_credentials",
		scope: "apps:register",
	});
	await ok(
		await call(`${AUTH}/v1/apps/${name}/manifest`, {
			method: "PUT",
			headers: {
				authorization: `Bearer ${bearer}`,
				"content-type": "application/json",
				"if-match": "*",
			},
			body: JSON.stringify({ permissions: [permission] }),
		}),
	);
}

/** Someone with a browser of their own. */
type Person = {
	id: string;
	password: string;
	context: BrowserContext;
	page: Page;
	/** What they held once: kept, as a thief would. */
	cookie: string;
	bearer: string;
};
const email = (id: string) => `${id}@identity.invalid`;
async function submitPassword({ id, page, password }: Person) {
	await page.goto(`${APP}/auth/sign-in?return=/health`);
	assert.equal(new URL(page.url()).origin, AUTH, "asked for a password");
	await page.getByLabel("Email").fill(email(id));
	await page.getByLabel("Password").fill(password);
	const [answer] = await Promise.all([
		page.waitForResponse((r) => r.request().method() === "POST"),
		page.getByRole("button", { name: "Sign in" }).click(),
	]);
	return answer.status();
}
/** Keeps the server's cookie that their browser has now, as a thief would. */
async function keepCookie(someone: Person) {
	const cookie = (await someone.context.cookies(APP)).find(
		({ name }) => name === "__Host-stellarc",
	);
	assert(cookie, "a session cookie");
	// The session key inside it, which the server sends to Stellarc Auth.
	const body = Buffer.from(cookie.value.split(".")[0], "base64url");
	const [, , key] = JSON.parse(body.toString());
	assert(key.length >= 20, "a session key in the cookie");
	secrets.add(key);
	someone.cookie = `${cookie.name}=${cookie.value}`;
}
/** Asks the server for the org's data, with the cookie they had. */
async function readData({ cookie }: Person) {
	const response = await call(`${APP}${shape()}`, {
		headers: { cookie, "sec-fetch-site": "same-origin" },
	});
	const text = await response.text();
	if (response.ok) assert(text.includes(row), "the data they should see");
	return response.status;
}
/** Asks the Gateway for a completion, with the token they had. */
async function callGateway({ bearer }: Person) {
	const response = await call(`${GATEWAY}/v1/chat/completions`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${bearer}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			model: "local-fixture",
			stream: true,
			messages: [{ role: "user", content: "hello" }],
		}),
	});
	const text = await response.text();
	if (response.ok) assert(text.includes("[DONE]"), "a finished completion");
	return response.status;
}
/** The same permission, for asking again and again without running a model. */
const listModels = async ({ bearer }: Person) =>
	(
		await call(`${GATEWAY}/v1/models`, {
			headers: { authorization: `Bearer ${bearer}` },
		})
	).status;
const shape = () => `/orgs/${ORG}/v1/shape?table=sync_probe&offset=-1`;
const row = `row ${randomBytes(8).toString("hex")}`;

/** Both services must refuse them within 70 seconds of `since`, with exactly this
 * answer. A 503 is neither a refusal nor a yes, so it only costs time. */
async function cutOff(
	person: Person,
	since: number,
	server: number,
	gateway: number,
) {
	const refused = async (
		name: string,
		ask: (person: Person) => Promise<number>,
		expected: number,
	) => {
		for (;;) {
			const status = await ask(person);
			const seconds = Math.round((Date.now() - since) / 1000);
			assert(
				seconds <= 70,
				`${name} answers ${person.id} ${status} after ${seconds} s`,
			);
			if (status === expected)
				return console.log(
					`     ${person.id}: ${name} answers ${status} after ${seconds} s`,
				);
			if (status !== 503)
				assert.equal(status, 200, `${name}, asked by ${person.id}`);
			await Bun.sleep(2000);
		}
	};
	await Promise.all([
		refused("the server", readData, server),
		refused("the Gateway", listModels, gateway),
	]);
	assert.equal(await callGateway(person), gateway, `${person.id}'s call`);
}

async function journey() {
	for (const origin of [APP, AUTH, GATEWAY, TOOL]) {
		const { hostname } = new URL(origin);
		const found = await lookup(hostname).catch(() => undefined);
		assert.equal(
			found?.address,
			"127.0.0.1",
			`${hostname} must be 127.0.0.1 in /etc/hosts (see tests/journey/README.md)`,
		);
	}
	// Something else there could answer for a service that never started.
	for (const port of [1438, 1439, 3000, 5439, 14443]) {
		const used = await Bun.connect({
			hostname: "127.0.0.1",
			port,
			socket: { data() {} },
		}).then(
			(socket) => {
				socket.end();
				return true;
			},
			() => false,
		);
		assert(!used, `port ${port} is in use (see tests/journey/README.md)`);
	}
	execFileSync(
		"openssl",
		[
			...["req", "-x509", "-newkey", "ec", "-nodes", "-days", "2"],
			...["-pkeyopt", "ec_paramgen_curve:prime256v1"],
			...["-subj", "/CN=stellarc.test"],
			...["-addext", "subjectAltName=DNS:*.stellarc.test"],
			...["-keyout", `${root}/key.pem`, "-out", `${root}/cert.pem`],
		],
		{ stdio: "ignore" },
	);
	/** What Stellarc Auth answered to authorize: a page can't see it. */
	const authorized: number[] = [];
	// What a proxy in front does: TLS, and the Host the browser sent.
	const ports: Record<string, number> = {
		[APP]: 3000,
		[AUTH]: 1439,
		[GATEWAY]: 1438,
	};
	Bun.serve({
		port: 14443,
		hostname: "127.0.0.1",
		idleTimeout: 60,
		tls: {
			key: Bun.file(`${root}/key.pem`),
			cert: Bun.file(`${root}/cert.pem`),
		},
		async fetch(request) {
			const { origin, pathname, search, searchParams } = new URL(request.url);
			keepSecrets(request, searchParams);
			if (origin === TOOL) return new Response("Back in your tool.");
			const answer = await fetch(
				`http://127.0.0.1:${ports[origin]}${pathname}${search}`,
				{
					method: request.method,
					headers: request.headers,
					body: request.body ? await request.arrayBuffer() : undefined,
					redirect: "manual",
				},
			).catch(() => new Response("Bad gateway", { status: 502 }));
			if (pathname === "/api/auth/oauth2/authorize")
				authorized.push(answer.status);
			return answer;
		},
	});
	/** Where telemetry and the Gateway's audit export go. */
	let telemetry = "";
	const collector = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			// Not `+= await`: that would lose what arrives in the meantime.
			const text = await request.text();
			telemetry += text;
			return Response.json({});
		},
	});
	const OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;

	const logins = {
		owner: secret(),
		stellarc_auth_runtime: secret(),
		stellarc_gateway_runtime: secret(),
		stellarc_api: secret(),
	};
	const dsn = (login: keyof typeof logins, database: string) =>
		`postgres://${login}:${logins[login]}@127.0.0.1:5439/${database}`;
	const asOwner = (database: string) =>
		postgres(dsn("owner", database), {
			max: 2,
			onnotice: () => {},
			connection: { application_name: "journey" },
		});
	const authSecret = secret();
	const authEnv = {
		STELLARC_AUTH_ORIGIN: AUTH,
		STELLARC_AUTH_SECRET: authSecret,
	};
	const browser = await chromium.launch({
		// Playwright's own, or else the machine's.
		executablePath: existsSync(chromium.executablePath())
			? undefined
			: "/usr/bin/chromium",
		args: ["--no-sandbox"],
	});
	const person = async (id: string): Promise<Person> => {
		const context = await browser.newContext({ ignoreHTTPSErrors: true });
		const page = await context.newPage();
		return { id, password: secret(), context, page, cookie: "", bearer: "" };
	};
	const owner = await person("owner");
	/** The first owner of the organization, by the owner's invitation. */
	const vera = await person("vera");
	/** What someone's own page at Stellarc Auth would send, if it had one. */
	const manageAs = async (
		{ page }: Person,
		method: string,
		path: string,
		body: unknown,
		condition: Record<string, string> = {},
	) => {
		shortcut("owner-pages");
		// Two steps manage at once: going there again would end what the other asked.
		if (page.url() !== `${AUTH}/health`) await page.goto(`${AUTH}/health`);
		const answer = await page.evaluate(
			async ([method, path, body, headers]) => {
				const r = await fetch(path, {
					method,
					headers: JSON.parse(headers),
					body,
				});
				return { ok: r.ok, status: r.status, text: await r.text() };
			},
			[
				method,
				path,
				JSON.stringify(body),
				JSON.stringify({ "content-type": "application/json", ...condition }),
			],
		);
		assert(answer.ok, `${method} ${path}: ${answer.status} ${answer.text}`);
		return JSON.parse(answer.text);
	};
	const manage = (
		method: string,
		path: string,
		body: unknown,
		condition?: Record<string, string>,
	) => manageAs(owner, method, path, body, condition);
	/** `by` makes a link, and whoever it is for opens it and types their password. */
	const invite = async (
		by: Person,
		{ id, page, password }: Person,
		role: string,
		name?: string,
	) => {
		const { link } = await manageAs(by, "POST", `/v1/orgs/${ORG}/invitations`, {
			email: email(id),
			roles: [role],
		});
		secrets.add(new URL(link).searchParams.get("token") ?? "");
		await page.goto(link);
		if (name) await page.getByLabel("Your name").fill(name);
		await page.getByLabel(/password/i).fill(password);
		await page.getByRole("button", { name: "Accept" }).click();
		await page.getByRole("heading", { name: "You are in" }).waitFor();
	};
	let auth!: postgres.Sql;
	/** Starts Stellarc Auth: twice in step 9, and refused in between. */
	const runAuth = (name: string) =>
		run(name, "apps/stellarc-auth", [...standInArgs, "src/main.ts"], {
			...authEnv,
			...standInEnv,
			STELLARC_AUTH_DATABASE_URL: dsn("stellarc_auth_runtime", "auth"),
		});
	let authService!: Bun.Subprocess;
	let ownerId = "";
	let gatewayApp!: App;

	await step(1, async () => {
		await Bun.write(`${root}/password`, logins.owner);
		execFileSync(
			`${PG}/initdb`,
			[
				...["-D", `${root}/data`, "-U", "owner", "-A", "scram-sha-256"],
				...["--pwfile", `${root}/password`, "--no-locale", "-E", "UTF8"],
				"--no-sync",
			],
			{ stdio: "ignore" },
		);
		execFileSync(
			`${PG}/pg_ctl`,
			[
				...["-D", `${root}/data`, "-l", `${root}/postgres.log`, "-w"],
				...["-o", `-p 5439 -k ${root} -h 127.0.0.1`, "start"],
			],
			{ stdio: "ignore" },
		);
		shortcut("server-login");
		const setup = asOwner("postgres");
		for (const [login, password] of Object.entries(logins))
			if (login !== "owner")
				await setup.unsafe(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'`);
		await setup`CREATE DATABASE auth`;
		await setup`CREATE DATABASE gateway`;
		await setup`CREATE DATABASE kernel OWNER stellarc_api`;
		await setup.end();

		shortcut("gateway-console");
		const gatewayEnv = {
			GATEWAY_ORIGIN: GATEWAY,
			GATEWAY_AUTH_SECRET: secret(),
			GATEWAY_OIDC_ISSUER: "https://zitadel.invalid",
			GATEWAY_OIDC_CLIENT: "journey",
			GATEWAY_OIDC_SECRET: secret(),
			GATEWAY_OIDC_AUTHORIZE: "https://zitadel.invalid/authorize",
			GATEWAY_OIDC_TOKEN: "https://zitadel.invalid/token",
			GATEWAY_OIDC_JWKS: "https://zitadel.invalid/keys",
		};
		const migrateGateway = (stellarcAuth: Record<string, string>) =>
			finished(
				"the Gateway's migration",
				run(
					"gateway-migrate",
					"apps/stellarc-gateway",
					["../../packages/core-auth/src/migrate.ts"],
					{
						...gatewayEnv,
						...stellarcAuth,
						GATEWAY_OWNER_DATABASE_URL: dsn("owner", "gateway"),
						GATEWAY_BOOTSTRAP_SUBJECT: "journey-operator",
						GATEWAY_RUNTIME_ROLE: "stellarc_gateway_runtime",
					},
				),
			);
		await Promise.all([
			finished(
				"Stellarc Auth's migration",
				run(
					"auth-migrate",
					"apps/stellarc-auth",
					[...standInArgs, "src/migrate.ts"],
					{
						...authEnv,
						...standInEnv,
						STELLARC_AUTH_OWNER_DATABASE_URL: dsn("owner", "auth"),
						STELLARC_AUTH_PLATFORM_ORG: "platform",
						STELLARC_AUTH_RUNTIME_ROLE: "stellarc_auth_runtime",
						STELLARC_AUTH_OWNER_EMAIL: email("owner"),
					},
					owner.password,
				),
			),
			// The first time without Stellarc Auth: the Gateway is no app there yet.
			migrateGateway({}),
		]);

		auth = asOwner("auth");
		[{ id: ownerId }] = await auth`
			SELECT id FROM "user" WHERE email = ${email("owner")}`;
		const { sql } = await openDatabase(dsn("owner", "auth"), {
			applicationName: "journey",
			maxConnections: 2,
		});
		const { hashClientSecret } = await loadSecrets(sql, authSecret);
		const store = authApps(sql, {
			issuerOrigin: AUTH,
			hashSecret: async (value) => hashClientSecret(value),
		});
		shortcut("first-app");
		// The store takes nobody's word for who asks, so they get a session.
		await auth`
			INSERT INTO session(id, token, "userId", "expiresAt", "createdAt", "updatedAt")
			VALUES ('first-app', ${secret()}, ${ownerId}, now() + interval '1 minute', now(), now())`;
		const kernel: App = await store.provisionApp(
			{ sub: ownerId, sid: "first-app" },
			{
				app: "kernel",
				audience: "https://kernel.stellarc.test",
				redirects: [`${APP}/auth/callback`],
			},
		);
		await auth`DELETE FROM session WHERE id = 'first-app'`;
		secrets.add(kernel.client_secret);

		authService = runAuth("auth");
		await up("Stellarc Auth", authService, AUTH);
		shortcut("kaneo");
		await up(
			"the server",
			run("server", "apps/stellarc-api", ["run", "start"], {
				DATABASE_URL: dsn("stellarc_api", "kernel"),
				KERNEL_ORIGIN: APP,
				KERNEL_STELLARC_AUTH_ORIGIN: AUTH,
				KERNEL_STELLARC_AUTH_AUDIENCE: kernel.audience,
				KERNEL_STELLARC_AUTH_CLIENT_ID: kernel.client_id,
				KERNEL_STELLARC_AUTH_CLIENT_SECRET: kernel.client_secret,
				KERNEL_STELLARC_AUTH_INSTANCE: kernel.instance,
				STELLARC_KANEO: "off",
				OTEL_EXPORTER_OTLP_ENDPOINT,
			}),
			APP,
		);

		// The owner is signed in at Stellarc Auth from here on. The server lets
		// nobody in before the app is allowed to keep browser sessions.
		assert.equal(await submitPassword(owner), 303);
		await owner.page.waitForURL(`${APP}/auth/callback?**`);
		await manage("PATCH", "/v1/apps/kernel/settings", { app_sessions: true });
		await owner.page.goto(`${APP}/auth/sign-in?return=/health`);
		assert.equal(owner.page.url(), `${APP}/health`, "the owner is signed in");

		gatewayApp = await manage("POST", "/v1/apps", {
			app: "gateway",
			audience: "https://gateway.stellarc.test",
			redirects: [`${TOOL}/callback`],
		});
		secrets.add(gatewayApp.client_secret);
		await registerCatalog("kernel", kernel, "kernel:shape:read");
		await registerCatalog("gateway", gatewayApp, "gateway:llm:stream");
		const gatewayAuth = {
			GATEWAY_STELLARC_AUTH_ORIGIN: AUTH,
			GATEWAY_STELLARC_AUTH_AUDIENCE: gatewayApp.audience,
			GATEWAY_STELLARC_AUTH_CLIENT_ID: gatewayApp.client_id,
			GATEWAY_STELLARC_AUTH_CLIENT_SECRET: gatewayApp.client_secret,
			GATEWAY_STELLARC_AUTH_INSTANCE: gatewayApp.instance,
		};
		await migrateGateway(gatewayAuth);
		await up(
			"the Gateway",
			run("gateway", "apps/stellarc-gateway", ["run", "start"], {
				...gatewayEnv,
				GATEWAY_DATABASE_URL: dsn("stellarc_gateway_runtime", "gateway"),
				...gatewayAuth,
				OTEL_EXPORTER_OTLP_ENDPOINT,
			}),
			GATEWAY,
		);
	});

	shortcut("second-factor");

	await step(3, async () => {
		({ id: ORG } = await manage("POST", "/v1/orgs", { name: "Lantern Works" }));
		await invite(owner, vera, "owner", "Vera");
		assert.equal(await submitPassword(vera), 303, "vera signs in");
		await vera.page.waitForURL(`${APP}/health`);
		await manage(
			"PUT",
			`/v1/orgs/${ORG}/ceiling`,
			{ permissions: ["gateway:llm:stream", "kernel:shape:read"] },
			{ "if-match": "*" },
		);
	});

	// One loses the role, one the membership, one the account, one signs out;
	// one keeps everything, or a service that refuses everyone would pass.
	const people = await Promise.all(
		["mira", "theo", "nadia", "omar", "ines"].map(person),
	);
	const [mira, theo, nadia, omar, ines] = people;
	await step(4, async () => {
		shortcut("invitation");
		const file = join(root, "people.json");
		const users = await Promise.all(
			people.map(async ({ id, password }) => ({
				ext: id,
				id,
				email: email(id),
				email_verified: true,
				name: id,
				password: await hashPassword(password),
			})),
		);
		writeFileSync(
			file,
			JSON.stringify({ source: "journey", orgs: [], users, members: [] }),
			{ mode: 0o600 },
		);
		await finished(
			"the import",
			run(
				"auth-import",
				"apps/stellarc-auth",
				["src/import.ts", file, "--by", email("owner"), "--apply"],
				{ STELLARC_AUTH_OWNER_DATABASE_URL: dsn("owner", "auth") },
			),
		);
		for (const someone of people) await invite(vera, someone, "member");
	});

	await step(5, async () => {
		await manage(
			"PUT",
			`/v1/orgs/${ORG}/roles/crew`,
			{
				name: "Crew",
				permissions: ["gateway:llm:stream", "kernel:shape:read"],
			},
			{ "if-none-match": "*" },
		);
		for (const { id } of people)
			await manageAs(vera, "PATCH", `/v1/orgs/${ORG}/members/${id}/roles`, {
				add: ["crew"],
			});
	});

	await step(6, async () => {
		shortcut("data");
		const kernel = asOwner("kernel");
		await kernel.begin(async (tx) => {
			await tx`SET LOCAL search_path = stellarc`;
			await tx`INSERT INTO org_event_counter(org, seq) VALUES (${ORG}, 1)`;
			await tx`
				INSERT INTO event(org, seq, plugin_type, actor, payload, schema_version, txid)
				VALUES (${ORG}, 1, 'journey:row', 'journey', '{}', 1, pg_current_xact_id()::text::bigint)`;
			await tx`INSERT INTO sync_probe VALUES (${ORG}, 'first', ${row}, 1)`;
		});
		await kernel.end();

		shortcut("web-app");
		shortcut("gateway-token");
		shortcut("model");
		for (const someone of people) {
			const { id, page } = someone;
			assert.equal(await submitPassword(someone), 303);
			await page.waitForURL(`${APP}/health`);
			const seen = await page.evaluate(
				async (paths) =>
					Promise.all(paths.map((path) => fetch(path).then((r) => r.text()))),
				["/auth/session", shape()],
			);
			const session = JSON.parse(seen[0]);
			assert.deepEqual(
				[session.id, session.orgs],
				[id, [{ id: ORG, name: "Lantern Works" }]],
				"who they are, and their one organization",
			);
			assert(seen[1].includes(row), "their page shows the data");
			const named = await page.evaluate(
				([path, body]) =>
					fetch(path, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body,
					}).then((r) => r.text()),
				[`/orgs/${ORG}/v1/principals`, JSON.stringify({ ids: [id, "nobody"] })],
			);
			assert.deepEqual(
				JSON.parse(named).principals,
				[{ id, name: id, picture: null, active: true }],
				"their page learns who is in the organization",
			);
			await keepCookie(someone);

			const verifier = secret();
			const state = secret();
			const authorize = `${AUTH}/api/auth/oauth2/authorize?${new URLSearchParams(
				{
					response_type: "code",
					client_id: gatewayApp.client_id,
					redirect_uri: `${TOOL}/callback`,
					scope: "openid",
					state,
					code_challenge: createHash("sha256")
						.update(verifier)
						.digest("base64url"),
					code_challenge_method: "S256",
					resource: gatewayApp.audience,
				},
			)}`;
			await page.goto(authorize);
			const back = new URL(page.url());
			assert.equal(back.origin, TOOL, "back in the tool, with no password");
			// The same address again, but not as a page: the tool is a host under
			// the same domain, so the browser sends her cookie along.
			if (someone === mira)
				for (const how of ["img", "iframe", "fetch"]) {
					authorized.length = 0;
					await page.evaluate(
						([how, src]) => {
							if (how === "fetch")
								fetch(src, { mode: "no-cors", credentials: "include" });
							else
								document.body.append(
									Object.assign(document.createElement(how), { src }),
								);
						},
						[how, authorize],
					);
					for (let i = 0; i < 50 && !authorized.length; i++)
						await Bun.sleep(100);
					assert.deepEqual(authorized, [403], `authorize as ${how}`);
				}
			assert.equal(back.searchParams.get("state"), state);
			someone.bearer = await token(gatewayApp, {
				grant_type: "authorization_code",
				code: back.searchParams.get("code") ?? "",
				redirect_uri: `${TOOL}/callback`,
				code_verifier: verifier,
			});
		}
		for (const someone of people) {
			assert.equal(await readData(someone), 200, `${someone.id}'s data`);
			assert.equal(await callGateway(someone), 200, `${someone.id}'s call`);
		}

		// Here, because a service closes connections it has not used for a while.
		const connected = await auth`
			SELECT DISTINCT datname, usename FROM pg_stat_activity
			WHERE backend_type = 'client backend' AND application_name <> 'journey'
			ORDER BY datname`;
		assert.deepEqual(
			connected.map((c) => `${c.usename} in ${c.datname}`),
			[
				"stellarc_auth_runtime in auth",
				"stellarc_gateway_runtime in gateway",
				"stellarc_api in kernel",
			],
			"each service uses its own database login, and never the owner's",
		);
	});

	// Both at once: a service may reuse an answer for a minute, and one wait is
	// enough for all four.
	await Promise.all([
		step(7, async () => {
			const since = Date.now();
			await manageAs(vera, "PATCH", `/v1/orgs/${ORG}/members/mira/roles`, {
				remove: ["crew"],
			});
			await cutOff(mira, since, 403, 403);
		}),
		step(8, async () => {
			const since = Date.now();
			await manageAs(vera, "DELETE", `/v1/orgs/${ORG}/members/theo`, {});
			await manage("POST", "/v1/users/nadia/deactivate", {
				reason: "Left the company",
			});
			await omar.page.goto(`${APP}/health`);
			const ended = await omar.page.evaluate(() =>
				fetch("/auth/sign-out", { method: "POST" }).then((r) => r.text()),
			);
			assert.deepEqual(JSON.parse(ended), { ended: "all" });
			await Promise.all([
				cutOff(theo, since, 403, 403),
				cutOff(nadia, since, 401, 403),
				cutOff(omar, since, 401, 403),
			]);
			// Her sign-in at Stellarc Auth was still open when she was deactivated, and ended
			// with it.
			await nadia.page.goto(`${APP}/auth/sign-in?return=/health`);
			await nadia.page.goto(`${APP}/health`);
			assert.equal(
				await nadia.page.evaluate(() =>
					fetch("/auth/session").then((r) => r.status),
				),
				401,
				"nadia can't get back in without a password either",
			);
			await nadia.context.clearCookies();
			assert.equal(await submitPassword(nadia), 403, "nadia can't sign in");
			assert.equal(
				await submitPassword(omar),
				303,
				"omar can, with a password",
			);
		}),
	]);
	assert.equal(await readData(ines), 200, "ines still reads the data");
	assert.equal(await callGateway(ines), 200, "ines still calls the Gateway");

	await step(9, async () => {
		const dump = join(root, "auth.dump");
		const tool = (program: string, ...args: string[]) =>
			execFileSync(`${PG}/${program}`, args, { stdio: "ignore" });
		tool("pg_dump", "-Fc", "-f", dump, dsn("owner", "auth"));
		// After the backup, which does not know that: ines is signed out.
		await manage("POST", "/v1/users/ines/sessions/end", {
			reason: "Left a browser open",
		});
		await auth.end();
		authService.kill("SIGTERM");
		assert.equal(await authService.exited, 0, "Stellarc Auth stops");
		const args = ["--clean", "--if-exists", "--exit-on-error"];
		tool("pg_restore", ...args, "-d", dsn("owner", "auth"), dump);

		const closed = runAuth("auth-closed");
		// Bounded: a build that starts after all would run until the job's end.
		const ended = await Promise.race([
			closed.exited,
			Bun.sleep(20_000).then(() => 0),
		]);
		if (ended === 0) closed.kill();
		assert.equal(ended, 1, "it does not start on a restored backup");
		assert.match(
			readFileSync(join(root, "auth-closed.err"), "utf8"),
			/database_restored/,
		);
		await finished(
			"opening the backup again",
			run(
				"auth-restored",
				"apps/stellarc-auth",
				["src/instance-command.ts", "restored", "--by", "The journey"],
				{
					...authEnv,
					STELLARC_AUTH_OWNER_DATABASE_URL: dsn("owner", "auth"),
					STELLARC_AUTH_RUNTIME_ROLE: "stellarc_auth_runtime",
				},
			),
		);
		const since = Date.now();
		await up("Stellarc Auth, restored", runAuth("auth-again"), AUTH);
		// The backup had her sessions. They are gone all the same. The Gateway still knows
		// the key that signed her token, and is told that it is no good.
		await cutOff(ines, since, 401, 403);
		// She signs in again, and the services go on with the credentials they have.
		assert.equal(await submitPassword(ines), 303, "ines signs in again");
		await ines.page.waitForURL(`${APP}/health`);
		await keepCookie(ines);
		assert.equal(await readData(ines), 200, "ines reads the data again");
	});

	const written = readdirSync(root)
		.filter((name) => /\.(log|err)$/.test(name))
		.map((name) => [name, readFileSync(join(root, name), "utf8")]);
	for (const [where, text] of [...written, ["telemetry", telemetry]])
		for (const value of secrets)
			assert(!text.includes(value), `a secret in ${where}`);
	for (const service of ["stellarc-api", "stellarc-gateway"])
		assert(telemetry.includes(service), `telemetry from ${service}`);

	const unused = Object.keys(SHORTCUTS).filter((name) => !taken.has(name));
	assert.deepEqual(unused, [], "shortcuts no longer taken: delete their lines");
	const listed = new Set(Object.values(SHORTCUTS).map(([number]) => number));
	const skipped = PLAN.filter(
		(_, i) => !walked.has(i + 1) && !listed.has((i + 1) as never),
	);
	assert.deepEqual(skipped, [], "steps neither walked nor on the list");
}

const began = Date.now();
let code = 0;
try {
	await journey();
} catch (error) {
	code = 1;
	console.error(error);
	for (const name of readdirSync(root).filter((n) => /\.(log|err)$/.test(n))) {
		const text = readFileSync(join(root, name), "utf8").slice(-1500);
		if (text) console.error(`--- ${name}\n${text}`);
	}
}
const list = Object.values(SHORTCUTS);
console.log(`\n${list.length} shortcuts remain:`);
for (const [number, text] of list) console.log(`  step ${number}: ${text}`);
console.log(
	`\n${code ? "FAILED" : "PASSED"}: ${walked.size} of ${PLAN.length} steps walked in ${Math.round((Date.now() - began) / 1000)} s`,
);
process.exit(code);
