import assert from "node:assert/strict";
import { ORG as KERNEL_ORG } from "../../../packages/agents/src/http";
import { issuerTokens } from "../../../packages/core-auth/src/issuer-tokens";
import { gatewayStore } from "../../../packages/core-auth/src/store";
import { configuredIntegration } from "../../toolgw/src/integrations";
import { authApps } from "./apps";
import { ORG, Refused } from "./area";
import {
	aliceRole,
	badNames,
	call,
	check,
	cookie,
	during,
	everything,
	expect,
	grantUnregistered,
	handedOut,
	json,
	live,
	machine,
	orgLock,
	origin,
	overlap,
	owner,
	pass,
	roleName,
	rows,
	runtime,
	runtimeSql,
	scenario,
	secret,
	setCeiling,
	setRoleGrants,
	sqlState,
	start,
	userToken,
	who,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import { hashClientSecret } from "./issuer";

await check(async () => {
	const { apps, bootstrap } = await start();
	const { gateway, gatewayToken } = await withGateway();

	// Grants: role grants ∩ catalog ∩ ceiling, fail closed without a ceiling.
	const grants = ["gateway:llm:stream", "gateway:mcp:status"];
	await assert.rejects(
		setRoleGrants("alice", "acme", "engineer", grants),
		(e: unknown) => e instanceof Refused && e.status === 403,
	);
	await setRoleGrants("owner-user", "acme", "engineer", grants);
	await grantUnregistered("acme", "engineer", "gateway:unregistered:thing");
	await assert.rejects(
		setCeiling("owner-user", "acme", {
			permissions: ["gateway:llm:stream", "bad permission"],
		}),
		(e: unknown) => e instanceof Refused && e.status === 400,
	);
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
		"no ceiling row means nothing",
	);
	await setCeiling("owner-user", "acme", {
		permissions: ["gateway:llm:stream"],
	});
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
	);
	// Role names match whole, never by prefix: a grant on `engineer` must not
	// reach a member whose role is `engineer2`. A member may hold several.
	await setRoleGrants("owner-user", "acme", "viewer", ["gateway:llm:stream"]);
	await aliceRole("engineer2");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
	);
	await aliceRole("engineer ,viewer");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
	);
	// Role names are tokenized as everywhere else: comma-separated, each
	// trimmed of whitespace (tabs too); an inner space is part of the name.
	await aliceRole("\tviewer\t");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
		"a tab-padded role",
	);
	await aliceRole("engi neer");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
		"an inner space is not removed",
	);
	// One snapshot for both reads: a membership revoke and a grant change
	// committed between them never mix into authority the user did not hold
	// at any one instant.
	await aliceRole("viewer");
	let between = false;
	const snapshotApps = authApps(runtimeSql, {
		issuerOrigin: origin,
		hashSecret: (v) => Promise.resolve(hashClientSecret(secret, v)),
		afterMembershipRead: async () => {
			between = true;
			await aliceRole("engi neer");
			await setRoleGrants("owner-user", "acme", "viewer", [
				"gateway:llm:stream",
				"gateway:mcp:status",
			]);
			await setCeiling("owner-user", "acme", {
				permissions: ["gateway:llm:stream", "gateway:mcp:status"],
			});
		},
	});
	assert.deepEqual(
		await snapshotApps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
		"one snapshot across both reads",
	);
	assert.ok(between, "the change landed between the reads");
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
		"and was committed",
	);
	await setRoleGrants("owner-user", "acme", "viewer", ["gateway:llm:stream"]);
	await setCeiling("owner-user", "acme", {
		permissions: ["gateway:llm:stream"],
	});
	await aliceRole("engineer");
	assert.deepEqual(
		await apps.effectivePermissions("bob", "https://gateway.test"),
		[],
	);
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://console.test"),
		[],
	);
	// Malformed input is refused at the store, whatever the route.
	const refused = (run: Promise<unknown>, status: number) =>
		assert.rejects(
			run,
			(e: unknown) => e instanceof Refused && e.status === status,
		);
	await refused(
		apps.registerManifest(
			gateway.client_id,
			{ permissions: "gateway:llm:stream" },
			"*",
		),
		400,
	);
	await refused(
		apps.registerManifest(gateway.client_id, { permissions: [42] }, "*"),
		400,
	);
	await refused(
		apps.registerManifest(
			gateway.client_id,
			{
				permissions: ["gateway:llm:stream"],
				confirm_removals: "gateway:mcp:status",
			},
			"*",
		),
		400,
	);
	await refused(
		apps.registerManifest("not-a-client", { permissions: [] }, "*"),
		403,
	);
	await refused(
		setCeiling("owner-user", "no-such-org", { permissions: [] }),
		404,
	);
	await refused(
		setCeiling("owner-user", "'; DROP TABLE member; --", {
			permissions: [],
		}),
		400,
	);
	await refused(setRoleGrants("owner-user", "acme", "Bad Role", []), 400);
	pass("grants-role-intersected-by-catalog-and-ceiling");

	const stream = "gateway:llm:stream";
	const status = "gateway:mcp:status";
	for (const [name, set, stored] of [
		[
			"ceiling",
			(list: string[], by = "owner-user") =>
				setCeiling(by, "acme", { permissions: list }),
			() => owner`SELECT permission FROM auth_org_ceiling WHERE org_id='acme'`,
		],
		[
			"role-grants",
			(list: string[], by = "owner-user") =>
				setRoleGrants(by, "acme", "crew", list),
			() =>
				owner`SELECT permission FROM auth_role_grant WHERE org_id='acme' AND role='crew'`,
		],
	] as const) {
		const held = orgLock("acme");
		const denied = (e: unknown) =>
			e instanceof Refused && e.reason === "platform_owner_required";
		const now = async () => (await stored()).map((row) => row.permission);

		await scenario(`${name}-set-twice-at-once-is-the-later-one`, async () => {
			await set([]);
			// Never both lists together: neither owner asked for that.
			await overlap<unknown>("auth_audit", [
				() => set([stream]),
				() => set([status]),
			]);
			assert.deepEqual(await now(), [status]);
		});

		await scenario(`${name}-refuses-an-owner-demoted-meanwhile`, async () => {
			await set([stream]);
			try {
				await assert.rejects(
					during<unknown>(
						held,
						() => set([status]),
						() =>
							owner`UPDATE member SET role='member' WHERE "userId"='owner-user'`,
					),
					denied,
				);
			} finally {
				await owner`UPDATE member SET role='owner' WHERE "userId"='owner-user'`;
			}
			assert.deepEqual(await now(), [stream], "nothing written");
		});

		await scenario(`${name}-never-makes-a-stranger-wait`, () =>
			// The lock is held until the answer is there.
			owner.begin(async (tx) => {
				await held(tx);
				await assert.rejects(set([status], "bob"), denied);
			}),
		);
	}

	const set = (org: string, list: string[]) => () =>
		setCeiling("owner-user", org, { permissions: list });
	const ceilings = async () =>
		(
			await owner`SELECT org_id, permission FROM auth_org_ceiling ORDER BY 1, 2`
		).map((row) => `${row.org_id} ${row.permission}`);

	await scenario("owners-who-change-two-orgs-do-not-wait", async () => {
		await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('beta', 'Beta', 'beta', now())`;
		// As one of them holds the platform org while they change something.
		await owner.begin(async (tx) => {
			await tx`SELECT pg_advisory_xact_lock_shared(hashtextextended('stellarc-auth:org:platform-org', 0))`;
			await set("acme", [stream])();
			await set("beta", [status])();
		});
		assert.deepEqual(await ceilings(), [`acme ${stream}`, `beta ${status}`]);
	});

	await scenario("a-change-to-the-platform-org-is-alone", async () => {
		// It holds nothing of that org while it waits for it. Two that held it shared
		// already would each keep the other from going on.
		let held = -1;
		await during(
			(tx) =>
				tx`SELECT pg_advisory_xact_lock_shared(hashtextextended('stellarc-auth:org:platform-org', 0))`,
			set("platform-org", ["gateway:any:use"]),
			async () => {
				held = await rows(owner`
					SELECT count(*)::int AS n FROM pg_locks JOIN pg_stat_activity USING (pid)
					WHERE locktype='advisory' AND granted AND usename=${roleName}`);
			},
		);
		assert.equal(held, 0);
		const [first, second] = await overlap("auth_audit", [
			set("platform-org", [stream]),
			set("platform-org", [status]),
		]);
		assert.deepEqual(
			[first.permissions, second.permissions],
			[[stream], [status]],
		);
		// It waits for a change to another org, and that one for it.
		await overlap("auth_audit", [
			set("platform-org", []),
			set("acme", [status]),
		]);
		await overlap("auth_audit", [
			set("acme", []),
			set("platform-org", [stream]),
		]);
		assert.deepEqual(await ceilings(), [
			`beta ${status}`,
			`platform-org ${stream}`,
		]);
	});

	// From here on: which orgs there are.
	const people: Record<string, string> = {
		olga: "owner",
		adam: "admin",
		audie: "auditor",
		pete: "member",
	};
	for (const user of [...Object.keys(people), "bo", "carl", "zoe"])
		await owner`
			INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt")
			VALUES (${user}, ${`${user} person`}, ${`${user}@identity.invalid`}, true, now())`;
	const join = (user: string, org: string, role: string) =>
		owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			VALUES (${`${org}-${user}`}, ${org}, ${user}, ${role}, now())
			ON CONFLICT ("organizationId", "userId") DO UPDATE SET role=excluded.role`;
	for (const [user, role] of Object.entries(people))
		await join(user, "acme", role);
	await join("carl", "beta", "admin");
	/** Someone who is a platform owner and an admin of acme. */
	const both = async () => {
		await join("bo", "platform-org", "owner");
		await join("bo", "acme", "admin");
	};
	await both();

	type Org = { id: string; name: string; created_at: string; etag: string };
	const any = { "if-match": "*" };
	const sessions = new Map<string, string>();
	const send = async (
		by: string,
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) => {
		const session = sessions.get(by) ?? (await cookie(by));
		sessions.set(by, session);
		return call(method, path, {
			headers: { origin, cookie: session, ...headers },
			body,
		});
	};
	const make = (by: string, body: unknown) =>
		send(by, "POST", "/v1/orgs", body);
	const rename = (
		by: string,
		name: unknown,
		org = "acme",
		sent: Record<string, string> = any,
	) => send(by, "PATCH", `/v1/orgs/${org}`, { name }, sent);
	const org = async (r: Response, status = 200) =>
		(await json(await expect(r, status))) as Org;
	const see = async (id: string) =>
		org(await send("owner-user", "GET", `/v1/orgs/${id}`));
	const newest = async () => {
		const [{ id, at, ...row }] = await owner`
			SELECT * FROM auth_audit ORDER BY id DESC LIMIT 1`;
		return row;
	};
	const last = async () =>
		String((await owner`SELECT max(id) AS id FROM auth_audit`)[0].id);

	await scenario("a-platform-owner-makes-an-org", async () => {
		const made = await org(
			await make("owner-user", { name: "Lantern Works" }),
			201,
		);
		assert.deepEqual(Object.keys(made), ["id", "name", "created_at", "etag"]);
		assert.match(made.id, /^[0-9a-f]{32}$/);
		assert.equal(made.name, "Lantern Works");
		assert.ok(Math.abs(Date.parse(made.created_at) - Date.now()) < 60_000);
		assert.equal(new Date(made.created_at).toISOString(), made.created_at);
		assert.deepEqual(await see(made.id), made);
		assert.deepEqual(await newest(), {
			actor: "user:owner-user",
			kind: "org.create",
			subject: `org:${made.id}`,
			org_id: made.id,
			detail: { org: made.id },
		});
		const [{ slug, logo, metadata }] =
			await owner`SELECT * FROM organization WHERE id=${made.id}`;
		assert.deepEqual([slug, logo, metadata], [made.id, null, null]);

		// Nobody is in it, and whoever made it may do nothing there.
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM member WHERE "organizationId"=${made.id}`,
			),
			0,
		);
		const roles = await json(
			await expect(
				await send("owner-user", "GET", `/v1/orgs/${made.id}/roles`),
				200,
			),
		);
		assert.deepEqual(
			(roles.roles as { role: string; permissions: [] }[]).map(
				({ role, permissions }) => [role, permissions],
			),
			["admin", "auditor", "member", "owner"].map((role) => [role, []]),
		);
		await setRoleGrants("owner-user", made.id, "owner", [stream]);
		await setRoleGrants("owner-user", made.id, "crew", [stream]);
		await join("zoe", made.id, "crew");
		const may = (user: string) =>
			apps.effectivePermissions(user, "https://gateway.test");
		assert.deepEqual(await may("zoe"), [], "without a ceiling, nothing");
		await setCeiling("owner-user", made.id, { permissions: [stream] });
		assert.deepEqual(await may("zoe"), [
			{ id: made.id, permissions: [stream] },
		]);
		assert.ok(!(await may("owner-user")).some(({ id }) => id === made.id));

		// A name is no key.
		const twin = await org(
			await make("owner-user", { name: "Lantern Works" }),
			201,
		);
		assert.notEqual(twin.id, made.id);
		assert.notEqual(twin.etag, made.etag);
	});

	await scenario("every-store-takes-the-id-of-a-new-org", async () => {
		const { id } = await org(await make("owner-user", { name: "Ids" }), 201);
		// Who files something under an org's id, each by its own rule. The control is
		// an id that this one refuses.
		const takes: [string, (id: string) => unknown, string][] = [
			["the issuer", (id) => assert.match(id, ORG), "a.b"],
			["the kernel", (id) => assert.match(id, KERNEL_ORG), "_a"],
			[
				"the Gateway's store",
				(id) =>
					gatewayStore(owner as never, undefined, new Map([[id, new Set()]])),
				"A",
			],
			[
				"the tool gateway",
				(id) =>
					configuredIntegration({
						GATEWAY_RESEND_ORG: id,
						GATEWAY_RESEND_CONNECTION: "mail",
						GATEWAY_RESEND_SECRET: "fixture",
					}),
				"A",
			],
		];
		for (const [store, take, bad] of takes) {
			assert.doesNotThrow(() => take(id), store);
			assert.throws(() => take(bad), store);
		}
		// What the Gateway and the server ask with: past its own rule, the issuer
		// answers for it.
		const asked: string[] = [];
		const gate = issuerTokens(
			{
				app: "gateway",
				origin,
				audience: gateway.audience,
				clientId: gateway.client_id,
				clientSecret: gateway.client_secret,
				instance: gateway.instance,
			},
			async (input, init) => {
				asked.push(new URL(String(input)).pathname);
				return live().handler(new Request(String(input), init));
			},
		);
		const session = { key: "0".repeat(43), subject: "alice" };
		const refused = async (id: string) =>
			(await gate.admitSession(session, id)).failure?.message;
		assert.equal(await refused("a.b"), "invalid_org");
		assert.equal(asked.length, 0);
		assert.notEqual(await refused(id), "invalid_org");
		assert.ok(asked.includes("/v1/decisions/authorization"), String(asked));
	});

	await scenario("an-org-is-made-with-its-audit-row-or-not", async () => {
		const before = await everything();
		await owner`ALTER TABLE auth_audit ADD CONSTRAINT not_now CHECK (kind NOT LIKE 'org.%') NOT VALID`;
		try {
			await expect(await make("owner-user", { name: "Half" }), 503);
			await expect(await rename("olga", "Half"), 503);
		} finally {
			await owner`ALTER TABLE auth_audit DROP CONSTRAINT not_now`;
		}
		assert.deepEqual(await everything(), before);
	});

	await scenario("only-a-platform-owner-makes-orgs-or-lists-them", async () => {
		const before = await everything();
		for (const by of [...Object.keys(people), "carl", "bob", "zoe"])
			for (const ask of [
				() => make(by, { name: "Mine" }),
				() => send(by, "GET", "/v1/orgs"),
			]) {
				assert.equal(await why(await ask(), 403), "platform_owner_required");
				const { kind, detail } = await newest();
				assert.deepEqual(
					[kind, detail],
					["manage.deny", { reason: "platform_owner_required" }],
				);
			}
		const headers = {
			origin,
			"sec-fetch-site": "same-origin",
			authorization: `Bearer ${gatewayToken}`,
		};
		for (const [method, path] of [
			["POST", "/v1/orgs"],
			["GET", "/v1/orgs"],
			["GET", "/v1/orgs/acme"],
			["PATCH", "/v1/orgs/acme"],
		])
			assert.equal(
				await why(
					await call(method, path, {
						headers,
						...(method === "GET" ? {} : { body: { name: "Mine" } }),
					}),
					401,
				),
				"sign_in_required",
			);
		// An agent has no credential to ask with. Nor would its id do.
		const { id } = await apps.createAgent(await who("owner-user"), "acme", {
			name: "helper",
		});
		const after = await everything();
		const { sid } = await who("owner-user");
		for (const ask of [
			() => apps.createOrg({ sub: id, sid }, { name: "Mine" }),
			() => apps.renameOrg({ sub: id, sid }, "acme", {}, { match: "*" }),
			() => apps.listOrgs({ sub: id, sid }, new URLSearchParams()),
		])
			await assert.rejects(ask(), /sign_in_required/);
		assert.deepEqual(await everything(), after);
		assert.deepEqual(
			{ ...after, auth_agent: before.auth_agent },
			before,
			"and nobody else made anything",
		);
	});

	await scenario("who-runs-an-org-sees-and-renames-it", async () => {
		const acme = await see("acme");
		for (const by of ["owner-user", "olga", "adam", "bo"]) {
			assert.deepEqual(await org(await send(by, "GET", "/v1/orgs/acme")), acme);
			// What it is called already: allowed, and nothing happens.
			const before = await last();
			assert.deepEqual(await org(await rename(by, acme.name)), acme);
			assert.equal(await last(), before);
		}
		const before = await everything();
		// The same for one that is not there.
		for (const [by, orgs] of [
			["audie", ["acme", "nowhere"]],
			["pete", ["acme", "nowhere"]],
			["alice", ["acme", "nowhere"]],
			["bob", ["acme", "platform-org", "nowhere"]],
			["carl", ["acme", "platform-org", "nowhere"]],
			["adam", ["beta", "platform-org", "nowhere"]],
		] as const)
			for (const id of orgs)
				for (const ask of [
					() => send(by, "GET", `/v1/orgs/${id}`),
					() => rename(by, "Mine", id),
				])
					assert.equal(
						await why(await ask(), 403),
						"org_admin_required",
						`${by} ${id}`,
					);
		assert.deepEqual(await everything(), before);
		for (const ask of [
			() => send("owner-user", "GET", "/v1/orgs/nowhere"),
			() => rename("owner-user", "Mine", "nowhere"),
		])
			assert.equal(await why(await ask(), 404), "unknown_org");
		await org(await send("carl", "GET", "/v1/orgs/beta"));
	});

	await scenario("a-request-names-an-org-and-nothing-else", async () => {
		const before = await everything();
		const newestRow = await last();
		const both = (body: unknown) => [
			make("owner-user", body),
			send("olga", "PATCH", "/v1/orgs/acme", body, any),
		];
		for (const name of [...badNames, undefined])
			for (const answer of both({ name }))
				assert.equal(
					await why(await answer, 400),
					"invalid_name",
					JSON.stringify(name),
				);
		for (const field of ["owner", "id", "slug", "logo", "metadata"])
			for (const answer of both({ name: "Fine", [field]: "alice" }))
				assert.deepEqual(await json(await expect(await answer, 400)), {
					error: "unknown_field",
					field,
				});
		assert.deepEqual(await everything(), before);
		assert.equal(await last(), newestRow);
	});

	await scenario("a-rename-changes-the-name-alone", async () => {
		type Rows = { id: string; name: string }[];
		for (const [by, id, name] of [
			["olga", "acme", "Grüße, Acme (night)"],
			["adam", "acme", "🦉".repeat(64)],
			["owner-user", "acme", "Acme & Söhne <1>"],
			["owner-user", "platform-org", "Our Platform"],
			["bo", "beta", "Beta Two"],
		]) {
			const old = await see(id);
			const before = await everything();
			handedOut.set(old.name, "name").set(name, "name");
			const now = await org(
				await rename(by, name, id, { "if-match": old.etag }),
			);
			assert.deepEqual({ ...now, etag: "" }, { ...old, name, etag: "" });
			assert.notEqual(now.etag, old.etag);
			assert.deepEqual(await see(id), now);
			// Members, roles, ceilings, grants, and every other org are as they were.
			assert.deepEqual(await everything(), {
				...before,
				organization: (before.organization as Rows).map((row) =>
					row.id === id ? { ...row, name } : row,
				),
			});
			assert.deepEqual(await newest(), {
				actor: `user:${by}`,
				kind: "org.rename",
				subject: `org:${id}`,
				org_id: id,
				detail: { org: id },
			});
			// The one that was read before is old now, and the same name is no way
			// around it.
			const count = await last();
			assert.equal(
				await why(await rename(by, name, id, { "if-match": old.etag }), 412),
				"precondition_failed",
			);
			assert.equal(
				await why(await rename(by, "Else", id, {}), 428),
				"precondition_required",
			);
			assert.equal(
				await why(await rename(by, "Else", id, { "if-none-match": "*" }), 412),
				"precondition_failed",
				"it is there",
			);
			assert.equal(await last(), count);
		}
	});

	await scenario("two-who-rename-at-once-do-not-both-win", async () => {
		// Both ways: whoever comes second waits for the first.
		for (const [first, second] of [
			["owner-user", "olga"],
			["adam", "owner-user"],
			["olga", "adam"],
		]) {
			const { etag } = await see("acme");
			const sent = { "if-match": etag };
			const [won, lost] = await overlap("auth_audit", [
				() => rename(first, `By ${first}`, "acme", sent),
				() => rename(second, `Then ${second}`, "acme", sent),
			]);
			assert.equal((await org(won)).name, `By ${first}`);
			assert.equal(await why(lost, 412), "precondition_failed");
			assert.equal((await see("acme")).name, `By ${first}`);
		}
	});

	await scenario("a-rename-holds-the-lock-its-right-comes-from", async () => {
		// Until its commit: a platform owner the platform's and the org's, an admin
		// the org's alone.
		for (const [by, id, locks] of [
			["owner-user", "acme", 2],
			["bo", "acme", 2],
			["owner-user", "platform-org", 1],
			["adam", "acme", 1],
		] as const) {
			let held = -1;
			await expect(
				await during(
					(tx) => tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`,
					() => rename(by, `Held by ${by}`, id),
					async () => {
						held = await rows(owner`
							SELECT count(*)::int AS n FROM pg_locks JOIN pg_stat_activity USING (pid)
							WHERE locktype='advisory' AND granted AND usename=${roleName}`);
					},
				),
				200,
			);
			assert.equal(held, locks, `${by} ${id}`);
		}
	});

	await scenario("who-is-both-needs-one-of-the-two", async () => {
		const lose = (org: string) => () =>
			owner`UPDATE member SET role='member' WHERE "userId"='bo' AND "organizationId"=${org}`;
		const waits = (name: string, change: () => PromiseLike<unknown>) =>
			during(orgLock("acme"), () => rename("bo", name), change);
		try {
			for (const lost of ["platform-org", "acme"]) {
				await both();
				await expect(await waits(`Without ${lost}`, lose(lost)), 200);
				assert.equal((await see("acme")).name, `Without ${lost}`);
			}
			await both();
			const before = (await see("acme")).name;
			assert.equal(
				await why(
					await waits("Without either", async () => {
						await lose("platform-org")();
						await lose("acme")();
					}),
					403,
				),
				"org_admin_required",
			);
			// Nor what they became while they waited: that lock they do not hold.
			await both();
			await lose("platform-org")();
			assert.equal(
				await why(
					await waits("Too soon", async () => {
						await lose("acme")();
						await join("bo", "platform-org", "owner");
					}),
					403,
				),
				"org_admin_required",
			);
			assert.equal((await see("acme")).name, before);
		} finally {
			await both();
		}
	});

	await scenario("a-stranger-never-waits-for-an-org", () =>
		owner.begin(async (tx) => {
			await orgLock("acme")(tx);
			await orgLock("platform-org")(tx);
			for (const ask of [
				() => make("pete", { name: "Mine" }),
				() => rename("pete", "Mine"),
				() => rename("carl", "Mine"),
			])
				await expect(await ask(), 403);
		}),
	);

	await scenario("what-is-read-is-of-one-moment", async () => {
		for (const [by, path, at] of [
			["owner-user", "/v1/orgs", "platform-org"],
			["olga", "/v1/orgs/acme", "acme"],
		]) {
			const read = () => send(by, "GET", path);
			const before = await (await expect(await read(), 200)).text();
			const [{ role }] = await owner`
				SELECT role FROM member WHERE "userId"=${by} AND "organizationId"=${at}`;
			try {
				const got = await during(
					(tx) => tx`LOCK TABLE organization IN ACCESS EXCLUSIVE MODE`,
					read,
					async (tx) => {
						await tx`UPDATE organization SET name=name || '!'`;
						await tx`UPDATE member SET role='member' WHERE "userId"=${by}`;
					},
				);
				assert.equal(await (await expect(got, 200)).text(), before);
				await expect(await read(), 403);
			} finally {
				await owner`UPDATE member SET role=${role} WHERE "userId"=${by} AND "organizationId"=${at}`;
			}
		}
	});

	await scenario("a-new-name-is-in-the-next-decision", async () => {
		const { kernel, appSettings } = await withKernel(bootstrap);
		await appSettings("kernel");
		const headers = { authorization: `Bearer ${await machine(kernel)}` };
		const opened = await call("POST", "/v1/sessions", {
			headers,
			body: { token: await userToken(kernel, await cookie("sam")) },
		});
		const { session } = await json(await expect(opened, 201));
		const orgs = async () =>
			(
				await json(
					await expect(
						await call("POST", "/v1/decisions/orgs", {
							headers,
							body: { session },
						}),
						200,
					),
				)
			).orgs;
		assert.deepEqual(await orgs(), [{ id: "harbor", name: "Harbor" }]);
		await expect(await rename("owner-user", "Quay", "harbor"), 200);
		assert.deepEqual(await orgs(), [{ id: "harbor", name: "Quay" }]);
	});

	await scenario("250-orgs-are-each-listed-once-in-order", async () => {
		// Some ids are older than the rule for them.
		await owner`
			INSERT INTO organization(id, name, slug, "createdAt")
			SELECT x.id, 'Many', x.id, now() FROM (
				SELECT md5(n::text) AS id FROM generate_series(1, 250) n
				UNION ALL SELECT unnest(ARRAY['Zeta', 'a_b', 'a-b', 'ab', '_x', 'B-1'])
			) x`;
		const there = (await owner`SELECT id FROM organization`)
			.map(({ id }) => id as string)
			.sort();
		const seen: string[] = [];
		const added: string[] = [];
		let next: string | null = null;
		// A database that was made with another language: it looks past the hyphen.
		await owner`CREATE COLLATION past_hyphens (provider = icu, locale = 'en-u-ka-shifted')`;
		await owner`ALTER TABLE organization ALTER COLUMN id TYPE text COLLATE past_hyphens`;
		try {
			do {
				const page = (await json(
					await expect(
						await send(
							"owner-user",
							"GET",
							`/v1/orgs?limit=100${next ? `&after=${next}` : ""}`,
						),
						200,
					),
				)) as { orgs: Org[]; next: string | null };
				assert.ok(page.orgs.length <= 100);
				seen.push(...page.orgs.map(({ id }) => id));
				next = page.next;
				// Somebody makes one meanwhile, before the cursor or after it.
				added.push(
					(await org(await make("owner-user", { name: "Meanwhile" }), 201)).id,
				);
			} while (next);
		} finally {
			await owner`ALTER TABLE organization ALTER COLUMN id TYPE text COLLATE "default"`;
			await owner`DROP COLLATION past_hyphens`;
		}
		assert.deepEqual(seen, [...seen].sort());
		assert.equal(new Set(seen).size, seen.length, "none twice");
		assert.deepEqual(
			seen.filter((id) => !added.includes(id)),
			there,
		);
		assert.ok(there.length > 250);
	});

	await scenario("postgresql-lets-only-the-name-change", async () => {
		for (const statement of [
			`DELETE FROM organization WHERE id='beta'`,
			"TRUNCATE organization CASCADE",
			...["id", "slug", "logo", "metadata"].map(
				(column) => `UPDATE organization SET "${column}"='x' WHERE id='beta'`,
			),
			`UPDATE organization SET "createdAt"=now() WHERE id='beta'`,
		])
			assert.equal(
				await sqlState(() => runtime.unsafe(statement)),
				"42501",
				statement,
			);
		assert.equal(
			await sqlState(
				() => runtime`UPDATE organization SET name=name WHERE id='beta'`,
			),
			"allowed",
		);
	});

	const [{ deadlocks }] = await owner`
		SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname=current_database()`;
	assert.equal(deadlocks, 0, "nothing waited in a circle");
});
