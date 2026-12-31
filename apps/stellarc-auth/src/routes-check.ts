import assert from "node:assert/strict";
import type { Route, Server } from "./area";
import { areas } from "./areas";
import {
	call,
	check,
	cookie,
	create,
	during,
	everything,
	expect,
	json,
	live,
	losing,
	minuteLater,
	orgLock,
	origin,
	owner,
	rows,
	scenario,
	setRoleGrants,
	start,
	userToken,
	who,
	withGateway,
	withoutTurns,
} from "./check-harness";
import { routeTable } from "./main";

/** Every route there is, tomorrow's too: nothing here names one, but for the
 * exceptions. A new route that does not keep a rule fails this check. */
const routes = areas.flatMap((area) => area.routes?.({} as Server) ?? []);
const table = routeTable(routes);
const nameOf = ({ method, path }: Route) => `${method} ${path}`;

/** Routes that are neither for a platform owner nor for an app, and why. One for
 * what is a person's own would be here too. */
const different: Record<string, string> = {
	"GET /v1/sign-in":
		"nobody is signed in yet, and an app on another site sends them here",
	"POST /v1/sign-in":
		"nobody is signed in yet; it is told from another site by its Origin alone",
	"GET /v1/invitation":
		"whoever has the link opens it, from a mail or a chat, and it changes nothing",
	"POST /v1/invitation":
		"whoever has the link need not be signed in; as POST /v1/sign-in",
	"GET /v1/password":
		"a form with nothing about anybody in it, so a link from anywhere may lead there",
	"POST /v1/password":
		"a person's own, and a form: `passwords-check.ts` says who may and in what order",
	"POST /v1/password/new":
		"whoever has the page need not be signed in; as POST /v1/sign-in",
};
/** Routes that are not a platform owner's alone, and what someone who has no part
 * in the org is told. */
const orgsOwn: Record<string, string> = {
	"GET /v1/orgs/:org/roles": "org_admin_required",
	"GET /v1/orgs/:org/members": "org_admin_required",
	"PATCH /v1/orgs/:org/members/:user/roles": "org_admin_required",
	"DELETE /v1/orgs/:org/members/:user": "org_admin_required",
	"POST /v1/orgs/:org/leave": "not_a_member",
	"GET /v1/orgs/:org": "org_admin_required",
	"PATCH /v1/orgs/:org": "org_admin_required",
	"POST /v1/orgs/:org/invitations": "org_admin_required",
	"GET /v1/orgs/:org/invitations": "org_admin_required",
	"DELETE /v1/orgs/:org/invitations/:hash": "org_admin_required",
};
/** Changes in an org that a platform owner may make too, with no part in it. */
const alsoOwners = [
	"PATCH /v1/orgs/:org",
	"POST /v1/orgs/:org/invitations",
	"DELETE /v1/orgs/:org/invitations/:hash",
];
/** Routes that change something and read no body, so that there is no field to
 * refuse. */
const withoutBody = [
	"POST /v1/orgs/:org/agents/:agent/disable",
	"DELETE /v1/orgs/:org/roles/:role",
	"DELETE /v1/orgs/:org/members/:user",
	"DELETE /v1/orgs/:org/invitations/:hash",
	"POST /v1/orgs/:org/leave",
	"POST /v1/apps/:app/on",
	"POST /v1/users/:user/temporary-password",
	"POST /v1/users/:user/unlock",
	"POST /v1/users/:user/reactivate",
	"POST /v1/users/:user/delete",
];
/** A request to each route by which a person changes something, that does change
 * it. A new one is missing here, and that fails the check. */
const changes: Record<
	string,
	{ names?: Record<string, string>; body?: unknown }
> = {
	"POST /v1/orgs": { body: { name: "Extra" } },
	"PATCH /v1/orgs/:org": { body: { name: "Another" } },
	"POST /v1/apps": { body: { app: "extra", audience: "https://extra.test" } },
	"PATCH /v1/apps/:app/settings": { body: { access_token_seconds: 120 } },
	"PATCH /v1/apps/:app": { body: { name: "Another" } },
	// In this order. The Gateway's is the only one that people sign in to, and stays on.
	"POST /v1/apps/:app/off": { names: { app: "console" } },
	"POST /v1/apps/:app/on": { names: { app: "console" } },
	"PATCH /v1/settings": { body: { session_seconds: 3600 } },
	"PUT /v1/orgs/:org/ceiling": {
		body: { permissions: ["gateway:llm:stream"] },
	},
	"PUT /v1/orgs/:org/roles/:role": {
		body: { permissions: ["gateway:llm:stream"] },
	},
	"DELETE /v1/orgs/:org/roles/:role": { names: { role: "spare" } },
	"POST /v1/orgs/:org/agents": { body: { name: "extra-agent" } },
	"POST /v1/orgs/:org/agents/:agent/disable": {},
	"PUT /v1/orgs/:org/agents/:agent/roles": { body: { roles: ["admin"] } },
	"PATCH /v1/orgs/:org/members/:user/roles": { body: { add: ["auditor"] } },
	"DELETE /v1/orgs/:org/members/:user": {},
	"POST /v1/orgs/:org/invitations": {
		body: { email: "extra@identity.invalid", roles: ["owner"] },
	},
	"DELETE /v1/orgs/:org/invitations/:hash": {},
	"POST /v1/orgs/:org/leave": {},
	"POST /v1/users/:user/sessions/:session/end": {
		body: { reason: "a lost laptop" },
	},
	"POST /v1/users/:user/sessions/end": { body: { reason: "a lost laptop" } },
	"POST /v1/users/:user/temporary-password": {},
	"POST /v1/users/:user/unlock": {},
	"POST /v1/users/:user/deactivate": { body: { reason: "a lost laptop" } },
	"POST /v1/users/:user/reactivate": {},
	"POST /v1/users/:user/delete": { names: { user: "leaver" } },
};
/** Changes to somebody who is deactivated. Everything else is asked about somebody who
 * isn't. */
const toDeactivated = [
	"POST /v1/users/:user/reactivate",
	"POST /v1/users/:user/delete",
];
/** Where a platform owner asks for it, when not in acme: they give a first owner
 * only to an org that has none. */
const ownersOrg: Record<string, string> = {
	"POST /v1/orgs/:org/invitations": "vacant",
};
/** What each route of an app takes, so that nothing but the app itself can be wrong. */
const asked: Record<string, (held: Held) => unknown> = {
	"GET /v1/apps/:app/manifest": () => undefined,
	// The list that it has, so that this changes nothing.
	"PUT /v1/apps/:app/manifest": () => ({
		permissions: ["gateway:llm:stream", "gateway:mcp:status"],
	}),
	"POST /v1/decisions/authorization": ({ token }) => ({ token, org: "acme" }),
	"POST /v1/decisions/orgs": ({ session }) => ({ session }),
	"POST /v1/decisions/principals": ({ session }) => ({ session, org: "acme" }),
	"POST /v1/sessions": ({ token }) => ({ token }),
};
type Held = { token: string; session: string };
/** The ones that an app has when it is off, and why. */
const evenWhenOff: Record<string, string> = {
	"POST /v1/sessions/end": "signing out must always work",
};
/** The ones that change nothing here, and why they are no GET. */
const changesNothing = ["POST /v1/mail/test"];
/** The fields that bodies have. A route's own has the wrong type here. */
const wrongFields = [
	"app",
	"audience",
	"redirects",
	"client_id",
	"permissions",
	"name",
	"roles",
	"session_seconds",
	"app_sessions",
	"add",
	"email",
	"reason",
];
const wrongQueries = ["?limit=0", "?after=!", "?audience=x"];

/** What stands for a `:name`: something that is there, and something that is
 * not. A name that is new is always something that is not, until it is added. */
const there: Record<string, string> = {
	app: "gateway",
	org: "acme",
	user: "alice",
};
const madeUp: Record<string, string> = {
	app: "no-such-app",
	org: "no-such-org",
	agent: `agent_${"0".repeat(32)}`,
	role: "no-such-role",
	user: "no-such-user",
	session: "no-such-session",
	domain: "no-such.example",
	hash: "0".repeat(64),
};
const namesIn = (path: string) =>
	[...path.matchAll(/:([a-z]+)/g)].map(([, name]) => name);
const fill = ({ path, files }: Route, missing?: string) =>
	path.replace(/:([a-z]+)/g, (_, name) => {
		if (name === "file") return files?.[0] ?? "";
		return (
			(name === missing ? undefined : there[name]) ?? madeUp[name] ?? "no-such"
		);
	});
/** Its path with everything there, then with one name after the other made up. */
const paths = (route: Route) => [
	fill(route),
	...namesIn(route.path).map((name) => fill(route, name)),
];

await check(async () => {
	const { apps, bootstrap } = await start();
	const { ownerCookie, gateway, gatewayToken, consoleApp } =
		await withGateway();
	changes["POST /v1/apps/:app/client"] = {
		names: { app: "console" },
		body: { client_id: consoleApp.client_id },
	};
	const agent = await apps.createAgent(await who("owner-user"), "acme", {
		name: "helper",
	});
	there.agent = agent.id;
	await setRoleGrants("owner-user", "acme", "engineer", []);
	there.role = "engineer";
	await owner`INSERT INTO organization(id, name, slug, "createdAt") VALUES ('vacant', 'Vacant', 'vacant', now())`;
	const invitation = async (n: number) => {
		const id = n.toString(16).padStart(64, "0");
		await owner`
			INSERT INTO invitation(id, "organizationId", email, role, status, "expiresAt", "inviterId")
			VALUES (${id}, 'acme', ${`guest-${n}@identity.invalid`}, 'engineer', 'pending', now() + interval '1 day', 'owner-user')`;
		return id;
	};
	there.hash = await invitation(1);
	madeUp.hash = "f".repeat(64);
	there.session = (await who("alice")).sid;
	const bobCookie = await cookie("bob");
	// She runs acme. A platform owner has no part in it.
	await create(bootstrap, "user", {
		id: "carol",
		name: "Carol",
		email: "carol@identity.invalid",
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-carol', 'acme', 'carol', 'owner', now())`;
	const carolCookie = await cookie("carol");
	await create(bootstrap, "user", {
		id: "leaver",
		name: "Leaver",
		email: "leaver@identity.invalid",
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	const bearer = { authorization: `Bearer ${gatewayToken}` };

	const people = routes.filter(({ caller }) => caller === "person");
	const machines = routes.filter(({ caller }) => caller === "app");
	const newest = async () =>
		String((await owner`SELECT max(id) AS id FROM auth_audit`)[0].id);
	const send = (
		{ method }: Route,
		path: string,
		headers: Record<string, string>,
		body: unknown = {},
	) => call(method, path, { headers, ...(method === "GET" ? {} : { body }) });
	/** Refused with this and nothing else, and one row of the route's own kind
	 * says so. Nothing else was recorded, and so no change that is. */
	async function refused(
		route: Route,
		answer: () => Promise<Response>,
		status: number,
		error: string,
		what: string,
	) {
		const said = `${nameOf(route)}: ${what}`;
		await minuteLater();
		const before = await newest();
		const got = await answer();
		assert.deepEqual(
			[got.status, await got.text()],
			[status, JSON.stringify({ error })],
			said,
		);
		const written = await owner`
			SELECT kind, detail->>'reason' AS reason FROM auth_audit WHERE id > ${before}`;
		assert.deepEqual(
			written.map((row) => ({ ...row })),
			[{ kind: route.deny, reason: error }],
			said,
		);
	}

	await scenario("every-route-has-a-caller-this-check-knows", async () => {
		for (const route of routes)
			if (route.caller === "browser" || route.caller === "public")
				assert.ok(
					nameOf(route) in different,
					`${nameOf(route)}: say in \`different\` why`,
				);
		const known = routes.map(nameOf);
		for (const name of [
			...Object.keys(different),
			...Object.keys(orgsOwn),
			...alsoOwners,
			...withoutBody,
		])
			assert.ok(known.includes(name), `${name} is gone`);
		assert.ok(people.length >= 12 && machines.length >= 5, "the walk is real");
	});

	// Another one there would take the places that names have.
	await scenario("one-route-has-the-places-for-names", async () => {
		assert.deepEqual(
			routes
				.filter(({ share }) => share)
				.map((route) => [nameOf(route), route.caller, route.share]),
			[["POST /v1/decisions/principals", "app", "names"]],
		);
	});

	await scenario(
		"every-change-from-a-browser-needs-the-exact-origin",
		async () => {
			for (const route of routes) {
				if (route.method === "GET") continue;
				if (route.caller !== "person" && route.caller !== "browser") continue;
				// With and without a session: this is asked first.
				for (const from of [
					undefined,
					"null",
					"https://foreign.invalid",
					`${origin}.foreign.invalid`,
					origin.replace("https:", "http:"),
				])
					for (const session of [ownerCookie, ""])
						await refused(
							route,
							() =>
								send(route, fill(route), {
									cookie: session,
									...(from ? { origin: from } : {}),
								}),
							403,
							"origin_denied",
							`Origin ${from}`,
						);
			}
		},
		60_000,
	);

	await scenario(
		"every-persons-route-is-for-the-issuers-own-pages",
		async () => {
			for (const route of people)
				for (const site of ["", "none", "same-site", "cross-site"])
					await refused(
						route,
						() =>
							send(route, fill(route), {
								origin,
								cookie: ownerCookie,
								"sec-fetch-site": site,
							}),
						403,
						"cross_site_refused",
						`Sec-Fetch-Site ${site}`,
					);
		},
		60_000,
	);

	await scenario(
		"every-route-needs-a-credential-of-its-own-kind",
		async () => {
			const site = { origin, "sec-fetch-site": "same-origin" };
			for (const route of people)
				for (const wrong of [{}, bearer] as Record<string, string>[])
					await refused(
						route,
						() => send(route, fill(route), { ...site, ...wrong }),
						401,
						"sign_in_required",
						`with ${Object.keys(wrong)}`,
					);
			for (const route of machines)
				for (const wrong of [{}, { cookie: ownerCookie }] as Record<
					string,
					string
				>[])
					await refused(
						route,
						() => send(route, fill(route), { ...site, ...wrong }),
						401,
						"client_credentials_token_required",
						`with ${Object.keys(wrong)}`,
					);
		},
		60_000,
	);

	// So authority comes before the input and before what is there: else one of
	// these would be another answer.
	await scenario(
		"someone-who-owns-nothing-gets-one-answer-everywhere",
		async () => {
			const bob = { origin, cookie: bobCookie };
			for (const route of people) {
				if (nameOf(route) in different) continue;
				const reason = orgsOwn[nameOf(route)] ?? "platform_owner_required";
				for (const path of paths(route)) {
					const asks: [string, unknown][] =
						route.method === "GET"
							? ["", "?no_such=1", ...wrongQueries].map((q) => [path + q, {}])
							: [
									[path, {}],
									[path, { no_such_field: 1 }],
									...wrongFields.map((field): [string, unknown] => [
										path,
										{ [field]: {} },
									]),
								];
					for (const [to, body] of asks)
						await refused(
							route,
							() => send(route, to, bob, body),
							403,
							reason,
							`${to} ${JSON.stringify(body)}`,
						);
				}
			}
		},
		60_000,
	);

	await scenario("an-app-gets-one-answer-on-another-apps-path", async () => {
		const others = machines.filter(({ path }) => namesIn(path).includes("app"));
		assert.ok(others.length, "there is one");
		for (const route of others)
			await refused(
				route,
				() => send(route, fill(route, "app"), bearer, { no_such: 1 }),
				403,
				"app_client_mismatch",
				"another app's path",
			);
	});

	// Each asks that itself, in its own transaction: nothing before a route does.
	await scenario("every-route-of-an-app-refuses-one-that-is-off", async () => {
		await expect(
			await call("PATCH", "/v1/apps/gateway/settings", {
				headers: { origin, cookie: ownerCookie },
				body: { app_sessions: true },
			}),
			200,
		);
		const browser = await cookie("alice");
		const { session } = await json(
			await expect(
				await call("POST", "/v1/sessions", {
					headers: bearer,
					body: { token: await userToken(gateway, browser) },
				}),
				201,
			),
		);
		const held = {
			token: await userToken(gateway, browser),
			session: String(session),
		};
		const ask = (route: Route) =>
			send(
				route,
				fill(route),
				{ ...bearer, "if-match": "*" },
				asked[nameOf(route)](held),
			);
		const others = machines.filter((route) => !(nameOf(route) in evenWhenOff));
		assert.deepEqual(
			others.map(nameOf).sort(),
			Object.keys(asked).sort(),
			"say in `asked` what a new one takes",
		);
		for (const name of Object.keys(evenWhenOff))
			assert.ok(machines.map(nameOf).includes(name), `${name} is gone`);
		await owner`UPDATE auth_app SET off_at=now(), off_by='owner-user' WHERE app='gateway'`;
		try {
			for (const route of others)
				await refused(route, () => ask(route), 403, "app_off", "off");
		} finally {
			await owner`UPDATE auth_app SET off_at=NULL, off_by=NULL WHERE app='gateway'`;
		}
		// The control: that was all that was wrong.
		for (const route of others)
			assert.ok((await ask(route)).ok, `${nameOf(route)} while it is on`);
	});

	// Also of what is not there: the input comes before that.
	await scenario("every-route-refuses-a-name-it-does-not-know", async () => {
		const before = await newest();
		for (const route of [...people, ...machines]) {
			if (withoutBody.includes(nameOf(route)) || nameOf(route) in different)
				continue;
			const reads = route.method === "GET";
			const person = route.caller === "person";
			// Only who runs an org may ask for these, and nobody runs one that is not
			// there.
			const own = !reads && nameOf(route) in orgsOwn;
			const session = own ? carolCookie : ownerCookie;
			for (const path of person ? paths(route) : [fill(route)]) {
				if (own && !path.includes(`/${there.org}/`)) continue;
				const answer = await send(
					route,
					reads ? `${path}?no_such=1` : path,
					person ? { origin, cookie: session } : bearer,
					{ no_such: 1 },
				);
				assert.deepEqual(
					[answer.status, await answer.json()],
					[
						400,
						reads
							? { error: "unknown_parameter", parameter: "no_such" }
							: { error: "unknown_field", field: "no_such" },
					],
					`${nameOf(route)}: ${path}`,
				);
			}
		}
		assert.equal(await newest(), before, "nothing changed or recorded");
	});

	await scenario(
		"a-path-spelled-otherwise-is-404-and-reads-no-session",
		async () => {
			const api = live().auth.api as { getSession: unknown };
			const { getSession } = api;
			let read = 0;
			api.getSession = (...args: unknown[]) => {
				read++;
				return (getSession as (...args: unknown[]) => unknown)(...args);
			};
			try {
				const headers = { origin, cookie: ownerCookie };
				// The control: this is how one is read.
				await expect(await call("GET", "/v1/settings", { headers }), 200);
				assert.equal(read, 1);
				read = 0;
				const before = await newest();
				for (const route of routes) {
					const path = fill(route);
					const segments = path.split("/").slice(1);
					const changed = (at: number, how: (segment: string) => string) =>
						`/${segments.map((s, i) => (i === at ? how(s) : s)).join("/")}`;
					const escaped = (segment: string) =>
						`%${segment.charCodeAt(0).toString(16)}${segment.slice(1)}`;
					const odd: [string, string][] = [
						`${path}/`,
						`${path}%2f`,
						...segments.flatMap((_, i) => [
							changed(i, (segment) => `/${segment}`),
							changed(i, escaped),
						]),
					].map((to) => [route.method, to]);
					// `more` can be the name of something: `/v1/orgs/more`.
					for (const method of [
						"GET",
						"HEAD",
						"OPTIONS",
						"POST",
						"PUT",
						"PATCH",
						"DELETE",
					])
						for (const to of [path, `${path}/more`])
							if (!table.some((t) => t.route.method === method && t.match(to)))
								odd.push([method, to]);
					for (const [method, to] of odd)
						assert.equal(
							(await call(method, to, { headers })).status,
							404,
							`${method} ${to}`,
						);
				}
				assert.equal(read, 0, "no session was read");
				assert.equal(await newest(), before, "nothing was recorded");
			} finally {
				api.getSession = getSession;
			}
		},
		60_000,
	);

	assert.equal(
		await rows(
			owner`SELECT count(*)::int AS n FROM auth_agent WHERE status <> 'active'`,
		),
		0,
		"the walk disabled nobody",
	);
	assert.equal(
		await rows(owner`SELECT count(*)::int AS n FROM auth_role`),
		1,
		"and neither made nor deleted a role",
	);

	// Of every change, and every way to lose the right to it: who waits is asked
	// again, by the lock that a demotion takes too.
	await setRoleGrants("owner-user", "acme", "spare", []);
	let spare = 0;
	const manages = people.filter((route) => !(nameOf(route) in different));
	/** The tries that were counted too: one of the changes lets go of them. */
	const state = async () => [
		await everything(),
		await owner`SELECT subject, device FROM auth_signin_throttle`,
	];
	const change = async (route: Route, org = there.org) => {
		const { names = {}, body = route.method === "GET" ? undefined : {} } =
			changes[nameOf(route)] ?? {};
		if (route.path.startsWith("/v1/users/:user/"))
			await owner`
				UPDATE "user" SET banned = ${toDeactivated.includes(nameOf(route))}
				WHERE id = ${names.user ?? there.user}`;
		let made = "";
		if (nameOf(route) === "POST /v1/orgs/:org/agents/:agent/disable")
			made = (
				await apps.createAgent(await who("owner-user"), "acme", {
					name: `spare-agent-${spare++}`,
				})
			).id;
		const hash = route.path.includes("/:hash")
			? await invitation(100 + spare++)
			: "";
		// Ended by the change before.
		const session = route.path.startsWith("/v1/users/:user/sessions")
			? (await who(there.user)).sid
			: "";
		if (route.path === "/v1/users/:user/unlock")
			await owner`
				INSERT INTO auth_signin_throttle VALUES (${`user:${there.user}`}, 'signed-in', 1, now(), 1, now())`;
		const path = route.path.replace(
			/:([a-z]+)/g,
			(_, name) =>
				(name === "agent" && made) ||
				(name === "hash" && hash) ||
				(name === "session" && session) ||
				(name === "org" && org) ||
				(names[name] ?? there[name]),
		);
		return (session: string) =>
			call(route.method, path, {
				headers: { origin, cookie: session, "if-match": "*" },
				body,
			});
	};
	// Its transaction is a `managed` one, a read's too, and nothing on the issuer's
	// connections comes before that.
	await scenario("every-persons-route-waits-for-its-turn", async () => {
		const asks = await Promise.all(
			manages.map(async (route) => ({
				name: nameOf(route),
				ask: await change(route),
				by: nameOf(route) in orgsOwn ? carolCookie : ownerCookie,
			})),
		);
		const before = await everything();
		const last = await newest();
		// A place for each at once: two sessions have 4 each, and 16 beside those.
		for (let from = 0; from < asks.length; from += 20)
			await withoutTurns(async () => {
				const [{ since }] =
					await owner`SELECT clock_timestamp()::text AS since`;
				let answered = 0;
				const all = asks
					.slice(from, from + 20)
					.map(async ({ name, ask, by }) => {
						const answer = await ask(by);
						answered++;
						return { name, answer };
					});
				await Bun.sleep(1_000);
				assert.equal(answered, 0, "they all wait");
				assert.equal(
					await rows(owner`
					SELECT count(*)::int AS n FROM pg_stat_activity
					WHERE application_name='stellarc-auth' AND query_start > ${since}::timestamptz`),
					0,
					"and hold no connection",
				);
				for (const { name, answer } of await Promise.all(all)) {
					assert.equal(answer.headers.get("retry-after"), "1", name);
					assert.deepEqual(
						[answer.status, await answer.json()],
						[429, { error: "capacity", retry_after: 1 }],
						name,
					);
				}
			});
		await Bun.sleep(200);
		assert.deepEqual(await everything(), before, "nor later");
		assert.equal(await newest(), last, "nothing was recorded");
	});
	await scenario("a-session-is-one-persons", async () => {
		const { sid } = await who("bob");
		await assert.rejects(
			apps.listApps({ sub: "owner-user", sid }, new URLSearchParams()),
			/sign_in_required/,
		);
	});
	await scenario(
		"who-may-no-more-while-they-wait-changes-nothing",
		async () => {
			const changing = manages.filter(
				(route) =>
					route.method !== "GET" && !changesNothing.includes(nameOf(route)),
			);
			assert.deepEqual(
				changing.map(nameOf).sort(),
				Object.keys(changes).sort(),
				"say in `changes` how to ask for it",
			);
			// So that carol may leave: an owner who can sign in.
			await owner`INSERT INTO account(id, "accountId", "providerId", "userId", password, "updatedAt") VALUES ('a-bob', 'bob', 'credential', 'bob', 'unused', now())`;
			await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-second', 'acme', 'bob', 'owner', now())`;
			const asks = changing.flatMap((route) => {
				const reason = orgsOwn[nameOf(route)];
				const all = [];
				if (reason) all.push({ route, reason, person: "carol", org: "acme" });
				if (!reason || alsoOwners.includes(nameOf(route)))
					all.push({
						route,
						reason,
						person: "owner-user",
						org: "platform-org",
					});
				return all;
			});
			for (const { route, reason, person, org } of asks) {
				await owner`UPDATE organization SET name='Acme' WHERE id='acme'`;
				// She may have left, by the request before.
				await owner`INSERT INTO member(id, "organizationId", "userId", role, "createdAt") VALUES ('m-carol', 'acme', 'carol', 'owner', now()) ON CONFLICT DO NOTHING`;
				const at =
					(person === "owner-user" && ownersOrg[nameOf(route)]) || "acme";
				const ask = await change(route, at);
				const removed = reason ?? "platform_owner_required";
				const reasons = {
					removed,
					// Any member may leave.
					...(reason === "not_a_member" ? {} : { demoted: removed }),
				};
				const before = await state();
				// Whoever changes an org waits for its own lock too.
				const locks = new Set([
					org,
					...(route.path.includes("/:org") ? [at] : []),
				]);
				for (const held of locks)
					await losing(person, org, reasons, async (how, error, lose) => {
						const mine = await cookie(person);
						await refused(
							route,
							() => during(orgLock(held), () => ask(mine), lose),
							error === "sign_in_required" ? 401 : 403,
							error,
							`${how} while waiting for ${held}`,
						);
					});
				assert.deepEqual(await state(), before, nameOf(route));
				// The control: asked by someone who still may, it does change things.
				const answer = await ask(await cookie(person));
				assert.ok(answer.ok, `${nameOf(route)}: ${await answer.text()}`);
				assert.notDeepEqual(await state(), before, nameOf(route));
			}
		},
		60_000,
	);
});
