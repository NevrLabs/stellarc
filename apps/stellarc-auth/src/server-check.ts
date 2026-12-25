import assert from "node:assert/strict";
import { connect } from "node:net";
import {
	type Area,
	Refused,
	type Route,
	json as reply,
	type Server,
} from "./area";
import { areas } from "./areas";
import {
	build,
	call,
	check,
	claims,
	cookie,
	env,
	expect,
	fixtureKinds,
	grantAlice,
	json,
	live,
	origin,
	owner,
	pass,
	roleName,
	start,
	userToken,
	withGateway,
} from "./check-harness";
import { routeTable } from "./main";

/** An issuer that also has these routes, for as long as `run` takes. */
async function withRoutes(
	routes: (server: Server) => readonly Route[],
	run: (
		ask: (path: string, init?: RequestInit) => Promise<Response>,
	) => Promise<void>,
) {
	const extra = { restore: {}, routes } as Area;
	(areas as Area[]).push(extra);
	try {
		const app = await build();
		try {
			await run((path, init) =>
				app.handler(new Request(`${origin}${path}`, init)),
			);
		} finally {
			await app.dispose();
		}
	} finally {
		(areas as Area[]).splice(areas.indexOf(extra), 1);
	}
}
/** A route that does nothing, for its path. */
const at = (
	path: string,
	more: Partial<Pick<Route, "method" | "files" | "body">> = {},
): Route => ({
	method: "GET",
	path,
	deny: "fixture.deny",
	caller: "public",
	answer: async () => new Response(),
	...more,
});

await check(async () => {
	const { apps } = await start();
	const { gateway, gatewayToken, ownerCookie } = await withGateway();
	await grantAlice(apps);
	const aliceCookie = await cookie("alice");
	const aliceToken = await userToken(gateway, aliceCookie);
	const sid = String((await claims(aliceToken)).sid);

	// Route allowlist, discovery, bounded bodies and security headers.
	const config = await call("GET", "/.well-known/openid-configuration");
	assert.equal(config.status, 200);
	const metadata = await json(config);
	assert.equal(metadata.issuer, origin);
	assert.equal(metadata.jwks_uri, `${origin}/api/auth/jwks`);
	assert.equal(metadata.token_endpoint, `${origin}/api/auth/oauth2/token`);
	assert.deepEqual(
		String(metadata.scopes_supported)
			.split(/[,\s]+/)
			.filter(Boolean)
			.sort(),
		["apps:register", "email", "openid", "profile"],
	);
	assert.equal(metadata.registration_endpoint, undefined);
	assert.equal(
		(await call("GET", "/.well-known/oauth-authorization-server")).status,
		200,
	);
	const jwksResponse = await call("GET", "/api/auth/jwks");
	assert.equal(jwksResponse.status, 200);
	assert.deepEqual(jwksResponse.headers.getSetCookie(), []);
	const health = await call("GET", "/health");
	assert.equal(health.status, 200);
	assert.equal(health.headers.get("cache-control"), "no-store");
	for (const [method, path] of [
		["GET", "/api/auth/token"],
		["GET", "/api/auth/oauth2/token"],
		["POST", "/api/auth/sign-up/email"],
		["POST", "/api/auth/sign-in/email"],
		["POST", "/api/auth/oauth2/register"],
		["POST", "/api/auth/oauth2/create-client"],
		["POST", "/api/auth/oauth2/consent"],
		["POST", "/api/auth/oauth2/introspect"],
		["POST", "/api/auth/organization/create"],
		["GET", "/api/auth/admin/list-users"],
		["POST", "/api/auth/admin/ban-user"],
		["POST", "/api/auth/admin/set-role"],
		["GET", "/v1/apps/gateway/secret"],
		["POST", "/v1/unknown"],
		["GET", "/"],
	] as const) {
		const r = await call(method, path, {
			body: method === "POST" ? "{}" : undefined,
		});
		assert.equal(r.status, 404, `${method} ${path}`);
		assert.equal(r.headers.get("cache-control"), "no-store");
	}
	assert.equal(
		(await live().handler(new Request("http://auth.invalid/health"))).status,
		400,
	);
	// Bodies are bounded at 64 KiB, by the declared length and while reading a
	// body that declares none. Credentials are checked before any body is read.
	const oversized = (init: Record<string, unknown>) =>
		live()
			.handler(
				new Request(`${origin}/v1/apps`, {
					method: "POST",
					...init,
				} as RequestInit),
			)
			.then((r) => r.status);
	const tooBig = {
		origin,
		cookie: ownerCookie,
		"sec-fetch-site": "same-origin",
		"content-type": "application/json",
		"content-length": String(70 * 1024),
	};
	assert.equal(
		await oversized({ headers: tooBig, body: " ".repeat(70 * 1024) }),
		413,
	);
	assert.equal(
		await oversized({
			headers: { ...tooBig, cookie: "" },
			body: " ".repeat(70 * 1024),
		}),
		401,
		"credentials are checked before the body is read",
	);
	let pulled = 0;
	assert.equal(
		await oversized({
			headers: {
				origin,
				cookie: ownerCookie,
				"sec-fetch-site": "same-origin",
				"content-type": "application/json",
			},
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					pulled++;
					controller.enqueue(new Uint8Array(4096));
				},
			}),
			duplex: "half",
		}),
		413,
	);
	assert.ok(pulled <= 20, `an endless body stopped after ${pulled} chunks`);
	// A body that never finishes is cut off at the deadline: not held open,
	// and not accepted on whatever prefix arrived. This one is a complete
	// JSON object whose stream never closes.
	let sent = false;
	const stalledAt = Date.now();
	assert.equal(
		await oversized({
			headers: {
				origin,
				cookie: ownerCookie,
				"sec-fetch-site": "same-origin",
				"content-type": "application/json",
			},
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent) return new Promise<void>(() => {});
					sent = true;
					controller.enqueue(
						new TextEncoder().encode(
							'{"app":"stalled","audience":"https://stalled.test"}',
						),
					);
				},
			}),
			duplex: "half",
		}),
		408,
	);
	const stalledFor = Date.now() - stalledAt;
	assert.ok(stalledFor >= 9_000 && stalledFor < 30_000, `${stalledFor} ms`);
	assert.equal(
		Number(
			(
				await owner`SELECT count(*)::int AS n FROM auth_app WHERE app='stalled'`
			)[0].n,
		),
		0,
	);
	// The token endpoint is bounded too, before Better Auth reads the form.
	const tokenBody = (init: Record<string, unknown>) =>
		live()
			.handler(
				new Request(`${origin}/api/auth/oauth2/token`, {
					method: "POST",
					...init,
				} as RequestInit),
			)
			.then((r) => r.status);
	const form17 = `grant_type=client_credentials&x=${"a".repeat(17 * 1024)}`;
	assert.equal(
		await tokenBody({
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: form17,
		}),
		413,
	);
	let tokenPulled = 0;
	assert.equal(
		await tokenBody({
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					tokenPulled++;
					controller.enqueue(new Uint8Array(4096));
				},
			}),
			duplex: "half",
		}),
		413,
	);
	assert.ok(
		tokenPulled <= 20,
		`an endless token body stopped after ${tokenPulled}`,
	);
	pass("body-bounds-deadline-and-stalled-reader");

	// Admission is bounded: 4 requests in flight of one signed-in browser and 24
	// more in the strangers' places, the rest refused at once, and the places
	// come back when they settle (places-check.ts has the rest).
	const stalledBody = () =>
		new ReadableStream<Uint8Array>({
			pull: () => new Promise<void>(() => {}),
		});
	const flood = Array.from({ length: 70 }, () =>
		live()
			.handler(
				new Request(`${origin}/v1/apps`, {
					method: "POST",
					headers: {
						origin,
						cookie: ownerCookie,
						"sec-fetch-site": "same-origin",
						"content-type": "application/json",
					},
					body: stalledBody(),
					duplex: "half",
				} as RequestInit),
			)
			.then((r) => r.status),
	);
	const answered = await Promise.all(flood);
	assert.equal(answered.filter((status) => status === 429).length, 42);
	assert.equal(answered.filter((status) => status === 408).length, 28);
	assert.equal(
		(await call("GET", "/v1/sign-in")).status,
		400,
		"settled requests release their place",
	);
	pass("admission-cap-refuses-the-rest-then-releases");
	const manifestHeaders = {
		authorization: `Bearer ${gatewayToken}`,
		"if-match": '"2"',
	};
	await expect(
		await call("PUT", "/v1/apps/gateway/manifest", {
			headers: { ...manifestHeaders, "content-type": "text/plain" },
			body: "{not json",
		}),
		415,
	);
	const badJson = await call("PUT", "/v1/apps/gateway/manifest", {
		headers: { ...manifestHeaders, "content-type": "application/json" },
		body: "{not json",
	});
	await expect(badJson, 400);
	assert.equal((await json(badJson)).error, "invalid_json");
	// same-origin, not no-referrer: under no-referrer a browser sends a
	// same-origin form post with `Origin: null`, which the exact check refuses.
	assert.equal(badJson.headers.get("referrer-policy"), "same-origin");
	const session = (await json(
		await call("GET", "/api/auth/get-session", {
			headers: { cookie: aliceCookie },
		}),
	)) as unknown as { user: { id: string }; session: { id: string } };
	assert.equal(session.user?.id, "alice");
	assert.equal(session.session?.id, sid);
	pass("route-allowlist-discovery-bounded-bodies-and-headers");

	// The entry point itself: `bun src/main.ts` listens on loopback only,
	// answers the pinned Host, and stops cleanly on SIGTERM.
	const others = (
		await owner`SELECT pid FROM pg_stat_activity WHERE usename=${roleName}`
	).map((row) => Number(row.pid));
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/main.ts`], {
		env: { ...env, STELLARC_AUTH_PORT: "0" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const kill = setTimeout(() => child.kill(), 30_000);
	try {
		const decoder = new TextDecoder();
		const reader = child.stdout.getReader();
		let said = "";
		while (!/127\.0\.0\.1:\d+/.test(said)) {
			const { value, done } = await reader.read();
			if (done)
				throw new Error(
					`entry point exited early: ${said}${await new Response(child.stderr).text()}`,
				);
			said += decoder.decode(value);
		}
		const port = Number(/127\.0\.0\.1:(\d+)/.exec(said)?.[1]);
		assert.ok(said.includes(`for ${origin}`), said.trim());
		const http = (host: string, path: string) =>
			new Promise<string>((ok, no) => {
				const socket = connect(port, "127.0.0.1", () =>
					socket.write(
						`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
					),
				);
				let text = "";
				socket.on("data", (d) => (text += d.toString()));
				socket.on("end", () => ok(text));
				socket.on("error", no);
			});
		const health = await http("auth.invalid", "/health");
		assert.match(health, /^HTTP\/1\.1 200 /);
		assert.match(health, /"service":"stellarc-auth"/);
		assert.match(health, /cache-control: no-store/i);
		const jwks = await http("auth.invalid", "/api/auth/jwks");
		assert.match(jwks, /^HTTP\/1\.1 200 /);
		assert.match(jwks, /"crv":"Ed25519"/);
		assert.doesNotMatch(jwks, /"d":/, "no private key material");
		assert.match(await http("evil.test", "/health"), /^HTTP\/1\.1 400 /);
		assert.match(await http("auth.invalid", "/v1/unknown"), /^HTTP\/1\.1 404 /);
		// The database closing its idle connections, as in a restart, does not
		// stop the issuer: it opens new ones.
		const closed = await owner`
			SELECT pg_terminate_backend(pid) FROM pg_stat_activity
			WHERE usename=${roleName} AND NOT (pid = ANY(${others}))`;
		assert.ok(closed.length > 0);
		await Bun.sleep(200);
		assert.equal(child.exitCode, null, "still running");
		assert.match(
			await http("auth.invalid", "/api/auth/jwks"),
			/^HTTP\/1\.1 200 /,
		);
		child.kill("SIGTERM");
		assert.equal(
			await child.exited,
			0,
			`exit code; stderr: ${await new Response(child.stderr).text()}`,
		);
	} finally {
		clearTimeout(kill);
		child.kill();
	}
	pass("entry-point-listens-loopback-pins-host-and-stops-clean");

	// Two areas cannot claim one request, whichever comes first: it is found at
	// startup, not by a caller.
	for (const [method, path] of [
		["GET", "/v1/settings"],
		["GET", "/v1/orgs/:org/agents/latest"],
		["PATCH", "/v1/:kind/:app/settings"],
		["POST", "/v1/orgs/mine/:kind"],
	] as const) {
		const claimed: Area = {
			restore: {},
			routes: () => [
				{
					method,
					path,
					deny: "manage.deny",
					caller: "browser",
					answer: async () => new Response(),
				},
			],
		};
		(areas as Area[]).push(claimed);
		try {
			await assert.rejects(build(), /Two routes for/, path);
		} finally {
			(areas as Area[]).pop();
		}
	}
	pass("two-routes-for-one-request-refuse-to-start");

	// What a path is about never says who is calling.
	const claiming: Area = {
		restore: {},
		routes: () => [
			{
				method: "GET",
				path: "/v1/claims",
				deny: "claims.deny",
				about: () => ({
					actor: "owner-user",
					subject: "org:acme",
					org: "acme",
				}),
				caller: "person",
				answer: async () => new Response(),
			},
		],
	} as Area;
	(areas as Area[]).push(claiming);
	fixtureKinds.add("claims.deny").add("fixture.deny");
	try {
		const app = await build();
		const answer = await app.handler(new Request(`${origin}/v1/claims`));
		await app.dispose();
		await expect(answer, 403);
		const [row] = await owner`
			SELECT actor, subject, detail FROM auth_audit WHERE kind='claims.deny'`;
		assert.deepEqual(
			{ ...row },
			{
				actor: "anonymous",
				subject: "org:acme",
				detail: { reason: "cross_site_refused", asked_org: "acme" },
			},
		);
	} finally {
		(areas as Area[]).pop();
	}
	pass("a-route-says-what-a-refusal-is-about-never-who-asked");

	// The same rule for every kind of segment, exact both ways: it neither lets
	// an overlap start nor refuses two routes that share no path.
	const hash = "0123456789abcdef".repeat(4);
	const a = ["a.css", "b.css"];
	for (const [one, two, both, files = a, others = a] of [
		// A literal against each kind.
		["auth.css", "auth.css", true],
		["auth.css", "authxcss", false],
		["Users", "users", false],
		["gateway", ":app", true],
		["Gateway", ":app", false],
		["Users", ":id", true],
		["auth.css", ":id", false],
		["x".repeat(64), ":id", true],
		["x".repeat(65), ":id", false],
		["x".repeat(64), ":app", false],
		["auth.css", ":domain", true],
		["Auth.css", ":domain", false],
		["example", ":domain", false],
		["10.0.0.1", ":domain", false],
		[hash, ":hash", true],
		[hash.toUpperCase(), ":hash", false],
		[hash.slice(1), ":hash", false],
		["b.css", ":file", true],
		["c.css", ":file", false],
		// Each kind against each kind.
		[":id", ":other", true],
		[":id", ":app", true],
		[":id", ":hash", true],
		[":id", ":domain", false],
		[":app", ":app", true],
		[":app", ":hash", false],
		[":app", ":domain", false],
		[":hash", ":hash", true],
		[":hash", ":domain", false],
		[":domain", ":domain", true],
		// A list, by what is on it: its second name counts too.
		[":file", ":file", true, a, ["c.css", "b.css"]],
		[":file", ":file", false, a, ["c.css", "d.css"]],
		[":file", ":domain", true, ["LOGO", "auth.css"]],
		[":file", ":domain", false, ["LOGO", "Auth.css"]],
		[":file", ":id", true, ["auth.css", "logo"]],
		[":file", ":id", false, ["auth.css"]],
		[":file", ":app", true, ["LOGO", "logo"]],
		[":file", ":app", false, ["LOGO"]],
		[":file", ":hash", true, ["logo", hash]],
		[":file", ":hash", false, ["logo"]],
	] as [string, string, boolean, string[]?, string[]?][]) {
		const left = at(`/v1/x/${one}/end`, one === ":file" ? { files } : {});
		const right = at(
			`/v1/x/${two}/end`,
			two === ":file" ? { files: others } : {},
		);
		for (const pair of [
			[left, right],
			[right, left],
		])
			if (both)
				assert.throws(
					() => routeTable(pair),
					/Two routes for GET/,
					`${one} and ${two} share a path`,
				);
			else assert.equal(routeTable(pair).length, 2, `${one} and ${two}`);
	}
	// One segment apart, one longer, or another method: no path fits both.
	routeTable([
		at("/v1/x/:domain/a"),
		at("/v1/x/:domain/b"),
		at("/v1/x/:domain/a/:hash"),
		at("/v1/x/:domain/a", { method: "POST" }),
	]);
	pass("overlap-is-exact-for-every-kind-of-segment");

	// What a route may not say about itself.
	for (const path of [
		"/v1",
		"/v1/",
		"/v2/a",
		"/api/v1/a",
		"/v1/a/",
		"/v1/a//b",
		"/v1/a/../b",
		"/v1/a/./b",
		"/v1/..",
		"/v1/%2e%2e/b",
		"/v1/a%2eb",
		"/v1/a%2fb",
		"/v1/a_b",
		"/v1/a@b",
		"/v1/a.*",
		"/v1/a\n",
		"/v1/:",
		"/v1/:Org",
		"/v1/:org.css",
		"/v1/:id/:id",
		"/v1/:file",
	])
		assert.throws(() => routeTable([at(path)]), /Bad route path/, path);
	for (const [path, files] of [
		["/v1/ui/:file", []],
		["/v1/ui/:file", ["a.css", ".."]],
		["/v1/ui/:file", ["."]],
		["/v1/ui/:file", ["a/b"]],
		["/v1/ui/:file", ["%2e"]],
		["/v1/ui/:file", [""]],
		["/v1/ui/:name", ["a.css"]],
		["/v1/ui/a.css", ["a.css"]],
	] as [string, string[]][])
		assert.throws(
			() => routeTable([at(path, { files })]),
			/Bad route path/,
			`${path} ${files}`,
		);
	for (const body of [0, -1, 1.5, Number.NaN, 1024 * 1024 + 1])
		assert.throws(
			() => routeTable([at("/v1/a", { body })]),
			/Bad body limit/,
			String(body),
		);
	routeTable([at("/v1/a", { body: 1024 * 1024 })]);
	pass("a-route-that-names-a-bad-path-list-or-limit-refuses-to-start");

	// What each kind of value takes, and nothing near it.
	const label = "a".repeat(63);
	const longest = `${label}.${label}.${label}.${"a".repeat(61)}`;
	for (const [path, taken, refused] of [
		["/v1/ui/auth.css", ["auth.css"], ["authxcss", "auth.CSS", "auth.css."]],
		["/v1/ui/:file", a, ["c.css", "axcss", "a.css.", "A.css", "a", ""]],
		[
			"/v1/ui/:domain",
			[
				"acme.com",
				"eu.acme.com",
				"xn--bcher-kva.example",
				"1.example",
				"acme.0xg",
				longest,
			],
			[
				"acme.com.",
				".acme.com",
				"acme..com",
				"Acme.com",
				"acme",
				"localhost",
				"10.0.0.1",
				// A URL parser reads these as IP addresses too.
				"127.0.0.0x1",
				"0x7f.0x1",
				"1.0x",
				"*.acme.com",
				"-acme.com",
				"acme-.com",
				"a_b.com",
				"a@acme.com",
				"acme.com%2f",
				"acme.com\n",
				`${label}a.com`,
				`a${longest}`,
				`${longest}a`,
				"",
			],
		],
		[
			"/v1/ui/:hash",
			[hash],
			[hash.toUpperCase(), hash.slice(1), `${hash}0`, `g${hash.slice(1)}`, ""],
		],
		["/v1/ui/:app", ["gateway"], ["Gateway", "a.b", "a_b", `${label}a`, ""]],
		["/v1/ui/:id", ["Az_-09", `${label}a`], ["a.b", `${label}aa`, "%61", ""]],
	] as [string, string[], string[]][]) {
		const [found] = routeTable([
			at(path, path.endsWith(":file") ? { files: a } : {}),
		]);
		const name = /:([a-z]+)$/.exec(path)?.[1];
		for (const value of taken)
			assert.deepEqual(
				found.match(`/v1/ui/${value}`),
				name ? { [name]: value } : {},
				`${path} takes ${value}`,
			);
		for (const value of refused)
			assert.equal(
				found.match(`/v1/ui/${value}`),
				undefined,
				`${path} refuses ${JSON.stringify(value)}`,
			);
		assert.equal(found.match(`/v1/ui/${taken[0]}/more`), undefined);
	}
	assert.ok(longest.length === 253);
	pass("a-named-value-takes-only-its-own-kind");

	// An escaped slash or dot is no other route's path. (`/../` and `/%2e%2e/`
	// are resolved by the URL parser, before anything here sees them.)
	for (const [method, path] of [
		["GET", "/v1/settings%2f"],
		["GET", "/v1/%73ettings"],
		["PATCH", "/v1/apps%2fgateway/settings"],
	])
		await expect(
			await call(method, path, { headers: { cookie: ownerCookie } }),
			404,
		);

	// Who may call. One browser session, sent to each kind of route: a public
	// one cannot find it, and is the only one that needs no `Origin`.
	const saw = async (server: Server, request: Request) =>
		reply({
			cookie: request.headers.get("cookie"),
			user:
				(await server.issuer.auth.api.getSession({ headers: request.headers }))
					?.user.id ?? null,
			body: request.body !== null,
			length: request.headers.get("content-length"),
		});
	const alice: Record<string, string> = {
		cookie: aliceCookie,
		"sec-fetch-site": "same-origin",
		"content-type": "application/json",
	};
	await withRoutes(
		(server) => [
			...(["GET", "POST"] as const).flatMap((method): Route[] => [
				{
					method,
					path: "/v1/kinds/public",
					deny: "fixture.deny",
					caller: "public",
					answer: async (ask) => {
						assert.ok(!("userId" in ask) && !("client" in ask));
						return saw(server, ask.request);
					},
				},
				{
					method,
					path: "/v1/kinds/browser",
					deny: "fixture.deny",
					caller: "browser",
					answer: async ({ request }) => saw(server, request),
				},
				{
					method,
					path: "/v1/kinds/person",
					deny: "fixture.deny",
					caller: "person",
					answer: async ({ userId }) => reply({ user: userId }),
				},
			]),
			{
				method: "POST",
				path: "/v1/kinds/public/echo",
				deny: "fixture.deny",
				caller: "public",
				answer: async ({ body }) => reply(await body()),
			},
			{
				method: "POST",
				path: "/v1/kinds/public/refuse",
				deny: "fixture.deny",
				caller: "public",
				// @ts-expect-error a public route has no user to ask for
				answer: async ({ userId }) => {
					throw new Refused(403, `user_${userId}`);
				},
			},
		],
		async (ask) => {
			// The control: this session is real, and a browser route sees it.
			const browser = await json(
				await ask("/v1/kinds/browser", { headers: alice }),
			);
			assert.equal(browser.user, "alice");
			assert.ok(String(browser.cookie).includes("session_token="));
			assert.equal(
				(await json(await ask("/v1/kinds/person", { headers: alice }))).user,
				"alice",
			);
			for (const method of ["GET", "POST"])
				for (const from of [undefined, origin, "https://evil.test"]) {
					const answer = await ask("/v1/kinds/public", {
						method,
						headers: {
							...alice,
							...(from ? { origin: from } : {}),
							...(method === "POST" ? { "content-length": "2" } : {}),
						},
						...(method === "POST" ? { body: "{}" } : {}),
					});
					assert.deepEqual(
						await json(await expect(answer, 200)),
						{ cookie: null, user: null, body: false, length: null },
						`${method} from ${from}`,
					);
				}
			assert.deepEqual(
				await json(
					await ask("/v1/kinds/public/echo", {
						method: "POST",
						headers: alice,
						body: '{"read":"by body()"}',
					}),
				),
				{ read: "by body()" },
			);
			for (const kind of ["browser", "person"])
				for (const from of [undefined, "https://evil.test"]) {
					const refused = await ask(`/v1/kinds/${kind}`, {
						method: "POST",
						headers: from ? { ...alice, origin: from } : alice,
						body: "{}",
					});
					assert.equal(
						(await json(await expect(refused, 403))).error,
						"origin_denied",
						kind,
					);
				}
			// Its refusals are recorded, against nobody.
			await expect(
				await ask("/v1/kinds/public/refuse", {
					method: "POST",
					headers: alice,
				}),
				403,
			);
			const [refusal] = await owner`
				SELECT actor, subject, detail->>'reason' AS reason FROM auth_audit
				WHERE kind='fixture.deny' ORDER BY id DESC LIMIT 1`;
			assert.deepEqual(
				{ ...refusal },
				{
					actor: "anonymous",
					subject: "/v1/kinds/public/refuse",
					reason: "user_undefined",
				},
			);
		},
	);
	pass("a-public-route-cannot-see-the-session-and-needs-no-origin");

	// A route's own limit and media types are its own.
	const KIB = 1024;
	const read = (
		path: string,
		more: Partial<Pick<Route, "body" | "types">>,
		how: "body" | "form" = "body",
	): Route => ({
		method: "POST",
		path,
		deny: "fixture.deny",
		caller: "public",
		answer: async (ask) => {
			const value = await ask[how]();
			return reply({ keys: [...Object.keys(value)].length });
		},
		...more,
	});
	const scim = "application/scim+json";
	const formType = "application/x-www-form-urlencoded";
	await withRoutes(
		() => [
			read("/v1/limits/usual", {}),
			read("/v1/limits/usual-form", {}, "form"),
			read("/v1/limits/large", { body: 1024 * KIB, types: [scim] }),
			read("/v1/limits/small", { body: KIB }),
			read(
				"/v1/limits/large-form",
				{ body: 256 * KIB, types: [formType] },
				"form",
			),
		],
		async (ask) => {
			for (const [name, size, type, status] of [
				["usual", 64 * KIB, "application/json", 200],
				["usual", 64 * KIB + 1, "application/json", 413],
				["usual", 2, scim, 415],
				["usual-form", 16 * KIB, formType, 200],
				["usual-form", 16 * KIB + 1, formType, 413],
				["usual-form", 2, "text/plain", 200],
				["large", 1024 * KIB, scim, 200],
				["large", 1024 * KIB, `${scim}; charset=utf-8`, 200],
				["large", 2, `${scim} ; charset=utf-8`, 200],
				["large", 2, "Application/SCIM+JSON", 200],
				["usual", 2, "Application/JSON ; charset=utf-8", 200],
				["large", 1024 * KIB + 1, scim, 413],
				["large", 2, "application/json", 415],
				["large", 2, "", 415],
				["small", KIB, "application/json", 200],
				["small", KIB + 1, "application/json", 413],
				["large-form", 256 * KIB, formType, 200],
				["large-form", 256 * KIB + 1, formType, 413],
				["large-form", 2, "text/plain", 415],
			] as const) {
				const answer = await ask(`/v1/limits/${name}`, {
					method: "POST",
					headers: { "content-type": type },
					body: `{}${" ".repeat(size - 2)}`,
				});
				assert.equal(answer.status, status, `${name} ${size} ${type}`);
			}
		},
	);
	// Every route there is: 65 KiB is too much for it, or it reads none of it.
	const callers: Record<Route["caller"], Record<string, string>> = {
		public: {},
		browser: { origin },
		person: { origin, cookie: ownerCookie, "sec-fetch-site": "same-origin" },
		app: { authorization: `Bearer ${gatewayToken}` },
	};
	const named: Record<string, string> = {
		app: "gateway",
		org: "acme",
		domain: "acme.example",
		hash,
	};
	let tooMuch = 0;
	for (const { method, path, caller, files, body } of areas.flatMap(
		(area) => area.routes?.({} as Server) ?? [],
	)) {
		if (method === "GET" || body !== undefined) continue;
		const to = path.replace(/:([a-z]+)/g, (_, name) =>
			name === "file" ? (files?.[0] ?? "") : (named[name] ?? "x"),
		);
		let left = 65;
		const { status } = await live().handler(
			new Request(`${origin}${to}`, {
				method,
				headers: { "content-type": "application/json", ...callers[caller] },
				body: new ReadableStream<Uint8Array>({
					pull(controller) {
						if (left-- > 0) controller.enqueue(new Uint8Array(KIB).fill(32));
						else controller.close();
					},
				}),
				duplex: "half",
			} as RequestInit),
		);
		if (status === 413) tooMuch++;
		else assert.ok(left >= 63, `${method} ${path} read ${65 - left} KiB`);
	}
	assert.ok(tooMuch >= 12, `${tooMuch} routes refused 65 KiB`);
	pass("a-route-has-its-own-body-limit-and-types-and-no-other-gets-them");
});
