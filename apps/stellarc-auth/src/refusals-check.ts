import assert from "node:assert/strict";
import { replaceClient } from "./apps";
import {
	aliceRole,
	as,
	auditFaults,
	authorize,
	basic,
	build,
	call,
	callback,
	check,
	code,
	cookie,
	create,
	createRuntimeRole,
	decision,
	exchange,
	expect,
	form,
	json,
	live,
	lockWaiters,
	machine,
	migrate,
	migrateTo,
	minuteLater,
	origin,
	owner,
	ownerSql,
	provision,
	rootPassword,
	rows,
	runtimeSql,
	scenario,
	seed,
	signIn,
	token,
	userToken,
	why,
	withGateway,
} from "./check-harness";
import { transaction } from "./db";
import { steps } from "./migrations";
import { type Refusal, refusals } from "./refusals";

const FORM = { "content-type": "application/x-www-form-urlencoded" };
const newest = async () =>
	Number((await owner`SELECT max(id)::int AS id FROM auth_audit`)[0].id);
/** The rows after this number, oldest first. */
const after = async (id: number) =>
	(
		await owner`
			SELECT actor, kind, subject, detail FROM auth_audit WHERE id > ${id} ORDER BY id`
	).map((row) => ({ ...row })) as {
		actor: string;
		kind: string;
		subject: string;
		detail: Record<string, unknown>;
	}[];
/** Every kind of refusal is written again, and nothing is left to count. */
const fresh = async () => {
	await minuteLater();
	return newest();
};
/** Runs `work` while the database takes no audit row of this kind. */
async function unwritable(where: string, work: () => Promise<void>) {
	await owner.unsafe(
		`ALTER TABLE auth_audit ADD CONSTRAINT not_now CHECK (NOT (${where})) NOT VALID`,
	);
	try {
		await work();
	} finally {
		await owner`ALTER TABLE auth_audit DROP CONSTRAINT not_now`;
	}
}
const times = <T>(n: number, one: (i: number) => Promise<T>) =>
	Promise.all(Array.from({ length: n }, (_, i) => one(i)));
/** `n` requests, no more at once than strangers have places. */
async function many(n: number, ask: (i: number) => Promise<Response>) {
	const statuses = new Set<number>();
	for (let i = 0; i < n; i += 10)
		for (const answer of await times(Math.min(10, n - i), (k) => ask(i + k)))
			statuses.add(answer.status);
	return [...statuses];
}

await check(async () => {
	await createRuntimeRole();
	await scenario("sessions-from-before-get-no-row", async () => {
		await migrateTo("catalog");
		await owner`
			INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt")
			VALUES ('early', 'Early', 'early@identity.invalid', true, now(), now())`;
		await owner`
			INSERT INTO session(id, token, "userId", "expiresAt", "updatedAt")
			VALUES ('s-early', 'token-of-a-session-from-before', 'early', now() + interval '1 hour', now())`;
		await migrate();
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind='signin.ok'`,
			),
			0,
		);
		assert.equal(
			await rows(owner`SELECT count(*)::int AS n FROM session`),
			1,
			"and it goes on",
		);
	});

	const { bootstrap } = await seed();
	const { gateway, gatewayToken, consoleApp } = await withGateway();
	const oauth_query = (await authorize(gateway, "")).target.search.slice(1);
	const { password: hasher } = await bootstrap.auth.$context;
	const hash = await hasher.hash(rootPassword);
	const mail = (id: string) => `${id}@identity.invalid`;
	/** Somebody who can sign in, with a window of tries of their own. */
	const person = async (id: string) => {
		await create(bootstrap, "user", {
			id,
			name: `Person ${id}`,
			email: mail(id),
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await owner`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt")
			VALUES (${`a-${id}`}, ${id}, 'credential', ${id}, ${hash}, now())`;
	};
	const enter = (email: string, password = rootPassword) =>
		signIn({ email, password, oauth_query });
	const sessionsOf = (id: string) =>
		rows(owner`SELECT count(*)::int AS n FROM session WHERE "userId"=${id}`);
	const signIns = (id: string) =>
		owner`SELECT actor, subject, detail FROM auth_audit WHERE kind='signin.ok' AND subject=${`user:${id}`} ORDER BY id`;

	await scenario("every-session-has-its-row", async () => {
		// Made by Better Auth itself, not by a route of ours.
		const from = await newest();
		await cookie("bob");
		const [session] = await owner`
			SELECT id, token, floor(extract(epoch FROM "expiresAt"))::int AS ends FROM session WHERE "userId"='bob'`;
		assert.deepEqual(await after(from), [
			{
				actor: "user:bob",
				kind: "signin.ok",
				subject: "user:bob",
				detail: { session: session.id, expires_at: session.ends },
			},
		]);
		await person("ina");
		await expect(await enter(mail("ina")), 303);
		assert.equal((await signIns("ina")).length, 1);
		// Last, whatever comes after the session in its transaction.
		await owner.begin(async (tx) => {
			await tx`
				INSERT INTO session(id, token, "userId", "expiresAt", "updatedAt")
				VALUES ('s-more', 'token-of-a-session-with-more-to-do', 'ina', now() + interval '1 hour', now())`;
			await tx`UPDATE "user" SET "updatedAt"=now() WHERE id='ina'`;
		});
		assert.equal((await signIns("ina")).length, 2);
		assert.deepEqual(await auditFaults(), []);
	});

	await scenario("who-is-banned-has-no-sign-in", async () => {
		await person("ben");
		await owner`UPDATE "user" SET banned=true WHERE id='ben'`;
		assert.equal(await why(await enter(mail("ben")), 403), "sign_in_refused");
		assert.equal(await sessionsOf("ben"), 0);
		assert.equal((await signIns("ben")).length, 0);
	});

	await scenario("no-row-no-session-and-no-cookie", async () => {
		await person("noa");
		const nothing = async () => {
			const got = await enter(mail("noa"));
			assert.equal(await why(got, 503), "unavailable");
			assert.deepEqual(got.headers.getSetCookie(), []);
			assert.equal(await sessionsOf("noa"), 0);
		};
		await unwritable("kind='signin.ok'", nothing);
		// Nor when somebody holds the newest number too long.
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM auth_audit_head FOR UPDATE`;
			await nothing();
		});
		await expect(await enter(mail("noa")), 303);
		assert.equal((await signIns("noa")).length, 1);
	});

	await scenario("no-start-without-the-trigger-as-it-was-made", async () => {
		const step = steps.find(({ id }) => id === "audit-sign-ins")?.sql ?? "";
		const drop = "DROP FUNCTION session_signed_in() CASCADE;";
		// As a migration leaves it.
		const rights = "REVOKE EXECUTE ON FUNCTION session_signed_in() FROM PUBLIC";
		const trigger = "TRIGGER session_signed_in";
		for (const broken of [
			`DROP ${trigger} ON session`,
			`ALTER TABLE session DISABLE ${trigger}`,
			`ALTER TABLE session ENABLE ${trigger}`,
			`ALTER TABLE session ENABLE REPLICA ${trigger}`,
			drop + step.replace("DEFERRABLE INITIALLY DEFERRED", ""),
			drop + step.replace("INITIALLY DEFERRED", ""),
			drop + step.replace("AFTER INSERT", "AFTER UPDATE"),
			drop + step.replace("FOR EACH ROW", `FOR EACH ROW WHEN (NEW.id <> 'x')`),
			drop + step.replace("'signin.ok'", "'signin.no'"),
			drop + step.replace("SET search_path = pg_catalog", ""),
			drop +
				step.replace("LANGUAGE plpgsql", "LANGUAGE plpgsql SECURITY DEFINER"),
		]) {
			await owner.unsafe(broken);
			if (broken.startsWith(drop)) await owner.unsafe(rights);
			await assert.rejects(
				build(),
				broken.includes("WHEN") ? /foreign_objects/ : /sign-in privileges/,
				broken,
			);
			await owner.unsafe(
				`DROP FUNCTION session_signed_in() CASCADE; ${step}; ${rights}`,
			);
		}
		await (await build()).dispose();
	});

	await scenario("a-strangers-refusals-are-counted-and-add-up", async () => {
		const from = await fresh();
		const began = Date.now();
		// No Origin: the cheapest way to be refused.
		const ask = () => call("POST", "/v1/apps");
		assert.deepEqual(await many(500, ask), [403]);
		assert.deepEqual(await after(from), [
			{
				actor: "anonymous",
				kind: "manage.deny",
				subject: "/v1/apps",
				detail: { reason: "origin_denied" },
			},
		]);
		await live().refusals.sweep();
		assert.equal(
			(await after(from)).length,
			1,
			"not before the minute is over",
		);
		await minuteLater();
		const [, count, ...more] = await after(from);
		assert.deepEqual(more, []);
		const since = Date.parse(String(count.detail.since));
		assert.ok(since >= began && since <= Date.now());
		assert.deepEqual(count, {
			actor: "anonymous",
			kind: "manage.deny",
			subject: "/v1/apps",
			detail: {
				reason: "origin_denied",
				repeated: 499,
				since: new Date(since).toISOString(),
			},
		});
		await expect(await ask(), 403);
		assert.equal(
			(await after(from)).length,
			3,
			"and the next is written again",
		);
		await minuteLater();
		assert.equal((await after(from)).length, 3, "one alone needs no count");
	});

	await scenario("a-stranger-who-varies-writes-no-more", async () => {
		const from = await fresh();
		const hex = (i: number) => i.toString(16).padStart(32, "0");
		const nobody = (i: number) => ({
			authorization: `Basic ${Buffer.from(`client-${i}:made-up-secret-${i}`).toString("base64")}`,
		});
		const statuses = await many(500, (i) =>
			i % 2
				? call("GET", `/v1/orgs/org-${i}/agents/agent_${hex(i)}`)
				: call("POST", "/api/auth/oauth2/token", {
						headers: { ...FORM, ...(i % 4 ? {} : nobody(i)) },
						body: form({
							grant_type: "client_credentials",
							client_id: `client-${i}`,
							client_secret: `made-up-secret-${i}`,
						}),
					}),
		);
		assert.ok(statuses.every((status) => [400, 401].includes(status)));
		await minuteLater();
		const kept = await after(from);
		assert.ok(kept.length <= 6, `${kept.length} rows`);
		assert.equal(
			kept.reduce((n, { detail }) => n + Number(detail.repeated ?? 1), 0),
			500,
		);
		const [first, count] = kept.filter(({ kind }) => kind === "manage.deny");
		assert.match(first.subject, /^agent:agent_[0-9a-f]{32}$/);
		assert.equal(count.subject, "anonymous", "it stands for many");
		for (const { subject } of kept.filter(({ kind }) => kind === "token.deny"))
			assert.equal(subject, "client:unknown");
		assert.doesNotMatch(JSON.stringify(kept), /made-up|client-|org-/);
	});
	await scenario("a-strangers-count-names-no-one-org", async () => {
		const from = await fresh();
		for (const org of ["acme", "platform-org", "acme"])
			await expect(await call("GET", `/v1/orgs/${org}/members`), 401);
		await minuteLater();
		assert.deepEqual(
			(await after(from)).map(({ detail }) => [
				detail.asked_org,
				detail.repeated,
			]),
			[
				["acme", undefined],
				[undefined, 2],
			],
		);
	});

	await scenario("the-minute-goes-by-itself", async () => {
		const from = await fresh();
		for (let i = 0; i < 3; i++)
			await expect(await call("POST", "/v1/apps"), 403);
		const now = performance.now.bind(performance);
		// The clock alone, as the issuer reads it.
		performance.now = () => now() + 61_000;
		try {
			for (let i = 0; i < 60 && (await after(from)).length < 2; i++)
				await Bun.sleep(50);
		} finally {
			performance.now = now;
		}
		assert.deepEqual(
			(await after(from)).map(({ detail }) => detail.repeated),
			[undefined, 2],
		);
	});

	await scenario("each-person-and-each-reason-has-its-own", async () => {
		const [alice, bob] = [await cookie("alice"), await cookie("bob")];
		const from = await fresh();
		for (const session of [alice, bob, alice, bob])
			await expect(await provision({}, as({ cookie: session })), 403);
		await expect(
			await call("GET", "/v1/orgs/platform-org/members", {
				headers: { cookie: alice },
			}),
			403,
		);
		assert.deepEqual(
			(await after(from)).map(({ actor, detail }) => [actor, detail.reason]),
			[
				["user:alice", "platform_owner_required"],
				["user:bob", "platform_owner_required"],
				["user:alice", "org_admin_required"],
			],
		);
		// Of one app, about itself.
		const at = await newest();
		const { audience: resource } = gateway;
		for (const [grant_type, target] of [
			["client_credentials", "https://nobody.test"],
			["no_such_grant", resource],
			["client_credentials", "https://nobody.test"],
		])
			await token(gateway, { grant_type, resource: target }, 400);
		assert.deepEqual(
			(await after(at)).map(({ detail }) => detail.reason),
			["invalid_target", "unsupported_grant_type"],
		);
	});

	await scenario("whoever-names-hundreds-of-ids-gets-a-share", async () => {
		const [alice, bob] = [await cookie("alice"), await cookie("bob")];
		const from = await fresh();
		const names = (session: string, i: number) =>
			call("GET", `/v1/orgs/org-${i}/members`, {
				headers: { cookie: session },
			});
		for (let i = 0; i < 240; i += 4)
			for (const answer of await times(4, (k) => names(bob, i + k)))
				await expect(answer, 403);
		await expect(await names(alice, 1), 403);
		const first = await after(from);
		assert.equal(first.length, 102, "his 100, one for the rest, and hers");
		assert.deepEqual(
			[first[101].actor, first[101].subject],
			["user:alice", "/v1/orgs/:org/members"],
		);
		await minuteLater();
		const [count, ...more] = (await after(from)).slice(102);
		assert.deepEqual(more, []);
		const { since: _, ...detail } = count.detail;
		assert.deepEqual(
			[count.actor, detail],
			["user:bob", { reason: "org_admin_required", repeated: 139 }],
		);
	});

	/** Fills the memory of `book`: as many as it takes. */
	const fill = async (book: ReturnType<typeof refusals>) => {
		for (let i = 0; i < 1000; i++)
			await book.record({
				...told(Math.floor(i / 100)),
				subject: `org:o-${i}`,
			});
	};
	const told = (app: number): Refusal => ({
		actor: `client:app-${app}`,
		kind: "decision.deny",
		subject: "platform",
		reason: "not_a_member",
		at: "/v1/decisions/authorization",
	});

	await scenario(
		"a-thousand-are-remembered-and-the-rest-by-who-and-what",
		async () => {
			const book = refusals(runtimeSql);
			const from = await newest();
			await fill(book);
			assert.equal((await after(from)).length, 1000);
			for (let i = 0; i < 20; i++)
				await book.record({
					...told(99),
					subject: `org:p-${i}`,
					reason: i % 2 ? "not_a_member" : "user_banned",
				});
			// One that is remembered is still told apart.
			await book.record({ ...told(0), subject: "org:o-0" });
			assert.equal((await after(from)).length, 1001);
			await book.close();
			const counts = (await after(from)).slice(1001);
			assert.deepEqual(
				counts.map(({ actor, subject, detail }) => [
					actor,
					subject,
					detail.reason,
					detail.repeated,
				]),
				[
					["client:app-0", "org:o-0", "not_a_member", 1],
					["client:app-99", "anonymous", "various", 19],
				],
			);
		},
		30_000,
	);

	await scenario(
		"what-stands-for-all-does-so-until-its-minute-is-over",
		async () => {
			const book = refusals(runtimeSql);
			const from = await newest();
			const names = (i: number) =>
				book.record({ ...told(0), subject: `org:o-${i}` });
			for (let i = 0; i < 100; i++) await names(i);
			await Bun.sleep(1000);
			await names(100);
			// The hundred are over, and that is not.
			await book.sweep(performance.now() + 59_500);
			await names(100);
			await names(101);
			assert.equal((await after(from)).length, 101);
			await book.close();
			const [count, ...more] = (await after(from)).slice(101);
			assert.deepEqual([count.detail.repeated, more], [2, []]);
		},
	);

	await scenario("a-try-does-not-fail-with-the-first-one", async () => {
		// With the issuer's own limits.
		const book = live().refusals;
		const from = await fresh();
		const attempt = (tag: string) =>
			book.record({
				actor: "anonymous",
				kind: "signin.deny",
				subject: `email:${tag.repeat(32)}`,
				reason: "invalid_credentials",
				at: "/v1/sign-in",
				tried: true,
			});
		const both: Promise<unknown>[] = [];
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM auth_audit_head FOR UPDATE`;
			// It waits for two seconds at most, and the second has waited for one.
			for (const tag of ["a", "b"]) {
				both.push(attempt(tag).then(() => "written", String));
				await Bun.sleep(1200);
			}
		});
		const [first, second] = await Promise.all(both);
		assert.match(String(first), /audit_unavailable/);
		assert.equal(second, "written");
		await attempt("c");
		await minuteLater();
		assert.deepEqual(
			(await after(from)).map(({ subject, detail }) => [
				subject,
				detail.repeated,
			]),
			[
				[`email:${"b".repeat(32)}`, undefined],
				["anonymous", 1],
			],
		);
	});

	await scenario("what-could-not-be-written-takes-no-place", async () => {
		const book = refusals(runtimeSql);
		const from = await newest();
		const names = (i: number) =>
			book.record({ ...told(0), subject: `org:o-${i}` });
		await unwritable("true", async () => {
			for (let i = 0; i < 100; i++) await assert.rejects(names(i));
		});
		for (const i of [100, 101]) await names(i);
		await book.close();
		assert.deepEqual(
			(await after(from)).map(({ detail }) => detail.repeated),
			[undefined, undefined],
			"each has its own",
		);
	});

	await scenario("whoever-is-written-first-begins-the-minute", async () => {
		const book = live().refusals;
		const attempt = (tag: string, tried = true) =>
			book.record({
				actor: "anonymous",
				kind: "signin.deny",
				subject: `email:${tag.repeat(32)}`,
				reason: "invalid_credentials",
				at: "/v1/sign-in",
				tried,
			});
		const [a, b] = ["a", "b"].map((tag) => `email:${tag.repeat(32)}`);
		const kept = async (from: number) =>
			(await after(from)).map(({ subject, detail }) => [
				subject,
				detail.repeated,
			]);
		// It waits before the newest number is taken, so the others pass it by.
		await owner.unsafe(`
			CREATE FUNCTION a_wait() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN PERFORM pg_advisory_xact_lock(650); RETURN NEW; END $$;
			CREATE TRIGGER a_wait BEFORE INSERT ON auth_audit FOR EACH ROW
				WHEN (NEW.subject = '${a}') EXECUTE FUNCTION a_wait()`);
		try {
			// The one that asked first fails: nothing of it is left.
			let from = await fresh();
			await owner.begin(async (tx) => {
				await tx`SELECT pg_advisory_xact_lock(650)`;
				const first = attempt("a").then(() => "written", String);
				assert.equal(await lockWaiters(1), 1);
				for (let i = 0; i < 3; i++) await attempt("b");
				assert.match(await first, /audit_unavailable/);
			});
			await attempt("b");
			await book.sweep(performance.now() + 61_000);
			assert.deepEqual(await kept(from), [
				[b, undefined],
				[b, 3],
			]);

			// It is written late: a row, and the minute is the one that had begun.
			from = await fresh();
			let late: Promise<void> | undefined;
			let begun = 0;
			await owner.begin(async (tx) => {
				await tx`SELECT pg_advisory_xact_lock(650)`;
				late = attempt("a", false);
				assert.equal(await lockWaiters(1), 1);
				await attempt("b");
				begun = performance.now();
				await attempt("b");
			});
			await late;
			await book.sweep(begun + 60_000);
			assert.deepEqual(await kept(from), [
				[b, undefined],
				[a, undefined],
				[b, 1],
			]);
		} finally {
			await owner`DROP FUNCTION a_wait() CASCADE`;
		}
	});

	await scenario(
		"a-try-under-way-is-counted-though-the-minute-ends",
		async () => {
			const book = refusals(runtimeSql);
			const from = await newest();
			const attempt = (tag: string) =>
				book.record({
					actor: "anonymous",
					kind: "signin.deny",
					subject: `email:${tag.repeat(32)}`,
					reason: "invalid_credentials",
					at: "/v1/sign-in",
					tried: true,
				});
			await attempt("a");
			let second: Promise<void> | undefined;
			await owner.begin(async (tx) => {
				await tx`SELECT 1 FROM auth_audit_head FOR UPDATE`;
				second = attempt("b");
				assert.equal(await lockWaiters(1), 1);
				await book.sweep(performance.now() + 61_000);
			});
			await second;
			await book.close();
			assert.deepEqual(
				(await after(from)).map(({ detail }) => detail.repeated),
				[undefined, 1],
			);
		},
	);

	const passwords = (from: number) =>
		after(from).then((kept) =>
			kept.map(({ subject, detail }) => [subject, detail.repeated]),
		);
	await scenario(
		"a-wrong-password-is-a-row-for-an-account-and-a-count-without",
		async () => {
			await person("tia");
			let from = await fresh();
			for (let i = 0; i < 10; i++)
				await expect(await enter(mail("tia"), "not the password"), 401);
			await minuteLater();
			assert.deepEqual(
				await passwords(from),
				Array.from({ length: 10 }, () => ["user:tia", undefined]),
			);
			from = await fresh();
			for (let i = 0; i < 10; i++)
				await expect(await enter(mail(`nobody-${i}`)), 401);
			await minuteLater();
			const [[first], ...rest] = await passwords(from);
			assert.match(String(first), /^email:[0-9a-f]{32}$/);
			assert.deepEqual(rest, [["anonymous", 9]]);
		},
		20_000,
	);

	await scenario(
		"the-page-of-an-invitation-records-them-the-same-way",
		async () => {
			await person("ola");
			await aliceRole("admin");
			const headers = as({ cookie: await cookie("alice") });
			const invited = async (email: string) => {
				const { link } = await json(
					await expect(
						await call("POST", "/v1/orgs/acme/invitations", {
							headers,
							body: { email, roles: ["member"] },
						}),
						201,
					),
				);
				return String(new URL(String(link)).searchParams.get("token"));
			};
			const accept = (link: string) =>
				call("POST", "/v1/invitation", {
					headers: { origin, ...FORM },
					body: form({ token: link, password: "not the password" }),
				});
			for (const [email, subject] of [
				[mail("ola"), /^user:ola$/],
				[mail("no-account"), /^email:/],
			] as const) {
				const link = await invited(email);
				const from = await fresh();
				for (let i = 0; i < 3; i++) await expect(await accept(link), 401);
				await minuteLater();
				const kept = await passwords(from);
				for (const [who] of kept) assert.match(String(who), subject);
				assert.deepEqual(
					kept.map(([, repeated]) => repeated),
					email === mail("ola")
						? [undefined, undefined, undefined]
						: [undefined, 2],
				);
			}
			await aliceRole("engineer");
		},
		20_000,
	);

	await scenario(
		"nor-is-it-another-rule-while-the-memory-is-full",
		async () => {
			await person("uma");
			await fresh();
			await fill(live().refusals);
			const from = await newest();
			for (let i = 0; i < 3; i++) {
				await expect(await enter(mail("uma"), "not the password"), 401);
				await expect(await enter(mail(`full-${i}`)), 401);
			}
			const kept = (await passwords(from)).map(([subject]) =>
				String(subject).replace(/^email:.*/, "email"),
			);
			assert.deepEqual(kept, ["user:uma", "email", "user:uma", "user:uma"]);
			await minuteLater();
			assert.deepEqual((await passwords(from)).slice(4), [["anonymous", 2]]);
		},
		30_000,
	);

	await scenario("what-the-token-route-refuses-is-recorded", async () => {
		const ask = (headers: Record<string, string>, body: string) =>
			call("POST", "/api/auth/oauth2/token", {
				headers: { ...FORM, ...headers },
				body,
			});
		const machine = form({
			grant_type: "client_credentials",
			resource: gateway.audience,
		});
		const wrongSecret = basic({ ...gateway, client_secret: "not-its-secret" });
		const known = `client:${gateway.client_id}`;
		const used = await code(gateway, await cookie("alice"));
		await exchange(gateway, used);
		const from = await newest();
		const refused = async (
			what: string,
			headers: Record<string, string>,
			body: string,
			[actor, subject, reason]: [string, string, string],
		) => {
			const at = await fresh();
			const answer = await ask(headers, body);
			assert.ok([400, 401].includes(answer.status), what);
			assert.deepEqual(
				await after(at),
				[{ actor, kind: "token.deny", subject, detail: { reason } }],
				what,
			);
		};
		const right = { authorization: basic(gateway) };
		await refused("a wrong secret", { authorization: wrongSecret }, machine, [
			"anonymous",
			known,
			"invalid_client",
		]);
		await refused(
			"a wrong secret in the form",
			{},
			`${machine}&${form({ client_id: gateway.client_id, client_secret: "not-its-secret" })}`,
			["anonymous", known, "invalid_client"],
		);
		await refused(
			"an unknown client",
			{ authorization: basic({ ...gateway, client_id: "ghost" }) },
			machine,
			["anonymous", "client:unknown", "invalid_client"],
		);
		await refused(
			"a used code",
			right,
			form({
				grant_type: "authorization_code",
				code: used.code,
				code_verifier: used.verifier,
				redirect_uri: callback,
				resource: gateway.audience,
			}),
			[known, known, "invalid_grant"],
		);
		await refused(
			"no app",
			right,
			form({
				grant_type: "client_credentials",
				resource: "https://nobody.test",
			}),
			[known, known, "invalid_target"],
		);
		await refused(
			"an error of another standard",
			{ ...right, dpop: "no-proof" },
			machine,
			[known, known, "other"],
		);
		const kept = JSON.stringify(await after(from));
		for (const value of ["not-its-secret", "ghost", "nobody.test", used.code])
			assert.ok(!kept.includes(value), "nothing that was sent");

		// As Better Auth made it, to the letter.
		const same = async (answer: Response) => [
			answer.status,
			[...answer.headers],
			await answer.text(),
		];
		const request = () =>
			new Request(`${origin}/api/auth/oauth2/token`, {
				method: "POST",
				headers: { ...FORM, authorization: wrongSecret },
				body: machine,
			});
		const theirs = await live().auth.handler(request());
		const [status, headers, body] = await same(await live().handler(request()));
		assert.deepEqual([status, body], [theirs.status, await theirs.text()]);
		const answered = new Headers(headers as [string, string][]);
		for (const [name, value] of theirs.headers)
			if (!["cache-control", "referrer-policy"].includes(name))
				assert.equal(answered.get(name), value, name);
	});

	await scenario("ids-that-sql-wrote-are-recorded-as-they-are", async () => {
		const odd = { ...consoleApp, client_id: "odd.client" };
		const [{ clientSecret: secretHash }] = await owner`
			SELECT "clientSecret" FROM "oauthClient" WHERE "clientId"=${consoleApp.client_id}`;
		await transaction(
			ownerSql,
			replaceClient(ownerSql, "console", consoleApp.client_id, {
				clientId: odd.client_id,
				secretHash,
			}),
		);
		await live().apps.readClientSecrets();
		const theirs = await machine(odd);
		await person("o.dd");
		const session = await cookie("o.dd");
		const seen: unknown[] = [];
		for (const ask of [
			() => decision(theirs, "not a token", "acme"),
			() =>
				call("POST", "/api/auth/oauth2/token", {
					headers: {
						...FORM,
						authorization: basic({ ...odd, client_secret: "x".repeat(20) }),
					},
					body: form({ grant_type: "client_credentials" }),
				}),
			() => provision({}, as({ cookie: session })),
		]) {
			const from = await fresh();
			const { status } = await ask();
			for (const { actor, subject, detail } of await after(from))
				seen.push([status, actor, subject, detail.reason]);
		}
		assert.deepEqual(seen, [
			[
				401,
				"client:odd.client",
				"/v1/decisions/authorization",
				"invalid_token",
			],
			[401, "anonymous", "client:odd.client", "invalid_client"],
			[403, "user:o.dd", "/v1/apps", "platform_owner_required"],
		]);
	});

	await scenario("the-second-waits-for-the-first-to-be-written", async () => {
		const from = await fresh();
		const ask = () => call("POST", "/v1/apps");
		let answered = 0;
		const both: Promise<Response>[] = [];
		await owner.begin(async (tx) => {
			await tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`;
			for (let i = 0; i < 2; i++) {
				const one = ask();
				void one.then(() => answered++);
				both.push(one);
				assert.equal(await lockWaiters(1), 1);
				// Nor is it forgotten while it takes this long.
				await minuteLater();
			}
			await Bun.sleep(50);
			assert.equal(answered, 0, "neither is answered before it is there");
		});
		for (const answer of await Promise.all(both)) await expect(answer, 403);
		await minuteLater();
		assert.deepEqual(
			(await after(from)).map(({ detail }) => detail.repeated),
			[undefined, 1],
		);
	});

	await scenario("what-is-not-written-is-not-answered", async () => {
		const from = await fresh();
		const bearer = await userToken(gateway, await cookie("bob"));
		const all = [
			() => call("POST", "/v1/apps"),
			() => decision(gatewayToken, bearer, "acme"),
			() =>
				call("POST", "/api/auth/oauth2/token", {
					headers: {
						...FORM,
						authorization: basic({ ...gateway, client_secret: "x".repeat(20) }),
					},
					body: form({ grant_type: "client_credentials" }),
				}),
			() => enter(mail("nobody-at-all")),
		];
		await unwritable("kind LIKE '%.deny'", async () => {
			for (const ask of all) {
				// Two at once share one failure, and the next tries again.
				for (const answer of await times(2, ask))
					assert.equal(await why(answer, 503), "audit_unavailable");
				assert.equal(await why(await ask(), 503), "audit_unavailable");
			}
		});
		const denied = async () =>
			(await after(from)).filter(({ kind }) => kind.endsWith(".deny"));
		assert.deepEqual(await denied(), []);
		for (const ask of all) await expect(await ask(), (await ask()).status);
		await minuteLater();
		assert.deepEqual(
			(await denied()).map(({ detail }) => detail.repeated),
			[undefined, undefined, undefined, undefined, 1, 1, 1, 1],
			"and none from before counts",
		);
		// A second one without an account does the work of one with an account, so
		// it fails as that does.
		const at = await newest();
		await expect(await enter(mail("nobody-again")), 401);
		await unwritable("kind LIKE '%.deny'", async () => {
			await expect(await enter(mail("nobody-once-more")), 503);
		});
		await minuteLater();
		assert.equal((await after(at)).length, 1, "nor is that one counted");
	});

	await scenario("no-page-no-row-and-no-count", async () => {
		const from = await fresh();
		// The sign-in page asks for the settings.
		const pageless = async (email: string) => {
			await owner`ALTER TABLE auth_settings RENAME TO not_now`;
			try {
				await expect(await enter(mail(email)), 503);
			} finally {
				await owner`ALTER TABLE not_now RENAME TO auth_settings`;
			}
		};
		await pageless("nobody-first");
		assert.deepEqual(await after(from), []);
		await expect(await enter(mail("nobody-second")), 401);
		await pageless("nobody-third");
		await minuteLater();
		assert.equal((await after(from)).length, 1);
	});

	await scenario("a-count-that-fails-goes-on", async () => {
		const from = await fresh();
		const ask = () => call("POST", "/v1/apps");
		for (let i = 0; i < 3; i++) await expect(await ask(), 403);
		await unwritable("detail ? 'repeated'", async () => {
			await minuteLater();
			await expect(await ask(), 403);
		});
		assert.equal((await after(from)).length, 1);
		// Not at once: a minute after it failed.
		await minuteLater();
		assert.equal((await after(from)).length, 1);
		await live().refusals.sweep(performance.now() + 130_000);
		assert.deepEqual(
			(await after(from)).map(({ detail }) => detail.repeated),
			[undefined, 3],
		);
	});

	await scenario(
		"what-comes-while-a-count-is-written-is-in-the-next",
		async () => {
			const from = await fresh();
			const ask = () => call("POST", "/v1/apps");
			for (let i = 0; i < 2; i++) await expect(await ask(), 403);
			let came = 0;
			let writing: Promise<void> | undefined;
			await owner.begin(async (tx) => {
				await tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`;
				writing = minuteLater();
				assert.equal(await lockWaiters(1), 1);
				came = Date.now();
				await expect(await ask(), 403);
				await Bun.sleep(50);
			});
			await writing;
			await live().refusals.sweep(performance.now() + 130_000);
			const [, first, second] = (await after(from)).map(({ detail }) => detail);
			assert.deepEqual([first.repeated, second.repeated], [1, 1]);
			assert.ok(
				Date.parse(String(second.since)) <= came,
				"since before it came",
			);
		},
	);

	await scenario(
		"whose-log-a-count-is-in-is-decided-when-it-is-written",
		async () => {
			const alice = await cookie("alice");
			const from = await fresh();
			const ask = () =>
				call("GET", "/v1/orgs/acme/members", { headers: { cookie: alice } });
			for (let i = 0; i < 3; i++) await expect(await ask(), 403);
			const [{ member }] =
				await owner`SELECT to_jsonb(m)::text AS member FROM member m WHERE "userId"='alice'`;
			await owner`DELETE FROM member WHERE "userId"='alice'`;
			await minuteLater();
			await owner`INSERT INTO member SELECT * FROM jsonb_populate_record(null::member, ${member}::text::jsonb)`;
			assert.deepEqual(
				(await after(from)).map(({ detail }) => [detail.org, detail.asked_org]),
				[
					["acme", undefined],
					[undefined, "acme"],
				],
			);
		},
	);

	await scenario(
		"stopping-writes-the-counts-and-does-not-wait-for-ever",
		async () => {
			const from = await fresh();
			const ask = (app: Awaited<ReturnType<typeof build>>, path = "/v1/apps") =>
				app.handler(new Request(`${origin}${path}`, { method: "POST" }));
			const app = await build();
			for (let i = 0; i < 5; i++) await expect(await ask(app), 403);
			// Both signals may come.
			await Promise.all([app.dispose(), app.dispose()]);
			assert.deepEqual(
				(await after(from)).map(({ detail }) => detail.repeated),
				[undefined, 4],
			);
			// Six counts, each of which would wait two seconds.
			const stuck = await build();
			for (const path of [
				"apps",
				"orgs",
				"mail/test",
				"sign-in",
				"invitation",
				"orgs/acme/leave",
			])
				for (let i = 0; i < 2; i++)
					await expect(await ask(stuck, `/v1/${path}`), 403);
			const began = Date.now();
			await owner.begin(async (tx) => {
				await tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`;
				await stuck.dispose();
			});
			const took = Date.now() - began;
			assert.ok(took > 4_000 && took < 10_000, `${took} ms`);
		},
		20_000,
	);

	await scenario("sign-ins-and-decisions-do-not-wait-in-a-ring", async () => {
		const ids = ["r1", "r2", "r3"];
		for (const id of ids) await person(id);
		const bearer = await userToken(gateway, await cookie("bob"));
		await fresh();
		// So that the keys are not read again meanwhile: that needs a connection too.
		await decision(gatewayToken, bearer, "org-first");
		// Every connection of both pools wants the newest number at once. Three sign-ins hash
		// at once, so the fourth of Better Auth's is a session made without a password.
		let entered: Promise<Response[]> = Promise.resolve([]);
		let refused: Promise<Response[]> = Promise.resolve([]);
		let other: Promise<string> | undefined;
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM auth_audit_head FOR UPDATE`;
			entered = times(3, (i) => enter(mail(ids[i])));
			other = cookie("bob");
			assert.equal(await lockWaiters(4), 4);
			refused = times(6, (i) => decision(gatewayToken, bearer, `org-${i}`));
			assert.ok((await lockWaiters(5)) >= 5);
		});
		for (const answer of await entered) await expect(answer, 303);
		await other;
		for (const answer of await refused) await expect(answer, 403);
	});
});
