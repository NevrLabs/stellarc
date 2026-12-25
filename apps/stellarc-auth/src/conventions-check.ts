import assert from "node:assert/strict";
import type { Refused } from "./area";
import {
	as,
	call,
	check,
	cookie,
	during,
	expect,
	json,
	manifest,
	owner,
	rows,
	scenario,
	start,
	why,
	withGateway,
} from "./check-harness";

// `routes-check.ts` proves for every route that the rules are kept. This is what
// they are.
await check(async () => {
	const { apps } = await start();
	const session = await cookie("owner-user");
	const add = (app: string) =>
		apps.provisionApp("owner-user", { app, audience: `https://${app}.test` });
	const read = (path: string) =>
		call("GET", path, { headers: { cookie: session } });
	type Page = { apps: { app: string }[]; next: string | null };
	const list = async (query = "") => {
		const answer = await expect(await read(`/v1/apps${query}`), 200);
		const { apps, next } = (await answer.json()) as Page;
		return { names: apps.map(({ app }) => app), next };
	};
	/** Every page of one app, from the first or from a cursor. */
	const walk = async (from: string | null = null) => {
		const seen: string[] = [];
		let next = from;
		do {
			const page = await list(`?limit=1${next ? `&after=${next}` : ""}`);
			assert.ok(page.names.length <= 1 && seen.length < 50, "one at a time");
			seen.push(...page.names);
			next = page.next;
		} while (next);
		return seen;
	};
	const cursor = (key: string) => Buffer.from(key).toString("base64url");

	await scenario("a-list-gives-each-row-once-and-then-ends", async () => {
		assert.deepEqual(await list(), { names: [], next: null });
		for (const app of ["mid", "zed", "bay"]) await add(app);
		assert.deepEqual(await walk(), ["bay", "mid", "zed"]);
		// As many as there are: there is nothing after them.
		assert.equal((await list("?limit=3")).next, null);
		assert.deepEqual(await list("?limit=2"), {
			names: ["bay", "mid"],
			next: cursor("mid"),
		});
		// One that comes before the cursor moves nothing that comes after it.
		const first = await list("?limit=1");
		await add("ant");
		assert.deepEqual(await walk(first.next), ["mid", "zed"]);
	});

	await scenario("a-list-goes-on-in-the-order-it-is-sorted-in", async () => {
		const names = ["a", "a-1", "a-b", "a-b-c", "a1", "a10", "a2", "ab", "abc"];
		for (const app of names) await add(app);
		const byName = [...names, "ant", "bay", "mid", "zed"].sort();
		assert.deepEqual(await walk(), byName);
		// A database that was made with another language: it looks past the hyphen.
		await owner`CREATE COLLATION past_hyphens (provider = icu, locale = 'en-u-ka-shifted')`;
		await owner`ALTER TABLE auth_app ALTER COLUMN app TYPE text COLLATE past_hyphens`;
		try {
			const [{ sorted }] = await owner`
				SELECT array_agg(app ORDER BY app) AS sorted FROM auth_app`;
			assert.notDeepEqual(sorted, byName, "another order");
			assert.deepEqual(await walk(), sorted);
		} finally {
			await owner`ALTER TABLE auth_app ALTER COLUMN app TYPE text COLLATE "default"`;
			await owner`DROP COLLATION past_hyphens`;
		}
	});

	await scenario("a-page-has-50-rows-or-up-to-100", async () => {
		const [{ n }] = await owner`SELECT count(*)::int AS n FROM auth_app`;
		for (let i = n; i < 101; i++) await add(`more-${i}`);
		const usual = await list();
		assert.equal(usual.names.length, 50);
		assert.equal(usual.next, cursor(usual.names[49]));
		const most = await list("?limit=100");
		assert.equal(most.names.length, 100);
		const rest = await list(`?limit=100&after=${most.next}`);
		assert.equal(rest.names.length, 1);
		assert.equal(rest.next, null);
	});

	await scenario("a-query-is-exactly-right-or-refused", async () => {
		const audited = () =>
			rows(owner`SELECT count(*)::int AS n FROM auth_audit`);
		const before = await audited();
		const refused = async (query: string) =>
			json(await expect(await read(`/v1/apps?${query}`), 400));
		for (const limit of [
			"0",
			"101",
			"1000",
			"-1",
			"x",
			"1e1",
			"%205",
			"5%20",
			"+5",
			"%2B5",
			"05",
			"5.0",
			"0x5",
			"5%0A",
			"%D9%A5",
			"",
		])
			assert.deepEqual(
				await refused(`limit=${limit}`),
				{ error: "invalid_limit", max: 100 },
				limit,
			);
		for (const after of [
			"",
			"!",
			"mid",
			// Not as this issuer writes it: padded, with bits left over, with more.
			"YQ==",
			"YR",
			"YQ!",
			// Not text, and text that PostgreSQL would fail on.
			"gA",
			cursor("\0"),
			cursor("a\nb"),
			cursor("a".repeat(513)),
		])
			assert.deepEqual(
				await refused(`after=${after}`),
				{ error: "invalid_cursor" },
				after,
			);
		// One that somebody made up says where to go on, and no more.
		assert.deepEqual(await list(`?after=${cursor("zzz")}`), {
			names: [],
			next: null,
		});
		for (const [query, parameter] of [
			["q=x", "q"],
			["Limit=1", "Limit"],
			["limit=1&limit=1", "limit"],
			["limit=1&after=YQ&after=YQ", "after"],
			["__proto__=1", "__proto__"],
			["=1", ""],
			["%22%3Cb%3E%0A=1", '"<b>\n'],
			[`${"n".repeat(64)}=1`, "n".repeat(64)],
			[`${"n".repeat(65)}=1`, undefined],
		] as const)
			assert.deepEqual(
				await refused(query),
				{
					error: "unknown_parameter",
					...(parameter === undefined ? {} : { parameter }),
				},
				query,
			);
		assert.equal(await audited(), before, "none of it is recorded");
	});

	await scenario("a-body-has-known-fields-only", async () => {
		const send = async (body: string) => {
			const answer = await call("POST", "/v1/apps", {
				headers: as({ cookie: session, "content-type": "application/json" }),
				body,
			});
			return (await expect(answer, 400)).text();
		};
		for (const [body, answer] of [
			['{"app":"x","Audience":"y"}', { field: "Audience" }],
			['{"__proto__":1}', { field: "__proto__" }],
			['{"constructor":1}', { field: "constructor" }],
			['{"\\u0000\\"<b>":1}', { field: '\0"<b>' }],
			[`{"${"n".repeat(65)}":1}`, {}],
		] as const)
			assert.equal(
				await send(body),
				JSON.stringify({ error: "unknown_field", ...answer }),
			);
	});

	await scenario("role-grants-ask-for-authority-first-too", async () => {
		// They have no route yet, so no other check comes by here.
		const reason = (actor: string, org: string, role: string, list: unknown) =>
			apps.setRoleGrants(actor, org, role, list).then(
				() => "done",
				(e: Refused) => e.reason,
			);
		const denied = "platform_owner_required";
		assert.equal(await reason("bob", "acme", "Bad Role", []), denied);
		assert.equal(await reason("bob", "acme", "crew", "x"), denied);
		assert.equal(await reason("bob", "nowhere", "crew", []), denied);
		const by = "owner-user";
		assert.equal(await reason(by, "nowhere", "Bad Role", []), "invalid_role");
		assert.equal(
			await reason(by, "nowhere", "crew", "x"),
			"invalid_permissions",
		);
		assert.equal(await reason(by, "nowhere", "crew", []), "unknown_org");
	});

	for (const [table, path, change] of [
		["auth_app", "/v1/apps?limit=1", "UPDATE auth_app SET version = 99"],
		[
			"auth_settings",
			"/v1/settings",
			"UPDATE auth_settings SET session_seconds = 999",
		],
	] as const)
		await scenario(
			`a-demoted-owner-sees-nothing-newer-in-${table}`,
			async () => {
				const before = await (await read(path)).text();
				try {
					// It knows that they are the owner when it waits here.
					const answer = await during(
						(tx) => tx`LOCK TABLE ${tx(table)} IN ACCESS EXCLUSIVE MODE`,
						() => read(path),
						async (tx) => {
							await tx`UPDATE member SET role='member' WHERE "userId"='owner-user'`;
							await tx.unsafe(change);
						},
					);
					assert.equal(await (await expect(answer, 200)).text(), before);
					assert.equal(
						await why(await read(path), 403),
						"platform_owner_required",
					);
				} finally {
					await owner`UPDATE member SET role='owner' WHERE "userId"='owner-user'`;
				}
				assert.notEqual(await (await read(path)).text(), before, "it changed");
			},
		);

	await scenario("an-app-is-known-before-its-body-is-looked-at", async () => {
		const { gatewayToken } = await withGateway();
		const bad = { no_such_field: 1 };
		assert.equal(
			await why(await manifest(gatewayToken, "console", bad, "*"), 403),
			"app_client_mismatch",
		);
		assert.equal(
			await why(await manifest(gatewayToken, "gateway", bad, "*"), 400),
			"unknown_field",
		);
	});
});
