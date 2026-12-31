import assert from "node:assert/strict";
import {
	aKeyFromBefore,
	as,
	build,
	type Client,
	call,
	check,
	cookie,
	createRuntimeRole,
	decision,
	during,
	everything,
	expect,
	json,
	machine,
	manifest,
	migrate,
	migrateTo,
	mint,
	overlap,
	owner,
	ownerSql,
	provision,
	readManifest,
	relist,
	runtime,
	scenario,
	seed,
	setCeiling,
	setRoleGrants,
	sqlState,
	userToken,
	who,
	why,
	withGateway,
} from "./check-harness";
import { orgStore } from "./orgs";

const stream = "gateway:llm:stream";
const status = "gateway:mcp:status";

await check(async () => {
	await createRuntimeRole();

	const newest = async () => {
		const [row] = await owner`
			SELECT id::int, kind, actor, subject, org_id, detail FROM auth_audit ORDER BY auth_audit.id DESC LIMIT 1`;
		return { ...row };
	};
	const ceilings = async () =>
		(
			await owner`SELECT org_id, permission FROM auth_org_ceiling ORDER BY 1, permission COLLATE "C"`
		).map((row) => `${row.org_id} ${row.permission}`);
	const grants = async () =>
		(
			await owner`SELECT org_id, role, permission FROM auth_role_grant ORDER BY 1, 2, permission COLLATE "C"`
		).map((row) => `${row.org_id} ${row.role} ${row.permission}`);

	const people = ["una", "duo", "tri"];
	const audiences = ["https://early.test", "https://never.test"];
	const decisions = () =>
		Promise.all(
			people.flatMap((id) =>
				audiences.map((audience) =>
					orgStore(ownerSql, {}).effectivePermissions(id, audience),
				),
			),
		);
	const [a, b, hand, gone] = ["a", "b", "hand", "gone"].map(
		(of) => `early:${of}:use`,
	);
	const ghost = "ghost:any:use";

	await scenario(
		"an-update-drops-what-names-no-permission-and-no-decision-changes",
		async () => {
			await migrateTo("invitations-one-password");
			await aKeyFromBefore();
			for (const org of ["one", "two"])
				await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES (${org}, ${org}, ${org}, now())`;
			for (const app of ["early", "never"]) {
				await owner`
					INSERT INTO "oauthResource"(id, identifier, name, "accessTokenTtl", disabled) VALUES (${app}, ${`https://${app}.test`}, ${app}, 300, false)`;
				await owner`
					INSERT INTO "oauthClient"(id, "clientId", "clientSecret", name, "redirectUris") VALUES (${app}, ${`${app}-client`}, 'x', ${app}, '[]')`;
				await owner`INSERT INTO auth_app(app, audience, client_id) VALUES (${app}, ${`https://${app}.test`}, ${`${app}-client`})`;
			}
			// The two copies of the list differ, which only somebody by hand can do.
			await owner`UPDATE auth_app SET version = 3, manifest = ${owner.json({ permissions: [a, b, gone] })} WHERE app = 'early'`;
			// No list at all, though the name is in it.
			await owner`UPDATE auth_app SET manifest = ${owner.json({ permissions: { "never:x:use": false } })} WHERE app = 'never'`;
			await owner`INSERT INTO auth_permission VALUES ('early', ${a}), ('early', ${b}), ('early', ${hand}), ('never', 'never:x:use')`;
			for (const [org, list] of [
				["one", [a, b, hand, gone, ghost, "never:x:use"]],
				["two", [a]],
			] as const)
				await owner`INSERT INTO auth_org_ceiling SELECT ${org}, unnest(${[...list]}::text[])`;
			for (const [org, role, list] of [
				["one", "crew", [a, hand, gone, ghost, "never:x:use"]],
				["one", "deck", [ghost, b]],
				["two", "crew", [a, b, ghost]],
			] as const) {
				await owner`INSERT INTO auth_role(org_id, role, name) VALUES (${org}, ${role}, ${role})`;
				await owner`INSERT INTO auth_role_grant SELECT ${org}, ${role}, unnest(${[...list]}::text[])`;
			}
			for (const [id, org, role] of [
				["una", "one", "crew"],
				["duo", "one", "crew,deck"],
				["duo", "two", "crew"],
				["tri", "two", "crew"],
			]) {
				await owner`INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt") VALUES (${id}, ${id}, ${`${id}@identity.invalid`}, true, now()) ON CONFLICT DO NOTHING`;
				await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES (${`${org}-${id}`}, ${org}, ${id}, ${role}, now())`;
			}
			const before = await decisions();
			assert.deepEqual(before[0], [{ id: "one", permissions: [a, hand] }]);
			assert.equal(before.flat().length, 6, "they may do something");

			// Whose this is, nobody can tell.
			await owner`INSERT INTO auth_permission VALUES ('early', 'other:x:use')`;
			const whole = await everything();
			await assert.rejects(
				migrate(),
				/foreign_permissions: auth_permission has 'other:x:use' of early$/,
			);
			assert.deepEqual(await everything(), whole, "nothing was changed");
			await owner`DELETE FROM auth_permission WHERE permission = 'other:x:use'`;

			await migrate();
			assert.deepEqual(await decisions(), before);
			assert.deepEqual(
				await ceilings(),
				[a, b, hand, "never:x:use"].map((p) => `one ${p}`).concat(`two ${a}`),
			);
			assert.deepEqual(await grants(), [
				`one crew ${a}`,
				`one crew ${hand}`,
				"one crew never:x:use",
				`one deck ${b}`,
				`two crew ${a}`,
				`two crew ${b}`,
			]);
			assert.deepEqual(
				(
					await owner`SELECT permission, unlisted_since IS NULL AS listed FROM auth_permission ORDER BY permission COLLATE "C"`
				).map((row) => [row.permission, row.listed]),
				[
					[a, true],
					[b, true],
					// Its app never listed these. They keep working.
					[hand, false],
					["never:x:use", false],
				],
			);
			assert.deepEqual(
				(
					await owner`SELECT actor, kind, subject, org_id, detail FROM auth_audit WHERE kind LIKE '%_prune' ORDER BY id`
				).map((row) => ({ ...row })),
				[
					["org.ceiling_prune", "one", [gone, ghost]],
					[
						"org.role_grants_prune",
						"one",
						[
							{ role: "crew", permission: gone },
							{ role: "crew", permission: ghost },
							{ role: "deck", permission: ghost },
						],
					],
					[
						"org.role_grants_prune",
						"two",
						[{ role: "crew", permission: ghost }],
					],
				].map(([kind, org, removed]) => ({
					actor: "system:owner-command",
					kind,
					subject: `org:${org}`,
					org_id: org,
					detail: { org, removed },
				})),
			);
			const after = [await everything(), await newest()];
			await migrate();
			assert.deepEqual([await everything(), await newest()], after);
		},
		20_000,
	);

	const { apps } = await seed();

	await scenario("an-updated-org-can-save-what-it-has", async () => {
		const session = as({ cookie: await cookie("owner-user") });
		const read = async (path: string) =>
			json(await expect(await call("GET", path, { headers: session }), 200));
		// Its form holds what it had, and one more or one less.
		const ceiling = await read("/v1/orgs/one/ceiling");
		const held = ceiling.permissions as string[];
		const { roles } = await read("/v1/orgs/two/roles");
		const [crew] = (
			roles as { role: string; permissions: string[]; etag: string }[]
		).filter(({ role }) => role === "crew");
		for (const [path, etag, permissions] of [
			["/v1/orgs/one/ceiling", ceiling.etag, held.slice(1)],
			["/v1/orgs/two/ceiling", "*", [...held, b]],
			["/v1/orgs/two/roles/crew", crew.etag, [...crew.permissions, hand]],
		] as const)
			await expect(
				await call("PUT", path, {
					headers: { ...session, "if-match": String(etag) },
					body: { permissions },
				}),
				200,
			);
		await setCeiling("owner-user", "one", { permissions: held });
		await setCeiling("owner-user", "two", { permissions: [a] });

		// What only the copy had comes with the app's next start, for nobody.
		const before = await decisions();
		const sent = { permissions: [a, b, gone] };
		const answer = await apps.registerManifest("early-client", sent, '"3"');
		assert.deepEqual(
			[answer.version, answer.added, answer.relisted, answer.unlisted],
			[4, [gone], [], []],
		);
		assert.deepEqual(await decisions(), before);
	});

	const { ownerCookie, gateway, gatewayToken, consoleApp } =
		await withGateway();
	const consoleToken = await machine(consoleApp);
	await setCeiling("owner-user", "acme", { permissions: [stream, status] });
	await setRoleGrants("owner-user", "acme", "engineer", [stream, status]);
	const aliceToken = await userToken(gateway, await cookie("alice"));
	/** The live decision for someone who holds both. */
	const may = async () =>
		(
			await json(
				await expect(await decision(gatewayToken, aliceToken, "acme"), 200),
			)
		).permissions;
	const read = async (bearer = gatewayToken, app = "gateway") =>
		(await json(await expect(await readManifest(bearer, app), 200))) as {
			version: number;
			etag: string;
			permissions: { permission: string; unlisted_since: string | null }[];
		};
	/** Which ones the app does not list. */
	const marked = async () =>
		(await read()).permissions
			.filter(({ unlisted_since }) => unlisted_since !== null)
			.map(({ permission }) => permission);
	const send = (permissions: string[], ifMatch?: string) =>
		manifest(gatewayToken, "gateway", { permissions }, ifMatch);
	const answered = async (r: Response) => json(await expect(r, 200));
	/** Runs `work`, which changes no row but for sessions, and records nothing. */
	const unchanged = async (work: () => Promise<unknown>) => {
		const before = [await everything(), (await newest()).id];
		await work();
		assert.deepEqual([await everything(), (await newest()).id], before);
	};

	await scenario("an-old-list-takes-nothing-away", async () => {
		assert.deepEqual(await read(), {
			app: "gateway",
			version: 1,
			permissions: [stream, status].map((permission) => ({
				permission,
				unlisted_since: null,
			})),
			etag: '"1"',
		});
		assert.deepEqual(await may(), [stream, status]);
		const told = async (
			answer: Record<string, unknown>,
			detail: Record<string, unknown>,
		) => {
			assert.deepEqual(answer, {
				app: "gateway",
				etag: `"${detail.version}"`,
				...detail,
			});
			const { id, ...row } = await newest();
			assert.deepEqual(row, {
				kind: "app.manifest",
				actor: `client:${gateway.client_id}`,
				subject: "app:gateway",
				org_id: null,
				detail,
			});
			return Number(id);
		};
		const first = await told(await answered(await send([stream], '"1"')), {
			permissions: [stream],
			added: [],
			relisted: [],
			unlisted: [status],
			version: 2,
		});
		assert.deepEqual(await marked(), [status]);
		const since = Date.parse(
			String((await read()).permissions[1].unlisted_since),
		);
		assert.ok(Math.abs(Date.now() - since) < 60_000, "says since when");
		assert.deepEqual(await may(), [stream, status], "it keeps working");
		// It may be granted, because a role and a ceiling are replaced whole.
		await setRoleGrants("owner-user", "acme", "crew", [status]);
		await setCeiling("owner-user", "acme", { permissions: [status] });
		await setCeiling("owner-user", "acme", { permissions: [status, stream] });
		assert.deepEqual(await may(), [stream, status]);
		assert.equal((await newest()).id, first + 3);

		const second = await told(
			await answered(await send([stream, status], '"2"')),
			{
				permissions: [stream, status],
				added: [],
				relisted: [status],
				unlisted: [],
				version: 3,
			},
		);
		assert.equal(second, first + 4, "one row for each change");
		assert.deepEqual(await marked(), []);
		// And all of it at once: an app without its code.
		await answered(await send([], '"3"'));
		assert.deepEqual(await marked(), [stream, status]);
		assert.deepEqual(await may(), [stream, status]);
		await answered(await send([stream, status], '"4"'));
	});

	await scenario("an-app-reads-one-moment", async () => {
		const before = await read();
		// It knows the version when it waits here.
		const answer = await during(
			(tx) => tx`LOCK TABLE auth_permission IN ACCESS EXCLUSIVE MODE`,
			() => readManifest(gatewayToken, "gateway"),
			async (tx) => {
				await tx`UPDATE auth_permission SET unlisted_since = now() WHERE permission = ${stream}`;
				await tx`UPDATE auth_app SET version = version + 1 WHERE app = 'gateway'`;
			},
		);
		assert.deepEqual(await answered(answer), before);
		assert.deepEqual(await marked(), [stream]);
		await answered(await relist(gatewayToken, "gateway", [stream, status]));
	});

	await scenario("a-new-permission-gives-nobody-anything", async () => {
		const more = "gateway:more:use";
		const before = await decisions();
		const answer = await answered(
			await relist(gatewayToken, "gateway", [stream, status, more]),
		);
		assert.deepEqual(answer.added, [more]);
		assert.deepEqual(await may(), [stream, status]);
		assert.deepEqual(await decisions(), before);
		await answered(await relist(gatewayToken, "gateway", [stream, status]));
	});

	await scenario("the-same-list-again-changes-nothing", async () => {
		const { version, etag } = await read();
		assert.ok(version > 2 && (await marked()).length > 0, "one is not listed");
		await unchanged(async () => {
			for (const list of [
				[stream, status],
				[status, stream],
				[status, stream, status, stream],
			])
				for (const match of ['"0"', '"1"', etag, `"${version + 7}"`, "*"])
					assert.deepEqual(
						await answered(await send(list, match)),
						{
							app: "gateway",
							version,
							etag,
							permissions: [stream, status],
							added: [],
							relisted: [],
							unlisted: [],
						},
						match,
					);
			// Another list is another matter, and so is what names no version.
			for (const match of ['"0"', '"1"', `"${version + 7}"`, "*"])
				assert.equal(
					await why(await send([stream], match), 412),
					"precondition_failed",
				);
			for (const match of [`${version}`, `W/${etag}`, `${etag}, "1"`, '"x"'])
				for (const list of [[stream, status], [stream]])
					assert.equal(
						await why(await send(list, match), 412),
						"precondition_failed",
						match,
					);
			for (const list of [[stream, status], [stream]])
				assert.equal(await why(await send(list), 428), "precondition_required");
		});
	});

	await scenario("an-app-lists-only-its-own-and-removes-nothing", () =>
		unchanged(async () => {
			const { etag } = await read();
			for (const other of ["console:x:use", "ghost:x:use", "gateway-x:y:use"])
				assert.equal(
					await why(await send([stream, other], etag), 400),
					"invalid_permissions",
				);
			const old = { permissions: [stream], confirm_removals: [status] };
			assert.deepEqual(
				await json(
					await expect(await manifest(gatewayToken, "gateway", old, etag), 400),
				),
				{ error: "unknown_field", field: "confirm_removals" },
			);
		}),
	);

	await scenario("an-app-has-256-at-most-listed-or-not", async () => {
		const mine = (from: number, to: number) =>
			Array.from(
				{ length: to - from },
				(_, i) => `console:p${String(from + i).padStart(3, "0")}:use`,
			);
		const put = (list: string[], match: string) =>
			manifest(consoleToken, "console", { permissions: list }, match);
		const full = async (list: string[], match: string, registered: number) =>
			unchanged(async () =>
				assert.deepEqual(
					await json(await expect(await put(list, match), 409)),
					{
						error: "catalog_full",
						max: 256,
						registered,
					},
				),
			);
		// Nothing is what it has, so that is no list yet.
		assert.equal((await answered(await put([], "*"))).version, 0);
		await answered(await put(mine(0, 250), "*"));
		await full(mine(7, 257).concat(mine(0, 6)), '"1"', 250);
		await answered(await put(mine(0, 50), '"1"'));
		await full(mine(0, 50).concat(mine(250, 257)), '"2"', 250);
		await answered(await put(mine(0, 50).concat(mine(250, 256)), '"2"'));
		// One for another, one for none, and all that there are.
		await full(mine(1, 50).concat(mine(256, 257)), '"3"', 256);
		await full(mine(256, 257), '"3"', 256);
		const all = await answered(await put(mine(0, 256), '"3"'));
		assert.equal((all.relisted as string[]).length, 200);
		assert.equal((await read(consoleToken, "console")).permissions.length, 256);
		// One that SQL gave more than that can still say what it uses.
		await owner`INSERT INTO auth_permission VALUES ('console', ${mine(256, 257)[0]}, now())`;
		const more = await answered(await put(mine(1, 257), '"4"'));
		assert.deepEqual(
			[more.added, more.relisted, more.unlisted],
			[[], mine(256, 257), mine(0, 1)],
		);
		await full(mine(2, 258), '"5"', 257);
	});

	await scenario("two-lists-for-one-version-are-one-list", async () => {
		const { version, etag } = await read();
		const [first, second] = await overlap("auth_audit", [
			() => send([stream], etag),
			() => send([status], etag),
		]);
		assert.deepEqual((await answered(first)).unlisted, [status]);
		assert.equal(await why(second, 412), "precondition_failed");
		assert.equal((await read()).version, version + 1);
		// As two instances that start at once.
		const { id } = await newest();
		const both = [stream, status];
		const same = await overlap("auth_audit", [
			() => send(both, `"${version + 1}"`),
			() => send(both, `"${version + 1}"`),
		]);
		for (const one of same)
			assert.equal((await answered(one)).version, version + 2);
		assert.equal((await newest()).id, Number(id) + 1, "one of them wrote");
	});

	await scenario("a-list-and-who-uses-its-app-do-not-wait", async () => {
		const audit: Parameters<typeof during>[0] = (tx) =>
			tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`;
		// All its locks are held when it waits to be recorded. A new app session
		// takes this one, through its foreign key.
		await answered(
			await during(
				audit,
				() => relist(gatewayToken, "gateway", [stream]),
				(tx) =>
					tx`SELECT 1 FROM auth_app WHERE app = 'gateway' FOR KEY SHARE NOWAIT`,
			),
		);
		await answered(await relist(gatewayToken, "gateway", [stream, status]));
		// And a list takes this one, to mark what a role or a ceiling is given.
		for (const set of [
			() => setRoleGrants("owner-user", "acme", "crew", [stream]),
			() => setCeiling("owner-user", "acme", { permissions: [stream] }),
		])
			await during<unknown>(
				audit,
				set,
				(tx) =>
					tx`SELECT 1 FROM auth_permission WHERE permission = ${stream} FOR NO KEY UPDATE NOWAIT`,
			);
		await setCeiling("owner-user", "acme", { permissions: [stream, status] });
	});

	await scenario("what-no-app-has-is-in-no-ceiling-and-no-role", async () => {
		const session = as({ cookie: ownerCookie, "if-match": "*" });
		const unknown = ["gateway:later:use", "nobody:later:use"];
		await unchanged(async () => {
			for (const path of ["ceiling", "roles/engineer"])
				assert.deepEqual(
					await json(
						await expect(
							await call("PUT", `/v1/orgs/acme/${path}`, {
								headers: session,
								body: { permissions: [stream, ...unknown] },
							}),
							409,
						),
					),
					{ error: "unknown_permission", permissions: unknown },
					path,
				);
		});
		assert.deepEqual(await may(), [stream, status]);
	});

	await scenario("no-grant-of-what-is-deleted-meanwhile", async () => {
		const brief = "gateway:brief:use";
		for (const set of [
			() => setCeiling("owner-user", "acme", { permissions: [stream, brief] }),
			() => setRoleGrants("owner-user", "acme", "engineer", [stream, brief]),
		]) {
			await owner`INSERT INTO auth_permission VALUES ('gateway', ${brief})`;
			await who("owner-user");
			const answer = await during<unknown>(
				(tx) =>
					tx`SELECT 1 FROM auth_permission WHERE permission = ${brief} FOR UPDATE`,
				() =>
					set().catch(({ reason, detail, code }) => ({
						reason,
						detail,
						code,
					})),
				async (tx) => {
					// Who deletes one takes what names it next, so whoever waits for the
					// permission may hold none of that yet.
					await tx`SELECT 1 FROM auth_org_ceiling WHERE org_id = 'acme' FOR UPDATE NOWAIT`;
					await tx`SELECT 1 FROM auth_role_grant WHERE org_id = 'acme' FOR UPDATE NOWAIT`;
					await tx`DELETE FROM auth_permission WHERE permission = ${brief}`;
				},
			);
			assert.deepEqual(answer, {
				reason: "unknown_permission",
				detail: { permissions: [brief] },
				code: undefined,
			});
		}
		assert.deepEqual(await may(), [stream, status], "and nothing was written");
	});

	await scenario("the-tables-refuse-it-too", () =>
		unchanged(async () => {
			for (const [write, code] of [
				["INSERT INTO auth_org_ceiling VALUES ('acme', 'gateway:no:use')"],
				[
					"INSERT INTO auth_role_grant VALUES ('acme', 'crew', 'gateway:no:use')",
				],
				[
					`UPDATE auth_org_ceiling SET permission = 'gateway:no:use' WHERE org_id = 'acme' AND permission = '${stream}'`,
				],
				[
					"INSERT INTO auth_permission VALUES ('gateway', 'other:x:use')",
					"23514",
				],
				// The same name for a second app.
				[
					`INSERT INTO auth_permission VALUES ('console', '${stream}')`,
					"23514",
				],
				[
					"INSERT INTO auth_permission VALUES ('gateway', 'gateway:x:y', now())",
					"42501",
				],
				["DELETE FROM auth_permission WHERE false", "42501"],
				["UPDATE auth_permission SET permission = 'gateway:x:y'", "42501"],
				["UPDATE auth_permission SET app = 'gateway'", "42501"],
				["TRUNCATE auth_permission CASCADE", "42501"],
			])
				assert.equal(
					await sqlState(() => runtime.unsafe(write)),
					code ?? "23503",
					write,
				);
			// Nor does anybody lose something because its owner deletes a permission.
			for (const write of [
				`DELETE FROM auth_permission WHERE permission = '${stream}'`,
				"DELETE FROM auth_app WHERE app = 'gateway'",
			])
				assert.equal(await sqlState(() => owner.unsafe(write)), "23503", write);
		}),
	);

	await scenario("an-app-reads-and-sends-its-own-list-only", async () => {
		const own = async (bearer: string, app: string) => [
			await readManifest(bearer, app),
			await manifest(bearer, app, { permissions: [] }, "*"),
		];
		const before = await everything();
		const { etag } = await read();
		for (const [bearer, app, code, reason] of [
			[gatewayToken, "console", 403, "app_client_mismatch"],
			[consoleToken, "gateway", 403, "app_client_mismatch"],
			[gatewayToken, "nobody", 403, "app_client_mismatch"],
			[
				await mint(gatewayToken, { scope: "other" }),
				"gateway",
				403,
				"apps_register_scope_required",
			],
			[aliceToken, "gateway", 401, "client_credentials_token_required"],
			["", "gateway", 401, "client_credentials_token_required"],
		] as const)
			for (const answer of await own(bearer, app))
				assert.equal(await why(answer, code), reason, `${app} ${reason}`);
		for (const [method, body] of [
			["GET", undefined],
			["PUT", { permissions: [] }],
		] as const)
			assert.equal(
				await why(
					await call(method, "/v1/apps/gateway/manifest", {
						headers: as({ cookie: ownerCookie, "if-match": etag }),
						body,
					}),
					401,
				),
				"client_credentials_token_required",
				"a platform owner is no app",
			);
		assert.deepEqual(await everything(), before);
		const { apps: listed } = await json(
			await expect(
				await call("GET", "/v1/apps", { headers: { cookie: ownerCookie } }),
				200,
			),
		);
		for (const app of listed as Record<string, unknown>[])
			assert.deepEqual(Object.keys(app).sort(), [
				"access_token_seconds",
				"app",
				"app_sessions",
				"audience",
				"client_id",
				"created_at",
				"name",
				"off",
				"redirects",
				"sign_out",
				"type",
				"version",
			]);
	});

	await scenario("a-permission-of-another-app-gives-nothing-here", async () => {
		const made = await provision(
			{ app: "third", audience: "https://third.test" },
			as({ cookie: ownerCookie }),
		);
		const third = (await (await expect(made, 201)).json()) as Client;
		const use = "third:x:use";
		await answered(
			await manifest(
				await machine(third),
				"third",
				{ permissions: [use] },
				"*",
			),
		);
		await setCeiling("owner-user", "acme", {
			permissions: [stream, status, use],
		});
		await setRoleGrants("owner-user", "acme", "engineer", [
			stream,
			status,
			use,
		]);
		assert.deepEqual(await may(), [stream, status]);
		assert.deepEqual(
			await apps.effectivePermissions("alice", "https://third.test"),
			[{ id: "acme", permissions: [use] }],
		);
	});

	await scenario(
		"without-its-keys-nothing-starts",
		async () => {
			const starts = async () => (await build()).dispose();
			const stops = (name: string, how: string) =>
				assert.rejects(
					build(),
					new RegExp(`^Error: ${name} is missing on "\\w+", or is not as`),
					how,
				);
			const keys: [string, string, string[]][] = [];
			for (const table of ["auth_org_ceiling", "auth_role_grant"])
				keys.push([
					table,
					`${table}_registered`,
					[
						"FOREIGN KEY (permission) REFERENCES auth_permission(permission) ON DELETE CASCADE",
						"FOREIGN KEY (permission) REFERENCES auth_permission(permission) DEFERRABLE INITIALLY DEFERRED",
						"FOREIGN KEY (permission) REFERENCES auth_permission(permission) NOT VALID",
					],
				]);
			keys.push([
				"auth_permission",
				"auth_permission_prefix",
				[
					"CHECK (split_part(permission, ':', 1) = app) NOT VALID",
					"CHECK (permission <> app)",
				],
			]);
			const defined = async (name: string) =>
				String(
					(
						await owner`SELECT pg_get_constraintdef(oid) AS made FROM pg_constraint WHERE conname = ${name}`
					)[0].made,
				);
			for (const [table, name, others] of keys) {
				const add = (made: string) =>
					owner.unsafe(`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${made}`);
				const drop = () =>
					owner.unsafe(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
				const made = await defined(name);
				await drop();
				await stops(name, "dropped");
				for (const other of others) {
					await add(other);
					await stops(name, other);
					await drop();
				}
				await add(made);
				await starts();
				if (table === "auth_permission") continue;
				// Its key says the same, and holds nothing.
				await owner.unsafe(`ALTER TABLE ${table} DISABLE TRIGGER ALL`);
				await stops(name, "switched off");
				await owner.unsafe(`ALTER TABLE ${table} ENABLE TRIGGER ALL`);
				await starts();
			}
			// The keys lean on the index, so without it they are gone too.
			const index = "auth_permission_name";
			const [{ made }] =
				await owner`SELECT pg_get_indexdef(${index}::regclass) AS made`;
			const link = await defined("auth_role_grant_registered");
			await owner.unsafe(`DROP INDEX ${index} CASCADE`);
			await stops(index, "dropped");
			for (const other of [
				made.replace("UNIQUE ", ""),
				`${made} WHERE unlisted_since IS NULL`,
			]) {
				await owner.unsafe(other);
				await stops(index, other);
				await owner.unsafe(`DROP INDEX ${index}`);
			}
			await owner.unsafe(made);
			for (const table of ["auth_org_ceiling", "auth_role_grant"]) {
				await stops(`${table}_registered`, "gone with the index");
				await owner.unsafe(
					`ALTER TABLE ${table} ADD CONSTRAINT ${table}_registered ${link}`,
				);
			}
			await starts();
		},
		20_000,
	);

	const [{ deadlocks }] = await owner`
		SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname=current_database()`;
	assert.equal(deadlocks, 0, "nothing waited in a circle");
});
