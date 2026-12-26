import assert from "node:assert/strict";
import { authApps } from "./apps";
import { Refused } from "./area";
import {
	aliceRole,
	check,
	during,
	grantUnregistered,
	orgLock,
	origin,
	overlap,
	owner,
	pass,
	roleName,
	rows,
	runtimeSql,
	scenario,
	secret,
	setCeiling,
	setRoleGrants,
	start,
	withGateway,
} from "./check-harness";
import { hashClientSecret } from "./issuer";

await check(async () => {
	const { apps } = await start();
	const { gateway } = await withGateway();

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

	const [{ deadlocks }] = await owner`
		SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname=current_database()`;
	assert.equal(deadlocks, 0, "nothing waited in a circle");
});
