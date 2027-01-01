import assert from "node:assert/strict";
import { Pool } from "pg";
import postgres from "postgres";
import { issuerTokens } from "../../../packages/core-auth/src/issuer-tokens";
import { kernelIssuer } from "../../../packages/domain/src/authz";
import { browserSignIn } from "../../stellarc-api/src/sign-in";
import {
	as,
	authorize,
	build,
	type Client,
	call,
	callback,
	check,
	cookie,
	create,
	createRuntimeRole,
	env,
	expect,
	json,
	live,
	machine,
	manifest,
	migrate,
	mint,
	origin,
	owner,
	ownerDsn,
	provision,
	roleName,
	runtimeDsn,
	scenario,
	secret,
	seed,
	setCeiling,
	setRoleGrants,
	userToken,
	withGateway,
} from "../../stellarc-auth/src/check-harness";
import "../../stellarc-auth/src/breach-fixture";
import { openDatabase } from "../../stellarc-auth/src/db";
import { stellarcAuthApp } from "../../stellarc-auth/src/main";
import { migrateAuth } from "../../stellarc-auth/src/migrate";
import { gatewayApp } from "./main";

// One Stellarc Auth is replaced by another at the same address, under a running
// Gateway and a running server. Every one of them is the real issuer, on
// disposable PostgreSQL; the Gateway's database is made by its own migration.

/** What another installation at this address is called. */
const OTHER = `inst_${"0b".repeat(16)}`;
const NEWER = `inst_${"0c".repeat(16)}`;
const RUNTIME = "stellarc_gateway_runtime";
const kernelOrigin = "https://kernel.test";
const at = (dsn: string, database: string, user?: string) => {
	const url = new URL(dsn);
	url.pathname = `/${database}`;
	if (user) url.username = user;
	return url.toString();
};

// The clock of everything here but PostgreSQL. It is moved, never waited for.
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const later = (ms: number) => {
	ahead += ms;
};
/** Past the five seconds that nobody is asked after three failures. */
const breather = () => later(5_001);

type Handler = (request: Request) => Promise<Response>;
/** Who is at the address, by name, and what each was sent. */
let serving: { name: string; handler: Handler };
const received: { by: string; path: string; sent: string }[] = [];
const sentTo = (name: string) => received.filter(({ by }) => by === name);
/** The next answer from `path` is made now and arrives when `until` does. */
let late: { path: string; until: Promise<void>; made: () => void } | undefined;
/** Changes an answer on its way. */
let rewrite:
	| ((path: string, body: Record<string, unknown>) => object)
	| undefined;
const TOKEN = "/api/auth/oauth2/token";
const DECISION = "/v1/decisions/authorization";
const over = async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const path = new URL(request.url).pathname;
	const { name, handler } = serving;
	received.push({
		by: name,
		path,
		sent: `${[...request.headers].join("\n")}\n${await request.clone().text()}`,
	});
	let answer = await handler(request);
	if (rewrite && answer.ok && path !== "/api/auth/jwks")
		answer = Response.json(rewrite(path, await json(answer)), {
			status: answer.status,
		});
	if (late?.path === path) {
		const { until, made } = late;
		late = undefined;
		made();
		await until;
	}
	return answer;
};
const holdNext = (path: string) => {
	const gate = Promise.withResolvers<void>();
	const made = Promise.withResolvers<void>();
	late = { path, until: gate.promise, made: made.resolve };
	return { made: made.promise, arrive: () => gate.resolve() };
};

await check(async () => {
	await createRuntimeRole();
	await migrate();
	const { bootstrap } = await seed();
	const { ownerCookie, gateway } = await withGateway();
	const [{ id: PINNED }] = await owner`SELECT id FROM auth_instance`;
	const now = new Date();
	for (const id of ["dora", "eli"]) {
		await create(bootstrap, "user", {
			id,
			name: `Person ${id}`,
			email: `${id}@identity.invalid`,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		});
		await create(bootstrap, "member", {
			organizationId: "acme",
			userId: id,
			role: "engineer",
			createdAt: now,
		});
	}
	const kernel = (await (
		await expect(
			await provision(
				{
					app: "kernel",
					audience: kernelOrigin,
					redirects: [callback, `${kernelOrigin}/auth/callback`],
				},
				as({ cookie: ownerCookie }),
			),
			201,
		)
	).json()) as Client;
	await expect(
		await manifest(
			await machine(kernel),
			"kernel",
			{ permissions: ["kernel:shape:read"] },
			'"0"',
		),
		200,
	);
	await expect(
		await call("PATCH", "/v1/apps/kernel/settings", {
			headers: as({ cookie: ownerCookie }),
			body: { app_sessions: true },
		}),
		200,
	);
	const rights = ["gateway:llm:stream", "kernel:shape:read"];
	await setRoleGrants("owner-user", "acme", "engineer", rights);
	await setCeiling("owner-user", "acme", { permissions: rights });

	await owner.unsafe("CREATE DATABASE gateway");
	await createRuntimeRole(RUNTIME);
	const store = postgres(at(ownerDsn, "gateway"), {
		max: 2,
		onnotice: () => {},
	});
	const sink = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({}),
	});
	const plain = {
		GATEWAY_ORIGIN: "https://gateway.invalid",
		GATEWAY_OIDC_ISSUER: "https://oidc.invalid",
		GATEWAY_OIDC_CLIENT: "fixture",
		GATEWAY_OIDC_SECRET: "fixture",
		GATEWAY_AUTH_SECRET: "fixture-secret-long-enough-for-library-checks",
		GATEWAY_OIDC_AUTHORIZE: "https://oidc.invalid/authorize",
		GATEWAY_OIDC_TOKEN: "https://oidc.invalid/token",
		GATEWAY_OIDC_JWKS: "https://oidc.invalid/keys",
		GATEWAY_DATABASE_URL: at(runtimeDsn, "gateway", RUNTIME),
		OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sink.port}`,
	};
	const five: Record<string, string> = {
		GATEWAY_STELLARC_AUTH_ORIGIN: origin,
		GATEWAY_STELLARC_AUTH_AUDIENCE: gateway.audience,
		GATEWAY_STELLARC_AUTH_CLIENT_ID: gateway.client_id,
		GATEWAY_STELLARC_AUTH_CLIENT_SECRET: gateway.client_secret,
		GATEWAY_STELLARC_AUTH_INSTANCE: PINNED,
	};
	const REBIND = "GATEWAY_STELLARC_AUTH_REBIND";
	/** The owner's command, as an operator runs it. "done", or what it said. */
	const migration = async (
		settings: Record<string, string>,
		signals?: (send: (signal: "SIGSTOP" | "SIGCONT") => void) => void,
	) => {
		const child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				`${import.meta.dir}/../../../packages/core-auth/src/migrate.ts`,
			],
			{
				env: {
					PATH: process.env.PATH,
					...plain,
					...settings,
					GATEWAY_OWNER_DATABASE_URL: at(ownerDsn, "gateway"),
					GATEWAY_BOOTSTRAP_SUBJECT: "operator",
					GATEWAY_RUNTIME_ROLE: RUNTIME,
				},
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		signals?.((signal) => child.kill(signal));
		const said = await new Response(child.stderr).text();
		assert.ok(!said.includes(gateway.client_secret), "no secret is said");
		return (await child.exited) === 0 ? "done" : said;
	};
	/** "up", or why the Gateway does not start. It asks nobody. */
	const starts = async (settings: Record<string, string>) => {
		const before = received.length;
		try {
			const app = await gatewayApp(
				{ ...plain, ...settings },
				{ issuerFetch: over },
			);
			await app.dispose();
			return "up";
		} catch (error) {
			return String(error);
		} finally {
			assert.equal(received.length, before, "the network is left alone");
		}
	};
	const pins = async () =>
		(
			await store`SELECT origin,audience,instance FROM gw_issuer_binding ORDER BY seq`
		).map((row) => ({ ...row }));
	const pin = { origin, audience: gateway.audience, instance: PINNED };
	/** What REBIND has to be now. */
	const bound = async () => {
		const [row] =
			await store`SELECT instance,seq FROM gw_issuer_binding ORDER BY seq DESC LIMIT 1`;
		return `${row.instance}:${row.seq}`;
	};
	/** The migration makes this one anew, so it says whether one wrote. */
	const written = async () =>
		(
			await store`SELECT oid FROM pg_constraint WHERE conname='gw_principal_issuer_human'`
		)[0].oid;
	const rebinds = () =>
		store`SELECT org,actor,subject,payload FROM gw_audit WHERE kind='issuer.rebind' ORDER BY seq`;

	const pinned = { name: "pinned", handler: live().handler };
	serving = pinned;
	await owner.unsafe("CREATE DATABASE another");
	const anotherDb = await openDatabase(at(ownerDsn, "another"), {
		maxConnections: 2,
	});
	const anotherPool = new Pool({
		connectionString: at(ownerDsn, "another"),
		max: 2,
	});
	await migrateAuth({
		origin,
		secret,
		database: anotherPool,
		sql: anotherDb.sql,
		runtimeRole: roleName,
		platformOrg: "platform-org",
		owner: { email: "new@identity.invalid", password: "another-password-1" },
	});
	const another = await stellarcAuthApp({
		...env,
		STELLARC_AUTH_DATABASE_URL: at(runtimeDsn, "another"),
	});
	/** While another installation, set up from nothing, is at the address. */
	const replaced = async (work: () => Promise<void>) => {
		serving = { name: "another", handler: another.handler };
		try {
			await work();
		} finally {
			serving = pinned;
		}
	};
	/** While a copy is there: our client, people and keys, and another id. */
	const copied = async (work: () => Promise<void>, id = OTHER) => {
		await owner`UPDATE auth_instance SET id = ${id}`;
		const copy = await build();
		serving = { name: "copy", handler: copy.handler };
		try {
			await work();
		} finally {
			serving = pinned;
			await owner`UPDATE auth_instance SET id = ${PINNED}`;
			await copy.dispose();
		}
	};
	const lines: string[] = [];
	const config = (client: Client, app: string) => ({
		app,
		origin,
		audience: client.audience,
		clientId: client.client_id,
		clientSecret: client.client_secret,
		instance: PINNED,
	});
	const warn = (line: string) => void lines.push(line);
	/** Nothing remembered, as after a start. */
	const cold = () => {
		lines.length = 0;
		received.length = 0;
		rewrite = undefined;
		return issuerTokens(config(gateway, "gateway"), over, { warn });
	};
	const coldServer = () => {
		cold();
		return kernelIssuer(config(kernel, "kernel"), over, { warn });
	};
	const status = async (
		answer: Promise<{ failure?: { status: number; reason: string } }>,
	) => {
		const { failure } = await answer;
		return failure ? `${failure.status} ${failure.reason}` : "yes";
	};
	const UNAVAILABLE = "503 issuer_unavailable";
	const CHANGED = (id: string) =>
		`issuer instance changed: pinned ${PINNED}, answering ${id}`;
	const MISSING = `issuer instance missing: pinned ${PINNED}, answered without an id`;
	const tokenOf = async (person: string, client = gateway) =>
		userToken(client, await cookie(person));
	/** What a browser brings back to the server from signing in. */
	const kernelCode = async (person: string) => {
		const redirect = `${kernelOrigin}/auth/callback`;
		const { target, verifier } = await authorize(kernel, await cookie(person), {
			redirect,
		});
		const code = target.searchParams.get("code") ?? "";
		return { code, verifier, redirect };
	};
	const open = async (issuer: ReturnType<typeof issuerTokens>, who: string) => {
		const { code, verifier, redirect } = await kernelCode(who);
		return issuer.openSession(code, verifier, redirect);
	};

	try {
		await scenario(
			"the-gateway-starts-only-with-the-stellarc-auth-its-owner-bound-it-to",
			async () => {
				assert.equal(await migration({}), "done");
				assert.deepEqual(await pins(), []);
				assert.equal(await starts({}), "up");
				assert.match(
					await starts(five),
					/not bound to a Stellarc Auth yet: run the owner migration with the five/,
				);
				const { GATEWAY_STELLARC_AUTH_INSTANCE: _, ...four } = five;
				for (const how of [starts, migration])
					assert.match(await how(four), /Invalid stellarc-auth issuer/);
				for (let i = 0; i < 2; i++) {
					assert.equal(await migration(five), "done");
					assert.deepEqual(await pins(), [pin]);
				}
				assert.equal(await starts(five), "up");
				// Bound, and not used: as before.
				assert.equal(await starts({}), "up");
				assert.equal(await migration({}), "done");
				// A client that leaked is replaced without the owner.
				assert.equal(
					await starts({
						...five,
						GATEWAY_STELLARC_AUTH_CLIENT_ID: "new-client",
						GATEWAY_STELLARC_AUTH_CLIENT_SECRET: "new-secret",
					}),
					"up",
				);
				const names = ["ORIGIN", "AUDIENCE", "INSTANCE"];
				const [now, before] = [await bound(), await written()];
				// Of another one, of another row of this one, and of none.
				const wrong = [now.replace(PINNED, OTHER), `${PINNED}:99`, PINNED];
				for (const [name, value] of [
					["ORIGIN", "https://moved.invalid"],
					["AUDIENCE", "https://other-gateway.test"],
					["INSTANCE", OTHER],
				])
					for (const how of [starts, migration]) {
						const why = await how({
							...five,
							[`GATEWAY_STELLARC_AUTH_${name}`]: value,
							[REBIND]: how === migration ? (wrong.pop() ?? "") : now,
						});
						assert.match(why, /bound to another Stellarc Auth/, name);
						assert.deepEqual(
							names.filter((one) =>
								why.includes(`GATEWAY_STELLARC_AUTH_${one} (bound:`),
							),
							[name],
						);
						assert.ok(why.includes(`owner migration with ${REBIND}=${now}`));
						assert.ok(!why.includes(value), "not what the settings hold");
					}
				// Nor does it take a table of that name in another schema for it.
				await store`CREATE SCHEMA beside`;
				await store`ALTER DATABASE gateway SET search_path = beside, public`;
				assert.match(await migration(five), /schema public alone/);
				await store`ALTER DATABASE gateway RESET search_path`;
				await store`DROP SCHEMA beside`;
				assert.equal(await written(), before, "refused before it wrote");

				// A second one while the first is under way. That one waits here for
				// the lock of every admission, long after it began to write.
				/** Until something waits for a lock of this type. */
				const waits = async (type: string) => {
					for (let i = 0; i < 1000; i++) {
						const found =
							await store`SELECT 1 FROM pg_locks WHERE locktype=${type} AND NOT granted`;
						if (found.length) return;
						await Bun.sleep(20);
					}
					assert.fail(`waited too long for ${type}`);
				};
				/** Which of its two locks a migration holds now. */
				const holds = async () =>
					(
						await store`
							SELECT objid::int AS n FROM pg_locks WHERE locktype='advisory' AND granted AND objsubid=2
								AND classid=hashtext('stellarc-gateway:owner-migration')::oid ORDER BY 1`
					).map(({ n }) => n);
				let first: Promise<string> | undefined;
				await store.begin(async (tx) => {
					await tx`SELECT pg_advisory_xact_lock(719324821)`;
					first = migration(five);
					await waits("advisory");
					const during = await written();
					assert.notEqual(during, before, "the first had begun");
					// The other connection is closed by now: losing it could stop the
					// process while the binding is committed.
					assert.deepEqual(await holds(), [1]);
					assert.match(await migration(five), /Another owner migration runs/);
					assert.equal(await written(), during, "the second wrote nothing");
				});
				assert.equal(await first, "done");
				assert.deepEqual(await pins(), [pin]);
				assert.equal((await rebinds()).length, 0);

				// One that loses either connection stops. Until it knows, the lock of the
				// other one keeps the next migration out.
				for (const [lost, left] of [
					[1, 2],
					[2, 1],
				]) {
					await store.begin(async (tx) => {
						await tx`LOCK TABLE gw_identity_binding`;
						let send: (signal: "SIGSTOP" | "SIGCONT") => void = () => {};
						first = migration(five, (one) => {
							send = one;
						});
						await waits("relation");
						assert.deepEqual(await holds(), [1, 2]);
						const during = await written();
						send("SIGSTOP");
						try {
							await store`
								SELECT pg_terminate_backend(pid, 5000) FROM pg_locks WHERE locktype='advisory' AND granted AND objsubid=2
									AND classid=hashtext('stellarc-gateway:owner-migration')::oid AND objid=${lost}`;
							assert.deepEqual(await holds(), [left]);
							assert.match(
								await migration(five),
								/Another owner migration runs/,
							);
							assert.equal(await written(), during, "it wrote nothing");
						} finally {
							send("SIGCONT");
						}
						assert.match(await first, /lost a database connection/);
					});
					// PostgreSQL finds out that the process is gone.
					for (let i = 0; (await holds()).length; i++) {
						assert.ok(i < 500, "a lock stayed");
						await Bun.sleep(20);
					}
				}
				assert.equal(await migration(five), "done");
				assert.deepEqual(await pins(), [pin]);
			},
			60_000,
		);

		await scenario(
			"another-one-is-bound-only-on-purpose-and-never-under-its-people",
			async () => {
				const next = { ...five, GATEWAY_STELLARC_AUTH_INSTANCE: OTHER };
				const both = [pin, { ...pin, instance: OTHER }];
				const first = await bound();
				// One that fails on its way has bound nothing.
				const began = await written();
				assert.match(
					await migration({
						...next,
						[REBIND]: first,
						GATEWAY_OIDC_JWKS: "",
					}),
					/GATEWAY_OIDC_JWKS required/,
				);
				assert.notEqual(await written(), began, "it had begun");
				assert.deepEqual(await pins(), [pin]);
				assert.equal((await rebinds()).length, 0);
				// Left set, it does nothing more.
				for (let i = 0; i < 2; i++) {
					assert.equal(await migration({ ...next, [REBIND]: first }), "done");
					assert.deepEqual(await pins(), both);
				}
				assert.deepEqual(
					(await rebinds()).map((row) => ({ ...row })),
					[
						{
							org: "system",
							actor: "system:owner-command",
							subject: "stellarc-auth",
							payload: {
								from_origin: origin,
								to_origin: origin,
								from_audience: gateway.audience,
								to_audience: gateway.audience,
								from_instance: PINNED,
								to_instance: OTHER,
							},
						},
					],
				);
				assert.equal(await starts(next), "up");
				assert.match(await starts(five), /bound to another/);

				// Nor when the instance stays and only the audience changes.
				const second = await bound();
				// The tenth row is newer than the second, or the ninth.
				await store`ALTER TABLE gw_issuer_binding ALTER COLUMN seq RESTART WITH 10`;
				const moved = (audience: string) =>
					migration({
						...next,
						GATEWAY_STELLARC_AUTH_AUDIENCE: audience,
						[REBIND]: second,
					});
				assert.equal(await moved("https://moved.test"), "done");
				assert.match(await moved("https://again.test"), /bound to another/);
				assert.equal((await pins()).length, 3);
				assert.equal((await rebinds()).length, 2);

				// The Gateway's database from before that.
				await store`DELETE FROM gw_issuer_binding WHERE instance = ${OTHER}`;
				assert.match(await starts(next), /bound to another/);

				// Someone of the one that is given up has a row: the same id at
				// another one would be them.
				await store`
					INSERT INTO gw_principal(id,kind,org,subject,permissions,origin)
					VALUES ('sa_x','human','acme','stellarc-auth:acme:x','[]','stellarc-auth')`;
				const before = await written();
				for (const setting of [
					{ GATEWAY_STELLARC_AUTH_INSTANCE: OTHER },
					{ GATEWAY_STELLARC_AUTH_ORIGIN: "https://moved.invalid" },
				] as Record<string, string>[])
					assert.match(
						await migration({ ...five, ...setting, [REBIND]: first }),
						/REBIND is not possible in this database yet: it has people/,
					);
				assert.equal(await written(), before, "refused before it wrote");
				assert.deepEqual(await pins(), [pin]);
				assert.equal((await rebinds()).length, 2);
				// The first one may be bound with them.
				await store`DELETE FROM gw_issuer_binding`;
				assert.equal(await migration(five), "done");
				assert.deepEqual(await pins(), [pin]);
				await store`DELETE FROM gw_principal WHERE id = 'sa_x'`;
			},
			60_000,
		);

		await scenario("a-decision-is-reused-for-a-minute-at-most", async () => {
			for (const ttl of [60_001, Number.POSITIVE_INFINITY, Number.NaN])
				assert.throws(
					() =>
						issuerTokens(config(gateway, "gateway"), over, {
							decisionTtlMs: ttl,
						}),
					/at most 60000/,
				);
			assert.ok(
				issuerTokens(config(gateway, "gateway"), over, {
					decisionTtlMs: 60_000,
				}),
			);
		});

		await scenario("a-persons-token-names-the-pinned-one", async () => {
			const issuer = cold();
			const real = await tokenOf("alice");
			assert.equal(await status(issuer.admit(real, "acme")), "yes");
			const asked = sentTo("pinned").length;
			// Signed with the right key, and right in all else.
			for (const instance of [OTHER, undefined, null, [PINNED]])
				assert.equal(
					await status(issuer.admit(await mint(real, { instance }), "acme")),
					"401 issuer_token_invalid",
				);
			assert.equal(sentTo("pinned").length, asked, "nobody was asked");
			assert.equal(await status(issuer.admit(real, "acme")), "yes");
			assert.deepEqual(lines, []);
			assert.equal(
				await status(issuer.admit(await mint(real, {}), "acme")),
				"yes",
				"minting alone changes nothing",
			);
		});

		await scenario(
			"replaced-by-one-that-does-not-know-us-calls-end-within-a-minute",
			async () => {
				// The Gateway as it runs, over its own routes.
				cold();
				const app = await gatewayApp(
					{ ...plain, ...five },
					{ issuerFetch: over },
				);
				const server = coldServer();
				try {
					const ask = async (bearer: string) => {
						const answer = await app.handler(
							new Request("https://gateway.invalid/v1/models", {
								headers: {
									authorization: `Bearer ${bearer}`,
									"x-stellarc-org": "acme",
								},
							}),
						);
						await answer.text();
						return answer.status;
					};
					const [alice, dora] = [await tokenOf("alice"), await tokenOf("dora")];
					const session = await open(server, "alice");
					const read = () => status(server.admitSession(session, "acme"));
					assert.equal(await ask(alice), 200);
					assert.equal(await read(), "yes");
					await replaced(async () => {
						later(59_000);
						assert.equal(await ask(alice), 200, "still within the minute");
						assert.equal(await read(), "yes");
						assert.equal(sentTo("another").length, 0);
						// Whoever has no answer yet gets none.
						assert.equal(await ask(dora), 503);
						later(1_001);
						assert.equal(await ask(alice), 503, "a minute after its answer");
						assert.equal(await read(), UNAVAILABLE);
						await assert.rejects(server.person(session), { status: 503 });
						await assert.rejects(server.endSession(session), { status: 503 });
						for (let i = 0; i < 3; i++) {
							breather();
							assert.equal(await read(), UNAVAILABLE, "and it stays so");
						}
					});
					assert.deepEqual(lines, [], "it never said who it is");
					breather();
					assert.equal(await ask(alice), 200, "the pinned one is back");
					assert.equal(await read(), "yes");
				} finally {
					await app.dispose();
				}
			},
			30_000,
		);

		await scenario(
			"the-other-ones-keys-are-forgotten-half-a-minute-after-they-came",
			async () => {
				const issuer = cold();
				const alice = await tokenOf("alice");
				const ask = (token: string) => status(issuer.admit(token, "acme"));
				assert.equal(await ask(alice), "yes");
				// Any token with a key nobody knows makes us fetch the keys.
				const head = { alg: "EdDSA", kid: "unknown" };
				const stranger = `${Buffer.from(JSON.stringify(head)).toString("base64url")}.${alice.split(".").slice(1).join(".")}`;
				later(30_001);
				await replaced(async () => {
					assert.equal(await ask(stranger), "401 issuer_token_invalid");
					assert.deepEqual(
						sentTo("another").map(({ path }) => path),
						["/api/auth/jwks"],
					);
					assert.equal(await ask(alice), "401 issuer_token_invalid");
				});
				later(29_000);
				assert.equal(await ask(alice), "401 issuer_token_invalid");
				later(1_001);
				assert.equal(await ask(alice), "yes");
			},
		);

		await scenario(
			"replaced-by-a-copy-calls-end-for-everybody-at-once",
			async () => {
				const issuer = cold();
				const people = [
					await tokenOf("alice"),
					await tokenOf("dora"),
					await tokenOf("eli"),
				];
				const [alice, dora, eli] = people;
				const ask = (token: string) => status(issuer.admit(token, "acme"));
				assert.equal(await ask(alice), "yes");
				assert.equal(await ask(dora), "yes");
				// A refusal is remembered too.
				assert.equal(
					await status(issuer.admit(alice, "nowhere")),
					"403 issuer_decision_denied",
				);
				assert.equal(issuer.cacheSize(), 3);
				await copied(async () => {
					assert.equal(await ask(alice), "yes", "nobody asked yet");
					assert.equal(await ask(eli), UNAVAILABLE);
					assert.equal(issuer.cacheSize(), 0, "all of it is gone");
					assert.equal(await ask(alice), UNAVAILABLE);
					assert.equal(await ask(dora), UNAVAILABLE);
					assert.deepEqual(lines, [CHANGED(OTHER)], "once, not each time");
					// Our own token was from the pinned one, so the first question
					// went out with it. After that nobody's token does.
					assert.deepEqual(
						sentTo("copy").map(({ path }) => path),
						[DECISION, TOKEN, TOKEN, TOKEN],
					);
					// Three in a row are an issuer that is down.
					assert.equal(await ask(eli), UNAVAILABLE);
					assert.equal(sentTo("copy").length, 4, "nobody is asked for now");
				});
				breather();
				for (const token of people) assert.equal(await ask(token), "yes");
				// Another id is another line, and the same one is not.
				await copied(async () => {
					later(60_001);
					assert.equal(await ask(alice), UNAVAILABLE);
				}, NEWER);
				await copied(async () => {
					assert.equal(await ask(alice), UNAVAILABLE);
				});
				assert.deepEqual(lines, [CHANGED(OTHER), CHANGED(NEWER)]);
				assert.equal(await ask(alice), "yes", "no restart");
			},
			30_000,
		);

		await scenario(
			"what-is-a-persons-never-reaches-one-whose-app-token-has-another-id",
			async () => {
				const alice = await tokenOf("alice");
				const server = coldServer();
				const session = await open(server, "alice");
				// Started anew, so nothing of the pinned one's is left to use.
				const [fresh, freshServer] = [cold(), coldServer()];
				const code = await kernelCode("alice");
				await copied(async () => {
					assert.equal(await status(fresh.admit(alice, "acme")), UNAVAILABLE);
					assert.equal(
						await status(freshServer.admitSession(session, "acme")),
						UNAVAILABLE,
					);
					await assert.rejects(freshServer.person(session), { status: 503 });
					await assert.rejects(freshServer.endSession(session), {
						status: 503,
					});
					await assert.rejects(
						freshServer.openSession(code.code, code.verifier, code.redirect),
						{ status: 503 },
					);
				});
				const got = sentTo("copy");
				assert.ok(got.length >= 6);
				for (const { path, sent } of got) {
					assert.ok([TOKEN, "/api/auth/jwks"].includes(path), path);
					assert.ok(!sent.includes(alice), "a person's token");
					assert.ok(!sent.includes(session.key), "a session key");
				}
				assert.equal(lines.length, 2, "one line each");
				// And they are as good as before once the pinned one is back.
				breather();
				assert.equal(await status(fresh.admit(alice, "acme")), "yes");
				assert.equal(
					await status(freshServer.admitSession(session, "acme")),
					"yes",
				);
				assert.equal(await freshServer.endSession(session), "all");
			},
			30_000,
		);

		await scenario(
			"every-answer-we-rely-on-names-the-pinned-one",
			async () => {
				const eli = await tokenOf("eli", kernel);
				for (const [what, id] of [
					["another", OTHER],
					["none", undefined],
					["no id at all", 7],
				] as const) {
					const server = coldServer();
					const session = await open(server, "alice");
					const warm = () => status(server.admitSession(session, "acme"));
					/** Everything is remembered, `ask` is answered by another one,
					 * and nothing is remembered. */
					const forgets = async (name: string, ask: () => Promise<unknown>) => {
						breather();
						assert.equal(await warm(), "yes");
						assert.ok(server.cacheSize() > 0);
						// Our own token is good: only this answer says so. With an id
						// it is the real thing, a database changed under a service.
						if (id === OTHER)
							await owner`UPDATE auth_instance SET id = ${OTHER}`;
						else
							rewrite = (path, body) =>
								path.startsWith("/v1/") ? { ...body, instance: id } : body;
						try {
							await assert.rejects(
								ask(),
								{ status: 503, reason: "issuer_unavailable" },
								`${name}, ${what}`,
							);
							assert.equal(server.cacheSize(), 0, `${name}, ${what}`);
						} finally {
							rewrite = undefined;
							await owner`UPDATE auth_instance SET id = ${PINNED}`;
						}
						// Also our own token is asked for anew.
						const before = sentTo("pinned").length;
						assert.equal(await warm(), "yes");
						assert.deepEqual(
							sentTo("pinned")
								.slice(before)
								.map(({ path }) => path),
							[TOKEN, DECISION],
							`${name}, ${what}`,
						);
					};
					const orThrow = async (answer: ReturnType<typeof server.admit>) => {
						const { failure } = await answer;
						if (failure) throw failure;
					};
					await forgets("a decision", () => orThrow(server.admit(eli, "acme")));
					await forgets("who it is", () => server.person(session));
					const code = await kernelCode("alice");
					// The code is traded with the pinned one's token route, so for
					// this one the id changes after that.
					if (id !== OTHER)
						await forgets("a sign-in", () =>
							server.openSession(code.code, code.verifier, code.redirect),
						);
					assert.deepEqual(lines, [id === OTHER ? CHANGED(OTHER) : MISSING]);
					// Signing out needs no name.
					assert.equal(await server.endSession(session), "all");
				}
			},
			30_000,
		);

		await scenario("another-ones-answers-open-the-breaker", async () => {
			// For a sign-in too, which otherwise never counts.
			const server = coldServer();
			const session = await open(server, "alice");
			assert.equal(await status(server.admitSession(session, "acme")), "yes");
			const codes = [
				await kernelCode("alice"),
				await kernelCode("alice"),
				await kernelCode("alice"),
			];
			rewrite = (path, body) =>
				path === "/v1/sessions" ? { ...body, instance: OTHER } : body;
			for (const { code, verifier, redirect } of codes)
				await assert.rejects(server.openSession(code, verifier, redirect), {
					status: 503,
				});
			rewrite = undefined;
			const before = received.length;
			assert.equal(
				await status(server.admitSession(session, "acme")),
				UNAVAILABLE,
			);
			assert.equal(received.length, before, "nobody was asked");
			breather();
			assert.equal(await status(server.admitSession(session, "acme")), "yes");
		});

		await scenario(
			"an-answer-under-way-while-it-changes-is-not-kept",
			async () => {
				const [alice, dora] = [await tokenOf("alice"), await tokenOf("dora")];
				for (const back of [false, true]) {
					const issuer = cold();
					const ask = (token: string) => status(issuer.admit(token, "acme"));
					const answer = holdNext(DECISION);
					const waiting = ask(alice);
					await answer.made;
					await copied(async () => {
						assert.equal(await ask(dora), UNAVAILABLE);
						assert.equal(issuer.cacheSize(), 0);
						if (back) return;
						answer.arrive();
						assert.equal(await waiting, UNAVAILABLE);
						assert.equal(issuer.cacheSize(), 0, "not kept");
						assert.equal(await ask(alice), UNAVAILABLE);
					});
					if (!back) continue;
					// Back by the time it arrives: asked again, and that one is kept.
					const before = sentTo("pinned").length;
					answer.arrive();
					assert.equal(await waiting, "yes");
					assert.deepEqual(
						sentTo("pinned")
							.slice(before)
							.map(({ path }) => path),
						[TOKEN, DECISION],
					);
					assert.equal(issuer.cacheSize(), 1);
				}
				// Our own token, the same way.
				const issuer = cold();
				const ask = (token: string) => status(issuer.admit(token, "acme"));
				// Whoever needs one meanwhile waits for the same, so the other id comes
				// with an answer that was on its way already.
				assert.equal(await ask(alice), "yes");
				rewrite = (path, body) =>
					path === DECISION ? { ...body, instance: OTHER } : body;
				const changed = holdNext(DECISION);
				const other = ask(dora);
				await changed.made;
				rewrite = undefined;
				issuer.resetCaches();
				received.length = 0;
				const answer = holdNext(TOKEN);
				const waiting = ask(alice);
				await answer.made;
				changed.arrive();
				assert.equal(await other, UNAVAILABLE);
				answer.arrive();
				assert.equal(await waiting, "yes");
				assert.deepEqual(
					sentTo("pinned")
						.map(({ path }) => path)
						.filter((path) => path === TOKEN || path === DECISION),
					[TOKEN, TOKEN, DECISION, DECISION],
					"nothing was sent with the late one",
				);
			},
			20_000,
		);

		await scenario(
			"a-browser-keeps-its-cookie-and-works-again-without-signing-in",
			async () => {
				const server = coldServer();
				const site = browserSignIn(
					kernelOrigin,
					config(kernel, "kernel"),
					server,
				);
				const jar = new Map<string, string>();
				const visit = async (
					path: string,
					headers: Record<string, string> = {},
					method = "GET",
				) => {
					const answer = await site.handle(
						new Request(`${kernelOrigin}${path}`, {
							method,
							headers: {
								host: new URL(kernelOrigin).host,
								"sec-fetch-site": "same-origin",
								cookie: [...jar].map(([n, v]) => `${n}=${v}`).join("; "),
								...headers,
							},
						}),
					);
					for (const line of answer.headers.getSetCookie()) {
						const [name, value] = line.split(";")[0].split("=");
						if (line.includes("Max-Age=0")) jar.delete(name);
						else jar.set(name, value);
					}
					return answer;
				};
				const page = {
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
				};
				const begun = await expect(await visit("/auth/sign-in", page), 303);
				const to = new URL(begun.headers.get("location") ?? "");
				const back = await expect(
					await call("GET", `${to.pathname}${to.search}`, {
						headers: { ...page, cookie: await cookie("alice") },
					}),
					302,
				);
				const landing = new URL(back.headers.get("location") ?? "");
				await expect(
					await visit(`${landing.pathname}${landing.search}`, page),
					303,
				);
				const held = [...jar];
				assert.equal(held.length, 1);
				const who = async () => {
					const answer = await visit("/auth/session");
					const { id, error } = await json(answer);
					return `${answer.status} ${id ?? error}`;
				};
				const leave = async () =>
					json(
						await expect(
							await visit("/auth/sign-out", { origin: kernelOrigin }, "POST"),
							503,
						),
					);
				assert.equal(await who(), "200 alice");
				for (const other of [replaced, copied]) {
					await other(async () => {
						for (let i = 0; i < 4; i++)
							assert.equal(await who(), "503 unavailable");
						assert.equal((await leave()).error, "sign_out_unconfirmed");
					});
					assert.deepEqual([...jar], held, "the cookie is as it was");
					breather();
					assert.equal(await who(), "200 alice");
				}
				await expect(
					await visit("/auth/sign-out", { origin: kernelOrigin }, "POST"),
					200,
				);
				assert.equal(jar.size, 0);
			},
			20_000,
		);
	} finally {
		Date.now = realNow;
		await another.dispose();
		await anotherDb.close();
		await anotherPool.end();
		await store.end();
		sink.stop(true);
	}
});
