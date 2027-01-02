/*
 * The built web app and the real API on one https origin, over a PostgreSQL that
 * is deleted afterwards, for apps/web/e2e/real.spec.ts. Only Stellarc Auth is a
 * stand-in, much like the one in ../bun/tracker-api.test.ts: a sign-in code is
 * its person's name, and a session key starts with it.
 *
 * Needs PostgreSQL 15 or newer (PG_BIN) and openssl.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { Effect } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { foundationHandler } from "../../apps/stellarc-api/src/http";
import { browserSignIn } from "../../apps/stellarc-api/src/sign-in";
import { migrate } from "../../packages/db/src/migrate";
import {
	Authz,
	authzIssuer,
	kernelIssuer,
} from "../../packages/domain/src/authz";
import { ShapeEngine } from "../../packages/sync/src/index";
import { disposablePostgres } from "./postgres";

const PORT = Number(process.argv[2]);
const ORIGIN = `https://localhost:${PORT}`;
const AUTH = `https://127.0.0.1:${PORT}`;
const READ = ["tickets:read"];
const BOTH = [...READ, "tickets:write"];
/** In acme, without signing in here. */
const OTHERS = [
	{ id: "cy", name: "Cyrus Gone", active: false },
	{ id: "zoe", name: "Zoë Quinn", active: true },
];
const ORGS: Record<string, string> = { acme: "Acme", globex: "Globex" };
const PEOPLE: Record<string, { name: string; orgs: Record<string, string[]> }> =
	{
		ann: { name: "Ann Archer", orgs: { acme: BOTH, globex: BOTH } },
		ben: { name: "Ben Boyd", orgs: { acme: BOTH } },
		rea: { name: "Rea Reader", orgs: { acme: READ } },
	};

let db: Awaited<ReturnType<typeof disposablePostgres>> | undefined;
const root = mkdtempSync(join(tmpdir(), "stellarc-web-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, async () => {
		await db?.close();
		process.exit(0);
	});
execFileSync(
	"openssl",
	[
		...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
		...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
		...["-keyout", `${root}/key.pem`, "-out", `${root}/cert.pem`],
	],
	{ stdio: "ignore" },
);

db = await disposablePostgres();
const { sql } = db;
await migrate(sql);

const instance = `inst_${"0a".repeat(16)}`;
const config = {
	app: "kernel",
	origin: AUTH,
	audience: ORIGIN,
	clientId: "client",
	clientSecret: "secret",
	instance,
};
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...(await exportJWK(publicKey)), kid: "one", alg: "EdDSA" };
const machine = await new SignJWT({ instance })
	.setProtectedHeader({ alg: "EdDSA", kid: "one" })
	.setIssuedAt()
	.setExpirationTime("60m")
	.sign(privateKey);
let sessions = 0;
const issuer = kernelIssuer(config, async (input, init) => {
	const path = new URL(String(input)).pathname;
	if (path === "/api/auth/jwks") return Response.json({ keys: [jwk] });
	if (path === "/api/auth/oauth2/token") {
		const code = new URLSearchParams(String(init?.body)).get("code");
		return Response.json({ access_token: code ?? machine });
	}
	const { session, token, org, ids } = JSON.parse(String(init?.body));
	const expires_at = Math.floor(Date.now() / 1000) + 3600;
	if (path === "/v1/sessions")
		return Response.json({
			session: `${token}-${++sessions}-`.padEnd(43, "0"),
			subject: token,
			expires_at,
			sign_out: "all",
			instance,
		});
	const [subject] = String(session).split("-");
	const person = PEOPLE[subject];
	if (path === "/v1/decisions/orgs")
		return Response.json({
			subject,
			name: person.name,
			email: `${subject}@example.com`,
			orgs: Object.keys(person.orgs).map((id) => ({ id, name: ORGS[id] })),
			expires_at,
			instance,
		});
	if (path === "/v1/sessions/end")
		return Response.json({ ended: "all", instance });
	const permissions = person.orgs[org];
	if (permissions && path === "/v1/decisions/principals")
		return Response.json({
			subject,
			org,
			principals: [
				...Object.entries(PEOPLE)
					.filter(([, { orgs }]) => orgs[org])
					.map(([id, { name }]) => ({ id, name, active: true })),
				...(org === "acme" ? OTHERS : []),
			]
				.map((one) => ({ ...one, id: `user:${one.id}`, image: null }))
				.filter(({ id }) => !ids || ids.includes(id)),
			next: null,
			expires_at,
			instance,
		});
	return permissions
		? Response.json({
				subject,
				org,
				permissions: permissions.map((name) => `kernel:${name}`),
				expires_at,
				instance,
			})
		: Response.json({ error: "not_a_member" }, { status: 403 });
});
const browser = browserSignIn(ORIGIN, config, issuer);
const authz = Effect.runSync(
	Authz.pipe(Effect.provide(authzIssuer(issuer, browser))),
);
const api = foundationHandler(
	sql,
	new ShapeEngine(sql),
	authz.authorize,
	undefined,
	undefined,
	undefined,
	authz.principals,
);

const DIST = join(import.meta.dir, "../../apps/web/dist/client");
Bun.serve({
	port: PORT,
	idleTimeout: 60,
	tls: {
		key: Bun.file(`${root}/key.pem`),
		cert: Bun.file(`${root}/cert.pem`),
	},
	async fetch(request) {
		const { pathname, searchParams } = new URL(request.url);
		// Its sign-in page: whoever is picked is let in.
		if (pathname === "/api/auth/oauth2/authorize") {
			const back = (person: string) =>
				`${searchParams.get("redirect_uri")}?code=${person}&state=${searchParams.get("state")}`;
			return new Response(
				Object.entries(PEOPLE)
					.map(([id, { name }]) => `<p><a href="${back(id)}">${name}</a></p>`)
					.join(""),
				{ headers: { "content-type": "text/html" } },
			);
		}
		// Only an import makes files yet, and here there is none: a test sends one.
		if (pathname === "/test/file") {
			const id = crypto.randomUUID();
			const given = Object.fromEntries(searchParams);
			await sql`INSERT INTO file (id, org_id, ticket_id, name, bytes, created_by)
				VALUES (${id}, ${given.org}, ${given.ticket}, ${given.name},
					${Buffer.from(await request.arrayBuffer())}, 'ann')`;
			return new Response(id);
		}
		if (pathname.startsWith("/auth/")) return browser.handle(request);
		if (pathname.startsWith("/orgs/") || pathname === "/health")
			return api.handler(request);
		const path = join(DIST, normalize(pathname));
		for (const file of [path, join(path, "index.html")])
			if (await Bun.file(file).exists()) return new Response(Bun.file(file));
		return new Response("Not found", { status: 404 });
	},
});
console.log(`${ORIGIN} is up`);
