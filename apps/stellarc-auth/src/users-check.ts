import assert from "node:assert/strict";
import {
	as,
	askInstead,
	authorize,
	build,
	type Client,
	call,
	check,
	cookie,
	create,
	decision,
	during,
	env,
	everything,
	exchange,
	expect,
	fixture,
	form,
	handedOut,
	code as issueCode,
	json,
	machine,
	minuteLater,
	orgLock,
	origin,
	overlap,
	owner,
	ownerPool,
	ownerSql,
	passwordCookie,
	roleName,
	rootPassword,
	rows,
	runtime,
	scenario,
	secret,
	secrets,
	signedIn,
	signIn,
	sqlState,
	start,
	userToken,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import { importFile } from "./imports";
import { stellarcAuthApp } from "./main";
import { hashPassword } from "./password-rule";
import { recoverOwner, showOwner } from "./recover-owner";
import { emailTag, setBeforeSettle } from "./sign-in";

const REASON = "Left on the last day of May";
const mail = (id: string) => `${id}@identity.invalid`;

await check(async () => {
	const { bootstrap } = await start();
	const { gateway } = await withGateway();
	const { owner1, kernel, appSettings } = await withKernel(bootstrap);
	await appSettings("kernel");
	const SECRETS = await secrets();
	const stored = await hashPassword(rootPassword);
	const person = async (id: string, hash: string | null = stored) => {
		await create(bootstrap, "user", {
			id,
			name: `${id} of the harbour`,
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
	const join = (user: string, org: string, role: string) =>
		owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			VALUES (${`m-${user}-${org}`}, ${org}, ${user}, ${role}, now())`;
	const org = (id: string) =>
		owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES (${id}, ${`The ${id}`}, ${id}, now())`;
	// She runs the org that nell is in.
	await person("carol");
	await join("carol", "harbor", "owner");

	const get = (path: string, session = owner1) =>
		call("GET", path, { headers: { cookie: session } });
	const act = (
		user: string,
		verb: string,
		body?: unknown,
		headers: Record<string, string> = as({ cookie: owner1 }),
	) => call("POST", `/v1/users/${user}/${verb}`, { headers, body });
	const deactivate = (user: string, body: unknown = { reason: REASON }) =>
		act(user, "deactivate", body);
	const stop = async (user: string) =>
		json(await expect(await deactivate(user), 200));
	const app = async (client: Client, path: string, body: unknown) =>
		call("POST", path, {
			headers: { authorization: `Bearer ${await machine(client)}` },
			body,
		});
	const enter = async (id: string, password = rootPassword) => {
		const { target } = await authorize(gateway, "");
		return signIn({
			email: mail(id),
			password,
			oauth_query: target.search.slice(1),
		});
	};
	/** All that somebody signed in may hold. */
	const holding = async (id: string) => {
		const session = await passwordCookie(gateway, mail(id), rootPassword);
		const token = await userToken(kernel, session);
		const { session: key } = await json(
			await expect(
				await app(kernel, "/v1/sessions", {
					token: await userToken(kernel, session),
				}),
				201,
			),
		);
		return {
			session,
			token,
			key: String(key),
			waiting: await issueCode(kernel, session),
		};
	};
	const byKey = (key: string) =>
		app(kernel, "/v1/decisions/authorization", { session: key, org: "harbor" });
	const byToken = async (token: string) =>
		decision(await machine(kernel), token, "harbor");
	const userinfo = (token: string) =>
		call("GET", "/api/auth/oauth2/userinfo", {
			headers: { authorization: `Bearer ${token}` },
		});
	/** Nothing that they held is worth anything. */
	const cutOff = async (held: Awaited<ReturnType<typeof holding>>) => {
		assert.equal(await signedIn(held.session), false, "the browser");
		const { target } = await authorize(gateway, held.session);
		assert.equal(target.pathname, "/v1/sign-in", "authorize asks who it is");
		// The code is there, and its session is not: a code that is gone is `invalid_grant`.
		assert.equal(
			(await exchange(kernel, held.waiting, 400)).error,
			"invalid_request",
		);
		assert.equal((await userinfo(held.token)).status, 401);
		assert.equal(await why(await byKey(held.key), 403), "session_not_live");
		assert.equal(await why(await byToken(held.token), 403), "session_not_live");
		assert.equal(
			await why(await get("/v1/orgs/harbor", held.session), 401),
			"sign_in_required",
		);
	};
	const count = (table: string, column: string, id: string) =>
		rows(
			owner.unsafe(
				`SELECT count(*)::int AS n FROM ${table} WHERE ${column}='${id}'`,
			),
		);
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
	const state = async () => [
		await everything(),
		await owner`SELECT * FROM session ORDER BY id`,
	];
	const row = (kind: string, user: string, detail: object, reason = false) => ({
		actor: "user:owner-user",
		kind,
		subject: `user:${user}`,
		detail,
		private: reason ? [["reason", user, REASON]] : null,
	});

	await scenario("what-is-refused-changes-nothing", async () => {
		await person("deputy");
		await join("deputy", "platform-org", "auditor,owner");
		await person("timed");
		await owner`UPDATE "user" SET banned=true, "banExpires"='infinity' WHERE id='timed'`;
		await person("stale");
		await owner`UPDATE "user" SET "banExpires"='2020-01-01' WHERE id='stale'`;
		const before = await state();
		const from = await newest();
		for (const reason of [
			undefined,
			null,
			7,
			"",
			" \n",
			"a\0b",
			"r".repeat(201),
		])
			assert.deepEqual(
				await json(await expect(await deactivate("sam", { reason }), 400)),
				{ error: "invalid_reason", max: 200 },
			);
		assert.equal(
			await why(await deactivate("sam", { reason: REASON, until: 1 }), 400),
			"unknown_field",
		);
		const answers: [string, string, number, string][] = [
			["nobody", "deactivate", 404, "unknown_user"],
			["nobody", "reactivate", 404, "unknown_user"],
			["nobody", "delete", 404, "unknown_user"],
			// Never an end that the database would have to lift.
			["timed", "deactivate", 409, "expiring_ban"],
			["timed", "reactivate", 409, "expiring_ban"],
			["timed", "delete", 409, "expiring_ban"],
			["stale", "deactivate", 409, "expiring_ban"],
			["sam", "reactivate", 409, "not_deactivated"],
			// Two steps, on purpose.
			["sam", "delete", 409, "not_deactivated"],
		];
		for (const [user, verb, status, error] of answers)
			assert.equal(
				await why(await act(user, verb, { reason: REASON }), status),
				error,
				`${user} ${verb}`,
			);
		assert.deepEqual(await after(from), []);
		for (const user of ["owner-user", "deputy"])
			for (const verb of ["deactivate", "reactivate", "delete"]) {
				await minuteLater();
				const last = await newest();
				const said = await json(
					await expect(await act(user, verb, { reason: REASON }), 403),
				);
				assert.equal(said.error, "protected_user", `${user} ${verb}`);
				assert.match(String(said.message), /Take the role `owner`/);
				assert.deepEqual(
					(await after(last)).map(({ kind, detail }) => [kind, detail]),
					[["manage.deny", { reason: "protected_user" }]],
				);
			}
		// The owner of an org, about somebody of that org and about nobody.
		const carol = await cookie("carol");
		for (const user of ["sam", "nobody"]) {
			for (const verb of ["deactivate", "reactivate", "delete"])
				assert.equal(
					await why(
						await act(user, verb, { reason: REASON }, as({ cookie: carol })),
						403,
					),
					"platform_owner_required",
				);
			assert.equal(
				await why(await get(`/v1/users/${user}`, carol), 403),
				"platform_owner_required",
			);
		}
		await owner`DELETE FROM session WHERE "userId"='carol'`;
		const now = await state();
		assert.deepEqual(now[1], before[1]);
		assert.deepEqual(now[0], before[0]);
	});

	await scenario(
		"whoever-is-deactivated-is-out-everywhere",
		async () => {
			await person("nell");
			await join("nell", "harbor", "crew");
			const held = await holding("nell");
			const second = await issueCode(kernel, held.session);
			// As an outside app will hold one.
			await owner`
				INSERT INTO "oauthRefreshToken"(id, token, "clientId", "userId", "expiresAt", "createdAt", scopes)
				VALUES ('renewal', 'renewal-token', ${gateway.client_id}, 'nell', now() + interval '30 days', now(), '["openid"]')`;
			await expect(await byKey(held.key), 200);
			await expect(await byToken(held.token), 200);
			await expect(await userinfo(held.token), 200);
			const from = await newest();
			assert.deepEqual(await stop("nell"), {
				id: "nell",
				state: "deactivated",
				sessions: 1,
				renewals: 1,
				orgs_without_owner: [],
			});
			assert.deepEqual(await after(from), [
				row("session.end", "nell", {
					by: "admin",
					why: "user_deactivate",
					sessions: 1,
					renewals: 1,
					apps: ["kernel"],
				}),
				row(
					"user.deactivate",
					"nell",
					{ sessions: 1, renewals: 1, orgs_without_owner: [] },
					true,
				),
			]);
			await cutOff(held);
			assert.equal(
				(await owner`SELECT "banReason" AS why FROM "user" WHERE id='nell'`)[0]
					.why,
				REASON,
			);
			await minuteLater();
			const last = await newest();
			assert.equal(await why(await enter("nell"), 403), "sign_in_refused");
			assert.deepEqual(
				(await after(last)).map(({ kind, subject, detail }) => [
					kind,
					subject,
					detail,
				]),
				[["signin.deny", "user:nell", { reason: "sign_in_refused" }]],
			);
			assert.equal(
				await why(await deactivate("nell"), 409),
				"already_deactivated",
			);
			// Still a member, as before.
			assert.equal(await count("member", '"userId"', "nell"), 1);

			// One that was written by hand meanwhile does not come back to life.
			const again = await newest();
			assert.deepEqual(
				await json(await expect(await act("nell", "reactivate"), 200)),
				{ id: "nell", state: "active" },
			);
			assert.deepEqual(await after(again), [
				row("user.reactivate", "nell", { sessions: 0, renewals: 0 }),
			]);
			assert.deepEqual(
				{
					...(
						await owner`SELECT banned, "banReason" AS why, "banExpires" AS until FROM "user" WHERE id='nell'`
					)[0],
				},
				{ banned: false, why: null, until: null },
			);
			await cutOff({ ...held, waiting: second });
			await expect(await enter("nell"), 303);
			assert.equal(
				await why(await act("nell", "reactivate"), 409),
				"not_deactivated",
			);
		},
		30_000,
	);
	/** A code of a session that is gone. */
	async function issueCodeOf(id: string) {
		const session = await passwordCookie(gateway, mail(id), rootPassword);
		const waiting = await issueCode(kernel, session);
		await owner`DELETE FROM session WHERE "userId"=${id}`;
		return waiting;
	}

	await scenario(
		"what-they-made-before-a-deactivation-does-not-come-back",
		async () => {
			await person("lark");
			await person("mira");
			await join("lark", "harbor", "owner");
			const { link } = await json(
				await expect(
					await call("POST", "/v1/orgs/harbor/invitations", {
						headers: as({ cookie: await cookie("lark") }),
						body: { email: mail("mira"), roles: ["admin"] },
					}),
					201,
				),
			);
			await owner`INSERT INTO auth_password_token(token_hash, user_id, expires_at) VALUES ('page-of-lark', 'lark', now() + interval '1 day')`;
			await expect(await deactivate("lark"), 200);
			await expect(await accept(String(link)), 410);
			await expect(await act("lark", "reactivate"), 200);
			// A link that would give a role, and the page, stay dead.
			await expect(await accept(String(link)), 410);
			assert.equal(await count("invitation", '"inviterId"', "lark"), 0);
			assert.equal(await count("auth_password_token", "user_id", "lark"), 0);
		},
	);

	await scenario(
		"a-temporary-passwords-page-is-not-made-for-someone-banned-in-between",
		async () => {
			await person("page");
			await owner`INSERT INTO auth_password_state(user_id, must_change, temporary_until, upgraded_from) VALUES ('page', true, now() + interval '1 hour', 'x')`;
			let answer: Response | undefined;
			setBeforeSettle(async () => {
				setBeforeSettle(undefined);
				answer = await deactivate("page");
			});
			try {
				await minuteLater();
				const refused = await enter("page");
				assert.equal(answer?.status, 200, "deactivated in between");
				assert.equal(await why(refused, 403), "sign_in_refused");
				assert.equal(await count("auth_password_token", "user_id", "page"), 0);
				const [last] = await owner`
					SELECT kind, detail FROM auth_audit WHERE subject='user:page' ORDER BY id DESC LIMIT 1`;
				assert.deepEqual(
					{ ...last },
					{ kind: "signin.deny", detail: { reason: "sign_in_refused" } },
				);
				await expect(await act("page", "reactivate"), 200);
			} finally {
				setBeforeSettle(undefined);
			}
		},
	);

	await scenario(
		"a-ban-by-hand-leaves-sessions-that-end-all-the-same",
		async () => {
			await person("hand");
			const session = await cookie("hand");
			await owner`UPDATE "user" SET banned=true WHERE id='hand'`;
			const from = await newest();
			await expect(await act("hand", "reactivate"), 200);
			assert.equal(await signedIn(session), false);
			assert.deepEqual(
				(await after(from)).map(({ kind, detail }) => [kind, detail.why]),
				[
					["session.end", "user_reactivate"],
					["user.reactivate", undefined],
				],
			);
		},
	);

	await scenario(
		"a-sign-in-that-is-under-way-makes-no-session",
		async () => {
			await person("quick");
			let between: (() => Promise<void>) | undefined;
			const other = await stellarcAuthApp(env, {
				plugins: [fixture],
				sessionCreating: async () => between?.(),
			});
			const before = askInstead(other);
			try {
				let answer: Response | undefined;
				// Better Auth has asked whether they are banned, and writes the session next.
				between = async () => {
					between = undefined;
					answer = await deactivate("quick");
				};
				await minuteLater();
				const refused = await enter("quick");
				assert.equal(answer?.status, 200, "deactivated in between");
				assert.equal(await why(refused, 403), "sign_in_refused");
				assert.deepEqual(refused.headers.getSetCookie(), []);
				assert.equal(await count("session", '"userId"', "quick"), 0);
				const [last] = await owner`
				SELECT kind, detail FROM auth_audit WHERE subject='user:quick' ORDER BY id DESC LIMIT 1`;
				assert.deepEqual(
					{ ...last },
					{ kind: "signin.deny", detail: { reason: "sign_in_refused" } },
				);
			} finally {
				askInstead(before);
				await other.dispose();
			}
		},
		30_000,
	);

	await scenario(
		"a-session-that-is-not-committed-yet-is-waited-for",
		async () => {
			await person("early");
			const answer = await during(
				(tx) => tx`
				INSERT INTO session(id, token, "userId", "expiresAt", "updatedAt")
				VALUES ('early', 'early-token', 'early', now() + interval '1 hour', now())`,
				() => deactivate("early"),
				async () => {},
			);
			assert.equal((await json(await expect(answer, 200))).sessions, 1);
			assert.equal(await count("session", '"userId"', "early"), 0);
		},
	);

	await scenario("no-session-is-written-for-whoever-is-banned", async () => {
		const add = (sql: typeof owner) => () =>
			sql`
			INSERT INTO session(id, token, "userId", "expiresAt", "updatedAt")
			VALUES ('late', 'late-token', 'early', now() + interval '1 hour', now())`;
		assert.equal(await sqlState(add(owner)), "23001");
		assert.equal(await sqlState(add(runtime)), "23001");
		// Not even where triggers are usually off.
		assert.equal(
			await sqlState(() =>
				owner.begin(async (tx) => {
					await tx`SET LOCAL session_replication_role = 'replica'`;
					await add(tx as unknown as typeof owner)();
				}),
			),
			"23001",
		);
	});

	await scenario(
		"whoever-may-change-them-meanwhile-is-waited-for",
		async () => {
			await person("busy");
			await join("busy", "harbor", "crew");
			// Whoever runs their org, who holds its lock alone.
			await expect(
				await during(
					orgLock("harbor"),
					() => deactivate("busy"),
					async () => {},
				),
				200,
			);
			// A platform owner, a link that is accepted, and an import share the platform's.
			await expect(
				await during(
					(tx) =>
						tx`SELECT pg_advisory_xact_lock_shared(hashtextextended('stellarc-auth:org:platform-org', 0))`,
					() => act("busy", "reactivate"),
					async () => {},
				),
				200,
			);
			// Made an owner while the change waits.
			await join("busy", "platform-org", "member");
			assert.equal(
				await why(
					await during(
						orgLock("platform-org"),
						() => deactivate("busy"),
						(tx) =>
							tx`UPDATE member SET role='owner' WHERE id='m-busy-platform-org'`,
					),
					403,
				),
				"protected_user",
			);
			await owner`DELETE FROM member WHERE id='m-busy-platform-org'`;
		},
	);

	const recovering = async (id: string) => ({
		sql: ownerSql,
		origin,
		instance: String((await owner`SELECT id FROM auth_instance`)[0].id),
		org: "platform-org",
		email: mail(id),
	});
	const recover = async (id: string) =>
		recoverOwner({
			...(await recovering(id)),
			database: ownerPool,
			secret,
			password: rootPassword,
			by: "Rowan of operations",
			reason: REASON,
		});

	await scenario("whoever-is-deactivated-is-given-nothing", async () => {
		await person("idle");
		await join("idle", "platform-org", "member");
		await join("idle", "harbor", "crew");
		await stop("idle");
		const before = await state();
		// Owner of the platform's org, by its owner and by the owner's command.
		const give = (at: string, role: string, session: string) =>
			call("PATCH", `/v1/orgs/${at}/members/idle/roles`, {
				headers: as({ cookie: session }),
				body: { add: [role] },
			});
		assert.equal(
			await why(await give("platform-org", "owner", owner1), 409),
			"user_banned",
		);
		await assert.rejects(
			showOwner(await recovering("idle")),
			/user_deactivated/,
		);
		await assert.rejects(recover("idle"), /user_deactivated/);
		assert.deepEqual((await state())[0], before[0]);
		const carol = await cookie("carol");
		assert.equal(
			await why(await give("harbor", "admin", carol), 409),
			"user_banned",
		);
		// By a grant that waits while they are deactivated.
		await expect(await act("idle", "reactivate"), 200);
		assert.equal(
			await why(
				await during(
					orgLock("platform-org"),
					() => give("platform-org", "owner", owner1),
					(tx) => tx`UPDATE "user" SET banned=true WHERE id='idle'`,
				),
				409,
			),
			"user_banned",
		);
	});

	await scenario(
		"an-org-without-an-owner-is-named-and-can-be-given-one",
		async () => {
			for (const id of ["pier", "dock", "quay"]) await org(id);
			await person("sole");
			await person("mate");
			await join("sole", "pier", "crew,owner");
			await join("sole", "dock", "owner");
			await join("sole", "quay", "admin");
			await join("mate", "dock", "owner");
			assert.deepEqual((await stop("sole")).orgs_without_owner, ["pier"]);
			assert.deepEqual(
				await json(await expect(await act("sole", "delete"), 409)),
				{ error: "sole_org_owner", orgs: ["pier"] },
			);
			// The other owner of dock goes too, and does not count any more.
			assert.deepEqual((await stop("mate")).orgs_without_owner, ["dock"]);
			assert.deepEqual(
				(await json(await expect(await act("sole", "delete"), 409))).orgs,
				["dock", "pier"],
			);
			for (const at of ["pier", "dock"]) {
				const { link } = await json(
					await expect(
						await call("POST", `/v1/orgs/${at}/invitations`, {
							headers: as({ cookie: owner1 }),
							body: { email: mail("carol"), roles: ["owner"] },
						}),
						201,
					),
				);
				await expect(await accept(String(link)), 200);
			}
			await expect(await act("sole", "delete"), 200);
		},
	);
	function accept(link: string, fields: Record<string, string> = {}) {
		return call("POST", "/v1/invitation", {
			headers: {
				origin,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: form({
				token: new URL(link).searchParams.get("token") ?? "",
				password: rootPassword,
				...fields,
			}),
		});
	}

	type Page = { users: Record<string, unknown>[]; next: string | null };
	const list = async (query = "") =>
		(await json(
			await expect(await get(`/v1/users${query}`), 200),
		)) as unknown as Page;
	const idsOf = ({ users }: Page) => users.map(({ id }) => id);

	await scenario("everybody-is-found-once", async () => {
		// The same address but for its case, which only SQL can write.
		const same = [
			"tie@x.invalid",
			"Tie@x.invalid",
			"TIE@x.invalid",
			"tIe@x.invalid",
			"tiE@x.invalid",
		];
		for (const [i, email] of same.entries())
			await owner`
				INSERT INTO "user"(id, name, email, "emailVerified") VALUES (${`tie-${"daceb"[i]}`}, 'Tied', ${email}, false)`;
		const all = (
			await owner`
				SELECT id FROM "user" WHERE "deletedAt" IS NULL ORDER BY lower(email) COLLATE "C", id COLLATE "C"`
		).map(({ id }) => id);
		assert.ok(all.length > 10);
		assert.deepEqual(idsOf(await list("?limit=100")), all);
		for (const limit of [1, 2, 3]) {
			const seen: unknown[] = [];
			let next: string | null = null;
			do {
				const page: Page = await list(
					`?limit=${limit}${next ? `&after=${next}` : ""}`,
				);
				assert.ok(page.users.length <= limit);
				seen.push(...idsOf(page));
				next = page.next;
				if (next)
					// An id, and never the address that it is sorted by.
					assert.equal(Buffer.from(next, "base64url").toString(), seen.at(-1));
			} while (next);
			assert.deepEqual(seen, all, `by ${limit}`);
		}
		assert.deepEqual(idsOf(await list("?q=TIE%40x")), [
			"tie-a",
			"tie-b",
			"tie-c",
			"tie-d",
			"tie-e",
		]);
		const [sam] =
			await owner`SELECT "createdAt" AS at FROM "user" WHERE id='sam'`;
		assert.deepEqual(await list("?q=sAm%40identity"), {
			users: [
				{
					id: "sam",
					name: "Sam",
					email: mail("sam"),
					email_verified: true,
					state: "active",
					created_at: sam.at.toISOString(),
				},
			],
			next: null,
		});
		// By the name alone, and nothing in it is a pattern.
		assert.deepEqual(idsOf(await list("?q=IDLE%20of")), ["idle"]);
		assert.deepEqual(idsOf(await list("?q=%25")), []);
		assert.deepEqual(idsOf(await list("?q=s_m")), []);
		assert.deepEqual(idsOf(await list("?q=")), idsOf(await list()));
		assert.deepEqual(idsOf(await list("?state=deactivated&q=of%20the")), [
			"early",
			"idle",
			"mate",
			"quick",
			"timed",
		]);
		assert.deepEqual(idsOf(await list("?state=deleted")), ["sole"]);
		assert.ok(!idsOf(await list("?state=active&limit=100")).includes("idle"));
		// In characters, as people count them.
		assert.deepEqual(
			idsOf(await list(`?q=${encodeURIComponent("\u{1f6a2}".repeat(100))}`)),
			[],
		);
		const cursor = (id: string) => Buffer.from(id).toString("base64url");
		for (const [query, error] of [
			[`?q=${"x".repeat(101)}`, "invalid_search"],
			["?q=a%00b", "invalid_search"],
			["?state=banned", "invalid_state"],
			["?limit=101", "invalid_limit"],
			["?after=!", "invalid_cursor"],
			[`?after=${cursor("nobody")}`, "invalid_cursor"],
			// Where a deleted person would be now is not where they were.
			[`?after=${cursor("sole")}`, "invalid_cursor"],
			["?email=x", "unknown_parameter"],
			["?q=a&q=b", "unknown_parameter"],
		])
			assert.equal(
				await why(await get(`/v1/users${query}`), 400),
				error,
				query,
			);
		await expect(
			await get(`/v1/users?state=deleted&after=${cursor("sole")}`),
			200,
		);
	});

	await scenario("one-person-with-all-their-orgs", async () => {
		await owner`UPDATE member SET role='engineer, crew,,engineer' WHERE "userId"='sam' AND "organizationId"='acme'`;
		const sam = await json(await expect(await get("/v1/users/sam"), 200));
		assert.deepEqual(sam.orgs, [
			{ id: "acme", name: "Acme", roles: ["crew", "engineer"] },
			{ id: "harbor", name: "Harbor", roles: ["crew"] },
		]);
		assert.deepEqual(Object.keys(sam), [
			"id",
			"name",
			"email",
			"email_verified",
			"state",
			"created_at",
			"orgs",
		]);
		assert.equal(await why(await get("/v1/users/nobody"), 404), "unknown_user");
		const idle = await (await get("/v1/users/idle")).text();
		assert.equal(JSON.parse(idle).state, "deactivated");
		// All of one moment: who asks, who it is, and where they are.
		const answer = await during(
			(tx) => tx`LOCK TABLE organization IN ACCESS EXCLUSIVE MODE`,
			() => get("/v1/users/sam"),
			() =>
				owner`UPDATE member SET role='later' WHERE "userId"='sam' AND "organizationId"='harbor'`,
		);
		assert.deepEqual(await json(answer), sam);
		await owner`UPDATE member SET role='crew' WHERE "userId"='sam' AND "organizationId"='harbor'`;
	});

	await scenario("an-orgs-admin-sees-their-org-and-no-more", async () => {
		const carol = await cookie("carol");
		const members = async (query: string) => {
			const answer = await expect(
				await get(`/v1/orgs/harbor/members${query}`, carol),
				200,
			);
			const text = await answer.text();
			return { text, members: JSON.parse(text).members };
		};
		const { text, members: found } = await members("?q=SAM%40");
		assert.equal(found.length, 1);
		const { since, ...sam } = found[0];
		assert.ok(since);
		assert.deepEqual(sam, {
			user: "sam",
			name: "Sam",
			email: mail("sam"),
			roles: ["crew"],
			banned: false,
			state: "active",
		});
		assert.ok(!/acme/i.test(text), "not that there is another one");
		const idle = await members("?q=idle");
		assert.deepEqual(
			idle.members.map((one: { user: string; state: string }) => [
				one.user,
				one.state,
			]),
			[["idle", "deactivated"]],
		);
		assert.ok(!idle.text.includes(REASON) && !idle.text.includes("platform"));
		// Somebody of another org is found by nobody here.
		assert.deepEqual((await members("?q=alice")).members, []);
		assert.equal(
			await why(
				await get(`/v1/orgs/harbor/members?q=${"x".repeat(101)}`, carol),
				400,
			),
			"invalid_search",
		);
		assert.equal(
			await why(await get("/v1/users?q=sam", carol), 403),
			"platform_owner_required",
		);
	});

	await scenario(
		"whoever-is-deleted-leaves-an-id",
		async () => {
			const DEVICE = "Gale's own laptop";
			const NAME = "Gale Farthing-Moss";
			handedOut.set(NAME, "name");
			await person("gale", await hashPassword(rootPassword));
			await owner`UPDATE "user" SET name=${NAME}, image='https://pictures.invalid/gale.png' WHERE id='gale'`;
			await org("beta");
			await join("gale", "harbor", "crew");
			await join("gale", "acme", "engineer,Some Typed Text");
			const held = await holding("gale");
			const tag = emailTag(SECRETS, mail("gale"));
			const file = (source: string, users: object[], members: object[]) =>
				new TextEncoder().encode(
					JSON.stringify({
						source,
						orgs: [{ ext: "h", link: "harbor", name: "Harbor" }],
						users,
						members,
					}),
				);
			// Something in every table that keeps anything of a person.
			await owner`
				INSERT INTO session(id, token, "userId", "expiresAt", "updatedAt", "userAgent", "ipAddress")
				VALUES ('gale-over', 'gale-over-token', 'gale', now() - interval '1 day', now(), ${DEVICE}, '192.0.2.9')`;
			await owner`UPDATE session SET "userAgent"=${DEVICE} WHERE "userId"='gale'`;
			await owner`
				INSERT INTO "oauthRefreshToken"(id, token, "clientId", "userId", "expiresAt", "createdAt", scopes)
				VALUES ('gale-renewal', 'gale-renewal-token', ${gateway.client_id}, 'gale', now() + interval '30 days', now(), '["openid"]')`;
			await owner`
				INSERT INTO "oauthAccessToken"(id, token, "clientId", "userId", "expiresAt", "createdAt", scopes)
				VALUES ('gale-access', 'gale-access-token', ${gateway.client_id}, 'gale', now() + interval '30 days', now(), '["openid"]')`;
			await owner`
				INSERT INTO "oauthConsent"(id, "clientId", "userId", scopes, "createdAt", "updatedAt")
				VALUES ('gale-yes', ${gateway.client_id}, 'gale', '["openid"]', now(), now())`;
			await owner`INSERT INTO auth_password_state(user_id, changed_at, upgraded_from) VALUES ('gale', now(), 'x') ON CONFLICT (user_id) DO UPDATE SET upgraded_from='x'`;
			await owner`INSERT INTO auth_password_token(token_hash, user_id, expires_at) VALUES ('page-of-gale', 'gale', now() + interval '1 day')`;
			await owner`
				INSERT INTO auth_signin_throttle VALUES (${`email:${tag}`}, '', 3, now(), 3, now()), ('user:gale', 'signed-in', 1, now(), 1, now())`;
			await owner`
				INSERT INTO invitation(id, "organizationId", email, role, status, "expiresAt", "inviterId") VALUES
					(${"a".repeat(64)}, 'beta', ${mail("gale")}, 'admin', 'pending', now() + interval '1 day', 'owner-user'),
					(${"b".repeat(64)}, 'harbor', 'friend-of-gale@identity.invalid', 'crew', 'pending', now() + interval '1 day', 'gale'),
					(${"c".repeat(64)}, 'harbor', 'another@identity.invalid', 'crew', 'pending', now() + interval '1 day', 'carol')`;
			await owner`
				INSERT INTO auth_import_link(source, kind, ext, local_id, made, written, run)
				VALUES ('old-place', 'user', 'g-1', 'gale', true, 'hash-of-a-hash', gen_random_uuid())`;
			// A code of somebody else's must stay.
			const others = await issueCode(kernel, await cookie("sam"));
			await stop("gale");
			assert.ok((await count("auth_audit_private", "user_id", "gale")) > 0);
			const [{ hash }] =
				await owner`SELECT password AS hash FROM account WHERE "userId"='gale'`;
			const traces = [
				NAME,
				mail("gale"),
				"friend-of-gale",
				hash,
				DEVICE,
				"192.0.2.9",
				"pictures.invalid",
				"hash-of-a-hash",
				tag,
			];
			const tables = (
				await owner`
					SELECT oid::regclass::text AS name FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY 1`
			).map(({ name }) => String(name));
			const holds = async (value: string) => {
				const found: string[] = [];
				for (const name of tables)
					if (
						await rows(
							owner`SELECT count(*)::int AS n FROM ${owner.unsafe(name)} t WHERE strpos(t::text, ${value}) > 0`,
						)
					)
						found.push(name);
				return found;
			};
			for (const value of traces)
				assert.ok((await holds(value)).length, `the check has put ${value}`);
			const keeps = await rows(
				owner`SELECT count(*)::int AS n FROM auth_audit WHERE subject='user:gale' OR actor='user:gale'`,
			);

			const from = await newest();
			assert.deepEqual(
				await json(await expect(await act("gale", "delete"), 200)),
				{ id: "gale", state: "deleted" },
			);
			const trail = await after(from);
			for (const value of traces)
				assert.deepEqual(await holds(value), [], `${value} is nowhere`);
			// Whoever adds a table with a person in it says here and in `erase` what
			// becomes of it.
			const refers = await owner`
				SELECT c.conrelid::regclass::text AS name, a.attname AS column FROM pg_constraint c
					JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
				WHERE c.contype='f' AND c.confrelid='"user"'::regclass ORDER BY 1, 2`;
			assert.deepEqual(
				refers.map(({ name, column }) => `${name}.${column}`),
				[
					'"oauthAccessToken".userId',
					'"oauthClient".userId',
					'"oauthConsent".userId',
					'"oauthRefreshToken".userId',
					"account.userId",
					"auth_audit_private.user_id",
					"auth_password_state.user_id",
					"auth_password_token.user_id",
					"invitation.inviterId",
					"member.userId",
					"session.userId",
				],
			);
			for (const { name, column } of refers)
				assert.equal(await count(name, `"${column}"`, "gale"), 0, name);
			for (const [table, column, id] of [
				["auth_app_session", "user_id", "gale"],
				["auth_signin_throttle", "subject", "user:gale"],
			])
				assert.equal(await count(table, column, id), 0, table);
			assert.equal(await count("invitation", "id", "c".repeat(64)), 1);
			await exchange(kernel, others);
			assert.equal(
				(await exchange(kernel, held.waiting, 400)).error,
				"invalid_grant",
				"nor is their code there",
			);

			const [kept] =
				await owner`SELECT to_jsonb(u) - 'createdAt' - 'updatedAt' - 'deletedAt' AS row, "deletedAt" AS at FROM "user" u WHERE id='gale'`;
			assert.ok(kept.at);
			assert.deepEqual(kept.row, {
				id: "gale",
				name: "Deleted user",
				email: "deleted:gale",
				emailVerified: false,
				image: null,
				role: null,
				banned: true,
				banReason: null,
				banExpires: null,
			});
			// The history is as it was, with one row more.
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_audit WHERE id <= ${from} AND (subject='user:gale' OR actor='user:gale')`,
				),
				keeps,
			);
			assert.deepEqual(trail, [
				row("user.delete", "gale", {
					orgs: [
						{ org: "acme", roles: ["engineer"], roles_unnamed: 1 },
						{ org: "harbor", roles: ["crew"] },
					],
				}),
			]);

			// For good, whoever asks.
			assert.equal(
				await why(await act("gale", "delete"), 409),
				"already_deleted",
			);
			assert.equal(
				await why(await act("gale", "reactivate"), 409),
				"user_deleted",
			);
			assert.equal(await why(await deactivate("gale"), 409), "user_deleted");
			assert.equal(
				await why(await act("gale", "temporary-password"), 409),
				"user_banned",
			);
			for (const sql of [owner, runtime])
				assert.equal(
					await sqlState(
						() => sql`UPDATE "user" SET name='Back again' WHERE id='gale'`,
					),
					"23001",
				);
			assert.equal((await json(await get("/v1/users/gale"))).state, "deleted");
			assert.deepEqual(idsOf(await list("?q=gale")), []);
			assert.deepEqual(idsOf(await list("?state=deleted")), ["gale", "sole"]);

			// No file brings them back, by whichever name, nor gives them anything.
			const gale = { name: NAME, email: mail("other"), email_verified: true };
			for (const [source, user, error] of [
				["old-place", { ...gale, ext: "g-1" }, "link_dangling"],
				// Whom no file made: they are known by their row alone.
				["new-place", { ...gale, ext: "s-1", link: "sole" }, "unknown_user"],
				["new-place", { ...gale, ext: "s-1", id: "sole" }, "id_taken"],
			] as [string, Record<string, unknown>, string][]) {
				const { errors } = await importFile(
					ownerSql,
					file(source, [user], [{ org: "h", user: user.ext, roles: ["crew"] }]),
					{ by: mail("owner"), apply: true },
				);
				assert.deepEqual(
					errors.map((one) => one.error),
					[error],
				);
			}

			// Their address is free: an account made for it is another person's.
			await expect(await enter("gale"), 401);
			const { link } = await json(
				await expect(
					await call("POST", "/v1/orgs/beta/invitations", {
						headers: as({ cookie: owner1 }),
						body: { email: mail("gale"), roles: ["owner"] },
					}),
					201,
				),
			);
			await expect(await accept(String(link), { name: "Gale Again" }), 200);
			const [{ id }] =
				await owner`SELECT id FROM "user" WHERE email=${mail("gale")}`;
			assert.notEqual(id, "gale");
			assert.deepEqual((await json(await get(`/v1/users/${id}`))).orgs, [
				{ id: "beta", name: "The beta", roles: ["owner"] },
			]);
			await cutOff({ ...held, waiting: await issueCodeOf("carol") });
		},
		40_000,
	);

	await scenario("of-two-who-delete-somebody-one-does", async () => {
		await person("once");
		await stop("once");
		const answers = await overlap("auth_audit", [
			() => act("once", "delete"),
			() => act("once", "delete"),
		]);
		assert.deepEqual(
			answers.map(({ status }) => status),
			[200, 409],
		);
	});

	await scenario("the-runtime-role-may-do-this-and-no-more", async () => {
		for (const statement of [
			`UPDATE "user" SET "banExpires" = now() WHERE false`,
			`UPDATE "user" SET role = 'admin' WHERE false`,
			`UPDATE "user" SET id = 'x' WHERE false`,
			`DELETE FROM "user" WHERE false`,
			"SELECT value FROM auth_audit_private",
			"SELECT written FROM auth_import_link",
			"DELETE FROM auth_import_link WHERE false",
			"UPDATE auth_import_link SET local_id = 'x' WHERE false",
		])
			assert.equal(
				await sqlState(() => runtime.unsafe(statement)),
				"42501",
				statement,
			);
	});

	await scenario(
		"no-start-without-what-holds-these-rules",
		async () => {
			const role = `"${roleName}"`;
			const cases: [string, string, RegExp][] = [
				[
					`GRANT UPDATE ("banExpires") ON "user" TO ${role}`,
					`REVOKE UPDATE ("banExpires") ON "user" FROM ${role}`,
					/wrong_rights: user\(banExpires\) UPDATE is held/,
				],
				[
					`GRANT DELETE ON "user" TO ${role}`,
					`REVOKE DELETE ON "user" FROM ${role}`,
					/wrong_rights: user DELETE is held/,
				],
			];
			for (const [table, name, weaker] of [
				['"user"', "user_final", 'IF OLD."deletedAt" IS NOT NULL AND false'],
				["session", "session_not_banned", "IF stopped AND false"],
			]) {
				const [made] = await owner`
					SELECT pg_get_triggerdef(oid) AS trigger, pg_get_functiondef(tgfoid) AS function FROM pg_trigger WHERE tgname=${name}`;
				const always = `ALTER TABLE ${table} ENABLE ALWAYS TRIGGER ${name}`;
				const other = String(made.function).replace(
					/IF (OLD\."deletedAt" IS NOT NULL|stopped)/,
					weaker,
				);
				assert.notEqual(other, made.function);
				cases.push(
					[
						`DROP TRIGGER ${name} ON ${table}`,
						`${made.trigger}; ${always}`,
						/stellarc-auth user privileges/,
					],
					[
						`ALTER TABLE ${table} DISABLE TRIGGER ${name}`,
						always,
						/stellarc-auth user privileges/,
					],
					[
						`ALTER TABLE ${table} ENABLE TRIGGER ${name}`,
						always,
						/stellarc-auth user privileges/,
					],
					[other, made.function, /stellarc-auth user privileges/],
				);
			}
			const [{ def }] =
				await owner`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='user_erased'`;
			cases.push([
				'ALTER TABLE "user" DROP CONSTRAINT user_erased',
				`ALTER TABLE "user" ADD CONSTRAINT user_erased ${def}`,
				/user_erased is missing on "user"/,
			]);
			for (const [change, undo, reason] of cases) {
				await owner.unsafe(change);
				await assert.rejects(build(), reason, change);
				await owner.unsafe(undo);
			}
			await (await build()).dispose();
		},
		30_000,
	);
});
