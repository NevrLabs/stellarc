import assert from "node:assert/strict";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import { issuerTokens } from "../../../packages/core-auth/src/issuer-tokens";
import { ORG } from "./area";
import {
	as,
	askInstead,
	type Client,
	call,
	check,
	cookie,
	denials,
	env,
	expect,
	fixture,
	json,
	live,
	machine,
	origin,
	owner,
	rows,
	scenario,
	setCeiling,
	start,
	userToken,
	who,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import { stellarcAuthApp } from "./main";

const PATH = "/v1/decisions/principals";
const PICTURE = "https://pictures.invalid/dana.png?size=96&v=2";
const ODD = `Zoë "Zo" O'Neil <b>\\ & 李 👩‍🚀 %_`;
type One = { id: string; name: string; image: string | null; active: boolean };

await check(async () => {
	const { apps, bootstrap } = await start();
	const { gateway } = await withGateway();
	const { owner1, kernel, appSettings } = await withKernel(bootstrap);
	await appSettings("kernel");
	const person = (id: string, name: string, image: string | null = null) =>
		owner`
			INSERT INTO "user"(id, name, email, "emailVerified", image, "createdAt", "updatedAt")
			VALUES (${id}, ${name}, ${`${id}@mail.invalid`}, true, ${image}, now(), now())`;
	const org = (id: string, slug = id) =>
		owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES (${id}, ${`The ${id}`}, ${slug}, now())`;
	const join = (user: string, org: string) =>
		owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			VALUES (${`m-${user}-${org}`}, ${org}, ${user}, 'crew', now())`;
	const leave = (user: string, org: string) =>
		owner`DELETE FROM member WHERE "organizationId"=${org} AND "userId"=${user}`;
	const manage = async (path: string, body?: unknown) =>
		expect(
			await call("POST", path, { headers: as({ cookie: owner1 }), body }),
			200,
		);
	const agent = async (org: string, name: string) =>
		(await apps.createAgent(await who("owner-user"), org, { name })).id;

	// harbor has sam, dana with a picture, zoe with a name of all sorts, stopped who is
	// deactivated, and an agent that is on and one that is off.
	await person("dana", "Dana", PICTURE);
	await person("zoe", ODD);
	await person("stopped", "Stopped Person");
	await person("gone", "Gone Person");
	await person("elsewhere", "Else Where");
	for (const user of ["dana", "zoe", "stopped", "gone"])
		await join(user, "harbor");
	await join("elsewhere", "acme");
	const bot = await agent("harbor", "build-bot");
	const offBot = await agent("harbor", "old-bot");
	const otherBot = await agent("acme", "acme-bot");
	await manage(`/v1/orgs/harbor/agents/${offBot}/disable`);
	for (const user of ["stopped", "gone"])
		await manage(`/v1/users/${user}/deactivate`, { reason: "left the firm" });
	await manage("/v1/users/gone/delete");

	const one = (id: string, name: string, more: Partial<One> = {}): One => ({
		id,
		name,
		image: null,
		active: true,
		...more,
	});
	const HARBOR = [
		...[
			one(`agent:${bot}`, "build-bot"),
			one(`agent:${offBot}`, "old-bot", { active: false }),
		].sort((a, b) => (a.id < b.id ? -1 : 1)),
		one("user:dana", "Dana", { image: PICTURE }),
		one("user:sam", "Sam"),
		one("user:stopped", "Stopped Person", { active: false }),
		one("user:zoe", ODD),
	];

	const post = async (client: Client, path: string, body: unknown) =>
		call("POST", path, {
			headers: { authorization: `Bearer ${await machine(client)}` },
			body,
		});
	const open = async (user: string) => {
		const token = await userToken(kernel, await cookie(user));
		const { session } = await json(
			await expect(await post(kernel, "/v1/sessions", { token }), 201),
		);
		return String(session);
	};
	const session = await open("sam");
	const ask = (more: object, org = "harbor", by: object = { session }) =>
		post(kernel, PATH, { ...by, org, ...more });
	const answer = async (more: object, org?: string, by?: object) =>
		(await json(await expect(await ask(more, org, by), 200))) as {
			principals: One[];
			next: string | null;
		};
	const [{ id: instance }] = await owner`SELECT id FROM auth_instance`;

	await scenario("names-for-ids-and-nothing-else", async () => {
		const got = await answer({
			// Twice, in no order, and with what is not there.
			ids: [
				"user:zoe",
				...HARBOR.map(({ id }) => id),
				"user:zoe",
				"user:gone",
				"user:elsewhere",
				"user:nobody",
				`agent:${otherBot}`,
				`user:${bot}`,
				"agent:sam",
				"service:sam",
				"client:sam",
				"system:owner-command",
			],
		});
		const { expires_at, ...rest } = got as unknown as Record<string, unknown>;
		assert.ok(Number(expires_at) > Date.now() / 1000);
		assert.deepEqual(rest, {
			subject: "sam",
			org: "harbor",
			principals: HARBOR,
			next: null,
			instance,
		});
		assert.ok(!JSON.stringify(got).includes("@"), "no address");
		// By the token too, with which people's tools come.
		const token = await userToken(kernel, await cookie("sam"));
		assert.deepEqual(
			(await answer({ ids: ["user:dana"] }, "harbor", { token })).principals,
			[HARBOR[2]],
		);
	});

	await scenario("whoever-is-not-here-might-as-well-not-exist", async () => {
		const said = async (id: string) => {
			const { expires_at, ...rest } = await json(await ask({ ids: [id] }));
			return rest;
		};
		const nobody = await said("user:nobody");
		assert.deepEqual(nobody.principals, []);
		for (const id of [
			"user:elsewhere",
			"user:gone",
			`agent:${otherBot}`,
			`agent:agent_${"0".repeat(32)}`,
		])
			assert.deepEqual(await said(id), nobody, id);
		// A deletion takes the membership too. One that SQL left behind shows nobody.
		await join("gone", "harbor");
		try {
			assert.deepEqual(await said("user:gone"), nobody);
			assert.deepEqual((await answer({})).principals, HARBOR);
		} finally {
			await leave("gone", "harbor");
		}
	});

	await scenario(
		"an-address-is-no-name-and-only-one-is-a-picture",
		async () => {
			// The first owner's name is their address, and a file can bring such a one.
			await org("names");
			await join("sam", "names");
			const picture = (length: number) =>
				"https://a.invalid/".padEnd(length, "x");
			const people: [string, string | null, string, string | null][] = [
				["root@identity.invalid", null, "root", null],
				["Dana@Localhost", null, "Dana", null],
				["Dana (dana@mail.invalid) <d@x@y>", null, "Dana (dana) <d>", null],
				["R @ y @home", null, "R @ y @home", null],
				// Longer than a name may be: only SQL writes one.
				["n".repeat(80), null, "n".repeat(64), null],
				// Cut between letters, not within one.
				["𝕏".repeat(80), null, "𝕏".repeat(64), null],
				[`${"x".repeat(300)}@mail.invalid`, null, "x".repeat(64), null],
				["Longest", picture(256), "Longest", picture(256)],
				["Longer", picture(257), "Longer", null],
				["Script", "javascript:alert(1)", "Script", null],
				["Data", "data:image/png;base64,AAAA", "Data", null],
				["Plain", "http://a.invalid/x.png", "Plain", null],
				["Broken", "https://a.invalid/x.png\n", "Broken", null],
				["Quoted", 'https://a.invalid/"x', "Quoted", null],
				["Fine", "https://a.invalid/x.png", "Fine", "https://a.invalid/x.png"],
			];
			for (const [i, [name, image]] of people.entries()) {
				await person(`n${10 + i}`, name, image);
				await join(`n${10 + i}`, "names");
			}
			// What SQL can write and no ref can say is left out, and spoils nothing.
			const longest = "z".repeat(64);
			for (const id of ["n.dot", "n\n", "né", `${longest}z`, longest]) {
				assert.equal(ORG.test(id), id === longest);
				await person(id, "Odd");
				await join(id, "names");
			}
			const { principals } = await answer({}, "names");
			assert.deepEqual(principals, [
				...people.map(([, , name, image], i) =>
					one(`user:n${10 + i}`, name, { image }),
				),
				one("user:sam", "Sam"),
				one(`user:${longest}`, "Odd"),
			]);
			// Only SQL writes such a name. It took seconds, for everybody.
			await owner`UPDATE "user" SET name=repeat('a', 60000) WHERE id=${longest}`;
			const began = performance.now();
			const [long] = (await answer({ ids: [`user:${longest}`] }, "names"))
				.principals;
			assert.equal(long.name, "a".repeat(64));
			assert.ok(performance.now() - began < 1000, "at once");
		},
	);

	await scenario("everybody-page-by-page", async () => {
		assert.deepEqual((await answer({})).principals, HARBOR);
		for (const limit of [1, 2, HARBOR.length - 1, HARBOR.length]) {
			const seen: One[] = [];
			let after: string | null | undefined;
			let pages = 0;
			do {
				const page: Awaited<ReturnType<typeof answer>> = await answer({
					limit,
					...(after ? { after } : {}),
				});
				assert.ok(page.principals.length <= limit);
				seen.push(...page.principals);
				after = page.next;
				pages++;
			} while (after);
			assert.deepEqual(seen, HARBOR, `${limit} a page`);
			assert.equal(pages, Math.ceil(HARBOR.length / limit));
		}
		// Without a limit, 50; and a hundred with the longest of all fit an app's 64 KiB.
		await org("fleet");
		await join("sam", "fleet");
		await owner`
			INSERT INTO "user"(id, name, email, "emailVerified", image, "createdAt", "updatedAt")
			SELECT lpad(n::text, 64, 'f'), repeat('𝕏', 64), 'f' || n || '@mail.invalid', true,
				rpad('https://a.invalid/', 256, 'x'), now(), now() FROM generate_series(1, 120) n`;
		await owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			SELECT 'fleet-' || n, 'fleet', lpad(n::text, 64, 'f'), 'crew', now() FROM generate_series(1, 120) n`;
		assert.equal((await answer({}, "fleet")).principals.length, 50);
		const full = await (await ask({ limit: 100 }, "fleet")).text();
		const { principals } = JSON.parse(full) as { principals: One[] };
		assert.equal(principals.length, 100);
		assert.ok(principals.every(({ image }) => image?.length === 256));
		assert.ok(Buffer.byteLength(full) < 64 * 1024, "within an app's limit");
	});

	// Where the database sorts as people do, `a` comes before `B`, and `_` before both.
	await scenario("pages-in-a-database-with-a-language", async () => {
		await org("words");
		await join("sam", "words");
		const people = ["B-1", "B1", "_b", "a-1", "a1", "b", "Zz", "zA"];
		for (const id of people) {
			await person(id, id);
			await join(id, "words");
		}
		const sorted = [...people, "sam"].sort().map((id) => `user:${id}`);
		await owner`ALTER TABLE "user" ALTER COLUMN id TYPE text COLLATE "en-x-icu"`;
		await owner`ALTER TABLE auth_agent ALTER COLUMN id TYPE text COLLATE "en-x-icu"`;
		try {
			const [{ first }] = await owner`
				SELECT min(id) AS first FROM "user" WHERE id IN ('a1', 'B1')`;
			assert.equal(first, "a1", "it does sort otherwise");
			const seen: string[] = [];
			for (let after: string | null = ""; after !== null; ) {
				const page: Awaited<ReturnType<typeof answer>> = await answer(
					{ limit: 1, ...(after ? { after } : {}) },
					"words",
				);
				seen.push(...page.principals.map(({ id }) => id));
				assert.ok(seen.length <= sorted.length, String(seen));
				after = page.next;
			}
			assert.deepEqual(seen, sorted);
		} finally {
			await owner`ALTER TABLE "user" ALTER COLUMN id TYPE text COLLATE "default"`;
			await owner`ALTER TABLE auth_agent ALTER COLUMN id TYPE text COLLATE "default"`;
		}
	});

	await scenario("someone-leaves-between-two-pages", async () => {
		const first = await answer({ limit: 4 });
		assert.deepEqual(first.principals, HARBOR.slice(0, 4));
		// The one that the cursor names, and one who was still to come.
		await leave("sam", "harbor");
		await leave("stopped", "harbor");
		try {
			// Sam looked, and is out now: the cursor alone shows nothing.
			assert.equal(
				await why(await ask({ limit: 4, after: first.next }), 403),
				"not_a_member",
			);
			const by = { token: await userToken(kernel, await cookie("dana")) };
			const second = await answer(
				{ limit: 4, after: first.next },
				"harbor",
				by,
			);
			assert.deepEqual(second.principals, HARBOR.slice(5));
			assert.equal(second.next, null);
			const { principals } = await answer(
				{ ids: ["user:sam", "user:dana"] },
				"harbor",
				by,
			);
			assert.deepEqual(principals, [HARBOR[2]], "gone from the next answer");
		} finally {
			await join("sam", "harbor");
			await join("stopped", "harbor");
		}
	});

	await scenario("one-person-in-two-orgs", async () => {
		// And in one that differs from the first in nothing but case.
		await org("Harbor", "harbor-in-capitals");
		await join("sam", "Harbor");
		await join("elsewhere", "Harbor");
		const ids = HARBOR.map(({ id }) => id).concat("user:elsewhere");
		const elsewhere = one("user:elsewhere", "Else Where");
		const sam = one("user:sam", "Sam");
		for (const [org, expected] of [
			["harbor", HARBOR],
			["Harbor", [elsewhere, sam]],
			["acme", [elsewhere, sam]],
		] as const) {
			assert.deepEqual((await answer({ ids }, org)).principals, expected, org);
			const all = (await answer({}, org)).principals;
			assert.deepEqual(
				all.filter(({ id }) => ids.includes(id)),
				expected,
				org,
			);
		}
		assert.equal(await why(await ask({}, "HARBOR"), 403), "not_a_member");
	});

	await scenario("what-is-asked-wrongly-is-a-400-and-no-row", async () => {
		const before = await rows(owner`SELECT count(*)::int AS n FROM auth_audit`);
		const many = (n: number) =>
			Array.from({ length: n }, (_, i) => `user:u${i}`);
		assert.deepEqual((await answer({ ids: many(100) })).principals, []);
		for (const ids of [
			[],
			many(101),
			// Counted as they were sent.
			Array(101).fill("user:sam"),
			["user:sam", "team:sam"],
			["user:sam", "sam"],
			["user:"],
			["user:a b"],
			["user:sam@mail.invalid"],
			[`user:${"a".repeat(65)}`],
			["user:sam", 7],
			[["user:sam"]],
			"user:sam",
			{ 0: "user:sam" },
			null,
		])
			assert.deepEqual(
				await json(await expect(await ask({ ids }), 400)),
				{ error: "invalid_ids", max: 100 },
				JSON.stringify(ids)?.slice(0, 80),
			);
		for (const [more, reason] of [
			[{ limit: 0 }, "invalid_limit"],
			[{ limit: 101 }, "invalid_limit"],
			[{ limit: null }, "invalid_limit"],
			[{ after: "!" }, "invalid_cursor"],
			[{ after: null }, "invalid_cursor"],
			// The two questions are not mixed.
			[{ ids: ["user:sam"], after: "eA" }, "unknown_field"],
			[{ ids: ["user:sam"], limit: 1 }, "unknown_field"],
			[{ q: "sam" }, "unknown_field"],
			[{ token: "x" }, "token_or_session"],
		] as const)
			assert.equal(await why(await ask(more), 400), reason);
		assert.equal(await why(await ask({}, "a b"), 400), "invalid_org");
		assert.equal(
			await rows(owner`SELECT count(*)::int AS n FROM auth_audit`),
			before,
		);
	});

	await scenario("who-may-not-look-sees-nothing", async () => {
		// Also with a question that is wrong: that is not theirs to know.
		const questions = [{}, { ids: ["user:sam"] }, { ids: [] }, { after: "!" }];
		const denied = async (
			by: object,
			reason: string,
			status = 403,
			org = "harbor",
		) => {
			for (const more of questions)
				assert.deepEqual(
					await json(await expect(await ask(more, org, by), status)),
					{ error: reason },
				);
		};
		const outsider = { session: await open("elsewhere") };
		const was = await denials(
			owner`kind='decision.deny' AND subject='user:elsewhere' AND detail->>'reason'='not_a_member'`,
		);
		await denied(outsider, "not_a_member");
		assert.equal(
			await denials(
				owner`kind='decision.deny' AND subject='user:elsewhere' AND detail->>'reason'='not_a_member'`,
			),
			was + questions.length,
			"and is recorded",
		);
		await denied(outsider, "not_a_member", 403, "no-such-org");
		// A platform owner has no part in it either.
		await denied(
			{ token: await userToken(kernel, await cookie("owner-user")) },
			"not_a_member",
		);
		await denied({}, "invalid_token", 401);
		await denied({ session: "short" }, "invalid_session", 401);
		await denied(
			{ token: await userToken(gateway, await cookie("sam")) },
			"token_client_mismatch",
			401,
		);
		// Another app with the key, and a person's own token in an app's place.
		await appSettings("gateway");
		assert.equal(
			await why(await post(gateway, PATH, { session, org: "harbor" }), 403),
			"session_client_mismatch",
		);
		const token = await userToken(kernel, await cookie("sam"));
		assert.equal(
			await why(
				await call("POST", PATH, {
					headers: { authorization: `Bearer ${token}` },
					body: { token, org: "harbor" },
				}),
				401,
			),
			"client_credentials_token_required",
		);
		// Deactivated in the middle, and signed out.
		await person("leaver", "Leaver");
		await join("leaver", "harbor");
		const held = { session: await open("leaver") };
		await answer({}, "harbor", held);
		await owner`UPDATE "user" SET banned=true WHERE id='leaver'`;
		await denied(held, "user_banned");
		await owner`UPDATE "user" SET banned=false WHERE id='leaver'`;
		await answer({}, "harbor", held);
		await owner`DELETE FROM session WHERE "userId"='leaver'`;
		await denied(held, "session_not_live");
		await leave("leaver", "harbor");
	});

	await scenario("no-permission-is-needed-to-look", async () => {
		await setCeiling("owner-user", "harbor", { permissions: [] });
		try {
			assert.deepEqual((await answer({})).principals, HARBOR);
		} finally {
			await setCeiling("owner-user", "harbor", {
				permissions: ["kernel:shape:read"],
			});
		}
	});

	await scenario("the-looker-and-the-list-are-one-moment", async () => {
		let raced = false;
		const racing = await stellarcAuthApp(env, {
			plugins: [fixture],
			afterEligibilityRead: async () => {
				raced = true;
				await leave("sam", "harbor");
				await leave("dana", "harbor");
				await owner`UPDATE "user" SET name='Later' WHERE id='zoe'`;
			},
		});
		try {
			const got = await racing.handler(
				new Request(`${origin}${PATH}`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${await machine(kernel)}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ session, org: "harbor" }),
				}),
			);
			const { principals } = await json(await expect(got, 200));
			assert.ok(raced);
			assert.deepEqual(principals, HARBOR);
			assert.equal(await why(await ask({}), 403), "not_a_member");
		} finally {
			await racing.dispose();
			await owner`UPDATE "user" SET name=${ODD} WHERE id='zoe'`;
			await join("sam", "harbor");
			await join("dana", "harbor");
		}
	});

	// Every app is the platform's own today, so there is nothing to refuse yet. This fails
	// for whoever gives an app an owner (ADR 0020 §5): refuse theirs here, and at
	// `/v1/decisions/orgs`, before that.
	await scenario("no-app-belongs-to-an-org-yet", async () => {
		const columns = await owner`
			SELECT column_name AS name FROM information_schema.columns
			WHERE table_name='auth_app' AND column_name ~ 'org|owner'`;
		assert.deepEqual([...columns], []);
	});

	/** What the server and the Gateway ask with, and what it sent. */
	let rewrite: ((body: Record<string, unknown>) => unknown) | undefined;
	let hang = false;
	const asker = () => {
		const sent: string[] = [];
		rewrite = undefined;
		const issuer = issuerTokens(
			{
				app: "kernel",
				origin,
				audience: kernel.audience,
				clientId: kernel.client_id,
				clientSecret: kernel.client_secret,
				instance: kernel.instance,
			},
			async (input, init) => {
				const { pathname } = new URL(String(input));
				if (hang && pathname === PATH)
					await new Promise((_, reject) =>
						init?.signal?.addEventListener("abort", reject),
					);
				const answer = await live().handler(new Request(String(input), init));
				if (pathname !== PATH) return answer;
				sent.push(String(init?.body));
				return rewrite && answer.ok
					? Response.json(rewrite(await json(answer)))
					: answer;
			},
		);
		return { issuer, sent };
	};
	const page = (principals: One[], next: string | null = null) => ({
		principals,
		next,
	});
	const sam = async () => ({ key: await open("sam"), subject: "sam" });

	await scenario("an-app-asks-both-with-one-method", async () => {
		const { issuer } = asker();
		const token = await userToken(kernel, await cookie("sam"));
		for (const looker of [await sam(), { token }]) {
			assert.deepEqual(
				await issuer.principals(looker, "harbor", {}),
				page(HARBOR),
			);
			assert.deepEqual(
				await issuer.principals(looker, "harbor", {
					ids: ["user:nobody", "user:dana", "user:dana"],
				}),
				page([HARBOR[2]]),
			);
		}
		const first = await issuer.principals({ token }, "fleet", {});
		assert.equal(first.principals.length, 100);
		const second = await issuer.principals({ token }, "fleet", {
			after: String(first.next),
		});
		assert.deepEqual([second.principals.length, second.next], [21, null]);
		assert.ok(second.principals[0].id > first.principals[99].id);
		// Whoever is only admitted is told nothing of it.
		assert.deepEqual(Object.keys(await issuer.admit(token, "harbor")).sort(), [
			"issuer",
			"org",
			"permissions",
			"sid",
			"subject",
		]);
	});

	const realNow = Date.now;
	await scenario(
		"an-answer-is-kept-for-a-minute-and-for-one-question",
		async () => {
			const { issuer, sent } = asker();
			const looker = await sam();
			const asks = async (
				n: number,
				ask: () => Promise<unknown>,
				what: string,
			) => {
				const before = sent.length;
				const got = await ask();
				assert.equal(sent.length - before, n, what);
				return got;
			};
			const names = (ids: string[], by = looker, org = "harbor") =>
				issuer.principals(by, org, { ids });
			await asks(1, () => names(["user:sam", "user:dana"]), "the first time");
			await asks(0, () => names(["user:dana", "user:sam"]), "the same ones");
			await asks(1, () => names(["user:sam"]), "other ids");
			await asks(1, () => issuer.principals(looker, "harbor", {}), "everybody");
			await asks(0, () => issuer.principals(looker, "harbor", {}), "again");
			await asks(
				1,
				async () => names(["user:sam"], await sam()),
				"another sign-in",
			);
			await asks(
				1,
				() =>
					Promise.all([
						issuer.principals(looker, "acme", {}),
						issuer.principals(looker, "acme", {}),
					]),
				"at the same time",
			);
			// Two orgs that differ in nothing but case, in either order and from memory too.
			const ids = ["user:dana", "user:elsewhere"];
			for (const n of [1, 0]) {
				assert.deepEqual(
					await asks(n, () => names(ids), "harbor"),
					page([HARBOR[2]]),
				);
				assert.deepEqual(
					await asks(n, () => names(ids, looker, "Harbor"), "Harbor"),
					page([one("user:elsewhere", "Else Where")]),
				);
			}
			await asks(
				1,
				() => issuer.principals(looker, "harbor", { ids: ["user:zoe"] }),
				"zoe",
			);
			try {
				Date.now = () => realNow() + 58_000;
				await asks(0, () => names(["user:zoe"]), "within the minute");
				Date.now = () => realNow() + 61_000;
				await asks(1, () => names(["user:zoe"]), "after it");
			} finally {
				Date.now = realNow;
			}
		},
	);

	await scenario("it-ends-with-the-session", async () => {
		const { issuer, sent } = asker();
		const status = (ask: Promise<unknown>) =>
			ask.then(
				() => "200",
				(error) => `${error.status} ${error.reason}`,
			);
		// Signed out here, with another sign-in of the same person beside it.
		const [looker, other] = [await sam(), await sam()];
		const everybody = (by: typeof looker, org = "harbor") =>
			issuer.principals(by, org, {});
		await everybody(looker);
		await everybody(other);
		assert.equal(await issuer.endSession(looker), "all");
		const before = sent.length;
		assert.equal(await status(everybody(looker)), "401 issuer_token_invalid");
		assert.equal(sent.length, before, "not even asked");
		await everybody(other);
		assert.equal(sent.length, before + 1, "nothing from before is used");
		// Ended at Stellarc Auth: any question that learns it ends what is kept of all.
		await issuer.principals(other, "harbor", { ids: ["user:sam"] });
		await owner`DELETE FROM session WHERE "userId"='sam'`;
		assert.equal(await status(everybody(other)), "200", "kept");
		assert.equal(
			(await issuer.admitSession(other, "acme")).failure?.status,
			401,
		);
		assert.equal(await status(everybody(other)), "401 issuer_token_invalid");
		// Nor is it kept for longer than the session lasts, though nobody ended that.
		const short = await sam();
		await owner`UPDATE session SET "expiresAt"=now() + interval '5 seconds' WHERE "userId"='sam'`;
		await everybody(short);
		try {
			Date.now = () => realNow() + 6_000;
			assert.equal(await status(everybody(short)), "401 issuer_token_invalid");
		} finally {
			Date.now = realNow;
		}
		// No longer in one org: that ends what is kept for it, and for no other.
		const third = await sam();
		await everybody(third);
		await everybody(third, "acme");
		assert.equal(
			(await issuer.admitSession(third, "harbor")).failure,
			undefined,
		);
		await leave("sam", "harbor");
		try {
			assert.equal(
				await status(issuer.principals(third, "harbor", { ids: ["user:zoe"] })),
				"403 issuer_decision_denied",
			);
			assert.equal(
				await status(everybody(third)),
				"403 issuer_decision_denied",
			);
			assert.equal(await status(everybody(third, "acme")), "200");
			assert.equal(
				(await issuer.admitSession(third, "harbor")).failure?.reason,
				"issuer_decision_denied",
			);
		} finally {
			await join("sam", "harbor");
		}
	});

	await scenario("a-wrong-question-is-not-the-issuer-failing", async () => {
		const { issuer, sent } = asker();
		const looker = await sam();
		const refused = (question: object, reason: string, org = "harbor") =>
			assert.rejects(issuer.principals(looker, org, question), {
				status: 400,
				reason,
			});
		for (const ids of [
			[],
			Array(101).fill("user:sam"),
			["team:sam"],
			["user:a b"],
		])
			await refused({ ids }, "invalid_ids");
		for (const after of ["", "!", "a".repeat(1025)])
			await refused({ after }, "invalid_cursor");
		await refused({}, "invalid_org", "a b");
		assert.equal(sent.length, 0, "nothing was asked");
		// Only Stellarc Auth can tell what is wrong with these.
		for (const after of ["a", "AA", "aaaaa", "aaaaaaaaa", "_"])
			await refused({ after }, "invalid_cursor");
		assert.equal(sent.length, 5);
		assert.deepEqual(
			await issuer.principals(looker, "harbor", {}),
			page(HARBOR),
		);
	});

	await scenario("an-answer-that-is-none-is-the-issuer-failing", async () => {
		const looker = await sam();
		const dana = HARBOR[2];
		const but = (change: object) => ({ principals: [{ ...dana, ...change }] });
		for (const [what, change] of [
			["somebody else's", { subject: "dana" }],
			["another org's", { org: "Harbor" }],
			["no list", { principals: undefined }],
			["a list of nothing", { principals: [null] }],
			["twice", { principals: [dana, dana] }],
			["not asked for", { principals: [HARBOR[3]] }],
			["no ref", but({ id: "dana" })],
			["no name", but({ name: null })],
			["no picture", but({ image: 7 })],
			["no state", but({ active: "yes" })],
			["a broken cursor", { next: "a b" }],
			["no cursor", { next: undefined }],
			["too long", but({ name: "n".repeat(64 * 1024) })],
			["over", { expires_at: "soon" }],
			["another installation", { instance: `inst_${"0".repeat(32)}` }],
		] as [string, object][]) {
			// A new one each time, so that nothing is kept from the one before.
			const { issuer } = asker();
			const ask = () => issuer.principals(looker, "harbor", { ids: [dana.id] });
			rewrite = (body) => ({ ...body, ...change });
			await assert.rejects(
				ask(),
				{ status: 503, reason: "issuer_unavailable" },
				what,
			);
			// Nor kept. What is more than was agreed on goes no further.
			rewrite = (body) => ({ ...body, ...but({ email: "d@mail.invalid" }) });
			assert.deepEqual(await ask(), page([dana]), what);
			rewrite = undefined;
		}
		// Of everybody, where nobody was asked for by name.
		const people = Array.from({ length: 101 }, (_, i) =>
			one(`user:u${i}`, "U"),
		);
		for (const principals of [people, [one("dana", "Dana")]]) {
			const { issuer } = asker();
			rewrite = (body) => ({ ...body, principals });
			await assert.rejects(issuer.principals(looker, "harbor", {}), {
				status: 503,
			});
		}
		// Once another installation answers, nothing that the right one said is used.
		const { issuer, sent } = asker();
		await issuer.principals(looker, "harbor", {});
		rewrite = (body) => ({ ...body, instance: `inst_${"0".repeat(32)}` });
		await assert.rejects(issuer.principals(looker, "acme", {}), {
			status: 503,
		});
		rewrite = undefined;
		await issuer.principals(looker, "harbor", {});
		assert.equal(sent.length, 3);
	});

	await scenario(
		"names-take-no-place-of-the-decisions-kept",
		async () => {
			const { issuer, sent } = asker();
			const looker = await sam();
			const decided = await issuer.admitSession(looker, "harbor");
			assert.deepEqual(decided.permissions, ["shape:read"]);
			const size = issuer.cacheSize();
			for (let i = 0; i < 140; i++)
				await issuer.principals(looker, "harbor", { ids: [`user:u${i}`] });
			assert.equal(issuer.cacheSize(), size + 128, "held to the bound");
			assert.equal(sent.length, 140);
		},
		60_000,
	);

	await scenario("whoever-leaves-waits-no-longer", async () => {
		const { issuer } = asker();
		const token = await userToken(kernel, await cookie("sam"));
		// So that the keys are there: that wait has an end of its own.
		await issuer.admit(token, "harbor");
		hang = true;
		try {
			for (const looker of [await sam(), { token }]) {
				const began = performance.now();
				await assert.rejects(
					issuer.principals(looker, "harbor", {}, AbortSignal.timeout(100)),
					{ status: 503 },
				);
				assert.ok(performance.now() - began < 1500, "at once");
			}
		} finally {
			hang = false;
		}
	});

	await scenario("names-held-open-at-auth-stop-nothing-else", async () => {
		const sams = await cookie("sam");
		const [one, two, cold] = [
			await open("sam"),
			await open("dana"),
			await open("sam"),
		];
		let gate = Promise.withResolvers<void>();
		let holding = false;
		let inside = 0;
		const app = await stellarcAuthApp(env, {
			plugins: [fixture],
			afterEligibilityRead: async () => {
				if (!holding) return;
				inside++;
				await gate.promise;
			},
		});
		const before = askInstead(app);
		try {
			/** What Auth says in the end, whoever still waits for it. */
			const held: Promise<number>[] = [];
			let refused = 0;
			const issuer = issuerTokens(
				{
					app: "kernel",
					origin,
					audience: kernel.audience,
					clientId: kernel.client_id,
					clientSecret: kernel.client_secret,
					instance: kernel.instance,
				},
				(input, init) => {
					const { signal, ...sent } = init ?? {};
					const answer = app.handler(new Request(String(input), sent));
					if (new URL(String(input)).pathname === PATH)
						held.push(
							answer.then(({ status }) => {
								if (status === 429) refused++;
								return status;
							}),
						);
					const gone = Promise.withResolvers<never>();
					signal?.addEventListener("abort", () => gone.reject(signal.reason));
					return Promise.race([answer, gone.promise]);
				},
				{ limits: { atOnce: 8, queued: 64, perPerson: 2 } },
			);
			const caller = await machine(kernel);
			await issuer.principals({ key: one, subject: "sam" }, "harbor", {});
			holding = true;
			for (let round = 0; round < 10 && !refused; round++) {
				const leaving = new AbortController();
				const asked = [0, 1, 2, 3].map((i) =>
					issuer
						.principals(
							i % 2
								? { key: two, subject: "dana" }
								: { key: one, subject: "sam" },
							"harbor",
							{ ids: [`user:r${round}-${i}`] },
							leaving.signal,
						)
						.catch(() => undefined),
				);
				await Bun.sleep(50);
				leaving.abort();
				await Promise.all(asked);
				// The client's own places come back a moment later.
				await Bun.sleep(5);
			}
			assert.ok(refused, "names have used up their places");
			holding = false;
			const soon = async (what: string, work: Promise<unknown>) =>
				assert.equal(
					await Promise.race([
						work.then(() => "done"),
						Bun.sleep(700).then(() => "still waiting"),
					]),
					"done",
					what,
				);
			await soon(
				"a decision",
				issuer
					.admitSession({ key: cold, subject: "sam" }, "harbor")
					.then(({ failure }) => assert.equal(failure, undefined)),
			);
			await soon("a machine token", machine(kernel));
			await soon("a sign-in", userToken(kernel, sams));
			assert.equal(inside, 1, "one connection");
			gate.resolve();
			const first = held.splice(0);
			assert.equal(await first[1], 200);
			await Promise.all(first);

			// All 8 places and the turn are free again, and no more than that.
			gate = Promise.withResolvers();
			holding = true;
			const again = Array.from({ length: 9 }, () =>
				app
					.handler(
						new Request(`${origin}${PATH}`, {
							method: "POST",
							headers: {
								authorization: `Bearer ${caller}`,
								"content-type": "application/json",
							},
							body: JSON.stringify({ session: one, org: "harbor" }),
						}),
					)
					.then(({ status }) => status),
			);
			await Bun.sleep(100);
			gate.resolve();
			assert.deepEqual((await Promise.all(again)).sort(), [
				...Array(8).fill(200),
				429,
			]);
		} finally {
			gate.resolve();
			askInstead(before);
			await app.dispose();
		}
	});

	// From here on Stellarc Auth is made up, so that it answers when it is told to. A key
	// names its person: `ann`, or `ann/2` for another one of hers.
	const DECISION = "/v1/decisions/authorization";
	const JWKS = "/api/auth/jwks";
	/** As `apps/stellarc-gateway/src/main.ts` and `packages/domain/src/authz.ts` have them. */
	const GATEWAY = { atOnce: 4, queued: 0, perPerson: 2 };
	const SERVER = { atOnce: 8, queued: 64, perPerson: 2 };
	const part = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const pair = await generateKeyPair("EdDSA");
	const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1" };
	/** A token that Stellarc Auth signed. */
	const signed = (sub: string) =>
		new SignJWT({ azp: "client", client_id: "client", instance, sid: "s" })
			.setProtectedHeader({ alg: "EdDSA", kid: "k1" })
			.setIssuer(origin)
			.setAudience("https://kernel.test")
			.setSubject(sub)
			.setJti(sub)
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign(pair.privateKey);
	const madeUp = (limits = SERVER) => {
		type Held = { path: string; answer: (response?: Response) => void };
		const held: Held[] = [];
		const counts: Record<string, number> = {
			[PATH]: 0,
			[DECISION]: 0,
			[JWKS]: 0,
		};
		let hold = true;
		let ownToken = true;
		const exp = Math.floor(Date.now() / 1000) + 600;
		const access_token = `${part({ alg: "none" })}.${part({ exp, instance })}.x`;
		const issuer = issuerTokens(
			{
				app: "kernel",
				origin,
				audience: "https://kernel.test",
				clientId: "client",
				clientSecret: "fixture",
				instance,
			},
			async (input, init) => {
				const path = new URL(String(input)).pathname;
				if (path === "/api/auth/oauth2/token")
					return ownToken ? Response.json({ access_token }) : says(401);
				counts[path]++;
				const { session, token, org } = init?.body
					? JSON.parse(String(init.body))
					: { session: "", org: "" };
				const usual = () =>
					Response.json({
						subject: token ? decodeJwt(token).sub : session.split("/")[0],
						org,
						permissions: ["kernel:shape:read"],
						principals: [],
						next: null,
						expires_at: exp,
						instance,
						ended: "all",
						keys: [jwk],
					});
				if (!hold) return usual();
				const { promise, resolve, reject } = Promise.withResolvers<Response>();
				init?.signal?.addEventListener("abort", () => reject(new Error("cut")));
				held.push({ path, answer: (response) => resolve(response ?? usual()) });
				return promise;
			},
			{ limits },
		);
		const by = (key: string) => ({ key, subject: key.split("/")[0] });
		const told = (
			looker: Parameters<typeof issuer.principals>[0],
			org = "acme",
		) =>
			issuer.principals(looker, org, {}).then(
				() => 200,
				(error) => Number(error.status),
			);
		return {
			issuer,
			held,
			counts,
			ownTokenWorks: (works: boolean) => {
				ownToken = works;
			},
			release: () => {
				hold = false;
				for (const { answer } of held.splice(0)) answer();
			},
			read: (key: string, org = "acme") =>
				issuer
					.admitSession(by(key), org)
					.then(({ failure }) => failure?.status ?? 200),
			readBy: (token: string, signal?: AbortSignal) =>
				issuer
					.admit(token, "acme", signal)
					.then(({ failure }) => failure?.status ?? 200),
			names: (key: string, org = "acme") => told(by(key), org),
			namesBy: (token: string) => told({ token }),
		};
	};
	const says = (status: number, error?: string) =>
		Response.json({ error }, { status });
	const bearer = (sub: string) =>
		`${part({ alg: "EdDSA", kid: "x" })}.${part({ sub })}.x`;
	const each = <T>(n: number, make: (i: number) => T) =>
		Array.from({ length: n }, (_, i) => make(i));
	const all = async (asked: Promise<number>[], status: number) =>
		assert.deepEqual(
			await Promise.all(asked),
			asked.map(() => status),
		);

	/** How many failures the breaker has counted: three open it. */
	const strikes = async ({ read, held }: ReturnType<typeof madeUp>) => {
		for (let i = 0; ; i++) {
			const asked = read(`strike${i}`);
			await Bun.sleep(5);
			const question = held.shift();
			question?.answer(says(500));
			assert.equal(await asked, 503);
			if (!question) return 3 - i;
		}
	};

	await scenario("names-that-fail-stop-no-decision", async () => {
		for (const limits of [GATEWAY, SERVER]) {
			const { read, names, held, counts, release } = madeUp(limits);
			// As many at once as may be, so that each fetches the App's own token.
			const half = limits.atOnce / 2;
			for (let i = 0; i < 5; i++) {
				const asked = each(half, (n) => names(`p${n}`));
				await Bun.sleep(5);
				// As one answers that is older than the route.
				for (const { answer } of held.splice(0)) answer(says(404, "not_found"));
				await all(asked, 503);
			}
			assert.equal(counts[PATH], 5 * half, "all of them were asked");
			release();
			assert.equal(await read("cold"), 200);
		}
	});

	await scenario("keys-count-once-and-only-for-a-decision", async () => {
		for (const limits of [GATEWAY, SERVER]) {
			const fail = async (
				it: ReturnType<typeof madeUp>,
				asked: () => Promise<number>[],
			) => {
				const first = it.namesBy(bearer("ann"));
				await Bun.sleep(5);
				const [keys] = it.held.splice(0);
				assert.equal(keys.path, JWKS);
				const others = asked();
				await Bun.sleep(5);
				keys.answer(says(500));
				assert.equal(await first, 503);
				return others;
			};
			const alone = madeUp(limits);
			for (let i = 0; i < 5; i++) await fail(alone, () => []);
			assert.equal(await strikes(alone), 0);
			// Whoever waits for them gets the same failure: one, however many they are.
			for (const n of [1, 3]) {
				const joined = madeUp(limits);
				await all(
					await fail(joined, () =>
						each(n, (i) => joined.readBy(bearer(`p${i}`))),
					),
					503,
				);
				assert.equal(joined.counts[JWKS], 1);
				assert.equal(await strikes(joined), 1, `${n} decisions`);
			}
			// Whoever left meanwhile waited for them too, and holds no place after it.
			const places = limits.queued || limits.atOnce;
			const left = madeUp(limits);
			const leaving = new AbortController();
			const gone = await fail(left, () => {
				const asked = each(places, (i) =>
					left.readBy(bearer(`p${i}`), leaving.signal),
				);
				leaving.abort();
				return asked;
			});
			await all(gone, 503);
			const next = each(places, (i) => left.readBy(bearer(`q${i}`)));
			await Bun.sleep(5);
			assert.equal(left.counts[JWKS], 2, "their places are free");
			for (const { answer } of left.held.splice(0)) answer(says(500));
			await all(next, 503);
			assert.equal(await strikes(left), 2, "one for each of the two");
			const own = madeUp(limits);
			for (let i = 0; i < 2; i++) {
				const asked = own.readBy(bearer("bob"));
				await Bun.sleep(5);
				own.held.shift()?.answer(says(500));
				assert.equal(await asked, 503);
			}
			assert.equal(await strikes(own), 2);
		}
	});

	// It verifies its token at that moment, and waits for nobody.
	await scenario("a-decision-whose-key-is-known-takes-no-strike", async () => {
		for (const limits of [GATEWAY, SERVER]) {
			const it = madeUp(limits);
			const tokens = await Promise.all(each(4, (i) => signed(`p${i}`)));
			const first = it.readBy(tokens[0]);
			for (let i = 0; i < 2; i++) {
				await Bun.sleep(20);
				it.held.shift()?.answer();
			}
			assert.equal(await first, 200);
			const decisions: Promise<number>[] = [];
			const questions: typeof it.held = [];
			try {
				// Unknown keys are looked for every 30 seconds.
				Date.now = () => realNow() + 31_000;
				for (let i = 1; i < 4; i++) {
					const names = it.namesBy(bearer("ann"));
					await Bun.sleep(5);
					const [keys] = it.held.splice(0);
					assert.equal(keys?.path, JWKS, "names are still asked");
					decisions.push(it.readBy(tokens[i]));
					keys.answer(says(500));
					assert.equal(await names, 503);
					await Bun.sleep(20);
					questions.push(...it.held.splice(0));
				}
				// Not answered before, as that would start the count again.
				assert.equal(questions.length, 3);
				assert.equal(await strikes(it), 0);
				for (const { answer } of questions) answer();
				await all(decisions, 200);
			} finally {
				Date.now = realNow;
			}
		}
	});

	await scenario("names-count-only-another-installation", async () => {
		// The App's own token is refused where it is made, or where it is used.
		for (const made of [false, true]) {
			const it = madeUp();
			it.ownTokenWorks(made);
			for (let i = 0; i < 5; i++) {
				const asked = it.names(`p${i}`);
				for (const _ of made ? [1, 2] : []) {
					await Bun.sleep(5);
					it.held.shift()?.answer(says(401, "invalid_client"));
				}
				assert.equal(await asked, 503);
			}
			assert.equal(it.counts[PATH], made ? 10 : 0);
			it.ownTokenWorks(true);
			assert.equal(await strikes(it), 0);
		}
		// Decisions notice it themselves.
		const decisions = madeUp();
		decisions.ownTokenWorks(false);
		for (let i = 0; i < 2; i++)
			assert.equal(await decisions.read(`p${i}`), 503);
		decisions.ownTokenWorks(true);
		assert.equal(await strikes(decisions), 2);
		const it = madeUp();
		for (let i = 0; i < 2; i++) {
			const asked = it.names(`p${i}`);
			await Bun.sleep(5);
			it.held
				.shift()
				?.answer(Response.json({ instance: `inst_${"0".repeat(32)}` }));
			assert.equal(await asked, 503);
		}
		assert.equal(await strikes(it), 2);
	});

	// Only names come page by page.
	await scenario("a-cursor-is-no-answer-to-a-decision", async () => {
		const it = madeUp();
		const asked = it.read("ann");
		await Bun.sleep(5);
		it.held.shift()?.answer(says(400, "invalid_cursor"));
		assert.equal(await asked, 503);
		assert.equal(await strikes(it), 1);
	});

	await scenario(
		"names-that-hang-stop-no-decision",
		async () => {
			for (const limits of [GATEWAY, SERVER]) {
				const { read, names, held, counts, release } = madeUp(limits);
				// The first ones ask twice.
				const asked = each(100, (i) => names(`n${i >> 1}`, `org-${i % 2}`));
				await Bun.sleep(20);
				assert.equal(counts[PATH], limits.atOnce / 2);
				// Every place there is, and also for whoever asked for those names.
				const people = each(limits.atOnce, (i) =>
					read(`n${i >> 1}`, `org-${i % 2}`),
				);
				await Bun.sleep(5);
				assert.equal(counts[DECISION], limits.atOnce);
				for (const { path, answer } of held) if (path === DECISION) answer();
				await all(people, 200);
				// Until they are cut, three seconds after they were sent.
				await Bun.sleep(3100);
				const cold = read("cold");
				await Bun.sleep(20);
				for (const { path, answer } of held) if (path === DECISION) answer();
				assert.equal(await cold, 200);
				// The others had a line to wait in, or not.
				release();
				const got = await Promise.all(asked);
				assert.equal(
					got.filter((status) => status === 200).length,
					limits.queued,
				);
			}
		},
		20_000,
	);

	await scenario("names-and-decisions-never-wait-for-each-other", async () => {
		for (const limits of [GATEWAY, SERVER])
			for (const namesFirst of [true, false]) {
				const { read, names, held, counts, release } = madeUp(limits);
				const { atOnce, queued } = limits;
				// All places, the whole line, and one too many.
				const ask = {
					[PATH]: () => each(atOnce / 2 + queued + 1, (i) => names(`n${i}`)),
					[DECISION]: () => each(atOnce + queued + 1, (i) => read(`p${i}`)),
				};
				const order = [PATH, DECISION] as const;
				const asked = [
					ask[order[namesFirst ? 0 : 1]](),
					ask[order[namesFirst ? 1 : 0]](),
				];
				await Bun.sleep(20);
				assert.deepEqual(
					[counts[PATH], counts[DECISION]],
					[atOnce / 2, atOnce],
				);
				for (const some of asked) assert.equal(await some.pop(), 503);
				// A place goes to the next one of its own line.
				for (const path of queued ? [PATH, DECISION, DECISION, PATH] : []) {
					const before = { ...counts };
					const i = held.findIndex((one) => one.path === path);
					held.splice(i, 1)[0].answer();
					await Bun.sleep(5);
					assert.deepEqual(counts, { ...before, [path]: before[path] + 1 });
				}
				release();
				await all(asked.flat(), 200);
			}
	});

	await scenario("names-that-are-answered-hide-no-outage", async () => {
		const { read, names, held, counts } = madeUp();
		// One more waits in line, and does not when nobody is asked any more.
		const slow = each(5, (i) => names(`slow${i}`));
		await Bun.sleep(5);
		const waiting = held.splice(0);
		for (let i = 0; i < 3; i++) {
			const failing = read(`p${i}`);
			await Bun.sleep(5);
			held.shift()?.answer(says(500));
			assert.equal(await failing, 503);
			waiting.shift()?.answer();
			assert.equal(await slow[i], 200);
			if (i === 0) {
				await Bun.sleep(5);
				waiting.push(...held.splice(0));
			}
		}
		assert.equal(await read("late"), 503);
		assert.equal(await names("late"), 503);
		assert.deepEqual([counts[PATH], counts[DECISION]], [5, 3]);
		// Nor does a late one say that it is over.
		for (const { answer } of waiting) answer();
		await all(slow, 200);
		assert.equal(await read("late"), 503);
	});

	await scenario("nobody-waits-for-names-in-an-outage", async () => {
		const { read, names, held } = madeUp();
		const asked = each(10, (i) => names(`n${i}`));
		const failing = each(3, (i) => read(`p${i}`));
		await Bun.sleep(20);
		for (const { path, answer } of held)
			if (path === DECISION) answer(says(500));
		await all(failing, 503);
		const began = performance.now();
		await all(asked.slice(4), 503);
		assert.ok(performance.now() - began < 500, "at once");
		for (const { answer } of held) answer();
		await all(asked.slice(0, 4), 200);
	});

	await scenario("a-decision-tries-first-after-an-outage", async () => {
		for (const limits of [GATEWAY, SERVER]) {
			const { issuer, read, names, held, counts, release } = madeUp(limits);
			const failing = each(3, (i) => read(`p${i}`));
			await Bun.sleep(20);
			for (const { answer } of held.splice(0)) answer(says(500));
			await all(failing, 503);
			try {
				Date.now = () => realNow() + 5_001;
				assert.equal(await names("ann"), 503);
				// Nor by a token, for which the keys would be fetched first.
				await assert.rejects(
					issuer.principals({ token: bearer("ann") }, "acme", {}),
					{ status: 503 },
				);
				assert.deepEqual([counts[PATH], counts[JWKS]], [0, 0]);
				const first = read("bob");
				await Bun.sleep(20);
				assert.equal(counts[DECISION], 4);
				assert.equal(await names("ann"), 503);
				release();
				assert.equal(await first, 200);
				assert.equal(await names("ann"), 200);
			} finally {
				Date.now = realNow;
			}
		}
	});

	await scenario("nor-while-they-wait-for-the-keys", async () => {
		for (const limits of [GATEWAY, SERVER])
			for (const namesFirst of [true, false]) {
				const { readBy, namesBy, held, counts, release } = madeUp(limits);
				const { atOnce, queued } = limits;
				const ask = [
					() =>
						each((queued || atOnce / 2) + 1, (i) => namesBy(bearer(`n${i}`))),
					() => each((queued || atOnce) + 1, (i) => readBy(bearer(`p${i}`))),
				];
				if (!namesFirst) ask.reverse();
				// Every place is free again for the second time. There is no such key
				// then: whoever had a place is told so.
				for (const status of [503, 401]) {
					const before = counts[JWKS];
					const asked = ask.map((some) => some());
					await Bun.sleep(20);
					assert.equal(counts[JWKS], before + 1);
					for (const some of asked) assert.equal(await some.pop(), 503);
					if (status === 401) release();
					else held.shift()?.answer(says(500));
					await all(asked.flat(), status);
				}
			}
		// Nor do the questions that one person has open.
		const { read, namesBy, counts } = madeUp(GATEWAY);
		void each(2, (i) => read("ann", `org-${i}`));
		void namesBy(bearer("ann"));
		await Bun.sleep(5);
		assert.equal(counts[JWKS], 1);
	});

	await scenario("two-questions-of-each-kind-per-person", async () => {
		const { read, names, counts, release } = madeUp();
		const asked: Promise<number>[] = [];
		for (const [person, ask, other] of [
			["ann", names, read],
			["bob", read, names],
		] as const)
			for (const kind of [ask, other]) {
				asked.push(kind(person, "one"), kind(`${person}/2`, "two"));
				assert.equal(await kind(person, "three"), 503);
			}
		await Bun.sleep(20);
		assert.deepEqual([counts[PATH], counts[DECISION]], [4, 4]);
		release();
		await all(asked, 200);
		await all([names("ann", "three"), read("bob", "three")], 200);
	});

	await scenario("names-asked-again-are-the-same-question", async () => {
		const { issuer, names, held, counts, release } = madeUp();
		const asked = names("ann");
		await Bun.sleep(20);
		const [question] = held.splice(0);
		const end = issuer.endSession({ key: "ann/2", subject: "ann" });
		await Bun.sleep(20);
		held.shift()?.answer();
		assert.equal(await end, "all");
		question.answer();
		await Bun.sleep(20);
		release();
		assert.equal(await asked, 200);
		assert.deepEqual([counts[PATH], counts[DECISION]], [2, 0]);
	});

	await scenario("an-answer-behind-a-refusal-is-not-kept", async () => {
		for (const [reason, status] of [
			["not_a_member", 403],
			["user_banned", 401],
		] as const)
			for (const namesFirst of [true, false]) {
				const { read, names, held, counts } = madeUp();
				const [late, refused] = namesFirst ? [names, read] : [read, names];
				const first = late("ann");
				await Bun.sleep(5);
				const second = refused("ann");
				await Bun.sleep(5);
				const [answer, refusal] = held.splice(0);
				refusal.answer(says(403, reason));
				assert.equal(await second, status);
				answer.answer();
				assert.equal(await first, 200);
				const before = { ...counts };
				assert.equal(await late("ann"), status, `${reason} ${namesFirst}`);
				assert.deepEqual(counts, before, "nobody was asked");
			}
	});

	await scenario("a-refusal-lasts-from-the-first-answer", async () => {
		for (const [reason, status] of [
			["not_a_member", 403],
			["user_banned", 401],
		] as const) {
			const { read, names, held, counts } = madeUp();
			const asked = [read("ann"), names("ann")];
			await Bun.sleep(5);
			const [first, later] = held.splice(0);
			try {
				first.answer(says(403, reason));
				assert.equal(await asked[0], status);
				Date.now = () => realNow() + 2_000;
				later.answer(says(403, reason));
				assert.equal(await asked[1], status);
				Date.now = () => realNow() + 9_000;
				assert.equal(await read("ann"), status);
				assert.equal(counts[DECISION], 1);
				Date.now = () => realNow() + 10_500;
				const again = read("ann");
				await Bun.sleep(5);
				assert.equal(counts[DECISION], 2, reason);
				held.shift()?.answer();
				assert.equal(await again, 200);
			} finally {
				Date.now = realNow;
			}
		}
	});
});
