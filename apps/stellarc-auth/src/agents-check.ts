import assert from "node:assert/strict";
import { Pool } from "pg";
import postgres from "postgres";
import { authApps } from "./apps";
import {
	as,
	build,
	type Client,
	call,
	check,
	cookie,
	expect,
	failures,
	json,
	live,
	lockWaiters,
	machine,
	manifest,
	migrate,
	origin,
	owner,
	ownerDsn,
	pass,
	provision,
	roleName,
	rows,
	runtime,
	runtimeDsn,
	scenario,
	secret,
	sqlState,
	start,
	withGateway,
} from "./check-harness";
import { hashClientSecret } from "./issuer";
import { assertAuthRuntimeDatabase } from "./main";
import { migrateAuth } from "./migrate";

await check(async () => {
	await start();
	const { gateway } = await withGateway();

	// Agent identities: org-scoped, managed by the platform owner only,
	// never a human (no user, login, secret or grant), disabled for good.
	const agentOwner = await cookie("owner-user");
	const agentBob = await cookie("bob");
	const agentAlice = await cookie("alice");
	const agentPath = (org: string, agentId = "", action = "") =>
		`/v1/orgs/${org}/agents${agentId ? `/${agentId}` : ""}${action ? `/${action}` : ""}`;
	const createAgent = (
		org: string,
		body: unknown,
		headers: Record<string, string>,
	) => call("POST", agentPath(org), { headers, body });
	const resolveAgent = (org: string, agentId: string, session: string) =>
		call("GET", agentPath(org, agentId), { headers: { cookie: session } });
	const disableAgent = (
		org: string,
		agentId: string,
		headers: Record<string, string>,
	) => call("POST", agentPath(org, agentId, "disable"), { headers });
	const agentRow = async (agentId: string) =>
		(
			await owner`SELECT org_id, name, status, created_by, disabled_by FROM auth_agent WHERE id=${agentId}`
		)[0];
	const agentAudits = (kind: string, agentId: string) =>
		rows(owner`
			SELECT count(*)::int AS n FROM auth_audit
			WHERE kind=${kind} AND actor='owner-user' AND subject=${`agent:${agentId}`}`);
	const reason = async (r: Response) => (await json(r)).error;
	let builderId = "";

	await scenario(
		"agent-create-persists-org-scoped-identity-with-actor-audit",
		async () => {
			const before = await rows(
				owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind='agent.create'`,
			);
			const r = await createAgent(
				"acme",
				{ name: "builder" },
				as({ cookie: agentOwner }),
			);
			await expect(r, 201);
			const created = await json(r);
			builderId = String(created.id);
			assert.match(builderId, /^agent_[0-9a-f]{32}$/, "agent id shape");
			assert.deepEqual(
				Object.keys(created).sort(),
				[
					"created_at",
					"created_by",
					"disabled_at",
					"disabled_by",
					"id",
					"name",
					"org",
					"status",
				],
				"agent fields: no secret, token or credential",
			);
			assert.equal(created.org, "acme", "agent org");
			assert.equal(created.status, "active", "new agent is active");
			assert.equal(created.created_by, "owner-user", "created_by is the actor");
			assert.deepEqual(
				{ ...(await agentRow(builderId)) },
				{
					org_id: "acme",
					name: "builder",
					status: "active",
					created_by: "owner-user",
					disabled_by: null,
				},
				"agent row persisted",
			);
			assert.equal(
				await agentAudits("agent.create", builderId),
				1,
				"agent.create audit row attributed to the owner",
			);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind='agent.create'`,
				),
				before + 1,
				"exactly one agent.create row for one create",
			);
			// Resolved from the database by a later request.
			const resolved = await resolveAgent("acme", builderId, agentOwner);
			await expect(resolved, 200);
			assert.deepEqual(await json(resolved), created, "resolve reads it back");
		},
	);

	await scenario(
		"agent-name-unique-per-org-and-validated-before-write",
		async () => {
			const dup = await createAgent(
				"acme",
				{ name: "builder" },
				as({ cookie: agentOwner }),
			);
			await expect(dup, 409);
			assert.equal(await reason(dup), "agent_exists", "duplicate name refused");
			// The name is unique per org, not globally.
			const elsewhere = await createAgent(
				"platform-org",
				{ name: "builder" },
				as({ cookie: agentOwner }),
			);
			await expect(elsewhere, 201);
			assert.notEqual((await json(elsewhere)).id, builderId, "a distinct id");
			// Two creates racing for one name: exactly one lands.
			const raced = await Promise.all([
				createAgent("acme", { name: "racer" }, as({ cookie: agentOwner })),
				createAgent("acme", { name: "racer" }, as({ cookie: agentOwner })),
			]);
			assert.deepEqual(
				raced.map((r) => r.status).sort(),
				[201, 409],
				"one racing create lands",
			);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_agent WHERE org_id='acme' AND name='racer'`,
				),
				1,
				"one racer row",
			);
			const count = () =>
				rows(owner`SELECT count(*)::int AS n FROM auth_agent`);
			const stored = await count();
			// Never email-shaped: an agent name cannot be a sign-in.
			for (const name of [
				"Builder",
				"alice@identity.invalid",
				"",
				"a".repeat(64),
				42,
			]) {
				const bad = await createAgent(
					"acme",
					{ name },
					as({ cookie: agentOwner }),
				);
				await expect(bad, 400);
				assert.equal(
					await reason(bad),
					"invalid_agent_name",
					`invalid agent name ${JSON.stringify(name)} refused`,
				);
			}
			const unknown = await createAgent(
				"no-such-org",
				{ name: "ghost" },
				as({ cookie: agentOwner }),
			);
			await expect(unknown, 404);
			assert.equal(await reason(unknown), "unknown_org", "unknown org refused");
			assert.equal(await count(), stored, "refused creates write nothing");
		},
	);

	await scenario(
		"agent-management-refuses-non-owner-anonymous-and-foreign-origin",
		async () => {
			const stored = await rows(
				owner`SELECT count(*)::int AS n FROM auth_agent`,
			);
			for (const [who, session] of [
				["bob", agentBob],
				["alice", agentAlice],
			] as const) {
				const denials = () =>
					rows(owner`
						SELECT count(*)::int AS n FROM auth_audit
						WHERE kind='manage.deny' AND actor=${who} AND detail->>'org'='acme'
							AND detail->>'reason'='platform_owner_required'`);
				const denied = await denials();
				const create = await createAgent(
					"acme",
					{ name: `by-${who}` },
					as({ cookie: session }),
				);
				await expect(create, 403);
				assert.equal(
					await reason(create),
					"platform_owner_required",
					`non-owner ${who} create refused`,
				);
				const resolve = await resolveAgent("acme", builderId, session);
				await expect(resolve, 403);
				assert.equal(
					await reason(resolve),
					"platform_owner_required",
					`non-owner ${who} resolve refused`,
				);
				const disable = await disableAgent(
					"acme",
					builderId,
					as({ cookie: session }),
				);
				await expect(disable, 403);
				assert.equal(
					await reason(disable),
					"platform_owner_required",
					`non-owner ${who} disable refused`,
				);
				assert.equal(
					(await denials()) - denied,
					3,
					`non-owner ${who} denials recorded against the actor`,
				);
			}
			const anonymous = await createAgent("acme", { name: "anon" }, as({}));
			await expect(anonymous, 401);
			assert.equal(
				await reason(anonymous),
				"sign_in_required",
				"anonymous create refused",
			);
			const anonymousResolve = await call("GET", agentPath("acme", builderId));
			await expect(anonymousResolve, 401);
			for (const headers of [
				{ cookie: agentOwner },
				{ cookie: agentOwner, origin: "https://foreign.invalid" },
			] as Record<string, string>[]) {
				const create = await createAgent("acme", { name: "csrf" }, headers);
				await expect(create, 403);
				assert.equal(
					await reason(create),
					"origin_denied",
					"create without the exact origin refused",
				);
				const disable = await disableAgent("acme", builderId, headers);
				await expect(disable, 403);
				assert.equal(
					await reason(disable),
					"origin_denied",
					"disable without the exact origin refused",
				);
			}
			assert.equal(
				await rows(owner`SELECT count(*)::int AS n FROM auth_agent`),
				stored,
				"refused management writes nothing",
			);
			assert.equal(
				(await agentRow(builderId))?.status,
				"active",
				"refused disable leaves the agent active",
			);
		},
	);

	await scenario("agent-is-never-a-human-login-secret-or-grant", async () => {
		// Not a user, a credential, a session or a member: no login and no
		// role, so no permission through any app.
		for (const table of ["user", "account", "session", "member"]) {
			const column = table === "user" ? "id" : "userId";
			assert.equal(
				await rows(
					owner.unsafe(
						`SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = $1`,
						[builderId],
					),
				),
				0,
				`agent has no ${table} row`,
			);
		}
		assert.deepEqual(
			await live().apps.effectivePermissions(builderId, gateway.audience),
			[],
			"a new agent holds no permission",
		);
		// A human's id or name is no agent: no collision either way.
		const users = await rows(owner`SELECT count(*)::int AS n FROM "user"`);
		const named = await createAgent(
			"acme",
			{ name: "alice" },
			as({ cookie: agentOwner }),
		);
		await expect(named, 201);
		assert.notEqual(
			(await json(named)).id,
			"alice",
			"agent id is not a user id",
		);
		assert.equal(
			await rows(owner`SELECT count(*)::int AS n FROM "user"`),
			users,
			"creating an agent creates no user",
		);
		const human = await resolveAgent("acme", "alice", agentOwner);
		await expect(human, 404);
		assert.equal(
			await reason(human),
			"unknown_agent",
			"a human id does not resolve as an agent",
		);
		const columns = (
			await owner`
				SELECT column_name FROM information_schema.columns
				WHERE table_name='auth_agent' ORDER BY column_name`
		).map((c) => c.column_name);
		assert.deepEqual(
			columns,
			[
				"created_at",
				"created_by",
				"disabled_at",
				"disabled_by",
				"id",
				"name",
				"org_id",
				"status",
			],
			"no standing secret is stored for an agent",
		);
	});

	await scenario("agent-cross-org-resolve-and-disable-refused", async () => {
		const resolve = await resolveAgent("platform-org", builderId, agentOwner);
		await expect(resolve, 404);
		assert.equal(
			await reason(resolve),
			"unknown_agent",
			"another org's agent does not resolve",
		);
		const disable = await disableAgent(
			"platform-org",
			builderId,
			as({ cookie: agentOwner }),
		);
		await expect(disable, 404);
		assert.equal(
			await reason(disable),
			"unknown_agent",
			"another org's agent cannot be disabled",
		);
		assert.equal(
			(await agentRow(builderId))?.status,
			"active",
			"cross-org disable leaves the agent active",
		);
	});

	await scenario(
		"agent-disable-persists-denies-resolve-and-audits-actor",
		async () => {
			const r = await disableAgent(
				"acme",
				builderId,
				as({ cookie: agentOwner }),
			);
			await expect(r, 200);
			const disabled = await json(r);
			assert.equal(disabled.status, "disabled", "disable answers disabled");
			assert.equal(
				disabled.disabled_by,
				"owner-user",
				"disabled_by is the actor",
			);
			assert.equal(typeof disabled.disabled_at, "string", "disabled_at set");
			assert.equal(
				(await agentRow(builderId))?.status,
				"disabled",
				"disabled state persisted",
			);
			assert.equal(
				await agentAudits("agent.disable", builderId),
				1,
				"agent.disable audit row attributed to the owner",
			);
			const resolve = await resolveAgent("acme", builderId, agentOwner);
			await expect(resolve, 403);
			assert.equal(
				await reason(resolve),
				"agent_disabled",
				"a disabled agent does not resolve",
			);
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM auth_audit
					WHERE kind='manage.deny' AND actor='owner-user' AND subject=${`agent:${builderId}`}
						AND detail->>'reason'='agent_disabled'`),
				1,
				"the disabled-agent denial is recorded",
			);
			const again = await disableAgent(
				"acme",
				builderId,
				as({ cookie: agentOwner }),
			);
			await expect(again, 409);
			assert.equal(
				await reason(again),
				"agent_disabled",
				"a disabled agent is not disabled twice",
			);
			assert.equal(
				await agentAudits("agent.disable", builderId),
				1,
				"one agent.disable row after a refused second disable",
			);
			// Disabled is final: the name stays taken in its org.
			const reuse = await createAgent(
				"acme",
				{ name: "builder" },
				as({ cookie: agentOwner }),
			);
			await expect(reuse, 409);
			assert.equal(
				await reason(reuse),
				"agent_exists",
				"a disabled agent's name is not reissued",
			);
		},
	);

	await scenario("agent-change-and-audit-commit-together", async () => {
		await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
		try {
			const r = await createAgent(
				"acme",
				{ name: "unaudited" },
				as({ cookie: agentOwner }),
			);
			await expect(r, 503);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_agent WHERE name='unaudited'`,
				),
				0,
				"an unrecorded create does not land",
			);
		} finally {
			await owner.unsafe(`GRANT INSERT ON auth_audit TO "${roleName}"`);
		}
	});

	await scenario(
		"agent-runtime-role-cannot-delete-or-rewrite-identity",
		async () => {
			for (const [label, statement] of [
				["delete", () => runtime`DELETE FROM auth_agent WHERE false`],
				["truncate", () => runtime`TRUNCATE auth_agent`],
				["rename", () => runtime`UPDATE auth_agent SET name='x' WHERE false`],
				[
					"move org",
					() => runtime`UPDATE auth_agent SET org_id='x' WHERE false`,
				],
				[
					"rewrite creator",
					() => runtime`UPDATE auth_agent SET created_by='x' WHERE false`,
				],
			] as const) {
				const code = await statement().then(
					() => "allowed",
					(e: { code?: string }) => e?.code,
				);
				assert.equal(code, "42501", `runtime role cannot ${label} an agent`);
			}
		},
	);
	assert.deepEqual(failures, [], "agent identity cases");
	pass("agent-identity-lifecycle");

	// Agent roles: assigned by the platform owner in the agent's org,
	// resolved live as role grants ∩ the app catalog ∩ the org ceiling in
	// one snapshot with the agent's own status; disable is final at the
	// database, for the runtime role too.
	const agentApp = await provision(
		{ app: "agentapp", audience: "https://agentapp.test" },
		as({ cookie: agentOwner }),
	);
	await expect(agentApp, 201);
	const agentClient = (await agentApp.json()) as Client;
	const AUD = agentClient.audience;
	await expect(
		await manifest(
			await machine(agentClient),
			"agentapp",
			{
				permissions: [
					"agentapp:run:read",
					"agentapp:run:write",
					"agentapp:tool:call",
				],
			},
			"*",
		),
		200,
	);
	const READ_WRITE = ["agentapp:run:read", "agentapp:run:write"];
	await live().apps.setCeiling("owner-user", "acme", READ_WRITE);
	await live().apps.setRoleGrants("owner-user", "acme", "operator", [
		"agentapp:run:read",
		"agentapp:tool:call",
		"agentapp:unregistered:x",
	]);
	await live().apps.setRoleGrants("owner-user", "acme", "writer", [
		"agentapp:run:write",
	]);
	const newAgent = async (org: string, name: string) => {
		const r = await createAgent(org, { name }, as({ cookie: agentOwner }));
		await expect(r, 201);
		return String((await json(r)).id);
	};
	const setRoles = (
		org: string,
		agentId: string,
		roles: unknown,
		headers: Record<string, string>,
	) =>
		call("PUT", agentPath(org, agentId, "roles"), { headers, body: { roles } });
	const perms = (
		org: string,
		agentId: string,
		session: string,
		audience = AUD,
	) =>
		call(
			"GET",
			`${agentPath(org, agentId, "permissions")}?audience=${encodeURIComponent(audience)}`,
			{ headers: { cookie: session } },
		);
	const permsOf = async (agentId: string, audience = AUD) => {
		const r = await perms("acme", agentId, agentOwner, audience);
		await expect(r, 200);
		return (await json(r)).permissions;
	};
	const roleRows = async (agentId: string) =>
		(
			await owner`SELECT role FROM auth_agent_role WHERE agent_id=${agentId} ORDER BY role`
		).map((r) => r.role);
	const roleAudits = (agentId: string) =>
		rows(owner`
			SELECT count(*)::int AS n FROM auth_audit
			WHERE kind='agent.roles' AND actor='owner-user' AND subject=${`agent:${agentId}`}`);
	const lastRoleAudit = async (agentId: string) =>
		(
			await owner`
				SELECT detail FROM auth_audit WHERE kind='agent.roles' AND subject=${`agent:${agentId}`}
				ORDER BY id DESC LIMIT 1`
		)[0]?.detail;
	const readiness = (db: typeof runtime) =>
		assertAuthRuntimeDatabase(db).then(
			() => "ready",
			(e: Error) => e.message,
		);
	/** The runtime role's grants on the agent tables, as `table:PRIV(col)`. */
	const agentGrants = async (db: typeof owner) =>
		(
			await db`
				SELECT table_name AS t, privilege_type AS p, '' AS c FROM information_schema.role_table_grants
				WHERE grantee=${roleName} AND table_name IN ('auth_agent', 'auth_agent_role')
				UNION ALL
				SELECT table_name, privilege_type, column_name FROM information_schema.column_privileges
				WHERE grantee=${roleName} AND table_name IN ('auth_agent', 'auth_agent_role') AND privilege_type='UPDATE'
				ORDER BY 1, 2, 3`
		).map((g) => `${g.t}:${g.p}${g.c ? `(${g.c})` : ""}`);
	const runnerId = await newAgent("acme", "runner");

	await scenario(
		"agent-roles-grant-resolves-through-catalog-and-ceiling",
		async () => {
			const none = await perms("acme", runnerId, agentOwner);
			await expect(none, 200);
			assert.deepEqual(
				await json(none),
				{
					id: runnerId,
					org: "acme",
					audience: AUD,
					roles: [],
					permissions: [],
				},
				"a new agent resolves to no role and no permission",
			);
			const r = await setRoles(
				"acme",
				runnerId,
				["operator"],
				as({ cookie: agentOwner }),
			);
			await expect(r, 200);
			assert.deepEqual(
				await json(r),
				{ id: runnerId, org: "acme", roles: ["operator"] },
				"the assignment answers the agent's roles",
			);
			assert.deepEqual(await roleRows(runnerId), ["operator"], "role stored");
			assert.equal(
				await roleAudits(runnerId),
				1,
				"agent.roles audit row attributed to the owner",
			);
			assert.deepEqual(
				await lastRoleAudit(runnerId),
				{ org: "acme", roles: ["operator"], previous: [] },
				"agent.roles audit detail",
			);
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:read"],
				"role grants ∩ catalog ∩ ceiling",
			);
			const both = await setRoles(
				"acme",
				runnerId,
				["writer", "operator", "writer"],
				as({ cookie: agentOwner }),
			);
			await expect(both, 200);
			assert.deepEqual(
				(await json(both)).roles,
				["operator", "writer"],
				"roles deduplicated and sorted",
			);
			assert.deepEqual(
				await permsOf(runnerId),
				READ_WRITE,
				"a second role adds its grants",
			);
			assert.deepEqual(
				await permsOf(runnerId, gateway.audience),
				[],
				"another app's audience gets nothing from these roles",
			);
		},
	);

	await scenario(
		"agent-roles-revoke-and-grant-or-ceiling-changes-apply-live",
		async () => {
			const apps = live().apps;
			const only = await setRoles(
				"acme",
				runnerId,
				["writer"],
				as({ cookie: agentOwner }),
			);
			await expect(only, 200);
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:write"],
				"a revoked role's grants are gone at the next resolution",
			);
			await apps.setRoleGrants("owner-user", "acme", "writer", []);
			assert.deepEqual(
				await permsOf(runnerId),
				[],
				"a role grant removed applies at the next resolution",
			);
			await apps.setRoleGrants("owner-user", "acme", "writer", [
				"agentapp:run:write",
				"agentapp:tool:call",
			]);
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:write"],
				"a grant outside the ceiling stays out",
			);
			await apps.setCeiling("owner-user", "acme", [
				...READ_WRITE,
				"agentapp:tool:call",
			]);
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:write", "agentapp:tool:call"],
				"a widened ceiling applies at the next resolution",
			);
			await apps.setCeiling("owner-user", "acme", ["agentapp:run:read"]);
			assert.deepEqual(
				await permsOf(runnerId),
				[],
				"a lowered ceiling applies at the next resolution",
			);
			await apps.setCeiling("owner-user", "acme", READ_WRITE);
			await apps.setRoleGrants("owner-user", "acme", "writer", [
				"agentapp:run:write",
			]);
			const cleared = await setRoles(
				"acme",
				runnerId,
				[],
				as({ cookie: agentOwner }),
			);
			await expect(cleared, 200);
			assert.deepEqual(await permsOf(runnerId), [], "no role, no permission");
			assert.deepEqual(
				await lastRoleAudit(runnerId),
				{ org: "acme", roles: [], previous: ["writer"] },
				"a revoke is audited with what it removed",
			);
			await expect(
				await setRoles(
					"acme",
					runnerId,
					["writer"],
					as({ cookie: agentOwner }),
				),
				200,
			);
		},
	);

	await scenario(
		"agent-roles-refuse-non-owner-cross-org-invalid-and-human-authority",
		async () => {
			const stored = await roleRows(runnerId);
			const audits = await roleAudits(runnerId);
			for (const [who, session] of [
				["bob", agentBob],
				["alice", agentAlice],
			] as const) {
				const put = await setRoles(
					"acme",
					runnerId,
					["operator"],
					as({ cookie: session }),
				);
				await expect(put, 403);
				assert.equal(
					await reason(put),
					"platform_owner_required",
					`non-owner ${who} role change refused`,
				);
				const read = await perms("acme", runnerId, session);
				await expect(read, 403);
				assert.equal(
					await reason(read),
					"platform_owner_required",
					`non-owner ${who} resolution refused`,
				);
			}
			const anonymous = await setRoles("acme", runnerId, ["operator"], as({}));
			await expect(anonymous, 401);
			for (const headers of [
				{ cookie: agentOwner },
				{ cookie: agentOwner, origin: "https://foreign.invalid" },
			] as Record<string, string>[]) {
				const put = await setRoles("acme", runnerId, ["operator"], headers);
				await expect(put, 403);
				assert.equal(
					await reason(put),
					"origin_denied",
					"role change without the exact origin refused",
				);
			}
			const crossPut = await setRoles(
				"platform-org",
				runnerId,
				["operator"],
				as({ cookie: agentOwner }),
			);
			await expect(crossPut, 404);
			assert.equal(
				await reason(crossPut),
				"unknown_agent",
				"another org's agent gets no role",
			);
			const crossRead = await perms("platform-org", runnerId, agentOwner);
			await expect(crossRead, 404);
			assert.equal(
				await reason(crossRead),
				"unknown_agent",
				"another org's agent resolves no permission",
			);
			const unknown = await perms(
				"acme",
				`agent_${"0".repeat(32)}`,
				agentOwner,
			);
			await expect(unknown, 404);
			for (const roles of [
				"operator",
				["Operator"],
				["owner"],
				["engi neer"],
				[42],
			]) {
				const bad = await setRoles(
					"acme",
					runnerId,
					roles,
					as({ cookie: agentOwner }),
				);
				await expect(bad, 400);
				assert.equal(
					await reason(bad),
					"invalid_role",
					`invalid roles ${JSON.stringify(roles)} refused`,
				);
			}
			const noAudience = await call(
				"GET",
				agentPath("acme", runnerId, "permissions"),
				{ headers: { cookie: agentOwner } },
			);
			await expect(noAudience, 400);
			assert.equal(
				await reason(noAudience),
				"invalid_audience",
				"a resolution names its app audience",
			);
			assert.deepEqual(
				await roleRows(runnerId),
				stored,
				"refused role changes write nothing",
			);
			assert.equal(
				await roleAudits(runnerId),
				audits,
				"refused role changes record no change",
			);
			// An agent is neither a member nor the platform owner: its roles
			// reach neither the human permission path nor platform authority.
			assert.deepEqual(
				await live().apps.effectivePermissions(runnerId, AUD),
				[],
				"agent roles never reach the human permission path",
			);
			assert.equal(
				await live().apps.isPlatformOwner(runnerId),
				false,
				"an agent is never the platform owner",
			);
		},
	);

	await scenario(
		"agent-resolution-reads-agent-roles-and-grants-in-one-snapshot",
		async () => {
			const snapId = await newAgent("acme", "snap");
			await expect(
				await setRoles(
					"acme",
					snapId,
					["operator"],
					as({ cookie: agentOwner }),
				),
				200,
			);
			let between = false;
			const snapshotApps = authApps(runtime, {
				issuerOrigin: origin,
				hashSecret: (v) => Promise.resolve(hashClientSecret(secret, v)),
				afterMembershipRead: async () => {
					if (between) return;
					between = true;
					await live().apps.disableAgent("owner-user", "acme", snapId);
					await live().apps.setCeiling("owner-user", "acme", [
						...READ_WRITE,
						"agentapp:tool:call",
					]);
				},
			});
			try {
				const inFlight = await snapshotApps.agentPermissions(
					"owner-user",
					"acme",
					snapId,
					AUD,
				);
				assert.ok(between, "the disable and the wider ceiling landed mid-read");
				assert.deepEqual(
					inFlight.permissions,
					["agentapp:run:read"],
					"one snapshot: the in-flight resolution never mixes in the wider ceiling",
				);
				const fresh = await perms("acme", snapId, agentOwner);
				await expect(fresh, 403);
				assert.equal(
					await reason(fresh),
					"agent_disabled",
					"the next resolution refuses the disabled agent",
				);
			} finally {
				await live().apps.setCeiling("owner-user", "acme", READ_WRITE);
			}
		},
	);

	await scenario(
		"agent-role-change-waits-for-a-concurrent-disable",
		async () => {
			const frozenId = await newAgent("acme", "frozen");
			let put: Promise<Response> | undefined;
			await owner.begin(async (tx) => {
				// Fixture writer: an owner-connection disable holding the row lock.
				await tx`
				UPDATE auth_agent SET status='disabled', disabled_by='owner-user', disabled_at=clock_timestamp()
				WHERE id=${frozenId}`;
				put = setRoles(
					"acme",
					frozenId,
					["operator"],
					as({ cookie: agentOwner }),
				);
				assert.equal(
					await lockWaiters(1),
					1,
					"the role change waits on the agent row",
				);
			});
			const r = await (put as Promise<Response>);
			await expect(r, 409);
			assert.equal(
				await reason(r),
				"agent_disabled",
				"a role change behind a disable sees the disable",
			);
			assert.deepEqual(
				await roleRows(frozenId),
				[],
				"no role lands on a disabled agent",
			);
		},
	);

	await scenario(
		"agent-disable-race-one-wins-one-conflicts-one-audit",
		async () => {
			const racedId = await newAgent("acme", "raced");
			let raced: Promise<Response>[] = [];
			await owner.begin(async (tx) => {
				await tx`SELECT 1 FROM auth_agent WHERE id=${racedId} FOR UPDATE`;
				raced = [
					disableAgent("acme", racedId, as({ cookie: agentOwner })),
					disableAgent("acme", racedId, as({ cookie: agentOwner })),
				];
				assert.equal(
					await lockWaiters(2),
					2,
					"both disables wait on the agent row",
				);
			});
			const done = await Promise.all(raced);
			assert.deepEqual(
				done.map((r) => r.status).sort(),
				[200, 409],
				"one disable wins, one conflicts",
			);
			const loser = done.find((r) => r.status === 409) as Response;
			assert.equal(
				await reason(loser),
				"agent_disabled",
				"the loser sees the agent disabled",
			);
			assert.equal(
				await agentAudits("agent.disable", racedId),
				1,
				"one agent.disable audit row for the race",
			);
			assert.equal(
				(await agentRow(racedId))?.disabled_by,
				"owner-user",
				"the winner's attribution stands",
			);
		},
	);

	await scenario("agent-disable-rolls-back-when-its-audit-fails", async () => {
		const keptId = await newAgent("acme", "kept");
		await owner.unsafe(`REVOKE INSERT ON auth_audit FROM "${roleName}"`);
		try {
			await expect(
				await disableAgent("acme", keptId, as({ cookie: agentOwner })),
				503,
			);
			await expect(
				await setRoles(
					"acme",
					keptId,
					["operator"],
					as({ cookie: agentOwner }),
				),
				503,
			);
		} finally {
			await owner.unsafe(`GRANT INSERT ON auth_audit TO "${roleName}"`);
		}
		assert.deepEqual(
			{
				...(
					await owner`SELECT status, disabled_by, disabled_at FROM auth_agent WHERE id=${keptId}`
				)[0],
			},
			{ status: "active", disabled_by: null, disabled_at: null },
			"an unrecorded disable does not land",
		);
		assert.equal(
			await agentAudits("agent.disable", keptId),
			0,
			"no agent.disable row for it",
		);
		assert.deepEqual(
			await roleRows(keptId),
			[],
			"an unrecorded role change does not land",
		);
	});

	await scenario(
		"agent-disable-revokes-resolution-and-freezes-roles",
		async () => {
			assert.deepEqual(
				await permsOf(runnerId),
				["agentapp:run:write"],
				"the agent holds a permission before the disable",
			);
			await expect(
				await disableAgent("acme", runnerId, as({ cookie: agentOwner })),
				200,
			);
			const denied = () =>
				rows(owner`
					SELECT count(*)::int AS n FROM auth_audit
					WHERE kind='manage.deny' AND actor='owner-user' AND subject=${`agent:${runnerId}`}
						AND detail->>'reason'='agent_disabled' AND detail->>'org'='acme'`);
			const before = await denied();
			const after = await perms("acme", runnerId, agentOwner);
			await expect(after, 403);
			assert.equal(
				await reason(after),
				"agent_disabled",
				"a disabled agent resolves no permission",
			);
			assert.equal(
				(await denied()) - before,
				1,
				"the refused resolution is recorded",
			);
			const put = await setRoles(
				"acme",
				runnerId,
				["operator"],
				as({ cookie: agentOwner }),
			);
			await expect(put, 409);
			assert.equal(
				await reason(put),
				"agent_disabled",
				"a disabled agent's roles are frozen",
			);
			assert.deepEqual(
				await roleRows(runnerId),
				["writer"],
				"roles unchanged after the disable",
			);
		},
	);

	await scenario(
		"agent-runtime-sql-cannot-reverse-a-disable-or-split-its-metadata",
		async () => {
			const idleId = await newAgent("acme", "idle");
			const state = async () =>
				(
					await owner`
						SELECT id, status, disabled_by, disabled_at FROM auth_agent
						WHERE id IN (${runnerId}, ${idleId}) ORDER BY id`
				).map((r) => ({ ...r }));
			const before = await state();
			for (const [label, run, code] of [
				[
					"reactivate a disabled agent",
					() =>
						runtime`UPDATE auth_agent SET status='active', disabled_by=NULL, disabled_at=NULL WHERE id=${runnerId}`,
					"23001",
				],
				[
					"rewrite who disabled an agent",
					() =>
						runtime`UPDATE auth_agent SET disabled_by='mallory' WHERE id=${runnerId}`,
					"23001",
				],
				[
					"rewrite when an agent was disabled",
					() =>
						runtime`UPDATE auth_agent SET disabled_at=clock_timestamp() WHERE id=${runnerId}`,
					"23001",
				],
				[
					"set disabled_by alone on an active agent",
					() =>
						runtime`UPDATE auth_agent SET disabled_by='mallory' WHERE id=${idleId}`,
					"23514",
				],
				[
					"set disabled_at alone on an active agent",
					() =>
						runtime`UPDATE auth_agent SET disabled_at=clock_timestamp() WHERE id=${idleId}`,
					"23514",
				],
				[
					"disable an agent without attribution",
					() =>
						runtime`UPDATE auth_agent SET status='disabled' WHERE id=${idleId}`,
					"23514",
				],
				[
					"give an agent the owner role",
					() =>
						runtime`INSERT INTO auth_agent_role(agent_id, role) VALUES (${idleId}, 'owner')`,
					"23514",
				],
				[
					"rewrite an agent's role in place",
					() => runtime`UPDATE auth_agent_role SET role='operator' WHERE false`,
					"42501",
				],
				[
					"truncate agent roles",
					() => runtime`TRUNCATE auth_agent_role`,
					"42501",
				],
				[
					"switch off the final-disable trigger",
					() =>
						runtime`ALTER TABLE auth_agent DISABLE TRIGGER auth_agent_final`,
					"42501",
				],
			] as const)
				assert.equal(await sqlState(run), code, `runtime role cannot ${label}`);
			assert.deepEqual(await state(), before, "direct SQL changed no agent");
		},
	);

	async function replicationGuard(db: typeof runtime, id: string) {
		await owner.unsafe(
			`GRANT SET ON PARAMETER session_replication_role TO "${roleName}"`,
		);
		try {
			assert.match(
				await readiness(db),
				/agent privileges/,
				"refuse replication SET privilege",
			);
			assert.equal(
				await sqlState(() =>
					db.begin(async (tx) => {
						await tx`SET LOCAL session_replication_role = replica`;
						await tx`UPDATE auth_agent SET status='active', disabled_by=NULL, disabled_at=NULL WHERE id=${id}`;
					}),
				),
				"23001",
				"terminal disable survives replica mode",
			);
			await assert.rejects(
				migrate(),
				/privileged role/,
				"migration refuses replication SET privilege",
			);
		} finally {
			await owner.unsafe(
				`REVOKE SET ON PARAMETER session_replication_role FROM "${roleName}"`,
			);
		}
	}
	await scenario("agent-replication-guard", () =>
		replicationGuard(runtime, runnerId),
	);

	await scenario(
		"agent-readiness-refuses-missing-or-excess-agent-privileges",
		async () => {
			assert.deepEqual(
				await agentGrants(owner),
				[
					"auth_agent:INSERT",
					"auth_agent:SELECT",
					"auth_agent:UPDATE(disabled_at)",
					"auth_agent:UPDATE(disabled_by)",
					"auth_agent:UPDATE(status)",
					"auth_agent_role:DELETE",
					"auth_agent_role:INSERT",
					"auth_agent_role:SELECT",
				],
				"the runtime role holds exactly the agent grants the issuer uses",
			);
			assert.equal(
				await readiness(runtime),
				"ready",
				"a migrated database is ready",
			);
			const r = `"${roleName}"`;
			await owner.unsafe(
				`ALTER ROLE ${r} SET session_replication_role = replica`,
			);
			const replica = postgres(runtimeDsn, { max: 1 });
			try {
				assert.match(
					await readiness(replica),
					/agent privileges/,
					"refuse a replica session even without SET",
				);
			} finally {
				await replica.end();
				await owner.unsafe(`ALTER ROLE ${r} RESET session_replication_role`);
			}
			for (const [label, change, undo] of [
				[
					"DELETE on auth_agent",
					`GRANT DELETE ON auth_agent TO ${r}`,
					`REVOKE DELETE ON auth_agent FROM ${r}`,
				],
				[
					"UPDATE of an agent's name",
					`GRANT UPDATE (name) ON auth_agent TO ${r}`,
					`REVOKE UPDATE (name) ON auth_agent FROM ${r}`,
				],
				[
					"no UPDATE of disabled_at",
					`REVOKE UPDATE (disabled_at) ON auth_agent FROM ${r}`,
					`GRANT UPDATE (disabled_at) ON auth_agent TO ${r}`,
				],
				[
					"no INSERT on auth_agent",
					`REVOKE INSERT ON auth_agent FROM ${r}`,
					`GRANT INSERT ON auth_agent TO ${r}`,
				],
				[
					"no DELETE on auth_agent_role",
					`REVOKE DELETE ON auth_agent_role FROM ${r}`,
					`GRANT DELETE ON auth_agent_role TO ${r}`,
				],
				[
					"TRUNCATE on auth_agent_role",
					`GRANT TRUNCATE ON auth_agent_role TO ${r}`,
					`REVOKE TRUNCATE ON auth_agent_role FROM ${r}`,
				],
				[
					"UPDATE of an agent's role",
					`GRANT UPDATE (role) ON auth_agent_role TO ${r}`,
					`REVOKE UPDATE (role) ON auth_agent_role FROM ${r}`,
				],
				[
					"ordinary trigger",
					"ALTER TABLE auth_agent ENABLE TRIGGER auth_agent_final",
					"",
				],
				[
					"conditional trigger",
					"CREATE OR REPLACE TRIGGER auth_agent_final BEFORE UPDATE ON auth_agent FOR EACH ROW WHEN (false) EXECUTE FUNCTION auth_agent_final(); ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final",
					"",
				],
				[
					"ineffective function",
					"CREATE OR REPLACE FUNCTION auth_agent_final() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
					"",
				],
				[
					"ineffective constraint",
					"ALTER TABLE auth_agent DROP CONSTRAINT auth_agent_disabled_paired, ADD CONSTRAINT auth_agent_disabled_paired CHECK (true)",
					"",
				],
				[
					"REFERENCES (id) on auth_agent",
					`GRANT REFERENCES (id) ON auth_agent TO ${r}`,
					`REVOKE REFERENCES (id) ON auth_agent FROM ${r}`,
				],
				[
					"SELECT (id) WITH GRANT OPTION on auth_agent",
					`GRANT SELECT (id) ON auth_agent TO ${r} WITH GRANT OPTION`,
					`REVOKE GRANT OPTION FOR SELECT (id) ON auth_agent FROM ${r}`,
				],
				[
					"INSERT WITH GRANT OPTION on auth_agent",
					`GRANT INSERT ON auth_agent TO ${r} WITH GRANT OPTION`,
					`REVOKE GRANT OPTION FOR INSERT ON auth_agent FROM ${r}`,
				],
				[
					"REFERENCES (role) on auth_agent_role",
					`GRANT REFERENCES (role) ON auth_agent_role TO ${r}`,
					`REVOKE REFERENCES (role) ON auth_agent_role FROM ${r}`,
				],
				[
					"SELECT (role) WITH GRANT OPTION on auth_agent_role",
					`GRANT SELECT (role) ON auth_agent_role TO ${r} WITH GRANT OPTION`,
					`REVOKE GRANT OPTION FOR SELECT (role) ON auth_agent_role FROM ${r}`,
				],
				[
					"INSERT WITH GRANT OPTION on auth_agent_role",
					`GRANT INSERT ON auth_agent_role TO ${r} WITH GRANT OPTION`,
					`REVOKE GRANT OPTION FOR INSERT ON auth_agent_role FROM ${r}`,
				],
				[
					"the final-disable trigger switched off",
					"ALTER TABLE auth_agent DISABLE TRIGGER auth_agent_final",
					"ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final",
				],
				[
					"the paired-metadata constraint missing",
					"ALTER TABLE auth_agent DROP CONSTRAINT auth_agent_disabled_paired",
					"",
				],
			] as const) {
				await owner.unsafe(change);
				try {
					assert.match(
						await readiness(runtime),
						/agent privileges/,
						`readiness refuses ${label}`,
					);
				} finally {
					// The owner migration restores what it owns.
					if (undo) await owner.unsafe(undo);
					else await migrate();
				}
				assert.equal(
					await readiness(runtime),
					"ready",
					`ready again after restoring ${label}`,
				);
			}
			// Startup goes through the same gate.
			await owner.unsafe(
				"ALTER TABLE auth_agent DISABLE TRIGGER auth_agent_final",
			);
			try {
				const outcome = await build().then(
					async (app) => {
						await app.dispose();
						return "started";
					},
					(e: Error) => e.message,
				);
				assert.match(
					outcome,
					/agent privileges/,
					"startup refuses a database whose agent disable is not final",
				);
			} finally {
				await owner.unsafe(
					"ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final",
				);
			}
			// Idempotent on this database: the same grants, one of each guard.
			const granted = await agentGrants(owner);
			await migrate();
			assert.deepEqual(
				await agentGrants(owner),
				granted,
				"a re-run migration changes no agent grant",
			);
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM pg_constraint
					WHERE conrelid='auth_agent'::regclass AND conname='auth_agent_disabled_paired'`),
				1,
				"one paired-metadata constraint",
			);
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM pg_trigger
					WHERE tgrelid='auth_agent'::regclass AND tgname='auth_agent_final'`),
				1,
				"one final-disable trigger",
			);
		},
		30_000,
	);

	await scenario(
		"agent-schema-upgrades-a-554-database-in-place",
		async () => {
			const name = `agent_upgrade_${crypto.randomUUID().replaceAll("-", "")}`;
			const at = (dsn: string) => {
				const url = new URL(dsn);
				url.pathname = `/${name}`;
				return url.toString();
			};
			await owner.unsafe(`CREATE DATABASE ${name}`);
			const owner2 = postgres(at(ownerDsn), { max: 2, onnotice: () => {} });
			const runtime2 = postgres(at(runtimeDsn), { max: 2, onnotice: () => {} });
			const pool2 = new Pool({ connectionString: at(ownerDsn), max: 2 });
			// The forced drop below can reach a connection still closing.
			pool2.on("error", () => {});
			try {
				// The table and runtime grants exactly as #554 shipped them.
				await owner2.unsafe(`
					CREATE TABLE auth_agent(id text PRIMARY KEY CHECK (id ~ '^agent_[0-9a-f]{32}$'), org_id text NOT NULL, name text NOT NULL, status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')), created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), disabled_by text, disabled_at timestamptz, CHECK ((status = 'disabled') = (disabled_by IS NOT NULL AND disabled_at IS NOT NULL)), UNIQUE (org_id, name));
					GRANT USAGE ON SCHEMA public TO "${roleName}";
					GRANT SELECT, INSERT ON auth_agent TO "${roleName}";
					GRANT UPDATE (status, disabled_by, disabled_at) ON auth_agent TO "${roleName}";`);
				const kept = `agent_${"a".repeat(32)}`;
				const gone = `agent_${"b".repeat(32)}`;
				const split = `agent_${"c".repeat(32)}`;
				await runtime2`
					INSERT INTO auth_agent(id, org_id, name, created_by)
					VALUES (${kept}, 'acme', 'kept', 'owner-user'), (${gone}, 'acme', 'gone', 'owner-user'), (${split}, 'acme', 'split', 'owner-user')`;
				await runtime2`
					UPDATE auth_agent SET status='disabled', disabled_by='owner-user', disabled_at=clock_timestamp()
					WHERE id=${gone}`;
				// #554 let the runtime role set one disable field on an active agent.
				await runtime2`UPDATE auth_agent SET disabled_by='mallory' WHERE id=${split}`;
				const upgrade = () =>
					migrateAuth({
						origin,
						secret,
						database: pool2,
						sql: owner2,
						runtimeRole: roleName,
					});
				assert.equal(
					await sqlState(upgrade),
					"23514",
					"the upgrade refuses an agent with split disable metadata",
				);
				assert.equal(
					await rows(
						owner2`SELECT count(*)::int AS n FROM pg_class WHERE relname IN ('auth_agent_role', 'auth_app')`,
					),
					0,
					"a refused upgrade leaves no part of the schema",
				);
				// The operator repairs the row; the upgrade then lands, and again.
				await owner2`UPDATE auth_agent SET disabled_by=NULL WHERE id=${split}`;
				await upgrade();
				await replicationGuard(runtime2, gone);
				const granted = await agentGrants(owner2);
				await upgrade();
				assert.deepEqual(
					await agentGrants(owner2),
					granted,
					"a second upgrade changes no agent grant",
				);
				assert.equal(
					await rows(owner2`
						SELECT count(*)::int AS n FROM pg_constraint
						WHERE conrelid='auth_agent'::regclass AND conname='auth_agent_disabled_paired'`),
					1,
					"one paired-metadata constraint after two upgrades",
				);
				assert.equal(
					await rows(owner2`
						SELECT count(*)::int AS n FROM pg_trigger
						WHERE tgrelid='auth_agent'::regclass AND tgname='auth_agent_final'`),
					1,
					"one final-disable trigger after two upgrades",
				);
				assert.equal(
					await readiness(runtime2),
					"ready",
					"the upgraded database is ready",
				);
				assert.equal(
					await sqlState(
						() =>
							runtime2`UPDATE auth_agent SET status='active', disabled_by=NULL, disabled_at=NULL WHERE id=${gone}`,
					),
					"23001",
					"runtime role cannot reactivate an agent disabled before the upgrade",
				);
				assert.equal(
					await sqlState(
						() =>
							runtime2`UPDATE auth_agent SET disabled_by='mallory' WHERE id=${kept}`,
					),
					"23514",
					"runtime role cannot split disable metadata after the upgrade",
				);
				assert.deepEqual(
					(await owner2`SELECT name, status FROM auth_agent ORDER BY name`).map(
						(r) => `${r.name}:${r.status}`,
					),
					["gone:disabled", "kept:active", "split:active"],
					"the upgrade keeps every agent",
				);
			} finally {
				await owner2.end();
				await runtime2.end();
				await pool2.end();
				await owner.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
			}
		},
		60_000,
	);
	assert.deepEqual(failures, [], "agent role cases");
	pass("agent-roles-resolution-and-final-disable");
});
