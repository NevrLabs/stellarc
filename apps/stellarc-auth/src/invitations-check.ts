import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { breach } from "./breach-fixture";
import {
	authorize,
	build,
	call,
	check,
	cookie,
	decision,
	during,
	everything,
	exchange,
	expect,
	form,
	handedOut,
	json,
	lockWaiters,
	losing,
	minuteLater,
	orgLock,
	origin,
	overlap,
	owner,
	rows,
	runtime,
	scenario,
	secrets,
	setCeiling,
	setRoleGrants,
	signIn,
	sqlState,
	start,
	userToken,
	why,
	withGateway,
	withoutTurns,
} from "./check-harness";
import { verifyHash } from "./password-rule";
import { emailTag } from "./sign-in";

const stream = "gateway:llm:stream";
const GONE = "This invitation does not work";
const WRONG = "That is not the password of the account with this address.";
type Made = {
	id: string;
	email: string;
	roles: string[];
	expires_at: number;
	link: string;
};
const mail = (id: string) => `${id}@identity.invalid`;
const tokenOf = ({ link }: Made) =>
	new URL(link).searchParams.get("token") ?? "";
const printed: string[] = [];
for (const how of ["log", "info", "warn", "error", "debug"] as const) {
	const print = console[how];
	console[how] = (...args: unknown[]) => {
		printed.push(args.map(String).join(" "));
		print(...args);
	};
}

await check(async () => {
	await start();
	const { gateway, gatewayToken } = await withGateway();
	// What PostgreSQL is sent, values too: looked through at the end.
	await owner`ALTER SYSTEM SET log_statement = 'all'`;
	await owner`SELECT pg_reload_conf()`;

	const password = "correct horse battery";
	const hash = await hashPassword(password);
	/** Someone with an account and this password. */
	const person = async (id: string, name = `${id} person`) => {
		await owner`
			INSERT INTO "user"(id, name, email, "emailVerified", "updatedAt")
			VALUES (${id}, ${name}, ${mail(id)}, true, now())`;
		await owner`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt")
			VALUES (${id}, ${id}, 'credential', ${id}, ${hash}, now())`;
	};
	const join = (user: string, org: string, role: string) =>
		owner`
			INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
			VALUES (${`${org}-${user}`}, ${org}, ${user}, ${role}, '2026-01-02T03:04:05Z')`;
	/** Somebody else with an account each time, who is only in beta: an address has
	 * ten tries, and this check makes more. */
	let guests = 0;
	const guest = async () => {
		const id = `guest-${++guests}`;
		await person(id);
		await join(id, "beta", "member");
		return id;
	};
	for (const id of ["olga", "adam", "audie", "pete", "carl", "bo", "dana"])
		await person(id);
	for (const org of ["beta", "vacant"])
		await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES (${org}, ${org}, ${org}, now())`;
	for (const role of ["crew", "writer"])
		await setRoleGrants("owner-user", "acme", role, []);
	/** Acme has an owner, an admin and others; `carl` runs beta; `bo` is a platform
	 * owner and an admin of acme; `dana` is only in beta. Nobody is in vacant. */
	const reset = async () => {
		await owner`DELETE FROM invitation`;
		await owner`UPDATE "user" SET banned=false, "banExpires"=null`;
		await owner`DELETE FROM member WHERE "organizationId" IN ('acme', 'beta', 'vacant') OR "userId"='bo'`;
		await owner`UPDATE account SET password=${hash}`;
		for (const [user, org, role] of [
			["olga", "acme", "owner"],
			["adam", "acme", "admin"],
			["audie", "acme", "auditor"],
			["pete", "acme", "crew"],
			["bo", "acme", "admin"],
			["bo", "platform-org", "owner"],
			["carl", "beta", "owner"],
			["dana", "beta", "member"],
		])
			await join(user, org, role);
	};
	await reset();

	const sessions = new Map<string, string>();
	const send = async (
		by: string,
		method: string,
		path: string,
		body?: unknown,
	) => {
		const session = sessions.get(by) ?? (await cookie(by));
		sessions.set(by, session);
		return call(method, path, { headers: { origin, cookie: session }, body });
	};
	const invite = (by: string, email: unknown, roles: unknown, org = "acme") =>
		send(by, "POST", `/v1/orgs/${org}/invitations`, { email, roles });
	const invited = async (
		by: string,
		email: string,
		roles: string[],
		org = "acme",
	) =>
		(await json(
			await expect(await invite(by, email, roles, org), 201),
		)) as unknown as Made;
	const revoke = (by: string, id: string, org = "acme") =>
		send(by, "DELETE", `/v1/orgs/${org}/invitations/${id}`);
	const list = async (by: string, org = "acme", query = "") =>
		(await json(
			await expect(
				await send(by, "GET", `/v1/orgs/${org}/invitations${query}`),
				200,
			),
		)) as unknown as { invitations: Omit<Made, "link">[]; next: string | null };
	/** As a click in a chat does. */
	const open = (token: string) =>
		call("GET", `/v1/invitation?token=${encodeURIComponent(token)}`, {
			headers: {
				"sec-fetch-site": "cross-site",
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "document",
			},
		});
	const accept = (
		token: string,
		fields: Record<string, string> = {},
		headers: Record<string, string> = { origin },
	) =>
		call("POST", "/v1/invitation", {
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				...headers,
			},
			body: form({ token, password, ...fields }),
		});
	const newest = async (n = 1) =>
		(
			await owner`
			SELECT kind, actor, subject, org_id, detail FROM auth_audit ORDER BY id DESC LIMIT ${n}`
		)
			.map((row) => ({ ...row }))
			.reverse();
	const last = async () =>
		String((await owner`SELECT max(id) AS id FROM auth_audit`)[0].id);
	const roleOf = async (email: string, org: string) =>
		(
			await owner`
			SELECT m.role FROM member m JOIN "user" u ON u.id = m."userId" WHERE u.email=${email} AND "organizationId"=${org}`
		)[0]?.role;
	/** Refused with this status, and nothing is changed. The words are in the body, or
	 * in the row of a refusal that is recorded. */
	const refuses = async (
		ask: () => Promise<Response>,
		status: number,
		words: string,
		what = words,
	) => {
		const before = await everything();
		await minuteLater();
		const from = await last();
		const got = await ask();
		const text = await got.text();
		assert.equal(got.status, status, `${what}: ${text}`);
		if (!text.includes(words)) {
			const [row] = await owner`
				SELECT detail->>'reason' AS reason FROM auth_audit WHERE id > ${from}`;
			assert.equal(row?.reason, words, `${what}: ${text}`);
		}
		assert.deepEqual(await everything(), before, what);
		return text;
	};
	const gone = (token: string, what: string, fields = {}) =>
		refuses(() => accept(token, fields), 410, GONE, what);

	await scenario(
		"a-first-owner-comes-in-and-brings-the-next",
		async () => {
			const email = "nora@identity.invalid";
			const { id: org } = (await json(
				await expect(
					await send("owner-user", "POST", "/v1/orgs", { name: "Lantern" }),
					201,
				),
			)) as { id: string };
			await setCeiling("owner-user", org, { permissions: [stream] });
			for (const role of ["owner", "crew"])
				await setRoleGrants("owner-user", org, role, [stream]);
			const made = await invited(
				"owner-user",
				"Nora@Identity.invalid",
				["owner"],
				org,
			);
			assert.deepEqual(Object.keys(made).sort(), [
				"email",
				"expires_at",
				"id",
				"link",
				"roles",
			]);
			assert.equal(made.email, email);
			assert.ok(Math.abs(made.expires_at - Date.now() / 1000 - 604_800) < 60);
			const token = tokenOf(made);
			assert.equal(made.link, `${origin}/v1/invitation?token=${token}`);
			assert.equal(Buffer.from(token, "base64url").length, 32);
			assert.equal(made.id, createHash("sha256").update(token).digest("hex"));
			const [row] =
				await owner`SELECT * FROM invitation WHERE "organizationId"=${org}`;
			assert.ok(!JSON.stringify(row).includes(token), "the hash alone is kept");
			assert.deepEqual(await newest(), [
				{
					kind: "invitation.create",
					actor: "user:owner-user",
					subject: `org:${org}`,
					org_id: org,
					detail: { org, invitation: made.id, roles: ["owner"] },
				},
			]);

			const before = await everything();
			for (let i = 0; i < 2; i++) {
				const page = await expect(await open(token), 200);
				const html = await page.text();
				for (const text of [
					"Lantern",
					org,
					email,
					"Owner invites",
					'name="name"',
					'autocomplete="new-password"',
				])
					assert.ok(html.includes(text), text);
				assert.equal(page.headers.get("referrer-policy"), "strict-origin");
				assert.equal(
					page.headers.get("cross-origin-opener-policy"),
					"same-origin",
				);
				assert.equal(page.headers.get("cache-control"), "no-store");
				assert.equal(page.headers.get("x-content-type-options"), "nosniff");
				assert.equal(
					page.headers.get("content-security-policy"),
					"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
				);
			}
			assert.deepEqual(await everything(), before, "opening changes nothing");
			const stolen = "a stolen password";
			breach.stolen.add(stolen);
			for (const [fields, words] of [
				[{ password: "x".repeat(14), name: "Nora" }, "at least 15 characters"],
				[{ password: "x".repeat(129), name: "Nora" }, "longer than 128"],
				[{ password: "line\nbreak password", name: "Nora" }, "line breaks"],
				[{ password: email.toUpperCase(), name: "Nora" }, "the email address"],
				[{ password: stolen, name: "Nora" }, "stolen passwords"],
				[{}, "Your name has"],
				[{ name: " Nora" }, "Your name has"],
				[{ name: "\u202eNora" }, "Your name has"],
			] as const)
				await refuses(() => accept(token, fields), 400, words);

			breach.how = "broken";
			try {
				await refuses(
					() => accept(token, { name: "Nora" }),
					503,
					"could not be compared",
				);
			} finally {
				breach.how = "well";
			}

			const welcome = await expect(await accept(token, { name: "Nora" }), 200);
			assert.match(await welcome.text(), /You are in Lantern/);
			assert.deepEqual(welcome.headers.getSetCookie(), [], "no session");
			const [user] = await owner`SELECT * FROM "user" WHERE email=${email}`;
			assert.deepEqual(
				[user.name, user.emailVerified, user.role, user.banned],
				["Nora", false, null, null],
			);
			const accounts =
				await owner`SELECT * FROM account WHERE "userId"=${user.id}`;
			assert.equal(accounts.length, 1);
			assert.deepEqual(
				[accounts[0].providerId, accounts[0].accountId],
				["credential", user.id],
			);
			assert.ok(await verifyHash({ hash: accounts[0].password, password }));
			assert.equal(await roleOf(email, org), "owner");
			assert.equal(
				await rows(
					owner`SELECT count(*)::int AS n FROM session WHERE "userId"=${user.id}`,
				),
				0,
			);
			const detail = { org, invitation: made.id, invited_by: "owner-user" };
			const theirs = { actor: `user:${user.id}`, subject: `user:${user.id}` };
			assert.deepEqual(await newest(2), [
				{ kind: "user.create", ...theirs, org_id: org, detail },
				{
					kind: "invitation.accept",
					...theirs,
					org_id: org,
					detail: { ...detail, roles: ["owner"] },
				},
			]);
			await gone(token, "used");
			assert.equal((await open(token)).status, 410);

			// She signs in through an app, and has what an owner has there.
			const asked = await authorize(gateway, "");
			const signed = await expect(
				await signIn({
					email,
					password,
					oauth_query: asked.target.search.slice(1),
				}),
				303,
			);
			const code =
				new URL(signed.headers.get("location") ?? "").searchParams.get(
					"code",
				) ?? "";
			const { access_token } = await exchange(gateway, {
				code,
				verifier: asked.verifier,
			});
			const may = async (bearer: string) =>
				(
					await json(
						await expect(await decision(gatewayToken, bearer, org), 200),
					)
				).permissions;
			assert.deepEqual(await may(String(access_token)), [stream]);

			// And invites somebody who has an account, in another org too.
			sessions.set(
				"nora",
				signed.headers
					.getSetCookie()
					.map((line) => line.split(";")[0])
					.join("; "),
			);
			const theirsBefore = await everything();
			const next = await invited("nora", mail("dana"), ["crew"], org);
			const page = await (await expect(await open(tokenOf(next)), 200)).text();
			assert.ok(!page.includes('name="name"'), "no new account here");
			assert.ok(page.includes("you need an account"), page);
			await expect(await accept(tokenOf(next), { name: "Somebody Else" }), 200);
			const after = await everything();
			const kept = ({ member, invitation, ...rest }: typeof after) => rest;
			assert.deepEqual(kept(after), kept(theirsBefore), "nothing of hers");
			assert.deepEqual(
				[await roleOf(mail("dana"), org), await roleOf(mail("dana"), "beta")],
				["crew", "member"],
			);
			assert.deepEqual((after.invitation as unknown[]).length, 0);
			assert.deepEqual(
				await may(await userToken(gateway, await cookie("dana"))),
				[stream],
			);
			await reset();
		},
		20_000,
	);

	await scenario("who-may-invite-whom-to-what", async () => {
		const address = mail("guest");
		// One reason first, the same for an org that is not there.
		for (const by of ["audie", "pete", "carl", "bob", "dana"])
			for (const org of ["acme", "nowhere"])
				for (const ask of [
					() => invite(by, address, ["crew"], org),
					() => invite(by, 7, "x", org),
					() => send(by, "GET", `/v1/orgs/${org}/invitations?limit=x`),
					() => revoke(by, "0".repeat(64), org),
				])
					await refuses(ask, 403, "org_admin_required", `${by} ${org}`);
		for (const role of ["owner", "admin", "auditor"]) {
			await refuses(
				() => invite("adam", address, [role]),
				403,
				"org_owner_required",
			);
			await refuses(
				() => invite("adam", address, ["crew", role]),
				403,
				"org_owner_required",
			);
			await invited("olga", address, [role]);
		}
		// Another org's admin, and an owner of one against another.
		await refuses(
			() => invite("olga", address, ["member"], "beta"),
			403,
			"org_admin_required",
		);
		await refuses(
			() => invite("olga", address, ["member"], "platform-org"),
			403,
			"org_admin_required",
		);
		// A platform owner who runs nothing there gives a first owner, no more.
		for (const roles of [["crew"], ["admin"], ["admin", "owner"]])
			for (const org of ["acme", "vacant"])
				await refuses(
					() => invite("owner-user", address, roles, org),
					400,
					"invalid_roles",
				);
		await refuses(
			() => invite("owner-user", address, ["owner"]),
			409,
			"org_has_owner",
		);
		await refuses(
			() => invite("owner-user", address, ["owner"], "nowhere"),
			404,
			"unknown_org",
		);
		await refuses(
			() => send("owner-user", "GET", "/v1/orgs/nowhere/invitations"),
			404,
			"unknown_org",
		);
		await refuses(
			() => revoke("owner-user", "0".repeat(64), "nowhere"),
			404,
			"unknown_org",
		);
		// Nobody invites themselves.
		for (const [by, org, role] of [
			["owner-user", "vacant", "owner"],
			["owner-user", "acme", "owner"],
			["owner-user", "platform-org", "crew"],
			["bo", "acme", "crew"],
			["adam", "acme", "crew"],
			["olga", "acme", "owner"],
		]) {
			const own = by === "owner-user" ? "OWNER@identity.invalid" : mail(by);
			await refuses(() => invite(by, own, [role], org), 403, "own_role", by);
		}
		// An owner who can't sign in is none.
		for (const ended of [false, true]) {
			await owner`
				UPDATE "user" SET banned=true, "banExpires"=${ended ? new Date(0) : null} WHERE id='olga'`;
			await invited("owner-user", address, ["owner"]);
			await reset();
		}
		await owner`UPDATE account SET password=null WHERE "userId"='olga'`;
		await invited("owner-user", address, ["owner"]);
		await reset();
		await owner`UPDATE member SET role='crew, owner ' WHERE "userId"='olga' AND "organizationId"='acme'`;
		await refuses(
			() => invite("owner-user", address, ["owner"]),
			409,
			"org_has_owner",
		);
		await owner`UPDATE member SET role='landowner' WHERE "userId"='olga' AND "organizationId"='acme'`;
		await invited("owner-user", address, ["owner"]);
		// Who is both may what either may.
		await invited("bo", address, ["owner"]);
		await invited("bo", address, ["crew"]);
		await reset();
		await refuses(
			() => invite("bo", address, ["owner"]),
			403,
			"org_owner_required",
		);
		await reset();
	});

	await scenario("what-an-invitation-may-say", async () => {
		const many = Array.from({ length: 51 }, (_, i) => `r${i}`);
		for (const [email, roles, error] of [
			["no-address", ["crew"], "invalid_email"],
			[" guest@identity.invalid", ["crew"], "invalid_email"],
			['"><script>@identity.invalid', ["crew"], "invalid_email"],
			[7, ["crew"], "invalid_email"],
			[undefined, ["crew"], "invalid_email"],
			[mail("guest"), undefined, "invalid_roles"],
			[mail("guest"), [], "invalid_roles"],
			[mail("guest"), "crew", "invalid_roles"],
			[mail("guest"), many, "invalid_roles"],
			[mail("guest"), ["Crew"], "invalid_role"],
			[mail("guest"), ["crew,owner"], "invalid_role"],
			[mail("guest"), [7], "invalid_role"],
		] as const)
			await refuses(() => invite("olga", email, roles), 400, error);
		assert.deepEqual(
			await json(
				await expect(
					await invite("adam", mail("guest"), ["ghost", "crew"]),
					409,
				),
			),
			{ error: "unknown_role", roles: ["ghost"] },
		);
		await refuses(
			() => invite("adam", mail("pete").toUpperCase(), ["crew"]),
			409,
			"already_member",
		);
		const { roles } = await invited("adam", mail("guest"), [
			"writer",
			"crew",
			"writer",
		]);
		assert.deepEqual(roles, ["crew", "writer"]);
		// The reply says nothing of an account.
		const shape = async (email: string) => {
			const { status, headers } = await invite("adam", email, ["crew"]);
			return [status, [...headers.keys()]];
		};
		assert.deepEqual(await shape(mail("dana")), await shape(mail("nobody")));
		await reset();
	});

	await scenario("open-ones-are-listed-replaced-and-limited", async () => {
		const first = await invited("adam", mail("guest"), ["crew"]);
		const second = await invited("olga", mail("guest"), ["admin"]);
		assert.deepEqual((await newest())[0].detail, {
			org: "acme",
			invitation: second.id,
			roles: ["admin"],
			previous: first.id,
		});
		await gone(tokenOf(first), "replaced");
		const { link: _, ...shown } = second;
		for (const by of ["adam", "olga", "owner-user", "bo"])
			assert.deepEqual(await list(by), {
				invitations: [{ ...shown, invited_by: "olga" }],
				next: null,
			});
		// Another org's for the same address is another one.
		await invited("carl", mail("guest"), ["member"], "beta");
		assert.equal((await list("adam")).invitations.length, 1);

		await owner`
			INSERT INTO invitation(id, "organizationId", email, role, status, "expiresAt", "inviterId")
			SELECT encode(sha256(n::text::bytea), 'hex'), 'acme', n || '@identity.invalid', 'crew', 'pending',
				CASE WHEN n > 5 THEN now() + interval '1 day' ELSE now() END, 'adam' FROM generate_series(1, 104) n`;
		assert.deepEqual(
			await json(
				await expect(await invite("adam", mail("late"), ["crew"]), 409),
			),
			{ error: "too_many_invitations", max: 100 },
		);
		const seen: string[] = [];
		let after = "";
		do {
			const { invitations, next } = await list(
				"adam",
				"acme",
				`?limit=30${after}`,
			);
			seen.push(...invitations.map(({ id }) => id));
			after = next ? `&after=${next}` : "";
		} while (after && seen.length < 200);
		assert.equal(seen.length, 100, "and none that is over");
		assert.deepEqual(seen, [...new Set(seen)].sort());
		// The one for the same address makes room for itself.
		await invited("olga", mail("guest"), ["crew"]);
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM invitation WHERE "organizationId"='acme'`,
			),
			100,
			"those that are over are gone",
		);
		await reset();
	});

	await scenario("who-takes-an-invitation-back", async () => {
		const crew = await invited("olga", mail("one"), ["crew"]);
		const admin = await invited("olga", mail("two"), ["admin"]);
		await refuses(() => revoke("adam", admin.id), 403, "org_owner_required");
		// Nor by inviting the same address to something else.
		await refuses(
			() => invite("adam", mail("two"), ["crew"]),
			403,
			"org_owner_required",
		);
		await expect(await open(tokenOf(admin)), 200);
		// One that is over is nobody's any more, and a platform owner takes any.
		const over = await invited("olga", mail("three"), ["admin"]);
		await owner`UPDATE invitation SET "expiresAt"=now() - interval '1 second' WHERE id=${over.id}`;
		await invited("adam", mail("three"), ["crew"]);
		const auditor = await invited("olga", mail("four"), ["auditor"]);
		await invited("bo", mail("four"), ["crew"]);
		await gone(tokenOf(auditor), "replaced by a platform owner");
		await refuses(
			() => revoke("carl", admin.id, "beta"),
			404,
			"unknown_invitation",
		);
		await refuses(
			() => revoke("olga", tokenOf(admin)),
			404,
			"not_found",
			"a token is no id",
		);
		assert.deepEqual(
			await json(await expect(await revoke("adam", crew.id), 200)),
			{ revoked: crew.id },
		);
		assert.deepEqual(await newest(), [
			{
				kind: "invitation.revoke",
				actor: "user:adam",
				subject: "org:acme",
				org_id: "acme",
				detail: {
					org: "acme",
					invitation: crew.id,
					roles: ["crew"],
					invited_by: "olga",
				},
			},
		]);
		await gone(tokenOf(crew), "revoked");
		await refuses(() => revoke("adam", crew.id), 404, "unknown_invitation");
		// A platform owner any, with no part in the org.
		await expect(await revoke("owner-user", admin.id), 200);
		const again = await invited("olga", mail("two"), ["admin"]);
		await expect(await revoke("bo", again.id), 200);
		// Not once they are only an admin there, also when that happens meanwhile.
		const third = await invited("olga", mail("two"), ["admin"]);
		await send("bo", "GET", "/v1/orgs/acme");
		assert.equal(
			await why(
				await during(
					orgLock("acme"),
					() => revoke("bo", third.id),
					() =>
						owner`UPDATE member SET role='member' WHERE "userId"='bo' AND "organizationId"='platform-org'`,
				),
				403,
			),
			"org_owner_required",
		);
		await reset();
	});

	await scenario("a-link-that-does-not-work-says-one-thing", async () => {
		const crew = await invited("adam", mail("dana"), ["crew"]);
		const token = tokenOf(crew);
		const said = new Set<string>();
		const rowsBefore = await last();
		for (const [what, bad] of [
			["none", ""],
			["unknown", "A".repeat(43)],
			["its id", crew.id],
			["longer", `${token}A`],
			["another", `${token.slice(0, 42)}${token[42] === "A" ? "E" : "A"}`],
		]) {
			said.add(await gone(bad, what));
			const page = await open(bad);
			assert.equal(page.status, 410, what);
			said.add(await page.text());
		}
		// It is no token, though it was sent as one.
		handedOut.delete(crew.id);
		await owner`UPDATE invitation SET "expiresAt"=now() - interval '1 second'`;
		said.add(await gone(token, "over"));
		assert.equal((await list("adam")).invitations.length, 0);
		await refuses(() => revoke("adam", crew.id), 404, "unknown_invitation");
		assert.equal(said.size, 1);
		assert.equal(
			await rows(owner`
				SELECT count(*)::int AS n FROM auth_audit WHERE id > ${rowsBefore} AND kind='invitation.deny'`),
			0,
			"a stranger writes nothing in the trail",
		);
		await reset();
	});

	/** Every way in which whoever invited can lose the right to it. */
	const lost: [string, string, string[], string, () => PromiseLike<unknown>][] =
		[
			[
				"an admin demoted",
				"adam",
				["crew"],
				"acme",
				() =>
					owner`UPDATE member SET role='member' WHERE "userId"='adam' AND "organizationId"='acme'`,
			],
			[
				"an admin removed",
				"adam",
				["crew"],
				"acme",
				() =>
					owner`DELETE FROM member WHERE "userId"='adam' AND "organizationId"='acme'`,
			],
			[
				"an admin banned",
				"adam",
				["crew"],
				"acme",
				() => owner`UPDATE "user" SET banned=true WHERE id='adam'`,
			],
			[
				"an admin whose ban has ended",
				"adam",
				["crew"],
				"acme",
				() =>
					owner`UPDATE "user" SET banned=true, "banExpires"=now() - interval '1 minute' WHERE id='adam'`,
			],
			[
				"an owner who is an admin now",
				"olga",
				["auditor"],
				"acme",
				() =>
					owner`UPDATE member SET role='admin' WHERE "userId"='olga' AND "organizationId"='acme'`,
			],
			[
				"a role that was deleted",
				"adam",
				["crew", "writer"],
				"acme",
				() =>
					owner`DELETE FROM auth_role WHERE org_id='acme' AND role='writer'`,
			],
			[
				"a platform owner demoted",
				"bo",
				["owner"],
				"vacant",
				() =>
					owner`UPDATE member SET role='member' WHERE "userId"='bo' AND "organizationId"='platform-org'`,
			],
			[
				"a platform owner removed",
				"bo",
				["owner"],
				"vacant",
				() =>
					owner`DELETE FROM member WHERE "userId"='bo' AND "organizationId"='platform-org'`,
			],
			[
				"a platform owner banned",
				"bo",
				["owner"],
				"vacant",
				() => owner`UPDATE "user" SET banned=true WHERE id='bo'`,
			],
			[
				"an org that has an owner by now",
				"bo",
				["owner"],
				"vacant",
				() => join("pete", "vacant", "owner"),
			],
		];
	await scenario(
		"an-invitation-is-no-authority-by-itself",
		async () => {
			for (const [what, by, roles, org, lose] of lost)
				for (const address of roles[0] === "owner"
					? [mail(await guest()), mail(`fresh-${++guests}`)]
					: [mail(await guest())]) {
					const ask = async () =>
						tokenOf(await invited(by, address, roles, org));
					const again = async () => {
						await reset();
						await setRoleGrants("owner-user", "acme", "writer", []);
					};
					const fields = { name: "Fresh" };
					const before = await ask();
					await expect(await open(before), 200);
					await lose();
					await gone(before, what, fields);
					assert.equal((await open(before)).status, 410, what);
					await again();

					// The platform org's lock too, since that is where some rights are.
					for (const held of [org, "platform-org"]) {
						const token = await ask();
						const people = await owner`SELECT id FROM "user" ORDER BY id`;
						const got = await during(
							orgLock(held),
							() => accept(token, fields),
							lose,
						);
						assert.equal(got.status, 410, `${what}, waiting for ${held}`);
						assert.ok((await got.text()).includes(GONE), what);
						assert.equal(await roleOf(address, org), undefined, what);
						assert.deepEqual(
							await owner`SELECT id FROM "user" ORDER BY id`,
							people,
							what,
						);
						assert.equal(
							await rows(
								owner`SELECT count(*)::int AS n FROM invitation WHERE "organizationId"=${org}`,
							),
							1,
							what,
						);
						await again();
					}
				}
			// Being signed in is no part of it.
			const token = tokenOf(
				await invited("adam", mail(await guest()), ["crew"]),
			);
			await owner`DELETE FROM session WHERE "userId"='adam'`;
			sessions.delete("adam");
			await expect(await accept(token), 200);
			await reset();
		},
		60_000,
	);

	await scenario("what-becomes-of-a-link-while-it-waits", async () => {
		for (const [what, change] of [
			["revoked", () => owner`DELETE FROM invitation`],
			[
				"over since a moment ago",
				() => owner`UPDATE invitation SET "expiresAt"=clock_timestamp()`,
			],
		] as [string, () => PromiseLike<unknown>][]) {
			const token = tokenOf(
				await invited("adam", mail(await guest()), ["crew"]),
			);
			const got = await during(orgLock("acme"), () => accept(token), change);
			assert.equal(got.status, 410, what);
			await reset();
		}
		// Whoever invited runs the org by now, and may invite an owner as such. That
		// makes no account.
		const address = mail("almost");
		const token = tokenOf(await invited("bo", address, ["owner"], "vacant"));
		const got = await during(
			orgLock("vacant"),
			() => accept(token, { name: "Almost" }),
			() => join("bo", "vacant", "owner"),
		);
		assert.equal(got.status, 401);
		assert.ok(!(await got.text()).includes('name="name"'));
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM "user" WHERE email=${address}`,
			),
			0,
		);
		await reset();
	});

	await scenario("the-list-is-of-one-moment", async () => {
		await invited("adam", mail("guest"), ["crew"]);
		const read = () => send("adam", "GET", "/v1/orgs/acme/invitations");
		const before = await (await expect(await read(), 200)).text();
		const got = await during(
			(tx) => tx`LOCK TABLE organization IN ACCESS EXCLUSIVE MODE`,
			read,
			async () => {
				await owner`DELETE FROM invitation`;
				await owner`UPDATE member SET role='member' WHERE "userId"='adam'`;
			},
		);
		assert.equal(await (await expect(got, 200)).text(), before);
		await expect(await read(), 403);
		await reset();
	});

	await scenario("whose-right-to-invite-goes-while-they-wait", async () => {
		const address = mail("guest");
		await losing(
			"adam",
			"acme",
			{ demoted: "org_admin_required", removed: "org_admin_required" },
			async (how, error, lose) => {
				sessions.set("adam", await cookie("adam"));
				const got = await during(
					orgLock("acme"),
					() => invite("adam", address, ["crew"]),
					lose,
				);
				assert.equal((await json(got)).error, error, how);
			},
		);
		sessions.delete("adam");
		// Nor what they became while they waited: that lock they do not hold.
		await owner`UPDATE member SET role='member' WHERE "userId"='bo' AND "organizationId"='platform-org'`;
		await owner`DELETE FROM member WHERE "userId"='olga'`;
		await send("bo", "GET", "/v1/orgs/acme");
		assert.equal(
			await why(
				await during(
					orgLock("acme"),
					() => invite("bo", address, ["owner"]),
					() =>
						owner`UPDATE member SET role='owner' WHERE "userId"='bo' AND "organizationId"='platform-org'`,
				),
				403,
			),
			"org_owner_required",
		);
		assert.equal(
			await rows(owner`SELECT count(*)::int AS n FROM invitation`),
			0,
		);
		await reset();
	});

	await scenario("only-the-right-account-comes-in", async () => {
		const dana = await guest();
		const token = tokenOf(await invited("adam", mail(dana), ["crew"]));
		const denied = async () => (await newest())[0];
		await refuses(
			() => accept(token, { password: "not the password" }),
			401,
			WRONG,
		);
		assert.deepEqual(await denied(), {
			kind: "invitation.deny",
			actor: "anonymous",
			subject: `user:${dana}`,
			org_id: null,
			detail: { reason: "invalid_credentials", asked_org: "acme" },
		});
		await refuses(() => accept(token, { password: "" }), 401, WRONG);
		await refuses(
			() => accept(token, { password: "x".repeat(129) }),
			401,
			WRONG,
		);
		for (const from of [undefined, "null", "https://foreign.invalid"])
			await refuses(
				() => accept(token, {}, from ? { origin: from } : {}),
				403,
				"origin_denied",
			);
		await owner`UPDATE "user" SET banned=true WHERE id=${dana}`;
		await refuses(() => accept(token), 403, "sign_in_refused");
		assert.equal((await denied()).subject, `user:${dana}`);
		await owner`UPDATE "user" SET "banExpires"=now() - interval '1 day' WHERE id=${dana}`;
		await refuses(() => accept(token), 403, "sign_in_refused", "ban ended");
		await owner`UPDATE "user" SET banned=false, "banExpires"=null WHERE id=${dana}`;
		const banned = await during(
			orgLock("acme"),
			() => accept(token),
			() => owner`UPDATE "user" SET banned=true WHERE id=${dana}`,
		);
		assert.equal(await why(banned, 403), "sign_in_refused");
		await owner`UPDATE "user" SET banned=false WHERE id=${dana}`;

		// The password that was checked is still the one there is.
		const other = await hashPassword("another password");
		const changed = await during(
			orgLock("acme"),
			() => accept(token),
			() => owner`UPDATE account SET password=${other} WHERE id=${dana}`,
		);
		assert.equal(changed.status, 401);
		assert.ok((await changed.text()).includes(WRONG));
		assert.equal(await roleOf(mail(dana), "acme"), undefined);
		await owner`UPDATE account SET password=${hash} WHERE id=${dana}`;

		await join(dana, "acme", "crew");
		await refuses(() => accept(token), 409, "already_member");
		await reset();

		// The account that invited, whatever its address is by now.
		const own = tokenOf(await invited("adam", mail("elsewhere"), ["crew"]));
		await owner`UPDATE "user" SET email=${mail("elsewhere")} WHERE id='adam'`;
		await owner`UPDATE member SET "organizationId"='beta' WHERE "userId"='adam'`;
		await gone(own, "nor from another org");
		await owner`UPDATE member SET "organizationId"='acme' WHERE "userId"='adam'`;
		await refuses(() => accept(own), 403, "own_role");
		await owner`UPDATE "user" SET email=${mail("adam")} WHERE id='adam'`;
		await reset();
	});

	await scenario("a-link-makes-an-account-only-for-a-first-owner", async () => {
		// From an org's admin or owner it never does, whatever is sent.
		for (const [by, roles] of [
			["adam", ["crew"]],
			["olga", ["owner"]],
			["bo", ["crew"]],
		] as const) {
			const token = tokenOf(await invited(by, mail(`new-${by}`), [...roles]));
			const html = await (await expect(await open(token), 200)).text();
			assert.ok(!html.includes('name="name"'), by);
			await refuses(() => accept(token, { name: "Fresh" }), 401, WRONG);
			assert.equal(
				(await newest())[0].subject,
				`email:${emailTag(await secrets(), mail(`new-${by}`))}`,
			);
			await reset();
		}
		// Nor into the platform org, when none of its owners can sign in.
		const platform = tokenOf(
			await invited("owner-user", mail("new-boss"), ["owner"], "platform-org"),
		);
		await owner`
			UPDATE account SET password=null WHERE "userId" IN
				(SELECT "userId" FROM member WHERE "organizationId"='platform-org')`;
		await refuses(() => accept(platform, { name: "Boss" }), 401, WRONG);
		await reset();
		// Nor beside an account that SQL made with a capital in its address.
		const capital = await guest();
		await owner`UPDATE "user" SET email=${`Guest${mail(capital).slice(5)}`} WHERE id=${capital}`;
		const second = tokenOf(
			await invited("owner-user", mail(capital), ["owner"], "vacant"),
		);
		await refuses(() => accept(second, { name: "Second" }), 401, WRONG);
		await owner`UPDATE "user" SET email=${mail(capital)} WHERE id=${capital}`;
		await reset();
		const dana = await guest();
		// Somebody without a password has an account: nobody gives it one.
		await owner`DELETE FROM account WHERE id=${dana}`;
		const token = tokenOf(
			await invited("owner-user", mail(dana), ["owner"], "vacant"),
		);
		await refuses(() => accept(token, { name: "Dana" }), 401, WRONG);
		await owner`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt")
			VALUES (${dana}, ${dana}, 'credential', ${dana}, ${hash}, now())`;
		// With one, a first owner keeps what they have.
		const before = await everything();
		const html = await (await expect(await open(token), 200)).text();
		assert.ok(!html.includes('name="name"'));
		await expect(await accept(token, { name: "Other" }), 200);
		assert.equal(await roleOf(mail(dana), "vacant"), "owner");
		const after = await everything();
		assert.deepEqual(
			[after.user, after.account],
			[before.user, before.account],
		);
		await reset();
	});

	await scenario("a-link-works-once", async () => {
		for (const [by, address, roles, org] of [
			["adam", mail(await guest()), ["crew"], "acme"],
			["owner-user", mail("twice"), ["owner"], "vacant"],
		] as const) {
			const token = tokenOf(await invited(by, address, [...roles], org));
			const answers = await overlap("auth_audit", [
				() => accept(token, { name: "First" }),
				() => accept(token, { name: "Second" }),
			]);
			assert.deepEqual(
				answers.map((r) => r.status),
				[200, 410],
			);
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM member m JOIN "user" u ON u.id = m."userId"
					WHERE u.email=${address} AND "organizationId"=${org}`),
				1,
			);
			await reset();
		}
	});

	await scenario("two-links-for-one-new-address-make-one-account", async () => {
		await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('empty', 'empty', 'empty', now())`;
		const address = mail("both");
		const [one, two] = [
			await invited("owner-user", address, ["owner"], "vacant"),
			await invited("owner-user", address, ["owner"], "empty"),
		].map(tokenOf);
		const mine = "the first password";
		const [made, asked] = await overlap("auth_audit", [
			() => accept(one, { name: "First", password: mine }),
			() => accept(two, { name: "Second", password: "the second password" }),
		]);
		await expect(made, 200);
		assert.equal(asked.status, 401);
		const html = await asked.text();
		assert.ok(html.includes(WRONG) && !html.includes('name="name"'), html);
		assert.deepEqual(
			(
				await owner`
				SELECT u.name, count(*)::int AS n FROM "user" u JOIN account a ON a."userId"=u.id WHERE email=${address} GROUP BY 1`
			).map((row) => ({ ...row })),
			[{ name: "First", n: 1 }],
		);
		assert.equal(await roleOf(address, "empty"), undefined);
		assert.equal((await list("owner-user", "empty")).invitations.length, 1);
		await expect(await accept(two, { password: mine }), 200);
		assert.equal(await roleOf(address, "empty"), "owner");
		await reset();
	});

	await scenario("all-of-it-or-nothing", async () => {
		const made = await invited("owner-user", mail("half"), ["owner"], "vacant");
		const address = mail(await guest());
		const crew = await invited("adam", address, ["crew"]);
		await owner`ALTER TABLE auth_audit ADD CONSTRAINT not_now CHECK (kind NOT LIKE 'invitation.%') NOT VALID`;
		try {
			for (const ask of [
				() => accept(tokenOf(made), { name: "Half" }),
				() => accept(tokenOf(crew)),
				() => invite("adam", mail("other"), ["crew"]),
				() => invite("adam", address, ["writer"]),
				() => revoke("adam", crew.id),
			])
				await refuses(ask, 503, "unavailable");
		} finally {
			await owner`ALTER TABLE auth_audit DROP CONSTRAINT not_now`;
		}
		await expect(await accept(tokenOf(made), { name: "Half" }), 200);
		await expect(await accept(tokenOf(crew)), 200);
		await reset();
	});

	await scenario(
		"an-admins-link-does-not-say-whether-there-is-an-account",
		async () => {
			const answer = async (address: string) => {
				const token = tokenOf(await invited("adam", address, ["crew"]));
				const same = (text: string) =>
					text.replaceAll(token, "TOKEN").replaceAll(address, "ADDRESS");
				const opened = await open(token);
				const page = same(await opened.text());
				const times: number[] = [];
				let got: unknown[] = [];
				for (let i = 0; i < 7; i++) {
					const from = performance.now();
					const r = await accept(token, { password: "not the password" });
					times.push(performance.now() - from);
					got = [r.status, [...r.headers], same(await r.text())];
				}
				return {
					says: [opened.status, page, ...got],
					median: times.sort((a, b) => a - b)[3],
				};
			};
			const [known, unknown] = [
				await answer(mail(await guest())),
				await answer(mail("stranger")),
			];
			assert.deepEqual(known.says, unknown.says);
			console.log(
				`  wrong password, median of 7: ${known.median.toFixed(1)} ms with an account, ${unknown.median.toFixed(1)} ms without`,
			);
			assert.ok(
				Math.abs(known.median - unknown.median) <
					0.5 * Math.max(known.median, unknown.median),
			);
			await reset();
		},
		30_000,
	);

	await scenario(
		"a-link-is-no-second-set-of-tries",
		async () => {
			await person("target");
			const email = mail("target");
			const token = tokenOf(await invited("adam", email, ["crew"]));
			const oauth_query = (await authorize(gateway, "")).target.search.slice(1);
			const wrong = "not the password";
			for (let i = 0; i < 10; i++)
				await expect(
					await (i % 2
						? accept(token, { password: wrong })
						: signIn({ email, password: wrong, oauth_query })),
					401,
				);
			for (const ask of [
				() => accept(token),
				() => signIn({ email, password, oauth_query }),
			]) {
				const got = await ask();
				assert.ok(Number(got.headers.get("retry-after")) > 0);
				assert.equal(await why(got, 429), "sign_in_rate_limited");
			}
			assert.equal(await roleOf(email, "acme"), undefined);
			// Nor for another process: the count is the database's.
			const second = await build();
			try {
				const got = await second.handler(
					new Request(`${origin}/v1/invitation`, {
						method: "POST",
						headers: {
							origin,
							"content-type": "application/x-www-form-urlencoded",
						},
						body: form({ token, password: wrong }),
					}),
				);
				assert.equal(got.status, 429);
			} finally {
				await second.dispose();
			}
			// The three places are the same ones too.
			const oauth = oauth_query;
			const burst = await Promise.all([
				...["b1", "b2", "b3", "b4"].map((id) =>
					signIn({ email: mail(id), password: wrong, oauth_query: oauth }),
				),
				...["dana", "carl"].map(async (id) => {
					await Bun.sleep(0);
					return signIn({ email: mail(id), password, oauth_query: oauth });
				}),
			]);
			assert.ok(burst.some((r) => r.status === 429));
			const busy = tokenOf(
				await invited("adam", mail(await guest()), ["crew"]),
			);
			const hashing = ["c1", "c2", "c3", "c4", "c5", "c6"].map((id) =>
				signIn({ email: mail(id), password: wrong, oauth_query: oauth }),
			);
			const answers = await Promise.all([
				...hashing,
				...Array.from({ length: 4 }, () => accept(busy, { password: wrong })),
			]);
			const hashed = answers.filter((r) => r.status === 401).length;
			assert.ok(hashed <= 5, `${hashed} at once`);
			assert.ok(answers.slice(6).some((r) => r.status === 429));
			await reset();
		},
		30_000,
	);

	await scenario("who-may-not-never-waits", async () => {
		const token = tokenOf(await invited("adam", mail(await guest()), ["crew"]));
		const nobody = tokenOf(await invited("adam", mail("nobody"), ["crew"]));
		await owner.begin(async (tx) => {
			await orgLock("acme")(tx);
			await orgLock("platform-org")(tx);
			await expect(await open(token), 200);
			await expect(await accept("A".repeat(43)), 410);
			await expect(await accept(token, { password: "not it" }), 401);
			await expect(await accept(nobody), 401);
			for (const by of ["pete", "carl"])
				await expect(await invite(by, mail("guest"), ["crew"]), 403);
		});
		// Whoever has the password waits, and for a turn as every change to an org.
		const got = await withoutTurns(() => accept(token));
		assert.equal(await why(got, 429), "capacity");
		assert.equal(await lockWaiters(1, () => true), 0);
		await expect(await accept(token), 200);
		await reset();
	});

	await scenario("who-is-removed-has-no-link-left", async () => {
		const dana = await guest();
		const token = tokenOf(await invited("adam", mail(dana), ["crew"]));
		const elsewhere = await invited("carl", mail("fresh"), ["member"], "beta");
		// As from before they were a member.
		await join(dana, "acme", "crew");
		await expect(
			await send("adam", "DELETE", `/v1/orgs/acme/members/${dana}`),
			200,
		);
		assert.deepEqual((await newest())[0].detail, {
			org: "acme",
			previous: ["crew"],
			invitations: [createHash("sha256").update(token).digest("hex")],
		});
		await gone(token, "of a removed member");
		assert.deepEqual(
			(await list("carl", "beta")).invitations.map(({ id }) => id),
			[elsewhere.id],
		);
		await reset();
	});

	await scenario("an-address-is-one-whatever-its-capitals", async () => {
		const dana = await guest();
		await owner`UPDATE "user" SET email=${`Guest${mail(dana).slice(5)}`} WHERE id=${dana}`;
		const token = tokenOf(await invited("adam", mail(dana), ["crew"]));
		await join(dana, "acme", "crew");
		await refuses(
			() => invite("adam", mail(dana), ["crew"]),
			409,
			"already_member",
		);
		await expect(
			await send("adam", "DELETE", `/v1/orgs/acme/members/${dana}`),
			200,
		);
		await gone(token, "of a removed member");
		await owner`UPDATE "user" SET email='Adam@identity.invalid' WHERE id='adam'`;
		await refuses(
			() => invite("adam", mail("adam"), ["crew"]),
			403,
			"own_role",
		);
		await owner`UPDATE "user" SET email=${mail("adam")} WHERE id='adam'`;
		await reset();
	});

	await scenario("a-deleted-role-takes-its-links-along", async () => {
		await setRoleGrants("owner-user", "acme", "passing", []);
		const made = await invited("adam", mail(await guest()), [
			"crew",
			"passing",
		]);
		const other = await invited("adam", mail(await guest()), ["crew"]);
		const { roles } = (await json(
			await expect(await send("owner-user", "GET", "/v1/orgs/acme/roles"), 200),
		)) as unknown as { roles: { role: string; etag: string }[] };
		await expect(
			await call("DELETE", "/v1/orgs/acme/roles/passing", {
				headers: {
					origin,
					cookie: sessions.get("owner-user") ?? "",
					"if-match": roles.find(({ role }) => role === "passing")?.etag ?? "",
				},
			}),
			200,
		);
		assert.deepEqual((await newest())[0].detail, {
			org: "acme",
			previous: [],
			invitations: [made.id],
		});
		// Another role with the same key is not what was offered.
		await setRoleGrants("owner-user", "acme", "passing", []);
		await gone(tokenOf(made), "of a deleted role");
		await expect(await accept(tokenOf(other)), 200);
		await reset();
	});

	await scenario("what-people-typed-is-text", async () => {
		const bad = '"><script>alert(1)</script>';
		const [{ name }] = await owner`SELECT name FROM "user" WHERE id='adam'`;
		await owner`UPDATE organization SET name=${bad} WHERE id='acme'`;
		await owner`UPDATE "user" SET name=${bad} WHERE id='adam'`;
		const address = mail(await guest());
		const token = tokenOf(await invited("adam", address, ["crew"]));
		await owner`UPDATE invitation SET email=${bad}`;
		const pages = [
			await (await expect(await open(token), 200)).text(),
			await (await expect(await accept(token), 401)).text(),
		];
		await owner`UPDATE invitation SET email=${address}`;
		pages.push(await (await expect(await accept(token), 200)).text());
		const first = tokenOf(
			await invited("owner-user", mail("script"), ["owner"], "vacant"),
		);
		pages.push(
			await (
				await expect(await accept(first, { name: ` ${bad}` }), 400)
			).text(),
		);
		for (const page of pages) {
			assert.ok(page.includes("&#34;&#62;&#60;script&#62;"), page);
			assert.ok(!page.includes("<script"), page);
		}
		await owner`UPDATE organization SET name='Acme' WHERE id='acme'`;
		await owner`UPDATE "user" SET name=${name} WHERE id='adam'`;
		await reset();
	});

	await scenario("postgresql-lets-the-runtime-role-only-add", async () => {
		const people = `INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt"`;
		const values = `VALUES ('x', 'x', 'x@identity.invalid', true, now(), now()`;
		for (const statement of [
			// A name and a ban it writes for `users.ts`, but not these.
			`UPDATE "user" SET role='admin'`,
			`UPDATE "user" SET "banExpires"=NULL`,
			`DELETE FROM "user"`,
			`${people}, role) ${values}, 'admin')`,
			`${people}, banned) ${values}, false)`,
			`${people}, "banReason") ${values}, 'x')`,
			`${people}, "banExpires") ${values}, now())`,
			`UPDATE account SET "userId"='x'`,
			`UPDATE account SET "accountId"='x', password='x'`,
			`INSERT INTO account(id, "accountId", "providerId", "userId", "accessToken", "updatedAt") VALUES ('x', 'x', 'x', 'dana', 'x', now())`,
			`UPDATE invitation SET email='x'`,
			`UPDATE member SET "userId"='dana'`,
		])
			assert.equal(
				await sqlState(() => runtime.unsafe(statement)),
				"42501",
				statement,
			);
		// Nor a second password for somebody who has one.
		assert.equal(
			await sqlState(
				() =>
					runtime`INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt") VALUES ('second', 'dana', 'credential', 'dana', ${hash}, now(), now())`,
			),
			"23505",
		);
	});

	await scenario("a-token-is-in-the-link-alone", async () => {
		const token = tokenOf(await invited("adam", mail(await guest()), ["crew"]));
		await expect(await open(token), 200);
		await expect(await accept(token, { password: "not it" }), 401);
		// What fails unexpectedly says nothing of it either.
		await owner`ALTER TABLE invitation RENAME TO away`;
		try {
			for (const ask of [() => open(token), () => accept(token)]) {
				const got = await expect(await ask(), 503);
				assert.deepEqual(await json(got), { error: "unavailable" });
			}
		} finally {
			await owner`ALTER TABLE away RENAME TO invitation`;
		}
		await expect(await accept(token), 200);
		await Bun.sleep(200);
		const [{ text }] = await owner`
			SELECT pg_read_file(current_setting('data_directory') || '/../log') AS text`;
		const id = createHash("sha256").update(token).digest("hex");
		assert.ok(String(text).includes(id), "the log is the one it was sent to");
		assert.ok(!String(text).includes(token), "PostgreSQL was never told");
		assert.ok(!printed.join("\n").includes(token), "nor was it printed");
		const audited = JSON.stringify(await owner`SELECT * FROM auth_audit`);
		assert.ok(!audited.includes(token) && audited.includes(id));
	});

	const [{ deadlocks }] = await owner`
		SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname=current_database()`;
	assert.equal(deadlocks, 0, "nothing waited in a circle");
});
