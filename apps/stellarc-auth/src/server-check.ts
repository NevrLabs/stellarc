import assert from "node:assert/strict";
import { connect } from "node:net";
import type { Area } from "./area";
import { areas } from "./areas";
import {
	build,
	call,
	check,
	claims,
	cookie,
	env,
	expect,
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

	// Admission is bounded: 64 requests in flight, the rest refused at
	// once, and the capacity comes back when they settle.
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
	assert.equal(answered.filter((status) => status === 429).length, 6);
	assert.equal(answered.filter((status) => status === 408).length, 64);
	assert.equal(
		(await live().handler(new Request(`${origin}/health`))).status,
		200,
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
				about: () => ({ actor: "owner-user", subject: "claims", org: "acme" }),
				caller: "person",
				answer: async () => new Response(),
			},
		],
	} as Area;
	(areas as Area[]).push(claiming);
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
				subject: "claims",
				detail: { reason: "cross_site_refused", org: "acme" },
			},
		);
	} finally {
		(areas as Area[]).pop();
	}
	pass("a-route-says-what-a-refusal-is-about-never-who-asked");
});
