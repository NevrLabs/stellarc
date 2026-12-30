import assert from "node:assert/strict";
import {
	authorize,
	build,
	check,
	expect,
	form,
	json,
	origin,
	owner,
	rows,
	runtimeSql,
	scenario,
	secret,
	secrets,
	signIn,
	start,
	why,
	withGateway,
} from "./check-harness";
import { hashPassword } from "./password-rule";
import { secretsOf } from "./secrets";
import { emailTag } from "./sign-in";
import { deviceCookie, passwordTries } from "./signin-throttle";

const mail = (id: string) => `${id}@identity.invalid`;
const right = "correct horse battery";
const wrong = "not the password";

await check(async () => {
	await start();
	// As the server has them: the first version may not be the outer secret.
	const SECRETS = await secrets();
	const { gateway } = await withGateway();
	const stored = await hashPassword(right);
	const person = async (id: string, hash = stored) => {
		await owner`
			INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt")
			VALUES (${id}, ${`${id} person`}, ${mail(id)}, true, now())`;
		await owner`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt")
			VALUES (${id}, ${id}, 'credential', ${id}, ${hash}, now())`;
	};
	const oauth_query = (await authorize(gateway, "")).target.search.slice(1);
	const enter = (id: string, password: string, cookie = "") =>
		signIn(
			{ email: mail(id), password, oauth_query },
			{ origin, ...(cookie && { cookie }) },
		);
	/** The cookie that a sign-in left behind, as the browser sends it. */
	const deviceIn = (answer: Response) => {
		const lines = answer.headers
			.getSetCookie()
			.filter((line) => line.startsWith("__Host-stellarc-auth.device="));
		assert.equal(lines.length, 1);
		return { line: lines[0], cookie: lines[0].split(";")[0] };
	};
	const bucketOf = (id: string) => `email:${emailTag(SECRETS, mail(id))}`;
	const buckets = async (id: string) =>
		(
			await owner`
				SELECT device, failures, streak FROM auth_signin_throttle WHERE subject=${bucketOf(id)} ORDER BY device`
		).map((row) => ({ ...row }));
	const set = (change: Record<string, number>) =>
		owner`UPDATE auth_settings SET ${owner(change)}`;
	const plain = {
		signin_max_failures: 10,
		signin_window_seconds: 900,
		signin_max_streak: 100,
		signin_lock_seconds: 86_400,
	};
	/** The same, that many seconds later. */
	const later = (id: string, seconds: number) =>
		owner`
			UPDATE auth_signin_throttle SET window_start = window_start - make_interval(secs => ${seconds}),
				updated_at = updated_at - make_interval(secs => ${seconds}) WHERE subject=${bucketOf(id)}`;
	const locks = async (id: string) =>
		(
			await owner`SELECT actor, detail FROM auth_audit WHERE kind='signin.lock' AND subject=${bucketOf(id)} ORDER BY id`
		).map((row) => ({ ...row }));
	const refused = async (answer: Response, error: string) => {
		const retry = Number(answer.headers.get("retry-after"));
		const said = await json(await expect(answer, 429));
		assert.equal(said.error, error);
		assert.equal(said.retry_after, retry);
		assert.match(String(said.message), /signed in with before/);
		assert.deepEqual(answer.headers.getSetCookie(), []);
		return retry;
	};

	await scenario(
		"a-stranger-does-not-use-up-the-tries-of-whoever-was-here-before",
		async () => {
			await person("mira");
			const { line, cookie } = deviceIn(
				await expect(await enter("mira", right), 303),
			);
			for (const attribute of [
				/; Max-Age=31536000(;|$)/,
				/; Path=\/(;|$)/,
				/; HttpOnly(;|$)/,
				/; Secure(;|$)/,
				/; SameSite=Lax(;|$)/,
			])
				assert.match(line, attribute);
			assert.doesNotMatch(line, /Domain/i);
			assert.deepEqual(await buckets("mira"), [], "a right one is no count");
			for (let i = 0; i < 10; i++)
				await expect(await enter("mira", wrong), 401);
			const wait = await refused(
				await enter("mira", right),
				"sign_in_rate_limited",
			);
			assert.ok(wait > 840 && wait <= 900, `${wait}`);
			// Hers is another count, and goes with the next right one.
			await expect(await enter("mira", wrong, cookie), 401);
			assert.equal((await buckets("mira")).length, 2);
			const next = deviceIn(
				await expect(await enter("mira", right, cookie), 303),
			);
			assert.notEqual(next.cookie, cookie, "another one each time");
			assert.deepEqual(await buckets("mira"), [
				{ device: "", failures: 10, streak: 10 },
			]);
			await refused(await enter("mira", right), "sign_in_rate_limited");
			// A browser gets the page again, with the reason; anything else the JSON.
			const again = await signIn(
				{ email: mail("mira"), password: right, oauth_query },
				{ origin, accept: "text/html" },
			);
			assert.equal(again.status, 429);
			assert.match(
				await again.text(),
				/<form method="post" action="\/v1\/sign-in">/,
			);
			// It opens nothing, and has a limit of its own. Never a lock.
			await set({ signin_max_streak: 10 });
			for (let i = 0; i < 10; i++)
				await expect(await enter("mira", wrong, next.cookie), 401);
			await refused(
				await enter("mira", right, next.cookie),
				"sign_in_rate_limited",
			);
			assert.deepEqual(await locks("mira"), []);
			await set(plain);
			await later("mira", 900);
			await expect(await enter("mira", right, next.cookie), 303);
			// Signed for the moment the password changed: after a change it is a
			// stranger's, whose tries are the shared count.
			const fresh = deviceIn(await expect(await enter("mira", right), 303));
			await owner`
				INSERT INTO auth_password_state(user_id, must_change, changed_at) VALUES ('mira', false, now())
				ON CONFLICT (user_id) DO UPDATE SET changed_at = now() + interval '1 second'`;
			await expect(await enter("mira", wrong, fresh.cookie), 401);
			assert.deepEqual(
				(await buckets("mira")).map((row) => row.device),
				[""],
			);
		},
		30_000,
	);

	await scenario("a-cookie-that-is-none-is-an-unknown-browser", async () => {
		await person("theo");
		const theirs = deviceCookie(SECRETS, mail("theo")).split(";")[0];
		const [id, mac] = theirs.split("=")[1].split(".");
		const name = theirs.split("=")[0];
		for (const cookie of [
			deviceCookie(SECRETS, mail("mira")).split(";")[0],
			deviceCookie(
				secretsOf([{ version: 1, value: `${secret}.` }]),
				mail("theo"),
			).split(";")[0],
			`${name}=${"0".repeat(32)}.${mac}`,
			`${name}=${id}.${"A".repeat(43)}`,
			`${name}=${id}`,
			`${name}=`,
			`x${theirs}`,
		])
			await expect(await enter("theo", wrong, cookie), 401);
		assert.deepEqual(await buckets("theo"), [
			{ device: "", failures: 7, streak: 7 },
		]);
		// The control, and the same page at an invitation reads it too.
		await expect(await enter("theo", wrong, `a=b; ${theirs}`), 401);
		assert.deepEqual((await buckets("theo"))[1], {
			device: id,
			failures: 1,
			streak: 1,
		});
	});

	await scenario(
		"unknown-browsers-are-shut-out-for-a-day-after-enough-in-a-row",
		async () => {
			await person("nadia");
			const { cookie } = deviceIn(await enter("nadia", right));
			await set({ signin_max_failures: 5, signin_max_streak: 12 });
			const said: unknown[] = [];
			for (const id of ["nadia", "nobody-here"]) {
				for (let i = 0; i < 12; i++) {
					if (i && i % 5 === 0) {
						await refused(await enter(id, wrong), "sign_in_rate_limited");
						await later(id, 900);
					}
					await expect(await enter(id, wrong), 401);
				}
				const first = await refused(await enter(id, wrong), "sign_in_locked");
				assert.ok(first > 86_340 && first <= 86_400, `${first}`);
				await later(id, 1000);
				// What is refused does not make it longer, nor does the right one end it.
				const answers = [];
				for (const password of [wrong, right, wrong]) {
					const answer = await enter(id, password);
					const { retry_after, ...rest } = await json(answer.clone());
					answers.push([answer.status, rest]);
					const wait = await refused(answer, "sign_in_locked");
					assert.ok(wait > 85_300 && wait <= 85_400, `${wait}`);
				}
				said.push(answers);
				// Once, however many were refused after it.
				const [lock, ...more] = await locks(id);
				assert.deepEqual(more, []);
				assert.equal(lock.actor, "anonymous");
				assert.equal(lock.detail.failures, 12);
				assert.ok(
					Math.abs(lock.detail.until - Date.now() / 1000 - 86_400) < 60,
				);
				assert.deepEqual(Object.keys(lock.detail).sort(), [
					"failures",
					"until",
				]);
			}
			assert.deepEqual(said[0], said[1], "with an account or without");
			// She is let in where she was before, and the lock stays for the others.
			await expect(await enter("nadia", right, cookie), 303);
			await refused(await enter("nadia", right), "sign_in_locked");
			// It ends by itself, and begins from nothing.
			await later("nadia", 86_400);
			await expect(await enter("nadia", wrong), 401);
			assert.deepEqual(await buckets("nadia"), [
				{ device: "", failures: 1, streak: 1 },
			]);
			await expect(await enter("nadia", right), 303);
			assert.deepEqual(await buckets("nadia"), []);
			await set(plain);
		},
		40_000,
	);

	await scenario("a-right-one-meanwhile-is-no-lock", async () => {
		const subject = bucketOf("omar");
		const { tried } = passwordTries(runtimeSql);
		for (const meanwhile of [true, false]) {
			await owner`INSERT INTO auth_signin_throttle VALUES (${subject}, '', 1, now(), 99, now())`;
			await assert.rejects(
				tried(
					{ subject, device: "" },
					{ actor: "anonymous", subject, org: "" },
					async () => {
						if (meanwhile)
							await owner`DELETE FROM auth_signin_throttle WHERE subject=${subject}`;
						throw new Error("wrong");
					},
				),
				/wrong/,
			);
			assert.equal((await locks("omar")).length, meanwhile ? 0 : 1);
		}
	});

	await scenario(
		"of-many-at-once-no-more-are-hashed-than-may",
		async () => {
			const tries = [passwordTries(runtimeSql), passwordTries(runtimeSql)];
			let hashed = 0;
			let most = 0;
			let now = 0;
			const attempt = (i: number) =>
				tries[i % 2]
					.tried(
						{ subject: "email:many", device: "" },
						{ actor: "anonymous", subject: "x", org: "" },
						async () => {
							hashed++;
							most = Math.max(most, ++now);
							await Bun.sleep(20);
							now--;
						},
					)
					.then(
						() => "hashed",
						(error) => error.reason,
					);
			const said: string[] = [];
			while (said.filter((one) => one === "sign_in_rate_limited").length < 10)
				said.push(
					...(await Promise.all(
						Array.from({ length: 20 }, (_, i) => attempt(i)),
					)),
				);
			assert.equal(hashed, 10, said.join());
			assert.ok(most > 1 && most <= 6, `three in each process: ${most}`);
		},
		20_000,
	);

	await scenario(
		"neither-a-restart-nor-another-process-nor-other-addresses-forget",
		async () => {
			await person("ines");
			for (let i = 0; i < 10; i++)
				await expect(await enter("ines", wrong), 401);
			await owner`
				INSERT INTO auth_signin_throttle
				SELECT 'email:other-' || n, '', 1, now(), 1, now() FROM generate_series(1, 10001) n`;
			await expect(await enter("somebody-else", wrong), 401);
			await refused(await enter("ines", right), "sign_in_rate_limited");
			const second = await build();
			try {
				const answer = await second.handler(
					new Request(`${origin}/v1/sign-in`, {
						method: "POST",
						headers: {
							origin,
							"content-type": "application/x-www-form-urlencoded",
						},
						body: form({ email: mail("ines"), password: right, oauth_query }),
					}),
				);
				assert.equal(await why(answer, 429), "sign_in_rate_limited");
			} finally {
				await second.dispose();
			}
		},
		20_000,
	);

	await scenario("what-nobody-touched-for-a-month-goes", async () => {
		await owner`
			INSERT INTO auth_signin_throttle VALUES
				('email:old', '', 1, now() - interval '31 days', 1, now() - interval '31 days'),
				('email:held', '', 1, now() - interval '31 days', 1, now() - interval '31 days'),
				('email:newer', '', 1, now() - interval '29 days', 99, now() - interval '29 days')`;
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM auth_signin_throttle WHERE subject='email:held' FOR UPDATE`;
			await expect(await enter("one-more", wrong), 401);
		});
		assert.deepEqual(
			(
				await owner`SELECT subject FROM auth_signin_throttle WHERE subject IN ('email:old', 'email:held', 'email:newer') ORDER BY 1`
			).map(({ subject }) => subject),
			["email:held", "email:newer"],
		);
	});

	await scenario("no-count-no-sign-in", async () => {
		await person("vera");
		const before = await rows(
			owner`SELECT count(*)::int AS n FROM session WHERE "userId"='vera'`,
		);
		await owner`ALTER TABLE auth_signin_throttle RENAME TO away`;
		try {
			assert.equal(await why(await enter("vera", right), 503), "unavailable");
		} finally {
			await owner`ALTER TABLE away RENAME TO auth_signin_throttle`;
		}
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM session WHERE "userId"='vera'`,
			),
			before,
		);
		// Nor when the lock can't be recorded: the last one is not answered then.
		await set({ signin_max_streak: 10 });
		for (let i = 0; i < 9; i++) await expect(await enter("vera", wrong), 401);
		await owner`ALTER TABLE auth_audit ADD CONSTRAINT not_now CHECK (kind <> 'signin.lock') NOT VALID`;
		try {
			assert.equal(await why(await enter("vera", wrong), 503), "unavailable");
		} finally {
			await owner`ALTER TABLE auth_audit DROP CONSTRAINT not_now`;
		}
		await refused(await enter("vera", right), "sign_in_locked");
		await set(plain);
	});

	await scenario("no-address-is-kept", async () => {
		const [{ text }] = await owner`
			SELECT string_agg(t::text, ' ') AS text FROM auth_signin_throttle t`;
		assert.doesNotMatch(text, /@|identity|mira|nadia/);
	});

	await scenario("the-start-needs-the-key-of-the-counts", async () => {
		await owner`ALTER TABLE auth_signin_throttle DROP CONSTRAINT auth_signin_throttle_pkey`;
		try {
			await assert.rejects(
				build(),
				/auth_signin_throttle_pkey is missing on "auth_signin_throttle"/,
			);
		} finally {
			await owner`ALTER TABLE auth_signin_throttle ADD PRIMARY KEY (subject, device)`;
		}
		await (await build()).dispose();
	});
});
