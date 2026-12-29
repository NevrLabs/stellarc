import assert from "node:assert/strict";
import { breach } from "./breach-fixture";
import {
	authorize,
	call,
	check,
	cookie,
	create,
	decision,
	during,
	everything,
	exchange,
	expect,
	form,
	code as issueCode,
	json,
	machine,
	minuteLater,
	origin,
	overlap,
	owner,
	roleName,
	rows,
	scenario,
	signedIn,
	signIn,
	start,
	userToken,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import { hashPassword, verifyHash } from "./password-rule";

const right = "correct horse battery";
const next = "another horse, another battery";
const FORM = { "content-type": "application/x-www-form-urlencoded" };

await check(async () => {
	const { bootstrap } = await start();
	const { gateway } = await withGateway();
	const { kernel, appSettings } = await withKernel(bootstrap);
	await appSettings("kernel");
	const stored = await hashPassword(right);
	/** With an account, in the org that the `kernel` app may read. */
	const person = async (id: string) => {
		await create(bootstrap, "user", {
			id,
			name: `${id} person`,
			email: `${id}@identity.invalid`,
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await owner`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt")
			VALUES (${id}, ${id}, 'credential', ${id}, ${stored}, now())`;
		await owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES (${`m-${id}`}, 'harbor', ${id}, 'crew', now())`;
	};
	const change = (
		session: string,
		fields: Record<string, string> = {},
		headers: Record<string, string> = { origin },
	) =>
		call("POST", "/v1/password", {
			headers: { ...FORM, cookie: session, ...headers },
			body: form({ current: right, password: next, confirm: next, ...fields }),
		});
	const hashOf = async (id: string) =>
		String(
			(await owner`SELECT password FROM account WHERE "userId"=${id}`)[0]
				.password,
		);
	const is = async (id: string, password: string) =>
		verifyHash({ hash: await hashOf(id), password });
	const newest = async () =>
		String((await owner`SELECT max(id) AS id FROM auth_audit`)[0].id);
	const after = async (id: string) =>
		(
			await owner`SELECT actor, kind, subject, detail FROM auth_audit WHERE id > ${id} ORDER BY id`
		).map((row) => ({ ...row }));
	const sessions = async () =>
		(await owner`SELECT id FROM session ORDER BY id`).map(({ id }) => id);
	const oauth_query = (await authorize(gateway, "")).target.search.slice(1);
	const enter = (id: string, password: string) =>
		signIn({ email: `${id}@identity.invalid`, password, oauth_query });
	/** Refused with this status and these words, or this error, and nothing is changed. */
	const refuses = async (
		ask: () => Promise<Response>,
		status: number,
		words: string,
		recorded?: string,
	) => {
		await minuteLater();
		const before = [await everything(), await sessions()];
		const from = await newest();
		const answer = await ask();
		const text = await answer.text();
		assert.equal(answer.status, status, `${words}: ${text}`);
		assert.ok(text.includes(words), `${words}: ${text}`);
		assert.deepEqual([await everything(), await sessions()], before, words);
		assert.deepEqual(
			(await after(from)).map(({ kind, detail }) => [kind, detail.reason]),
			recorded ? [["password.deny", recorded]] : [],
			words,
		);
		return text;
	};

	await scenario("the-form-is-the-same-for-everybody", async () => {
		await person("mira");
		const pages = [];
		for (const headers of [
			{},
			{ cookie: await cookie("mira") },
			{ "sec-fetch-site": "cross-site" },
		] as Record<string, string>[]) {
			const page = await expect(
				await call("GET", "/v1/password", { headers }),
				200,
			);
			for (const [name, value] of [
				["cache-control", "no-store"],
				["referrer-policy", "same-origin"],
				[
					"content-security-policy",
					"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
				],
			])
				assert.equal(page.headers.get(name), value);
			pages.push(await page.text());
		}
		assert.equal(new Set(pages).size, 1);
		for (const text of [
			'action="/v1/password"',
			'autocomplete="current-password"',
			'autocomplete="new-password"',
			"at least 15 characters",
		])
			assert.ok(pages[0].includes(text), text);
		assert.ok(!pages[0].includes("<script"));
	});

	await scenario(
		"who-may-not-and-what-is-wrong-changes-nothing",
		async () => {
			await person("theo");
			const here = await cookie("theo");
			await cookie("theo");
			await refuses(
				() => change(here, {}, {}),
				403,
				"origin_denied",
				"origin_denied",
			);
			await refuses(
				() => change(here, {}, { origin, "sec-fetch-site": "same-site" }),
				403,
				"cross_site_refused",
				"cross_site_refused",
			);
			await refuses(
				() => change(""),
				401,
				"sign_in_required",
				"sign_in_required",
			);
			breach.stolen.add("a stolen password");
			for (const [fields, words] of [
				[{ confirm: `${next}.` }, "not the same"],
				[{ confirm: "" }, "not the same"],
				[both("x".repeat(14)), "at least 15 characters"],
				[both("x".repeat(129)), "longer than 128"],
				[both("fifteen or\nmore of it"), "line breaks"],
				[both("THEO@identity.invalid"), "the email address"],
				[both("a stolen password"), "stolen passwords"],
				[both(right), "there is already"],
			] as const)
				await refuses(() => change(here, fields), 400, words);
			for (const how of ["broken", "silent"] as const) {
				breach.how = how;
				try {
					await refuses(() => change(here), 503, "could not be compared");
				} finally {
					breach.how = "well";
				}
			}
			const oversized = await call("POST", "/v1/password", {
				headers: { ...FORM, origin, cookie: here },
				body: `password=${"a".repeat(17 * 1024)}`,
			});
			await expect(oversized, 413);
			await owner`UPDATE "user" SET banned=true WHERE id='theo'`;
			await refuses(() => change(here), 403, "user_banned", "user_banned");
			await owner`UPDATE "user" SET banned=false WHERE id='theo'`;
			// Somebody who signs in another way.
			const sam = await cookie("sam");
			await refuses(() => change(sam), 400, "no password to change");
			assert.ok(await is("theo", right));
		},
		20_000,
	);

	await scenario(
		"the-current-password-is-guessed-at-ten-times",
		async () => {
			await person("nadia");
			const here = await cookie("nadia");
			const from = await newest();
			for (const current of ["", "x".repeat(129), ...Array(8).fill("not it")])
				await refuses(
					() => change(here, { current }),
					403,
					"not your current password",
					"wrong_current_password",
				);
			// Each is a row, and names her.
			assert.deepEqual(
				(await after(from)).map(({ actor, subject }) => [actor, subject]),
				Array(10).fill(["user:nadia", "user:nadia"]),
			);
			await refuses(() => change(here), 429, "sign_in_rate_limited");
			// Neither at the sign-in page, nor the other way round.
			await expect(await enter("nadia", right), 303);
			await owner`DELETE FROM auth_signin_throttle`;
			for (let i = 0; i < 10; i++)
				await expect(await enter("nadia", "not it"), 401);
			await expect(await enter("nadia", right), 429);
			await expect(await change(here), 200);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_signin_throttle WHERE subject='user:nadia'`,
				),
				0,
			);
		},
		20_000,
	);

	await scenario(
		"whoever-changes-it-stays-here-and-is-signed-out-elsewhere",
		async () => {
			await person("omar");
			const caller = await machine(kernel);
			const post = (path: string, body: unknown) =>
				call("POST", path, {
					headers: { authorization: `Bearer ${caller}` },
					body,
				});
			const browser = async () => {
				const session = await cookie("omar");
				const token = await userToken(kernel, session);
				const { session: key } = await json(
					await expect(
						await post("/v1/sessions", {
							token: await userToken(kernel, session),
						}),
						201,
					),
				);
				const [{ id, until }] = await owner`
					SELECT id, "expiresAt" AS until FROM session WHERE "userId"='omar' ORDER BY "createdAt" DESC LIMIT 1`;
				await owner`
					INSERT INTO "oauthRefreshToken"(id, token, "clientId", "sessionId", "userId", "expiresAt", "createdAt", scopes)
					VALUES (${`r-${id}`}, ${`t-${id}`}, ${gateway.client_id}, ${id}, 'omar', now() + interval '30 days', now(), '["openid"]')`;
				return { session, token, key, id, until };
			};
			const [here, there] = [await browser(), await browser()];
			const code = await issueCode(kernel, there.session);
			const byKey = (session: unknown) =>
				post("/v1/decisions/authorization", { session, org: "harbor" });
			// Pages for another password go too.
			await owner`INSERT INTO auth_password_token(token_hash, user_id, expires_at) VALUES ('left', 'omar', now() + interval '1 hour')`;
			await owner`INSERT INTO auth_password_state(user_id, must_change, temporary_until, upgraded_from) VALUES ('omar', true, now() + interval '1 hour', 'x')`;
			const from = await newest();
			const page = await expect(await change(here.session), 200);
			assert.match(await page.text(), /Signed out elsewhere: 1/);
			// A fresh device cookie, signed for the change: this browser is known again.
			const [known] = page.headers.getSetCookie();
			assert.match(
				known ?? "",
				/^__Host-stellarc-auth\.device=[0-9a-f]{32}\.[A-Za-z0-9_-]{43};/,
			);
			assert.deepEqual(await after(from), [
				{
					actor: "user:omar",
					kind: "session.end",
					subject: "user:omar",
					detail: {
						by: "self",
						why: "password_change",
						sessions: 1,
						renewals: 1,
						apps: ["kernel"],
					},
				},
				{
					actor: "user:omar",
					kind: "password.change",
					subject: "user:omar",
					detail: { sessions: 1, renewals: 1 },
				},
			]);
			assert.ok(await is("omar", next));
			assert.equal(await signedIn(here.session), true);
			assert.equal(await signedIn(there.session), false);
			await expect(await byKey(here.key), 200);
			await expect(await decision(caller, here.token, "harbor"), 200);
			assert.equal(await why(await byKey(there.key), 403), "session_not_live");
			assert.equal(
				await why(await decision(caller, there.token, "harbor"), 403),
				"session_not_live",
			);
			// A code from before looks at its session too.
			assert.equal(
				(await exchange(kernel, code, 400)).error,
				"invalid_request",
			);
			assert.deepEqual(
				(
					await owner`SELECT id FROM "oauthRefreshToken" WHERE "userId"='omar'`
				).map(({ id }) => id),
				[`r-${here.id}`],
			);
			assert.deepEqual(
				(
					await owner`SELECT "expiresAt" AS until FROM session WHERE id=${here.id}`
				)[0].until,
				here.until,
				"with its own end",
			);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_password_token WHERE user_id='omar'`,
				),
				0,
			);
			const [state] = await owner`
				SELECT must_change, temporary_until, upgraded_from, changed_at > now() - interval '1 minute' AS now FROM auth_password_state WHERE user_id='omar'`;
			assert.deepEqual(
				{ ...state },
				{
					must_change: false,
					temporary_until: null,
					upgraded_from: null,
					now: true,
				},
			);
			await expect(await enter("omar", right), 401);
			await expect(await enter("omar", next), 303);
		},
		20_000,
	);

	await scenario("without-its-audit-row-the-password-stays", async () => {
		await person("ines");
		const here = await cookie("ines");
		await cookie("ines");
		await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
		try {
			const before = [await everything(), await sessions()];
			assert.equal(await why(await change(here), 503), "unavailable");
			assert.deepEqual([await everything(), await sessions()], before);
		} finally {
			await owner.unsafe(
				`GRANT INSERT (actor, kind, subject, detail) ON auth_audit TO "${roleName}"`,
			);
		}
		// Nor when only the last row of the two is refused.
		await owner`ALTER TABLE auth_audit ADD CONSTRAINT not_now CHECK (kind <> 'password.change') NOT VALID`;
		try {
			const before = [await everything(), await sessions()];
			assert.equal(await why(await change(here), 503), "unavailable");
			assert.deepEqual([await everything(), await sessions()], before);
		} finally {
			await owner`ALTER TABLE auth_audit DROP CONSTRAINT not_now`;
		}
		// The control.
		await expect(await change(here), 200);
	});

	const accountLock =
		(id: string) => (tx: Parameters<Parameters<typeof during>[0]>[0]) =>
			tx`SELECT 1 FROM account WHERE "userId"=${id} FOR UPDATE`;

	await scenario("two-changes-at-once-are-one", async () => {
		await person("vera");
		const [one, two] = [await cookie("vera"), await cookie("vera")];
		const answers = await overlap("auth_audit", [
			() => change(one),
			() => change(two, both("a third horse and battery")),
		]);
		await expect(answers[0], 200);
		// Its session was ended by the first, or its password is another one.
		assert.equal(await why(answers[1], 409), "password_changed");
		assert.ok(await is("vera", next));
		assert.deepEqual([await signedIn(one), await signedIn(two)], [true, false]);
		// And whoever is signed out before the change is written.
		const here = await cookie("vera");
		const answer = await during(
			(tx) => tx`LOCK TABLE account IN ACCESS EXCLUSIVE MODE`,
			() => change(here, { current: next, ...both(right) }),
			() => owner`DELETE FROM session WHERE "userId"='vera'`,
		);
		assert.equal(await why(answer, 401), "sign_in_required");
	});

	await scenario(
		"a-sign-in-with-the-old-one-that-straddles-a-change-leaves-no-session",
		async () => {
			await person("quinn");
			const here = await cookie("quinn");
			const count = () =>
				rows(
					owner`SELECT count(*)::int AS n FROM session WHERE "userId"='quinn'`,
				);
			// The change is written, and has looked at the sessions, before this one is
			// there: the table is held, so the sign-in waits with a right old password.
			const late = await during(
				(tx) => tx`LOCK TABLE session IN SHARE ROW EXCLUSIVE MODE`,
				() => enter("quinn", right),
				async (tx) => {
					await tx`UPDATE account SET password=${await hashPassword(next)} WHERE "userId"='quinn'`;
				},
			);
			assert.equal(await why(late, 409), "password_changed");
			assert.deepEqual(late.headers.getSetCookie(), []);
			assert.equal(await count(), 1);
			const [row] =
				await owner`SELECT actor, detail FROM auth_audit WHERE kind='session.end' AND subject='user:quinn' ORDER BY id DESC LIMIT 1`;
			assert.deepEqual(
				{ ...row },
				{
					actor: "user:quinn",
					detail: {
						by: "system",
						why: "password_change",
						sessions: 1,
						renewals: 0,
						apps: [],
					},
				},
			);
			// The change is under way: the sign-in, whose session it did not see, waits.
			await owner`UPDATE account SET password=${stored} WHERE "userId"='quinn'`;
			const waits = await during(
				accountLock("quinn"),
				() => enter("quinn", right),
				async (tx) => {
					await tx`UPDATE account SET password=${await hashPassword(next)} WHERE "userId"='quinn'`;
				},
			);
			assert.equal(await why(waits, 409), "password_changed");
			assert.equal(await count(), 1);
			assert.equal(await signedIn(here), true);
			// The real two, whichever is first.
			await owner`UPDATE account SET password=${stored} WHERE "userId"='quinn'`;
			const [changed, entered] = await overlap("auth_audit", [
				() => change(here),
				() => enter("quinn", right),
			]);
			await expect(changed, 200);
			assert.equal(await why(entered, 409), "password_changed");
			assert.equal(await count(), 1);
		},
		20_000,
	);

	await scenario("a-password-is-nowhere-but-hashed", async () => {
		const tables = await owner`
			SELECT oid::regclass::text AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`;
		for (const { name } of tables) {
			const [{ text }] = await owner.unsafe(
				`SELECT coalesce(string_agg(t::text, ' '), '') AS text FROM ${name} t`,
			);
			for (const word of [right, next, "a stolen password", "not it"])
				assert.ok(!String(text).includes(word), `${name}: ${word}`);
		}
	});
});

function both(password: string) {
	return { password, confirm: password };
}
