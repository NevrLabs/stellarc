import assert from "node:assert/strict";
import postgres from "postgres";
import {
	check,
	cookie,
	during,
	fixtureKinds,
	overlap,
	owner,
	pass,
	rows,
	runtimeDsn,
	scenario,
	sqlState,
	start,
} from "./check-harness";

// Tests `overlap` and `during` on two small tables of their own: a room with
// one seat, and gates that are open or not.
const sql = postgres(runtimeDsn, {
	max: 3,
	onnotice: () => {},
	connection: { lock_timeout: 2000 },
});
const seats = () => rows(owner`SELECT count(*)::int AS n FROM overlap_seat`);
const lockGate = (tx: postgres.TransactionSql) =>
	tx`SELECT 1 FROM overlap_gate WHERE id=1 FOR UPDATE`;
/** Takes the seat if it is free: a check, then a write. */
const take = (locked: boolean) => () =>
	sql.begin(async (tx) => {
		if (locked) await lockGate(tx);
		const [seat] = await tx`SELECT 1 FROM overlap_seat`;
		if (seat) return "taken";
		await tx`INSERT INTO overlap_seat(who) VALUES ('someone')`;
		return "won";
	});
const read = () => sql`SELECT 1 FROM overlap_seat`;

/** What this file runs itself again for: a case that hangs, and one after it. */
async function stuck() {
	await scenario(
		"stuck",
		() =>
			owner.begin(async (tx) => {
				await tx`LOCK TABLE overlap_seat`;
				await sql`INSERT INTO overlap_seat(who) VALUES (${"a private value"})`;
			}),
		1500, // Two new connections first, and less than the lock_timeout.
	);
	pass("after-stuck");
}

async function cases() {
	await start();
	await owner`CREATE TABLE overlap_seat(who text NOT NULL)`;
	await owner`CREATE TABLE overlap_gate(id integer PRIMARY KEY, open boolean NOT NULL)`;
	await owner`INSERT INTO overlap_gate VALUES (1, true), (2, true)`;
	await owner.unsafe(
		`GRANT ALL ON overlap_seat, overlap_gate TO "${new URL(runtimeDsn).username}"`,
	);

	await scenario("without-a-lock-both-win-every-time", async () => {
		for (let i = 0; i < 20; i++) {
			await owner`DELETE FROM overlap_seat`;
			assert.deepEqual(
				await overlap("overlap_seat", [take(false), take(false)]),
				["won", "won"],
			);
			assert.equal(await seats(), 2);
		}
	});

	// Audit rows are written one after another. That is no lock on what was
	// checked before, and must not look like one.
	await scenario("nor-does-an-audit-row-take-its-place", async () => {
		fixtureKinds.add("overlap.fixture");
		const audited = () =>
			sql.begin(async (tx) => {
				const [seat] = await tx`SELECT 1 FROM overlap_seat`;
				if (seat) return "taken";
				await tx`INSERT INTO overlap_seat(who) VALUES ('someone')`;
				await tx`INSERT INTO auth_audit(actor, kind, subject) VALUES ('anonymous', 'overlap.fixture', 'platform')`;
				return "won";
			});
		for (let i = 0; i < 20; i++) {
			await owner`DELETE FROM overlap_seat`;
			assert.deepEqual(
				await overlap("auth_audit", [audited, audited, audited]),
				["won", "won", "won"],
			);
		}
	});

	await scenario("with-a-lock-the-first-wins-every-time", async () => {
		for (let i = 0; i < 20; i++) {
			await owner`DELETE FROM overlap_seat`;
			assert.deepEqual(
				await overlap("overlap_seat", [take(true), take(true), take(true)]),
				["won", "taken", "taken"],
			);
			assert.equal(await seats(), 1);
		}
	});

	await scenario("a-write-by-better-auth-can-be-held", async () => {
		const signIn = () => cookie("alice");
		const [one, two] = await overlap("session", [signIn, signIn]);
		assert.notEqual(one, two);
	});

	await scenario("a-deadlock-is-reported-as-one", async () => {
		const both = (first: number, second: number) => () =>
			sql.begin(async (tx) => {
				await tx`UPDATE overlap_gate SET open=true WHERE id=${first}`;
				await tx`INSERT INTO overlap_seat(who) VALUES ('someone')`;
				await tx`UPDATE overlap_gate SET open=true WHERE id=${second}`;
			});
		assert.equal(
			await sqlState(() => overlap("overlap_seat", [both(1, 2), both(2, 1)])),
			"40P01",
		);
	});

	await scenario("a-call-that-never-waits-fails-the-case", async () => {
		await owner`DELETE FROM overlap_seat`;
		await assert.rejects(
			overlap<unknown>("overlap_seat", [read, take(false)]),
			/finished before the release: call 1/,
		);
		assert.equal(await seats(), 0, "the second never started");
		await assert.rejects(
			overlap<unknown>("overlap_seat", [take(false), read]),
			/finished before the release: call 2/,
		);
		assert.equal(await seats(), 1, "the first was let go and waited for");
		await assert.rejects(
			overlap<unknown>("overlap_seat", [
				() => sql`SELECT 1 FROM overlap_nowhere`,
				take(false),
			]),
			/finished before the release: call 1: 42P01/,
		);
		let sleeping = true;
		await assert.rejects(
			overlap<unknown>("overlap_seat", [
				async () => {
					await Bun.sleep(3000);
					sleeping = false;
				},
				take(false),
			]),
			/0 of 1 calls wait for a lock/,
		);
		assert.equal(sleeping, false, "waited for a call without a statement");
		for (const n of [0, 1, 4])
			await assert.rejects(
				overlap(
					"overlap_seat",
					Array.from({ length: n }, () => take(false)),
				),
				/two or three calls/,
			);
		assert.equal(await seats(), 1, "none of them started");
	});

	await scenario("a-right-taken-away-while-the-call-waits", async () => {
		const enter = (gate: number, checkFirst: boolean) => () =>
			sql.begin(async (tx) => {
				const open = async () =>
					(await tx`SELECT open FROM overlap_gate WHERE id=${gate}`)[0]?.open;
				const before = checkFirst && (await open());
				await lockGate(tx);
				return (checkFirst ? before : await open()) ? "in" : "refused";
			});
		for (const [checkFirst, answer] of [
			[true, "in"],
			[false, "refused"],
		] as const) {
			await owner`UPDATE overlap_gate SET open=true`;
			// The locked row itself, so it is committed with the release.
			assert.equal(
				await during(
					lockGate,
					enter(1, checkFirst),
					(tx) => tx`UPDATE overlap_gate SET open=false WHERE id=1`,
				),
				answer,
			);
			// Another row, committed by itself before the release.
			assert.equal(
				await during(
					lockGate,
					enter(2, checkFirst),
					() => owner`UPDATE overlap_gate SET open=false WHERE id=2`,
				),
				answer,
			);
		}
		await owner`UPDATE overlap_gate SET open=true`;
		await assert.rejects(
			during(lockGate, enter(1, false), async (tx) => {
				await tx`UPDATE overlap_gate SET open=false WHERE id=1`;
				throw new Error("the change failed");
			}),
			/the change failed/,
		);
		assert.equal(await enter(1, false)(), "in", "nothing was changed");
	});

	await scenario(
		"a-stuck-case-ends-the-file-and-names-its-blocker",
		async () => {
			const child = Bun.spawn(
				[process.execPath, "--no-env-file", import.meta.path, "stuck"],
				{ stdout: "pipe", stderr: "inherit" },
			);
			const said = await new Response(child.stdout).text();
			assert.equal(await child.exited, 1, said);
			assert.match(said, /^FAIL stuck: timed out after 1500 ms$/m);
			assert.match(
				said,
				/^ {2}\d+ waits: INSERT INTO overlap_seat\(who\) VALUES \(\$1\)\n {4}for \d+ \(idle in transaction\): LOCK TABLE overlap_seat$/m,
			);
			assert.doesNotMatch(said, /a private value/);
			assert.doesNotMatch(said, /PASS/, "no case runs after it");
		},
		30_000,
	);
}

await check(async () => {
	try {
		await (process.argv[2] === "stuck" ? stuck() : cases());
	} finally {
		await sql.end();
	}
});
