import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	auditFaults,
	build,
	type Client,
	call,
	check,
	claims,
	cookie,
	decision,
	during,
	expect,
	failures,
	grantAlice,
	json,
	machine,
	mint,
	overlap,
	owner,
	pass,
	queued,
	roleName,
	rows,
	runtime,
	scenario,
	signedIn,
	sqlState,
	start,
	userToken,
	why,
	withGateway,
	withKernel,
} from "./check-harness";

await check(async () => {
	const { apps, bootstrap } = await start();
	const { gateway } = await withGateway();
	await grantAlice(apps);
	const { kernel, read, appSettings } = await withKernel(bootstrap, apps);
	const post = (caller: string, path: string, body: unknown) =>
		call("POST", path, {
			headers: { authorization: `Bearer ${caller}` },
			body,
		});
	type Opened = {
		session: string;
		subject: string;
		expires_at: number;
		sign_out: string;
		instance: string;
	};
	const open = async (client: Client, bearer: string) =>
		(await (
			await expect(
				await post(await machine(client), "/v1/sessions", { token: bearer }),
				201,
			)
		).json()) as Opened;
	const by = async (client: Client, session: string, org = "harbor") =>
		post(await machine(client), "/v1/decisions/authorization", {
			session,
			org,
		});
	const end = async (client: Client, session: string) =>
		post(await machine(client), "/v1/sessions/end", { session });

	await scenario("app-sessions-are-off-until-turned-on", async () => {
		const bearer = await userToken(kernel, await cookie("sam"));
		const caller = await machine(kernel);
		const key = "k".repeat(43);
		for (const [path, body] of [
			["/v1/sessions", { token: bearer }],
			["/v1/decisions/authorization", { session: key, org: "harbor" }],
			["/v1/decisions/orgs", { session: key }],
		] as const)
			assert.equal(
				await why(await post(caller, path, body), 403),
				"app_sessions_off",
				path,
			);
		const [denied] = await owner`
			SELECT actor, detail FROM auth_audit WHERE kind='session.deny' ORDER BY id DESC LIMIT 1`;
		assert.equal(denied?.actor, `client:${kernel.client_id}`);
		assert.equal(denied?.detail?.reason, "app_sessions_off");
	});

	await appSettings("kernel");
	await scenario("an-app-session-opens-once-per-fresh-user-token", async () => {
		const browser = await cookie("sam");
		const bearer = await userToken(kernel, browser);
		const caller = await machine(kernel);
		const foreign = await userToken(gateway, browser);
		const past = Math.floor(Date.now() / 1000) - 1;
		for (const [label, token, status, reason] of [
			["expired", await mint(bearer, { exp: past }), 401, "invalid_token"],
			["no id", await mint(bearer, { jti: "" }), 401, "invalid_token"],
			["another app's", foreign, 401, "token_client_mismatch"],
			["machine", caller, 403, "user_token_required"],
			["none", undefined, 401, "invalid_token"],
			[
				"another person's session",
				await mint(bearer, { sub: "alice", jti: "swapped" }),
				403,
				"session_not_live",
			],
		] as const)
			assert.equal(
				await why(await post(caller, "/v1/sessions", { token }), status),
				reason,
				label,
			);
		assert.equal(
			await why(await post(bearer, "/v1/sessions", { token: bearer }), 401),
			"client_credentials_token_required",
		);
		const opened = await open(kernel, bearer);
		assert.match(opened.session, /^[A-Za-z0-9_-]{43}$/);
		assert.equal(opened.subject, "sam");
		assert.equal(opened.sign_out, "all");
		const { sid } = await claims(bearer);
		const [row] =
			await owner`SELECT "expiresAt" FROM session WHERE id=${String(sid)}`;
		assert.equal(
			opened.expires_at,
			Math.floor(new Date(row?.expiresAt).getTime() / 1000),
		);
		assert.equal(
			await why(await post(caller, "/v1/sessions", { token: bearer }), 401),
			"token_already_used",
		);
		// Only its hash is stored, and it is in no audit row.
		for (const stored of [
			await owner`SELECT * FROM auth_app_session`,
			await owner`SELECT * FROM auth_audit`,
		])
			assert.ok(!JSON.stringify(stored).includes(opened.session));
		// A banned person opens none.
		const again = await userToken(kernel, browser);
		await owner`UPDATE "user" SET banned=true WHERE id='sam'`;
		try {
			assert.equal(
				await why(await post(caller, "/v1/sessions", { token: again }), 403),
				"user_banned",
			);
		} finally {
			await owner`UPDATE "user" SET banned=false WHERE id='sam'`;
		}
	});

	await scenario(
		"a-session-key-answers-live-after-its-token-expired",
		async () => {
			const browser = await cookie("sam");
			const real = await userToken(kernel, browser);
			const exp = Math.floor(Date.now() / 1000) + 4;
			const bearer = await mint(real, { exp, jti: "short-lived" });
			const { session, expires_at, instance } = await open(kernel, bearer);
			await Bun.sleep(exp * 1000 - Date.now() + 50);
			const caller = await machine(kernel);
			await expect(await decision(caller, bearer, "harbor"), 401);
			const answer = await json(await expect(await by(kernel, session), 200));
			assert.deepEqual(answer, {
				subject: "sam",
				org: "harbor",
				permissions: [read],
				expires_at,
				instance,
			});
			// Every refusal the token path has, and the key's own.
			assert.equal(
				await why(
					await post(caller, "/v1/decisions/authorization", {
						session,
						token: real,
						org: "harbor",
					}),
					400,
				),
				"token_or_session",
			);
			assert.equal(
				await why(
					await post(caller, "/v1/decisions/authorization", {
						org: "harbor",
					}),
					401,
				),
				"invalid_token",
			);
			assert.equal(
				await why(await by(kernel, session, "a b"), 400),
				"invalid_org",
			);
			assert.equal(
				await why(await by(kernel, session, "platform-org"), 403),
				"not_a_member",
			);
			for (const [key, status, reason] of [
				["short", 401, "invalid_session"],
				["k".repeat(43), 403, "session_not_live"],
			] as const)
				assert.equal(await why(await by(kernel, key), status), reason);
			await appSettings("gateway");
			for (const r of [
				await by(gateway, session),
				await post(await machine(gateway), "/v1/decisions/orgs", { session }),
				await end(gateway, session),
			])
				assert.equal(await why(r, 403), "session_client_mismatch");
			// Policy, membership and bans count at the next call.
			await apps.setCeiling("owner-user", "harbor", { permissions: [] });
			assert.deepEqual((await json(await by(kernel, session))).permissions, []);
			await apps.setCeiling("owner-user", "harbor", { permissions: [read] });
			await owner`UPDATE "user" SET banned=true WHERE id='sam'`;
			try {
				assert.equal(await why(await by(kernel, session), 403), "user_banned");
				assert.equal(
					await why(await post(caller, "/v1/decisions/orgs", { session }), 403),
					"user_banned",
				);
			} finally {
				await owner`UPDATE "user" SET banned=false WHERE id='sam'`;
			}
			// Turned off, an app's keys stop at once.
			await appSettings("kernel", { app_sessions: false });
			assert.equal(
				await why(await by(kernel, session), 403),
				"app_sessions_off",
			);
			await appSettings("kernel");
			await expect(await by(kernel, session), 200);
			// The session row decides when it ends, not the key.
			const sid = String((await claims(real)).sid);
			await owner`UPDATE session SET "expiresAt"=${new Date(Date.now() - 1000)} WHERE id=${sid}`;
			assert.equal(
				await why(await by(kernel, session), 403),
				"session_not_live",
			);
		},
	);

	await scenario(
		"a-session-lists-only-orgs-with-a-permission-here",
		async () => {
			const { session, expires_at, instance } = await open(
				kernel,
				await userToken(kernel, await cookie("sam")),
			);
			const list = await post(await machine(kernel), "/v1/decisions/orgs", {
				session,
			});
			// Also a member of acme, but with nothing to do in this app there.
			assert.deepEqual(await json(await expect(list, 200)), {
				subject: "sam",
				name: "Sam",
				email: "sam@identity.invalid",
				orgs: [{ id: "harbor", name: "Harbor" }],
				expires_at,
				instance,
			});
			const kim = await open(
				kernel,
				await userToken(kernel, await cookie("kim")),
			);
			const none = await post(await machine(kernel), "/v1/decisions/orgs", {
				session: kim.session,
			});
			assert.deepEqual((await json(none)).orgs, []);
		},
	);

	await scenario("a-list-of-orgs-is-one-moment", async () => {
		const { session } = await open(
			kernel,
			await userToken(kernel, await cookie("sam")),
		);
		const caller = await machine(kernel);
		const [{ id: instance }] = await owner`SELECT id FROM auth_instance`;
		const other = `inst_${"0".repeat(32)}`;
		const told = async (answer: Response) => {
			const { orgs, instance } = await json(await expect(answer, 200));
			return { orgs, instance };
		};
		const ask = () => post(caller, "/v1/decisions/orgs", { session });
		try {
			// The last table it reads.
			const asked = await during(
				(tx) => tx`LOCK TABLE organization IN ACCESS EXCLUSIVE MODE`,
				ask,
				async (tx) => {
					await tx`UPDATE organization SET name='Port' WHERE id='harbor'`;
					await tx`UPDATE auth_instance SET id=${other}`;
				},
			);
			assert.deepEqual(await told(asked), {
				orgs: [{ id: "harbor", name: "Harbor" }],
				instance,
			});
			assert.deepEqual(await told(await ask()), {
				orgs: [{ id: "harbor", name: "Port" }],
				instance: other,
			});
		} finally {
			await owner`UPDATE auth_instance SET id=${instance}`;
			await owner`UPDATE organization SET name='Harbor' WHERE id='harbor'`;
		}
	});

	await scenario(
		"signing-out-ends-every-app-in-this-browser-only",
		async () => {
			const browser = await cookie("sam");
			const elsewhere = await cookie("sam");
			const mine = await open(kernel, await userToken(kernel, browser));
			const sibling = await open(gateway, await userToken(gateway, browser));
			const other = await open(kernel, await userToken(kernel, elsewhere));
			const bearer = await userToken(kernel, browser);
			// A banned person, and an app with app sessions off, can sign out.
			await owner`UPDATE "user" SET banned=true WHERE id='sam'`;
			await appSettings("kernel", { app_sessions: false });
			try {
				assert.deepEqual(
					await json(await expect(await end(kernel, mine.session), 200)),
					{ ended: "all" },
				);
			} finally {
				await owner`UPDATE "user" SET banned=false WHERE id='sam'`;
				await appSettings("kernel");
			}
			assert.equal(await signedIn(browser), false);
			for (const r of [
				await by(kernel, mine.session),
				await by(gateway, sibling.session),
			])
				assert.equal(await why(r, 403), "session_not_live");
			assert.equal(
				await why(await decision(await machine(kernel), bearer, "harbor"), 403),
				"session_not_live",
			);
			// A second try after a lost answer succeeds, and is not a second event.
			assert.deepEqual(await json(await end(kernel, mine.session)), {
				ended: "already",
			});
			assert.equal(
				await rows(owner`
				SELECT count(*)::int AS n FROM auth_audit
				WHERE kind='session.end' AND subject='user:sam'`),
				1,
			);
			assert.equal(
				await why(await end(kernel, "short"), 401),
				"invalid_session",
			);
			assert.equal(await signedIn(elsewhere), true, "another browser stays");
			await expect(await by(kernel, other.session), 200);
			// Two at once, as a retry beside a slow answer: one ends it.
			const caller = await machine(kernel);
			const signOut = () =>
				post(caller, "/v1/sessions/end", { session: other.session });
			const both = await overlap("auth_audit", [signOut, signOut]);
			assert.deepEqual(await Promise.all(both.map(json)), [
				{ ended: "all" },
				{ ended: "already" },
			]);
			assert.equal(await signedIn(elsewhere), false);
		},
	);

	await scenario(
		"this-app-only-leaves-the-session-and-other-apps",
		async () => {
			const browser = await cookie("sam");
			const before = await open(kernel, await userToken(kernel, browser));
			await appSettings("kernel", { sign_out: "app" });
			const token = await userToken(kernel, browser);
			const mine = await open(kernel, token);
			assert.equal(mine.sign_out, "app");
			const sibling = await open(gateway, await userToken(gateway, browser));
			assert.deepEqual(await json(await end(kernel, mine.session)), {
				ended: "app",
			});
			assert.equal(
				await why(await by(kernel, mine.session), 403),
				"session_not_live",
			);
			assert.deepEqual(await json(await end(kernel, mine.session)), {
				ended: "already",
			});
			assert.equal(await signedIn(browser), true);
			await expect(await by(gateway, sibling.session, "acme"), 200);
			// The token that opened it is still spent.
			assert.equal(
				await why(
					await post(await machine(kernel), "/v1/sessions", { token }),
					401,
				),
				"token_already_used",
			);
			// One opened before the change still ends everything.
			assert.deepEqual(await json(await end(kernel, before.session)), {
				ended: "all",
			});
			assert.equal(await signedIn(browser), false);
			await appSettings("kernel");
		},
	);

	await scenario(
		"the-eleventh-app-session-ends-the-whole-session",
		async () => {
			const browser = await cookie("sam");
			const real = await userToken(kernel, browser);
			const caller = await machine(kernel);
			const attempt = async (i: number) =>
				post(caller, "/v1/sessions", {
					token: await mint(real, { jti: `many-${i}` }),
				});
			const keys: string[] = [];
			for (let i = 0; i < 9; i++)
				keys.push(
					String((await json(await expect(await attempt(i), 201))).session),
				);
			// Two more, each sent once the one before waits for the
			// session's row, then let go together: they are counted one by
			// one, so one fits and the next is over.
			const sid = String((await claims(real)).sid);
			const late: Promise<Response>[] = [];
			await owner.begin(async (tx) => {
				// Lets a foreign key's own lock through, so only the
				// explicit one waits.
				await tx`SELECT 1 FROM session WHERE id=${sid} FOR NO KEY UPDATE`;
				for (const jti of [9, 10]) {
					late.push(attempt(jti));
					await queued(tx, late.length);
				}
			});
			const outcomes: string[] = [];
			for (const r of await Promise.all(late)) {
				const answer = await json(r);
				if (r.status === 201) keys.push(String(answer.session));
				outcomes.push(r.status === 201 ? "opened" : String(answer.error));
			}
			assert.deepEqual(outcomes.sort(), ["opened", "session_limit"]);
			const [limit] =
				await owner`SELECT subject, detail FROM auth_audit WHERE kind='session.limit' ORDER BY id DESC LIMIT 1`;
			assert.deepEqual(
				{ ...limit },
				{ subject: "user:sam", detail: { ended: "all" } },
			);
			assert.equal(
				await signedIn(browser),
				false,
				"a password is needed again",
			);
			// So "already ended" is true for every one of them.
			for (const key of keys)
				assert.deepEqual(await json(await end(kernel, key)), {
					ended: "already",
				});
		},
	);

	await scenario("an-app-only-app-cannot-end-the-whole-session", async () => {
		const browser = await cookie("sam");
		const real = await userToken(kernel, browser);
		const sibling = await open(gateway, await userToken(gateway, browser));
		await appSettings("kernel", { sign_out: "app" });
		try {
			const keys: string[] = [];
			for (let i = 0; i < 12; i++)
				keys.push(
					(await open(kernel, await mint(real, { jti: `app-only-${i}` })))
						.session,
				);
			// While the rows of these opens are as they were written.
			assert.deepEqual(await auditFaults(), []);
			// The two oldest are gone, and say so truthfully.
			for (const [i, key] of keys.entries())
				if (i < 2)
					assert.deepEqual(await json(await end(kernel, key)), {
						ended: "already",
					});
				else await expect(await by(kernel, key), 200);
			// Nor when its last droppable key is signed out at that moment.
			await owner`
				UPDATE auth_app_session SET sign_out='all'
				WHERE client_id=${kernel.client_id} AND key_hash <> ${createHash("sha256").update(keys[11]).digest("hex")}`;
			const caller = await machine(kernel);
			const token = await mint(real, { jti: "app-only-late" });
			const late: Promise<Response>[] = [];
			await owner.begin(async (tx) => {
				// Holds the sign-out between its delete and its commit.
				await tx`LOCK TABLE auth_audit IN SHARE MODE`;
				late.push(post(caller, "/v1/sessions/end", { session: keys[11] }));
				await queued(tx, 1);
				late.push(post(caller, "/v1/sessions", { token }));
				await queued(tx, 2);
			});
			const [ended, opened] = await Promise.all(late);
			assert.deepEqual(await json(ended), { ended: "app" });
			await expect(opened, 201);
			// Nor when all its keys are from before it was limited.
			await owner`UPDATE auth_app_session SET sign_out='all' WHERE client_id=${kernel.client_id}`;
			const over = await mint(real, { jti: "app-only-over" });
			assert.equal(
				await why(await post(caller, "/v1/sessions", { token: over }), 403),
				"session_limit",
			);
			await expect(await by(kernel, keys[10]), 200);
			assert.equal(await signedIn(browser), true);
			await expect(await by(gateway, sibling.session, "acme"), 200);
		} finally {
			await appSettings("kernel");
		}
	});

	await scenario("app-session-and-audit-commit-together", async () => {
		const bearer = await userToken(kernel, await cookie("sam"));
		const caller = await machine(kernel);
		const held = () =>
			rows(owner`SELECT count(*)::int AS n FROM auth_app_session`);
		const before = await held();
		await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
		try {
			await expect(await post(caller, "/v1/sessions", { token: bearer }), 503);
		} finally {
			await owner.unsafe(
				`GRANT INSERT (actor, kind, subject, detail) ON auth_audit TO "${roleName}"`,
			);
		}
		assert.equal(await held(), before);
		const { session } = await open(kernel, bearer);
		await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
		try {
			await expect(await end(kernel, session), 503);
		} finally {
			await owner.unsafe(
				`GRANT INSERT (actor, kind, subject, detail) ON auth_audit TO "${roleName}"`,
			);
		}
		await expect(await by(kernel, session), 200);
	});

	await scenario(
		"app-session-privileges-and-upgrade-are-checked-at-startup",
		async () => {
			for (const statement of [
				() => runtime`UPDATE auth_app_session SET sign_out='app'`,
				() => runtime`DELETE FROM auth_app_session_token`,
				() => runtime`DELETE FROM auth_settings`,
				() => runtime`UPDATE "oauthResource" SET disabled=true`,
			])
				assert.equal(await sqlState(statement), "42501");
			const refusesToStart = () =>
				assert.rejects(build(), /session privileges/);
			const role = `"${roleName}"`;
			for (const [weaken, restore] of [
				[
					`GRANT UPDATE (sign_out) ON auth_app_session TO ${role}`,
					`REVOKE UPDATE (sign_out) ON auth_app_session FROM ${role}`,
				],
				[
					`GRANT DELETE ON auth_app_session_token TO ${role}`,
					`REVOKE DELETE ON auth_app_session_token FROM ${role}`,
				],
				[
					`REVOKE UPDATE ON auth_settings FROM ${role}`,
					`GRANT UPDATE ON auth_settings TO ${role}`,
				],
				[
					`GRANT UPDATE (disabled) ON "oauthResource" TO ${role}`,
					`REVOKE UPDATE (disabled) ON "oauthResource" FROM ${role}`,
				],
				[
					`ALTER TABLE "oauthResource" ALTER COLUMN "accessTokenTtl" DROP NOT NULL`,
					`ALTER TABLE "oauthResource" ALTER COLUMN "accessTokenTtl" SET NOT NULL`,
				],
				[
					`ALTER TABLE "oauthResource" DROP CONSTRAINT auth_token_lifetime`,
					`ALTER TABLE "oauthResource" ADD CONSTRAINT auth_token_lifetime CHECK ("accessTokenTtl" BETWEEN 60 AND 3600)`,
				],
				[
					"ALTER TABLE auth_app_session_token DROP CONSTRAINT auth_app_session_token_session_id_fkey",
					"ALTER TABLE auth_app_session_token ADD CONSTRAINT auth_app_session_token_session_id_fkey FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE",
				],
			] as const) {
				await owner.unsafe(weaken);
				try {
					await assert.rejects(
						build(),
						weaken.startsWith("ALTER")
							? /session privileges/
							: /wrong_rights: (auth_(app_session|settings)|oauthResource)/,
						weaken,
					);
				} finally {
					await owner.unsafe(restore);
				}
			}
			await owner`ALTER TABLE auth_app_session DROP CONSTRAINT auth_app_session_session_id_fkey`;
			try {
				await refusesToStart();
				// Nor with a link that would not end them together.
				await owner`ALTER TABLE auth_app_session ADD CONSTRAINT loose FOREIGN KEY (session_id) REFERENCES session(id)`;
				await refusesToStart();
			} finally {
				await owner`ALTER TABLE auth_app_session DROP CONSTRAINT IF EXISTS loose`;
				await owner`ALTER TABLE auth_app_session ADD CONSTRAINT auth_app_session_session_id_fkey FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE`;
			}
		},
	);
	assert.deepEqual(failures, [], "app session cases");
	pass("app-sessions-settings-and-host-cookie");
});
