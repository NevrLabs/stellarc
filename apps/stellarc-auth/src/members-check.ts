import assert from "node:assert/strict";
import { Refused } from "./area";
import {
	as,
	build,
	call,
	check,
	cookie,
	createRuntimeRole,
	decision,
	during,
	expect,
	json,
	live,
	machine,
	migrate,
	migrateTo,
	orgLock,
	overlap,
	owner,
	rows,
	runtime,
	scenario,
	seed,
	setCeiling,
	setRoleGrants,
	sqlState,
	userToken,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import { mayChangeRoles } from "./members";

const stream = "gateway:llm:stream";
type Person = {
	user: string;
	name: string;
	email: string;
	roles: string[];
	banned: boolean;
	since: string;
};

await check(async () => {
	await createRuntimeRole();

	const join = (user: string, org: string, role: string) =>
		owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			VALUES (${`${org}-${user}`}, ${org}, ${user}, ${role}, '2026-01-02T03:04:05Z')`;

	await scenario(
		"a-person-twice-in-an-org-or-with-two-passwords-stops-the-migration",
		async () => {
			await migrateTo("roles");
			await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('old', 'Old', 'old', now()), ('older', 'Older', 'older', now())`;
			await owner`INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt") VALUES ('una', 'Una', 'una@identity.invalid', true, now()), ('duo', 'Duo', 'duo@identity.invalid', true, now())`;
			await owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES
				('1', 'old', 'duo', 'admin', now()), ('2', 'old', 'duo', 'member', now()),
				('3', 'older', 'una', 'crew', now()), ('4', 'older', 'una', 'crew', now()), ('5', 'older', 'duo', 'crew', now())`;
			await assert.rejects(
				migrate(),
				/member_twice: member has more than one row for old duo, older una$/,
			);
			assert.equal(
				await rows(owner`SELECT count(*)::int AS n FROM member`),
				5,
				"nothing was merged",
			);
			await owner`DELETE FROM member WHERE id IN ('2', '4')`;
			await owner`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt") VALUES
				('1', 'una', 'credential', 'una', 'x', now()), ('2', 'una', 'credential', 'una', 'y', now()),
				('3', 'duo', 'credential', 'duo', 'x', now()), ('4', 'duo', 'other', 'duo', null, now()), ('5', 'duo-2', 'other', 'duo', null, now())`;
			await assert.rejects(
				migrate(),
				/password_twice: account has more than one password row for una$/,
			);
			await owner`DELETE FROM account WHERE id='2'`;
			await migrate();
			assert.equal(
				await sqlState(() => join("una", "older", "admin")),
				"23505",
				"nor can anybody be added twice from now on",
			);
			await owner`DELETE FROM "user"`;
			await owner`DELETE FROM organization`;
		},
	);

	const { bootstrap } = await seed();
	const { ownerCookie, gateway, gatewayToken } = await withGateway();
	const { kernel } = await withKernel(bootstrap);
	await setCeiling("owner-user", "acme", { permissions: [stream] });
	await setRoleGrants("owner-user", "acme", "engineer", [stream]);
	for (const role of ["crew", "viewer", "writer"])
		await setRoleGrants("owner-user", "acme", role, []);

	/** Who is in acme when a case begins. `alice` is an engineer in `beta` too. */
	const cast: Record<string, string> = {
		olga: "owner",
		odin: "owner",
		adam: "admin",
		ada: "admin",
		audie: "auditor",
		pete: "crew",
		alice: "engineer",
	};
	for (const id of ["olga", "odin", "adam", "ada", "audie", "pete", "zoe"])
		await owner`
			INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt")
			VALUES (${id}, ${`${id[0].toUpperCase()}${id.slice(1)} Person`}, ${`${id}@identity.invalid`}, true, now())`;
	// An owner without a password can't sign in. No case uses this one.
	await owner`
		INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt")
		SELECT id, id, 'credential', id, 'unused', now() FROM "user" ON CONFLICT DO NOTHING`;
	await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('beta', 'Beta', 'beta', now())`;
	await join("alice", "beta", "engineer");
	const reset = async (changed: Record<string, string> = {}) => {
		await owner`UPDATE "user" SET banned=false, "banExpires"=null`;
		await owner`DELETE FROM member WHERE "organizationId"='acme'`;
		for (const [user, role] of Object.entries({ ...cast, ...changed }))
			await join(user, "acme", role);
	};
	const sessions = new Map<string, string>();
	const signedInAs = async (user: string) => {
		const held = sessions.get(user) ?? (await cookie(user));
		sessions.set(user, held);
		return as({ cookie: held });
	};
	const change = async (
		by: string,
		user: string,
		body: unknown,
		org = "acme",
	) =>
		call("PATCH", `/v1/orgs/${org}/members/${user}/roles`, {
			headers: await signedInAs(by),
			body,
		});
	const remove = async (by: string, user: string, org = "acme") =>
		call("DELETE", `/v1/orgs/${org}/members/${user}`, {
			headers: await signedInAs(by),
		});
	const leave = async (by: string, org = "acme") =>
		call("POST", `/v1/orgs/${org}/leave`, { headers: await signedInAs(by) });
	const read = async (by: string, path: string) =>
		call("GET", path, { headers: await signedInAs(by) });
	const held = async (user: string, org = "acme") =>
		(
			await owner`SELECT role FROM member WHERE "userId"=${user} AND "organizationId"=${org}`
		)[0]?.role;
	const newest = async () => {
		const [row] = await owner`
			SELECT id, kind, actor, subject, org_id, detail FROM auth_audit ORDER BY id DESC LIMIT 1`;
		return { ...row };
	};
	const answer = async (r: Response) => json(await expect(r, 200));
	/** Refused, with this and nothing written about a change. */
	const refuses = async (
		r: Promise<Response>,
		status: number,
		error: string,
		what = error,
	) => {
		const before = JSON.stringify(await everyone());
		const got = await r;
		assert.deepEqual(
			[got.status, (await json(got)).error],
			[status, error],
			what,
		);
		assert.equal(JSON.stringify(await everyone()), before, what);
	};
	const everyone = () =>
		owner`SELECT "organizationId", "userId", role FROM member ORDER BY 1, 2`;
	const newAgent = async (name: string) => {
		const made = await call("POST", "/v1/orgs/acme/agents", {
			headers: as({ cookie: ownerCookie }),
			body: { name },
		});
		return (await json(await expect(made, 201))) as { id: string };
	};
	await reset();

	await scenario("who-may-give-and-take-what-is-one-table", async () => {
		const changes = ["crew", "owner", "admin", "auditor"].flatMap((role) => [
			{ add: [role], remove: [] as string[] },
			{ add: [] as string[], remove: [role] },
		]);
		/** `.` may, `O` only an owner may, `A` only an owner or admin, `S` nobody to
		 * themselves. Gives and takes: crew, owner, admin, auditor. */
		const table: [string, string, string][] = [
			["owner", "owner", "........"],
			["owner", "admin", "........"],
			["owner", "auditor", "........"],
			["owner", "crew", "........"],
			["admin", "owner", "OOOOOOOO"],
			["admin", "admin", "OOOOOOOO"],
			["admin", "auditor", "OOOOOOOO"],
			["admin", "crew", "..OOOOOO"],
			["auditor", "owner", "AAAAAAAA"],
			["auditor", "admin", "AAAAAAAA"],
			["auditor", "auditor", "AAAAAAAA"],
			["auditor", "crew", "AAAAAAAA"],
			["crew", "owner", "AAAAAAAA"],
			["crew", "admin", "AAAAAAAA"],
			["crew", "auditor", "AAAAAAAA"],
			["crew", "crew", "AAAAAAAA"],
			["owner", "self", "S.S.S.S."],
			["admin", "self", "S.S.S.S."],
			["auditor", "self", "AAAAAAAA"],
			["crew", "self", "AAAAAAAA"],
		];
		const said: Record<string, string> = {
			org_owner_required: "O",
			org_admin_required: "A",
			own_role: "S",
		};
		for (const [caller, target, expected] of table) {
			const self = target === "self";
			const has = [self ? caller : target, "viewer"].sort();
			const got = changes.map((change) => {
				try {
					const next = mayChangeRoles({
						actor: [caller, "viewer"],
						self,
						held: has,
						banned: false,
						anotherOwner: true,
						unknown: [],
						...change,
					});
					const wanted = new Set([...has, ...change.add]);
					for (const role of change.remove) wanted.delete(role);
					assert.deepEqual(next, [...wanted].sort());
					return ".";
				} catch (error) {
					if (!(error instanceof Refused)) throw error;
					assert.equal(error.status, 403);
					return said[error.reason];
				}
			});
			assert.equal(got.join(""), expected, `${caller} changes ${target}`);
		}
	});

	await scenario("the-rules-are-asked-in-their-order", async () => {
		const all = {
			actor: ["crew"],
			self: true,
			held: ["owner"],
			banned: false,
			anotherOwner: false,
			add: ["admin"],
			remove: ["owner"],
			unknown: ["ghost"],
		};
		const reason = (change: Partial<typeof all>) => {
			try {
				return mayChangeRoles({ ...all, ...change }).join();
			} catch (error) {
				return error instanceof Refused ? error.reason : String(error);
			}
		};
		assert.equal(reason({}), "org_admin_required");
		const admin = { actor: ["admin"] };
		assert.equal(reason({ ...admin, self: false }), "org_owner_required");
		assert.equal(reason(admin), "own_role");
		const boss = { actor: ["owner"], self: false };
		assert.equal(reason(boss), "last_owner");
		const other = { ...boss, anotherOwner: true };
		assert.equal(reason(other), "unknown_role");
		assert.equal(
			reason({ ...other, unknown: [], banned: true }),
			"user_banned",
		);
		assert.equal(reason({ ...other, unknown: [] }), "admin");
		// Nobody is protected as the last owner by being banned.
		assert.equal(reason({ ...boss, banned: true, add: [], unknown: [] }), "");
	});

	await scenario("the-list-is-for-who-runs-the-org", async () => {
		const path = "/v1/orgs/acme/members";
		await owner`UPDATE "user" SET banned=true WHERE id='pete'`;
		await owner`UPDATE "user" SET banned=true, "banExpires"=now() - interval '1 minute' WHERE id='ada'`;
		for (const by of ["olga", "adam", "owner-user"]) {
			const { members, next } = (await answer(await read(by, path))) as {
				members: Person[];
				next: string | null;
			};
			assert.equal(next, null);
			assert.deepEqual(
				members.map(({ user }) => user),
				Object.keys(cast).sort(),
				by,
			);
			assert.deepEqual(members[5], {
				user: "olga",
				name: "Olga Person",
				email: "olga@identity.invalid",
				roles: ["owner"],
				banned: false,
				since: "2026-01-02T03:04:05.000Z",
			});
			assert.deepEqual(
				members.filter(({ banned }) => banned).map(({ user }) => user),
				["pete"],
				"a ban that has ended is none",
			);
		}
		await owner`UPDATE member SET role=' b ,Bad Role,,b,\ta' WHERE "userId"='pete'`;
		const pete = (
			(await answer(await read("adam", path))).members as Person[]
		).find(({ user }) => user === "pete");
		assert.deepEqual(pete?.roles, ["Bad Role", "a", "b"]);
		const seen: string[] = [];
		let after = "";
		do {
			const { members, next } = (await answer(
				await read("adam", `${path}?limit=3${after}`),
			)) as { members: Person[]; next: string | null };
			seen.push(...members.map(({ user }) => user));
			after = next ? `&after=${next}` : "";
		} while (after && seen.length < 50);
		assert.deepEqual(seen, Object.keys(cast).sort());
		await owner`UPDATE "user" SET banned=false, "banExpires"=null`;

		// A member, an auditor, one of another org, and the same where there is none.
		for (const what of ["members", "roles"]) {
			for (const by of ["alice", "audie", "zoe", "bob"])
				for (const org of ["acme", "beta", "nowhere"])
					await refuses(
						read(by, `/v1/orgs/${org}/${what}`),
						403,
						"org_admin_required",
						`${by} reads the ${what} of ${org}`,
					);
			await refuses(
				read("olga", `/v1/orgs/nowhere/${what}`),
				403,
				"org_admin_required",
			);
			await refuses(
				read("owner-user", `/v1/orgs/nowhere/${what}`),
				404,
				"unknown_org",
			);
			await expect(await read("adam", `/v1/orgs/acme/${what}`), 200);
		}
		await reset();
	});

	await scenario("the-list-is-of-one-moment", async () => {
		const path = "/v1/orgs/acme/members";
		const before = await (await read("adam", path)).text();
		const got = await during(
			(tx) => tx`LOCK TABLE organization IN ACCESS EXCLUSIVE MODE`,
			() => read("adam", path),
			() =>
				owner`UPDATE member SET role='member' WHERE "organizationId"='acme'`,
		);
		assert.equal(await (await expect(got, 200)).text(), before);
		await reset();
	});

	await scenario("a-role-that-is-given-works-at-once", async () => {
		const bearer = await userToken(gateway, await cookie("pete"));
		const may = async () =>
			(await answer(await decision(gatewayToken, bearer, "acme"))).permissions;
		assert.deepEqual(await may(), []);
		assert.deepEqual(
			await answer(
				await change("adam", "pete", {
					add: ["viewer", "engineer", "viewer"],
					remove: ["crew", "writer"],
				}),
			),
			{
				org: "acme",
				user: "pete",
				roles: ["engineer", "viewer"],
				previous: ["crew"],
			},
		);
		assert.equal(await held("pete"), "engineer,viewer");
		const { id, ...row } = await newest();
		assert.deepEqual(row, {
			kind: "member.roles",
			actor: "user:adam",
			subject: "user:pete",
			org_id: "acme",
			detail: {
				org: "acme",
				added: ["engineer", "viewer"],
				removed: ["crew"],
				previous: ["crew"],
				roles: ["engineer", "viewer"],
			},
		});
		assert.deepEqual(await may(), [stream]);

		// What is held already, or not held, changes nothing.
		for (const body of [
			{ add: ["viewer"], remove: ["crew", "Anything Else"] },
			{ add: [] },
			{ remove: [""] },
		])
			assert.deepEqual(await answer(await change("adam", "pete", body)), {
				org: "acme",
				user: "pete",
				roles: ["engineer", "viewer"],
				previous: ["engineer", "viewer"],
			});
		assert.equal((await newest()).id, id, "nor writes anything");
		await answer(await change("adam", "pete", { remove: ["engineer"] }));
		assert.deepEqual(await may(), []);
		await reset();
	});

	await scenario("only-who-runs-the-org-changes-its-people", async () => {
		// Whoever they are elsewhere: `bob` is in the platform org, `owner-user` owns
		// it, `alice` is in this org, `zoe` in none.
		await owner`UPDATE member SET role='owner' WHERE "organizationId"='beta'`;
		for (const by of ["alice", "audie", "zoe", "bob", "owner-user"])
			for (const org of ["acme", "nowhere"])
				for (const user of ["pete", "olga", by, "nobody"]) {
					const what = `${by} on ${user} in ${org}`;
					await refuses(
						change(by, user, { add: ["owner"] }, org),
						403,
						"org_admin_required",
						what,
					);
					await refuses(remove(by, user, org), 403, "org_admin_required", what);
				}
		const { id: _, ...row } = await newest();
		assert.deepEqual(
			row,
			{
				kind: "manage.deny",
				actor: "user:owner-user",
				subject: "/v1/orgs/:org/members/:user",
				org_id: null,
				detail: { reason: "org_admin_required" },
			},
			"what somebody typed is not kept",
		);
		await owner`UPDATE member SET role='engineer' WHERE "organizationId"='beta'`;
	});

	await scenario("what-only-an-owner-gives-or-takes", async () => {
		for (const role of ["owner", "admin", "auditor"]) {
			await refuses(
				change("adam", "pete", { add: [role] }),
				403,
				"org_owner_required",
			);
			await refuses(
				change("adam", "pete", { remove: [role] }),
				403,
				"org_owner_required",
			);
		}
		for (const user of ["olga", "ada", "audie"]) {
			await refuses(
				change("adam", user, { add: ["crew"] }),
				403,
				"org_owner_required",
			);
			await refuses(remove("adam", user), 403, "org_owner_required");
		}
		await answer(await change("olga", "pete", { add: ["admin"] }));
		await answer(await change("olga", "adam", { remove: ["admin"] }));
		await refuses(
			change("adam", "alice", { add: ["crew"] }),
			403,
			"org_admin_required",
		);
		await answer(await change("pete", "alice", { add: ["crew"] }));
		assert.deepEqual(
			[await held("alice"), await held("alice", "beta"), await held("audie")],
			["crew,engineer", "engineer", "auditor"],
			"her roles in this org, and nobody else's",
		);
		assert.deepEqual(await answer(await remove("olga", "ada")), {
			removed: "ada",
		});
		assert.deepEqual(await answer(await remove("olga", "odin")), {
			removed: "odin",
		});
		await reset();
	});

	await scenario("nobody-gives-themselves-anything", async () => {
		for (const by of ["olga", "adam"]) {
			for (const role of ["crew", "admin", "owner"])
				await refuses(change(by, by, { add: [role] }), 403, "own_role");
			await refuses(remove(by, by), 403, "own_membership");
		}
		assert.deepEqual(
			(await answer(await change("olga", "olga", { remove: ["owner"] }))).roles,
			[],
		);
		// Nor by dropping what they hold, when `member` grants something.
		await setRoleGrants("owner-user", "acme", "member", [stream]);
		const bearer = await userToken(gateway, await cookie("adam"));
		assert.deepEqual(
			(await answer(await change("adam", "adam", { remove: ["admin"] }))).roles,
			[],
		);
		assert.deepEqual(
			(await answer(await decision(gatewayToken, bearer, "acme"))).permissions,
			[],
			"still a member, who may nothing",
		);
		await setRoleGrants("owner-user", "acme", "member", []);
		await refuses(
			change("adam", "adam", { add: ["crew"] }),
			403,
			"org_admin_required",
		);
		assert.deepEqual(await answer(await leave("adam")), { left: "acme" });
		await reset();
	});

	await scenario("an-org-keeps-its-last-owner", async () => {
		await reset({ odin: "crew" });
		const alone = async (what: string) => {
			await refuses(
				change("olga", "olga", { remove: ["owner"] }),
				409,
				"last_owner",
				what,
			);
			await refuses(leave("olga"), 409, "last_owner", what);
		};
		await alone("the only one");
		await reset({ odin: "crew owner" });
		await alone("beside a name that only holds the word");
		await reset();
		await owner`UPDATE account SET password=null WHERE "userId"='odin'`;
		await alone("beside one who has no password");
		await owner`UPDATE account SET password='unused' WHERE "userId"='odin'`;
		await owner`UPDATE "user" SET banned=true WHERE id='odin'`;
		await alone("beside one who is banned");
		await owner`UPDATE "user" SET "banExpires"=now() - interval '1 minute' WHERE id='odin'`;
		await alone("beside one who can't sign in, though their ban has ended");
		// A name that is padded counts.
		await owner`UPDATE "user" SET banned=false, "banExpires"=null WHERE id='odin'`;
		await owner`UPDATE member SET role='crew,\t owner ' WHERE "userId"='odin'`;
		assert.deepEqual(await answer(await leave("olga")), { left: "acme" });
		await reset();

		// A banned one can go. Then an org without an owner who can act is not stuck.
		await owner`UPDATE "user" SET banned=true WHERE id IN ('odin')`;
		await answer(await change("olga", "odin", { remove: ["owner"] }));
		await reset();
		await owner`UPDATE "user" SET banned=true WHERE id IN ('olga', 'odin')`;
		await answer(await change("adam", "pete", { add: ["viewer"] }));
		await answer(await remove("adam", "pete"));
		await answer(await leave("adam"));
		await reset();

		// Two whose bans have ended, still signed in: neither counts for the other,
		// until there is an owner who can sign in.
		await signedInAs("olga");
		await signedInAs("odin");
		await owner`
			UPDATE "user" SET banned=true, "banExpires"=now() - interval '1 minute' WHERE id IN ('olga', 'odin')`;
		await alone("beside another whose ban has ended");
		for (const [by, user] of [
			["olga", "odin"],
			["odin", "olga"],
		])
			await refuses(change(by, user, { remove: ["owner"] }), 409, "last_owner");
		await answer(await change("olga", "pete", { add: ["owner"] }));
		await answer(await change("olga", "odin", { remove: ["owner"] }));
		await answer(await leave("olga"));
		await reset();
	});

	await scenario("what-a-change-may-say", async () => {
		const many = Array.from({ length: 51 }, (_, i) => `r${i}`);
		for (const [body, error] of [
			[{}, "invalid_roles"],
			[{ add: null }, "invalid_roles"],
			[{ add: "crew" }, "invalid_roles"],
			[{ add: many }, "invalid_roles"],
			[{ remove: many }, "invalid_roles"],
			[{ add: ["viewer"], remove: ["viewer"] }, "invalid_roles"],
			[{ add: ["Viewer"] }, "invalid_role"],
			[{ add: ["crew,owner"] }, "invalid_role"],
			[{ add: [" crew"] }, "invalid_role"],
			[{ add: [1] }, "invalid_role"],
			[{ remove: [null] }, "invalid_role"],
			[{ roles: ["crew"] }, "unknown_field"],
		] as const)
			await refuses(
				change("olga", "pete", body),
				400,
				error,
				JSON.stringify(body),
			);
		assert.deepEqual(
			await json(
				await expect(
					await change("olga", "pete", { add: ["ghost", "viewer", "sailor"] }),
					409,
				),
			),
			{ error: "unknown_role", roles: ["ghost", "sailor"] },
		);
		const { id: agent } = await newAgent("helper");
		for (const user of ["nobody", "zoe", agent]) {
			await refuses(
				change("olga", user, { add: ["crew"] }),
				404,
				"unknown_member",
			);
			await refuses(remove("olga", user), 404, "unknown_member");
		}
	});
	await scenario("a-name-that-is-no-role-stays-until-it-is-taken", async () => {
		await reset({ pete: " crew,Bad Role ,,crew,\tOther Thing" });
		assert.deepEqual(
			await answer(await change("adam", "pete", { add: ["viewer"] })),
			{
				org: "acme",
				user: "pete",
				roles: ["Bad Role", "Other Thing", "crew", "viewer"],
				previous: ["Bad Role", "Other Thing", "crew"],
			},
		);
		assert.equal(await held("pete"), "Bad Role,Other Thing,crew,viewer");
		await answer(
			await change("adam", "pete", { remove: ["Bad Role", "viewer"] }),
		);
		assert.equal(await held("pete"), "Other Thing,crew");
		// Somebody typed them, so the trail only says how many there were.
		assert.deepEqual((await newest()).detail, {
			org: "acme",
			added: [],
			removed: ["viewer"],
			removed_unnamed: 1,
			previous: ["crew", "viewer"],
			previous_unnamed: 2,
			roles: ["crew"],
			roles_unnamed: 1,
		});
		await answer(await remove("adam", "pete"));
		assert.deepEqual((await newest()).detail, {
			org: "acme",
			previous: ["crew"],
			previous_unnamed: 1,
		});
		await reset();
	});

	await scenario(
		"who-loses-every-role-has-none-and-nobody-too-many",
		async () => {
			await answer(await change("adam", "pete", { remove: ["crew"] }));
			assert.equal(await held("pete"), "");
			await answer(await change("adam", "pete", { add: ["crew"] }));
			assert.equal(await held("pete"), "crew");
			// `member` is a role as any other, and nobody gets it back by losing it.
			await reset({ pete: "member" });
			const none = await answer(
				await change("adam", "pete", { remove: ["member"] }),
			);
			assert.deepEqual([none.roles, none.previous], [[], ["member"]]);
			assert.equal(await held("pete"), "");
			const some = (n: number) =>
				Array.from({ length: n }, (_, i) => `Name ${i}`).join();
			await reset({ pete: some(50) });
			await refuses(
				change("adam", "pete", { add: ["crew"] }),
				409,
				"too_many_roles",
			);
			await answer(
				await change("adam", "pete", { add: ["crew"], remove: ["Name 0"] }),
			);
			await reset({ pete: some(60) });
			await refuses(
				change("adam", "pete", { add: ["crew"], remove: ["Name 0"] }),
				409,
				"too_many_roles",
			);
			await answer(await change("adam", "pete", { remove: ["Name 0"] }));
			await answer(
				await change("adam", "pete", {
					add: ["crew"],
					remove: ["Name 1", "Name 2"],
				}),
			);
			await reset();
		},
	);

	await scenario("who-is-banned-only-loses", async () => {
		await owner`UPDATE "user" SET banned=true WHERE id IN ('pete', 'alice')`;
		await refuses(
			change("olga", "pete", { add: ["viewer"], remove: ["crew"] }),
			409,
			"user_banned",
		);
		await answer(
			await change("olga", "pete", { add: ["crew"], remove: ["viewer"] }),
		);
		await answer(await change("olga", "pete", { remove: ["crew"] }));
		assert.equal(await held("pete"), "");
		await answer(await remove("adam", "alice"));
		await reset();
	});

	await scenario("in-the-platform-org-the-same-rules-hold", async () => {
		const org = "platform-org";
		const settings = async (by: string) =>
			(await read(by, "/v1/settings")).status;
		await answer(await change("owner-user", "bob", { add: ["admin"] }, org));
		await join("zoe", org, "member");
		assert.equal(await settings("bob"), 403, "its admin is no platform owner");
		for (const role of ["owner", "admin", "auditor"])
			await refuses(
				change("bob", "zoe", { add: [role] }, org),
				403,
				"org_owner_required",
			);
		await answer(await change("bob", "zoe", { remove: ["member"] }, org));
		await refuses(
			change("owner-user", "owner-user", { remove: ["owner"] }, org),
			409,
			"last_owner",
		);
		await answer(await change("owner-user", "bob", { add: ["owner"] }, org));
		assert.equal(await settings("bob"), 200, "its owner is one");
		await answer(await change("owner-user", "bob", { remove: ["owner"] }, org));
		assert.equal(await settings("bob"), 403);
		await answer(await remove("owner-user", "zoe", org));
	});

	await scenario("who-is-gone-is-gone-from-the-next-decision", async () => {
		const bearer = await userToken(gateway, await cookie("alice"));
		const kernelToken = await machine(kernel);
		await setCeiling("owner-user", "acme", {
			permissions: [stream, "kernel:shape:read"],
		});
		await setCeiling("owner-user", "beta", {
			permissions: [stream, "kernel:shape:read"],
		});
		for (const org of ["acme", "beta"])
			await setRoleGrants("owner-user", org, "engineer", [
				stream,
				"kernel:shape:read",
			]);
		await expect(
			await call("PATCH", "/v1/apps/kernel/settings", {
				headers: as({ cookie: ownerCookie }),
				body: { app_sessions: true },
			}),
			200,
		);
		const opened = await call("POST", "/v1/sessions", {
			headers: { authorization: `Bearer ${kernelToken}` },
			body: { token: await userToken(kernel, await cookie("alice")) },
		});
		const { session } = await json(await expect(opened, 201));
		const orgs = async () => {
			const got = await call("POST", "/v1/decisions/orgs", {
				headers: { authorization: `Bearer ${kernelToken}` },
				body: { session },
			});
			return ((await answer(got)).orgs as { id: string }[]).map(({ id }) => id);
		};
		for (const go of [() => remove("adam", "alice"), () => leave("alice")]) {
			assert.deepEqual(await orgs(), ["acme", "beta"]);
			await expect(await decision(gatewayToken, bearer, "acme"), 200);
			await answer(await go());
			assert.equal(
				await why(await decision(gatewayToken, bearer, "acme"), 403),
				"not_a_member",
			);
			assert.deepEqual(await orgs(), ["beta"]);
			await expect(await decision(gatewayToken, bearer, "beta"), 200);
			await reset();
		}
	});

	await scenario("anyone-can-leave-and-only-for-themselves", async () => {
		assert.deepEqual(await answer(await leave("pete")), { left: "acme" });
		const { id: _, ...row } = await newest();
		assert.deepEqual(row, {
			kind: "member.leave",
			actor: "user:pete",
			subject: "user:pete",
			org_id: "acme",
			detail: { org: "acme", previous: ["crew"] },
		});
		// Nor does it say which of the two it is.
		for (const org of ["acme", "nowhere"])
			await refuses(leave("pete", org), 403, "not_a_member");
		await refuses(leave("owner-user"), 403, "not_a_member");
		await reset();
	});

	await scenario("two-owners-at-once-leave-one", async () => {
		const owners = async () =>
			(await everyone()).filter(
				(row) => row.organizationId === "acme" && row.role === "owner",
			).length;
		const demote = (by: string, user: string) => () =>
			change(by, user, { remove: ["owner"] });
		for (const [calls, status, error] of [
			[
				[demote("olga", "odin"), demote("odin", "olga")],
				403,
				"org_admin_required",
			],
			[
				[() => remove("olga", "odin"), () => remove("odin", "olga")],
				403,
				"org_admin_required",
			],
			[[() => leave("olga"), () => leave("odin")], 409, "last_owner"],
			[[demote("olga", "olga"), demote("odin", "odin")], 409, "last_owner"],
		] as const) {
			// Signed in before, so that only the change waits.
			await signedInAs("olga");
			await signedInAs("odin");
			const [first, second] = await overlap("auth_audit", [...calls]);
			await expect(first, 200);
			assert.equal(await why(second, status), error);
			assert.equal(await owners(), 1);
			await reset();
		}
	});

	await scenario("who-they-change-is-looked-at-after-the-wait", async () => {
		await signedInAs("adam");
		const got = await during(
			orgLock("acme"),
			() => change("adam", "pete", { add: ["viewer"] }),
			() => owner`UPDATE member SET role='admin' WHERE "userId"='pete'`,
		);
		assert.equal(await why(got, 403), "org_owner_required");
		await reset();
		const banned = await during(
			orgLock("acme"),
			() => change("adam", "pete", { add: ["viewer"] }),
			() => owner`UPDATE "user" SET banned=true WHERE id='pete'`,
		);
		assert.equal(await why(banned, 409), "user_banned");
		await reset();
	});

	await scenario("two-changes-to-one-person-are-both-kept", async () => {
		await signedInAs("adam");
		await signedInAs("ada");
		const answers = await overlap("auth_audit", [
			() => change("adam", "pete", { add: ["viewer"], remove: ["crew"] }),
			() => change("ada", "pete", { add: ["writer"] }),
		]);
		for (const got of answers) await expect(got, 200);
		assert.equal(await held("pete"), "viewer,writer");
		await reset();
	});

	await scenario("no-role-is-given-while-it-is-deleted", async () => {
		await signedInAs("adam");
		const give = () => change("adam", "pete", { add: ["writer"] });
		const end = () =>
			call("DELETE", "/v1/orgs/acme/roles/writer", {
				headers: as({ cookie: ownerCookie, "if-match": "*" }),
			});
		const [given, kept] = await overlap("auth_audit", [give, end]);
		await expect(given, 200);
		assert.equal(await why(kept, 409), "role_in_use");
		await reset();
		const [gone, refused] = await overlap("auth_audit", [end, give]);
		await expect(gone, 200);
		assert.equal(await why(refused, 409), "unknown_role");
		assert.equal(await held("pete"), "crew");
	});

	await scenario("an-owners-change-and-their-demotion-take-turns", async () => {
		const org = "platform-org";
		await answer(await change("owner-user", "bob", { add: ["owner"] }, org));
		const session = await signedInAs("bob");
		const setting = (seconds: number) => () =>
			call("PATCH", "/v1/settings", {
				headers: session,
				body: { session_seconds: seconds },
			});
		const demote = () =>
			change("owner-user", "bob", { remove: ["owner"] }, org);
		const now = async () => (await live().apps.settings()).session_seconds;
		// It began first, so it finishes, and the demotion after it.
		const [set, demoted] = await overlap("auth_audit", [setting(700), demote]);
		await expect(set, 200);
		await expect(demoted, 200);
		assert.equal(await now(), 700);
		await answer(await change("owner-user", "bob", { add: ["owner"] }, org));
		const [first, late] = await overlap("auth_audit", [demote, setting(800)]);
		await expect(first, 200);
		assert.equal(await why(late, 403), "platform_owner_required");
		assert.equal(await now(), 700);
	});

	await scenario("who-may-not-never-waits", () =>
		// The lock is held until the answers are there.
		owner.begin(async (tx) => {
			await orgLock("acme")(tx);
			await orgLock("platform-org")(tx);
			for (const by of ["zoe", "pete", "owner-user"]) {
				await refuses(
					change(by, "alice", { add: ["crew"] }),
					403,
					"org_admin_required",
				);
				await refuses(remove(by, "alice"), 403, "org_admin_required");
			}
			await refuses(leave("zoe"), 403, "not_a_member");
			// Reading never does either.
			await expect(await read("adam", "/v1/orgs/acme/members"), 200);
		}),
	);

	await scenario(
		"many-changes-at-once-never-wait-in-a-circle",
		async () => {
			const boss = await cookie("owner-user");
			const { id: agent } = await newAgent("busy");
			await expect(
				await change("owner-user", "bob", { add: ["admin"] }, "platform-org"),
				200,
			);
			const manage =
				(method: string, path: string, body?: (n: number) => unknown) =>
				(n: number) =>
					call(method, path, {
						headers: as({ cookie: boss, "if-match": "*" }),
						body: body?.(n),
					});
			const odd = <T>(n: number, one: T, other: T) => (n % 2 ? one : other);
			const kinds: ((n: number) => Promise<Response>)[] = [
				manage("PUT", "/v1/orgs/acme/ceiling", (n) => ({
					permissions: odd(n, [stream], []),
				})),
				manage("PUT", "/v1/orgs/platform-org/ceiling", (n) => ({
					permissions: odd(n, [stream], []),
				})),
				manage("PUT", "/v1/orgs/acme/roles/engineer", (n) => ({
					permissions: odd(n, [stream], []),
				})),
				manage("PUT", `/v1/orgs/acme/agents/${agent}/roles`, (n) => ({
					roles: odd(n, ["crew"], []),
				})),
				manage("PATCH", "/v1/settings", (n) => ({ session_seconds: 600 + n })),
				manage("PATCH", "/v1/apps/gateway/settings", (n) => ({
					access_token_seconds: 100 + n,
				})),
				(n) =>
					call("PUT", "/v1/apps/gateway/manifest", {
						headers: {
							authorization: `Bearer ${gatewayToken}`,
							"if-match": "*",
						},
						body: {
							permissions: [stream, "gateway:mcp:status", `gateway:n${n}:use`],
						},
					}),
				(n) =>
					change(
						"adam",
						"pete",
						odd<object>(n, { add: ["viewer"] }, { remove: ["viewer"] }),
					),
				(n) =>
					change(
						"olga",
						"adam",
						odd<object>(n, { add: ["crew"] }, { remove: ["crew"] }),
					),
				(n) =>
					change(
						"owner-user",
						"bob",
						odd<object>(n, { add: ["auditor"] }, { remove: ["auditor"] }),
						"platform-org",
					),
			];
			// The one for the same address is replaced each time.
			kinds.push(async (n) =>
				call("POST", "/v1/orgs/acme/invitations", {
					headers: await signedInAs("adam"),
					body: { email: `guest-${n % 2}@identity.invalid`, roles: ["crew"] },
				}),
			);
			for (const by of ["adam", "olga", "owner-user"]) await signedInAs(by);
			const seen = new Map<number, number>();
			const each = async (kind: (n: number) => Promise<Response>) => {
				for (let n = 0; n < 12; n++) {
					const { status } = await kind(n);
					seen.set(status, (seen.get(status) ?? 0) + 1);
				}
			};
			await Promise.all(kinds.map(each));
			// 429 is for want of a place: eleven kinds, and eight places for people.
			console.log(`  answers: ${JSON.stringify(Object.fromEntries(seen))}`);
			assert.deepEqual(
				[...seen.keys()].filter((status) => ![200, 201, 429].includes(status)),
				[],
			);
			assert.ok((seen.get(200) ?? 0) > 60, "most of them went through");
		},
		30_000,
	);

	await scenario("the-runtime-role-moves-nobody", async () => {
		for (const statement of [
			`UPDATE member SET "userId"='zoe'`,
			`UPDATE member SET "organizationId"='beta'`,
			"TRUNCATE member",
		])
			assert.equal(
				await sqlState(() => runtime.unsafe(statement)),
				"42501",
				statement,
			);
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM pg_constraint WHERE contype='f' AND confrelid='member'::regclass`,
			),
			0,
			"nothing goes with a membership: say in the README what does, now",
		);
	});

	const [{ deadlocks }] = await owner`
		SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname=current_database()`;
	assert.equal(deadlocks, 0, "nothing waited in a circle");

	await scenario("without-its-index-nothing-starts", async () => {
		for (const [name, wider] of [
			[
				"member_organization_user",
				(made: string) => `${made} WHERE role <> 'x'`,
			],
			[
				"account_one_password",
				(made: string) => made.replace("credential", "other"),
			],
		] as const) {
			const [{ made }] = await owner`
				SELECT pg_get_indexdef(${name}::regclass) AS made`;
			const stops = () =>
				assert.rejects(build(), new RegExp(`^Error: ${name} is missing`));
			await owner`UPDATE pg_index SET indisvalid=false WHERE indexrelid=${name}::regclass`;
			await stops();
			await owner.unsafe(`DROP INDEX ${name}`);
			await stops();
			for (const other of [made.replace("UNIQUE ", ""), wider(made)]) {
				await owner.unsafe(other);
				await stops();
				await owner.unsafe(`DROP INDEX ${name}`);
			}
			await owner.unsafe(made);
			await (await build()).dispose();
		}
	});
});
