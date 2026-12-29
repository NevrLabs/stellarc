import assert from "node:assert/strict";
import type postgres from "postgres";
import {
	auditFaults,
	build,
	check,
	createRuntimeRole,
	fixtureKinds,
	migrate,
	migrateTo,
	owner,
	roleName,
	rows,
	runtime,
	scenario,
	seed,
	sqlState,
} from "./check-harness";

type Db = postgres.Sql | postgres.TransactionSql;
/** Writes a row as `audit()` does. */
const write = (
	sql: Db,
	subject: string,
	detail: object,
	kind = "audit.fixture",
) => sql`
	INSERT INTO auth_audit(actor, kind, subject, detail)
	VALUES ('system:check', ${kind}, ${subject}, ${sql.json(detail as never)})`;
const newest = async () => {
	const [row] =
		await owner`SELECT id::int, detail FROM auth_audit ORDER BY id DESC LIMIT 1`;
	const kept = await owner`
		SELECT field, user_id, value FROM auth_audit_private WHERE audit_id = ${row.id} ORDER BY field`;
	return {
		id: Number(row.id),
		detail: row.detail,
		kept: kept.map(({ field, user_id, value }) => [field, user_id, value]),
	};
};
const count = () =>
	rows(owner`SELECT count(*)::int AS n FROM auth_audit_private`);

await check(async () => {
	fixtureKinds.add("audit.fixture").add("fixture.deny");
	await createRuntimeRole();
	await scenario("the-rows-from-before-stay-as-they-are", async () => {
		await migrateTo("audit-sign-ins");
		await write(owner, "platform", { reason: "not_a_member" }, "fixture.deny");
		const [before] = await owner`SELECT * FROM auth_audit`;
		await migrate();
		const [after] = await owner`SELECT * FROM auth_audit ORDER BY id LIMIT 1`;
		assert.deepEqual(after, before);
		assert.equal(await count(), 0);
	});
	await seed();

	await scenario("what-was-typed-is-beside-the-row-not-in-it", async () => {
		const reason = "Left on Friday";
		await write(runtime, "user:alice", {
			reason,
			address: "192.0.2.7",
			device: "Firefox",
			org: "acme",
		});
		const row = await newest();
		assert.deepEqual(row.detail, { org: "acme" });
		assert.deepEqual(row.kept, [
			["address", "alice", "192.0.2.7"],
			["device", "alice", "Firefox"],
			["reason", "alice", reason],
		]);
		const [{ text }] =
			await owner`SELECT string_agg(a::text, '') AS text FROM auth_audit a`;
		for (const word of [reason, "192.0.2.7", "Firefox"])
			assert.ok(!text.includes(word));
		// Of nobody, when the row is about none: a thing, or a person who is not there.
		for (const subject of [
			"org:alice",
			"platform",
			"user:nobody",
			"role:alice",
		])
			await write(runtime, subject, { reason }).then(async () =>
				assert.deepEqual((await newest()).kept, [["reason", null, reason]]),
			);
		await write(runtime, "user:alice", { reason: null, address: 7 });
		const odd = await newest();
		assert.deepEqual([odd.detail, odd.kept], [{}, [["address", "alice", "7"]]]);
		await write(runtime, "user:alice", { sent: true });
		const plain = await newest();
		assert.deepEqual([plain.detail, plain.kept], [{ sent: true }, []]);
		// Whoever writes it, and as a copy that is restored.
		await owner.begin(async (tx) => {
			await tx`SET LOCAL session_replication_role = replica`;
			await write(tx, "user:alice", { reason });
		});
		const copied = await newest();
		assert.deepEqual([copied.detail, copied.kept.length], [{}, 1]);
	});

	await scenario("the-code-of-a-refusal-stays", async () => {
		await write(
			runtime,
			"user:alice",
			{ reason: "not_a_member", address: "192.0.2.8" },
			"fixture.deny",
		);
		const { detail, kept } = await newest();
		assert.deepEqual(detail, { reason: "not_a_member" });
		assert.deepEqual(kept, [["address", "alice", "192.0.2.8"]]);
	});

	await scenario("neither-is-there-without-the-other", async () => {
		const before = await count();
		await assert.rejects(
			runtime.begin(async (tx) => {
				await write(tx, "user:alice", { reason: "undone" });
				throw new Error("undone");
			}),
			/undone/,
		);
		// Nor by its owner's hand.
		assert.equal(
			await sqlState(
				() =>
					owner`INSERT INTO auth_audit_private VALUES (999999, 'reason', 'alice', 'x')`,
			),
			"23503",
		);
		assert.equal(await count(), before);
		await write(runtime, "user:alice", { reason: "one", device: "two" });
		assert.equal(await count(), before + 2);
		const { id } = await newest();
		assert.equal(
			await sqlState(
				() =>
					owner`INSERT INTO auth_audit_private VALUES (${id}, 'name', 'alice', 'x')`,
			),
			"23514",
		);
		await owner`DELETE FROM auth_audit WHERE id = ${id}`;
		assert.equal(await count(), before);
	});

	await scenario("a-persons-go-with-them-and-nobody-elses", async () => {
		await owner`DELETE FROM auth_audit_private`;
		await owner`INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ('leaver', 'Leaver', 'leaver@identity.invalid', true, now(), now())`;
		for (const subject of ["user:leaver", "user:alice", "platform"])
			await write(runtime, subject, { reason: "Asked for it", device: "x" });
		const trail = () => owner`SELECT * FROM auth_audit ORDER BY id`;
		const before = await trail();
		await owner`DELETE FROM "user" WHERE id = 'leaver'`;
		assert.deepEqual(
			(
				await owner`SELECT DISTINCT user_id FROM auth_audit_private ORDER BY user_id`
			).map(({ user_id }) => user_id),
			["alice", null],
		);
		assert.equal(await count(), 4);
		assert.deepEqual(await trail(), before, "every row is still there");
	});

	await scenario("the-runtime-role-has-no-right-on-it", async () => {
		for (const statement of [
			"SELECT 1 FROM auth_audit_private",
			"SELECT value FROM auth_audit_private",
			"INSERT INTO auth_audit_private VALUES (1, 'reason', NULL, 'x')",
			"UPDATE auth_audit_private SET value = 'x'",
			"DELETE FROM auth_audit_private",
			"TRUNCATE auth_audit_private",
			"CREATE TEMP TABLE mine(id bigint, kind text, subject text, detail jsonb); CREATE TRIGGER mine BEFORE INSERT ON mine FOR EACH ROW EXECUTE FUNCTION auth_audit_withhold()",
		])
			assert.equal(
				await sqlState(() => runtime.unsafe(statement)),
				"42501",
				statement,
			);
	});

	await scenario(
		"no-start-without-what-keeps-it-apart",
		async () => {
			const starts = async () => (await build()).dispose();
			const [made] = await owner`
				SELECT pg_get_triggerdef(oid) AS trigger, pg_get_functiondef(tgfoid) AS function
				FROM pg_trigger WHERE tgname = 'auth_audit_withhold'`;
			const name = "auth_audit_withhold";
			const always = `ALTER TABLE auth_audit ENABLE ALWAYS TRIGGER ${name}`;
			const drop = `DROP TRIGGER ${name} ON auth_audit`;
			const again = `${made.trigger}; ${always}`;
			const changed = (from: string | RegExp, to: string) => {
				const text = String(made.function).replace(from, to);
				assert.notEqual(text, made.function);
				return text;
			};
			const keys = await owner`
				SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
				WHERE conrelid = 'auth_audit_private'::regclass AND contype IN ('f', 'c') ORDER BY conname`;
			assert.equal(keys.length, 3);
			const constraints = keys.flatMap(({ conname, def }) => {
				const gone = `ALTER TABLE auth_audit_private DROP CONSTRAINT ${conname}`;
				const back = `ALTER TABLE auth_audit_private ADD CONSTRAINT ${conname}`;
				const weaker = [
					def.replace(" ON DELETE CASCADE", ""),
					def.replace(" DEFERRABLE INITIALLY DEFERRED", ""),
					def.replace("'device'::text", "'device'::text, 'name'::text"),
				].filter((text) => text !== def);
				return [
					[gone, `${back} ${def}`],
					...weaker.map((text) => [
						`${gone}; ${back} ${text}`,
						`${gone}; ${back} ${def}`,
					]),
				].map(([change, undo]) => [
					change,
					undo,
					new RegExp(`${conname} is missing on "auth_audit_private"`),
				]);
			}) as [string, string, RegExp][];
			assert.equal(constraints.length, 7);
			const second = `CREATE TRIGGER ${name} BEFORE INSERT ON auth_audit_head FOR EACH ROW EXECUTE FUNCTION ${name}()`;
			const role = `"${roleName}"`;
			for (const [change, undo, reason = /stellarc-auth audit privileges/] of [
				[drop, again],
				[`ALTER TABLE auth_audit DISABLE TRIGGER ${name}`, always],
				[`ALTER TABLE auth_audit ENABLE TRIGGER ${name}`, always],
				[`ALTER TABLE auth_audit ENABLE REPLICA TRIGGER ${name}`, always],
				[
					`${drop}; ${String(made.trigger).replace("BEFORE INSERT", "BEFORE INSERT OR UPDATE")}; ${always}`,
					`${drop}; ${again}`,
				],
				[changed(", 'device'] END", "] END"), made.function],
				[changed("SECURITY DEFINER", "SECURITY INVOKER"), made.function],
				[changed("'pg_catalog'", "'pg_catalog', 'public'"), made.function],
				[
					second,
					`DROP TRIGGER ${name} ON auth_audit_head`,
					// Ours is refused with it: nobody can say which one is right.
					/foreign_objects: .*INSERT ON public\.auth_audit FOR/,
				],
				[
					`GRANT SELECT ON auth_audit_private TO ${role}`,
					`REVOKE SELECT ON auth_audit_private FROM ${role}`,
					/wrong_rights: auth_audit_private SELECT is held/,
				],
				[
					`GRANT INSERT (value) ON auth_audit_private TO ${role}`,
					`REVOKE INSERT (value) ON auth_audit_private FROM ${role}`,
					/wrong_rights: auth_audit_private\(value\) INSERT is held/,
				],
				...constraints,
			] as [string, string, RegExp?][]) {
				await owner.unsafe(change);
				await assert.rejects(build(), reason, change);
				await owner.unsafe(undo);
			}
			await starts();
		},
		30_000,
	);
	assert.deepEqual(await auditFaults(), []);
});
