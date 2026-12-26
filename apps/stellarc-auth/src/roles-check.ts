import assert from "node:assert/strict";
import {
	as,
	call,
	check,
	cookie,
	createRuntimeRole,
	during,
	expect,
	grantUnregistered,
	json,
	manifest,
	migrate,
	migrateTo,
	orgLock,
	overlap,
	owner,
	ownerSql,
	rows,
	runtime,
	scenario,
	seed,
	setCeiling,
	setRoleGrants,
	sqlState,
	who,
	why,
	withGateway,
} from "./check-harness";
import { orgStore } from "./orgs";

const stream = "gateway:llm:stream";
const status = "gateway:mcp:status";
type Role = {
	role: string;
	name: string;
	builtin: boolean;
	permissions: string[];
	outside_ceiling: string[];
	people: number;
	agents: number;
	etag: string;
};

await check(async () => {
	await createRuntimeRole();

	await scenario(
		"every-name-in-use-becomes-a-role-and-no-decision-changes",
		async () => {
			await migrateTo("instance");
			await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('old', 'Old', 'old', now()), ('older', 'Older', 'older', now())`;
			await owner`
				INSERT INTO "oauthResource"(id, identifier, name, "accessTokenTtl", disabled) VALUES ('r1', 'https://early.test', 'early', 300, false)`;
			await owner`
				INSERT INTO "oauthClient"(id, "clientId", "clientSecret", name, "redirectUris") VALUES ('c1', 'early-client', 'x', 'early', '[]')`;
			await owner`INSERT INTO auth_app(app, audience, client_id) VALUES ('early', 'https://early.test', 'early-client')`;
			const permission = (of: string) => `early:${of}:use`;
			// What each person holds, and which names of it are roles.
			const held = [
				["one", "editor"],
				["two", " padded ,\ttabbed\n"],
				["three", "\u00a0hard\u2003,\ufeffmark"],
				["four", "Bad Role,owner"],
				["five", ",,twice,twice"],
				["six", "editor2"],
				["seven", "a".repeat(65)],
				// No grant has these, so only what is held says that they are there.
				["eight", " bare ,\tbare-tab\n,\u00a0bare-hard\u2003,\ufeffbare-mark"],
			] as const;
			const names = ["editor", "padded", "tabbed", "hard", "mark", "twice"];
			for (const [id, role] of held) {
				await owner`INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (${id}, ${`Person ${id}`}, ${`${id}@identity.invalid`}, true, now(), now())`;
				await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES (${id}, 'old', ${id}, ${role}, now())`;
			}
			for (const role of [...names, "owner", "unheld"]) {
				await owner`INSERT INTO auth_permission VALUES ('early', ${permission(role)})`;
				await owner`INSERT INTO auth_org_ceiling VALUES ('old', ${permission(role)})`;
				await owner`INSERT INTO auth_role_grant VALUES ('old', ${role}, ${permission(role)})`;
			}
			for (const [id, state, role] of [
				[`agent_${"1".repeat(32)}`, "active", "runner"],
				[`agent_${"2".repeat(32)}`, "disabled", "gone"],
			] as const) {
				const by = state === "disabled" ? "x" : null;
				await owner`
					INSERT INTO auth_agent(id, org_id, name, status, created_by, disabled_by, disabled_at)
					VALUES (${id}, 'older', ${role}, ${state}, 'x', ${by}, ${by && new Date()})`;
				await owner`INSERT INTO auth_agent_role VALUES (${id}, ${role})`;
			}
			const decisions = () =>
				Promise.all(
					held.map(([id]) =>
						orgStore(ownerSql, {}).effectivePermissions(
							id,
							"https://early.test",
						),
					),
				);
			const before = await decisions();
			assert.equal(before.flat().length, 5, "they may do something");
			// One that no role may have, which only the tables' owner can write.
			await owner`INSERT INTO auth_role_grant VALUES ('old', 'Bad Role', 'early:editor:use')`;
			await assert.rejects(
				migrate(),
				/bad_role_names: auth_role_grant has old 'Bad Role'$/,
			);
			assert.equal(
				(await owner`SELECT to_regclass('auth_role') AS made`)[0].made,
				null,
			);
			await owner`DELETE FROM auth_role_grant WHERE role = 'Bad Role'`;

			await migrate();
			assert.deepEqual(await decisions(), before);
			assert.deepEqual(
				(
					await owner`SELECT org_id, role, name, created_by FROM auth_role ORDER BY org_id, role COLLATE "C"`
				).map((row) => ({ ...row })),
				[
					...[
						...names,
						"bare",
						"bare-tab",
						"bare-hard",
						"bare-mark",
						"editor2",
						"owner",
						"unheld",
					]
						.sort()
						.map((role) => ["old", role]),
					["older", "gone"],
					["older", "runner"],
				].map(([org_id, role]) => ({
					org_id,
					role,
					name: role,
					created_by: null,
				})),
			);
			assert.deepEqual(
				(await owner`SELECT role FROM member ORDER BY id`).map((m) => m.role),
				[...held].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, role]) => role),
				"what people hold is as it was",
			);
		},
		20_000,
	);

	const { apps } = await seed();
	const { ownerCookie, gatewayToken } = await withGateway();
	await setCeiling("owner-user", "acme", { permissions: [stream] });
	const path = (role = "", org = "acme") =>
		`/v1/orgs/${org}/roles${role && `/${role}`}`;
	const send =
		(method: string) =>
		(to: string, sent: Record<string, string>, body?: unknown) =>
			call(method, to, { headers: as({ cookie: ownerCookie, ...sent }), body });
	const [put, remove, read] = [send("PUT"), send("DELETE"), send("GET")];
	const none = { "if-none-match": "*" };
	const any = { "if-match": "*" };
	const answered = async (r: Response, code = 200) =>
		(await json(await expect(r, code))) as Role;
	const list = async (query = "?limit=100", org = "acme") => {
		const answer = await json(
			await expect(await read(path("", org) + query, {}), 200),
		);
		return answer as { roles: Role[]; next: string | null };
	};
	const one = async (role: string) =>
		(await list()).roles.find((entry) => entry.role === role);
	const make = async (role: string, permissions: string[] = []) =>
		answered(await put(path(role), none, { permissions }), 201);
	const newest = async () => {
		const [row] = await owner`
			SELECT id, kind, actor, subject, detail FROM auth_audit ORDER BY id DESC LIMIT 1`;
		return { ...row };
	};
	const aliceMay = async () =>
		(await apps.effectivePermissions("alice", "https://gateway.test")).flatMap(
			(org) => org.permissions,
		);

	await scenario("an-org-has-the-built-in-roles-before-any-other", async () => {
		const { roles, next } = await list();
		assert.equal(next, null);
		assert.deepEqual(
			roles.map(({ etag, ...rest }) => {
				assert.match(etag, /^"[0-9a-f]{32}"$/);
				return rest;
			}),
			["admin", "auditor", "member", "owner"].map((role) => ({
				role,
				name: role,
				builtin: true,
				permissions: [],
				outside_ceiling: [],
				people: 0,
				agents: 0,
			})),
		);
		assert.equal((await list("", "platform-org")).roles[3].people, 1);
		assert.equal(
			await why(await read(path("", "nowhere"), {}), 404),
			"unknown_org",
		);
	});

	await scenario("a-role-is-made-renamed-and-replaced", async () => {
		const made = await put(path("crew"), none, {
			name: "Night Crew",
			permissions: [status, stream, stream],
		});
		const crew = await answered(made, 201);
		assert.deepEqual(crew, {
			role: "crew",
			name: "Night Crew",
			builtin: false,
			permissions: [stream, status],
			outside_ceiling: [status],
			people: 0,
			agents: 0,
			etag: crew.etag,
		});
		assert.deepEqual(await one("crew"), crew);
		const row = await newest();
		assert.deepEqual(
			[row.kind, row.actor, row.subject, row.detail],
			[
				"org.role_grants",
				"user:owner-user",
				"role:acme/crew",
				{
					org: "acme",
					permissions: [stream, status],
					previous: [],
					created: true,
				},
			],
		);
		// The name stays when none is sent, and the tag is of both.
		const less = await answered(
			await put(
				path("crew"),
				{ "if-match": crew.etag },
				{ permissions: [stream] },
			),
		);
		assert.equal(less.name, "Night Crew");
		assert.notEqual(less.etag, crew.etag);
		assert.deepEqual((await newest()).detail, {
			org: "acme",
			permissions: [stream],
			previous: [stream, status],
		});
		const renamed = await answered(
			await put(
				path("crew"),
				{ "if-match": less.etag },
				{
					name: "Day Crew",
					permissions: [stream],
				},
			),
		);
		assert.equal(renamed.name, "Day Crew");
		assert.notEqual(renamed.etag, less.etag);
		assert.deepEqual((await newest()).detail, {
			org: "acme",
			permissions: [stream],
			previous: [stream],
			renamed: true,
		});
		const [stored] = await owner`
			SELECT name, created_by FROM auth_role WHERE org_id='acme' AND role='crew'`;
		assert.deepEqual(
			{ ...stored },
			{ name: "Day Crew", created_by: "owner-user" },
		);
		assert.equal(
			(await make("plain")).name,
			"plain",
			"without a name, its key",
		);
		assert.deepEqual(
			(await list("?limit=100", "platform-org")).roles.length,
			4,
			"another org has none of it",
		);
	});

	await scenario("a-change-that-changes-nothing-writes-nothing", async () => {
		const before = await newest();
		const crew = await one("crew");
		for (const body of [
			{ permissions: [stream] },
			{ permissions: [stream, stream], name: "Day Crew" },
		])
			assert.deepEqual(
				await answered(await put(path("crew"), any, body)),
				crew,
			);
		await answered(await put(path("admin"), any, { permissions: [] }));
		assert.deepEqual(
			await json(
				await expect(
					await put("/v1/orgs/acme/ceiling", any, { permissions: [stream] }),
					200,
				),
			),
			{
				...(await json(await read("/v1/orgs/acme/ceiling", {}))),
				takes_effect: [],
			},
		);
		assert.deepEqual(await newest(), before);
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM auth_role WHERE role='admin'`,
			),
			0,
		);
	});

	await scenario("a-name-is-for-people-to-read", async () => {
		const before = await newest();
		for (const name of [
			"",
			" ",
			" x",
			"x ",
			"x\u00a0",
			"a\nb",
			"a\0b",
			"a\u0085b",
			"a\u2028b",
			"crew\u200b",
			"\u202ewerc",
			"a\u2066b",
			"a\u061cb",
			"\u3164",
			"crew\u034f",
			"\u200d",
			"\ufe0f \u200c",
			"\ud83d",
			"n".repeat(65),
			null,
			7,
			["x"],
		])
			assert.equal(
				await why(await put(path("crew"), any, { name, permissions: [] }), 400),
				"invalid_name",
				JSON.stringify(name),
			);
		assert.deepEqual(await newest(), before);
		// 64 characters, each of them two halves.
		for (const name of [
			"🦉".repeat(64),
			"n",
			"Grüße, Team 7 (night)",
			"می\u200cخواهم 👩\u200d🚀 ❤\ufe0f",
		])
			assert.equal(
				(
					await answered(
						await put(path("plain"), any, { name, permissions: [] }),
					)
				).name,
				name,
			);
	});

	await scenario(
		"a-role-that-is-built-in-keeps-its-name-and-stays",
		async () => {
			const before = await newest();
			for (const name of ["Boss", "owner"])
				assert.equal(
					await why(
						await put(path("owner"), any, { name, permissions: [] }),
						400,
					),
					"builtin_role",
				);
			assert.equal(
				await why(await remove(path("owner"), any), 400),
				"builtin_role",
			);
			assert.equal(
				await why(
					await put(path("owner"), none, { permissions: [stream] }),
					412,
				),
				"precondition_failed",
				"it is there without a row",
			);
			assert.deepEqual(await newest(), before);
			const { etag } = (await one("auditor")) as Role;
			const granted = await answered(
				await put(
					path("auditor"),
					{ "if-match": etag },
					{ permissions: [stream] },
				),
			);
			assert.deepEqual(
				[granted.name, granted.permissions],
				["auditor", [stream]],
			);
			assert.deepEqual((await newest()).detail, {
				org: "acme",
				permissions: [stream],
				previous: [],
			});
			assert.equal(
				(await list()).roles.filter(({ role }) => role === "auditor").length,
				1,
				"listed once, with a row too",
			);
			// With a row it is as fixed as without.
			assert.equal(
				await why(await remove(path("auditor"), any), 400),
				"builtin_role",
			);
			await setRoleGrants("owner-user", "acme", "auditor", []);
		},
	);

	await scenario("a-change-says-what-it-is-a-change-of", async () => {
		const crew = (await one("crew")) as Role;
		const ceiling = "/v1/orgs/acme/ceiling";
		const { etag } = await json(await read(ceiling, {}));
		const stale = `"${"0".repeat(32)}"`;
		const before = await newest();
		const grants = { permissions: [status] };
		for (const change of [
			(sent: Record<string, string>) => put(path("crew"), sent, grants),
			(sent: Record<string, string>) => remove(path("crew"), sent),
			(sent: Record<string, string>) => put(ceiling, sent, grants),
		]) {
			assert.equal(await why(await change({}), 428), "precondition_required");
			for (const sent of [
				{ ...any, ...none },
				{ "if-none-match": crew.etag },
				{ "if-none-match": "" },
			])
				assert.equal(
					await why(await change(sent), 400),
					"invalid_precondition",
				);
			for (const sent of [
				none,
				{ "if-match": stale },
				{ "if-match": "" },
				{ "if-match": crew.etag.replaceAll('"', "") },
				{ "if-match": `W/${crew.etag}` },
				// Another thing's.
				{
					"if-match": change.toString().includes("ceiling")
						? crew.etag
						: String(etag),
				},
			])
				assert.equal(
					await why(await change(sent), 412),
					"precondition_failed",
					JSON.stringify(sent),
				);
		}
		for (const change of [
			() => put(path("nobody"), any, grants),
			() => put(path("nobody"), { "if-match": crew.etag }, grants),
			() => remove(path("nobody"), any),
			() => remove(path("nobody"), none),
		])
			assert.equal(await why(await change(), 404), "unknown_role");
		// It is input: before what is there, after who asks.
		assert.equal(
			await why(await put(path("crew", "nowhere"), {}, grants), 428),
			"precondition_required",
		);
		assert.equal(
			await why(await put(path("Crew", "nowhere"), {}, {}), 400),
			"invalid_role",
		);
		assert.equal(
			await why(await remove(path("Crew"), any), 400),
			"invalid_role",
		);
		for (const change of [
			put(path("crew", "nowhere"), any, grants),
			remove(path("crew", "nowhere"), any),
		])
			assert.equal(await why(await change, 404), "unknown_org");
		assert.equal(
			await why(await put(path("crew"), any, { permissions: "x" }), 400),
			"invalid_permissions",
		);
		assert.equal(
			await why(await put(path("crew"), any, { name: "No List" }), 400),
			"invalid_permissions",
			"never taken for an empty one",
		);
		assert.deepEqual(await newest(), before);
	});

	await scenario("only-a-platform-owner-changes-roles", async () => {
		await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('beta', 'Beta', 'beta', now())`;
		await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m1', 'beta', 'alice', 'owner', now())`;
		await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m2', 'acme', 'bob', 'admin,owner', now())`;
		const before = await rows(owner`SELECT count(*)::int AS n FROM auth_role`);
		// An org's own owner and admin, a member, and another org's owner.
		for (const [who, runs] of [
			["alice", "beta"],
			["bob", "acme"],
		]) {
			const headers = as({ cookie: await cookie(who), ...any });
			for (const org of ["acme", "beta"])
				for (const [method, to] of [
					["GET", path("", org)],
					["PUT", path("crew", org)],
					["DELETE", path("crew", org)],
					["GET", `/v1/orgs/${org}/ceiling`],
					["PUT", `/v1/orgs/${org}/ceiling`],
				]) {
					const body = method === "PUT" ? { permissions: [] } : undefined;
					const got = await call(method, to, { headers, body });
					const reads = method === "GET" && to.endsWith("/roles");
					// Who runs the org sees its roles, or they could give none.
					if (reads && runs === org) await expect(got, 200);
					else
						assert.equal(
							await why(got, 403),
							reads ? "org_admin_required" : "platform_owner_required",
							`${who} ${method} ${to}`,
						);
				}
		}
		for (const from of ["https://foreign.invalid", "null"])
			assert.equal(
				await why(await remove(path("crew"), { ...any, origin: from }), 403),
				"origin_denied",
			);
		assert.equal(
			await rows(owner`SELECT count(*)::int AS n FROM auth_role`),
			before,
		);
		await owner`DELETE FROM member WHERE id IN ('m1', 'm2')`;
	});

	await scenario("a-grant-names-what-an-app-has", async () => {
		const later = ["gateway:later:use", "nobody:later:use"];
		const before = await newest();
		const refused = await put(path("engineer"), none, {
			permissions: [stream, ...later],
		});
		assert.deepEqual(await json(await expect(refused, 409)), {
			error: "unknown_permission",
			permissions: later,
		});
		assert.deepEqual(await newest(), before);
		assert.equal(await one("engineer"), undefined, "nor was the role made");
		// The app has it now. Nobody granted it, so nobody gets it.
		await setCeiling("owner-user", "acme", { permissions: [stream, ...later] });
		await expect(
			await manifest(
				gatewayToken,
				"gateway",
				{ permissions: [stream, status, later[0]] },
				"*",
			),
			200,
		);
		assert.deepEqual(await aliceMay(), []);
		await make("engineer", [stream]);
		assert.deepEqual(await aliceMay(), [stream]);
		// One whose permission went away: it may stay as it is, or go.
		await grantUnregistered("acme", "engineer", "gateway:old:use");
		await answered(
			await put(path("engineer"), any, {
				permissions: ["gateway:old:use", stream],
			}),
		);
		assert.equal(
			await why(
				await put(path("engineer"), any, {
					name: "Engineer",
					permissions: ["gateway:old:use", stream],
				}),
				409,
			),
			"unknown_permission",
		);
		await answered(await put(path("engineer"), any, { permissions: [stream] }));
	});

	await scenario("a-ceiling-says-what-it-switched-on", async () => {
		const ceiling = "/v1/orgs/acme/ceiling";
		const set = async (permissions: string[], etag = "*") =>
			json(
				await expect(
					await put(ceiling, { "if-match": etag }, { permissions }),
					200,
				),
			);
		await set([]);
		// What another org grants, and may grant, is not counted here.
		await setRoleGrants("owner-user", "beta", "sailor", [stream, status]);
		await setCeiling("owner-user", "beta", { permissions: [status] });
		await setRoleGrants("owner-user", "acme", "crew", [stream, status]);
		await grantUnregistered("acme", "crew", "gateway:old:use");
		assert.deepEqual((await one("crew"))?.outside_ceiling, [
			stream,
			status,
			"gateway:old:use",
		]);
		const first = await set([stream]);
		assert.deepEqual(first.takes_effect, [
			{ role: "crew", permission: stream },
			{ role: "engineer", permission: stream },
		]);
		const all = [
			stream,
			status,
			"gateway:old:use",
			"gateway:unheard:of",
		].sort();
		const second = await set(all, String(first.etag));
		assert.deepEqual(second, {
			org: "acme",
			permissions: all,
			etag: second.etag,
			takes_effect: [{ role: "crew", permission: status }],
		});
		assert.deepEqual((await newest()).detail, {
			org: "acme",
			permissions: all,
			previous: [stream],
		});
		assert.deepEqual((await one("crew"))?.outside_ceiling, []);
		const { takes_effect, ...now } = second;
		assert.deepEqual(await json(await read(ceiling, {})), now);
		assert.deepEqual(
			(await set([stream])).takes_effect,
			[],
			"nothing by lowering",
		);
		await setRoleGrants("owner-user", "acme", "crew", [stream]);
		await setCeiling("owner-user", "beta", { permissions: [] });
		await owner`DELETE FROM auth_role WHERE org_id='beta'`;
	});

	await scenario("a-role-says-who-holds-it", async () => {
		const held = async () => {
			const { people, agents } = (await one("crew")) as Role;
			return [people, agents];
		};
		assert.deepEqual(await held(), [0, 0]);
		await owner`UPDATE member SET role=' crew,\tengineer, crew ' WHERE "userId"='alice'`;
		await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m2', 'acme', 'bob', 'crew', now())`;
		assert.deepEqual(await held(), [2, 0], "each person once, padded or not");
		const { id } = await apps.createAgent(await who("owner-user"), "acme", {
			name: "hand",
		});
		await apps.setAgentRoles(await who("owner-user"), "acme", id, {
			roles: ["crew"],
		});
		assert.deepEqual(await held(), [2, 1]);
		assert.equal((await list("", "beta")).roles.length, 4);
		// An agent of another org with a role of the same key, and two people whose
		// roles are written the same.
		await setRoleGrants("owner-user", "beta", "crew", []);
		const theirs = await apps.createAgent(await who("owner-user"), "beta", {
			name: "hand",
		});
		await apps.setAgentRoles(await who("owner-user"), "beta", theirs.id, {
			roles: ["crew"],
		});
		await owner`UPDATE member SET role='crew' WHERE "organizationId"='acme' AND "userId" IN ('alice', 'bob')`;
		assert.deepEqual(await held(), [2, 1]);
		await apps.setAgentRoles(await who("owner-user"), "beta", theirs.id, {
			roles: [],
		});
		await owner`DELETE FROM auth_role WHERE org_id='beta'`;
		assert.deepEqual(
			await json(await expect(await remove(path("crew"), any), 409)),
			{ error: "role_in_use", people: 2, agents: 1 },
		);
		await owner`UPDATE member SET role='engineer' WHERE "organizationId"='acme'`;
		assert.deepEqual(
			await json(await expect(await remove(path("crew"), any), 409)),
			{ error: "role_in_use", people: 0, agents: 1 },
		);
		await owner`UPDATE member SET role='crew2' WHERE "userId"='alice'`;
		await apps.setAgentRoles(await who("owner-user"), "acme", id, {
			roles: [],
		});
		assert.deepEqual(await held(), [0, 0]);
		await owner`UPDATE member SET role='crew' WHERE "userId"='bob' AND "organizationId"='acme'`;
		assert.deepEqual(
			await json(await expect(await remove(path("crew"), any), 409)),
			{ error: "role_in_use", people: 1, agents: 0 },
		);
		await owner`UPDATE member SET role='engineer' WHERE "userId"='bob' AND "organizationId"='acme'`;
	});

	await scenario(
		"a-role-made-again-is-held-by-nobody-who-can-act",
		async () => {
			const agent = async (name: string) =>
				(await apps.createAgent(await who("owner-user"), "acme", { name })).id;
			const id = await agent("retired");
			await apps.setAgentRoles(await who("owner-user"), "acme", id, {
				roles: ["crew"],
			});
			await apps.disableAgent(await who("owner-user"), "acme", id);
			const crew = (await one("crew")) as Role;
			assert.equal(crew.agents, 0, "a disabled agent holds nothing");
			assert.deepEqual(
				await json(
					await expect(
						await remove(path("crew"), { "if-match": crew.etag }),
						200,
					),
				),
				{ deleted: "crew" },
			);
			const row = await newest();
			assert.deepEqual(
				[row.kind, row.subject, row.detail],
				[
					"org.role_delete",
					"role:acme/crew",
					{ org: "acme", previous: [stream] },
				],
			);
			assert.equal(await one("crew"), undefined);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_role_grant WHERE role='crew' AND org_id='acme'`,
				),
				0,
				"its grants went with it",
			);
			const other = await agent("other");
			assert.deepEqual(
				await json(
					await expect(
						await put(
							`/v1/orgs/acme/agents/${other}/roles`,
							{},
							{
								roles: ["admin", "crew", "engineer", "never"],
							},
						),
						409,
					),
				),
				{ error: "unknown_role", roles: ["crew", "never"] },
			);
			await apps.setAgentRoles(await who("owner-user"), "acme", other, {
				roles: ["admin"],
			});
			const again = await make("crew", [stream]);
			assert.deepEqual([again.people, again.agents], [0, 0]);
			await assert.rejects(
				apps.agentPermissions(
					await who("owner-user"),
					"acme",
					id,
					new URLSearchParams({ audience: "https://gateway.test" }),
				),
				/agent_disabled/,
			);
			await assert.rejects(
				apps.setAgentRoles(await who("owner-user"), "acme", id, {
					roles: ["crew"],
				}),
				/agent_disabled/,
			);
			// Another org's role is none here.
			await setRoleGrants("owner-user", "beta", "theirs", []);
			await assert.rejects(
				apps.setAgentRoles(await who("owner-user"), "acme", other, {
					roles: ["theirs"],
				}),
				/unknown_role/,
			);
		},
	);

	await scenario("two-saves-of-one-version-are-one-save", async () => {
		const { etag } = (await one("crew")) as Role;
		const save = (permissions: string[]) => () =>
			put(path("crew"), { "if-match": etag }, { permissions });
		const answers = await overlap("auth_audit", [save([status]), save([])]);
		assert.equal((await answered(answers[0])).etag, (await one("crew"))?.etag);
		assert.equal(await why(answers[1], 412), "precondition_failed");
		assert.deepEqual((await one("crew"))?.permissions, [status]);
		const create = () => put(path("both"), none, { permissions: [] });
		assert.deepEqual(
			(await overlap("auth_audit", [create, create])).map((r) => r.status),
			[201, 412],
		);
		const now = await json(await read("/v1/orgs/acme/ceiling", {}));
		const raise = (permissions: string[]) => () =>
			put(
				"/v1/orgs/acme/ceiling",
				{ "if-match": String(now.etag) },
				{ permissions },
			);
		assert.deepEqual(
			(await overlap("auth_audit", [raise([]), raise([status])])).map(
				(r) => r.status,
			),
			[200, 412],
		);
	});

	await scenario(
		"a-grant-and-the-removal-of-its-permission-never-both-succeed",
		async () => {
			const later = "gateway:later:use";
			const all = [stream, status, later];
			const grant = () => put(path("both"), any, { permissions: [later] });
			const without = () =>
				manifest(
					gatewayToken,
					"gateway",
					{ permissions: [stream, status] },
					"*",
				);
			const [granted, kept] = await overlap("auth_audit", [grant, without]);
			await expect(granted, 200);
			assert.deepEqual(await json(await expect(kept, 409)), {
				error: "removal_unconfirmed",
				permissions: [later],
			});
			await setRoleGrants("owner-user", "acme", "both", []);
			const [gone, refused] = await overlap("auth_audit", [without, grant]);
			await expect(gone, 200);
			assert.deepEqual(await json(await expect(refused, 409)), {
				error: "unknown_permission",
				permissions: [later],
			});
			assert.deepEqual((await one("both"))?.permissions, []);
			await expect(
				await manifest(gatewayToken, "gateway", { permissions: all }, "*"),
				200,
			);
		},
	);

	await scenario(
		"a-grant-does-not-count-an-app-it-has-not-locked",
		async () => {
			const early = "late:shape:read";
			// Added, with a permission, while the grant waits for another app.
			const answer = await during(
				(tx) => tx`SELECT 1 FROM auth_app WHERE app='gateway' FOR UPDATE`,
				() => put(path("both"), any, { permissions: [stream, early] }),
				async (tx) => {
					await tx`
					INSERT INTO "oauthResource"(id, identifier, name, "accessTokenTtl", disabled) VALUES ('late', 'https://late.test', 'late', 300, false)`;
					await tx`
					INSERT INTO "oauthClient"(id, "clientId", "clientSecret", name, "redirectUris") VALUES ('late', 'late-client', 'x', 'late', '[]')`;
					await tx`INSERT INTO auth_app(app, audience, client_id) VALUES ('late', 'https://late.test', 'late-client')`;
					await tx`INSERT INTO auth_permission VALUES ('late', ${early})`;
				},
			);
			assert.deepEqual(await json(await expect(answer, 409)), {
				error: "unknown_permission",
				permissions: [early],
			});
			const again = await put(path("both"), any, { permissions: [early] });
			assert.deepEqual((await answered(again)).permissions, [early]);
			await setRoleGrants("owner-user", "acme", "both", []);
		},
	);

	await scenario("no-role-is-given-while-it-is-deleted", async () => {
		const { id } = await apps.createAgent(await who("owner-user"), "acme", {
			name: "racer",
		});
		const give = () =>
			put(`/v1/orgs/acme/agents/${id}/roles`, {}, { roles: ["both"] });
		const end = () => remove(path("both"), any);
		const [given, kept] = await overlap("auth_audit", [give, end]);
		await expect(given, 200);
		assert.equal(await why(kept, 409), "role_in_use");
		await apps.setAgentRoles(await who("owner-user"), "acme", id, {
			roles: [],
		});
		const [gone, refused] = await overlap("auth_audit", [end, give]);
		await expect(gone, 200);
		assert.equal(await why(refused, 409), "unknown_role");
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM auth_agent_role WHERE agent_id=${id}`,
			),
			0,
		);
	});

	await scenario("who-waits-for-an-org-is-asked-again", async () => {
		const { id } = await apps.createAgent(await who("owner-user"), "acme", {
			name: "waits",
		});
		await setRoleGrants("owner-user", "acme", "spare", []);
		const bob = await cookie("bob");
		const changes: [string, string, unknown][] = [
			["PUT", path("crew"), { permissions: [] }],
			["DELETE", path("spare"), undefined],
			["PUT", "/v1/orgs/acme/ceiling", { permissions: [status, stream] }],
			["PUT", `/v1/orgs/acme/agents/${id}/roles`, { roles: ["crew"] }],
		];
		const state = async () =>
			JSON.stringify(
				await Promise.all([
					owner`SELECT * FROM auth_role ORDER BY 1, 2`,
					owner`SELECT * FROM auth_role_grant ORDER BY 1, 2, 3`,
					owner`SELECT * FROM auth_org_ceiling ORDER BY 1, 2`,
					owner`SELECT * FROM auth_agent_role ORDER BY 1, 2`,
				]),
			);
		const before = await state();
		for (const [method, to, body] of changes) {
			const ask = (session: string) =>
				call(method, to, { headers: as({ cookie: session, ...any }), body });
			try {
				const answer = await during(
					orgLock("acme"),
					() => ask(ownerCookie),
					() =>
						owner`UPDATE member SET role='member' WHERE "userId"='owner-user'`,
				);
				assert.equal(await why(answer, 403), "platform_owner_required", to);
			} finally {
				await owner`UPDATE member SET role='owner' WHERE "userId"='owner-user'`;
			}
			// The lock is held until the answer is there.
			await owner.begin(async (tx) => {
				await orgLock("acme")(tx);
				assert.equal(await why(await ask(bob), 403), "platform_owner_required");
			});
		}
		assert.equal(await state(), before);
	});

	await scenario("who-waits-too-long-is-told-to-try-again", async () => {
		await owner.begin(async (tx) => {
			await orgLock("acme")(tx);
			const since = Date.now();
			assert.equal(
				await why(await put(path("crew"), any, { permissions: [] }), 503),
				"unavailable",
			);
			const took = Date.now() - since;
			// `lock_timeout`: `statement_timeout` would be three seconds.
			assert.ok(took > 1_900 && took < 2_800, `${took} ms`);
		});
	});

	await scenario("the-list-has-pages-in-the-order-of-the-keys", async () => {
		const keys = ["a", "a-1", "a_b", "a1", "ab", "n", "z"];
		for (const key of keys) await make(key);
		const every = (await list()).roles.map(({ role }) => role);
		assert.deepEqual(every, [...every].sort());
		for (const key of [...keys, "admin", "auditor", "member", "owner"])
			assert.ok(every.includes(key), key);
		const seen: string[] = [];
		let after = "";
		for (;;) {
			const { roles, next } = await list(`?limit=2${after}`);
			assert.ok(roles.length <= 2 && seen.length < 50);
			seen.push(...roles.map(({ role }) => role));
			if (!next) break;
			after = `&after=${next}`;
		}
		assert.deepEqual(seen, every);
		assert.equal(
			await why(await read(`${path()}?limit=0`, {}), 400),
			"invalid_limit",
		);
	});

	await scenario("a-list-is-of-one-moment", async () => {
		const before = JSON.stringify(await list());
		const answer = await during(
			(tx) => tx`LOCK TABLE auth_role IN ACCESS EXCLUSIVE MODE`,
			() => read(`${path()}?limit=100`, {}),
			async (tx) => {
				await tx`UPDATE auth_role SET name='Newer'`;
				await owner`UPDATE member SET role='crew' WHERE "userId"='alice'`;
			},
		);
		assert.equal(await (await expect(answer, 200)).text(), before);
		assert.notEqual(JSON.stringify(await list()), before, "it changed");
	});

	await scenario("an-org-has-at-most-128-roles-of-its-own", async () => {
		await owner`DELETE FROM auth_role WHERE org_id='beta'`;
		await owner`INSERT INTO auth_role(org_id, role, name) SELECT 'beta', 'r' || i, 'r' || i FROM generate_series(1, 127) i`;
		// One that is built in has a row, and does not count.
		await setRoleGrants("owner-user", "beta", "admin", [stream]);
		await expect(
			await put(path("last", "beta"), none, { permissions: [] }),
			201,
		);
		const full = await put(path("more", "beta"), none, { permissions: [] });
		assert.deepEqual(await json(await expect(full, 409)), {
			error: "role_limit",
			max: 128,
		});
		await expect(
			await put(path("owner", "beta"), any, { permissions: [stream] }),
			200,
		);
		await expect(
			await put(path("r1", "beta"), any, { permissions: [stream] }),
			200,
		);
		await expect(await remove(path("r1", "beta"), any), 200);
		await expect(
			await put(path("more", "beta"), none, { permissions: [] }),
			201,
		);
	});

	await scenario("the-runtime-role-only-renames-a-role", async () => {
		for (const change of [
			"UPDATE auth_role SET role='x' WHERE false",
			"UPDATE auth_role SET org_id='x' WHERE false",
			"UPDATE auth_role SET created_by='x' WHERE false",
			"TRUNCATE auth_role CASCADE",
		])
			assert.equal(
				await sqlState(() => runtime.unsafe(change)),
				"42501",
				change,
			);
		for (const [role, code] of [
			["Bad Role", "23514"],
			["nobody", "23503"],
		])
			assert.equal(
				await sqlState(() =>
					code === "23514"
						? runtime`INSERT INTO auth_role(org_id, role, name) VALUES ('acme', ${role}, 'x')`
						: runtime`INSERT INTO auth_role_grant VALUES ('acme', ${role}, ${stream})`,
				),
				code,
			);
	});

	const [{ deadlocks }] = await owner`
		SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname=current_database()`;
	assert.equal(deadlocks, 0, "nothing waited in a circle");
});
