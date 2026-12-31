import assert from "node:assert/strict";
import { issuerTokens } from "../../../packages/core-auth/src/issuer-tokens";
import {
	as,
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
			const people: [string, string | null, string, string | null][] = [
				["root@identity.invalid", null, "root", null],
				["Dana@Localhost", null, "Dana", null],
				["Dana (dana@mail.invalid) <d@x@y>", null, "Dana (dana) <d>", null],
				["R @ y @home", null, "R @ y @home", null],
				// Longer than a name may be: only SQL writes one.
				["n".repeat(80), null, "n".repeat(64), null],
				["Long", `https://a.invalid/${"x".repeat(300)}`, "Long", null],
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
			await person("n.dot", "Dotted");
			await join("n.dot", "names");
			const { principals } = await answer({}, "names");
			assert.deepEqual(principals, [
				...people.map(([, , name, image], i) =>
					one(`user:n${10 + i}`, name, { image }),
				),
				one("user:sam", "Sam"),
			]);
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
		// Only Stellarc Auth can tell what is wrong with these. More than the three
		// failures that open the breaker.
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
			// A new one each time: three in a row would open the breaker.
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
});
