import assert from "node:assert/strict";
import { connect, type Socket } from "node:net";
import { makeSignature } from "better-auth/crypto";
import {
	type IssuerTokenConfig,
	issuerTokens,
} from "../../../packages/core-auth/src/issuer-tokens";
import { kernelIssuer } from "../../../packages/domain/src/authz";
import { type Area, type Ask, Refused, type Route } from "./area";
import { areas } from "./areas";
import {
	as,
	authorize,
	basic,
	build,
	type Client,
	call,
	callback,
	check,
	code,
	cookie,
	decision,
	denials,
	env,
	expect,
	form,
	grantAlice,
	json,
	live,
	lockWaiters,
	machine,
	origin,
	owner,
	provision,
	relist,
	rootPassword,
	rows,
	scenario,
	secrets,
	signIn,
	start,
	userToken,
	why,
	withGateway,
	withKernel,
	withoutTurns,
} from "./check-harness";
import { places } from "./places";

const FORM = { "content-type": "application/x-www-form-urlencoded" };
const TOKEN = "/api/auth/oauth2/token";
const SIGN_IN = "/v1/sign-in";
type Handler = (request: Request) => Promise<Response>;
type Named = Record<string, string>;
const handler: Handler = (request) => live().handler(request);

/** A request whose body begins and never goes on, until it is told how. */
function stall(
	path: string,
	headers: Named = {},
	{
		via = handler,
		signal,
		method = "POST",
	}: { via?: Handler; signal?: AbortSignal; method?: string } = {},
) {
	let body!: ReadableStreamDefaultController<Uint8Array>;
	const answer = via(
		new Request(`${origin}${path}`, {
			method,
			headers: { ...FORM, origin, ...headers },
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					body = controller;
					controller.enqueue(new TextEncoder().encode("a="));
				},
			}),
			duplex: "half",
			signal,
		} as RequestInit),
	).then((r) => r.status);
	return {
		answer,
		end(how: "finish" | "break" = "finish") {
			try {
				if (how === "finish") body.close();
				else body.error(new Error("connection lost"));
			} catch {
				// Refused already, so nobody reads it.
			}
			return answer;
		},
	};
}
type Stalled = ReturnType<typeof stall>;
const many = (n: number, make: () => Stalled) =>
	Array.from({ length: n }, make);
const end = (stalled: Stalled[], how?: "finish" | "break") =>
	Promise.all(stalled.map((one) => one.end(how)));
/** What has been answered once `n` were, and a moment later. */
async function answered(stalled: Stalled[], n: number) {
	const done: number[] = [];
	for (const { answer } of stalled) void answer.then((s) => done.push(s));
	for (let i = 0; i < 100 && done.length < n; i++) await Bun.sleep(20);
	await Bun.sleep(100);
	return done;
}
/** Exactly one of these fits no more: every place is free, and none twice. */
async function exactly(n: number, make: () => Stalled, name: string) {
	const stalled = many(n + 1, make);
	try {
		assert.deepEqual(await answered(stalled, 1), [429], name);
	} finally {
		await end(stalled);
	}
}
const wrongSecret = (client: Client) =>
	basic({ ...client, client_secret: `${client.client_secret}x` });
const forMachine = ({ audience }: Client) =>
	form({
		grant_type: "client_credentials",
		resource: audience,
		scope: "apps:register",
	});
const askToken = (
	authorization: string,
	body: string,
	via: Handler = handler,
) =>
	via(
		new Request(`${origin}${TOKEN}`, {
			method: "POST",
			headers: { ...FORM, authorization },
			body,
		}),
	);
const get = (path: string, headers: Named = {}, via: Handler = handler) =>
	via(new Request(`${origin}${path}`, { headers }));
/** Without a place, 429; with one, the page's 400 for asking without a signed
 * request. */
const stranger = async (via?: Handler) => (await get(SIGN_IN, {}, via)).status;

/** `bun src/main.ts` as it runs for real: a process of its own, in production,
 * over sockets. */
async function serve(run: (port: number) => Promise<void>) {
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/main.ts`], {
		env: {
			PATH: process.env.PATH,
			...env,
			NODE_ENV: "production",
			STELLARC_AUTH_PORT: "0",
		},
		stdout: "pipe",
		stderr: "inherit",
	});
	try {
		const reader = child.stdout.getReader();
		let said = "";
		let port: string | undefined;
		while (!port) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`entry point exited early: ${said}`);
			said += new TextDecoder().decode(value);
			port = /127\.0\.0\.1:(\d+)/.exec(said)?.[1];
		}
		await run(Number(port));
	} finally {
		child.kill();
		await child.exited;
	}
}
/** Connections that send the head of a form and a little of its body. */
async function halfSent(port: number, n: number, path: string, more: Named) {
	const sockets = await Promise.all(
		Array.from(
			{ length: n },
			() =>
				new Promise<{ socket: Socket; said: () => string }>((ok, no) => {
					let said = "";
					const socket = connect(port, "127.0.0.1", () => {
						const head = Object.entries({
							host: "auth.invalid",
							"content-length": "1000",
							...FORM,
							...more,
						}).map(([name, value]) => `${name}: ${value}`);
						socket.write(
							[`POST ${path} HTTP/1.1`, ...head, "", "grant_type="].join(
								"\r\n",
							),
						);
						ok({ socket, said: () => said });
					});
					socket.on("data", (data) => {
						said += data.toString();
					});
					socket.on("error", no);
				}),
		),
	);
	return {
		refused: () =>
			sockets.filter(({ said }) => said().startsWith("HTTP/1.1 429 ")).length,
		leave() {
			for (const { socket } of sockets) socket.destroy();
		},
	};
}

await check(async () => {
	const { bootstrap } = await start();
	const { gateway, gatewayToken, ownerCookie } = await withGateway();
	await grantAlice();
	const { kernel, appSettings } = await withKernel(bootstrap);
	const alice = await cookie("alice");
	const aliceToken = await userToken(gateway, alice);
	const asGateway = { authorization: basic(gateway) };
	/** Until every client above is known by its secret, and nothing else has
	 * asked for a while: the next wrong secret reads them again. */
	const settled = async () => {
		await Bun.sleep(1100);
		await askToken(wrongSecret(gateway), "");
		await Bun.sleep(1100);
	};
	await settled();

	await scenario("a-place-is-one-record-and-the-shares-are-fixed", async () => {
		const take = places();
		type Who = Parameters<typeof take>;
		const fill = (n: number, ...who: Who) =>
			Array.from({ length: n }, () => {
				const release = take(...who);
				assert.ok(release, `room for ${who}`);
				return release;
			});
		const strangers: Who = ["stranger"];
		const managers: Who = ["stranger", "management"];
		const guests = fill(16, ...managers);
		assert.equal(take(...managers), undefined, "a 17th manager");
		fill(8, ...strangers);
		assert.equal(take(...strangers), undefined, "a 25th stranger");
		for (const release of guests) release();
		const [first] = fill(16, ...strangers);
		assert.equal(take(...strangers), undefined, "24 of strangers alone");
		assert.equal(take(...managers), undefined, "and then nobody else");
		const [one] = fill(32, "app", "one");
		assert.equal(take("app", "one"), undefined, "a 33rd of one client");
		const [two] = fill(12, "app", "two");
		assert.equal(take("app", "two"), undefined, "a 45th of all Apps");
		const [asked] = fill(8, "names", "one");
		assert.equal(take("names", "one"), undefined, "its 9th for names");
		const [others] = fill(4, "names", "two");
		assert.equal(take("names", "two"), undefined, "a 13th for names");
		const [ann] = fill(4, "person", "one");
		assert.equal(take("person", "one"), undefined, "a 5th of one person");
		const [bob] = fill(4, "person", "two");
		assert.equal(take("person", "three"), undefined, "a 9th of all people");
		const everyone: Who[] = [
			strangers,
			["app", "one"],
			["app", "two"],
			["names", "one"],
			["names", "two"],
			["person", "one"],
			["person", "two"],
		];
		for (const [i, release] of [
			first,
			one,
			two,
			asked,
			others,
			ann,
			bob,
		].entries()) {
			release();
			release();
			for (const other of everyone)
				if (other !== everyone[i] && other[0] !== everyone[i][0])
					assert.equal(take(...other), undefined, "nobody else's place");
			fill(1, ...everyone[i]);
			assert.equal(
				take(...everyone[i]),
				undefined,
				"given back twice, free once",
			);
		}
	});

	await scenario(
		"stalled-strangers-stop-sign-ins-and-nothing-an-app-asks",
		async () => {
			// A person's sign-in that has come as far as the App's own part.
			const sent = await code(gateway, alice);
			const visitor = await authorize(gateway, "");
			const stalled = [
				...many(100, () => stall(SIGN_IN)),
				...many(100, () => stall(TOKEN)),
			];
			try {
				const refused = await answered(stalled, 176);
				assert.deepEqual(new Set(refused), new Set([429]));
				assert.equal(refused.length, 176, "24 hold a place");
				const full = await get(SIGN_IN);
				assert.equal(full.headers.get("retry-after"), "1");
				assert.equal(await why(full, 429), "capacity");

				const fresh = await machine(gateway);
				await expect(await decision(fresh, aliceToken, "acme"), 200);
				await expect(
					await askToken(
						asGateway.authorization,
						form({
							grant_type: "authorization_code",
							code: sent.code,
							code_verifier: sent.verifier,
							redirect_uri: callback,
							resource: gateway.audience,
						}),
					),
					200,
				);
				await expect(
					await relist(gatewayToken, "gateway", [
						"gateway:llm:stream",
						"gateway:flood:use",
					]),
					200,
				);
				for (const path of [
					"/health",
					"/api/auth/jwks",
					"/.well-known/openid-configuration",
					"/.well-known/oauth-authorization-server",
				])
					await expect(await get(path), 200);
				// Someone signed in gets a new token, which the Gateway needs every
				// few minutes, and manages; a cookie nobody signed is a stranger's.
				await userToken(gateway, alice);
				// An older browser does not say where a request comes from.
				const old = await get("/api/auth/oauth2/authorize", { cookie: alice });
				assert.notEqual(old.status, 429);
				const settings = (who: string) =>
					get("/v1/settings", { cookie: who, "sec-fetch-site": "same-origin" });
				await expect(await settings(ownerCookie), 200);
				const signed = decodeURIComponent(alice);
				const dot = signed.lastIndexOf(".");
				// Nor is the request that every visitor gets signed, with the same
				// secret, for the sign-in page.
				const { searchParams } = visitor.target;
				const sig = searchParams.get("sig");
				searchParams.delete("sig");
				searchParams.sort();
				assert.equal(
					await makeSignature(`${searchParams}`, (await secrets()).signing),
					sig,
				);
				for (const forged of [
					`${signed.slice(0, signed.indexOf("=") + 1)}${encodeURIComponent(`${searchParams}.${sig}`)}`,
					"",
					`${signed.slice(0, dot)}x${signed.slice(dot)}`,
					`${signed.slice(0, dot)}.${"A".repeat(43)}=`,
					signed.slice(0, dot),
					`${signed.slice(0, signed.indexOf("=") + 1)}%`,
				])
					assert.equal(await why(await settings(forged), 429), "capacity");
				// A picture on another host under the same domain sends the cookie
				// too, and must not take this person's places.
				const picture = await get("/v1/settings", {
					cookie: ownerCookie,
					"sec-fetch-site": "same-site",
					"sec-fetch-mode": "no-cors",
					"sec-fetch-dest": "image",
				});
				assert.equal(await why(picture, 429), "capacity");
				assert.equal(await stranger(), 429, "and it was full all along");
			} finally {
				await end(stalled);
			}
			assert.equal(await stranger(), 400, "sign-ins go on");
		},
	);

	await scenario(
		"one-person-at-their-limit-leaves-room-for-others",
		async () => {
			const strangers = many(24, () => stall(SIGN_IN));
			const saves = (who: string) => () =>
				stall(
					"/v1/settings",
					{
						cookie: who,
						"sec-fetch-site": "same-origin",
						"content-type": "application/json",
					},
					{ method: "PATCH" },
				);
			const [one, two] = [
				await cookie("owner-user"),
				await cookie("owner-user"),
			];
			const busy: Stalled[] = [];
			try {
				assert.deepEqual(await answered(strangers, 0), []);
				// Not for a slow form that is read without asking for a session.
				assert.equal(await stall(SIGN_IN, { cookie: one }).end(), 429);
				await exactly(4, saves(one), "one person");
				busy.push(...many(4, saves(one)));
				assert.deepEqual(await answered(busy, 0), []);
				await userToken(kernel, await cookie("sam"));
				await exactly(4, saves(two), "all people");
			} finally {
				await end([...strangers, ...busy]);
			}
			// With room elsewhere, many tabs are no reason to refuse someone.
			await exactly(20, saves(one), "their own and 16 of the strangers'");
		},
	);

	await scenario(
		"while-managers-wait-for-a-turn-everything-else-goes-on",
		async () => {
			await appSettings("kernel");
			const ask = (path: string, body: unknown) =>
				machine(kernel).then((caller) =>
					call("POST", path, {
						headers: { authorization: `Bearer ${caller}` },
						body,
					}),
				);
			const opened = await ask("/v1/sessions", {
				token: await userToken(kernel, await cookie("sam")),
			});
			const { session } = await json(await expect(opened, 201));
			const second = await cookie("owner-user");
			// Better Auth reads this one, and the count by cookie does not.
			const respelled = `x=1;${ownerCookie}`;
			const ended = await cookie("sam");
			await owner`DELETE FROM session WHERE token = ${decodeURIComponent(ended).split("=")[1].split(".")[0]}`;
			const setting = (seconds: number, by = ownerCookie) =>
				call("PATCH", "/v1/settings", {
					headers: as({ cookie: by }),
					body: { session_seconds: seconds },
				});
			const seconds = async () =>
				(await live().apps.settings()).session_seconds;

			let waiting: Promise<Response>[] = [];
			await withoutTurns(async () => {
				const began = Date.now();
				let answered = 0;
				// All places that management has: 8 of people and 16 of the
				// strangers', however the cookie is written.
				waiting = [
					...Array.from({ length: 20 }, () => ownerCookie),
					...Array.from({ length: 10 }, () => second),
					...Array.from({ length: 10 }, () => respelled),
				].map((by, n) => setting(1000 + n, by));
				for (const one of waiting) void one.then(() => answered++);
				for (let i = 0; i < 50 && answered < 16; i++) await Bun.sleep(10);
				assert.equal(answered, 16, "24 wait");

				await expect(await decision(gatewayToken, aliceToken, "acme"), 200);
				await expect(await ask("/v1/decisions/orgs", { session }), 200);
				// A code, a token for it, and one for an App.
				await userToken(gateway, alice);
				const query = (await authorize(kernel, "")).target.search.slice(1);
				// For a browser that was signed in before, too.
				for (const held of ["", ended]) {
					const page = await get(`${SIGN_IN}?${query}`, { cookie: held });
					await expect(page, 200);
				}
				const again = await authorize(kernel, ended);
				assert.ok(again.target.pathname.startsWith("/v1/sign-in"));
				await expect(
					await signIn({
						email: "kim@identity.invalid",
						password: rootPassword,
						oauth_query: query,
					}),
					303,
				);
				assert.deepEqual(
					await json(
						await expect(await ask("/v1/sessions/end", { session }), 200),
					),
					{ ended: "all" },
				);
				await expect(
					await relist(gatewayToken, "gateway", [
						"gateway:llm:stream",
						"gateway:turn:use",
					]),
					200,
				);
				await (await build()).dispose();
				const took = Date.now() - began;
				assert.ok(took < 1_900, `before any of them had a turn: ${took} ms`);
				assert.equal(answered, 16, "and they still wait");
			});
			const statuses = (await Promise.all(waiting)).map((r) => r.status);
			assert.deepEqual(
				statuses.sort(),
				Array.from({ length: 40 }, (_, n) => (n < 24 ? 200 : 429)),
				"then each has its turn",
			);
			assert.ok((await seconds()) >= 1000);

			// In time or not at all.
			const before = await seconds();
			await withoutTurns(async () => {
				const late = await setting(before + 100);
				assert.equal(late.headers.get("retry-after"), "1");
				assert.equal(await why(late, 429), "capacity");
			});
			await expect(await setting(before + 200, respelled), 200);
			assert.equal(await seconds(), before + 200);
			assert.equal(
				await rows(owner`
					SELECT count(*)::int AS n FROM auth_audit
					WHERE kind='platform.settings' AND detail->>'session_seconds'=${String(before + 100)}`),
				0,
			);
		},
		15_000,
	);

	await scenario(
		"a-wrong-secret-is-a-stranger-and-learns-nothing",
		async () => {
			const unknown = { ...gateway, client_id: "0".repeat(32) };
			const told = async (response: Response) => [
				response.status,
				[...response.headers].sort(),
				await response.text(),
			];
			// The answers of today, but for the word that Better Auth itself puts
			// in them.
			const wrong = await askToken(wrongSecret(gateway), forMachine(gateway));
			assert.equal(await why(wrong.clone(), 401), "invalid_client");
			assert.match(await wrong.text(), /"invalid client_secret"/);
			const nobody = await askToken(basic(unknown), forMachine(gateway));
			assert.equal(await why(nobody.clone(), 401), "invalid_client");
			assert.match(await nobody.text(), /"client not found"/);

			const guesses = many(60, () =>
				stall(TOKEN, { authorization: wrongSecret(gateway) }),
			);
			try {
				assert.equal((await answered(guesses, 36)).length, 36);
				assert.equal(await stranger(), 429, "they hold the strangers' places");
				await expect(
					await askToken(asGateway.authorization, forMachine(gateway)),
					200,
				);
				// Nobody waits for the database to hear it, and with every place
				// taken a wrong secret and an unknown client are the same.
				await Bun.sleep(1100);
				await owner.begin(async (tx) => {
					await tx`LOCK TABLE "oauthClient" IN ACCESS EXCLUSIVE MODE`;
					const answers = await Promise.race([
						Promise.all(
							[wrongSecret(gateway), basic(unknown), "Basic x", ""].map(
								async (authorization) =>
									told(await askToken(authorization, forMachine(gateway))),
							),
						),
						Bun.sleep(1000),
					]);
					assert.ok(answers, "answered without the database");
					assert.equal(answers[0][0], 429);
					for (const answer of answers) assert.deepEqual(answer, answers[0]);
					// Reads that take long do not pile up on the Apps' connections.
					await Bun.sleep(1100);
					await askToken(wrongSecret(gateway), "");
					await Bun.sleep(200);
					assert.equal(await lockWaiters(1), 1, "one read at a time");
				});
			} finally {
				await end(guesses);
			}
		},
	);

	await scenario("one-client-at-its-limit-leaves-room-for-others", async () => {
		const kernelToken = await machine(kernel);
		const names = (bearer: string) => () =>
			stall("/v1/decisions/principals", {
				authorization: `Bearer ${bearer}`,
				"content-type": "application/json",
			});
		const busy = many(32, () => stall(TOKEN, asGateway));
		try {
			assert.deepEqual(await answered(busy, 0), []);
			for (const refused of [
				await askToken(asGateway.authorization, forMachine(gateway)),
				await decision(gatewayToken, aliceToken, "acme"),
			]) {
				assert.equal(refused.headers.get("retry-after"), "1");
				assert.equal(await why(refused, 429), "capacity");
			}
			// Names have places of their own, and the same client can use up those.
			await exactly(8, names(gatewayToken), "one client's names");
			busy.push(...many(8, names(gatewayToken)));
			assert.deepEqual(await answered(busy, 0), []);
			await exactly(4, names(kernelToken), "12 for all names");
			await machine(kernel);
			assert.equal(await stranger(), 400);
			await exactly(
				12,
				() => stall(TOKEN, { authorization: basic(kernel) }),
				"44 for all Apps",
			);
		} finally {
			await end(busy);
		}
		// The other way round.
		const asked = many(8, names(gatewayToken));
		try {
			assert.deepEqual(await answered(asked, 0), []);
			await expect(await decision(gatewayToken, aliceToken, "acme"), 200);
		} finally {
			await end(asked);
		}
	});

	await scenario(
		"a-bad-machine-token-takes-no-apps-place-and-is-always-a-401",
		async () => {
			const refusals = () =>
				denials(
					owner`kind='decision.deny' AND detail->>'reason'='client_credentials_token_required'`,
				);
			const flip = (token: string) =>
				`${token.slice(0, -4)}${token.endsWith("AAAA") ? "BBBB" : "AAAA"}`;
			const bad = [flip(gatewayToken), aliceToken, "x"];
			const before = await refusals();
			for (const bearer of bad)
				assert.equal(
					await why(await decision(bearer, aliceToken, "acme"), 401),
					"client_credentials_token_required",
				);
			assert.equal(await refusals(), before + 3, "each is recorded");
			// While the first refusal waits to be recorded, all of them hold
			// strangers' places, whatever client the token names.
			let forged: Promise<Response>[] = [];
			await owner.begin(async (tx) => {
				await tx`LOCK TABLE auth_audit IN SHARE ROW EXCLUSIVE MODE`;
				forged = Array.from({ length: 40 }, () =>
					decision(bad[0], aliceToken, "acme"),
				);
				assert.equal(await lockWaiters(1), 1);
				// Who gets no place is answered at once. Until then some may not have
				// asked for one yet: their token is looked at first.
				let answered = 0;
				for (const one of forged) void one.then(() => answered++);
				for (let i = 0; i < 100 && answered < 16; i++) await Bun.sleep(10);
				assert.equal(answered, 16);
				assert.equal(await stranger(), 429);
				await expect(
					await askToken(asGateway.authorization, forMachine(gateway)),
					200,
				);
			});
			for (const answer of await Promise.all(forged)) await expect(answer, 401);
			assert.equal(await refusals(), before + 3 + 24, "24 had a place");
			// An App whose token went bad must hear 401 and not 429: that is when
			// it gets a new one.
			const stalled = many(24, () => stall(SIGN_IN));
			try {
				assert.deepEqual(await answered(stalled, 0), []);
				for (const bearer of bad)
					assert.equal(
						await why(await decision(bearer, aliceToken, "acme"), 401),
						"client_credentials_token_required",
					);
				assert.equal(await refusals(), before + 3 + 24, "with no place");
				assert.equal(await stranger(), 429);
			} finally {
				await end(stalled);
			}
		},
	);

	await scenario(
		"a-new-secret-is-known-after-one-try-and-a-disabled-client-is-a-stranger",
		async () => {
			const late = (await json(
				await expect(
					await provision(
						{ app: "late", audience: "https://late.test" },
						as({ cookie: ownerCookie }),
					),
					201,
				),
			)) as Client;
			const tryIt = async () =>
				(await askToken(basic(late), forMachine(late))).status;
			// Twice, because a form may take no more than five seconds.
			const whileFull = async (run: () => Promise<void>) => {
				const stalled = many(24, () => stall(SIGN_IN));
				try {
					await run();
					assert.equal(await stranger(), 429, "and it was full all along");
				} finally {
					await end(stalled);
				}
			};
			await whileFull(async () => {
				await Bun.sleep(1100);
				assert.equal(await tryIt(), 429, "not known yet");
				await Bun.sleep(500);
				assert.equal(await tryIt(), 200);
			});
			await owner`UPDATE "oauthClient" SET disabled=true WHERE "clientId"=${late.client_id}`;
			await whileFull(async () => {
				await Bun.sleep(1100);
				await askToken(wrongSecret(late), "");
				await Bun.sleep(500);
				assert.equal(await tryIt(), 429, "forgotten");
			});
		},
	);

	await scenario(
		"a-place-comes-back-however-the-request-ends",
		async () => {
			const extra = {
				restore: {},
				routes: () =>
					(["browser", "app"] as const).flatMap((caller): Route[] => [
						{
							method: "POST",
							path: `/v1/ends/${caller}/:how`,
							deny: "fixture.deny",
							caller,
							answer: async ({ params }: Ask) => {
								if (params.how === "throws") throw new Error("fixture");
								if (params.how === "refuses") throw new Refused(409, "fixture");
								return new Response();
							},
						},
						{
							method: "POST",
							path: `/v1/ends/${caller}/:how/form`,
							deny: "fixture.deny",
							caller,
							answer: async ({ form }: Ask) => {
								await form();
								return new Response();
							},
						},
					]),
			} satisfies Area & { restore: object };
			(areas as Area[]).push(extra);
			const app = await build().finally(() => (areas as Area[]).pop());
			const via = app.handler;
			try {
				for (const [who, headers, limit] of [
					["browser", {}, 24],
					["app", { authorization: `Bearer ${gatewayToken}` }, 32],
				] as [string, Named, number][]) {
					const at = `/v1/ends/${who}`;
					const slow = (signal?: AbortSignal) =>
						stall(`${at}/x/form`, headers, { via, signal });
					const free = (name: string) =>
						exactly(limit, () => slow(), `${who}: ${name}`);
					await free("at first");
					for (const [how, status] of [
						["answers", 200],
						["refuses", 409],
						["throws", 503],
					] as const) {
						const all = many(limit, () =>
							stall(`${at}/${how}`, headers, { via }),
						);
						assert.deepEqual(new Set(await end(all)), new Set([status]));
						await free(how);
					}
					const finished = many(limit, () => slow());
					assert.deepEqual(new Set(await end(finished)), new Set([200]));
					await free("a body that ends");
					const broken = many(limit, () => slow());
					assert.deepEqual(new Set(await end(broken, "break")), new Set([503]));
					await free("a body that breaks");
					const leaving = new AbortController();
					const left = many(limit, () => slow(leaving.signal));
					await answered(left, 0);
					leaving.abort();
					assert.equal((await answered(left, limit)).length, limit);
					await free("a client that leaves");
					const began = Date.now();
					const late = many(limit, () => slow());
					assert.deepEqual(
						new Set(await Promise.all(late.map(({ answer }) => answer))),
						new Set([408]),
					);
					const took = Date.now() - began;
					assert.ok(took >= 4900 && took < 9000, `a form's time: ${took} ms`);
					await free("the deadline");
				}
				// The token form has the same time, and an unknown path a place.
				const began = Date.now();
				const late = many(24, () => stall(TOKEN, {}, { via }));
				assert.deepEqual(
					new Set(await Promise.all(late.map(({ answer }) => answer))),
					new Set([408]),
				);
				assert.ok(Date.now() - began < 9000);
				await end(many(24, () => stall("/v1/unknown", {}, { via })));
				await end(many(24, () => stall("/unknown", {}, { via })));
				await exactly(24, () => stall(TOKEN, {}, { via }), "the token form");
			} finally {
				await app.dispose();
			}
		},
		60_000,
	);

	await scenario(
		"however-many-ask-for-the-keys-it-is-one-read-and-nobody-is-refused",
		async () => {
			let asked: Promise<Response>[] = [];
			await owner.begin(async (tx) => {
				await tx`LOCK TABLE jwks IN ACCESS EXCLUSIVE MODE`;
				asked = Array.from({ length: 200 }, (_, i) =>
					get(`/api/auth/jwks?${i}`, {
						origin: "https://evil.test",
						"x-forwarded-host": "evil.test",
						authorization: "Basic x",
					}),
				);
				assert.equal(await lockWaiters(1), 1);
				await Bun.sleep(200);
				assert.equal(await lockWaiters(1), 1, "one read");
			});
			const bodies = new Set<string>();
			for (const answer of await Promise.all(asked))
				bodies.add(await (await expect(answer, 200)).text());
			assert.equal(bodies.size, 1);
			const again = await expect(await get("/api/auth/jwks"), 200);
			assert.equal(await again.text(), [...bodies][0]);
			assert.equal(again.headers.get("cache-control"), "no-store");
			const head = await handler(
				new Request(`${origin}/.well-known/openid-configuration`, {
					method: "HEAD",
				}),
			);
			await expect(head, 200);
			// A read that has to wait ends, and the next one is a new one.
			await owner.begin(async (tx) => {
				await tx`LOCK TABLE jwks IN ACCESS EXCLUSIVE MODE`;
				const stuck = await Promise.race([
					get("/api/auth/jwks").then((r) => r.status),
					Bun.sleep(4000),
				]);
				assert.equal(stuck, 500, "ended while the table is locked");
			});
			await expect(await get("/api/auth/jwks"), 200);
		},
	);

	await scenario("authorize-is-a-page-and-nothing-else", async () => {
		const page = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
		const { target } = await authorize(gateway, alice);
		assert.ok(target.searchParams.get("code"), "the control: a sign-in works");
		const url = new URL("/api/auth/oauth2/authorize", origin);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: gateway.client_id,
			redirect_uri: callback,
			scope: "openid",
			state: "fixture-state",
			code_challenge: "a".repeat(43),
			code_challenge_method: "S256",
			resource: gateway.audience,
		}).toString();
		const ask = (headers: Named, who = alice) =>
			get(`${url.pathname}${url.search}`, { cookie: who, ...headers });
		const codes = () =>
			rows(owner`SELECT count(*)::int AS n FROM verification`);
		// From an App's redirect, a link in a mail, a bookmark or restored tab,
		// the page after the password; and browsers that say less.
		const loads = [
			...["cross-site", "same-site", "same-origin", "none"].map((site) => ({
				...page,
				"sec-fetch-site": site,
			})),
			{ ...page, "sec-fetch-user": "?1" },
			{},
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-mode": "navigate" },
			{ "sec-fetch-dest": "document" },
		] as Named[];
		for (const headers of loads) {
			const before = await codes();
			const answer = await expect(await ask(headers), 302);
			const to = new URL(answer.headers.get("location") ?? "", origin);
			assert.equal(`${to.origin}${to.pathname}`, callback);
			assert.ok(to.searchParams.get("code"));
			assert.equal(
				answer.headers.get("content-security-policy"),
				"frame-ancestors 'none'",
			);
			assert.equal(await codes(), before + 1);
			const asked = await expect(await ask(headers, ""), 302);
			assert.equal(
				new URL(asked.headers.get("location") ?? "", origin).pathname,
				SIGN_IN,
			);
		}
		const before = await codes();
		for (const headers of [
			...["iframe", "frame", "object", "embed", "fencedframe"].map((dest) => ({
				...page,
				"sec-fetch-dest": dest,
			})),
			{ "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
			{ "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" },
			{ "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
			{ "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" },
			// Loaded ahead by another page's rules, where nobody sees it.
			{ ...page, "sec-purpose": "prefetch" },
			{ ...page, "sec-purpose": "prefetch;prerender" },
			// Each header counts by itself.
			{ "sec-fetch-dest": "iframe" },
			{ "sec-fetch-dest": "image" },
			{ "sec-fetch-mode": "no-cors" },
			{ ...page, "sec-fetch-mode": "cors" },
		] as Named[])
			for (const site of ["same-site", "cross-site", "same-origin"]) {
				const answer = await ask({ ...headers, "sec-fetch-site": site });
				assert.equal(
					answer.headers.get("content-security-policy"),
					"frame-ancestors 'none'",
				);
				assert.equal(await why(answer, 403), "page_load_required");
				assert.equal(answer.headers.getSetCookie().length, 0);
			}
		assert.equal(await codes(), before, "no code was made");
	});

	await scenario(
		"in-production-a-flood-over-sockets-leaves-the-gateway-and-the-server-working",
		async () => {
			const tokens = await Promise.all(
				Array.from({ length: 12 }, () => userToken(gateway, alice)),
			);
			const sam = await cookie("sam");
			const samTokens = await Promise.all(
				Array.from({ length: 12 }, () => userToken(kernel, sam)),
			);
			await serve(async (port) => {
				/** As an App has it: `fetch`, to the address behind the name. */
				const over = (input: RequestInfo | URL, init?: RequestInit) => {
					const url = new URL(String(input));
					const headers = new Headers(init?.headers);
					headers.set("host", url.host);
					return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
						...init,
						headers,
					});
				};
				const via: Handler = async (request) =>
					over(request.url, {
						method: request.method,
						headers: request.headers,
						body: request.body ? await request.text() : undefined,
						redirect: "manual",
					});
				// Better Auth's own limiter stays off: 20 tokens and 30 authorize
				// requests a minute, for everyone together.
				for (let i = 0; i < 40; i++) {
					await expect(
						await askToken(asGateway.authorization, forMachine(gateway), via),
						200,
					);
					await expect(
						await get(
							"/api/auth/oauth2/authorize?client_id=x",
							{ "x-forwarded-for": "192.0.2.1" },
							via,
						),
						302,
					);
				}

				const [{ id: instance }] = await owner`SELECT id FROM auth_instance`;
				const as = (client: Client, app: string): IssuerTokenConfig => ({
					app,
					origin,
					audience: client.audience,
					clientId: client.client_id,
					clientSecret: client.client_secret,
					instance,
				});
				// The Gateway's own client and the server's, with nothing cached.
				const cold = async (i: number) => {
					const began = performance.now();
					const [one, two] = await Promise.all([
						issuerTokens(as(gateway, "gateway"), over).admit(tokens[i], "acme"),
						kernelIssuer(as(kernel, "kernel"), over).admit(
							samTokens[i],
							"harbor",
						),
					]);
					assert.deepEqual(one.failure, undefined);
					assert.deepEqual(one.permissions, ["llm:stream"]);
					assert.deepEqual(two.failure, undefined);
					assert.deepEqual(two.permissions, ["shape:read"]);
					return performance.now() - began;
				};
				const quiet: number[] = [];
				for (let i = 0; i < 4; i++) quiet.push(await cold(i));

				// A client that is gone gives its place back at once, not after the
				// form's five seconds.
				const gone = await halfSent(port, 30, SIGN_IN, { origin });
				for (let i = 0; i < 100 && gone.refused() < 6; i++) await Bun.sleep(20);
				assert.equal(await stranger(via), 429);
				gone.leave();
				const left = Date.now();
				while ((await stranger(via)) === 429) await Bun.sleep(20);
				const freed = Date.now() - left;
				assert.ok(freed < 2000, `free after ${freed} ms`);

				// 300 forms that never end, and behind them wrong secrets, bad
				// machine tokens and wrong passwords as fast as they are answered.
				const flood = [
					await halfSent(port, 150, SIGN_IN, { origin }),
					await halfSent(port, 150, TOKEN, {
						authorization: wrongSecret(gateway),
					}),
				];
				const refused = () => flood[0].refused() + flood[1].refused();
				for (let i = 0; i < 100 && refused() < 276; i++) await Bun.sleep(20);
				assert.equal(refused(), 276, "24 hold a place");
				assert.equal(await stranger(via), 429);
				let going = true;
				let fast = 0;
				const oauthQuery = (await authorize(gateway, "")).target.search.slice(
					1,
				);
				const hammer = Array.from({ length: 60 }, async (_, i) => {
					while (going) {
						const answer = await [
							() => askToken(wrongSecret(gateway), forMachine(gateway), via),
							() => get("/api/auth/jwks", {}, via),
							() =>
								via(
									new Request(`${origin}/v1/decisions/authorization`, {
										method: "POST",
										headers: { authorization: `Bearer ${aliceToken}` },
										body: "{}",
									}),
								),
							() =>
								via(
									new Request(`${origin}${SIGN_IN}`, {
										method: "POST",
										headers: { ...FORM, origin },
										body: form({
											email: `${i}-${fast}@identity.invalid`,
											password: "wrong",
											oauth_query: oauthQuery,
										}),
									}),
								),
						][i % 4]();
						await answer.arrayBuffer();
						fast++;
					}
				});
				const stalled: number[] = [];
				const under: number[] = [];
				try {
					for (let i = 4; i < 8; i++) stalled.push(await cold(i));
					assert.equal(await stranger(via), 429, "still full");
					for (const { leave } of flood) leave();
					for (let i = 8; i < 12; i++) under.push(await cold(i));
				} finally {
					going = false;
					await Promise.all(hammer);
				}
				assert.equal(await stranger(via), 400, "sign-ins go on");
				const ms = (all: number[]) => `${Math.round(Math.max(...all))} ms`;
				console.log(
					`     slowest first answers: ${ms(quiet)} quiet, ${ms(stalled)} with 300 stalled and 60 fast at once, ${ms(under)} with the 60 let in; ${fast} fast in all`,
				);
			});
		},
		60_000,
	);
});
