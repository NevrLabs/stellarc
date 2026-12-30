import assert from "node:assert/strict";
import { hashPassword as oldHash } from "better-auth/crypto";
import {
	as,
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
	lockWaiters,
	machine,
	minuteLater,
	origin,
	overlap,
	owner,
	rows,
	scenario,
	secret,
	secrets,
	signedIn,
	signIn,
	start,
	userToken,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import { hashPassword, verifyHash } from "./password-rule";
import { secretsOf } from "./secrets";
import { emailTag } from "./sign-in";

const right = "correct horse battery";
const next = "another horse, another battery";
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const mail = (id: string) => `${id}@identity.invalid`;

await check(async () => {
	const { bootstrap } = await start();
	// As the server has them: the first version may not be the outer secret.
	const SECRETS = await secrets();
	const { gateway } = await withGateway();
	const { owner1, kernel, appSettings } = await withKernel(bootstrap);
	await appSettings("kernel");
	const stored = await hashPassword(right);
	const person = async (id: string, hash: string | null = stored) => {
		await create(bootstrap, "user", {
			id,
			name: `${id} person`,
			email: mail(id),
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		if (hash)
			await owner`
				INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt")
				VALUES (${id}, ${id}, 'credential', ${id}, ${hash}, now())`;
	};
	const give = (
		user: string,
		headers: Record<string, string> = as({ cookie: owner1 }),
	) => call("POST", `/v1/users/${user}/temporary-password`, { headers });
	const unlock = (
		user: string,
		headers: Record<string, string> = as({ cookie: owner1 }),
	) => call("POST", `/v1/users/${user}/unlock`, { headers });
	/** Every one that was given, to look for at the end. */
	const given: string[] = [];
	const temporary = async (user: string) => {
		const answer = await json(await expect(await give(user), 201));
		given.push(String(answer.password));
		return String(answer.password);
	};
	let oauth_query = "";
	const enter = async (id: string, password: string) => {
		oauth_query = (await authorize(gateway, "")).target.search.slice(1);
		return signIn({ email: mail(id), password, oauth_query });
	};
	const tokens: string[] = [];
	/** The page that asks for another password, and its token. */
	const page = async (id: string, password: string) => {
		const answer = await expect(await enter(id, password), 200);
		assert.deepEqual(answer.headers.getSetCookie(), [], "nobody is signed in");
		const html = await answer.text();
		const [, token] = /name="token" value="([^"]+)"/.exec(html) ?? [];
		assert.ok(token, html);
		tokens.push(token);
		return { answer, html, token };
	};
	const choose = (
		token: string,
		password = next,
		fields: Record<string, string> = {},
		headers: Record<string, string> = { origin },
	) =>
		call("POST", "/v1/password/new", {
			headers: { ...FORM, ...headers },
			body: form({
				token,
				password,
				confirm: password,
				oauth_query,
				...fields,
			}),
		});
	const newest = async () =>
		String((await owner`SELECT max(id) AS id FROM auth_audit`)[0].id);
	const after = async (id: string) =>
		(
			await owner`SELECT actor, kind, subject, detail FROM auth_audit WHERE id > ${id} ORDER BY id`
		).map((row) => ({ ...row }));
	const count = (table: string, id: string, column = '"userId"') =>
		rows(
			owner.unsafe(
				`SELECT count(*)::int AS n FROM ${table} WHERE ${column}='${id}'`,
			),
		);
	const state = async () => [
		await everything(),
		(await owner`SELECT id FROM session ORDER BY id`).map(({ id }) => id),
		await owner`SELECT subject, device, failures FROM auth_signin_throttle ORDER BY 1, 2`,
	];
	const is = async (id: string, password: string) => {
		const [row] =
			await owner`SELECT password FROM account WHERE "userId"=${id}`;
		return verifyHash({ hash: row.password, password });
	};

	await scenario(
		"only-a-platform-owner-and-only-for-whom-they-may",
		async () => {
			await person("carol");
			await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-carol', 'harbor', 'carol', 'owner', now())`;
			await person("boss");
			await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-boss', 'platform-org', 'boss', 'auditor, owner', now())`;
			await person("elsewhere", null);
			await owner`INSERT INTO account(id, "accountId", "providerId", "userId", "updatedAt") VALUES ('x', 'x', 'google', 'elsewhere', now())`;
			await person("closed");
			await owner`INSERT INTO auth_signin_throttle VALUES ('user:sam', 'signed-in', 1, now(), 1, now())`;
			const [carol, sam] = [await cookie("carol"), await cookie("sam")];
			const caller = {
				authorization: `Bearer ${await machine(kernel)}`,
				origin,
				"sec-fetch-site": "same-origin",
			};
			const before = await state();
			const refused = async (
				ask: () => Promise<Response>,
				status: number,
				error: string,
			) => {
				await minuteLater();
				const from = await newest();
				assert.equal(await why(await ask(), status), error);
				assert.deepEqual(
					(await after(from)).map(({ kind, detail }) => [kind, detail.reason]),
					status === 401 || status === 403 ? [["manage.deny", error]] : [],
					error,
				);
				assert.deepEqual(await state(), before, error);
			};
			for (const ask of [give, unlock]) {
				// An owner of an org that sam is in, and sam.
				for (const session of [carol, sam])
					await refused(
						() => ask("sam", as({ cookie: session })),
						403,
						"platform_owner_required",
					);
				for (const user of ["sam", "nobody"])
					await refused(
						() => ask(user, as({ cookie: carol })),
						403,
						"platform_owner_required",
					);
				await refused(() => ask("sam", caller), 401, "sign_in_required");
				await refused(
					() => ask("sam", { cookie: owner1 }),
					403,
					"origin_denied",
				);
				await refused(
					() =>
						ask("sam", as({ cookie: owner1, "sec-fetch-site": "same-site" })),
					403,
					"cross_site_refused",
				);
				await refused(() => ask("nobody"), 404, "unknown_user");
			}
			await refused(() => give("owner-user"), 400, "use_change_password");
			await refused(() => give("boss"), 403, "protected_user");
			await refused(() => give("elsewhere"), 409, "external_sign_in");
			for (const until of [null, new Date(0)]) {
				await owner`UPDATE "user" SET banned=true, "banExpires"=${until} WHERE id='closed'`;
				const banned = await state();
				assert.equal(await why(await give("closed"), 409), "user_banned");
				assert.deepEqual(await state(), banned);
			}
		},
	);

	await scenario("who-may-not-takes-no-place-for-a-hash", async () => {
		const carol = await cookie("carol");
		const query = (await authorize(gateway, "")).target.search.slice(1);
		const busy = ["busy-1", "busy-2", "busy-3"];
		for (const id of busy) await person(id);
		// All three places are taken: two sign-ins wait for their count, on the issuer's own
		// connections, and one for its session, on Better Auth's. Some of each are left.
		await owner`
			INSERT INTO auth_signin_throttle
			SELECT * FROM unnest(${busy.slice(0, 2).map((id) => `email:${emailTag(SECRETS, mail(id))}`)}::text[]), (VALUES ('', 1, now(), 1, now())) v`;
		const hashing: Promise<Response>[] = [];
		await owner.begin(async (tx) => {
			await tx`LOCK TABLE session IN SHARE ROW EXCLUSIVE MODE`;
			await tx`SELECT 1 FROM auth_signin_throttle FOR UPDATE`;
			for (const id of busy)
				hashing.push(
					signIn({ email: mail(id), password: right, oauth_query: query }),
				);
			assert.equal(await lockWaiters(3), 3);
			const [theirs, control] = await Promise.all([
				give("sam", as({ cookie: carol })),
				give("sam"),
			]);
			assert.equal(await why(control, 429), "sign_in_busy");
			assert.equal(await why(theirs, 403), "platform_owner_required");
		});
		for (const answer of await Promise.all(hashing)) await expect(answer, 303);
	});

	await scenario(
		"a-temporary-password-ends-all-and-opens-one-page",
		async () => {
			const caller = await machine(kernel);
			await person("mira");
			await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-mira', 'harbor', 'mira', 'crew', now())`;
			const session = await cookie("mira");
			const token = await userToken(kernel, session);
			await expect(
				await call("POST", "/v1/sessions", {
					headers: { authorization: `Bearer ${caller}` },
					body: { token: await userToken(kernel, session) },
				}),
				201,
			);
			const code = await issueCode(kernel, session);
			await owner`
				INSERT INTO "oauthRefreshToken"(id, token, "clientId", "userId", "expiresAt", "createdAt", scopes)
				VALUES ('r-mira', 't-mira', ${gateway.client_id}, 'mira', now() + interval '30 days', now(), '["openid"]')`;
			// Shut out everywhere.
			await owner`
				INSERT INTO auth_signin_throttle VALUES
					(${`email:${emailTag(SECRETS, mail("mira"))}`}, '', 10, now(), 100, now()),
					(${`email:${emailTag(SECRETS, mail("mira"))}`}, 'a-browser', 10, now(), 10, now()),
					('user:mira', 'signed-in', 10, now(), 10, now())`;
			const others = await count("session", "owner-user");

			const from = await newest();
			const answer = await expect(await give("mira"), 201);
			assert.equal(answer.headers.get("cache-control"), "no-store");
			const { password, expires_at, ...more } = await json(answer);
			given.push(String(password));
			assert.deepEqual(more, {});
			assert.match(String(password), /^[a-hjkmnp-z2-9]{20}$/);
			assert.ok(
				Math.abs(Number(expires_at) - Date.now() / 1000 - 259_200) < 60,
			);
			const ended = { sessions: 1, renewals: 1 };
			assert.deepEqual(await after(from), [
				{
					actor: "user:owner-user",
					kind: "session.end",
					subject: "user:mira",
					detail: {
						by: "admin",
						why: "password_temporary",
						...ended,
						apps: ["kernel"],
					},
				},
				{
					actor: "user:owner-user",
					kind: "password.temporary",
					subject: "user:mira",
					detail: { expires_at, ...ended },
				},
			]);
			for (const table of ["session", '"oauthRefreshToken"'])
				assert.equal(await count(table, "mira"), 0, table);
			assert.equal(await count("auth_app_session", "mira", "user_id"), 0);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_signin_throttle WHERE failures = 10`,
				),
				0,
			);
			assert.equal(await count("session", "owner-user"), others);
			assert.equal(await signedIn(session), false);
			assert.equal(
				(await exchange(kernel, code, 400)).error,
				"invalid_request",
			);
			assert.equal(
				await why(await decision(caller, token, "harbor"), 403),
				"session_not_live",
			);

			await expect(await enter("mira", right), 401);
			const {
				answer: shown,
				html,
				token: opened,
			} = await page("mira", String(password));
			for (const [name, value] of [
				["cache-control", "no-store"],
				["referrer-policy", "same-origin"],
			])
				assert.equal(shown.headers.get(name), value);
			assert.match(
				shown.headers.get("content-security-policy") ?? "",
				/form-action 'self'/,
			);
			assert.ok(html.includes('action="/v1/password/new"'));
			assert.ok(!html.includes(String(password)) && !html.includes("<script"));
			assert.equal(await count("session", "mira"), 0);
			// Nor does it open anything else: an invitation asks for a password too.
			const link = String(
				(
					await json(
						await expect(
							await call("POST", "/v1/orgs", {
								headers: as({ cookie: owner1 }),
								body: { name: "Lantern" },
							}).then(async (made) =>
								call("POST", `/v1/orgs/${(await json(made)).id}/invitations`, {
									headers: as({ cookie: owner1 }),
									body: { email: mail("mira"), roles: ["owner"] },
								}),
							),
							201,
						),
					)
				).link,
			);
			const joined = await call("POST", "/v1/invitation", {
				headers: { ...FORM, origin },
				body: form({
					token: String(new URL(link).searchParams.get("token")),
					password: String(password),
				}),
			});
			await expect(joined, 401);

			// What is wrong with the next one leaves the page as it is.
			const before = await state();
			for (const [password_, fields, words] of [
				[next, { confirm: "another" }, "not the same"],
				["x".repeat(14), {}, "at least 15"],
				[String(password), {}, "there is already"],
				[mail("mira"), {}, "the email address"],
			] as const) {
				const bad = await expect(await choose(opened, password_, fields), 400);
				const text = await bad.text();
				assert.ok(text.includes(words), text);
				assert.ok(text.includes(opened), "it goes on from here");
			}
			await expect(await choose(opened, next, {}, {}), 403);
			for (const token of ["", "x", `${opened}x`])
				await expect(await choose(token), 410);
			assert.deepEqual(await state(), before);

			const last = await newest();
			const done = await expect(await choose(opened), 303);
			assert.equal(done.headers.get("location"), `/v1/sign-in?${oauth_query}`);
			assert.deepEqual(done.headers.getSetCookie(), []);
			assert.deepEqual(await after(last), [
				{
					actor: "user:mira",
					kind: "password.new",
					subject: "user:mira",
					detail: { sessions: 0, renewals: 0 },
				},
			]);
			await expect(await choose(opened, "a third horse and battery"), 410);
			await expect(await enter("mira", String(password)), 401);
			await expect(await enter("mira", next), 303);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_password_state WHERE user_id='mira' AND (must_change OR temporary_until IS NOT NULL)`,
				),
				0,
			);
		},
		30_000,
	);

	await scenario("whoever-has-no-password-gets-their-first", async () => {
		await person("nils", null);
		await person("olga");
		await owner`UPDATE account SET password=NULL WHERE "userId"='olga'`;
		for (const id of ["nils", "olga"]) {
			const from = await newest();
			const { token } = await page(id, await temporary(id));
			const [row] = await after(from);
			assert.equal(row.kind, "password.temporary");
			assert.equal(row.detail.first, true);
			await expect(await choose(token), 303);
			await expect(await enter(id, next), 303);
			assert.equal(await count("account", id), 1);
		}
	});

	await scenario("when-its-time-is-over-it-is-a-wrong-one", async () => {
		await person("petra");
		const password = await temporary("petra");
		const { token } = await page("petra", password);
		await owner`UPDATE auth_password_state SET temporary_until = now() WHERE user_id='petra'`;
		const from = await newest();
		const late = await expect(await enter("petra", password), 401);
		const wrong = await expect(await enter("petra", "not the password"), 401);
		const same = async (answer: Response) =>
			(await answer.text()).replace(/value="[^"]*"/, "");
		assert.equal(await same(late), await same(wrong));
		assert.deepEqual(
			(await after(from)).map(({ kind, subject, detail }) => [
				kind,
				subject,
				detail.reason,
			]),
			Array(2).fill(["signin.deny", "user:petra", "invalid_credentials"]),
		);
		// They count as tries.
		assert.deepEqual(
			(
				await owner`SELECT failures FROM auth_signin_throttle WHERE subject=${`email:${emailTag(SECRETS, mail("petra"))}`}`
			).map(({ failures }) => failures),
			[2],
		);
		// The page has a time of its own.
		await owner`UPDATE auth_password_token SET expires_at = now() WHERE user_id='petra'`;
		const before = await state();
		await expect(await choose(token), 410);
		assert.deepEqual(await state(), before);
		// And a new one takes the place of both.
		const again = await temporary("petra");
		await expect(await enter("petra", password), 401);
		const first = (await page("petra", again)).token;
		await temporary("petra");
		await expect(await choose(first), 410);
	});

	await scenario("an-owner-it-ran-out-for-can-not-sign-in", async () => {
		await person("ulla");
		await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('mill', 'mill', 'mill', now())`;
		await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-ulla', 'mill', 'ulla', 'owner', now())`;
		const invite = () =>
			call("POST", "/v1/orgs/mill/invitations", {
				headers: as({ cookie: owner1 }),
				body: { email: mail("new-boss"), roles: ["owner"] },
			});
		await temporary("ulla");
		assert.equal(await why(await invite(), 409), "org_has_owner");
		await owner`UPDATE auth_password_state SET temporary_until = now() WHERE user_id='ulla'`;
		await expect(await invite(), 201);
	});

	await scenario("two-posts-of-one-page-change-it-once", async () => {
		await person("quinn");
		const { token } = await page("quinn", await temporary("quinn"));
		const answers = await overlap("auth_audit", [
			() => choose(token),
			() => choose(token, "a third horse and battery"),
		]);
		assert.deepEqual(
			answers.map(({ status }) => status),
			[303, 410],
		);
		assert.ok(await is("quinn", next));
		// Nor one whose time ends while it waits.
		const late = await page("quinn", await temporary("quinn"));
		const answer = await during(
			(tx) => tx`SELECT 1 FROM account WHERE "userId"='quinn' FOR UPDATE`,
			() => choose(late.token),
			() =>
				owner`UPDATE auth_password_token SET expires_at = now() WHERE user_id='quinn'`,
		);
		await expect(answer, 410);
		assert.equal(await is("quinn", next), false);
	});

	await scenario("a-ban-meanwhile-stops-it", async () => {
		await person("rosa");
		const password = await temporary("rosa");
		const { token } = await page("rosa", password);
		await owner`UPDATE "user" SET banned=true WHERE id='rosa'`;
		const before = await state();
		assert.equal(await why(await choose(token), 403), "sign_in_refused");
		assert.deepEqual((await state())[0], before[0]);
		// Nor is there another page: the answer is that of any banned person.
		assert.equal(
			await why(await enter("rosa", password), 403),
			"sign_in_refused",
		);
		assert.equal(await count("auth_password_token", "rosa", "user_id"), 1);
	});

	await scenario(
		"a-page-that-outlives-the-request-says-where-to-go",
		async () => {
			await person("sven");
			const { token } = await page("sven", await temporary("sven"));
			const done = await expect(
				await choose(token, next, {
					oauth_query: "client_id=x&redirect_uri=https://foreign.invalid",
				}),
				200,
			);
			assert.equal(done.headers.get("location"), null);
			const text = await done.text();
			assert.match(text, /Your password is set/);
			assert.ok(!text.includes("foreign"));
		},
	);

	await scenario("an-old-hash-is-replaced-like-any", async () => {
		await person("tilda", await oldHash(right));
		await expect(await enter("tilda", right), 303);
		const { token } = await page("tilda", await temporary("tilda"));
		await expect(await choose(token), 303);
		assert.ok(await is("tilda", next));
	});

	await scenario("unlock-lets-somebody-try-again", async () => {
		await person("uma");
		await owner`INSERT INTO auth_signin_throttle VALUES
			(${`email:${emailTag(SECRETS, mail("uma"))}`}, '', 10, now(), 100, now()),
			(${`email:${emailTag(SECRETS, mail("nobody"))}`}, '', 10, now(), 100, now())`;
		assert.equal(await why(await enter("uma", right), 429), "sign_in_locked");
		const from = await newest();
		assert.deepEqual(await json(await expect(await unlock("uma"), 200)), {
			unlocked: true,
		});
		assert.deepEqual(await after(from), [
			{
				actor: "user:owner-user",
				kind: "password.unlock",
				subject: "user:uma",
				detail: {},
			},
		]);
		await expect(await enter("uma", right), 303);
		// Nothing to let go of is no change.
		const last = await newest();
		assert.deepEqual(await json(await expect(await unlock("uma"), 200)), {
			unlocked: false,
		});
		assert.deepEqual(await after(last), []);
		assert.equal(
			await why(await enter("nobody", right), 429),
			"sign_in_locked",
		);
	});

	await scenario("without-its-audit-row-nothing-is-given", async () => {
		await person("vera");
		await cookie("vera");
		await owner`INSERT INTO auth_signin_throttle VALUES ('user:vera', 'signed-in', 1, now(), 1, now())`;
		await owner`ALTER TABLE auth_audit ADD CONSTRAINT not_now CHECK (kind NOT LIKE 'password.%') NOT VALID`;
		try {
			const before = await state();
			for (const ask of [give, unlock])
				assert.equal(await why(await ask("vera"), 503), "unavailable");
			assert.deepEqual(await state(), before);
		} finally {
			await owner`ALTER TABLE auth_audit DROP CONSTRAINT not_now`;
		}
		// The control.
		await temporary("vera");
		assert.equal(await count("session", "vera"), 0);
	});

	await scenario("neither-the-password-nor-the-token-is-kept", async () => {
		assert.ok(given.length > 5 && tokens.length > 5);
		const tables = await owner`
			SELECT oid::regclass::text AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`;
		for (const { name } of tables) {
			const [{ text }] = await owner.unsafe(
				`SELECT coalesce(string_agg(t::text, ' '), '') AS text FROM ${name} t`,
			);
			for (const word of [...given, ...tokens, right, next])
				assert.ok(!String(text).includes(word), name);
		}
	});
});
