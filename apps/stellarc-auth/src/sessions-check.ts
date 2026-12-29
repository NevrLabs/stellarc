import assert from "node:assert/strict";
import {
	as,
	authorize,
	type Client,
	call,
	check,
	cookie,
	create,
	decision,
	during,
	everything,
	exchange,
	expect,
	code as issueCode,
	json,
	machine,
	minuteLater,
	overlap,
	owner,
	roleName,
	rootPassword,
	rows,
	runtimeSql,
	scenario,
	signedIn,
	signIn,
	start,
	userToken,
	who,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import { transaction } from "./db";
import { endSessions } from "./sessions";

const REASON = "Laptop left on a train";

await check(async () => {
	const { bootstrap } = await start();
	const { gateway } = await withGateway();
	const { owner1, kernel, appSettings } = await withKernel(bootstrap);
	await appSettings("kernel");
	await create(bootstrap, "user", {
		id: "carol",
		name: "Carol",
		email: "carol@identity.invalid",
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	// She runs the org that sam is in.
	await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-carol', 'harbor', 'carol', 'owner', now())`;

	const list = (user: string, query = "", session = owner1) =>
		call("GET", `/v1/users/${user}/sessions${query}`, {
			headers: { cookie: session },
		});
	const end = (
		user: string,
		one?: string,
		body: unknown = { reason: REASON },
		headers: Record<string, string> = as({ cookie: owner1 }),
	) =>
		call(
			"POST",
			`/v1/users/${user}/sessions/${one === undefined ? "" : `${one}/`}end`,
			{ headers, body },
		);
	/** A new browser of somebody's, and its session's id. */
	const browser = async (user: string) => {
		const before = (
			await owner`SELECT id FROM session WHERE "userId"=${user}`
		).map(({ id }) => id);
		const session = await cookie(user);
		const [{ id }] = await owner`
			SELECT id FROM session WHERE "userId"=${user} AND id <> ALL(${before})`;
		return { session, id: String(id) };
	};
	const post = async (client: Client, path: string, body: unknown) =>
		call("POST", path, {
			headers: { authorization: `Bearer ${await machine(client)}` },
			body,
		});
	const open = async (session: string) =>
		String(
			(
				await json(
					await expect(
						await post(kernel, "/v1/sessions", {
							token: await userToken(kernel, session),
						}),
						201,
					),
				)
			).session,
		);
	const byKey = (session: string) =>
		post(kernel, "/v1/decisions/authorization", { session, org: "harbor" });
	const sessionsOf = (user: string) =>
		rows(
			owner`SELECT count(*)::int AS n FROM session WHERE "userId"=${user} AND "expiresAt" > now()`,
		);
	let made = 0;
	/** What an outside app will hold one day; none is issued yet. */
	const renewal = async (user: string, session: string | null) => {
		const id = `renewal-${made++}`;
		await owner`
			INSERT INTO "oauthRefreshToken"(id, token, "clientId", "sessionId", "userId", "expiresAt", "createdAt", scopes)
			VALUES (${id}, ${`t-${id}`}, ${gateway.client_id}, ${session}, ${user}, now() + interval '30 days', now(), '["openid"]')`;
		return id;
	};
	const renewals = async (user: string) =>
		(
			await owner`SELECT id FROM "oauthRefreshToken" WHERE "userId"=${user} ORDER BY id`
		).map(({ id }) => id);
	const newest = async () =>
		String((await owner`SELECT max(id) AS id FROM auth_audit`)[0].id);
	/** The rows after this one, with what is kept beside them. */
	const after = async (id: string) =>
		(
			await owner`
				SELECT a.actor, a.kind, a.subject, a.detail,
					(SELECT jsonb_agg(jsonb_build_array(p.field, p.user_id, p.value)) FROM auth_audit_private p WHERE p.audit_id = a.id) AS private
				FROM auth_audit a WHERE a.id > ${id} ORDER BY a.id`
		).map((row) => ({ ...row }));
	const ended = (user: string, detail: object) => ({
		actor: "user:owner-user",
		kind: "session.end",
		subject: `user:${user}`,
		detail: { by: "admin", why: "platform_owner", ...detail },
		private: [["reason", user, REASON]],
	});
	const state = async () => [
		await everything(),
		await owner`SELECT * FROM session ORDER BY id`,
	];

	await scenario("only-a-platform-owner", async () => {
		const { id, session: own } = await browser("sam");
		const before = await state();
		const from = await newest();
		const caller = {
			authorization: `Bearer ${await machine(kernel)}`,
			origin: "https://auth.invalid",
			"sec-fetch-site": "same-origin",
		};
		const asks = [
			(headers: Record<string, string>) =>
				call("GET", "/v1/users/sam/sessions", { headers }),
			(headers: Record<string, string>) =>
				end("sam", id, { reason: REASON }, headers),
			(headers: Record<string, string>) =>
				end("sam", undefined, { reason: REASON }, headers),
		];
		const callers: [Record<string, string>, number, string][] = [
			// The owner of an org, a member of the platform's, and sam themselves.
			[as({ cookie: await cookie("carol") }), 403, "platform_owner_required"],
			[as({ cookie: await cookie("bob") }), 403, "platform_owner_required"],
			[as({ cookie: own }), 403, "platform_owner_required"],
			[caller, 401, "sign_in_required"],
			[as({}), 401, "sign_in_required"],
		];
		const signIns = (await after(from)).length;
		for (const [headers, status, error] of callers)
			for (const ask of asks) {
				await minuteLater();
				const last = await newest();
				assert.equal(await why(await ask(headers), status), error);
				assert.deepEqual(
					(await after(last)).map(({ kind, detail, private: kept }) => [
						kind,
						detail.reason,
						kept,
					]),
					[["manage.deny", error, null]],
				);
			}
		assert.equal(signIns, 2);
		assert.equal(await sessionsOf("sam"), 1);
		assert.deepEqual((await state())[0], before[0], "nothing changed");
	});

	await scenario("what-is-asked-for-wrongly-changes-nothing", async () => {
		const sam = await browser("sam");
		const alice = await browser("alice");
		await renewal("sam", sam.id);
		const before = await state();
		const from = await newest();
		for (const one of [undefined, sam.id]) {
			for (const reason of [
				undefined,
				null,
				7,
				["x"],
				"",
				"   ",
				"\n\t",
				"\u200b",
				"a\0b",
				"a\nb",
				"\ud83d",
				"\u202eback",
				"r".repeat(201),
			])
				assert.deepEqual(
					await json(await expect(await end("sam", one, { reason }), 400)),
					{ error: "invalid_reason", max: 200 },
					JSON.stringify(reason),
				);
			assert.equal(
				await why(await end("sam", one, { reason: REASON, all: 1 }), 400),
				"unknown_field",
			);
			assert.equal(await why(await end("nobody", one), 404), "unknown_user");
			assert.equal(await why(await end("owner-user", one), 409), "use_account");
		}
		// Their own session, by whichever name of a person.
		const { sid } = await who("owner-user");
		assert.equal(await why(await end("owner-user", sid), 409), "use_account");
		// Another person's reads as one that is not there.
		for (const [user, one] of [
			["sam", alice.id],
			["sam", "nothing"],
			["alice", sam.id],
			["sam", sid],
		])
			assert.equal(await why(await end(user, one), 404), "unknown_session");
		assert.equal(await why(await list("nobody"), 404), "unknown_user");
		for (const path of ["a.b", "a%20b", "x".repeat(65)]) {
			assert.equal(await why(await list(path), 404), "not_found");
			assert.equal(await why(await end(path), 404), "not_found");
			assert.equal(await why(await end("sam", path), 404), "not_found");
		}
		assert.deepEqual(await state(), before);
		assert.deepEqual(await after(from), []);
	});

	await scenario("a-list-says-where-somebody-is-signed-in", async () => {
		await owner`DELETE FROM session WHERE "userId" IN ('kim', 'sam')`;
		const enter = async (device?: string) => {
			const { target } = await authorize(gateway, "");
			const answer = await signIn(
				{
					email: "kim@identity.invalid",
					password: rootPassword,
					oauth_query: target.search.slice(1),
				},
				{
					origin: "https://auth.invalid",
					...(device && { "user-agent": device }),
				},
			);
			await expect(answer, 303);
			const [row] =
				await owner`SELECT id, token FROM session WHERE "userId"='kim' ORDER BY "createdAt" DESC LIMIT 1`;
			return {
				id: String(row.id),
				session: answer.headers
					.getSetCookie()
					.map((one) => one.split(";")[0])
					.join("; "),
			};
		};
		const firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0";
		const first = await enter(firefox);
		const long = await enter(`caf\u00e9 ${"x".repeat(600)}`);
		const silent = await enter();
		await owner`
			INSERT INTO session(id, token, "userId", "expiresAt", "updatedAt") VALUES
				('by-sql', 'by-sql-token', 'kim', now() + interval '1 hour', now()),
				('over', 'over-token', 'kim', now() - interval '1 second', now())`;
		await open(first.session);
		await appSettings("gateway");
		await expect(
			await post(gateway, "/v1/sessions", {
				token: await userToken(gateway, first.session),
			}),
			201,
		);
		await open(first.session);
		const answer = await expect(await list("kim"), 200);
		const text = await answer.text();
		const { sessions, next } = JSON.parse(text);
		assert.equal(next, null);
		const stored = await owner`
			SELECT id, "createdAt" AS created_at, floor(extract(epoch FROM "expiresAt"))::int AS expires_at
			FROM session WHERE "userId"='kim' AND id <> 'over' ORDER BY id COLLATE "C"`;
		const devices: Record<string, string | null> = {
			[first.id]: firefox,
			[long.id]: `caf? ${"x".repeat(507)}`,
			[silent.id]: null,
			"by-sql": null,
		};
		assert.deepEqual(
			sessions,
			stored.map(({ id, created_at, expires_at }) => ({
				id,
				created_at: created_at.toISOString(),
				device: devices[id],
				apps: id === first.id ? ["gateway", "kernel"] : [],
				expires_at,
			})),
		);
		assert.equal(sessions.length, 4);
		for (const { token } of await owner`SELECT token FROM session`)
			assert.ok(!text.includes(token), "no token");
		// Page by page, each once.
		const seen: string[] = [];
		let query = "?limit=1";
		for (;;) {
			const page = await json(await expect(await list("kim", query), 200));
			seen.push(...(page.sessions as { id: string }[]).map(({ id }) => id));
			if (!page.next) break;
			query = `?limit=1&after=${page.next}`;
		}
		assert.deepEqual(
			seen,
			stored.map(({ id }) => id),
		);
		assert.deepEqual(await json(await list("sam")), {
			sessions: [],
			next: null,
		});
	});

	await scenario("one-ends-and-the-others-stay", async () => {
		await owner`DELETE FROM session WHERE "userId"='sam'`;
		await owner`DELETE FROM "oauthRefreshToken"`;
		const lost = await browser("sam");
		const kept = await browser("sam");
		const lostKey = await open(lost.session);
		const keptKey = await open(kept.session);
		const token = await userToken(kernel, lost.session);
		const waiting = await issueCode(kernel, lost.session);
		const renews = [
			await renewal("sam", lost.id),
			await renewal("sam", kept.id),
		];
		const caller = await machine(kernel);
		await expect(await decision(caller, token, "harbor"), 200);
		const userinfo = () =>
			call("GET", "/api/auth/oauth2/userinfo", {
				headers: { authorization: `Bearer ${token}` },
			});
		await expect(await userinfo(), 200);
		const from = await newest();
		assert.deepEqual(await json(await expect(await end("sam", lost.id), 200)), {
			sessions: 1,
			renewals: 0,
		});
		assert.deepEqual(await after(from), [
			ended("sam", { sessions: 1, renewals: 0, apps: ["kernel"] }),
		]);
		assert.equal(await signedIn(lost.session), false);
		assert.equal(await why(await byKey(lostKey), 403), "session_not_live");
		assert.equal(
			await why(await decision(caller, token, "harbor"), 403),
			"session_not_live",
		);
		assert.equal((await userinfo()).status, 401);
		// Nor is a code from before worth anything.
		assert.equal(
			(await exchange(kernel, waiting, 400)).error,
			"invalid_request",
		);
		assert.equal(await signedIn(kept.session), true);
		await expect(await byKey(keptKey), 200);
		assert.deepEqual(await renewals("sam"), renews, "as at any sign-out");
		assert.equal(await why(await end("sam", lost.id), 404), "unknown_session");
	});

	await scenario("all-end-with-what-outlives-a-sign-out", async () => {
		await owner`DELETE FROM session WHERE "userId" IN ('sam', 'alice')`;
		await owner`DELETE FROM "oauthRefreshToken"`;
		const gone = await browser("sam");
		const two = [await browser("sam"), await browser("sam")];
		const keys = [await open(two[0].session), await open(two[1].session)];
		await renewal("sam", gone.id);
		await owner`DELETE FROM session WHERE id=${gone.id}`;
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM "oauthRefreshToken" WHERE "sessionId" IS NULL`,
			),
			1,
			"it names no session any more",
		);
		await renewal("sam", two[0].id);
		await owner`
			INSERT INTO "oauthConsent"(id, "clientId", "userId", scopes, "createdAt", "updatedAt")
			VALUES ('yes', ${gateway.client_id}, 'sam', '["openid"]', now(), now())`;
		const alice = await browser("alice");
		const hers = await renewal("alice", alice.id);
		const from = await newest();
		// Trimmed.
		assert.deepEqual(
			await json(
				await expect(
					await end("sam", undefined, { reason: ` ${REASON}\n` }),
					200,
				),
			),
			{ sessions: 2, renewals: 2 },
		);
		assert.deepEqual(await after(from), [
			ended("sam", { sessions: 2, renewals: 2, apps: ["kernel"] }),
		]);
		for (const table of ["session", '"oauthRefreshToken"'])
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM ${owner.unsafe(table)} WHERE "userId"='sam'`,
				),
				0,
				table,
			);
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM auth_app_session WHERE user_id='sam'`,
			),
			0,
		);
		for (const key of keys)
			assert.equal(await why(await byKey(key), 403), "session_not_live");
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM "oauthConsent" WHERE "userId"='sam'`,
			),
			1,
		);
		assert.equal(await signedIn(alice.session), true);
		assert.deepEqual(await renewals("alice"), [hers]);
		// Nothing left is no change, and so no row.
		const last = await newest();
		assert.deepEqual(await json(await expect(await end("sam"), 200)), {
			sessions: 0,
			renewals: 0,
		});
		assert.deepEqual(await after(last), []);
		// A renewal alone is one.
		await renewal("sam", null);
		assert.deepEqual(await json(await expect(await end("sam"), 200)), {
			sessions: 0,
			renewals: 1,
		});
		assert.deepEqual(await after(last), [
			ended("sam", { sessions: 0, renewals: 1, apps: [] }),
		]);
	});

	await scenario("all-but-the-ones-to-keep", async () => {
		const here = await browser("sam");
		const there = await browser("sam");
		const stays = await renewal("sam", here.id);
		await renewal("sam", there.id);
		await renewal("sam", null);
		const from = await newest();
		const answer = await transaction(
			runtimeSql,
			endSessions(runtimeSql, "sam", {
				actor: "user:sam",
				by: "self",
				why: "platform_owner",
				keep: [here.id],
				renewals: true,
			}),
		);
		assert.deepEqual(answer, { sessions: 1, renewals: 2, apps: [] });
		assert.equal(await signedIn(here.session), true);
		assert.equal(await signedIn(there.session), false);
		assert.deepEqual(await renewals("sam"), [stays]);
		// Nobody typed a reason.
		const [row] = await after(from);
		assert.equal(row.private, null);
		assert.deepEqual(row.detail, {
			by: "self",
			why: "platform_owner",
			...answer,
		});
	});

	await scenario("an-app-session-opened-meanwhile-goes-too", async () => {
		await owner`DELETE FROM session WHERE "userId"='sam'`;
		const held = () =>
			rows(
				owner`SELECT count(*)::int AS n FROM auth_app_session WHERE user_id='sam'`,
			);
		for (const endsFirst of [true, false]) {
			const { session, id } = await browser("sam");
			const token = await userToken(kernel, session);
			const caller = await machine(kernel);
			const from = await newest();
			const opens = () =>
				call("POST", "/v1/sessions", {
					headers: { authorization: `Bearer ${caller}` },
					body: { token },
				});
			const ends = () => end("sam", id);
			const answers = await overlap(
				"auth_audit",
				endsFirst ? [ends, opens] : [opens, ends],
			);
			const [endAnswer, openAnswer] = endsFirst
				? answers
				: [answers[1], answers[0]];
			await expect(endAnswer, 200);
			if (endsFirst)
				assert.equal(await why(openAnswer, 403), "session_not_live");
			else await expect(openAnswer, 201);
			assert.equal(await held(), 0);
			const [row] = (await after(from)).filter(
				({ kind }) => kind === "session.end",
			);
			assert.deepEqual(row.detail.apps, endsFirst ? [] : ["kernel"]);
		}
	});

	await scenario("two-ends-at-once-are-one", async () => {
		const one = await browser("sam");
		const from = await newest();
		const both = await overlap("auth_audit", [
			() => end("sam", one.id),
			() => end("sam", one.id),
		]);
		assert.deepEqual(
			both.map(({ status }) => status),
			[200, 404],
		);
		await browser("sam");
		await browser("sam");
		const all = await overlap("auth_audit", [
			() => end("sam"),
			() => end("sam"),
		]);
		assert.deepEqual(await Promise.all(all.map(json)), [
			{ sessions: 2, renewals: 1 },
			{ sessions: 0, renewals: 0 },
		]);
		assert.deepEqual(
			(await after(from))
				.filter(({ kind }) => kind === "session.end")
				.map(({ detail }) => detail.sessions),
			[1, 2],
		);
	});

	await scenario("a-sign-in-that-completes-meanwhile-stays", async () => {
		await browser("sam");
		const answer = await during(
			(tx) => tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`,
			() => end("sam"),
			(tx) => tx`
				INSERT INTO session(id, token, "userId", "expiresAt", "updatedAt")
				VALUES ('meanwhile', 'meanwhile-token', 'sam', now() + interval '1 hour', now())`,
		);
		assert.deepEqual(await json(await expect(answer, 200)), {
			sessions: 1,
			renewals: 0,
		});
		const { sessions } = await json(await list("sam"));
		assert.deepEqual(
			(sessions as { id: string }[]).map(({ id }) => id),
			["meanwhile"],
		);
	});

	await scenario("without-its-audit-row-nobody-is-signed-out", async () => {
		const { session, id } = await browser("sam");
		const key = await open(session);
		await renewal("sam", id);
		const before = await state();
		const refused = async () => {
			for (const one of [id, undefined])
				assert.equal(await why(await end("sam", one), 503), "unavailable");
			assert.deepEqual(await state(), before);
			assert.equal(await signedIn(session), true);
			await expect(await byKey(key), 200);
		};
		await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
		try {
			await refused();
		} finally {
			await owner.unsafe(
				`GRANT INSERT (actor, kind, subject, detail) ON auth_audit TO "${roleName}"`,
			);
		}
		// Nor when only the reason can't be kept.
		await owner`ALTER TABLE auth_audit_private ADD CONSTRAINT not_now CHECK (field <> 'reason') NOT VALID`;
		try {
			await refused();
		} finally {
			await owner`ALTER TABLE auth_audit_private DROP CONSTRAINT not_now`;
		}
		await expect(await end("sam"), 200);
	});

	await scenario("an-expired-session-is-nothing-to-end", async () => {
		await owner`INSERT INTO session(id, "expiresAt", token, "userId", "updatedAt")
			VALUES ('expired-one', now() - interval '1 day', 'expired-one', 'sam', now())`;
		const live = await sessionsOf("sam");
		const from = await newest();
		// Only the sessions that are not over are chosen, so this one is not there.
		assert.equal(
			await why(await end("sam", "expired-one"), 404),
			"unknown_session",
		);
		assert.deepEqual(await json(await expect(await end("sam"), 200)), {
			sessions: live,
			renewals: 0,
		});
		assert.equal((await after(from)).length, live ? 1 : 0);
		// Removing what is over is 19-2's.
		assert.equal(
			(await owner`SELECT 1 FROM session WHERE id = 'expired-one'`).length,
			1,
		);
		await owner`DELETE FROM session WHERE id = 'expired-one'`;
	});
});
