import assert from "node:assert/strict";
import {
	as,
	authorize,
	call,
	check,
	claims,
	code,
	cookie,
	exchange,
	expect,
	json,
	live,
	machine,
	overlap,
	owner,
	queued,
	rootPassword,
	scenario,
	signedIn,
	signIn,
	sqlState,
	start,
	userToken,
	who,
	why,
	withGateway,
	withKernel,
} from "./check-harness";

await check(async () => {
	const { bootstrap } = await start();
	const { gateway } = await withGateway();
	const { owner1, kernel, patch, appSettings } = await withKernel(bootstrap);

	await scenario("settings-are-the-platform-owners-and-in-range", async () => {
		const good = {
			session_seconds: 28_800,
			stay_signed_in_seconds: null,
			signin_max_failures: 10,
			signin_window_seconds: 900,
			signin_max_streak: 100,
			signin_lock_seconds: 86_400,
			password_min_length: 15,
			password_breach_check: true,
			temporary_password_seconds: 259_200,
		};
		const app = {
			app_sessions: true,
			sign_out: "all",
			access_token_seconds: 300,
		};
		const sam = await cookie("sam");
		for (const [path, body] of [
			["/v1/settings", good],
			["/v1/apps/kernel/settings", app],
		] as const) {
			assert.equal(
				await why(await patch(path, body, as({ cookie: sam })), 403),
				"platform_owner_required",
			);
			assert.equal(
				await why(await patch(path, body, { cookie: owner1 }), 403),
				"origin_denied",
			);
			assert.equal(
				await why(await patch(path, body, as({})), 401),
				"sign_in_required",
			);
		}
		const reading = (session: string) =>
			call("GET", "/v1/settings", { headers: { cookie: session } });
		assert.equal(await why(await reading(sam), 403), "platform_owner_required");
		assert.deepEqual(
			await json(await expect(await reading(owner1), 200)),
			good,
		);
		for (const change of [
			{ session_seconds: 299 },
			{ session_seconds: 2_592_001 },
			{ session_seconds: 600.5 },
			{ session_seconds: "600" },
			{ session_seconds: null },
			{ stay_signed_in_seconds: 28_799 },
			{ stay_signed_in_seconds: 7_776_001 },
			...(
				[
					["signin_max_failures", 3, 100],
					["signin_window_seconds", 60, 86_400],
					["signin_max_streak", 10, 100],
					["signin_lock_seconds", 900, 604_800],
					["password_min_length", 12, 64],
					["temporary_password_seconds", 600, 604_800],
				] as const
			).flatMap(([field, min, max]) => [
				{ [field]: min - 1 },
				{ [field]: max + 1 },
				{ [field]: null },
			]),
			{ password_breach_check: 0 },
			{ password_breach_check: null },
		])
			assert.equal(
				await why(await patch("/v1/settings", { ...good, ...change }), 400),
				"invalid_settings",
				JSON.stringify(change),
			);
		for (const change of [
			{ app_sessions: "true" },
			{ app_sessions: null },
			{ sign_out: "none" },
			{ access_token_seconds: 59 },
			{ access_token_seconds: 3601 },
			{ access_token_seconds: null },
		])
			assert.equal(
				await why(
					await patch("/v1/apps/kernel/settings", { ...app, ...change }),
					400,
				),
				"invalid_settings",
				JSON.stringify(change),
			);
		for (const [path, body] of [
			["/v1/settings", { ...good, session_minutes: 5 }],
			["/v1/apps/kernel/settings", { ...app, audience: "https://o.test" }],
		] as const)
			assert.equal(await why(await patch(path, body), 400), "unknown_field");
		assert.equal(
			await why(await patch("/v1/apps/nobody/settings", app), 404),
			"unknown_app",
		);
		// What is wrong with the input comes before what is not there.
		assert.equal(
			await why(
				await patch("/v1/apps/nobody/settings", { sign_out: "none" }),
				400,
			),
			"invalid_settings",
		);
		// Not even told what is wrong with it, and recorded.
		assert.equal(
			await why(
				await patch("/v1/settings", { x: 1 }, as({ cookie: sam })),
				403,
			),
			"platform_owner_required",
		);
		// Only what is given changes: two owners' forms do not undo
		// each other.
		for (const change of [
			{ app_sessions: true },
			{ access_token_seconds: 600 },
			{ access_token_seconds: 300 },
		])
			await expect(await patch("/v1/apps/kernel/settings", change), 200);
		// Also when they save at the same moment.
		const late: Promise<Response>[] = [];
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM auth_app WHERE app='kernel' FOR UPDATE`;
			late.push(patch("/v1/apps/kernel/settings", { sign_out: "all" }));
			await queued(tx, 1);
			await tx`UPDATE "oauthResource" SET "accessTokenTtl"=900 WHERE identifier='https://kernel.test'`;
		});
		assert.equal(
			(await json(await expect(await late[0], 200))).access_token_seconds,
			900,
		);
		await appSettings("kernel");
		const audited = await owner`
				SELECT actor, subject, detail FROM auth_audit WHERE kind='app.settings' ORDER BY id`;
		assert.deepEqual(
			{ ...audited[1] },
			{
				actor: "user:owner-user",
				subject: "app:kernel",
				detail: { ...app, access_token_seconds: 600, previous: app },
			},
		);
		const listed = (await json(
			await call("GET", "/v1/apps", { headers: { cookie: owner1 } }),
		)) as { apps?: Record<string, unknown>[] };
		const row = listed.apps?.find((entry) => entry.app === "kernel");
		assert.equal(row?.app_sessions, true);
		assert.equal(row?.access_token_seconds, 300);
	});

	await scenario("two-settings-changed-at-once-are-both-kept", async () => {
		const { apps } = live();
		const before = await apps.settings();
		const change = (what: Record<string, unknown>) => async () =>
			apps.setSettings(await who("owner-user"), what);
		await overlap("auth_audit", [
			change({ session_seconds: 600 }),
			change({ stay_signed_in_seconds: 86_400 }),
		]);
		assert.deepEqual(await apps.settings(), {
			...before,
			session_seconds: 600,
			stay_signed_in_seconds: 86_400,
		});
		await change(before)();
	});

	await scenario("sign-in-length-and-stay-signed-in-are-settings", async () => {
		const attempt = async (extra: Record<string, string> = {}) => {
			const start = await authorize(gateway, "");
			const query = start.target.search.slice(1);
			const page = await (await call("GET", `/v1/sign-in?${query}`)).text();
			await owner`DELETE FROM session WHERE "userId"='kim'`;
			const r = await expect(
				await signIn({
					email: "kim@identity.invalid",
					password: rootPassword,
					oauth_query: query,
					...extra,
				}),
				303,
			);
			const set = r.headers
				.getSetCookie()
				.find((c) => c.includes("session_token="));
			const [row] = await owner`
				SELECT round(extract(epoch FROM "expiresAt" - "createdAt"))::int AS n FROM session WHERE "userId"='kim'`;
			return {
				box: /name="stay"[^\n]*/.exec(page)?.[0] ?? "",
				cookie: Number(/; Max-Age=(\d+)/i.exec(set ?? "")?.[1]),
				row: Number(row?.n),
			};
		};
		// Off: no box, and asking for it anyway changes nothing.
		assert.deepEqual(await attempt({ stay: "1" }), {
			box: "",
			cookie: 28_800,
			row: 28_800,
		});
		const earlier = await cookie("sam");
		const ends = async () =>
			(
				await owner`SELECT max("expiresAt") AS at FROM session WHERE "userId"='sam'`
			)[0]?.at;
		const unchanged = await ends();
		try {
			await expect(
				await patch("/v1/settings", {
					session_seconds: 600,
					stay_signed_in_seconds: 2_592_000,
				}),
				200,
			);
			const [changed] =
				await owner`SELECT actor, detail FROM auth_audit WHERE kind='platform.settings' ORDER BY id DESC LIMIT 1`;
			const now = await live().apps.settings();
			assert.deepEqual(
				{ ...changed },
				{
					actor: "user:owner-user",
					detail: {
						...now,
						previous: {
							...now,
							session_seconds: 28_800,
							stay_signed_in_seconds: null,
						},
					},
				},
			);
			const plain = await attempt();
			assert.match(plain.box, /Stay signed in for 30 days/);
			assert.deepEqual([plain.cookie, plain.row], [600, 600]);
			const stay = await attempt({ stay: "1" });
			assert.deepEqual([stay.cookie, stay.row], [2_592_000, 2_592_000]);
			// At the same moment, each gets the length it asked for.
			const query = (await authorize(gateway, "")).target.search.slice(1);
			const together = await Promise.all(
				["", "1", ""].map(async (stay) => {
					const r = await signIn({
						email: "kim@identity.invalid",
						password: rootPassword,
						oauth_query: query,
						stay,
					});
					const set = (await expect(r, 303)).headers.getSetCookie();
					return Number(/; Max-Age=(\d+)/i.exec(set.join())?.[1]);
				}),
			);
			assert.deepEqual(together, [600, 2_592_000, 600]);
			assert.deepEqual(await ends(), unchanged, "no existing sign-in changes");
			assert.equal(await signedIn(earlier), true);
		} finally {
			await patch("/v1/settings", {
				session_seconds: 28_800,
				stay_signed_in_seconds: null,
			});
		}
	});

	await scenario("an-apps-token-lifetime-is-its-own", async () => {
		const lasts = async (bearer: string) => {
			const { exp, iat } = await claims(bearer);
			return Number(exp) - Number(iat);
		};
		const browser = await cookie("sam");
		await appSettings("kernel", { access_token_seconds: 1800 });
		try {
			const t = await exchange(kernel, await code(kernel, browser));
			assert.equal(await lasts(String(t.access_token)), 1800);
			assert.equal(await lasts(String(t.id_token)), 300);
			assert.equal(await lasts(await machine(kernel)), 300, "its own token");
			assert.equal(await lasts(await userToken(gateway, browser)), 300);
		} finally {
			await appSettings("kernel");
		}
		assert.equal(await lasts(await userToken(kernel, browser)), 300);
		// No audience is ever without one: the provider's hour would apply.
		assert.equal(
			await sqlState(
				() => owner`UPDATE "oauthResource" SET "accessTokenTtl"=NULL`,
			),
			"23502",
		);
	});
});
