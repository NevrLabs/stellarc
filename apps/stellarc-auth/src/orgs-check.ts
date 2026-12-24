import assert from "node:assert/strict";
import { authApps } from "./apps";
import { Refused } from "./area";
import {
	aliceRole,
	check,
	origin,
	pass,
	runtime,
	secret,
	start,
	withGateway,
} from "./check-harness";
import { hashClientSecret } from "./issuer";

await check(async () => {
	const { apps } = await start();
	const { gateway } = await withGateway();

	// Grants: role grants ∩ catalog ∩ ceiling, fail closed without a ceiling.
	const grants = [
		"gateway:llm:stream",
		"gateway:mcp:status",
		"gateway:unregistered:thing",
	];
	await assert.rejects(
		apps.setRoleGrants("alice", "acme", "engineer", grants),
		(e: unknown) => e instanceof Refused && e.status === 403,
	);
	await apps.setRoleGrants("owner-user", "acme", "engineer", grants);
	await assert.rejects(
		apps.setCeiling("owner-user", "acme", [
			"gateway:llm:stream",
			"bad permission",
		]),
		(e: unknown) => e instanceof Refused && e.status === 400,
	);
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[],
		"no ceiling row means nothing",
	);
	await apps.setCeiling("owner-user", "acme", ["gateway:llm:stream"]);
	assert.deepEqual(
		await apps.effectivePermissions("alice", "https://gateway.test"),
		[{ id: "acme", permissions: ["gateway:llm:stream"] }],
	);
	// Role names match whole, never by prefix: a grant on `engineer` must not
	// reach a member whose role is `engineer2`. A member may hold several.
	await apps.setRoleGrants("owner-user", "acme", "viewer", [
		"gateway:llm:stream",
	]);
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
	const snapshotApps = authApps(runtime, {
		issuerOrigin: origin,
		hashSecret: (v) => Promise.resolve(hashClientSecret(secret, v)),
		afterMembershipRead: async () => {
			between = true;
			await aliceRole("engi neer");
			await apps.setRoleGrants("owner-user", "acme", "viewer", [
				"gateway:llm:stream",
				"gateway:mcp:status",
			]);
			await apps.setCeiling("owner-user", "acme", [
				"gateway:llm:stream",
				"gateway:mcp:status",
			]);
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
	await apps.setRoleGrants("owner-user", "acme", "viewer", [
		"gateway:llm:stream",
	]);
	await apps.setCeiling("owner-user", "acme", ["gateway:llm:stream"]);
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
	await refused(apps.setCeiling("owner-user", "no-such-org", []), 404);
	await refused(
		apps.setCeiling("owner-user", "'; DROP TABLE member; --", []),
		400,
	);
	await refused(apps.setRoleGrants("owner-user", "acme", "Bad Role", []), 400);
	pass("grants-role-intersected-by-catalog-and-ceiling");
});
