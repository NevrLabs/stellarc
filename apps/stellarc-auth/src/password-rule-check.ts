import assert from "node:assert/strict";
import { hashPassword as oldHash } from "better-auth/crypto";
import { Refused } from "./area";
import { breach } from "./breach-fixture";
import {
	authorize,
	build,
	check,
	expect,
	overlap,
	owner,
	roleName,
	rows,
	runtime,
	scenario,
	signIn,
	sqlState,
	start,
	withGateway,
} from "./check-harness";
import {
	checkNewPassword,
	DEFAULT_RULE,
	hashPassword,
	isOldHash,
	isOwnHash,
	verifyHash,
} from "./password-rule";

const mail = (id: string) => `${id}@identity.invalid`;
const right = "correct horse battery";
const wrong = "not the password";

await check(async () => {
	const said = (password: string, address: string, rule = DEFAULT_RULE) =>
		checkNewPassword(password, address, rule).then(
			() => "good",
			(error) => {
				assert.ok(error instanceof Refused, String(error));
				return `${error.status} ${error.reason}`;
			},
		);
	const address = "a.rather.long.one@identity.invalid";

	await scenario("what-a-new-password-is-held-to", async () => {
		breach.stolen.add("a stolen password");
		for (const [password, answer] of [
			["x".repeat(14), "400 password_too_short"],
			["x".repeat(15), "good"],
			["x".repeat(128), "good"],
			["x".repeat(129), "400 password_too_long"],
			// By what is seen: one of these is two units of UTF-16.
			["\u{1f511}".repeat(14), "400 password_too_short"],
			["\u{1f511}".repeat(15), "good"],
			// As it is hashed: one character that becomes three, and two that become one.
			["\ufb03".repeat(5), "good"],
			["\ufb03".repeat(43), "400 password_too_long"],
			["e\u0301".repeat(14), "400 password_too_short"],
			// It would be 65 then, but no form at a sign-in takes it.
			["e\u0301".repeat(65), "400 password_too_long"],
			["fifteen or more\n", "400 password_line_break"],
			["fifteen\ror more", "400 password_line_break"],
			[address, "400 password_is_email"],
			[address.toUpperCase(), "400 password_is_email"],
			["A.Rather.Long.One", "400 password_is_email"],
			["\uff41.rather.long.one", "400 password_is_email"],
			["a.rather.long.one!", "good"],
			["a stolen password", "400 password_compromised"],
			["\uff41 stolen password", "400 password_compromised"],
			["A stolen password", "good"],
		])
			assert.equal(await said(password, address), answer, password);
		assert.equal(
			await said("x".repeat(19), address, {
				...DEFAULT_RULE,
				password_min_length: 20,
			}),
			"400 password_too_short",
		);
	});

	await scenario(
		"the-list-is-told-five-characters-and-only-if-asked",
		async () => {
			breach.asked.length = 0;
			await said("x".repeat(14), address);
			assert.deepEqual(breach.asked, [], "a bad one is not sent");
			await said("a stolen password", address);
			assert.equal(breach.asked.length, 1);
			assert.match(breach.asked[0], /^[0-9A-F]{5}$/);
			assert.equal(
				await said("a stolen password", address, {
					...DEFAULT_RULE,
					password_breach_check: false,
				}),
				"good",
			);
			assert.equal(breach.asked.length, 1);
		},
	);

	await scenario("a-list-that-does-not-answer-is-a-no", async () => {
		try {
			for (const how of ["broken", "silent"] as const) {
				breach.how = how;
				const from = performance.now();
				assert.equal(
					await said(right, address),
					"503 breach_check_unavailable",
				);
				const took = performance.now() - from;
				assert.ok(
					how === "broken" ? took < 1000 : took > 2900 && took < 4000,
					`${how}: ${took} ms`,
				);
			}
		} finally {
			breach.how = "well";
		}
	});

	await scenario("a-list-whose-lines-are-cut-is-a-no", async () => {
		// Under the old reading a stolen password went through as unknown.
		breach.stolen.add("a stolen password");
		breach.how = "garbled";
		try {
			assert.equal(
				await said("a stolen password", address),
				"503 breach_check_unavailable",
			);
		} finally {
			breach.how = "well";
			breach.stolen.clear();
		}
	});

	const old = await oldHash(right);
	await scenario("both-formats-are-checked-and-take-as-long", async () => {
		const made = await hashPassword(right);
		assert.notEqual(made, await hashPassword(right), "a salt of its own");
		assert.deepEqual([isOldHash(made), isOldHash(old)], [false, true]);
		for (const hash of [made, old]) {
			assert.ok(isOwnHash(hash));
			assert.equal(await verifyHash({ hash, password: right }), true);
			assert.equal(await verifyHash({ hash, password: wrong }), false);
			const last = hash.endsWith("0") ? "1" : "0";
			assert.equal(
				await verifyHash({ hash: hash.slice(0, -1) + last, password: right }),
				false,
			);
		}
		for (const hash of [
			"$2b$12$abcdefghijklmnopqrstuv",
			made.replace("$15$", "$14$"),
			made.slice(0, -1),
			`${made}\n`,
			"",
		])
			assert.equal(isOwnHash(hash), false, hash);
		// In turn, and the fastest of each: whatever else this machine does only adds.
		const times: [number[], number[]] = [[], []];
		for (let i = 0; i < 9; i++)
			for (const [at, hash] of [old, made].entries()) {
				const from = performance.now();
				await verifyHash({ hash, password: wrong });
				times[at].push(performance.now() - from);
			}
		const [before, after] = times.map((all) => Math.min(...all));
		console.log(
			`  a wrong password, fastest of 9: ${before.toFixed(0)} ms with the old format, ${after.toFixed(0)} ms with the new`,
		);
		assert.ok(Math.abs(before - after) < 0.4 * Math.max(before, after));
	});

	await start();
	const { gateway } = await withGateway();
	const person = async (id: string, hash = old) => {
		await owner`
			INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt")
			VALUES (${id}, ${`${id} person`}, ${mail(id)}, true, now())`;
		await owner`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt")
			VALUES (${id}, ${id}, 'credential', ${id}, ${hash}, now())`;
	};
	const oauth_query = (await authorize(gateway, "")).target.search.slice(1);
	const enter = (id: string, password: string) =>
		signIn({ email: mail(id), password, oauth_query });
	const same = (id: string) =>
		owner`SELECT password FROM account WHERE "userId"=${id}`.then(([row]) =>
			String(row.password),
		);
	await scenario(
		"a-sign-in-stores-an-old-hash-anew-and-a-failed-one-does-not",
		async () => {
			const old = await oldHash(right);
			await person("petra", old);
			await expect(await enter("petra", wrong), 401);
			assert.equal(await same("petra"), old);
			await expect(await enter("petra", right), 303);
			const now = await same("petra");
			assert.match(now, /^scrypt\$15\$8\$3\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
			await expect(await enter("petra", wrong), 401);
			await expect(await enter("petra", right), 303);
			assert.equal(await same("petra"), now, "once");
		},
	);

	await scenario("two-sign-ins-that-store-it-anew-both-stay", async () => {
		await person("quinn", await oldHash(right));
		const answers = await overlap("session", [
			() => enter("quinn", right),
			() => enter("quinn", right),
		]);
		for (const answer of answers) await expect(answer, 303);
		assert.equal(isOldHash(await same("quinn")), false);
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM session WHERE "userId"='quinn'`,
			),
			2,
		);
	});

	await scenario(
		"the-runtime-role-changes-a-password-and-nothing-else",
		async () => {
			const state = (statement: string) =>
				sqlState(() => runtime.unsafe(statement));
			const own = `UPDATE account SET password=password, "updatedAt"="updatedAt"`;
			assert.equal(await state(own), "allowed");
			// It deletes the rows of a person who is deleted (`users.ts`).
			for (const statement of [
				`UPDATE account SET "userId"='alice'`,
				`UPDATE account SET "accountId"='alice'`,
				`UPDATE account SET "providerId"='other'`,
				`${own}, "createdAt"=now()`,
				"TRUNCATE account",
				"TRUNCATE auth_password_state",
				"UPDATE auth_password_token SET expires_at=now()",
			])
				assert.equal(await state(statement), "42501", statement);
			for (const right of ['UPDATE ("userId")', "REFERENCES", "TRUNCATE"]) {
				await owner.unsafe(`GRANT ${right} ON account TO "${roleName}"`);
				try {
					await assert.rejects(build(), /wrong_rights: account/, right);
				} finally {
					await owner.unsafe(`REVOKE ${right} ON account FROM "${roleName}"`);
				}
			}
			await (await build()).dispose();
		},
	);
});
