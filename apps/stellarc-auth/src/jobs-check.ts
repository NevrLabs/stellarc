import assert from "node:assert/strict";
import { Effect } from "effect";
import type postgres from "postgres";
import type { Area } from "./area";
import { areas } from "./areas";
import {
	build,
	call,
	check,
	claims,
	cookie,
	everything,
	expect,
	json,
	live,
	machine,
	origin,
	owner,
	rows,
	scenario,
	start,
	userToken,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import type { Sql } from "./db";
import { jobsOf } from "./jobs";

const bare = (name: string) => name.replaceAll('"', "");
/** What is written to the log meanwhile, as `log: ...` and `error: ...`. */
async function logged<T>(work: () => Promise<T>) {
	const { log, error } = console;
	const lines: string[] = [];
	console.log = (...all) => void lines.push(`log: ${all.join(" ")}`);
	console.error = (...all) => void lines.push(`error: ${all.join(" ")}`);
	try {
		return { value: await work(), lines };
	} finally {
		Object.assign(console, { log, error });
	}
}
/** An issuer with one more area, and what its timer does when a minute is over. */
async function having(area: Partial<Area>) {
	const real = globalThis.setInterval;
	const ticks: (() => unknown)[] = [];
	(areas as Area[]).push({ restore: {}, ...area });
	globalThis.setInterval = ((work: () => unknown, millis: number) => {
		if (millis === 60_000) ticks.push(work);
		return real(work, millis);
	}) as typeof setInterval;
	try {
		const app = await build();
		assert.equal(ticks.length, 1, "one timer for each started issuer");
		return { app, tick: ticks[0] };
	} finally {
		globalThis.setInterval = real;
		(areas as Area[]).pop();
	}
}

await check(async () => {
	const { bootstrap } = await start();
	const { gateway } = await withGateway();
	const { kernel, appSettings } = await withKernel(bootstrap);
	await appSettings("kernel");
	const caller = await machine(kernel);
	const post = (path: string, body: unknown, by = caller) =>
		call("POST", path, { headers: { authorization: `Bearer ${by}` }, body });

	// Its own timer has nothing to do for an hour now, however long this takes.
	assert.deepEqual(await live().jobs(), {});

	/** Rows that ended so long ago, by the SQL of an interval. */
	const session = (id: string, ago: string) => owner`
		INSERT INTO session(id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${id}, ${`t-${id}`}, 'sam', now() - ${ago}::interval, now() - interval '9 days', now())`;
	const access = (id: string, ago: string) => owner`
		INSERT INTO "oauthAccessToken"(id, token, "clientId", "userId", "expiresAt", "createdAt", scopes)
		VALUES (${id}, ${`t-${id}`}, ${gateway.client_id}, 'sam', now() - ${ago}::interval, now(), '["openid"]')`;
	const refresh = (
		id: string,
		ago: string,
		{ replay, sid }: { replay?: string; sid?: string } = {},
	) => owner`
		INSERT INTO "oauthRefreshToken"(id, token, "clientId", "sessionId", "userId", "expiresAt", "createdAt", "rotatedAt", revoked, "rotationReplayExpiresAt", scopes)
		VALUES (${id}, ${`t-${id}`}, ${gateway.client_id}, ${sid ?? null}, 'sam', now() - ${ago}::interval, now(), now(), now(),
			now() - ${replay ?? null}::interval, '["openid"]')`;
	const page = (id: string, ago: string) => owner`
		INSERT INTO auth_password_token(token_hash, user_id, expires_at) VALUES (${id}, 'sam', now() - ${ago}::interval)`;
	const left = async (table: string, id = "id") =>
		(
			await owner`SELECT ${owner(id)} AS id FROM ${owner(table)} ORDER BY 1`
		).map((row) => String(row.id));
	const swept = {
		session: { id: "id", add: session },
		oauthAccessToken: { id: "id", add: access },
		oauthRefreshToken: { id: "id", add: refresh },
		auth_password_token: { id: "token_hash", add: page },
	};
	const audited = () => rows(owner`SELECT count(*)::int AS n FROM auth_audit`);

	await scenario("a-session-goes-a-day-after-its-end", async () => {
		const opened = async () => {
			const browser = await cookie("sam");
			const bearer = await userToken(kernel, browser);
			const answer = await expect(
				await post("/v1/sessions", { token: bearer }),
				201,
			);
			return {
				bearer,
				sid: String((await claims(bearer)).sid),
				key: String((await json(answer)).session),
			};
		};
		const [lives, hour, almost, day] = [
			await opened(),
			await opened(),
			await opened(),
			await opened(),
		];
		const end = (one: { sid: string }, ago: string) =>
			owner`UPDATE session SET "expiresAt" = now() - ${ago}::interval WHERE id=${one.sid}`;
		await end(lives, "-1 minute");
		await end(hour, "1 hour");
		await end(almost, "23 hours 59 minutes");
		await end(day, "24 hours 1 minute");
		// Such a one outlives its session.
		await refresh("outlives", "-1 day", { sid: day.sid });
		const before = await audited();
		const { value, lines } = await logged(() => live().jobs());
		assert.deepEqual(value, { "expired:session": 1 });
		assert.deepEqual(lines, ["log: Jobs, rows done: expired:session 1"]);
		assert.equal(await audited(), before, "no audit row");
		const stay = [lives, hour, almost].map(({ sid }) => sid).sort();
		const ofSam = (table: string, column: string) =>
			owner`SELECT DISTINCT ${owner(column)} AS id FROM ${owner(table)} WHERE ${owner(column)} = ANY(${[...stay, day.sid]}) ORDER BY 1`.then(
				(all) => all.map(({ id }) => String(id)).sort(),
			);
		assert.deepEqual(await ofSam("session", "id"), stay);
		assert.deepEqual(await ofSam("auth_app_session", "session_id"), stay);
		assert.deepEqual(await ofSam("auth_app_session_token", "session_id"), stay);
		const [{ sessionId }] =
			await owner`SELECT "sessionId" FROM "oauthRefreshToken" WHERE id='outlives'`;
		assert.equal(sessionId, null);

		// A used token of a session that lives is still a used one.
		assert.equal(
			await why(await post("/v1/sessions", { token: lives.bearer }), 401),
			"token_already_used",
		);
		for (const { key, bearer } of [hour, day]) {
			assert.equal(
				await why(
					await post("/v1/decisions/authorization", {
						session: key,
						org: "harbor",
					}),
					403,
				),
				"session_not_live",
			);
			assert.equal(
				await why(await post("/v1/sessions", { token: bearer }), 403),
				"session_not_live",
			);
		}
		// Signing out of one that was deleted has nothing to do, and says so.
		assert.deepEqual(
			await json(
				await expect(await post("/v1/sessions/end", { session: day.key }), 200),
			),
			{ ended: "already" },
		);
		assert.deepEqual(await logged(() => live().jobs()), {
			value: {},
			lines: [],
		});
		await owner`DELETE FROM session WHERE id = ANY(${stay})`;
		await owner`DELETE FROM "oauthRefreshToken"`;
	});

	await scenario("what-goes-and-what-is-kept", async () => {
		await access("a-live", "-1 minute");
		await access("a-hour", "1 hour");
		await access("a-day", "25 hours");
		// Renewed, and not over: it shows that a copy is used.
		await refresh("r-rotated", "-1 day", { replay: "9 days" });
		await refresh("r-hour", "1 hour");
		await refresh("r-day", "25 hours");
		await refresh("r-day-replay-later", "25 hours", { replay: "-1 hour" });
		await refresh("r-day-replay-hour", "25 hours", { replay: "1 hour" });
		await refresh("r-day-replay-day", "25 hours", { replay: "25 hours" });
		await page("p-live", "-1 minute");
		await page("p-hour", "1 hour");
		await page("p-day", "25 hours");
		await owner`INSERT INTO verification(id, identifier, value, "expiresAt") VALUES ('v', 'v', 'v', now() - interval '9 days')`;
		await owner`INSERT INTO "oauthClientAssertion"(id, "expiresAt") VALUES ('c', now() - interval '9 days')`;
		await owner`
			INSERT INTO invitation(id, "organizationId", email, role, status, "expiresAt", "inviterId")
			VALUES ('i', 'acme', 'late@identity.invalid', 'member', 'pending', now() - interval '9 days', 'owner-user')`;
		await owner`
			INSERT INTO jwks(id, "publicKey", "privateKey", "createdAt", "expiresAt")
			VALUES ('old-key', '{}', '{}', now() - interval '99 days', now() - interval '9 days')`;
		await owner`UPDATE "user" SET "banExpires" = now() - interval '9 days' WHERE id='sam'`;
		await owner`INSERT INTO auth_password_state(user_id, temporary_until) VALUES ('sam', now() - interval '9 days')`;
		const before = await everything();
		assert.deepEqual(await live().jobs(), {
			"expired:oauthAccessToken": 1,
			"expired:oauthRefreshToken": 2,
			"expired:auth_password_token": 1,
		});
		const after = await everything();
		assert.deepEqual(await left("oauthAccessToken"), ["a-hour", "a-live"]);
		assert.deepEqual(await left("oauthRefreshToken"), [
			"r-day-replay-hour",
			"r-day-replay-later",
			"r-hour",
			"r-rotated",
		]);
		assert.deepEqual(await left("auth_password_token", "token_hash"), [
			"p-hour",
			"p-live",
		]);
		for (const table of Object.keys(before))
			if (!Object.hasOwn(swept, bare(table)))
				assert.deepEqual(after[table], before[table], table);
		await owner`DELETE FROM jwks WHERE id='old-key'`;
		await owner`DELETE FROM invitation`;
		await owner`UPDATE "user" SET "banExpires" = NULL`;
		await owner`DELETE FROM auth_password_state`;
		for (const table of Object.keys(swept))
			await owner`DELETE FROM ${owner(table)}`;
	});

	// How many rows each statement deleted, and in which transaction.
	await owner.unsafe(`
		CREATE SCHEMA watch;
		CREATE TABLE watch.gone(n integer, tx text);
		CREATE FUNCTION watch.count() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
		BEGIN
			INSERT INTO watch.gone SELECT count(*), pg_current_xact_id()::text FROM old;
			RETURN NULL;
		END $$`);
	/** Counts the sessions that go meanwhile. Not longer: nothing starts with a stranger's
	 * trigger. */
	const watched = async <T>(work: () => Promise<T>) => {
		await owner.unsafe(
			"TRUNCATE watch.gone; CREATE TRIGGER watching AFTER DELETE ON session REFERENCING OLD TABLE AS old FOR EACH STATEMENT EXECUTE FUNCTION watch.count()",
		);
		try {
			return await work();
		} finally {
			await owner`DROP TRIGGER watching ON session`;
		}
	};
	/** As much hangs on each of these as on a busy one. */
	const many = async (count: number) => {
		await owner`
			INSERT INTO session(id, token, "userId", "expiresAt", "updatedAt")
			SELECT 'many-' || i, 'many-' || i, 'sam', now() - interval '2 days', now() FROM generate_series(1, ${count}::int) i`;
		await owner`
			INSERT INTO auth_app_session(key_hash, client_id, session_id, user_id, sign_out)
			SELECT encode(sha256(convert_to(i || '-' || k, 'UTF8')), 'hex'), ${kernel.client_id}, 'many-' || i, 'sam', 'all'
			FROM generate_series(1, ${count}::int) i, generate_series(1, 4) k`;
		await owner`
			INSERT INTO auth_app_session_token(jti, session_id)
			SELECT 'many-' || i || '-' || k, 'many-' || i FROM generate_series(1, ${count}::int) i, generate_series(1, 20) k`;
	};
	const gone = () => owner`SELECT n, tx FROM watch.gone ORDER BY n DESC`;

	await scenario(
		"a-thousand-at-a-time",
		async () => {
			await many(2500);
			const began = performance.now();
			assert.deepEqual(await watched(live().jobs), { "expired:session": 2500 });
			console.log(
				`2500 sessions, 10,000 app sessions and 50,000 token ids in ${Math.round(performance.now() - began)} ms`,
			);
			const all = await gone();
			assert.deepEqual(
				all.map(({ n }) => n),
				[1000, 1000, 500],
			);
			assert.equal(new Set(all.map(({ tx }) => tx)).size, 3, "transactions");
			assert.deepEqual(await left("auth_app_session_token", "jti"), []);
		},
		30_000,
	);

	await scenario(
		"two-processes-delete-each-row-once",
		async () => {
			const second = await build();
			try {
				await many(2500);
				const done = await watched(() =>
					Promise.all([live().jobs(), second.jobs()]),
				);
				const total = done.reduce(
					(n, one) => n + (one["expired:session"] ?? 0),
					0,
				);
				const all = await gone();
				assert.equal(total, 2500);
				assert.equal(
					all.reduce((n, one) => n + one.n, 0),
					2500,
				);
				assert.deepEqual(await left("auth_app_session", "key_hash"), []);
				// While one is at it, the other leaves that job alone, and does the rest.
				await session("s", "2 days");
				await access("a", "2 days");
				await owner.begin(async (tx) => {
					await tx`SELECT pg_advisory_xact_lock(hashtextextended('stellarc-auth:job:expired:session', 0))`;
					assert.deepEqual(await second.jobs(), {
						"expired:oauthAccessToken": 1,
					});
				});
				assert.deepEqual(await second.jobs(), { "expired:session": 1 });
			} finally {
				await second.dispose();
			}
		},
		30_000,
	);

	await scenario("a-row-that-is-held-is-left-for-the-next-round", async () => {
		for (const [table, { id, add }] of Object.entries(swept)) {
			for (const one of ["one", "two", "three"]) await add(one, "2 days");
			await owner.begin(async (tx: postgres.TransactionSql) => {
				await tx`SELECT 1 FROM ${tx(table)} WHERE ${tx(id)} = 'two' FOR UPDATE`;
				const { value, lines } = await logged(() => live().jobs());
				assert.deepEqual(value, { [`expired:${table}`]: 2 }, table);
				assert.equal(lines.length, 1, "nothing was waited for");
			});
			assert.deepEqual(await left(table, id), ["two"], table);
			assert.deepEqual(await live().jobs(), { [`expired:${table}`]: 1 });
		}
	});

	// Deleting a session writes in the tokens that name it. Somebody may hold one of those.
	await scenario("a-job-gives-way-to-a-request", async () => {
		await session("s-named", "2 days");
		await refresh("r-names-it", "-1 day", { sid: "s-named" });
		await page("p", "2 days");
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM "oauthRefreshToken" WHERE id='r-names-it' FOR UPDATE`;
			const since = performance.now();
			const { value, lines } = await logged(() => live().jobs());
			const took = performance.now() - since;
			assert.ok(took < 900, `before a deadlock is looked for: ${took} ms`);
			assert.deepEqual(value, { "expired:auth_password_token": 1 });
			assert.deepEqual(lines, [
				"error: Job expired:session failed: 55P03",
				"log: Jobs, rows done: expired:auth_password_token 1",
			]);
		});
		assert.deepEqual(await live().jobs(), { "expired:session": 1 });
		await owner`DELETE FROM "oauthRefreshToken"`;
	});

	await scenario("a-job-that-fails-stops-nothing-else", async () => {
		const asked: number[] = [];
		let broken = true;
		let tries = 0;
		const { app, tick } = await having({
			jobs: {
				throws: {
					every: 60,
					run: () => {
						throw new Error("a word of sam@identity.invalid");
					},
				},
				refused: {
					every: 3600,
					run: (sql) => {
						tries++;
						return broken
							? Effect.as(sql`SELECT 'sam@identity.invalid'::integer`, 1)
							: Effect.succeed(1);
					},
				},
				counts: {
					every: 3600,
					run: (_, most) =>
						Effect.sync(() => [most, most, 7][asked.push(most) - 1] ?? 0),
				},
			},
		});
		/** The timer's own round, to its end. */
		const minute = () => logged(async () => tick());
		try {
			const failed = "error: Job throws failed: Error";
			assert.deepEqual((await minute()).lines, [
				failed,
				"error: Job refused failed: 22P02",
				"log: Jobs, rows done: counts 2007",
			]);
			assert.deepEqual(asked, [1000, 1000, 1000]);
			await expect(await app.handler(new Request(`${origin}/health`)), 200);
			// What failed is due at once, and what did not only after its time.
			broken = false;
			assert.deepEqual((await minute()).lines, [
				failed,
				"log: Jobs, rows done: refused 1",
			]);
			assert.deepEqual((await minute()).lines, [failed]);
			assert.deepEqual([tries, asked.length], [2, 3]);
			// A schedule has no memory of when it last ran.
			await logged(() => app.jobs());
			assert.deepEqual([tries, asked.length], [3, 4]);
			// One that fails when it is asked for is due at once too, not after its old time.
			broken = true;
			await logged(() => app.jobs());
			broken = false;
			assert.deepEqual((await minute()).lines, [
				failed,
				"log: Jobs, rows done: refused 1",
			]);
			assert.deepEqual([tries, asked.length], [5, 5]);
		} finally {
			await app.dispose();
		}
		// The timer has ended with the issuer.
		assert.deepEqual((await minute()).lines, []);
		assert.equal(tries, 5);
	});

	await scenario("a-job-that-fails-with-nothing-ends-no-runner", async () => {
		let ran = 0;
		const { app } = await having({
			jobs: {
				nothing: { every: 60, run: () => Effect.fail(null) },
				odd: {
					every: 60,
					run: () => Effect.fail({ code: "sam@identity.invalid" }),
				},
				later: {
					every: 60,
					run: () =>
						Effect.sync(() => {
							ran++;
							return 1;
						}),
				},
			},
		});
		// Every job once, to the end of the round: no timer and no window to guess at.
		const round = () => logged(() => app.jobs());
		try {
			// A failure that is nothing at all, one whose only field is a word: the runner
			// goes on, and the word is not written.
			const lines = [
				"error: Job nothing failed: unknown",
				"error: Job odd failed: unknown",
				"log: Jobs, rows done: later 1",
			];
			assert.deepEqual((await round()).lines, lines);
			assert.equal(ran, 1);
			// The next round runs them all again.
			assert.deepEqual((await round()).lines, lines);
			assert.equal(ran, 2);
		} finally {
			await app.dispose();
		}
	});

	await scenario("a-day-is-twenty-four-hours-in-any-zone", async () => {
		// A calendar day is 23 hours at a spring-forward: the rule is about hours.
		const [clock] = await owner`
			WITH z AS MATERIALIZED (SELECT set_config('TimeZone', 'America/New_York', true))
			SELECT timestamptz '2026-03-09 04:30:00+00' - interval '24 hours' = timestamptz '2026-03-08 04:30:00+00' AS hours,
				timestamptz '2026-03-09 04:30:00+00' - interval '1 day' = timestamptz '2026-03-08 05:30:00+00' AS calendar
			FROM z`;
		assert.deepEqual({ ...clock }, { hours: true, calendar: true });
		// And what the sweep asks PostgreSQL for is hours.
		const texts: string[] = [];
		const seen = Object.assign(
			(parts: TemplateStringsArray | string) => {
				texts.push(typeof parts === "string" ? parts : parts.join("?"));
				return Effect.succeed([]);
			},
			{ and: (all: unknown) => all },
		);
		const sweep = jobsOf(areas).get("expired:session");
		if (!sweep) throw new Error("no sweep of sessions");
		await Effect.runPromise(sweep.run(seen as unknown as Sql, 10));
		assert.ok(texts.some((text) => text.includes("interval '24 hours'")));
		assert.ok(!texts.some((text) => text.includes("'1 day'")));
	});

	await scenario("stopping-waits-for-the-transaction-under-way", async () => {
		const began = Promise.withResolvers<void>();
		const done: string[] = [];
		const { app } = await having({
			jobs: {
				slow: {
					every: 60,
					run: (sql, most) =>
						Effect.gen(function* () {
							began.resolve();
							yield* sql`SELECT pg_sleep(0.7)`;
							done.push("slow");
							return most;
						}),
				},
				after: {
					every: 60,
					run: () => Effect.sync(() => done.push("after")),
				},
			},
		});
		const { lines } = await logged(async () => {
			const round = app.jobs();
			await began.promise;
			const since = performance.now();
			await app.dispose();
			const took = performance.now() - since;
			assert.ok(took > 500 && took < 3000, `${took} ms`);
			assert.deepEqual(await round, { slow: 1000 });
			assert.deepEqual(await app.jobs(), {});
		});
		assert.deepEqual(done, ["slow"], "nothing begins after it");
		assert.deepEqual(lines, ["log: Jobs, rows done: slow 1000"]);
	});

	await scenario("a-restored-database-is-left-as-it-is", async () => {
		await session("s-restored", "2 days");
		const second = await build();
		try {
			await owner`UPDATE auth_instance SET restores = restores + 1`;
			const { value, lines } = await logged(() => second.jobs());
			assert.deepEqual(value, {});
			assert.ok(lines.length >= 4 && lines.every((l) => l.includes("failed")));
			assert.ok((await left("session")).includes("s-restored"));
		} finally {
			await owner`UPDATE auth_instance SET restores = restores - 1`;
			await second.dispose();
		}
		assert.deepEqual(await live().jobs(), { "expired:session": 1 });
	});

	const starts = async () => (await build()).dispose();
	await scenario("every-expiry-is-spoken-for", async () => {
		const found = await owner`
			SELECT c.relname AS "table", a.attname AS "column" FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
			WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attname ILIKE '%expir%'`;
		// Written out, so that a question that finds nothing is noticed.
		assert.ok(found.length >= 12, `${found.length} columns`);
		for (const area of areas)
			for (const [table, said] of Object.entries(area.expires ?? {})) {
				const columns = found.filter((one) => one.table === bare(table));
				assert.ok(columns.length, `${table} has an expiry`);
				const expires = area.expires as Record<string, unknown>;
				delete expires[table];
				try {
					await assert.rejects(
						build(),
						new RegExp(
							`^Error: undeclared_expiry: ${bare(table)}\\.${columns.map((one) => one.column).sort()[0]}[,.]`,
						),
					);
				} finally {
					expires[table] = said;
				}
			}
		await starts();
	});

	await scenario("a-new-expiry-refuses-the-start", async () => {
		for (const [table, reason] of [
			["auth_app", /undeclared_expiry: auth_app\.gone_EXPIRED\./],
			// Also beside one that is said.
			["session", /undeclared_expiry: session\.gone_EXPIRED\./],
		] as const) {
			await owner`ALTER TABLE ${owner(table)} ADD "gone_EXPIRED" timestamptz`;
			await assert.rejects(build(), reason);
			// The build before the one that added it goes on: that one has answered.
			await owner`INSERT INTO auth_migration(position, id, checksum, old_code_ok) SELECT max(position) + 1, 'later', 'x', true FROM auth_migration`;
			await logged(starts);
			await owner`DELETE FROM auth_migration WHERE id = 'later'`;
			await owner`ALTER TABLE ${owner(table)} DROP COLUMN "gone_EXPIRED"`;
		}
		const job = { every: 60, run: () => Effect.succeed(0) };
		const bad: [Area[], RegExp][] = [
			[
				[{ restore: {}, expires: { member: ["ends_at"] } }],
				/^Error: unknown_expiry: member\.ends_at$/,
			],
			[
				[{ restore: {}, expires: { '"oauthAccessToken"': "keep" } }],
				/^Error: two_expiries: oauthAccessToken$/,
			],
			[
				[
					{ restore: {}, jobs: { same: job } },
					{ restore: {}, jobs: { same: job } },
				],
				/^Error: two_jobs: same$/,
			],
			[
				[{ restore: {}, jobs: { "expired:session": job } }],
				/^Error: two_jobs: expired:session$/,
			],
		];
		for (const [more, reason] of bad) {
			(areas as Area[]).push(...more);
			try {
				await assert.rejects(build(), reason);
			} finally {
				(areas as Area[]).splice(-more.length);
			}
		}
		await starts();
	});

	await scenario("each-has-an-index-that-finds-it", async () => {
		for (const area of areas)
			for (const [table, columns] of Object.entries(area.expires ?? {})) {
				if (columns === "keep") continue;
				const [index] = await owner`
					SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
					WHERE i.indrelid = to_regclass(${table}) AND a.attname = ${columns[0]} AND i.indisvalid`;
				assert.ok(index, `${table}(${columns[0]})`);
			}
	});
	await owner`DROP SCHEMA watch CASCADE`;
});
