import assert from "node:assert/strict";
import { connect, createServer, type Socket } from "node:net";
import { Effect } from "effect";
import { type Area, Refused } from "./area";
import { areas } from "./areas";
import {
	aliceRole,
	check,
	env,
	fixture,
	live,
	lockWaiters,
	origin,
	owner,
	roleName,
	rows,
	runtimeDsn,
	scenario,
	setCeiling,
	setRoleGrants,
	sqlState,
	start,
	who,
	withoutTurns,
} from "./check-harness";
import {
	LIMITS,
	managed,
	named,
	openDatabase,
	run,
	SNAPSHOT,
	type Sql,
	transaction,
} from "./db";
import { stellarcAuthApp } from "./main";

// What the issuer relies on its database client for. PostgreSQL answers, or a
// proxy in front of it that stops answering.
const open = (limits = {}, url = runtimeDsn) =>
	openDatabase(url, { ...LIMITS, ...limits });
const timed = async (work: () => Promise<unknown>) => {
	const since = Date.now();
	const code = await sqlState(work);
	return { code, took: Date.now() - since };
};
const between = (took: number, least: number, most: number) =>
	assert.ok(took >= least && took <= most, `took ${took} ms`);
const pid = (sql: Sql) =>
	run(sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`).then(
		([row]) => row.pid,
	);
/** How many of these backends are still there. */
const alive = (pids: number[]) =>
	rows(
		owner`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY(${pids})`,
	);
/** The same once they had 2 s to end: a backend outlives its connection for a
 * moment. */
const left = async (pids: number[]) => {
	let n = await alive(pids);
	for (let i = 0; i < 40 && n > 0; i++) {
		await Bun.sleep(50);
		n = await alive(pids);
	}
	return n;
};
/** In front of PostgreSQL: once `silent`, nothing passes and nothing closes. */
async function proxied() {
	const { port, hostname } = new URL(runtimeDsn);
	const through = new URL(runtimeDsn);
	const sockets = new Set<Socket>();
	const state = { silent: false, opened: 0 };
	const proxy = createServer({ allowHalfOpen: true }, (client) => {
		state.opened++;
		const server = connect(Number(port), hostname);
		// What is lost stays lost: such a connection says nothing any more.
		let mute = false;
		for (const [socket, other] of [
			[client, server],
			[server, client],
		]) {
			sockets.add(socket);
			socket.on("error", () => {});
			socket.on("data", (part) => {
				mute ||= state.silent;
				if (!mute) other.write(part);
			});
		}
	});
	await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
	through.port = String((proxy.address() as { port: number }).port);
	const cut = () => {
		for (const socket of sockets) socket.destroy();
	};
	return {
		state,
		url: through.toString(),
		/** Every connection is gone, without a word. New ones pass. */
		cut,
		stop() {
			cut();
			proxy.close();
		},
	};
}

await check(async () => {
	const { apps, ownerApps } = await start();
	// Before the table below, which this one would not start with.
	await scenario(
		"stopping-ends-while-the-database-is-silent",
		async () => {
			const proxy = await proxied();
			const child = Bun.spawn(
				[process.execPath, `${import.meta.dir}/main.ts`],
				{
					env: {
						...env,
						STELLARC_AUTH_PORT: "0",
						STELLARC_AUTH_DATABASE_URL: proxy.url,
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			try {
				const reader = child.stdout.getReader();
				let said = "";
				while (!/127\.0\.0\.1:\d+/.test(said)) {
					const { value, done } = await reader.read();
					assert.ok(!done, said);
					said += new TextDecoder().decode(value);
				}
				const [at] = /127\.0\.0\.1:\d+/.exec(said) ?? [];
				// The second is a count, which stopping writes.
				for (let i = 0; i < 2; i++) {
					const { status } = await fetch(`http://${at}/v1/apps`, {
						method: "POST",
						headers: { host: new URL(origin).host },
					});
					assert.equal(status, 403);
				}
				proxy.state.silent = true;
				// This one never ends, so stopping does not get to the counts.
				const url = `http://${at}/v1/invitation?token=${"a".repeat(43)}`;
				void fetch(url, { headers: { host: new URL(origin).host } }).catch(
					() => {},
				);
				await Bun.sleep(300);
				const began = Date.now();
				child.kill("SIGTERM");
				assert.equal(
					await Promise.race([child.exited, Bun.sleep(20_000)]),
					1,
					"it ends, and says that it was not clean",
				);
				between(Date.now() - began, 14_000, 18_000);
				// Once: had stopping got to the counts, it would have said so too.
				assert.deepEqual(
					(await new Response(child.stderr).text()).match(
						/^Stopped after.*|^Repeated refusals.*/gm,
					),
					[
						"Stopped after 15 seconds with work under way",
						"Repeated refusals maybe not recorded: 1",
					],
				);
			} finally {
				child.kill("SIGKILL");
				proxy.stop();
			}
		},
		40_000,
	);

	await owner`CREATE TABLE db_check(id integer PRIMARY KEY, n integer NOT NULL)`;
	await owner`INSERT INTO db_check VALUES (1, 0), (2, 0)`;
	await owner.unsafe(
		`GRANT SELECT, INSERT, UPDATE (n) ON db_check TO "${roleName}"`,
	);
	// The issuers that this check starts know it.
	(areas as Area[]).push({
		restore: { db_check: "clear" },
		grants: { db_check: "SELECT, INSERT, UPDATE (n)" },
	});

	await scenario("a-statement-and-a-wait-for-a-lock-end-in-time", async () => {
		const { sql, close } = await open();
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM db_check WHERE id = 1 FOR UPDATE`;
			const [slow, row, advisory] = await Promise.all([
				timed(() => run(sql`SELECT pg_sleep(10)`)),
				timed(() => run(sql`UPDATE db_check SET n = 1 WHERE id = 1`)),
				tx`SELECT pg_advisory_xact_lock(7)`.then(() =>
					timed(() =>
						transaction(
							sql,
							Effect.gen(function* () {
								yield* sql`SELECT pg_advisory_xact_lock(7)`;
							}),
						),
					),
				),
			]);
			assert.equal(slow.code, "57014");
			between(slow.took, 2_900, 4_500);
			for (const wait of [row, advisory]) {
				assert.equal(wait.code, "55P03");
				between(wait.took, 1_900, 3_500);
			}
		});
		await close();
	});

	await scenario("a-stalled-transaction-lets-go-of-its-locks", async () => {
		const { sql, close } = await open();
		const change = sql`UPDATE db_check SET n = n + 1 WHERE id = 2`;
		let locked = () => {};
		const holds = new Promise<void>((ok) => {
			locked = ok;
		});
		// Its issuer says nothing more: no COMMIT, and no end of the connection.
		const stalled = sqlState(() =>
			transaction(
				sql,
				Effect.gen(function* () {
					yield* change;
					locked();
					yield* Effect.promise(() => Bun.sleep(6_000));
					yield* change;
				}),
			),
		);
		await holds;
		const since = Date.now();
		await Bun.sleep(1_500);
		await run(change);
		between(Date.now() - since, 2_500, 4_500);
		assert.notEqual(await stalled, "allowed", "what stalled is undone");
		const [{ n }] = await owner`SELECT n FROM db_check WHERE id = 2`;
		assert.equal(n, 1);
		await owner`UPDATE db_check SET n = 0`;
		await close();
	});

	await scenario("no-statement-stays-prepared", async () => {
		const { sql, close } = await open({ maxConnections: 1 });
		const count = (id: number) =>
			run(sql<{ n: number }>`
				SELECT count(*)::int AS n FROM pg_prepared_statements WHERE ${id}::int > 0`);
		await count(1);
		assert.equal((await count(2))[0].n, 0);
		await close();
	});

	await scenario("never-more-connections-than-allowed", async () => {
		const { sql, close } = await open();
		const seen = await Promise.all(
			Array.from({ length: 16 }, () =>
				run(
					sql<{ pid: number }>`SELECT pg_backend_pid() AS pid, pg_sleep(0.1)`,
				),
			),
		);
		const pids = [...new Set(seen.map(([row]) => row.pid))];
		assert.equal(pids.length, 4);
		await close();
		assert.equal(await left(pids), 0, "gone when it is closed");
	});

	await scenario("the-issuer-itself-is-held-to-them", async () => {
		await owner.begin(async (tx) => {
			await tx`LOCK TABLE auth_settings`;
			const all = Array.from({ length: 6 }, () =>
				timed(() => live().apps.settings()),
			);
			assert.equal(await lockWaiters(5), 4, "connections");
			for (const { code, took } of await Promise.all(all)) {
				assert.equal(code, "55P03");
				between(took, 1_900, 5_500);
			}
		});
	});

	await scenario(
		"idle-and-old-connections-are-closed",
		async () => {
			const idle = async () => {
				const { sql, close } = await open();
				const pids = [await pid(sql)];
				await Bun.sleep(8_000);
				assert.equal(await alive(pids), 1, "after 8 s");
				await Bun.sleep(4_000);
				assert.equal(await alive(pids), 0, "after 12 s");
				assert.notEqual(await pid(sql), pids[0]);
				await close();
			};
			const old = async () => {
				const { sql, close } = await open({ connectionTTL: "1 second" });
				const pids = new Set<number>();
				for (const end = Date.now() + 3_500; Date.now() < end; ) {
					pids.add(await pid(sql));
					await Bun.sleep(20);
				}
				assert.ok(pids.size >= 3 && pids.size <= 4, `${pids.size} in 3.5 s`);
				await close();
			};
			await Promise.all([idle(), old()]);
		},
		20_000,
	);

	await scenario("a-connection-that-is-closed-is-replaced", async () => {
		const { sql, close } = await open();
		const kill = (one: number) => owner`SELECT pg_terminate_backend(${one})`;
		// Idle: the next statement does not notice.
		const first = await pid(sql);
		await kill(first);
		await Bun.sleep(100);
		assert.notEqual(await pid(sql), first);
		// In a transaction: it fails, and nothing of it stays or goes on.
		const reached: string[] = [];
		await assert.rejects(
			transaction(
				sql,
				Effect.gen(function* () {
					yield* sql`INSERT INTO db_check VALUES (3, 0)`;
					const [here] = yield* sql<{
						pid: number;
					}>`SELECT pg_backend_pid() AS pid`;
					yield* Effect.promise(() => kill(here.pid));
					yield* sql`INSERT INTO db_check VALUES (4, 0)`;
					reached.push("after");
				}),
			),
		);
		assert.deepEqual(reached, []);
		assert.equal(
			await rows(owner`SELECT count(*)::int AS n FROM db_check WHERE id > 2`),
			0,
		);
		assert.equal((await run(sql`SELECT 1 AS one`)).length, 1);
		await close();
	});

	await scenario(
		"a-database-that-goes-silent",
		async () => {
			// Before it has said anything.
			const mute = async () => {
				const proxy = await proxied();
				proxy.state.silent = true;
				const { sql, close } = await open({}, proxy.url);
				const { took } = await timed(() => run(sql`SELECT 1`));
				between(took, 2_900, 4_500);
				await close();
				// Nor does the issuer wait longer for one at its start.
				const began = Date.now();
				await assert.rejects(
					stellarcAuthApp(
						{ ...env, STELLARC_AUTH_DATABASE_URL: proxy.url },
						{ plugins: [fixture] },
					),
					/timed out/,
				);
				between(Date.now() - began, 2_900, 4_500);
				proxy.stop();
			};
			// With an idle connection: closing does not wait for it.
			const idle = async () => {
				const proxy = await proxied();
				const { sql, close } = await open({}, proxy.url);
				await run(sql`SELECT 1`);
				proxy.state.silent = true;
				const { took } = await timed(close);
				between(took, 0, 1_500);
				proxy.stop();
			};
			// And one opened before it is not kept for the statements after it.
			const back = async () => {
				const proxy = await proxied();
				const { sql, close } = await open({}, proxy.url);
				const before = await pid(sql);
				proxy.state.silent = true;
				const lost = run(sql`SELECT 1`).catch(() => {});
				await Bun.sleep(300);
				proxy.state.silent = false;
				assert.notEqual(await pid(sql), before);
				proxy.stop();
				await lost;
				await close();
			};
			await Promise.all([mute(), idle(), back()]);
		},
		30_000,
	);

	// Better Auth's pool: unheard, the loss of a connection in use ends the
	// process, and this check with it.
	await scenario("a-connection-lost-in-a-query-fails-only-it", async () => {
		const proxy = await proxied();
		const app = await stellarcAuthApp(
			{ ...env, STELLARC_AUTH_DATABASE_URL: proxy.url },
			{ plugins: [fixture] },
		);
		const keys = () =>
			app
				.handler(new Request(`${origin}/api/auth/jwks`))
				.then((response) => response.status);
		await owner.begin(async (tx) => {
			await tx`LOCK TABLE jwks`;
			const lost = keys();
			assert.equal(await lockWaiters(1), 1);
			proxy.cut();
			assert.ok((await lost) >= 500);
		});
		assert.equal(await keys(), 200);
		await app.dispose();
		proxy.stop();
	});

	await scenario("closing-waits-for-what-is-running", async () => {
		const { sql, close } = await open();
		let begun = () => {};
		const running = new Promise<void>((ok) => {
			begun = ok;
		});
		const slow = transaction(
			sql,
			Effect.gen(function* () {
				begun();
				yield* sql`SELECT pg_sleep(0.5)`;
				yield* sql`UPDATE db_check SET n = n + 1 WHERE id = 2`;
			}),
		);
		await running;
		await close();
		await slow;
		const [row] = await owner`SELECT n FROM db_check WHERE id = 2`;
		assert.equal(row?.n, 1);
		await assert.rejects(run(sql`SELECT 1`));
	});

	await scenario(
		"a-transaction-is-one-connection-and-all-or-nothing",
		async () => {
			const { sql, close } = await open();
			const held = owner`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'`;
			await transaction(
				sql,
				Effect.gen(function* () {
					yield* sql`SELECT pg_advisory_xact_lock(8)`;
					const pids = new Set<number>();
					for (let i = 0; i < 5; i++) {
						const [row] = yield* sql<{
							pid: number;
						}>`SELECT pg_backend_pid() AS pid`;
						pids.add(row.pid);
						yield* Effect.promise(() => Bun.sleep(5));
					}
					assert.equal(pids.size, 1);
					assert.equal((yield* Effect.promise(() => held))[0]?.n, 1);
					// Another run is not in it, however it is started.
					assert.ok(!pids.has(yield* Effect.promise(() => pid(sql))));
				}),
			);
			class Mine extends Error {}
			await assert.rejects(
				transaction(
					sql,
					Effect.gen(function* () {
						yield* sql`UPDATE db_check SET n = 99 WHERE id = 1`;
						throw new Mine("no");
					}),
				),
				Mine,
			);
			assert.equal(await rows(owner`SELECT n FROM db_check WHERE id = 1`), 0);
			// Two at once: the second reads what the first has written.
			const add = () =>
				transaction(
					sql,
					Effect.gen(function* () {
						yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${"db-check"}, 0))`;
						const [row] = yield* sql<{
							n: number;
						}>`SELECT n FROM db_check WHERE id = 1`;
						yield* Effect.promise(() => Bun.sleep(10));
						yield* sql`UPDATE db_check SET n = ${row.n + 1} WHERE id = 1`;
					}),
				);
			await Promise.all(Array.from({ length: 10 }, add));
			assert.equal(await rows(owner`SELECT n FROM db_check WHERE id = 1`), 10);
			await close();
		},
	);

	// The changes whose own check has no such case.
	await scenario("a-change-and-its-audit-row-land-together", async () => {
		const target = { audience: "https://db-check.test", redirects: [] };
		await apps.provisionApp(await who("owner-user"), {
			app: "first",
			audience: "https://first.test",
		});
		await owner`INSERT INTO auth_permission VALUES ('first', 'first:a:read')`;
		await setCeiling("owner-user", "acme", {
			permissions: ["first:a:read"],
		});
		await setRoleGrants("owner-user", "acme", "crew", ["first:a:read"]);
		await aliceRole("owner");
		await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-bob', 'acme', 'bob', 'member', now())`;
		await owner`DELETE FROM auth_platform`;
		await owner.unsafe(`
			CREATE FUNCTION db_check_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit row'; END $$;
			CREATE TRIGGER db_check_refuse BEFORE INSERT ON auth_audit FOR EACH ROW EXECUTE FUNCTION db_check_refuse()`);
		const pin = () =>
			owner`INSERT INTO auth_platform(one, org_id) VALUES (true, 'platform-org')`;
		const state = async () =>
			JSON.stringify(
				await Promise.all([
					owner`SELECT * FROM auth_platform`,
					owner`SELECT * FROM auth_app ORDER BY app`,
					owner`SELECT * FROM "oauthClient" ORDER BY id`,
					owner`SELECT * FROM "oauthResource" ORDER BY id`,
					owner`SELECT * FROM "oauthClientResource" ORDER BY id`,
					owner`SELECT * FROM auth_org_ceiling ORDER BY 1, 2`,
					owner`SELECT * FROM auth_role ORDER BY 1, 2`,
					owner`SELECT * FROM auth_role_grant ORDER BY 1, 2, 3`,
					owner`SELECT * FROM auth_settings`,
					owner`SELECT * FROM member ORDER BY 1`,
				]),
			);
		const refused = async (change: () => Promise<unknown>) => {
			const before = await state();
			await assert.rejects(change(), /no audit row/);
			assert.equal(await state(), before, `${change}`);
		};
		try {
			await refused(() => ownerApps.pinPlatformOrg("platform-org"));
			await pin();
			await refused(async () =>
				apps.provisionApp(await who("owner-user"), {
					app: "second",
					...target,
				}),
			);
			await refused(() =>
				setCeiling("owner-user", "acme", { permissions: [] }),
			);
			await refused(() => setRoleGrants("owner-user", "acme", "crew", []));
			await refused(() => setRoleGrants("owner-user", "acme", "new", []));
			await refused(async () =>
				apps.deleteRole(await who("owner-user"), "acme", "crew", {
					match: "*",
				}),
			);
			await refused(async () =>
				apps.setSettings(await who("owner-user"), { session_seconds: 999 }),
			);
			await refused(async () =>
				apps.setAppSettings(await who("owner-user"), "first", {
					sign_out: "app",
				}),
			);
			await refused(async () =>
				apps.changeRoles(await who("alice"), "acme", "bob", { add: ["admin"] }),
			);
			await refused(async () =>
				apps.removeMember(await who("alice"), "acme", "bob"),
			);
			await refused(async () => apps.leaveOrg(await who("bob"), "acme"));
		} finally {
			await owner`DROP FUNCTION db_check_refuse() CASCADE`;
			await owner`DELETE FROM auth_platform`;
			await pin();
			await owner`DELETE FROM member WHERE id='m-bob'`;
			await aliceRole("engineer");
		}
	});

	await scenario(
		"two-managed-at-once-and-every-turn-comes-back",
		async () => {
			const { sql, close } = await open();
			/** How many of these began while none could end. */
			const begun = async (n: number) => {
				const gate = Promise.withResolvers<void>();
				let count = 0;
				const all = Array.from({ length: n }, () =>
					managed(
						sql,
						Effect.promise(() => {
							count++;
							return gate.promise;
						}),
					),
				);
				await Bun.sleep(200);
				const early = count;
				gate.resolve();
				await Promise.all(all);
				assert.equal(count, n, "the others go on when there is a turn");
				return early;
			};
			assert.equal(await begun(6), 2);

			// However one ends.
			const lost = await open();
			await lost.close();
			const change = sql`UPDATE db_check SET n = 7 WHERE id = 1`;
			const [before] = await owner`SELECT n FROM db_check WHERE id = 1`;
			const failing: [string, () => Promise<unknown>][] = [
				[
					"403",
					() =>
						managed(
							sql,
							Effect.gen(function* () {
								yield* change;
								throw new Refused(403, "refused");
							}),
						),
				],
				["22012", () => managed(sql, sql`SELECT 1/0`)],
				["25006", () => managed(sql, change, SNAPSHOT)],
				["42601", () => managed(sql, sql`SELECT 1`, "BEGIN nonsense")],
				["no database", () => managed(lost.sql, sql`SELECT 1`)],
			];
			for (let i = 0; i < 50; i++) {
				const [how, fail] = failing[i % failing.length];
				const error = await fail().then(
					() => undefined,
					(e) => e,
				);
				assert.ok(error, how);
				if (how !== "no database")
					assert.equal(String(error.status ?? error.code), how);
			}
			assert.equal(await begun(4), 2, "after 50 that failed");
			// One that PostgreSQL ends, and one whose connection is gone.
			await owner.begin(async (tx) => {
				await tx`SELECT 1 FROM db_check WHERE id = 1 FOR UPDATE`;
				const waits = timed(() => managed(sql, change));
				const gone = sqlState(() =>
					managed(
						sql,
						Effect.gen(function* () {
							const [here] = yield* sql<{
								pid: number;
							}>`SELECT pg_backend_pid() AS pid`;
							yield* Effect.promise(
								() => tx`SELECT pg_terminate_backend(${here.pid})`,
							);
							yield* change;
						}),
					),
				);
				assert.notEqual(await gone, "allowed");
				assert.equal((await waits).code, "55P03");
			});
			assert.equal(await begun(4), 2, "after a timeout and a lost connection");

			// Too late for a turn: told so, and it never runs.
			let ran = 0;
			await withoutTurns(async () => {
				const late = await Promise.all(
					Array.from({ length: 20 }, async () => {
						const since = Date.now();
						const error = await managed(
							sql,
							Effect.sync(() => ran++),
						).catch((e) => e);
						assert.ok(error instanceof Refused);
						return {
							answer: [error.status, error.reason, error.detail],
							took: Date.now() - since,
						};
					}),
				);
				for (const { answer, took } of late) {
					assert.deepEqual(answer, [429, "capacity", { retry_after: 1 }]);
					between(took, 1_900, 3_000);
				}
			});
			assert.equal(await begun(4), 2, "after 20 that came too late");
			assert.equal(ran, 0);
			assert.deepEqual(
				(await owner`SELECT n FROM db_check WHERE id = 1`)[0],
				before,
			);
			await close();
		},
		20_000,
	);

	await scenario("nothing-managed-runs-on-a-restored-database", async () => {
		const { sql, close } = await open();
		let ran = 0;
		const count = Effect.sync(() => ++ran);
		const [{ sealed_table }] =
			await owner`SELECT sealed_table FROM auth_instance`;
		await owner`UPDATE auth_instance SET sealed_table = 0`;
		try {
			await assert.rejects(managed(sql, count), /was restored/);
			assert.equal(ran, 0);
		} finally {
			await owner`UPDATE auth_instance SET sealed_table = ${sealed_table}`;
		}
		await managed(sql, count);
		assert.equal(ran, 1);
		await close();
	});

	await scenario("names-have-one-turn-and-not-the-managers", async () => {
		const { sql, close } = await open();
		let ran = 0;
		const count = Effect.sync(() => ++ran);
		/** Runs `work` while names have their turn. */
		const whileNamed = async (work: () => Promise<void>) => {
			const gate = Promise.withResolvers<void>();
			const inside = Promise.withResolvers<void>();
			const over = named(
				sql,
				Effect.promise(() => {
					inside.resolve();
					return gate.promise;
				}),
				SNAPSHOT,
			);
			try {
				await Promise.race([inside.promise, over]);
				await work();
			} finally {
				gate.resolve();
				await over;
			}
		};
		await whileNamed(async () => {
			const since = Date.now();
			const next = named(sql, count).catch((e) => e);
			await Promise.all([managed(sql, count), managed(sql, count)]);
			await transaction(sql, count);
			assert.equal(ran, 3, "everything else goes on, and names wait");
			// Too late for a turn: told so, and it never runs.
			const late = await next;
			assert.ok(late instanceof Refused);
			assert.deepEqual(
				[late.status, late.reason, late.detail],
				[429, "capacity", { retry_after: 1 }],
			);
			between(Date.now() - since, 1_900, 2_800);
		});
		assert.equal(ran, 3);
		await withoutTurns(() => named(sql, count));
		assert.equal(ran, 4, "nor do they wait for managers");
		// However one ends.
		for (const [code, work, begin] of [
			["22012", sql`SELECT 1/0`],
			["25006", sql`UPDATE db_check SET n = 7 WHERE id = 1`, SNAPSHOT],
			["42601", sql`SELECT 1`, "BEGIN nonsense"],
		] as const)
			assert.equal(await sqlState(() => named(sql, work, begin)), code);
		await named(sql, count);
		assert.equal(ran, 5);
		await close();
	});

	await scenario("a-snapshot-is-one-moment-and-only-reads", async () => {
		const { sql, close } = await open();
		const read = sql<{ n: number }>`SELECT n FROM db_check WHERE id = 2`;
		const seen = await transaction(
			sql,
			Effect.gen(function* () {
				const [before] = yield* read;
				yield* Effect.promise(
					() => owner`UPDATE db_check SET n = n + 1 WHERE id = 2`,
				);
				const [after] = yield* read;
				return [before.n, after.n];
			}),
			SNAPSHOT,
		);
		assert.equal(seen[0], seen[1]);
		assert.equal((await run(read))[0].n, seen[0] + 1);
		assert.equal(
			await sqlState(() =>
				transaction(
					sql,
					Effect.gen(function* () {
						yield* sql`UPDATE db_check SET n = 0 WHERE id = 2`;
					}),
					SNAPSHOT,
				),
			),
			"25006",
		);
		await close();
	});

	await scenario("a-bad-url-is-not-repeated", async () => {
		for (const url of [
			"not a url: private",
			"postgres://user:private@host:99999/db",
			"postgres://user:%zzprivate@host/db",
			"mysql://user:private@host/db",
		])
			await assert.rejects(open({}, url), (error) => {
				assert.match(String(error), /The database URL cannot be used/);
				return (
					!Bun.inspect(error).includes("rivate@") &&
					!Bun.inspect(error).includes(url)
				);
			});
	});

	await scenario("an-error-has-its-code", async () => {
		const { sql, close } = await open();
		for (const [text, code] of [
			["INSERT INTO db_check VALUES (1, 0)", "23505"],
			["UPDATE db_check SET id = 5", "42501"],
			["DELETE FROM db_check", "42501"],
			["SELECT 1/0", "22012"],
			["SELECT * FROM nowhere", "42P01"],
			["DO $$ BEGIN EXECUTE 'SELECT 1; COMMIT'; END $$", "0A000"],
		])
			assert.equal(await sqlState(() => run(sql.unsafe(text))), code, text);
		const repeat = (wait: () => Promise<unknown>) =>
			transaction(
				sql,
				Effect.gen(function* () {
					yield* sql`SELECT n FROM db_check`;
					yield* Effect.promise(wait);
					yield* sql`UPDATE db_check SET n = n + 1 WHERE id = 2`;
				}),
				"BEGIN ISOLATION LEVEL REPEATABLE READ",
			);
		assert.equal(
			await sqlState(() =>
				repeat(() => owner`UPDATE db_check SET n = n + 1 WHERE id = 2`.then()),
			),
			"40001",
		);
		await close();
	});
});
