import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import {
	authorize,
	call,
	callback,
	check,
	claims,
	code,
	create,
	decision,
	denials,
	exchange,
	expect,
	failures,
	json,
	live,
	machine,
	minuteLater,
	origin,
	owner,
	pass,
	passwordCookie,
	rootEmail,
	rootPassword,
	rows,
	runtimeDsn,
	scenario,
	secrets,
	signedIn,
	signIn,
	start,
	withGateway,
	withKernel,
} from "./check-harness";
import { secretsOf } from "./secrets";
import { emailTag, setBeforeSettle } from "./sign-in";

/** The statements that the runtime role sends while this runs, without their
 * values, as PostgreSQL itself writes them down. */
async function sent(run: () => Promise<unknown>) {
	const log = "current_setting('data_directory') || '/../log'";
	const size = async () =>
		Number(
			(await owner.unsafe(`SELECT size FROM pg_stat_file(${log})`))[0]?.size,
		);
	await owner`ALTER SYSTEM SET log_statement = 'all'`;
	await owner`ALTER SYSTEM SET log_line_prefix = '%u|'`;
	await owner`SELECT pg_reload_conf()`;
	await Bun.sleep(200);
	const from = await size();
	await run();
	const [{ text }] = await owner.unsafe(
		`SELECT pg_read_file(${log}, ${from}, ${(await size()) - from}) AS text`,
	);
	await owner`ALTER SYSTEM RESET ALL`;
	await owner`SELECT pg_reload_conf()`;
	const { username } = new URL(runtimeDsn);
	return String(text)
		.split(/^(?=\w*\|)/m)
		.filter((entry) => entry.startsWith(`${username}|LOG:`))
		.map((entry) => entry.replace(/\s+/g, " ").trim());
}

await check(async () => {
	const { bootstrap } = await start();
	const { gateway } = await withGateway();

	// The browser signs in with email and password on the issuer's page, and
	// the authorize request resumes: code, PKCE exchange, token with `sid`.
	const rootId = "root";
	const rootSessions = () =>
		rows(
			owner`SELECT count(*)::int AS n FROM session WHERE "userId"=${rootId}`,
		);
	const escaped = (query: string) =>
		`value="${query.replaceAll("&", "&#38;")}"`;
	let oauthQuery = "";
	let verifier = "";
	let signedInCode = "";
	let rootCookie = "";
	let rootSid = "";

	// The browser user: a platform-org member with a password credential,
	// written by the owner role's adapter like the other fixture users.
	{
		const context = await bootstrap.auth.$context;
		await create(bootstrap, "user", {
			id: rootId,
			name: "Root",
			email: rootEmail,
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await create(bootstrap, "member", {
			organizationId: "platform-org",
			userId: rootId,
			role: "member",
			createdAt: new Date(),
		});
		await context.internalAdapter.linkAccount({
			userId: rootId,
			providerId: "credential",
			accountId: rootId,
			password: await context.password.hash(rootPassword),
		});
	}

	await scenario("anonymous-authorize-serves-the-sign-in-page", async () => {
		const start = await authorize(gateway, "");
		assert.equal(start.target.pathname, "/v1/sign-in");
		assert.ok(start.target.searchParams.get("sig"), "signed request");
		assert.equal(start.target.searchParams.get("code"), null);
		oauthQuery = start.target.search.slice(1);
		verifier = start.verifier;
		const page = await call("GET", `/v1/sign-in?${oauthQuery}`);
		await expect(page, 200);
		assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
		// No form-action: the post-submit redirect goes to the App's callback,
		// another origin, which a browser would block under form-action.
		assert.equal(page.headers.get("referrer-policy"), "same-origin");
		const csp = page.headers.get("content-security-policy") ?? "";
		assert.match(csp, /frame-ancestors 'none'/);
		assert.match(csp, /base-uri 'none'/);
		assert.doesNotMatch(csp, /form-action/);
		assert.equal(page.headers.get("cache-control"), "no-store");
		const html = await page.text();
		assert.ok(html.includes('<form method="post" action="/v1/sign-in">'));
		assert.ok(html.includes('type="password"'));
		// The request rides in an escaped attribute, never as markup.
		assert.ok(oauthQuery.includes("&"));
		assert.ok(html.includes(escaped(oauthQuery)), "escaped oauth_query");
		assert.ok(!html.includes('role="alert"'));
		// The page is served only for a request the issuer signed.
		for (const query of [
			"",
			oauthQuery.replace("state=fixture-state", "state=forged"),
		]) {
			const refused = await call("GET", `/v1/sign-in?${query}`);
			await expect(refused, 400);
			assert.equal((await json(refused)).error, "invalid_request");
		}
	});

	await scenario("sign-in-wrong-password-refused-and-audited", async () => {
		for (const [email, password] of [
			[rootEmail.toUpperCase(), "wrong-password-0123"],
			["nobody@identity.invalid", rootPassword],
		] as const) {
			const r = await signIn({ email, password, oauth_query: oauthQuery });
			await expect(r, 401);
			assert.deepEqual(r.headers.getSetCookie(), [], "no cookie");
			const html = await r.text();
			assert.ok(html.includes('role="alert"'), "the page again, with an error");
			assert.ok(html.includes(escaped(oauthQuery)), "the request is kept");
		}
		assert.equal(await rootSessions(), 0, "no session");
		const denied = await owner`
			SELECT subject, detail FROM auth_audit WHERE kind='signin.deny' ORDER BY id`;
		assert.deepEqual(
			denied.map((row) => [row.subject, row.detail?.reason]),
			[
				["user:root", "invalid_credentials"],
				[
					`email:${emailTag(await secrets(), "nobody@identity.invalid")}`,
					"invalid_credentials",
				],
			],
		);
		assert.ok(
			!JSON.stringify(denied).includes("wrong-password"),
			"no password",
		);
	});

	await scenario(
		"sign-in-refuses-origin-missing-or-tampered-query-and-oversize",
		async () => {
			const credentials = { email: rootEmail, password: rootPassword };
			const origins: Record<string, string>[] = [
				{},
				{ origin: "https://foreign.invalid" },
				// What a browser sends under `referrer-policy: no-referrer`.
				{ origin: "null" },
			];
			for (const headers of origins) {
				const r = await signIn(
					{ ...credentials, oauth_query: oauthQuery },
					headers,
				);
				await expect(r, 403);
				assert.equal((await json(r)).error, "origin_denied");
			}
			const missing = await signIn(credentials);
			await expect(missing, 400);
			assert.equal((await json(missing)).error, "oauth_query_required");
			const tampered = await signIn({
				...credentials,
				oauth_query: oauthQuery.replace("state=fixture-state", "state=forged"),
			});
			await expect(tampered, 400);
			assert.equal((await json(tampered)).error, "invalid_request");
			const oversized = await call("POST", "/v1/sign-in", {
				headers: {
					origin,
					"content-type": "application/x-www-form-urlencoded",
				},
				body: `oauth_query=${"a".repeat(17 * 1024)}`,
			});
			await expect(oversized, 413);
			assert.equal(await rootSessions(), 0, "no refusal signs anyone in");
		},
	);

	await scenario(
		"a-wrong-password-says-nothing-about-the-account",
		async () => {
			const attempt = (email: string, password = "wrong-password-0123") =>
				signIn({ email, password, oauth_query: oauthQuery });
			const answer = async (r: Response) => [
				r.status,
				[...r.headers],
				await r.text(),
			];
			assert.deepEqual(
				await answer(await attempt(rootEmail)),
				await answer(await attempt("stranger@identity.invalid")),
			);
			const known = await sent(() => attempt(rootEmail));
			const unknown = await sent(() => attempt("stranger@identity.invalid"));
			assert.ok(known.length > 3, `${known.length} statements`);
			// One more or less would show in the time of the answer.
			assert.equal(known.length, unknown.length);
			// As many, of the same tables; Better Auth's own among them.
			const tables = (statements: string[]) =>
				statements.map((one) => /(?:from|into) "?(\w+)/i.exec(one)?.[1]).sort();
			assert.deepEqual(tables(known), tables(unknown));
			// One tag for one address, however it is typed. Nothing else that comes
			// from the secret is like it.
			for (const typed of [
				"Stranger@Identity.invalid",
				"STRANGER@identity.invalid",
			]) {
				await minuteLater();
				await attempt(typed);
			}
			const tags = (
				await owner`
				SELECT subject FROM auth_audit WHERE kind='signin.deny' AND subject LIKE 'email:%' ORDER BY id DESC LIMIT 2`
			).map((row) => String(row.subject).slice(6));
			assert.equal(new Set(tags).size, 1);
			assert.match(tags[0], /^[0-9a-f]{32}$/);
			const address = "stranger@identity.invalid";
			const inner = await secrets();
			for (const other of [
				inner.hashClientSecret(address),
				createHmac("sha256", inner.signing).update(address).digest("base64url"),
			])
				assert.ok(
					!Buffer.from(other, "base64url").toString("hex").includes(tags[0]),
				);
			assert.notEqual(
				emailTag(
					secretsOf([{ version: 1, value: `${inner.signing}.` }]),
					address,
				),
				tags[0],
			);
			// Nor does one too long to be tried, which no limit holds back.
			const long = "x".repeat(129);
			const asks = async (email: string) => {
				await minuteLater();
				return tables(await sent(() => attempt(email, long)));
			};
			const asked = await asks(rootEmail);
			assert.deepEqual(asked, await asks("stranger@identity.invalid"));
			assert.ok(asked.includes("auth_audit") && !asked.includes("user"));
		},
	);

	await scenario("sign-in-malformed-input-gets-the-page", async () => {
		const refused = () =>
			denials(
				owner`kind='signin.deny' AND detail->>'reason'='invalid_credentials'`,
			);
		const before = await refused();
		// A NUL cannot reach a text column, and an address over 254 bytes is
		// no email: both are recorded as `email:invalid`, never as given.
		const long = `${"a".repeat(60)}@${Array.from({ length: 4 }, () => "b".repeat(60)).join(".")}.invalid`;
		for (const [email, password] of [
			["not-an-email", rootPassword],
			[rootEmail, "x".repeat(129)],
			["nul\u0000@identity.invalid", rootPassword],
			[long, rootPassword],
			// Not an email to the browser's form: never one here either.
			["r@b-.invalid", rootPassword],
			// Nor one Better Auth's own check refuses (no top-level domain).
			["a@localhost", rootPassword],
		] as const) {
			const r = await signIn({ email, password, oauth_query: oauthQuery });
			await expect(r, 401);
			assert.match(r.headers.get("content-type") ?? "", /^text\/html/);
			const html = await r.text();
			assert.ok(html.includes('role="alert"'), "the page, with the alert");
			assert.ok(html.includes(escaped(oauthQuery)), "the request is kept");
		}
		assert.equal(await refused(), before + 6, "each counts");
		const kept = await owner`
			SELECT DISTINCT subject FROM auth_audit WHERE kind='signin.deny' AND subject LIKE 'email:%'`;
		assert.ok(kept.some((row) => row.subject === "email:invalid"));
		for (const { subject } of kept)
			assert.match(subject, /^email:(invalid|[0-9a-f]{32})$/);
		assert.equal(await rootSessions(), 0);
	});

	await scenario(
		"sign-in-rate-limited-per-email-and-concurrency-capped",
		async () => {
			// At most three sign-ins hash a password at once; the rest are 429.
			const burst = await Promise.all(
				Array.from({ length: 8 }, (_, i) =>
					signIn({
						email: `burst-${i}@identity.invalid`,
						password: rootPassword,
						oauth_query: oauthQuery,
					}),
				),
			);
			assert.deepEqual(
				burst.map((r) => r.status).sort(),
				[401, 401, 401, 429, 429, 429, 429, 429],
			);
			for (const r of burst.filter((r) => r.status === 429))
				assert.equal(r.headers.get("retry-after"), "1");
			// Ten attempts per email in the window, counted case-insensitively.
			for (let i = 0; i < 10; i++)
				await expect(
					await signIn({
						email: "flood@identity.invalid",
						password: rootPassword,
						oauth_query: oauthQuery,
					}),
					401,
				);
			const limited = await signIn({
				email: "FLOOD@identity.invalid",
				password: rootPassword,
				oauth_query: oauthQuery,
			});
			await expect(limited, 429);
			assert.equal((await json(limited)).error, "sign_in_rate_limited");
			const retry = Number(limited.headers.get("retry-after"));
			assert.ok(retry > 0 && retry <= 15 * 60, `retry-after ${retry}`);
			// The window is bounded: 10,000 other emails evict the oldest.
			// (Imported here so a missing export fails this case, not the run.)
			const { signInWindow } = await import("./sign-in");
			const hit = signInWindow();
			for (let i = 0; i < 10; i++) assert.equal(hit("victim", 0), 0);
			assert.ok(hit("victim", 0) > 0, "the victim is limited");
			for (let i = 0; i < 10_000; i++) hit(`other-${i}`, 0);
			assert.equal(hit("victim", 0), 0, "evicted, so the map stays bounded");
			// The window slides: an attempt older than 15 minutes is forgotten.
			const slide = signInWindow();
			for (let i = 0; i < 10; i++) slide("k", i * 1000);
			assert.ok(slide("k", 15 * 60 * 1000) > 0);
			assert.equal(slide("k", 15 * 60 * 1000 + 1), 0);
		},
		30_000,
	);

	await scenario("sign-up-stays-closed", async () => {
		const fields = {
			email: "new@identity.invalid",
			password: "new-user-password-0123",
			name: "New",
		};
		await expect(
			await call("POST", "/api/auth/sign-up/email", { body: fields }),
			404,
		);
		// Behind the allowlist, Better Auth itself refuses sign-up too.
		await assert.rejects(
			live().auth.api.signUpEmail({ body: fields, headers: new Headers() }),
			/sign up is not enabled/,
		);
		assert.equal(
			await rows(
				owner`SELECT count(*)::int AS n FROM "user" WHERE email=${fields.email}`,
			),
			0,
		);
	});

	await scenario(
		"sign-in-issues-8h-session-and-resumes-without-consent",
		async () => {
			const r = await signIn({
				email: rootEmail,
				password: rootPassword,
				oauth_query: oauthQuery,
			});
			await expect(r, 303);
			assert.equal(await r.text(), "", "the session token stays in the cookie");
			const next = new URL(r.headers.get("location") ?? "", origin);
			assert.equal(
				`${next.origin}${next.pathname}`,
				callback,
				"no consent page",
			);
			assert.equal(next.searchParams.get("state"), "fixture-state");
			assert.equal(next.searchParams.get("iss"), origin);
			signedInCode = next.searchParams.get("code") ?? "";
			assert.ok(signedInCode, "authorization code");
			const set = r.headers.getSetCookie();
			const session = set.find((c) => c.includes("session_token=")) ?? "";
			for (const attribute of [
				/; HttpOnly/i,
				/; Secure/i,
				/; SameSite=Lax/i,
				/; Path=\//i,
				/; Max-Age=28800/i,
			])
				assert.ok(attribute.test(session), `session cookie ${attribute}`);
			rootCookie = set.map((c) => c.split(";")[0]).join("; ");
			const sessions = await owner`
			SELECT id, "createdAt", "expiresAt" FROM session WHERE "userId"=${rootId}`;
			assert.equal(sessions.length, 1);
			rootSid = String(sessions[0]?.id);
			const lifetime =
				new Date(sessions[0]?.expiresAt).getTime() -
				new Date(sessions[0]?.createdAt).getTime();
			assert.equal(Math.round(lifetime / 1000), 8 * 60 * 60, "8 h session");
		},
	);

	await scenario(
		"signed-in-code-exchanges-for-5-minute-token-with-sid",
		async () => {
			const t = await exchange(gateway, { code: signedInCode, verifier });
			assert.equal(t.refresh_token, undefined);
			const access = await claims(String(t.access_token));
			assert.equal(access.sub, rootId);
			assert.equal(access.sid, rootSid);
			assert.equal(access.azp, gateway.client_id);
			assert.equal((access.exp as number) - (access.iat as number), 300);
			const me = (await json(
				await call("GET", "/api/auth/get-session", {
					headers: { cookie: rootCookie },
				}),
			)) as unknown as { user?: { id: string }; session?: { id: string } };
			assert.equal(me.user?.id, rootId);
			assert.equal(me.session?.id, rootSid);
			const d = await decision(
				await machine(gateway),
				String(t.access_token),
				"platform-org",
			);
			await expect(d, 200);
			const answer = await json(d);
			assert.deepEqual(
				{
					subject: answer.subject,
					org: answer.org,
					permissions: answer.permissions,
				},
				{ subject: rootId, org: "platform-org", permissions: [] },
			);
		},
	);

	await scenario(
		"signed-in-session-pkce-required-and-verifier-bound",
		async () => {
			// The session alone authorizes the next request; no second sign-in.
			const again = await code(gateway, rootCookie);
			const wrong = await exchange(
				gateway,
				{ code: again.code, verifier: randomBytes(32).toString("base64url") },
				400,
			);
			assert.equal(wrong.error, "invalid_grant");
			const url = new URL("/api/auth/oauth2/authorize", origin);
			url.search = new URLSearchParams({
				response_type: "code",
				client_id: gateway.client_id,
				redirect_uri: callback,
				scope: "openid",
				state: "no-pkce",
				resource: gateway.audience,
			}).toString();
			const bare = await call("GET", `${url.pathname}${url.search}`, {
				headers: { cookie: rootCookie },
			});
			await expect(bare, 302);
			const target = new URL(bare.headers.get("location") ?? "", origin);
			assert.equal(target.searchParams.get("error"), "invalid_request");
			assert.equal(target.searchParams.get("code"), null);
		},
	);

	await scenario("banned-user-cannot-sign-in", async () => {
		const before = await rootSessions();
		await owner`UPDATE "user" SET banned=true WHERE id=${rootId}`;
		try {
			const r = await signIn({
				email: rootEmail,
				password: rootPassword,
				oauth_query: oauthQuery,
			});
			await expect(r, 403);
			assert.equal((await json(r)).error, "sign_in_refused");
			assert.equal(await rootSessions(), before, "no new session");
			// An expired ban is lifted by a write to `user`, which the runtime
			// role cannot make: refused like an active ban, and audited.
			await owner`UPDATE "user" SET "banExpires"=${new Date(Date.now() - 60_000)} WHERE id=${rootId}`;
			const expired = await signIn({
				email: rootEmail,
				password: rootPassword,
				oauth_query: oauthQuery,
			});
			await expect(expired, 403);
			assert.equal((await json(expired)).error, "sign_in_refused");
			assert.equal(await rootSessions(), before, "still no new session");
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM auth_audit
					WHERE kind='signin.deny' AND subject='user:root' AND detail->>'reason'='sign_in_refused'`),
				2,
				"both bans are recorded",
			);
		} finally {
			await owner`UPDATE "user" SET banned=false, "banExpires"=NULL WHERE id=${rootId}`;
		}
	});

	const { owner1 } = await withKernel(bootstrap);
	await scenario(
		"the-session-cookie-is-this-host-and-same-origin-only",
		async () => {
			const r = await signIn({
				email: "kim@identity.invalid",
				password: rootPassword,
				oauth_query: (await authorize(gateway, "")).target.search.slice(1),
			});
			const set = r.headers.getSetCookie();
			assert.ok(set.length > 0);
			for (const line of set) {
				assert.match(line, /^__Host-stellarc-auth\./);
				assert.match(line, /; Secure/i);
				assert.match(line, /; Path=\/(;|$)/i);
				assert.doesNotMatch(line, /; Domain=/i);
			}
			// What another host under the same domain could plant is not read.
			for (const prefix of ["__Secure-", ""]) {
				const planted = owner1.replaceAll("__Host-", prefix);
				assert.notEqual(planted, owner1);
				assert.equal(await signedIn(planted), false);
			}
			assert.equal(await signedIn(owner1), true);
			for (const site of ["same-site", "cross-site", "none", ""])
				for (const path of [
					"/v1/apps",
					"/v1/settings",
					"/api/auth/get-session",
				])
					await expect(
						await call("GET", path, {
							headers: { cookie: owner1, "sec-fetch-site": site },
						}),
						403,
					);
		},
	);
	await scenario(
		"a-sign-in-whose-session-is-written-over-a-restore-ends-at-once",
		async () => {
			// The seal is read again after the session was written and before the
			// cookie goes out: a restore in between ends that session as one made on
			// the backup, and is said as 503.
			const [{ sealed_table }] =
				await owner`SELECT sealed_table FROM auth_instance`;
			const sessions = await owner`SELECT count(*)::int AS n FROM session`;
			let once = true;
			setBeforeSettle(async () => {
				if (!once) return;
				once = false;
				await owner`UPDATE auth_instance SET sealed_table = 0`;
			});
			try {
				await assert.rejects(
					passwordCookie(gateway, rootEmail, rootPassword),
					/503/,
				);
				assert.deepEqual(
					await owner`SELECT count(*)::int AS n FROM session`,
					sessions,
				);
				const ended =
					await owner`SELECT detail->>'why' AS why FROM auth_audit WHERE kind = 'session.end'`;
				assert.deepEqual(
					ended.map((row) => row.why),
					["restored"],
				);
			} finally {
				setBeforeSettle(undefined);
				await owner`UPDATE auth_instance SET sealed_table = ${sealed_table}`;
			}
		},
	);
	assert.deepEqual(failures, [], "browser sign-in cases");
	pass("browser-sign-in-bootstrap-and-authorization-code-flow");
});
