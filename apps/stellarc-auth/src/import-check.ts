import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmod,
	mkdtemp,
	open,
	rm,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword } from "better-auth/crypto";
import type postgres from "postgres";
import {
	authorize,
	build,
	call,
	check,
	cookie,
	decision,
	handedOut,
	json,
	machine,
	orgLock,
	origin,
	owner,
	ownerDsn,
	ownerSql,
	expect as responds,
	rows,
	scenario,
	setCeiling,
	setRoleGrants,
	signedIn,
	signIn,
	start,
	userToken,
	who,
	why,
	withGateway,
	withKernel,
} from "./check-harness";
import { importFile, type Reply, type Seams } from "./imports";
import { hashPassword as newHash } from "./password-rule";

const by = "owner@identity.invalid";
type Fields = Record<string, unknown>;
type Step = (tx: postgres.TransactionSql) => PromiseLike<unknown>;
type Sent = {
	source: string;
	orgs: Fields[];
	users: Fields[];
	members: Fields[];
};
const file = (source: string, more: Partial<Sent> = {}): Sent => ({
	source,
	orgs: [],
	users: [],
	members: [],
	...more,
});
const mail = (ext: string) => `${ext}@import.invalid`;
const person = (ext: string, more: Fields = {}) => ({
	ext,
	email: mail(ext),
	email_verified: true,
	name: `${ext} Importson`,
	...more,
});
const org = (ext: string, more: Fields = {}) => ({
	ext,
	name: `${ext} Works`,
	...more,
});
const member = (org: string, user: string, ...roles: string[]) => ({
	org,
	user,
	roles,
});
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

await check(async () => {
	const { bootstrap } = await start();
	const { gateway, gatewayToken } = await withGateway();
	const { kernel, appSettings } = await withKernel(bootstrap);
	await appSettings("kernel");

	/** All that is in the database, who is signed in and the audit trail too. */
	const whole = async () => {
		const found: Record<string, unknown> = {};
		for (const { name } of await owner`
			SELECT oid::regclass::text AS name FROM pg_class
			WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)
			found[name] = (
				await owner`SELECT to_jsonb(t) AS row FROM ${owner.unsafe(name)} t ORDER BY 1`
			).map(({ row }) => row);
		return found;
	};
	/** What people are known by and typed in the file. No answer and no audit row holds
	 * any of it: the first is looked at here, the second at the end. */
	const typed = (sent: Partial<Sent>) => {
		const all: string[] = [];
		for (const one of [...(sent.orgs ?? []), ...(sent.users ?? [])])
			for (const field of ["name", "email", "password"] as const) {
				const value = one?.[field];
				if (typeof value !== "string" || value.length < 8) continue;
				all.push(value, value.toLowerCase());
				handedOut.set(value, field);
			}
		return all;
	};
	const run = async (
		sent: Partial<Sent> | string,
		{
			apply = true,
			as = by,
			...seams
		}: { apply?: boolean; as?: string } & Seams = {},
	) => {
		const text = typeof sent === "string" ? sent : JSON.stringify(sent);
		const reply = await importFile(
			ownerSql,
			Buffer.from(text),
			{
				by: as,
				apply,
			},
			seams,
		);
		const said = JSON.stringify(reply);
		for (const value of typeof sent === "string" ? [] : typed(sent))
			assert.ok(!said.includes(value), "the answer holds what was typed");
		assert.equal(reply.sha256, sha(text));
		return reply;
	};
	const imported = async (sent: Partial<Sent>) => {
		const reply = await run(sent);
		assert.deepEqual(reply.errors, []);
		return reply;
	};
	/** The counts that are not 0. */
	const did = ({ counts }: Reply) =>
		Object.fromEntries(Object.entries(counts).filter(([, n]) => n));
	const errorsOf = (reply: Reply) =>
		reply.errors.map(({ error, at }) => [error, at]);
	const warningsOf = (reply: Reply) =>
		reply.warnings.map(({ warning, at, kind, ext }) =>
			at ? [warning, at] : [warning, kind, ext],
		);
	/** Refused with these, in the file's order, and nothing at all is written. */
	const refuses = async (
		sent: Partial<Sent> | string,
		errors: unknown[],
		options = {},
	) => {
		const before = await whole();
		const reply = await run(sent, options);
		assert.deepEqual(errorsOf(reply), errors);
		assert.deepEqual([did(reply), reply.map], [{}, []]);
		assert.deepEqual(await whole(), before, "nothing is written");
		return reply;
	};
	const newest = async () =>
		String((await owner`SELECT max(id) AS id FROM auth_audit`)[0].id);
	const after = async (id: string) =>
		(
			await owner`SELECT actor, kind, subject, org_id, detail FROM auth_audit WHERE id > ${id} ORDER BY id`
		).map((row) => ({ ...row }));
	const kinds = async (id: string) =>
		(await after(id)).map(({ kind, subject }) => `${kind} ${subject}`);
	const idOf = (reply: Reply, ext: string) =>
		String(reply.map.find((one) => one.ext === ext)?.id);
	const roleOf = async (user: string, inOrg: string) =>
		(
			await owner`SELECT role FROM member WHERE "userId"=${user} AND "organizationId"=${inOrg}`
		)[0]?.role;
	const hashOf = async (user: string) =>
		(
			await owner`SELECT password FROM account WHERE "userId"=${user} AND "providerId"='credential'`
		)[0]?.password;

	const words = "correct horse battery";
	const hash = await hashPassword(words);
	const enter = async (email: string, password: string) => {
		const { target } = await authorize(gateway, "");
		return signIn({
			email,
			password,
			oauth_query: target.search.slice(1),
		});
	};

	await scenario(
		"the-command-previews-applies-and-does-nothing-twice",
		async () => {
			const dir = await mkdtemp(join(tmpdir(), "import-"));
			const path = join(dir, "people.json");
			const command = async (
				args: string[],
				dsn: string | undefined = ownerDsn,
			) => {
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						`${import.meta.dir}/import.ts`,
					].concat(args),
					{
						env: { STELLARC_AUTH_OWNER_DATABASE_URL: dsn },
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [code, out, err] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				return { code, err, reply: (out ? JSON.parse(out) : null) as Reply };
			};
			const sent = file("old-place", {
				orgs: [org("o1"), org("o2", { id: "Old_Org-7" })],
				users: [
					person("mona", { email: "Mona@Import.invalid", password: hash }),
					person("nils", { id: "NilsOld_1", email_verified: false }),
					person("otto", { disabled: true, password: hash }),
				],
				members: [
					member("o1", "mona", "owner"),
					member("o1", "nils", "writer", "member", "writer"),
					member("o2", "mona"),
				],
			});
			const text = JSON.stringify(sent);
			typed(sent);
			try {
				await writeFile(path, text, { mode: 0o600 });
				const before = await whole();
				const dry = await command([path, "--by", by]);
				assert.deepEqual([dry.code, dry.err], [0, ""]);
				assert.deepEqual(await whole(), before, "a dry run changes nothing");
				// Not a file that others can read, nor one that is too large, nor a word
				// that is no option: before the database is asked.
				for (const mode of [0o640, 0o604, 0o620, 0o601]) {
					await chmod(path, mode);
					const open = await command([path, "--by", by, "--apply"]);
					assert.deepEqual(
						[open.code, errorsOf(open.reply), open.reply.sha256],
						[1, [["file_readable_by_others", undefined]], null],
					);
				}
				await chmod(path, 0o600);
				// An address that starts with `-` is one operand.
				const odd = await command([path, "--by", "-owner@example.com"]);
				assert.deepEqual(
					[odd.code, odd.reply?.errors ?? null],
					[1, [{ error: "platform_owner_required" }]],
				);
				// A pipe says 0 to `stat`: what was read is counted too.
				const fifo = join(dir, "people.fifo");
				Bun.spawnSync(["mkfifo", "-m", "600", fifo]);
				const reading = command([fifo, "--by", by, "--apply"]);
				const into = await open(fifo, "w");
				await into.write(Buffer.alloc(9 * 1024 * 1024, 32));
				await into.close();
				const piped = await reading;
				assert.deepEqual(
					[piped.code, piped.reply?.errors ?? null, piped.err.slice(0, 300)],
					[1, [{ error: "file_too_large" }], ""],
				);
				for (const args of [
					[path, "--apply"],
					[path, "--by", by, "--aply"],
					[path, path, "--by", by],
					["--by", by],
				]) {
					const { code, reply } = await command(args);
					assert.ok(code !== 0 && reply === null, args.join(" "));
				}
				const lost = await command(
					[path, "--by", by, "--apply"],
					ownerDsn.replace("owner-disposable", "another"),
				);
				assert.equal(lost.code, 1);
				assert.match(lost.err, /Nothing was imported: database error 28P01/);
				assert.deepEqual(await whole(), before);

				const from = await newest();
				const done = await command([path, "--by", by.toUpperCase(), "--apply"]);
				assert.deepEqual([done.code, done.err], [0, ""]);
				assert.deepEqual(done.reply, { ...dry.reply, apply: true });
				assert.deepEqual(did(done.reply), {
					orgs_made: 2,
					roles_made: 1,
					users_made: 3,
					users_banned: 1,
					members_made: 3,
					without_password: 1,
				});
				assert.deepEqual(
					[done.reply.sha256, done.reply.errors, done.reply.warnings],
					[sha(text), [], []],
				);
				assert.deepEqual(
					done.reply.map.map(({ kind, ext }) => `${kind} ${ext}`),
					["org o1", "org o2", "user mona", "user nils", "user otto"],
				);
				const [o1, mona, otto] = ["o1", "mona", "otto"].map((ext) =>
					idOf(done.reply, ext),
				);
				assert.match(o1, /^[0-9a-f]{32}$/);
				assert.equal(idOf(done.reply, "o2"), "Old_Org-7");
				assert.equal(idOf(done.reply, "nils"), "NilsOld_1");
				assert.deepEqual(
					(
						await owner`
							SELECT u.id, email, "emailVerified" AS verified, banned, "banReason" AS why, a.password, a."accountId" AS account
							FROM "user" u LEFT JOIN account a ON a."userId"=u.id WHERE email LIKE '%@import.invalid' ORDER BY email`
					).map((row) => ({ ...row })),
					[
						{
							id: mona,
							email: "mona@import.invalid",
							verified: true,
							banned: null,
							why: null,
							password: hash,
							account: mona,
						},
						{
							id: "NilsOld_1",
							email: mail("nils"),
							verified: false,
							banned: null,
							why: null,
							password: null,
							account: null,
						},
						{
							id: otto,
							email: mail("otto"),
							verified: true,
							banned: true,
							why: "import",
							password: hash,
							account: otto,
						},
					],
				);
				assert.equal(await roleOf(mona, o1), "owner");
				assert.equal(await roleOf("NilsOld_1", o1), "member,writer");
				assert.equal(await roleOf(mona, "Old_Org-7"), "");
				assert.equal(
					await rows(
						owner`SELECT count(*)::int AS n FROM auth_role_grant WHERE org_id IN (${o1}, 'Old_Org-7')`,
					),
					0,
					"no permission is granted",
				);
				const trail = await after(from);
				const [{ detail: whole1 }] = trail;
				assert.deepEqual(trail[0], {
					actor: "system:owner-command",
					kind: "import.run",
					subject: "platform",
					org_id: null,
					detail: {
						source: "old-place",
						sha256: sha(text),
						counts: done.reply.counts,
						by: "user:owner-user",
						run: whole1.run,
					},
				});
				assert.deepEqual(
					trail.slice(1).map(({ kind, subject, org_id, detail }) => {
						const { by, run, ...rest } = detail;
						assert.deepEqual([by, run], ["user:owner-user", whole1.run]);
						return [kind, subject, org_id, rest];
					}),
					[
						[
							"import.org",
							`org:${o1}`,
							o1,
							{ org: o1, created: true, roles: ["writer"] },
						],
						[
							"import.org",
							"org:Old_Org-7",
							"Old_Org-7",
							{ org: "Old_Org-7", created: true },
						],
						[
							"import.user",
							`user:${mona}`,
							null,
							{ created: true, password: true },
						],
						["import.user", "user:NilsOld_1", null, { created: true }],
						[
							"import.user",
							`user:${otto}`,
							null,
							{ created: true, password: true, banned: true },
						],
						[
							"import.member",
							`user:${mona}`,
							o1,
							{ org: o1, roles: ["owner"] },
						],
						[
							"import.member",
							"user:NilsOld_1",
							o1,
							{ org: o1, roles: ["member", "writer"] },
						],
						[
							"import.member",
							`user:${mona}`,
							"Old_Org-7",
							{ org: "Old_Org-7", roles: [] },
						],
					],
				);

				// Mona signs in with the password she had; Otto is closed.
				await responds(await enter("mona@import.invalid", words), 303);
				await responds(await enter(mail("otto"), words), 403);

				const settled = await whole();
				const again = await command([path, "--by", by, "--apply"]);
				assert.deepEqual(again, {
					code: 0,
					err: "",
					reply: { ...done.reply, counts: again.reply.counts },
				});
				assert.deepEqual(did(again.reply), { without_password: 1 });
				assert.deepEqual(await whole(), settled, "a second run writes nothing");

				await truncate(path, 8 * 1024 * 1024 + 1);
				const large = await command([path, "--by", by]);
				assert.deepEqual(
					[large.code, errorsOf(large.reply)],
					[1, [["file_too_large", undefined]]],
				);
			} finally {
				await rm(dir, { recursive: true });
			}
		},
		60_000,
	);

	// Of a person who is deleted it empties one column (`users.ts`).
	await scenario("the-runtime-role-changes-no-link", async () => {
		const held = await owner`
			SELECT p AS may, attname AS on FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p, pg_attribute
			WHERE attrelid = 'auth_import_link'::regclass AND attnum > 0
				AND has_column_privilege('gateway_runtime', attrelid, attnum, p) ORDER BY 1, 2`;
		assert.deepEqual(
			held.map(({ may, on }) => `${may} ${on}`),
			["SELECT kind", "SELECT local_id", "UPDATE written"],
		);
		assert.equal(
			(
				await owner`SELECT has_table_privilege('gateway_runtime', 'auth_import_link', 'DELETE') AS any`
			)[0].any,
			false,
		);
	});

	await scenario("a-file-that-is-none-is-refused", async () => {
		for (const [sent, at] of [
			["", undefined],
			["{", undefined],
			["null", undefined],
			["[]", undefined],
			["{}", "source"],
			[JSON.stringify({ ...file("x"), more: 1 }), undefined],
			[JSON.stringify(file("Upper")), "source"],
			[JSON.stringify(file("s".repeat(65))), "source"],
			[JSON.stringify({ ...file("x"), users: {} }), "users"],
		] as const) {
			const reply = await run(sent);
			assert.deepEqual(errorsOf(reply)[0], ["invalid_file", at], sent);
		}
		const bytes = Buffer.from(JSON.stringify(file("x")));
		bytes[bytes.indexOf("x")] = 0xff;
		assert.deepEqual(
			(await importFile(ownerSql, bytes, { by, apply: true })).errors,
			[{ error: "invalid_file" }],
		);
		const many = (n: number) =>
			file("many", {
				orgs: [org("m")],
				users: Array.from({ length: n - 1 }, (_, i) =>
					person(`m${i}`, { email: "no address" }),
				),
			});
		await refuses(many(5001), [["file_too_large", undefined]]);
		assert.equal((await run(many(5000))).errors.length, 4999);
	});

	await scenario("every-error-is-listed-and-nothing-written", async () => {
		const kim = (await owner`SELECT email FROM "user" WHERE id='kim'`)[0].email;
		await refuses(
			file("wrong", {
				orgs: [
					org("good"),
					org("n1", { name: " padded" }),
					org("n2", { id: "a b" }),
					org("n3", { extra: "typed by somebody" }),
					org("n4", { id: "acme" }),
					org("n5", { link: "nowhere" }),
					org("n6", { id: "new-one", link: "acme" }),
				],
				users: [
					person("fine"),
					person("u1", { email: "not an address" }),
					person("u2", { name: "two\nlines" }),
					person("u3", { id: "x".repeat(65) }),
					person("u4", { email: "FINE@import.invalid" }),
					person("u5", { email: "Alice@Identity.invalid" }),
					person("u6", { id: "bob" }),
					person("u7", { link: "nobody" }),
					person("u8", { disabled: "yes" }),
					person("who@import.invalid"),
					// No record at all.
					null as unknown as Fields,
					// Its id and its address are both here: both are said.
					person("twin", { id: "kim", email: kim }),
				],
				members: [
					member("good", "fine", "crew"),
					member("good", "fine", "crew"),
					member("nope", "fine", "crew"),
					member("good", "nope", "crew"),
					member("good", "u1", "Crew"),
					// Its org or person is wrong, not unknown.
					member("n1", "u1", "crew"),
				],
			}),
			[
				["bad_name", "orgs[1]"],
				["bad_id", "orgs[2]"],
				["invalid_file", "orgs[3]"],
				["invalid_file", "orgs[6]"],
				["bad_email", "users[1]"],
				["bad_name", "users[2]"],
				["bad_id", "users[3]"],
				["duplicate_email", "users[4]"],
				["invalid_file", "users[8].disabled"],
				["invalid_file", "users[9].ext"],
				["invalid_file", "users[10]"],
				["invalid_file", "members[1]"],
				["bad_role", "members[4]"],
				["id_taken", "orgs[4]"],
				["unknown_org", "orgs[5]"],
				["email_taken", "users[5]"],
				["id_taken", "users[6]"],
				["unknown_user", "users[7]"],
				["id_taken", "users[11]"],
				["email_taken", "users[11]"],
				["unknown_org", "members[2]"],
				["unknown_user", "members[3]"],
			],
		);
	});

	await scenario("only-a-platform-owner-runs-it", async () => {
		const sent = file("strangers", { orgs: [org("theirs")] });
		// Of another org, a member of the platform's, nobody, and no address.
		for (const as of [
			"alice@identity.invalid",
			"bob@identity.invalid",
			"nobody@identity.invalid",
			"owner-user",
			"",
		])
			await refuses(sent, [["platform_owner_required", undefined]], { as });
		// Told at once: they never wait for the platform's lock.
		await owner.begin(async (tx) => {
			await orgLock("platform-org")(tx);
			await refuses(sent, [["platform_owner_required", undefined]], {
				as: "alice@identity.invalid",
			});
		});
		await owner`UPDATE "user" SET banned=true, "banExpires"='2020-01-01' WHERE id='owner-user'`;
		await refuses(sent, [["platform_owner_required", undefined]]);
		await owner`UPDATE "user" SET banned=false, "banExpires"=null WHERE id='owner-user'`;
	});

	await scenario("no-second-way-round-a-rule", async () => {
		const one = (more: Partial<Sent>, ...errors: unknown[]) =>
			refuses(file("sly", more), errors);
		const users = [person("sly")];
		// A platform owner, by the platform's org or another that was here.
		for (const linked of ["platform-org", "acme"])
			await one(
				{
					orgs: [org("p", { link: linked })],
					users,
					members: [member("p", "sly", "member", "owner")],
				},
				["owner_refused", "members[0]"],
			);
		await one({ orgs: [org("p", { id: "platform-org" })] }, [
			"id_taken",
			"orgs[0]",
		]);
		// Other spellings of a role.
		for (const role of [
			"Owner",
			" owner",
			"owner ",
			"owner,admin",
			"",
			"ｏwner",
		])
			await one(
				{ orgs: [org("p")], users, members: [member("p", "sly", role)] },
				["bad_role", "members[0]"],
			);
		await one(
			{
				orgs: [org("p")],
				users,
				members: [
					member("p", "sly", ...Array.from({ length: 51 }, (_, i) => `r${i}`)),
				],
			},
			["bad_role", "members[0]"],
		);
		// An org where a person is wanted, and the other way round.
		await one(
			{
				orgs: [org("p", { link: "alice" })],
				users: [person("sly", { link: "acme" })],
			},
			["unknown_org", "orgs[0]"],
			["unknown_user", "users[0]"],
		);
		// One `ext` for two, and two for one.
		await one(
			{ users: [person("sly"), person("sly", { email: mail("other") })] },
			["invalid_file", "users[1]"],
		);
		await one(
			{
				users: [
					person("a", { link: "alice" }),
					person("b", { link: "alice" }),
					person("c", { id: "one-id" }),
					person("d", { id: "one-id" }),
				],
			},
			["id_taken", "users[1]"],
			["id_taken", "users[3]"],
		);
		await one({ users: [person("sly", { id: "new-id", link: "alice" })] }, [
			"invalid_file",
			"users[0]",
		]);
		// What was filed under the id of an org that is gone would come with the id.
		await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('was-here', 'Was', 'was-slug', now())`;
		await setRoleGrants("owner-user", "was-here", "member", [
			"gateway:llm:stream",
		]);
		await one({ orgs: [org("p", { id: "was-slug" })] }, [
			"id_taken",
			"orgs[0]",
		]);
		await owner`DELETE FROM organization WHERE id='was-here'`;
		await one({ orgs: [org("p", { id: "was-here" })] }, [
			"id_taken",
			"orgs[0]",
		]);
		// The platform's own, also when it is one that the source made: made first,
		// and the platform's org moved onto it afterwards.
		await imported(file("pins", { orgs: [org("p", { id: "pinned-only" })] }));
		await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-pin', 'pinned-only', 'owner-user', 'owner', now())`;
		await owner`UPDATE auth_platform SET org_id='pinned-only'`;
		try {
			await refuses(
				file("pins", {
					orgs: [org("p", { id: "pinned-only" })],
					users,
					members: [member("p", "sly", "owner")],
				}),
				[["owner_refused", "members[0]"]],
			);
		} finally {
			await owner`UPDATE auth_platform SET org_id='platform-org'`;
			await owner`DELETE FROM auth_import_link WHERE source='pins'`;
			await owner`DELETE FROM member WHERE id='m-pin'`;
			await owner`DELETE FROM organization WHERE id='pinned-only'`;
		}
	});

	await scenario("an-agent-s-id-and-a-closed-admin-are-refused", async () => {
		// What is left of an org keeps its id taken.
		await owner`INSERT INTO auth_agent(id, org_id, name, created_by) VALUES ('agent_0123456789abcdef0123456789abcdef', 'gone-org', 'Gone', 'owner-user')`;
		try {
			await refuses(
				file("bots", {
					orgs: [org("g", { id: "gone-org" })],
					users: [person("bot", { id: "agent_live" })],
				}),
				[
					["bad_id", "users[0]"],
					["id_taken", "orgs[0]"],
				],
			);
		} finally {
			await owner`DELETE FROM auth_agent WHERE id='agent_0123456789abcdef0123456789abcdef'`;
		}
		// A closed person holds no admin, as the members route says.
		await refuses(
			file("shut", {
				orgs: [org("s")],
				users: [person("shut", { disabled: true })],
				members: [member("s", "shut", "admin")],
			}),
			[["user_banned", "members[0]"]],
		);
		// Nor an owner, nor one banned for a day an admin.
		await refuses(
			file("shut2", {
				orgs: [org("s2")],
				users: [person("shut2", { disabled: true })],
				members: [member("s2", "shut2", "owner")],
			}),
			[["user_banned", "members[0]"]],
		);
		const day = file("day", {
			orgs: [org("d")],
			users: [person("day", { password: hash })],
			members: [member("d", "day", "crew")],
		});
		const firstDay = await imported(day);
		await owner`UPDATE "user" SET banned=true, "banExpires"=now() + interval '1 day' WHERE id=${idOf(firstDay, "day")}`;
		day.members[0].roles = ["admin"];
		await refuses(day, [["user_banned", "members[0]"]]);
		// What a closed person holds already is theirs to lose: that change is made.
		const held = file("held", {
			orgs: [org("h")],
			users: [person("held", { password: hash })],
			members: [member("h", "held", "admin", "crew")],
		});
		const firstHeld = await imported(held);
		await owner`UPDATE "user" SET banned=true, "banReason"='here' WHERE id=${idOf(firstHeld, "held")}`;
		held.members[0].roles = ["admin"];
		assert.deepEqual(did(await imported(held)), { members_changed: 1 });
		assert.equal(
			await roleOf(idOf(firstHeld, "held"), idOf(firstHeld, "h")),
			"admin",
		);
	});
	await scenario("a-deactivated-person-gains-no-role", async () => {
		// Closed by the file that brings them.
		const shut = file("idle", {
			orgs: [org("i"), org("j")],
			users: [person("idle", { disabled: true })],
			members: [member("i", "idle", "crew")],
		});
		await refuses(shut, [["user_banned", "members[0]"]]);
		// Closed here: no other role where they are a member, and none where they are not.
		const sent = file("idle", {
			orgs: shut.orgs,
			users: [person("idle", { password: hash })],
			members: [member("i", "idle", "crew", "writer")],
		});
		const first = await imported(sent);
		const [idle, inOrg] = ["idle", "i"].map((ext) => idOf(first, ext));
		await owner`UPDATE "user" SET banned=true, "banReason"='here' WHERE id=${idle}`;
		sent.members[0].roles = ["crew", "editor"];
		await refuses(sent, [["user_banned", "members[0]"]]);
		sent.members = [
			member("i", "idle", "crew", "writer"),
			member("j", "idle", "crew"),
		];
		await refuses(sent, [["user_banned", "members[1]"]]);
		// What they hold stays or goes, and to be a member without a role gives nothing.
		sent.members[1].roles = [];
		assert.deepEqual(did(await imported(sent)), { members_made: 1 });
		assert.equal(await roleOf(idle, inOrg), "crew,writer");
		sent.members[0].roles = ["crew"];
		assert.deepEqual(did(await imported(sent)), { members_changed: 1 });
		assert.equal(await roleOf(idle, inOrg), "crew");
		// Let back in, they get what the file says.
		await owner`UPDATE "user" SET banned=false, "banReason"=NULL WHERE id=${idle}`;
		sent.members[1].roles = ["crew"];
		assert.deepEqual(did(await imported(sent)), {
			members_changed: 1,
			roles_made: 1,
		});
	});
	await scenario("an-org-has-at-most-128-roles-of-its-own", async () => {
		const names = (from: number, n: number) =>
			Array.from({ length: n }, (_, i) => `role-${from + i}`);
		const sent = (last: number) =>
			file("roles", {
				orgs: [org("many")],
				users: [person("r1"), person("r2"), person("r3")],
				members: [
					member("many", "r1", ...names(0, 50)),
					member("many", "r2", ...names(50, 50), "admin"),
					member("many", "r3", ...names(100, last)),
				].map((one) => ({ ...one, roles: one.roles.slice(0, 50) })),
			});
		await refuses(sent(29), [["role_limit", "orgs[0]"]]);
		assert.equal((await imported(sent(28))).counts.roles_made, 128);
		const more = sent(28);
		more.members[2] = member("many", "r3", "one-more");
		await refuses(more, [["role_limit", "orgs[0]"]]);
	});

	await scenario("other-passwords-are-dropped-and-named", async () => {
		const secrets: [string, string, Fields?][] = [
			["$2b$10$abcdefghijklmnopqrstuuK1Zc7rYjq0Pj1Pj1Pj1Pj1Pj1Pj1Pj1", "2b"],
			["$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHQ$aGFzaGhhc2g", "argon2id"],
			["pbkdf2_sha256$600000$saltsalt$aGFzaGhhc2g=", "pbkdf2_sha256"],
			// Somebody's password, not a hash: no start of it is named.
			["hunter2222$hunter", "unknown"],
			["1$ecret-pass", "unknown"],
			["S$ummer2024", "unknown"],
			["scrypt$hunter2", "unknown"],
			["$PrivatePassword123$", "unknown"],
			["$Summer2024$rain", "unknown"],
			["$hunter2222$$$$", "unknown"],
			[`${hash}0`, "unknown"],
			[hash, "scrypt", { had_mfa: true }],
			[hash, "scrypt", { must_change: true }],
		];
		const reply = await imported(
			file("drops", {
				users: [
					...secrets.map(([password, , more], i) =>
						person(`drop${i}`, { password, ...more }),
					),
					person("kept", {
						password: hash,
						had_mfa: false,
						must_change: false,
					}),
					person("none", {
						had_mfa: true,
						identities: [
							{ issuer: "https://idp.invalid", client_id: "c", subject: "s" },
						],
					}),
				],
			}),
		);
		assert.deepEqual(reply.warnings, [
			...secrets.map(([, format, more], i) => ({
				warning: "password_dropped",
				at: `users[${i}]`,
				ext: `drop${i}`,
				format,
				...more,
			})),
			{
				warning: "identity_dropped",
				at: `users[${secrets.length + 1}]`,
				ext: "none",
				n: 1,
			},
		]);
		assert.equal(
			await rows(owner`
				SELECT count(*)::int AS n FROM account a JOIN "user" u ON u.id=a."userId"
				WHERE u.email LIKE 'drop%' OR u.email LIKE 'none%'`),
			0,
			"without a password there is no row",
		);
		assert.equal(await hashOf(idOf(reply, "kept")), hash);
	});

	await scenario("somebody-who-is-here-only-gets-memberships", async () => {
		const before = await owner`SELECT * FROM "user" WHERE id='kim'`;
		const had = await hashOf("kim");
		const session = await cookie("kim");
		const sent = file("links", {
			orgs: [org("h", { link: "harbor" })],
			users: [
				person("k", { link: "kim", password: hash, disabled: true }),
				person("s", { link: "sam" }),
			],
			members: [member("h", "k", "admin", "crew"), member("h", "s", "crew")],
		});
		const from = await newest();
		const reply = await imported(sent);
		assert.deepEqual(did(reply), {
			orgs_linked: 1,
			users_linked: 2,
			members_made: 1,
			members_linked: 1,
			without_password: 1,
		});
		assert.deepEqual(warningsOf(reply), [
			["name_differs", "orgs[0]"],
			["email_differs", "users[0]"],
			["name_differs", "users[0]"],
			["link_unchanged", "users[0]"],
			["email_differs", "users[1]"],
			["name_differs", "users[1]"],
		]);
		assert.deepEqual(reply.warnings[3].fields, ["password", "disabled"]);
		assert.deepEqual(await owner`SELECT * FROM "user" WHERE id='kim'`, before);
		assert.equal(await hashOf("kim"), had);
		assert.equal(await signedIn(session), true);
		assert.equal(await roleOf("kim", "harbor"), "admin,crew");
		assert.deepEqual(await kinds(from), [
			"import.run platform",
			"import.org org:harbor",
			"import.user user:kim",
			"import.user user:sam",
			"import.member user:kim",
			"import.member user:sam",
		]);
		assert.deepEqual(did(await imported(sent)), { without_password: 1 });
		// Sam was a member already, so no file ever changes what they hold.
		sent.members[1] = member("h", "s", "admin");
		const kept = await imported(sent);
		assert.deepEqual(did(kept), { without_password: 1 });
		assert.deepEqual(warningsOf(kept).at(-1), ["roles_kept", "members[1]"]);
		assert.equal(await roleOf("sam", "harbor"), "crew");
		// It is them for good: a file can't say that they are somebody else.
		sent.users[1] = person("s", { link: "alice" });
		await refuses(sent, [["link_differs", "users[1]"]]);
	});

	await scenario("a-later-file-adds-and-replaces-its-own", async () => {
		const [second, mine] = await Promise.all(
			["another long one", "chosen by herself"].map(hashPassword),
		);
		handedOut.set(second, "password");
		const sent = file("cutover", {
			orgs: [org("c")],
			users: [
				person("pia", { password: hash }),
				person("quin", { password: hash }),
				person("rosa"),
			],
			members: [member("c", "pia", "crew"), member("c", "quin", "crew")],
		});
		const first = await imported(sent);
		const [pia, quin, rosa, inOrg] = ["pia", "quin", "rosa", "c"].map((ext) =>
			idOf(first, ext),
		);
		// Quin changes everything here.
		await owner`UPDATE account SET password=${mine} WHERE "userId"=${quin}`;
		await owner`UPDATE "user" SET banned=true, "banReason"='here' WHERE id=${quin}`;
		await owner`UPDATE member SET role='crew,writer' WHERE "userId"=${quin}`;
		const same = await whole();
		const again = await imported(sent);
		// Rosa has no password, here or in the file.
		assert.deepEqual(did(again), { without_password: 1 });
		assert.deepEqual(warningsOf(again), [
			["password_kept", "users[1]"],
			["still_closed", "users[1]"],
			["roles_kept", "members[1]"],
		]);
		assert.deepEqual(await whole(), same, "a ban made here stays too");

		const next = structuredClone(sent);
		next.users = [
			person("pia", { password: second, name: "Pia Married" }),
			person("quin", { password: second, email: mail("quin2") }),
			person("rosa", { password: second }),
			person("saul", { password: second }),
		];
		next.members = [
			member("c", "pia", "crew", "admin"),
			member("c", "quin", "admin"),
			member("c", "saul", "owner"),
		];
		const from = await newest();
		const changed = await imported(next);
		assert.deepEqual(did(changed), {
			users_made: 1,
			passwords_replaced: 2,
			members_made: 1,
			members_changed: 1,
		});
		assert.deepEqual(warningsOf(changed), [
			["name_differs", "users[0]"],
			["email_differs", "users[1]"],
			["password_kept", "users[1]"],
			["still_closed", "users[1]"],
			["roles_kept", "members[1]"],
		]);
		assert.deepEqual(await kinds(from), [
			"import.run platform",
			`import.user user:${idOf(changed, "saul")}`,
			`import.user user:${pia}`,
			`import.user user:${rosa}`,
			`import.member user:${pia}`,
			`import.member user:${idOf(changed, "saul")}`,
		]);
		assert.deepEqual(
			[await hashOf(pia), await hashOf(quin), await hashOf(rosa)],
			[second, mine, second],
		);
		assert.equal(await roleOf(pia, inOrg), "admin,crew");
		assert.equal(await roleOf(quin, inOrg), "crew,writer");
		assert.deepEqual(did(await imported(next)), {});

		// Who is not in the file any more is only named.
		const less = file("cutover", { orgs: [org("c")] });
		const settled = await whole();
		assert.deepEqual(warningsOf(await imported(less)), [
			["not_in_file", "member", "c/pia"],
			["not_in_file", "member", "c/quin"],
			["not_in_file", "member", "c/saul"],
			["not_in_file", "user", "pia"],
			["not_in_file", "user", "quin"],
			["not_in_file", "user", "rosa"],
			["not_in_file", "user", "saul"],
		]);
		assert.deepEqual(await whole(), settled);
	});

	await scenario(
		"a-password-that-a-sign-in-stored-anew-is-still-the-imports",
		async () => {
			const own = await newHash(words);
			const exts = ["nora", "ned", "nat", "neo", "new"];
			const sent = file("anew", {
				orgs: [org("n")],
				users: exts.map((ext) =>
					person(ext, { password: ext === "new" ? own : hash }),
				),
			});
			const first = await imported(sent);
			assert.deepEqual(first.warnings, [], "both formats are kept");
			const ids = exts.map((ext) => idOf(first, ext));
			for (const ext of exts)
				await responds(await enter(mail(ext), words), 303);
			const [nora, ned, nat, , made] = await Promise.all(ids.map(hashOf));
			for (const now of [nora, ned, nat])
				assert.match(now, /^scrypt\$15\$8\$3\$/);
			assert.equal(made, own);
			// The same file has nothing to change, and signs nobody out.
			const before = await whole();
			assert.deepEqual(did(await imported(sent)), {});
			assert.deepEqual(await whole(), before);
			// Neo changes it here, as `password-store.ts` writes that.
			const mine = await newHash("chosen by himself");
			await owner`UPDATE account SET password=${mine} WHERE "userId"=${ids[3]}`;
			await owner`UPDATE auth_password_state SET upgraded_from=NULL WHERE user_id=${ids[3]}`;
			const second = await hashPassword("another long one");
			for (const at of [0, 3, 4]) sent.users[at].password = second;
			sent.users[1].must_change = true;
			const next = await imported(sent);
			assert.deepEqual(did(next), {
				passwords_replaced: 2,
				passwords_cleared: 1,
				without_password: 1,
			});
			// Their browser's cookie from before is worth nothing now.
			const [stamped] =
				await owner`SELECT changed_at FROM auth_password_state WHERE user_id = ${ids[0]}`;
			assert.ok(stamped?.changed_at instanceof Date);
			assert.deepEqual(await Promise.all(ids.map(hashOf)), [
				second,
				null,
				nat,
				mine,
				second,
			]);
			// And back again: what was stored anew before is not taken for this one.
			sent.users[0].password = hash;
			assert.deepEqual(did(await imported(sent)), {
				passwords_replaced: 1,
				without_password: 1,
			});
			assert.equal(await hashOf(ids[0]), hash);
		},
		20_000,
	);

	await scenario(
		"a-later-file-drops-a-password-it-wrote",
		async () => {
			const exts = ["mfa", "must", "fmt", "gone", "same", "mine"];
			const sent = file("later", {
				orgs: [org("l")],
				users: exts.map((ext) => person(ext, { password: hash })),
			});
			const first = await imported(sent);
			const ids = exts.map((ext) => idOf(first, ext));
			const sessions = [];
			for (const id of ids) {
				sessions.push(await cookie(id));
				await owner`
				INSERT INTO "oauthRefreshToken"(id, token, "clientId", "sessionId", "userId", "expiresAt", "createdAt", scopes)
				VALUES (${crypto.randomUUID()}, ${crypto.randomUUID()}, ${gateway.client_id}, ${(await who(id)).sid}, ${id}, now() + interval '30 days', now(), '["openid"]')`;
			}
			// An app has a session on the first of them, through the real route.
			await call("POST", "/v1/sessions", {
				headers: { authorization: `Bearer ${await machine(kernel)}` },
				body: { token: await userToken(kernel, sessions[0]) },
			});
			// One changed hers here.
			const hers = await hashPassword("changed by herself");
			await owner`UPDATE account SET password=${hers} WHERE "userId"=${ids[5]}`;
			sent.users[0].had_mfa = true;
			sent.users[1].must_change = true;
			sent.users[2].password =
				"$2b$10$abcdefghijklmnopqrstuuK1Zc7rYjq0Pj1Pj1Pj1Pj1Pj1Pj1Pj1";
			sent.users[3].password = undefined;
			// Hers was changed here, and the file now drops it too: kept, and said.
			sent.users[5].had_mfa = true;
			const from = await newest();
			const second = await imported(sent);
			assert.deepEqual(did(second), {
				passwords_cleared: 4,
				without_password: 4,
			});
			assert.deepEqual(warningsOf(second), [
				["password_dropped", "users[0]"],
				["password_dropped", "users[1]"],
				["password_dropped", "users[2]"],
				// Hers was changed here: the file's is not written over it.
				["password_dropped", "users[5]"],
				["password_kept", "users[5]"],
				// Said once the password is really gone.
				["password_gone", "users[3]"],
			]);
			// Gone, with the sessions and the renewals; the other two keep theirs.
			assert.deepEqual(await Promise.all(ids.map((id) => hashOf(id))), [
				null,
				null,
				null,
				null,
				hash,
				hers,
			]);
			assert.deepEqual(await Promise.all(sessions.map(signedIn)), [
				false,
				false,
				false,
				false,
				true,
				true,
			]);
			assert.deepEqual(
				(
					await owner`SELECT "userId" AS id FROM "oauthRefreshToken" WHERE "userId" = ANY(${ids}::text[]) ORDER BY 1`
				).map(({ id }) => id),
				[ids[4], ids[5]].sort(),
			);
			const ends = (await after(from)).filter(
				({ kind }) => kind === "session.end",
			);
			assert.deepEqual(
				ends.map(({ subject }) => subject).sort(),
				ids
					.slice(0, 4)
					.map((id) => `user:${id}`)
					.sort(),
			);
			// Her app is named on her row, and on nobody else's.
			assert.deepEqual(
				ends.map(({ subject, detail }) => [subject, detail.apps]).sort(),
				[
					[`user:${ids[0]}`, [kernel.app]],
					...ids.slice(1, 4).map((id) => [`user:${id}`, []]),
				].sort(),
			);
			assert.equal(
				await rows(owner`SELECT count(*)::int AS n FROM auth_app_session`),
				0,
				"what hangs on a session goes with it",
			);
			// The old password signs none of them in.
			const answers = [];
			for (const ext of exts.slice(0, 4))
				answers.push((await enter(mail(ext), words)).status);
			assert.deepEqual(answers, [401, 401, 401, 401]);
			// A file that brings one again.
			sent.users[3].password = await hashPassword("brought by a later file");
			assert.deepEqual(did(await imported(sent)), {
				passwords_replaced: 1,
				without_password: 3,
			});
			assert.equal(
				(await enter(mail("gone"), "brought by a later file")).status,
				303,
			);
		},
		30_000,
	);
	await scenario("a-role-taken-away-here-does-not-come-back", async () => {
		const sent = file("taken-roles", {
			orgs: [org("r")],
			users: [person("rita", { password: hash })],
			members: [member("r", "rita", "crew")],
		});
		const first = await imported(sent);
		const [rita, inOrg] = ["rita", "r"].map((ext) => idOf(first, ext));
		// Given here, and a file that agrees with what is here: the import lets go.
		await owner`UPDATE member SET role='admin,crew' WHERE "userId"=${rita} AND "organizationId"=${inOrg}`;
		sent.members[0].roles = ["admin", "crew"];
		const from = await newest();
		assert.deepEqual(did(await imported(sent)), { members_released: 1 });
		assert.deepEqual(
			(await after(from))
				.filter(({ kind }) => kind === "import.member")
				.map(({ kind, subject, detail }) => [kind, subject, detail.released]),
			[["import.member", `user:${rita}`, true]],
		);
		assert.equal(
			(
				await owner`SELECT written FROM auth_import_link WHERE source='taken-roles' AND kind='member'`
			)[0].written,
			null,
		);
		// Taken away here: it stays away, and the file is told.
		await owner`UPDATE member SET role='crew' WHERE "userId"=${rita} AND "organizationId"=${inOrg}`;
		const kept = await imported(sent);
		assert.deepEqual(did(kept), {});
		assert.deepEqual(warningsOf(kept), [["roles_kept", "members[0]"]]);
		assert.equal(await roleOf(rita, inOrg), "crew");
	});
	await scenario("a-membership-changed-here-is-let-go", async () => {
		const sent = file("letgo", {
			orgs: [org("g")],
			users: [person("gary", { password: hash })],
			members: [member("g", "gary", "admin", "member")],
		});
		const first = await imported(sent);
		const [gary, inOrg] = ["gary", "g"].map((ext) => idOf(first, ext));
		// Taken away here, and then a file that agrees with what is here.
		await owner`UPDATE member SET role='member' WHERE "userId"=${gary} AND "organizationId"=${inOrg}`;
		const agreed = structuredClone(sent);
		agreed.members[0].roles = ["member"];
		const from = await newest();
		assert.deepEqual(did(await imported(agreed)), { members_released: 1 });
		assert.deepEqual(
			(await after(from))
				.filter(({ kind }) => kind === "import.member")
				.map(({ kind, subject, detail }) => [
					kind,
					subject,
					detail.org,
					detail.released,
				]),
			[["import.member", `user:${gary}`, inOrg, true]],
		);
		// The first file again: the decision made here stands.
		const again = await imported(sent);
		assert.deepEqual(warningsOf(again), [["roles_kept", "members[0]"]]);
		assert.equal(await roleOf(gary, inOrg), "member");
		// And the file that agreed lets go of nothing twice.
		assert.deepEqual(did(await imported(agreed)), {});
		// No roles at all is a value an import wrote too.
		const bare = file("bare", {
			orgs: [org("b")],
			users: [person("bob", { password: hash })],
			members: [member("b", "bob")],
		});
		const firstBare = await imported(bare);
		const [bob, bOrg] = ["bob", "b"].map((ext) => idOf(firstBare, ext));
		await owner`UPDATE member SET role='admin' WHERE "userId"=${bob} AND "organizationId"=${bOrg}`;
		bare.members[0].roles = ["admin"];
		assert.deepEqual(did(await imported(bare)), { members_released: 1 });
		await owner`UPDATE member SET role='' WHERE "userId"=${bob} AND "organizationId"=${bOrg}`;
		assert.deepEqual(warningsOf(await imported(bare)), [
			["roles_kept", "members[0]"],
		]);
		assert.equal(await roleOf(bob, bOrg), "");
	});
	await scenario("a-record-an-import-made-does-not-become-a-link", async () => {
		const sent = file("madelink", {
			orgs: [org("o", { id: "MadeOrg_1" })],
			users: [person("p", { id: "MadeUser_1", password: hash })],
		});
		const first = await imported(sent);
		await refuses(
			file("madelink", {
				orgs: [org("o", { link: "MadeOrg_1" })],
				users: [person("p", { link: "MadeUser_1" })],
			}),
			[
				["link_differs", "orgs[0]"],
				["link_differs", "users[0]"],
			],
		);
		assert.equal(await hashOf(idOf(first, "p")), hash, "the password stays");
		// Without `link` the same file goes in and changes nothing.
		assert.deepEqual(did(await imported(sent)), {});
	});
	await scenario("closing-the-runner-is-said", async () => {
		const sent = file("boss", { users: [person("boss", { password: hash })] });
		const first = await imported(sent);
		const boss = idOf(first, "boss");
		await owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			VALUES ('m-boss', 'platform-org', ${boss}, 'owner', now())`;
		try {
			sent.users[0].disabled = true;
			const reply = await run(sent, { as: mail("boss") });
			assert.deepEqual(
				[errorsOf(reply), did(reply), warningsOf(reply)],
				[[], { users_banned: 1 }, [["closes_runner", undefined, undefined]]],
			);
			// After it, they can't run one.
			await refuses(sent, [["platform_owner_required", undefined]], {
				as: mail("boss"),
			});
			// Opened again here, and the file only takes their password: said too.
			await owner`UPDATE "user" SET banned=false WHERE id=${boss}`;
			sent.users[0].disabled = false;
			sent.users[0].had_mfa = true;
			const poorer = await run(sent, { as: mail("boss") });
			assert.deepEqual(
				[errorsOf(poorer), did(poorer), warningsOf(poorer)],
				[
					[],
					{ passwords_cleared: 1, without_password: 1 },
					[
						["password_dropped", "users[0]"],
						["closes_runner", undefined, undefined],
					],
				],
			);
		} finally {
			await owner`DELETE FROM member WHERE id='m-boss'`;
			await owner`UPDATE "user" SET banned=false WHERE id=${boss}`;
		}
	});
	await scenario("what-was-deleted-here-does-not-come-back", async () => {
		const sent = file("gone", {
			orgs: [org("g")],
			users: [person("tess"), person("ugo")],
			members: [member("g", "tess", "crew"), member("g", "ugo", "crew")],
		});
		const first = await imported(sent);
		await owner`DELETE FROM "user" WHERE id=${idOf(first, "tess")}`;
		await owner`DELETE FROM member WHERE "userId"=${idOf(first, "ugo")}`;
		const errors = [
			["link_dangling", "users[0]"],
			["link_dangling", "members[1]"],
		];
		await refuses(sent, errors);
		// Nor may the file change what somebody gave him here since.
		await owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			VALUES ('let-in-again', ${idOf(first, "g")}, ${idOf(first, "ugo")}, 'crew', now())`;
		await refuses(sent, errors);
		await owner`DELETE FROM organization WHERE id=${idOf(first, "g")}`;
		await refuses(sent, [["link_dangling", "orgs[0]"], errors[0]]);
		// Another source may not have their ids either: a file made them here. With
		// nothing else left of the org, only the link row keeps its id.
		const gone = idOf(first, "g");
		for (const table of ["auth_role", "auth_org_ceiling", "auth_agent"])
			await owner.unsafe(`DELETE FROM ${table} WHERE org_id='${gone}'`);
		await refuses(
			file("elsewhere", {
				orgs: [org("n", { id: idOf(first, "g") })],
				users: [person("n", { id: idOf(first, "tess") })],
			}),
			[
				["id_taken", "orgs[0]"],
				["id_taken", "users[0]"],
			],
		);
		// A link names somebody who is here: not somebody a file made and is gone since.
		await refuses(
			file("elsewhere", {
				users: [person("n2", { link: idOf(first, "tess") })],
			}),
			[["unknown_user", "users[0]"]],
		);
		// Without them the rest goes on.
		const rest = file("gone", { users: [person("ugo")] });
		const settled = await whole();
		assert.deepEqual((await imported(rest)).warnings, []);
		assert.deepEqual(await whole(), settled);
	});

	await scenario(
		"a-new-password-or-ban-signs-out-that-person-alone",
		async () => {
			const sent = file("ends", {
				orgs: [org("e")],
				users: ["vic", "wim", "xena"].map((ext) =>
					person(ext, { password: hash }),
				),
			});
			const first = await imported(sent);
			const ids = ["vic", "wim", "xena"].map((ext) => idOf(first, ext));
			const sessions = [];
			for (const id of ids) {
				sessions.push(await cookie(id));
				for (const session of [
					(await who(id)).sid,
					// One whose session is gone.
					null,
				])
					await owner`
					INSERT INTO "oauthRefreshToken"(id, token, "clientId", "sessionId", "userId", "expiresAt", "createdAt", scopes)
					VALUES (${crypto.randomUUID()}, ${crypto.randomUUID()}, ${gateway.client_id}, ${session}, ${id}, now() + interval '30 days', now(), '["openid"]')`;
			}
			const second = await hashPassword("quite another one");
			sent.users[0].password = second;
			sent.users[1].disabled = true;
			const from = await newest();
			assert.deepEqual(did(await imported(sent)), {
				passwords_replaced: 1,
				users_banned: 1,
			});
			assert.deepEqual(await Promise.all(sessions.map(signedIn)), [
				false,
				false,
				true,
			]);
			assert.deepEqual(
				(
					await owner`SELECT "userId" AS id, count(*)::int AS n FROM "oauthRefreshToken" WHERE "userId" = ANY(${ids}) GROUP BY 1`
				).map((row) => ({ ...row })),
				[{ id: ids[2], n: 2 }],
			);
			const trail = await after(from);
			assert.deepEqual(
				trail
					.filter(({ kind }) => kind === "session.end")
					.map(({ actor, subject, detail }) => [actor, subject, detail]),
				ids
					.slice(0, 2)
					.map((id) => [
						"system:owner-command",
						`user:${id}`,
						{ by: "system", why: "import", sessions: 1, renewals: 2, apps: [] },
					])
					.sort(
						(a, b) =>
							trail.findIndex(({ subject }) => subject === a[1]) -
							trail.findIndex(({ subject }) => subject === b[1]),
					),
			);
			assert.deepEqual(
				trail.slice(2).map(({ kind }) => kind),
				["import.run", "import.user", "import.user"],
			);
			// Lifted here and still closed there: closed again. One with an end gets none.
			for (const ban of [
				owner`UPDATE "user" SET banned=false WHERE id=${ids[1]}`,
				owner`UPDATE "user" SET banned=true, "banExpires"=now() + interval '1 day' WHERE id=${ids[1]}`,
			]) {
				await ban;
				assert.deepEqual(did(await imported(sent)), { users_banned: 1 });
				const [{ banned, until }] =
					await owner`SELECT banned, "banExpires" AS until FROM "user" WHERE id=${ids[1]}`;
				assert.deepEqual([banned, until], [true, null]);
			}
			// It can't open an account again, and the file is told that it stays closed.
			sent.users[1].disabled = false;
			const lifted = await imported(sent);
			assert.deepEqual(did(lifted), {});
			assert.deepEqual(warningsOf(lifted), [["still_closed", "users[1]"]]);
			assert.equal(
				(await owner`SELECT banned FROM "user" WHERE id=${ids[1]}`)[0].banned,
				true,
			);
		},
	);

	await scenario("the-trail-is-free-while-many-are-signed-out", async () => {
		const sent = file("free", {
			users: ["other", ...Array.from({ length: 12 }, (_, i) => `p${i}`)].map(
				(ext) => person(ext, { password: hash }),
			),
		});
		const first = await imported(sent);
		const ids = Array.from({ length: 12 }, (_, i) => idOf(first, `p${i}`));
		for (const id of ids) await cookie(id);
		const second = await hashPassword("changed while they were out");
		for (const one of sent.users.slice(1)) one.password = second;
		// Signed out, and no audit row yet: a sign-in meanwhile is answered at once.
		// Were the rows of the ends written one by one, the head would be held here
		// and this would be a 503.
		let seen: Response | undefined;
		const reply = await run(sent, {
			signedOut: async () => {
				seen = await enter(mail("other"), words);
			},
		});
		assert.deepEqual(did(reply), { passwords_replaced: 12 });
		assert.equal(seen?.status, 303);
		assert.equal(
			(
				await owner`SELECT count(*)::int AS n FROM session WHERE "userId" = ANY(${ids}::text[])`
			)[0].n,
			0,
		);
	});
	await scenario("the-start-refuses-a-link-table-not-as-made", async () => {
		for (const [drop, again, name] of [
			[
				"ALTER TABLE auth_import_link DROP CONSTRAINT auth_import_link_pkey",
				"ALTER TABLE auth_import_link ADD CONSTRAINT auth_import_link_pkey PRIMARY KEY (source, kind, ext)",
				"auth_import_link_pkey",
			],
			[
				"ALTER TABLE auth_import_link DROP CONSTRAINT auth_import_link_source_kind_local_id_key",
				"ALTER TABLE auth_import_link ADD CONSTRAINT auth_import_link_source_kind_local_id_key UNIQUE (source, kind, local_id)",
				"auth_import_link_source_kind_local_id_key",
			],
			[
				"ALTER TABLE auth_import_link DROP CONSTRAINT auth_import_link_kind_check",
				"ALTER TABLE auth_import_link ADD CONSTRAINT auth_import_link_kind_check CHECK (kind IN ('org', 'user', 'member'))",
				"auth_import_link_kind_check",
			],
		]) {
			await owner.unsafe(drop);
			try {
				const missing = new RegExp(`${name} is missing on "auth_import_link"`);
				await assert.rejects(build(), missing);
				// The command alone, with no server started, says it too.
				await assert.rejects(run(file("broken")), missing);
			} finally {
				await owner.unsafe(again);
			}
		}
		await (await build()).dispose();
	});
	await scenario("who-ends-without-a-password-is-counted", async () => {
		const sent = file("none", {
			users: [
				person("with", { password: hash }),
				person("without"),
				person("dropped", {
					password:
						"$2b$10$abcdefghijklmnopqrstuuK1Zc7rYjq0Pj1Pj1Pj1Pj1Pj1Pj1Pj1",
				}),
			],
		});
		const reply = await imported(sent);
		assert.deepEqual(did(reply), { users_made: 3, without_password: 2 });
		const dry = await run(sent, { apply: false });
		assert.deepEqual([dry.apply, dry.counts.without_password], [false, 2]);
	});
	await scenario("only-a-granted-role-counts-in-a-decision", async () => {
		const first = await imported(
			file("live", {
				orgs: [org("l")],
				users: [person("yara", { password: hash }), person("zeno")],
				members: [member("l", "yara", "crew"), member("l", "zeno", "crew")],
			}),
		);
		const inOrg = idOf(first, "l");
		const signed = await responds(await enter(mail("yara"), words), 303);
		const session = signed.headers
			.getSetCookie()
			.map((one) => one.split(";")[0])
			.join("; ");
		const may = async () =>
			(
				await json(
					await responds(
						await decision(
							gatewayToken,
							await userToken(gateway, session),
							inOrg,
						),
						200,
					),
				)
			).permissions;
		assert.deepEqual(await may(), []);
		const stream = "gateway:llm:stream";
		await setCeiling("owner-user", inOrg, { permissions: [stream] });
		assert.deepEqual(await may(), [], "a role alone grants nothing");
		await setRoleGrants("owner-user", inOrg, "crew", [stream]);
		assert.deepEqual(await may(), [stream]);
	});

	await scenario("without-its-audit-row-nothing-is-imported", async () => {
		const sent = file("audit", {
			orgs: [org("a")],
			users: [person("abel", { password: hash })],
			members: [member("a", "abel", "crew")],
		});
		for (const kind of ["import.run", "import.user", "import.member"]) {
			await owner.unsafe(
				`ALTER TABLE auth_audit ADD CONSTRAINT not_now CHECK (kind <> '${kind}') NOT VALID`,
			);
			try {
				const before = await whole();
				await assert.rejects(run(sent), { code: "23514" });
				assert.deepEqual(await whole(), before, kind);
			} finally {
				await owner`ALTER TABLE auth_audit DROP CONSTRAINT not_now`;
			}
		}
		assert.equal(did(await imported(sent)).users_made, 1);
	});

	/** Runs an import while another transaction holds something, changes it once the
	 * import waits, and commits. */
	const meanwhile = async (sent: Sent, hold: Step, change: Step) => {
		let running: Promise<Reply> | undefined;
		await owner.begin(async (tx) => {
			await hold(tx);
			running = run(sent);
			running.catch(() => {});
			for (let i = 0; ; i++) {
				const [{ n }] =
					await tx`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
				if (n) break;
				assert.ok(i < 100, "the import waits");
				await Bun.sleep(10);
			}
			await change(tx);
		});
		if (!running) throw new Error("not started");
		return running;
	};

	await scenario(
		"beside-the-issuer",
		async () => {
			const sent = file("beside", {
				orgs: [org("b", { link: "harbor" })],
				users: [
					person("cleo", { password: hash }),
					person("dirk", { password: hash }),
					person("elsa", { link: "alice" }),
				],
				members: [member("b", "cleo", "crew")],
			});
			// Two imports at once.
			await owner.begin(async (tx) => {
				await tx`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:import'))`;
				await refuses(sent, [["import_running", undefined]]);
			});
			// Whoever runs it is demoted while it waits.
			const demoted = await meanwhile(
				sent,
				orgLock("platform-org"),
				(tx) => tx`UPDATE member SET role='member' WHERE "userId"='owner-user'`,
			);
			assert.deepEqual(errorsOf(demoted), [
				["platform_owner_required", undefined],
			]);
			await owner`UPDATE member SET role='owner' WHERE "userId"='owner-user'`;
			// The platform's org is changed alone, not beside a change by one of its owners.
			const alone = await meanwhile(
				file("alone", { orgs: [org("p", { link: "platform-org" })] }),
				(tx) =>
					tx`SELECT pg_advisory_xact_lock_shared(hashtextextended('stellarc-auth:org:platform-org', 0))`,
				async () => {},
			);
			assert.deepEqual(did(alone), { orgs_linked: 1 });
			// The address gets an account while it is written.
			const taken = await meanwhile(
				sent,
				(tx) => tx`
				INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt")
				VALUES ('first', 'First Here', ${mail("cleo")}, false, now())`,
				async () => {},
			);
			assert.deepEqual(taken.errors, [
				{ error: "email_taken", at: "users[0]", ext: "cleo" },
			]);
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM auth_import_link WHERE source='beside'`,
				),
				0,
			);
			await owner`DELETE FROM "user" WHERE id='first'`;
			// Alice comes in here while it waits for the org: what she holds stays.
			sent.members.push(member("b", "elsa", "admin"));
			const joined = await meanwhile(
				sent,
				orgLock("harbor"),
				(tx) => tx`
				INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
				VALUES ('m-alice', 'harbor', 'alice', 'crew', now())`,
			);
			assert.deepEqual(joined.errors, []);
			assert.deepEqual(warningsOf(joined).at(-1), ["roles_kept", "members[1]"]);
			assert.equal(await roleOf("alice", "harbor"), "crew");
			// And one who is removed while it waits stays away.
			const removed = await meanwhile(
				sent,
				orgLock("harbor"),
				(tx) => tx`DELETE FROM member WHERE id='m-alice'`,
			);
			assert.deepEqual(errorsOf(removed), [["link_dangling", "members[1]"]]);
			sent.members.pop();
			// A password that is changed here while the file's is written.
			const [cleo, dirk] = ["cleo", "dirk"].map((ext) => idOf(joined, ext));
			const mine = await hashPassword("hers from this moment");
			sent.users[0].password = await hashPassword("the file has this one");
			const raced = await meanwhile(
				sent,
				(tx) => tx`UPDATE account SET password=${mine} WHERE "userId"=${cleo}`,
				async () => {},
			);
			assert.deepEqual(did(raced), { without_password: 1 });
			assert.deepEqual(warningsOf(raced).at(-1), ["password_kept", "users[0]"]);
			assert.equal(await hashOf(cleo), mine);

			// An app opens a session on Dirk's while he and Cleo are signed out: it holds
			// his browser session and then waits for the newest number of the trail.
			sent.users[0].disabled = true;
			sent.users[1].disabled = true;
			await owner`DELETE FROM session`;
			const sids = [];
			for (const id of [cleo, dirk]) {
				await cookie(id);
				sids.push((await who(id)).sid);
			}
			const last = sids.sort()[1];
			const from = await newest();
			const ended = await meanwhile(
				sent,
				(tx) => tx`SELECT 1 FROM session WHERE id=${last} FOR UPDATE`,
				(tx) => tx`
				INSERT INTO auth_audit(actor, kind, subject, detail)
				VALUES (${`client:${kernel.client_id}`}, 'session.open', ${`user:${dirk}`}, '{}')`,
			);
			assert.deepEqual(did(ended), { users_banned: 2, without_password: 1 });
			assert.deepEqual(
				(await after(from)).map(({ kind }) => kind),
				[
					"session.open",
					"session.end",
					"session.end",
					"import.run",
					"import.user",
					"import.user",
				],
			);
			assert.equal(
				await rows(owner`SELECT count(*)::int AS n FROM session`),
				0,
			);
		},
		30_000,
	);

	await scenario("an-invitation-and-an-import-of-one-person", async () => {
		// By the issuer itself, for an org that the import changes too.
		await owner`UPDATE member SET role='owner' WHERE "userId"='kim' AND "organizationId"='harbor'`;
		const kim = await cookie("kim");
		const made = await json(
			await responds(
				await call("POST", "/v1/orgs/harbor/invitations", {
					headers: { origin, cookie: kim },
					body: { email: mail("fay"), roles: ["crew"] },
				}),
				201,
			),
		);
		const first = await imported(
			file("both", {
				orgs: [org("b", { link: "harbor" })],
				users: [person("fay", { password: hash })],
				members: [member("b", "fay", "admin")],
			}),
		);
		const token = new URL(String(made.link)).searchParams.get("token") ?? "";
		const accepted = await call("POST", "/v1/invitation", {
			headers: {
				origin,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ token, password: words }).toString(),
		});
		assert.equal(await why(accepted, 409), "already_member");
		assert.equal(await roleOf(idOf(first, "fay"), "harbor"), "admin");
	});
});
