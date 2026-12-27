import assert from "node:assert/strict";
import { Effect } from "effect";
import type postgres from "postgres";
import type { Server } from "./area";
import { areas } from "./areas";
import { audit } from "./audit";
import {
	as,
	auditFaults,
	build,
	call,
	check,
	cookie,
	createRuntimeRole,
	decision,
	during,
	expect,
	fixtureKinds,
	grantAlice,
	handedOut,
	joinBeta,
	json,
	live,
	lockWaiters,
	migrate,
	migrateTo,
	minuteLater,
	owner,
	provision,
	rootPassword,
	runtime,
	runtimeDsn,
	scenario,
	seed,
	signIn,
	sqlState,
	userToken,
	who,
	withGateway,
} from "./check-harness";
import { openDatabase, transaction } from "./db";
import { steps } from "./migrations";

const starts = async () => (await build()).dispose();
const newest = async () =>
	Number((await owner`SELECT max(id)::int AS id FROM auth_audit`)[0]?.id);
/** The rows after this number, oldest first. */
const after = async (id: number) =>
	(
		await owner`
			SELECT id::int, actor, kind, subject, org_id, detail FROM auth_audit WHERE id > ${id} ORDER BY id`
	).map((row) => ({ ...row })) as {
		id: number;
		actor: string;
		kind: string;
		subject: string;
		org_id: string | null;
		detail: Record<string, unknown>;
	}[];
const write = (sql: postgres.Sql | postgres.TransactionSql, subject: string) =>
	sql`INSERT INTO auth_audit(actor, kind, subject) VALUES ('anonymous', 'audit.fixture', ${subject})`;

await check(async () => {
	fixtureKinds.add("audit.fixture");
	await createRuntimeRole();

	await scenario("rows-from-before-keep-their-number-and-order", async () => {
		await migrateTo(steps[0].id);
		const agent = `agent_${"0a".repeat(16)}`;
		const old = [
			["owner-migration", "platform.pin", "platform-org", {}],
			["owner-migration", "owner.bootstrap", "8a1", { org: "platform-org" }],
			["8a1", "app.provision", "gateway", { audience: "https://g.test" }],
			["client:c1", "app.manifest", "gateway", { version: 1 }],
			["8a1", "org.ceiling", "acme", { permissions: ["a:b:c"] }],
			["8a1", "org.role_grants", "acme/viewer", { permissions: [] }],
			["8a1", "agent.create", "agent:agent_1", { org: "acme", name: "run" }],
			["8a1", "mail.test", "mail", { sent: true }],
			["anonymous", "signin.deny", "email:old@people.invalid", { reason: "x" }],
			["anonymous", "signin.deny", "email:invalid", { reason: "x" }],
			[
				"client:c1",
				"decision.deny",
				"user:8a1",
				{ reason: "x", org: "made-up" },
			],
			["8a1", "manage.deny", "/v1/apps", { reason: "x" }],
			["8a1", "manage.deny", "/v1/orgs/Mary-Smith/ceiling", { reason: "x" }],
			[
				"anonymous",
				"manage.deny",
				"agent:Mary-Smith",
				{ reason: "x", org: "before" },
			],
			["8a1", "manage.deny", `agent:${agent}`, { reason: "x", org: "before" }],
		] as const;
		await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('before', 'before', 'before', now())`;
		for (const [actor, kind, subject, detail] of old)
			await owner`
				INSERT INTO auth_audit(actor, kind, subject, detail, at)
				VALUES (${actor}, ${kind}, ${subject}, ${owner.json(detail)}, now() - interval '1 day')`;
		// A change that was undone used up a number.
		await owner`DELETE FROM auth_audit WHERE id = 4`;
		const times = async () =>
			JSON.stringify(
				await owner`SELECT id, at::text FROM auth_audit WHERE id <= ${old.length} ORDER BY id`,
			);
		const before = await times();
		await migrate();
		const [{ id: instance }] = await owner`SELECT id FROM auth_instance`;
		assert.equal(await times(), before);
		assert.deepEqual(
			(await after(0)).map(({ id, actor, subject, org_id, detail }) => [
				id,
				actor,
				subject,
				org_id,
				detail,
			]),
			[
				[
					1,
					"system:owner-command",
					"org:platform-org",
					"platform-org",
					{ org: "platform-org" },
				],
				[
					2,
					"system:owner-command",
					"user:8a1",
					"platform-org",
					{ org: "platform-org" },
				],
				[3, "user:8a1", "app:gateway", null, old[2][3]],
				[5, "user:8a1", "org:acme", "acme", { ...old[4][3], org: "acme" }],
				[
					6,
					"user:8a1",
					"role:acme/viewer",
					"acme",
					{ permissions: [], org: "acme" },
				],
				[7, "user:8a1", "agent:agent_1", "acme", { org: "acme" }],
				[8, "user:8a1", "platform", null, { sent: true }],
				[9, "anonymous", "email:erased", null, { reason: "x" }],
				[10, "anonymous", "email:invalid", null, { reason: "x" }],
				[11, "client:c1", "user:8a1", null, { reason: "x" }],
				[12, "user:8a1", "/v1/apps", null, { reason: "x" }],
				[13, "user:8a1", "/v1/orgs", null, { reason: "x" }],
				[
					14,
					"anonymous",
					"/v1/orgs",
					null,
					{ reason: "x", asked_org: "before" },
				],
				[
					15,
					"user:8a1",
					`agent:${agent}`,
					null,
					{ reason: "x", asked_org: "before" },
				],
				[
					16,
					"system:owner-command",
					"platform",
					null,
					{ from: steps[0].id, to: steps.at(-1)?.id },
				],
				[17, "system:owner-command", "platform", null, { instance }],
			],
		);
		const all = async () =>
			JSON.stringify([
				await owner`SELECT * FROM auth_audit ORDER BY id`,
				await owner`SELECT * FROM auth_audit_head`,
			]);
		const migrated = await all();
		await migrate();
		assert.equal(await all(), migrated, "again changes nothing");
	});

	const { apps, bootstrap } = await seed();

	await scenario("the-runtime-role-chooses-no-number-and-no-time", async () => {
		const values = "'anonymous', 'audit.fixture', 'platform'";
		for (const statement of [
			`INSERT INTO auth_audit(actor, kind, subject, id) VALUES (${values}, 1000)`,
			`INSERT INTO auth_audit(actor, kind, subject, at) VALUES (${values}, now())`,
			`INSERT INTO auth_audit(actor, kind, subject, org_id) VALUES (${values}, DEFAULT)`,
			"SELECT id FROM auth_audit_head",
			"SELECT 1 FROM auth_audit_head FOR UPDATE",
			"INSERT INTO auth_audit_head VALUES (true, 1, now())",
			"UPDATE auth_audit_head SET id = id + 1",
			"DELETE FROM auth_audit_head",
			"TRUNCATE auth_audit_head",
			// Its trigger's function on a table of their own.
			"CREATE TEMP TABLE mine(id bigint, at timestamptz); CREATE TRIGGER mine BEFORE INSERT ON mine FOR EACH ROW EXECUTE FUNCTION auth_audit_stamp()",
		])
			assert.equal(
				await sqlState(() => runtime.unsafe(statement)),
				"42501",
				statement,
			);
		// Nor does the owner by accident, or as a restored copy.
		const from = await newest();
		await owner.begin(async (tx) => {
			await tx`SET LOCAL session_replication_role = replica`;
			await tx`
				INSERT INTO auth_audit(id, at, actor, kind, subject)
				VALUES (5000, '2001-01-01', 'anonymous', 'audit.fixture', 'platform')`;
		});
		const [row] = await owner`
			SELECT id::int, at > now() - interval '1 minute' AS now FROM auth_audit ORDER BY id DESC LIMIT 1`;
		assert.deepEqual({ ...row }, { id: from + 1, now: true });
		// Whoever acted has a type.
		for (const actor of ["owner-user", "person:1", "user:", "", "anonymous "])
			assert.equal(
				await sqlState(
					() =>
						runtime`INSERT INTO auth_audit(actor, kind, subject) VALUES (${actor}, 'audit.fixture', 'platform')`,
				),
				"23514",
				actor,
			);
		for (const actor of ["directory:1", "service:1", "agent:1"])
			await runtime`INSERT INTO auth_audit(actor, kind, subject) VALUES (${actor}, 'audit.fixture', 'platform')`;
	});

	await scenario(
		"a-changed-trigger-or-check-refuses-the-start",
		async () => {
			const [made] = await owner`
			SELECT pg_get_triggerdef(oid) AS trigger, pg_get_functiondef(tgfoid) AS function
			FROM pg_trigger WHERE tgname = 'auth_audit_stamp'`;
			const always =
				"ALTER TABLE auth_audit ENABLE ALWAYS TRIGGER auth_audit_stamp";
			const drop = "DROP TRIGGER auth_audit_stamp ON auth_audit";
			const again = `${made.trigger}; ${always}`;
			const changed = (from: string | RegExp, to: string) => {
				const text = String(made.function).replace(from, to);
				assert.notEqual(text, made.function);
				return text;
			};
			const type = (event: string) =>
				`${drop}; ${String(made.trigger).replace("BEFORE INSERT", event)}; ${always}`;
			const [{ def }] =
				await owner`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'auth_audit_actor'`;
			const uncheck = "ALTER TABLE auth_audit DROP CONSTRAINT auth_audit_actor";
			const recheck = `ALTER TABLE auth_audit ADD CONSTRAINT auth_audit_actor ${def}`;
			const audit = /stellarc-auth audit privileges/;
			for (const [change, undo, reason = audit] of [
				[drop, again],
				["ALTER TABLE auth_audit DISABLE TRIGGER auth_audit_stamp", always],
				[
					"ALTER TABLE auth_audit ENABLE REPLICA TRIGGER auth_audit_stamp",
					always,
				],
				["ALTER TABLE auth_audit ENABLE TRIGGER auth_audit_stamp", always],
				[type("AFTER INSERT"), `${drop}; ${again}`],
				[type("BEFORE INSERT OR UPDATE"), `${drop}; ${again}`],
				[
					changed("greatest(at, clock_timestamp())", "clock_timestamp()"),
					made.function,
				],
				[changed("'pg_catalog'", "'pg_catalog', 'public'"), made.function],
				[changed(/ SET search_path.*\n/, ""), made.function],
				[changed("SECURITY DEFINER", "SECURITY INVOKER"), made.function],
				// Moved: another table, another schema.
				[
					`${drop}; ${String(made.trigger).replace("public.auth_audit ", "public.auth_audit_head ")}`,
					`DROP TRIGGER auth_audit_stamp ON auth_audit_head; ${again}`,
					/foreign_objects: CREATE TRIGGER auth_audit_stamp/,
				],
				[
					"CREATE SCHEMA aside; ALTER FUNCTION auth_audit_stamp() SET SCHEMA aside",
					"ALTER FUNCTION aside.auth_audit_stamp() SET SCHEMA public; DROP SCHEMA aside",
					/foreign_objects: CREATE TRIGGER auth_audit_stamp/,
				],
				[uncheck, recheck],
				[`${uncheck}; ${recheck} NOT VALID`, `${uncheck}; ${recheck}`],
				[
					`${uncheck}; ${recheck.replace("anonymous|", "anonymous|.+|")}`,
					`${uncheck}; ${recheck}`,
				],
			] as [string, string, RegExp?][]) {
				await owner.unsafe(change);
				await assert.rejects(build(), reason, change);
				await owner.unsafe(undo);
				await starts();
			}
		},
		30_000,
	);

	await scenario("a-higher-number-is-committed-later", async () => {
		const from = await newest();
		const seen = async () => (await after(from)).map((row) => row.subject);
		let second: Promise<unknown> | undefined;
		await owner.begin(async (tx) => {
			await write(tx, "org:first");
			second = write(runtime, "org:second").then(() => {});
			assert.equal(await lockWaiters(1), 1, "the second waits");
			// Whoever reads now sees neither, so misses neither.
			assert.deepEqual(await seen(), []);
		});
		await second;
		assert.deepEqual(await seen(), ["org:first", "org:second"]);
		// Nor does the time go back when the clock does.
		await owner`UPDATE auth_audit_head SET at = now() + interval '1 hour'`;
		await write(runtime, "org:late");
		const [late] = await owner`
			SELECT a.at = h.at AND a.at > now() + interval '50 minutes' AS kept
			FROM auth_audit a JOIN auth_audit_head h USING (id)`;
		assert.equal(late?.kept, true);
		await owner`UPDATE auth_audit_head SET at = now()`;
		// A change that is undone takes its number with it.
		await assert.rejects(
			runtime.begin(async (tx) => {
				await write(tx, "org:undone");
				throw new Error("undone");
			}),
			/undone/,
		);
		await write(runtime, "org:third");
		assert.deepEqual(
			(await after(from)).map((row) => [row.id - from, row.subject]),
			[
				[1, "org:first"],
				[2, "org:second"],
				[3, "org:late"],
				[4, "org:third"],
			],
		);
	});

	await scenario(
		"fifty-changes-at-once",
		async () => {
			const orgs = Array.from({ length: 50 }, (_, i) => `many-${i}`);
			for (const org of orgs)
				await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES (${org}, ${org}, ${org}, now())`;
			// As people make them, two at a time; then as many as there are.
			const wide = await openDatabase(runtimeDsn, {
				maxConnections: 50,
				startupParameters: { lock_timeout: "2000", statement_timeout: "3000" },
			});
			try {
				const by = await who("owner-user");
				const permissions = ["gateway:llm:stream"];
				for (const [what, change] of [
					[
						"two turns",
						(org: string) =>
							live().apps.setCeiling(by, org, { permissions }, { match: "*" }),
					],
					[
						"50 connections",
						(org: string) =>
							transaction(
								wide.sql,
								Effect.gen(function* () {
									yield* wide.sql`DELETE FROM auth_org_ceiling WHERE org_id = ${org}`;
									yield* audit(
										wide.sql,
										`user:${by.sub}`,
										"org.ceiling",
										`org:${org}`,
										{ org, permissions: [], previous: permissions },
									);
								}),
							),
					],
				] as [string, (org: string) => Promise<unknown>][]) {
					const from = await newest();
					const began = performance.now();
					await Promise.all(orgs.map(change));
					console.log(
						`50 changes, ${what}: ${(performance.now() - began).toFixed(0)} ms`,
					);
					const rows = await after(from);
					assert.deepEqual(
						rows.map((row) => row.id),
						orgs.map((_, i) => from + 1 + i),
					);
					assert.deepEqual(
						rows.map((row) => row.org_id).sort(),
						[...orgs].sort(),
					);
				}
			} finally {
				await wide.close();
			}
		},
		30_000,
	);

	const { ownerCookie, gateway, gatewayToken } = await withGateway();
	await grantAlice();
	await joinBeta(bootstrap);

	await scenario("only-its-own-people-write-in-an-orgs-log", async () => {
		const browser = await cookie("alice");
		const bearer = await userToken(gateway, browser);
		const bob = await cookie("bob");
		await minuteLater();
		const from = await newest();
		const refused = async (org: string) =>
			void (await expect(await decision(gatewayToken, bearer, org), 403));
		await refused("harbor"); // Nobody's.
		await refused("platform-org"); // Somebody else's.
		await owner`UPDATE "user" SET banned = true WHERE id = 'alice'`;
		await refused("acme"); // Hers.
		await owner`UPDATE "user" SET banned = false WHERE id = 'alice'`;
		// Not by what the path names, whoever asks: an agent of that one, or not.
		const { id } = await apps.createAgent(await who("owner-user"), "acme", {
			name: "helper",
		});
		for (const org of ["acme", "beta"])
			await expect(
				await call("GET", `/v1/orgs/${org}/agents/${id}`, {
					headers: { cookie: bob },
				}),
				403,
			);
		await expect(await call("GET", `/v1/orgs/acme/agents/${id}`), 401);
		await expect(
			await call("PUT", "/v1/orgs/acme/ceiling", {
				headers: as({ cookie: browser }),
				body: { permissions: [] },
			}),
			403,
		);
		assert.deepEqual(
			(await after(from)).map(({ kind, org_id, detail }) => [
				kind,
				org_id,
				detail.org,
				detail.asked_org,
			]),
			[
				["decision.deny", null, undefined, undefined],
				["decision.deny", null, undefined, "platform-org"],
				["decision.deny", "acme", "acme", undefined],
				["agent.create", "acme", "acme", undefined],
				["manage.deny", null, undefined, "acme"],
				["manage.deny", null, undefined, "beta"],
				["manage.deny", null, undefined, "acme"],
				["manage.deny", "acme", "acme", undefined],
			],
		);
	});

	await scenario("what-a-stranger-types-in-a-path-is-not-kept", async () => {
		await minuteLater();
		const from = await newest();
		for (const [method, path] of [
			["PUT", "/v1/orgs/Mary-Smith/ceiling"],
			["GET", "/v1/orgs/Mary-Smith/agents/Mary-Smith"],
			["PATCH", "/v1/apps/mary-smith/settings"],
			["PUT", "/v1/orgs/acme/roles/mary-smith"],
			["DELETE", "/v1/orgs/acme/roles/mary-smith"],
		]) {
			await expect(await call(method, path), method === "GET" ? 401 : 403);
			await minuteLater();
		}
		const kept = await after(from);
		assert.deepEqual(
			kept.map((row) => row.subject),
			[
				"/v1/orgs/:org/ceiling",
				"/v1/orgs/:org/agents/:agent",
				"/v1/apps/:app/settings",
				"/v1/orgs/:org/roles/:role",
				"/v1/orgs/:org/roles/:role",
			],
		);
		assert.doesNotMatch(JSON.stringify(kept), /mary/i);
	});

	await scenario("a-membership-is-read-when-the-row-is-written", async () => {
		const bearer = await userToken(gateway, await cookie("alice"));
		await owner`UPDATE "user" SET banned = true WHERE id = 'alice'`;
		await minuteLater();
		const from = await newest();
		try {
			// She leaves while her refusal waits to be written.
			await expect(
				await during(
					(tx) => tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`,
					() => decision(gatewayToken, bearer, "beta"),
					() =>
						owner`DELETE FROM member WHERE "userId" = 'alice' AND "organizationId" = 'beta'`,
				),
				403,
			);
		} finally {
			await owner`UPDATE "user" SET banned = false WHERE id = 'alice'`;
		}
		const [row] = await after(from);
		assert.deepEqual(row.detail, { reason: "user_banned", asked_org: "beta" });
	});

	await scenario("every-kind-belongs-to-one-area", async () => {
		const kinds = areas.flatMap((area) => Object.keys(area.events ?? {}));
		assert.equal(new Set(kinds).size, kinds.length, "named once");
		for (const kind of kinds) assert.match(kind, /^[a-z]+\.[a-z_]+$/);
		for (const area of areas)
			for (const { path, deny } of area.routes?.({} as Server) ?? [])
				assert.ok(kinds.includes(deny), `${path}: ${deny}`);
	});

	await scenario(
		"the-scan-finds-each-thing-that-may-not-be-there",
		async () => {
			// One of each was handed out here.
			await expect(
				await provision(
					{ app: "scanned", audience: "https://scanned.test" },
					as({ cookie: ownerCookie }),
				),
				201,
			);
			await signIn({
				email: "someone@identity.invalid",
				password: rootPassword,
			});
			await call("PATCH", "/v1/apps/gateway/settings", {
				headers: as({ cookie: ownerCookie }),
				body: { app_sessions: true },
			});
			const session = await json(
				await expect(
					await call("POST", "/v1/sessions", {
						headers: { authorization: `Bearer ${gatewayToken}` },
						body: { token: await userToken(gateway, await cookie("alice")) },
					}),
					201,
				),
			);
			assert.equal(handedOut.get(String(session.session)), "key");
			assert.equal(handedOut.get(gateway.client_secret), "secret");
			assert.deepEqual(await auditFaults(), []);
			const plant = async (
				row: { kind?: string; subject?: string; detail?: object },
				faults: string[],
			) => {
				const {
					kind = "audit.fixture",
					subject = "platform",
					detail = {},
				} = row;
				await owner`
				INSERT INTO auth_audit(actor, kind, subject, detail)
				VALUES ('anonymous', ${kind}, ${subject}, ${owner.json(detail as never)})`;
				const id = await newest();
				assert.deepEqual(
					await auditFaults(),
					faults.map((fault) => `${kind} (${id}): ${fault}`),
				);
				await owner`DELETE FROM auth_audit WHERE id = ${id}`;
			};
			for (const what of [
				"email",
				"name",
				"password",
				"secret",
				"token",
				"cookie",
				"key",
				"code",
			]) {
				const [value] =
					[...handedOut].find(
						([value, kind]) =>
							kind === what &&
							// Not one that is part of another.
							![...handedOut.keys()].some(
								(k) => k !== value && value.includes(k),
							),
					) ?? [];
				assert.ok(value, `a ${what} was handed out`);
				await plant({ detail: { deep: [{ in: `is ${value}.` }] } }, [
					`holds a ${what}`,
				]);
			}
			await plant({ detail: { name: "helper" } }, ["holds a name"]);
			// A name inside another word is none.
			await plant({ detail: { id: "xBoby" } }, []);
			await plant({ detail: { id: "xBoby Bob" } }, ["holds a name"]);
			await plant({ kind: "audit.unknown" }, ["no area names this kind"]);
			for (const subject of ["acme", "org:", "user:a@b", "/v1/apps", "email:x"])
				await plant({ subject }, ["a malformed subject"]);
			// Not last in its transaction.
			await owner.begin(async (tx) => {
				await write(tx, "platform");
				await tx`UPDATE organization SET name = 'Acme' WHERE id = 'acme'`;
			});
			assert.deepEqual(await auditFaults(), [
				"audit.fixture: organization is written after it",
			]);
			await owner`UPDATE organization SET name = 'Acme' WHERE id = 'acme'`;
		},
	);
});
