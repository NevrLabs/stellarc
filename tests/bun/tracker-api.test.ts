import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import { foundationHandler } from "../../apps/stellarc-api/src/http";
import { browserSignIn } from "../../apps/stellarc-api/src/sign-in";
import {
	type Board,
	PAGE,
	type Status,
	type Ticket,
	TrackerApi,
} from "../../packages/contracts/src/tracker";
import { migrate } from "../../packages/db/src/migrate";
import {
	Authz,
	AuthzLive,
	authzIssuer,
	kernelIssuer,
} from "../../packages/domain/src/authz";
import { ShapeEngine } from "../../packages/sync/src/index";
import { TelemetryTest } from "../../packages/telemetry/src/index";
import { disposablePostgres } from "../helpers/postgres";

/**
 * NEVR-432: the tracker's data API, asked through the server's own handler, with
 * its own authorization and sign-in. Only Stellarc Auth itself is a stand-in: it
 * answers for the people below. The endpoints are taken from the contract, so
 * that a new one is held to the same rules without being listed here.
 */

const ORIGIN = "https://kernel.test";
const AUTH = "https://auth.test";
const BOTH = ["tickets:read", "tickets:write"];
/** What each may do, per org. */
const PEOPLE: Record<string, Record<string, string[]>> = {
	ann: { acme: BOTH },
	ben: { acme: BOTH },
	rea: { acme: ["tickets:read"] },
	sam: { acme: ["shape:read"] },
	bob: { globex: BOTH },
	// A guest: in the org, and allowed nothing.
	gus: { acme: [] },
};
/** Who else Stellarc Auth would name in acme, and how it does. */
const NAMED = [
	{ id: "agent:bot", name: "Bot", image: null, active: true },
	{
		id: "user:ann",
		name: "Ann Archer",
		image: "https://pictures.test/ann.png",
		active: true,
	},
	{ id: "user:cy", name: "Cy Gone", image: null, active: false },
];
/** What Stellarc Auth was asked, and what it answers names with instead. */
const asked: { path: string; body: Record<string, unknown> }[] = [];
let trouble: Response | undefined;

/** The server's handler, with this to ask about who sends a request. */
const serve = (
	sql: typeof db.sql,
	{ authorize, principals }: typeof Authz.Service,
	telemetry?: ReturnType<typeof TelemetryTest>["layer"],
) =>
	foundationHandler(
		sql,
		new ShapeEngine(db.sql),
		authorize,
		undefined,
		telemetry,
		undefined,
		principals,
	);

let db: Awaited<ReturnType<typeof disposablePostgres>>;
let web: ReturnType<typeof foundationHandler>;
let browser: ReturnType<typeof browserSignIn>;
let issuer: ReturnType<typeof kernelIssuer>;
let authz: typeof Authz.Service;
let bearer: (person: string) => Promise<string>;
const cookies = new Map<string, string>();

beforeAll(async () => {
	db = await disposablePostgres();
	await migrate(db.sql);
	const instance = `inst_${"0a".repeat(16)}`;
	const config = {
		app: "kernel",
		origin: AUTH,
		audience: ORIGIN,
		clientId: "client",
		clientSecret: "secret",
		instance,
	};
	const { publicKey, privateKey } = await generateKeyPair("EdDSA");
	const jwk = { ...(await exportJWK(publicKey)), kid: "one", alg: "EdDSA" };
	const sign = (claims: Record<string, unknown>) =>
		new SignJWT({ instance, ...claims })
			.setProtectedHeader({ alg: "EdDSA", kid: "one" })
			.setIssuedAt()
			.setExpirationTime("10m")
			.sign(privateKey);
	const machine = await sign({});
	bearer = async (sub) =>
		`Bearer ${await sign({
			iss: AUTH,
			aud: ORIGIN,
			sub,
			jti: crypto.randomUUID(),
			sid: sub,
			azp: "client",
			client_id: "client",
		})}`;
	/** A code is its person's name, and so is a session key, filled up. */
	issuer = kernelIssuer(config, async (input, init) => {
		const path = new URL(String(input)).pathname;
		if (path === "/api/auth/jwks") return Response.json({ keys: [jwk] });
		if (path === "/api/auth/oauth2/token") {
			const code = new URLSearchParams(String(init?.body)).get("code");
			return Response.json({ access_token: code ?? machine });
		}
		const body = JSON.parse(String(init?.body));
		const { session, token, org } = body;
		asked.push({ path, body });
		const expires_at = Math.floor(Date.now() / 1000) + 600;
		if (path === "/v1/sessions")
			return Response.json({
				session: token.padEnd(43, "0"),
				subject: token,
				expires_at,
				sign_out: "all",
				instance,
			});
		const subject = session
			? session.replace(/0+$/, "")
			: String(decodeJwt(token).sub);
		const permissions = PEOPLE[subject]?.[org];
		if (permissions && path === "/v1/decisions/principals") {
			if (trouble) return trouble.clone();
			const { ids, after } = body;
			return Response.json({
				subject,
				org,
				principals: NAMED.filter(({ id }) => !ids || ids.includes(id))
					.filter(({ id }) => ids || after || id !== "user:cy")
					.filter(({ id }) => !after || id === "user:cy")
					// It sends neither. If it ever did, it would go no further.
					.map((one) => ({ ...one, email: "a@b.test", role: "owner" })),
				next: ids || after ? null : "page-2",
				expires_at,
				instance,
			});
		}
		return permissions
			? Response.json({
					subject,
					org,
					permissions: permissions.map((name) => `kernel:${name}`),
					expires_at,
					instance,
				})
			: Response.json({ error: "not_a_member" }, { status: 403 });
	});
	browser = browserSignIn(ORIGIN, config, issuer);
	authz = Effect.runSync(
		Authz.pipe(Effect.provide(authzIssuer(issuer, browser))),
	);
	web = serve(db.sql, authz);

	const open = async (path: string, cookie = "") => {
		const response = await browser.handle(
			new Request(`${ORIGIN}${path}`, {
				headers: {
					host: "kernel.test",
					"sec-fetch-site": "same-origin",
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
					cookie,
				},
			}),
		);
		expect(response.status).toBe(303);
		return {
			to: new URL(response.headers.get("location") ?? "").searchParams,
			cookie: response.headers.getSetCookie().at(-1)?.split(";")[0] ?? "",
		};
	};
	for (const person of Object.keys(PEOPLE)) {
		const { to, cookie } = await open("/auth/sign-in");
		const { cookie: session } = await open(
			`/auth/callback?code=${person}&state=${to.get("state")}`,
			cookie,
		);
		cookies.set(person, session);
	}
}, 60_000);

afterAll(async () => {
	await web?.dispose();
	await db?.close();
});

type Headers_ = Record<string, string | undefined>;

/** As the web app asks: same origin, with the person's cookie. */
const call = async (
	person: string,
	method: string,
	path: string,
	body?: unknown,
	change: Headers_ = {},
	handler = web.handler,
) => {
	const headers = Object.entries({
		host: "kernel.test",
		"sec-fetch-site": "same-origin",
		origin: method === "GET" ? undefined : ORIGIN,
		cookie: cookies.get(person),
		"content-type": body === undefined ? undefined : "application/json",
		...change,
	}).filter((entry): entry is [string, string] => entry[1] !== undefined);
	const response = await handler(
		new Request(`${ORIGIN}/orgs/${path}`, {
			method,
			headers,
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
	);
	const text = await response.text();
	// A file is none.
	const type = response.headers.get("content-type") ?? "";
	const json = text && type.startsWith("application/json");
	return {
		status: response.status,
		headers: response.headers,
		text,
		// biome-ignore lint/suspicious/noExplicitAny: each test knows its answer
		body: (json ? JSON.parse(text) : undefined) as any,
	};
};
const ok = async (...args: Parameters<typeof call>) => {
	const answer = await call(...args);
	expect(answer.status, `${args[1]} ${args[2]}: ${answer.text}`).toBe(200);
	return answer.body;
};

let boards = 0;
const newBoard = (person: string, org: string, prefix = "T") =>
	ok(person, "POST", `${org}/v1/boards`, {
		name: `Board ${++boards}`,
		prefix,
	}) as Promise<{
		board: typeof Board.Type;
		statuses: (typeof Status.Type)[];
	}>;
const newTicket = async (person: string, org: string, status: string) => {
	const [{ board_id: board }] =
		await db.sql`SELECT board_id FROM status WHERE id = ${status}`;
	const { ticket } = await ok(
		person,
		"POST",
		`${org}/v1/boards/${board}/tickets`,
		{ statusId: status, title: "A ticket" },
	);
	return ticket as typeof Ticket.Type;
};

/** Only an import makes files yet. The name says whose it is. */
const newFile = async (
	org: string,
	ticket: string,
	bytes: string | Buffer = "",
	name = `of ${org} ${ticket}`,
) => {
	const id = crypto.randomUUID();
	await db.sql`INSERT INTO file (id, org_id, ticket_id, name, bytes, created_by)
		VALUES (${id}, ${org}, ${ticket}, ${name}, ${Buffer.from(bytes || name)}, 'x')`;
	return id;
};

/** One of everything, by its name in the paths. */
const seed = async (person: string, org: string) => {
	const { board, statuses } = await newBoard(person, org);
	const ticket = await newTicket(person, org, statuses[0].id);
	const { label } = await ok(person, "POST", `${org}/v1/labels`, {
		name: `Label ${board.id}`,
	});
	const { comment } = await ok(
		person,
		"POST",
		`${org}/v1/tickets/${ticket.id}/comments`,
		{ body: `by ${person}` },
	);
	const { view } = await ok(
		person,
		"POST",
		`${org}/v1/boards/${board.id}/views`,
		{ name: "A view", kind: "list", filters: [], display: {} },
	);
	return {
		org,
		board: board.id,
		status: statuses[0].id,
		ticket: ticket.id,
		label: label.id as string,
		comment: comment.id as string,
		view: view.id as string,
		file: await newFile(decodeURIComponent(org), ticket.id),
	};
};
type Ids = Awaited<ReturnType<typeof seed>>;

const bodies = (ids: Ids): Record<string, unknown> => ({
	"boards.create": { name: `Fresh ${crypto.randomUUID()}`, prefix: "F" },
	"boards.update": { description: "changed" },
	"statuses.create": { name: `Fresh ${crypto.randomUUID()}` },
	"statuses.update": { color: "#ffffff" },
	"tickets.create": { statusId: ids.status, title: "Fresh" },
	"tickets.update": { title: "changed" },
	"tickets.move": { statusId: ids.status, position: 0 },
	"labels.create": { name: `Fresh ${crypto.randomUUID()}` },
	"labels.update": { color: "#ffffff" },
	"comments.create": { body: "Fresh" },
	"comments.update": { body: "changed" },
	"views.create": {
		name: `Fresh ${crypto.randomUUID()}`,
		kind: "board",
		filters: [{ field: "status", values: [ids.status] }],
		display: { order: "due" },
	},
	"views.update": { name: "changed" },
	"principals.list": { ids: ["ann"] },
});
/** Every endpoint of the contract, deletes last. */
const ENDPOINTS = Object.entries(TrackerApi.groups)
	.flatMap(([group, { endpoints }]) =>
		Object.entries(endpoints).map(([name, { method, path }]) => ({
			name: `${group}.${name}`,
			method: method as string,
			/** Any member may, whatever they may do. */
			open: group === "principals",
			writes: method !== "GET" && group !== "principals",
			path: path.replace("/orgs/", ""),
			ids: [...path.matchAll(/:(\w+)/g)].map(([, id]) => id as keyof Ids),
		})),
	)
	.sort(
		(a, b) => Number(a.method === "DELETE") - Number(b.method === "DELETE"),
	);
const at = ({ path }: { path: string }, ids: Ids) =>
	path.replace(/:(\w+)/g, (_, id) => ids[id as keyof Ids]);

const TABLES = [
	"board",
	"status",
	"ticket",
	"label",
	"ticket_label",
	"comment",
	"ticket_number",
	"file",
	"board_view",
];
/** Everything an org holds here, its events included. */
const held = async (org: string) => {
	const all: unknown[] = [];
	for (const table of TABLES)
		all.push(
			await db.sql`
				SELECT to_jsonb(t) AS row FROM ${db.sql(table)} t
				WHERE org_id = ${org} ORDER BY to_jsonb(t)::text`,
		);
	all.push(await db.sql`SELECT * FROM event WHERE org = ${org} ORDER BY seq`);
	return JSON.stringify(all);
};

test("another org's things are neither read, listed, changed nor deleted, and look like nothing at all", async () => {
	const own = await seed("ann", "acme");
	const other = await seed("bob", "globex");
	const nothing = Object.fromEntries(
		Object.keys(own).map((id) => [id, crypto.randomUUID()]),
	) as Ids;
	const before = await held("globex");
	let asked = 0;
	for (const endpoint of ENDPOINTS) {
		const body = bodies(own)[endpoint.name];
		// In their org.
		const inside = await call(
			"ann",
			endpoint.method,
			at(endpoint, other),
			bodies(other)[endpoint.name],
		);
		expect(inside.status, endpoint.name).toBe(403);
		expect(inside.body).toEqual({
			_tag: "Forbidden",
			message: "Access denied",
		});
		// Their id in one's own org, one at a time.
		for (const id of endpoint.ids.slice(1)) {
			asked++;
			const [theirs, none] = await Promise.all(
				[other, nothing].map((from) =>
					call(
						"ann",
						endpoint.method,
						at(endpoint, { ...own, [id]: from[id] }),
						body,
					),
				),
			);
			expect(theirs.status, `${endpoint.name} ${id}`).toBe(404);
			expect(theirs.text).toBe(none.text);
			expect(none.status).toBe(404);
		}
	}
	expect(asked).toBe(25);
	// Their status, named in the body.
	const mine = `acme/v1/boards/${own.board}/tickets`;
	for (const [path, rest] of [
		[mine, { title: "Theirs?" }],
		[`acme/v1/tickets/${own.ticket}/move`, { position: 0 }],
	] as const) {
		const theirs = await call("ann", "POST", path, {
			...rest,
			statusId: other.status,
		});
		const none = await call("ann", "POST", path, {
			...rest,
			statusId: nothing.status,
		});
		expect(theirs.status).toBe(404);
		expect(theirs.text).toBe(none.text);
	}
	// Their ticket as the place to go on from.
	const page = await ok("ann", "GET", `${mine}?cursor=${other.ticket}`);
	expect(page.tickets.map((t: { id: string }) => t.id)).not.toContain(
		other.ticket,
	);
	for (const kind of ["boards", "labels", "views"]) {
		const list = await ok("ann", "GET", `acme/v1/${kind}`);
		expect(JSON.stringify(list)).toContain(own.board);
		expect(JSON.stringify(list)).not.toContain(other.board);
	}
	expect((await held("globex")) === before, "globex changed").toBe(true);
});

test("who may read may not write, and who may do neither gets nothing", async () => {
	const own = await seed("ann", "acme");
	const before = await held("acme");
	const closed = serve(
		db.sql,
		Effect.runSync(Authz.pipe(Effect.provide(AuthzLive))),
	);
	try {
		for (const endpoint of ENDPOINTS) {
			const ask = async (person: string, headers?: Headers_, handler = web) =>
				(
					await call(
						person,
						endpoint.method,
						at(endpoint, own),
						bodies(own)[endpoint.name],
						headers,
						handler.handler,
					)
				).status;
			const what = endpoint.name;
			expect(await ask("rea"), what).toBe(endpoint.writes ? 403 : 200);
			for (const person of ["sam", "gus"])
				expect(await ask(person), what).toBe(endpoint.open ? 200 : 403);
			expect(await ask("nobody"), what).toBe(401);
			// With no issuer, whoever asks: a person, or the operator's token.
			expect(await ask("ann", {}, closed), what).toBe(401);
			const operator = { authorization: "Bearer operator" };
			expect(await ask("nobody", operator, closed), what).toBe(403);
			expect(await ask("nobody", operator), what).toBe(401);
		}
	} finally {
		await closed.dispose();
	}
	expect((await held("acme")) === before, "acme changed").toBe(true);
});

test("a browser's write counts only from this very origin", async () => {
	const own = await seed("ann", "acme");
	const before = await held("acme");
	const token = await bearer("ann");
	for (const endpoint of ENDPOINTS) {
		const ask = (headers: Headers_) =>
			call(
				"ann",
				endpoint.method,
				at(endpoint, own),
				bodies(own)[endpoint.name],
				headers,
			);
		const writes = endpoint.method !== "GET";
		for (const origin of [
			undefined,
			"null",
			AUTH,
			"https://evil.kernel.test",
			"http://kernel.test",
			`${ORIGIN}:8443`,
		])
			expect((await ask({ origin })).status, `${endpoint.name} ${origin}`).toBe(
				writes ? 403 : 200,
			);
		for (const from of [
			{ "sec-fetch-site": undefined },
			{ "sec-fetch-site": "same-site" },
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "none" },
			{ host: "evil.test" },
			{ authorization: token },
		])
			expect((await ask(from)).status, endpoint.name).toBe(403);
	}
	expect((await held("acme")) === before, "acme changed").toBe(true);
	// Without a cookie there is no browser to protect.
	const script = {
		authorization: token,
		cookie: undefined,
		origin: undefined,
		"sec-fetch-site": undefined,
	};
	const path = `acme/v1/tickets/${own.ticket}`;
	const { ticket } = await ok(
		"ann",
		"PATCH",
		path,
		{ title: "Script" },
		script,
	);
	expect(ticket.title).toBe("Script");
});

test("no way to write an address, a method or a header gets around the check", async () => {
	const own = await seed("ann", "acme");
	const other = await seed("bob", "globex");
	const before = [await held("acme"), await held("globex")];
	const theirs = Object.values(other).filter((id) => id !== "globex");
	const silent = (text: string, what: string) => {
		for (const id of theirs) expect(text, what).not.toContain(id);
	};
	for (const endpoint of ENDPOINTS) {
		const rest = (ids: Ids) => at(endpoint, ids).replace(/^[^/]+/, "");
		// Their org, spelled so that one part of the server may read it otherwise.
		for (const org of [
			"GLOBEX",
			"%67lobex",
			"globex%2F",
			"globex%00",
			"globex%20",
			"%2567lobex",
			"globex;acme",
			"acme,globex",
			"acme/../globex",
			"acme%2F..%2Fglobex",
			"acme%2Fv1%2F..%2F..%2Fglobex",
			"acme//globex",
			"/globex",
			"%2E/globex",
			"%",
			"",
		]) {
			const answer = await call(
				"ann",
				endpoint.method,
				`${org}${rest(other)}`,
				bodies(other)[endpoint.name],
			);
			const what = `${endpoint.name} in "${org}": ${answer.status}`;
			expect(answer.status, what).toBeGreaterThanOrEqual(400);
			expect(answer.status, what).toBeLessThan(500);
			silent(answer.text, what);
		}
		// Somebody who may only read, with every method there is.
		for (const method of [
			"HEAD",
			"OPTIONS",
			"POST",
			"PUT",
			"PATCH",
			"DELETE",
			"patch",
			"PROPFIND",
		]) {
			const body = /HEAD|OPTIONS/.test(method)
				? undefined
				: bodies(own)[endpoint.name];
			await call("rea", method, at(endpoint, own), body);
			// And who may not even that learns nothing.
			const { status, text } = await call("sam", method, at(endpoint, own));
			const what = `${endpoint.name} ${method}: ${status}`;
			if (method === "OPTIONS") expect(text, what).toBe("");
			else expect(status, what).toBeGreaterThanOrEqual(400);
		}
		// A read that says it is something else.
		if (endpoint.method === "GET")
			for (const method of ["POST", "PATCH", "DELETE"])
				await ok(
					"rea",
					"GET",
					`${at(endpoint, own)}?_method=${method}`,
					undefined,
					{
						"x-http-method-override": method,
						"x-method-override": method,
					},
				);
		// One's own address, and theirs in what a proxy might add.
		const added = await call(
			"rea",
			endpoint.method,
			at(endpoint, own),
			bodies(own)[endpoint.name],
			{
				"x-original-url": `/orgs/${at(endpoint, other)}`,
				"x-rewrite-url": `/orgs/${at(endpoint, other)}`,
				"x-forwarded-host": "evil.test",
			},
		);
		expect(added.status).toBe(endpoint.writes ? 403 : 200);
		silent(added.text, endpoint.name);
		const two = `${cookies.get("ann")}; ${cookies.get("bob")}`;
		const both = await call(
			"ann",
			endpoint.method,
			at(endpoint, own),
			bodies(own)[endpoint.name],
			{ cookie: two },
		);
		expect(both.status, endpoint.name).toBe(401);
	}
	expect((await held("acme")) === before[0], "acme changed").toBe(true);
	expect((await held("globex")) === before[1], "globex changed").toBe(true);
	// The same org in other letters is that org, for the check and for the row.
	const { boards: mine } = await ok("ann", "GET", "%61cme/v1/boards");
	expect(JSON.stringify(mine)).toContain(own.board);
	silent(JSON.stringify(mine), "%61cme");
	const { board } = await newBoard("ann", "%61cme");
	const [row] = await db.sql`SELECT org_id FROM board WHERE id = ${board.id}`;
	expect(row.org_id).toBe("acme");
	// Who may only follow changes gets none of the tracker's.
	const follow = async (query: string) => {
		const path = `acme/v1/shape?table=sync_probe&${query}`;
		const shape = await call("sam", "GET", path);
		expect(shape.status, shape.text).toBe(200);
		expect(shape.text).not.toContain("tracker:");
		return shape;
	};
	const { headers } = await follow("offset=-1");
	const late = await newBoard("ann", "acme");
	const next = await follow(
		`offset=${headers.get("electric-offset")}&handle=${headers.get("electric-handle")}`,
	);
	expect(next.headers.get("electric-offset")).not.toBe(
		headers.get("electric-offset"),
	);
	expect(next.text).not.toContain(late.board.id);
});

test("a request that names somebody else than it comes from is refused before anything is asked or read", async () => {
	const own = await seed("ann", "acme");
	const none = new Proxy(() => {}, {
		apply: () => {
			throw new Error("asked the database");
		},
		get: () => {
			throw new Error("asked the database");
		},
	}) as unknown as typeof db.sql;
	const dry = serve(none, authz);
	const as = (name: string) => ({ "x-stellarc-principal": name });
	try {
		for (const endpoint of ENDPOINTS) {
			const what = endpoint.name;
			const ask = (person: string, headers: Headers_, handler = web.handler) =>
				call(
					person,
					endpoint.method,
					at(endpoint, own),
					// What the check lets through must not get far.
					endpoint.method === "GET" ? undefined : "{",
					headers,
					handler,
				);
			for (const name of ["ben", "ANN", ""]) {
				const answer = await ask("ann", as(name), dry.handler);
				expect(answer.status, `${what} as "${name}"`).toBe(412);
				expect(answer.body._tag).toBe("OtherPerson");
				expect(answer.text).not.toContain("ann");
			}
			// A token is somebody's, too.
			const authorization = await bearer("ann");
			const agent = { authorization, cookie: undefined, origin: undefined };
			expect((await ask("ann", { ...agent, ...as("ben") })).status).toBe(412);
			// Named rightly or not at all, it is as ever.
			const passed = bodies(own)[what] === undefined ? 200 : 400;
			for (const headers of [as("ann"), {}, agent, { ...agent, ...as("ann") }])
				if (endpoint.method !== "DELETE")
					expect((await ask("ann", headers)).status, what).toBe(passed);
			// Who may not ask at all learns nothing new.
			expect((await ask("sam", as("ann"))).status, what).toBe(
				endpoint.open ? 412 : 403,
			);
			expect((await ask("nobody", as("ann"))).status, what).toBe(401);
		}
	} finally {
		await dry.dispose();
	}
});

test("a list shows nothing of an org that got the same id meanwhile", async () => {
	const own = await seed("ann", "acme");
	let asked: Promise<{ status: number; text: string }[]> | undefined;
	await db.sql.begin(async (tx) => {
		// Each list has found its board or ticket, and waits for the rows.
		await tx`LOCK TABLE status, ticket_label, comment`;
		asked = Promise.all(
			[
				`boards/${own.board}/statuses`,
				`boards/${own.board}/tickets`,
				`tickets/${own.ticket}/comments`,
			].map((path) => call("ann", "GET", `acme/v1/${path}`)),
		);
		for (let waits = 0; waits < 3; await Bun.sleep(20))
			[{ waits }] =
				await tx`SELECT count(*)::int AS waits FROM pg_locks WHERE NOT granted`;
		// As an import does for a board that moved to another org.
		await tx`DELETE FROM ticket WHERE id = ${own.ticket}`;
		await tx`DELETE FROM board WHERE id = ${own.board}`;
		await tx`INSERT INTO board (id, org_id, name, ticket_key, created_by)
			VALUES (${own.board}, 'globex', 'Theirs', 'THEIRS', 'bob')`;
		await tx`INSERT INTO status (id, org_id, board_id, name)
			VALUES (${own.status}, 'globex', ${own.board}, 'Theirs')`;
		await tx`INSERT INTO ticket (id, org_id, board_id, status_id, key, number, title, created_by)
			VALUES (${own.ticket}, 'globex', ${own.board}, ${own.status}, 'THEIRS', 1, 'Theirs', 'bob')`;
		await tx`INSERT INTO comment (id, org_id, ticket_id, body, created_by)
			VALUES (${own.comment}, 'globex', ${own.ticket}, 'Theirs', 'bob')`;
	});
	for (const { status, text } of (await asked) ?? []) {
		expect(status, text).toBe(200);
		expect(text).not.toContain("Theirs");
	}
	expect(await asked).toHaveLength(3);
}, 20_000);

test("who is refused costs no query, and the body is not read", async () => {
	const own = await seed("ann", "acme");
	const none = new Proxy(() => {}, {
		apply: () => {
			throw new Error("asked the database");
		},
		get: () => {
			throw new Error("asked the database");
		},
	}) as unknown as typeof db.sql;
	const dry = serve(none, authz);
	try {
		for (const endpoint of ENDPOINTS)
			for (const [person, status] of [
				["sam", 403],
				["nobody", 401],
			] as const) {
				// Whether she may is asked together with what the body says.
				if (endpoint.open && person === "sam") continue;
				const cookie = cookies.get(person);
				const writes = endpoint.method !== "GET";
				const request = new Request(`${ORIGIN}/orgs/${at(endpoint, own)}`, {
					method: endpoint.method,
					headers: {
						host: "kernel.test",
						"sec-fetch-site": "same-origin",
						"content-type": "application/json",
						...(writes ? { origin: ORIGIN } : {}),
						...(cookie ? { cookie } : {}),
					},
					body: writes ? "{" : undefined,
				});
				const response = await dry.handler(request);
				expect(response.status, endpoint.name).toBe(status);
				expect(request.bodyUsed, endpoint.name).toBe(false);
			}
		// It would have been noticed.
		const asked = await call(
			"ann",
			"GET",
			"acme/v1/boards",
			undefined,
			{},
			dry.handler,
		);
		expect(asked.status).toBe(500);
	} finally {
		await dry.dispose();
	}
});

const EVENTS: Record<string, string> = {
	"boards.create": "board-created",
	"boards.update": "board-updated",
	"statuses.create": "status-created",
	"statuses.update": "status-updated",
	"statuses.delete": "status-deleted",
	"tickets.create": "ticket-created",
	"tickets.update": "ticket-updated",
	"tickets.move": "ticket-moved",
	"tickets.delete": "ticket-deleted",
	"tickets.addLabel": "ticket-label-added",
	"tickets.removeLabel": "ticket-label-removed",
	"labels.create": "label-created",
	"labels.update": "label-updated",
	"labels.delete": "label-deleted",
	"comments.create": "comment-created",
	"comments.update": "comment-updated",
	"comments.delete": "comment-deleted",
	"views.create": "view-created",
	"views.update": "view-updated",
	"views.delete": "view-deleted",
};

test("every write answers with its txid, and its event is in the same transaction", async () => {
	const own = await seed("ann", "acme");
	for (const endpoint of ENDPOINTS.filter(({ writes }) => writes)) {
		const [{ seq }] =
			await db.sql`SELECT seq FROM org_event_counter WHERE org = 'acme'`;
		// Its own, or the deletes before it would leave nothing to delete.
		const ids =
			endpoint.method === "DELETE" && endpoint.name !== "tickets.removeLabel"
				? await seed("ann", "acme")
				: own;
		if (endpoint.name === "statuses.delete")
			await ok("ann", "DELETE", `acme/v1/tickets/${ids.ticket}`);
		const answer = await ok(
			"ann",
			endpoint.method,
			at(endpoint, ids),
			bodies(ids)[endpoint.name],
		);
		const events = await db.sql`
			SELECT plugin_type, actor, payload, txid::int AS txid FROM event
			WHERE org = 'acme' AND seq > ${seq} ORDER BY seq DESC`;
		const { txid, ...what } = answer;
		expect(events[0], endpoint.name).toEqual({
			plugin_type: `tracker:${EVENTS[endpoint.name]}`,
			actor: "ann",
			payload: what,
			txid,
		});
		expect(events.filter((event) => event.txid === txid)).toHaveLength(1);
		const [written] = await db.sql`
			SELECT count(*)::int AS rows FROM board WHERE xmin::text = ${String(txid)}`;
		if (endpoint.name.startsWith("boards.")) expect(written.rows).toBe(1);
	}
});

test("a failed write leaves neither row nor event, and does not say why", async () => {
	const own = await seed("ann", "acme");
	const { status: empty } = await ok(
		"ann",
		"POST",
		`acme/v1/boards/${own.board}/statuses`,
		{ name: "Empty" },
	);
	const before = await held("acme");
	const logs = (["log", "error", "group"] as const).map((to) =>
		spyOn(console, to),
	);
	// The event cannot be written, after the row was.
	await db.sql`ALTER TABLE event ADD CONSTRAINT no_event CHECK (plugin_type NOT LIKE 'tracker:%') NOT VALID`;
	try {
		for (const endpoint of ENDPOINTS.filter(({ writes }) => writes)) {
			const ids =
				endpoint.name === "statuses.delete"
					? { ...own, status: empty.id }
					: own;
			const failed = await call(
				"ann",
				endpoint.method,
				at(endpoint, ids),
				bodies(own)[endpoint.name],
			);
			expect(failed.status, endpoint.name).toBe(500);
			expect(failed.body).toEqual({
				_tag: "InternalError",
				message: "Internal server error",
			});
		}
	} finally {
		await db.sql`ALTER TABLE event DROP CONSTRAINT no_event`;
	}
	// The log says which kind of error, and nothing the driver said.
	const logged = JSON.stringify(logs.map(({ mock }) => mock.calls));
	for (const log of logs) log.mockRestore();
	expect(logged).toContain("23514");
	expect(logged).not.toContain("no_event");
	// Refused, once the work was under way.
	const [{ name }] =
		await db.sql`SELECT name FROM board WHERE id = ${own.board}`;
	const taken = await call("ann", "POST", "acme/v1/boards", {
		name,
		prefix: "T",
	});
	expect(taken.status).toBe(409);
	expect(taken.body).toEqual({
		_tag: "Conflict",
		message: "That name is taken",
	});
	const full = await call("ann", "DELETE", `acme/v1/statuses/${own.status}`);
	expect(full.body).toEqual({
		_tag: "Conflict",
		message: "Tickets are in that status",
	});
	expect((await held("acme")) === before, "acme changed").toBe(true);
});

test("two people moving tickets in one column at once leave one order, and no error", async () => {
	const { board, statuses } = await newBoard("ann", "acme");
	const [from, to] = statuses;
	const ids: string[] = [];
	for (let i = 0; i < 12; i++)
		ids.push((await newTicket("ann", "acme", from.id)).id);
	for (let round = 0; round < 5; round++) {
		const moves = await Promise.all(
			ids.flatMap((id, i) =>
				["ann", "ben"].map((person, who) =>
					call(person, "POST", `acme/v1/tickets/${id}/move`, {
						statusId: (i + who + round) % 3 ? to.id : from.id,
						position: (i * 7 + who * 5 + round) % 12,
					}),
				),
			),
		);
		expect(moves.map(({ status }) => status)).toEqual(Array(24).fill(200));
		const { tickets } = await ok(
			"ann",
			"GET",
			`acme/v1/boards/${board.id}/tickets`,
		);
		expect(tickets).toHaveLength(12);
		const places = tickets.map(
			(t: typeof Ticket.Type) => `${t.statusId} ${t.position}`,
		);
		expect(new Set(places).size, "no two in one place").toBe(12);
	}
	// And one after the other it is exactly the order that was asked for.
	const column = async () =>
		(
			await db.sql`SELECT id FROM ticket WHERE status_id = ${to.id} ORDER BY position`
		).map(({ id }) => id);
	for (const id of ids)
		await ok("ann", "POST", `acme/v1/tickets/${id}/move`, {
			statusId: to.id,
			position: 1_000_000,
		});
	expect(await column()).toEqual(ids);
	await ok("ben", "POST", `acme/v1/tickets/${ids[9]}/move`, {
		statusId: to.id,
		position: 2,
	});
	const order = ids.filter((_, i) => i !== 9);
	order.splice(2, 0, ids[9]);
	expect(await column()).toEqual(order);
});

test("numbers are the server's: one each under load, none twice, and past an import's", async () => {
	const boards = [
		await newBoard("ann", "acme", "NUM"),
		await newBoard("ben", "acme", "NUM"),
	];
	const made = await Promise.all(
		Array.from({ length: 40 }, (_, i) =>
			newTicket(i % 2 ? "ann" : "ben", "acme", boards[i % 2].statuses[0].id),
		),
	);
	expect(made.map(({ number }) => number).sort((a, b) => a - b)).toEqual(
		Array.from({ length: 40 }, (_, i) => i + 1),
	);
	const last = made.find(({ number }) => number === 40);
	await ok("ann", "DELETE", `acme/v1/tickets/${last?.id}`);
	const status = boards[0].statuses[0].id;
	expect((await newTicket("ann", "acme", status)).number).toBe(41);
	await db.sql`
		INSERT INTO ticket(id, org_id, board_id, status_id, key, number, title, import_source, created_by)
		VALUES ('imported', 'acme', ${boards[0].board.id}, ${status}, 'NUM', 500, 'Imported', 'kaneo:1', 'ann')`;
	const after = await newTicket("ann", "acme", status);
	expect([after.prefix, after.number]).toEqual(["NUM", 501]);
	// Also when the import's last one is deleted before a new one is made.
	await db.sql`
		INSERT INTO ticket(id, org_id, board_id, status_id, key, number, title, import_source, created_by)
		VALUES ('imported2', 'acme', ${boards[0].board.id}, ${status}, 'NUM', 600, 'Imported', 'kaneo:2', 'ann')`;
	await ok("ann", "DELETE", "acme/v1/tickets/imported2");
	expect((await newTicket("ann", "acme", status)).number).toBe(601);
	// Another org counts for itself.
	const theirs = await newBoard("bob", "globex", "NUM");
	expect((await newTicket("bob", "globex", theirs.statuses[0].id)).number).toBe(
		1,
	);
});

test("a status that is deleted while a ticket comes in: one of the two is refused", async () => {
	const { board } = await newBoard("ann", "acme");
	for (let i = 0; i < 10; i++) {
		const { status } = await ok(
			"ann",
			"POST",
			`acme/v1/boards/${board.id}/statuses`,
			{ name: `Going ${i}` },
		);
		const [made, gone] = await Promise.all([
			call("ann", "POST", `acme/v1/boards/${board.id}/tickets`, {
				statusId: status.id,
				title: "In time?",
			}),
			call("ben", "DELETE", `acme/v1/statuses/${status.id}`),
		]);
		expect([
			[200, 409],
			[404, 200],
		]).toContainEqual([made.status, gone.status]);
	}
});

test("a request is checked and bounded, and a refusal has the shared shape", async () => {
	const own = await seed("ann", "acme");
	const before = await held("acme");
	const tickets = `acme/v1/boards/${own.board}/tickets`;
	const ticket = `acme/v1/tickets/${own.ticket}`;
	const fresh = { statusId: own.status, title: "Fresh" };
	const views = `acme/v1/boards/${own.board}/views`;
	const view = `acme/v1/views/${own.view}`;
	const saved = { name: "Fresh", kind: "list", filters: [], display: {} };
	const due = { field: "due", values: ["week"] };
	const bad: [string, string, unknown][] = [
		["POST", "acme/v1/boards", {}],
		["POST", "acme/v1/boards", { name: "  ", prefix: "T" }],
		["POST", "acme/v1/boards", { name: "x".repeat(101), prefix: "T" }],
		["POST", "acme/v1/boards", { name: "x", prefix: "t-1" }],
		["PATCH", `acme/v1/boards/${own.board}`, {}],
		["PATCH", `acme/v1/boards/${own.board}`, { owner: "ann" }],
		["PATCH", `acme/v1/boards/${own.board}`, { position: -1 }],
		["PATCH", `acme/v1/statuses/${own.status}`, { color: "red" }],
		["PATCH", `acme/v1/statuses/${own.status}`, { finished: null }],
		["POST", tickets, { ...fresh, title: "x".repeat(501) }],
		["POST", tickets, { ...fresh, title: "a\0b" }],
		["POST", tickets, { ...fresh, title: "half \ud83d" }],
		["POST", tickets, { ...fresh, title: "\ude00 half" }],
		["POST", tickets, { ...fresh, description: "x".repeat(50_001) }],
		["POST", tickets, { ...fresh, priority: "asap" }],
		["POST", tickets, { ...fresh, startDate: "2026-02-30" }],
		["POST", tickets, { ...fresh, startDate: "0000-01-01" }],
		["POST", tickets, { ...fresh, assigneeId: "ann@example.com" }],
		[
			"POST",
			tickets,
			{ ...fresh, startDate: "2026-02-02", dueDate: "2026-02-01" },
		],
		["POST", `${ticket}/move`, { statusId: own.status, position: 1.5 }],
		["POST", `${ticket}/comments`, { body: "" }],
		["POST", views, { ...saved, name: " " }],
		["POST", views, { ...saved, kind: "agentwork" }],
		["POST", views, { name: "Fresh", kind: "list" }],
		["POST", views, { ...saved, display: { order: "random" } }],
		["PATCH", view, {}],
		["PATCH", view, { boardId: own.board }],
		["PATCH", view, { display: { hideEmpty: "yes" } }],
		// What it can't keep must not be lost in silence: it would show more.
		["PATCH", view, { filters: [{ field: "milestone", values: ["x"] }] }],
		["PATCH", view, { filters: [{ field: "due", values: [] }] }],
		["PATCH", view, { filters: [{ field: "due", values: [7] }] }],
		["PATCH", view, { filters: [{ field: "due", values: ["a\0b"] }] }],
		["PATCH", view, { filters: [due, due] }],
		[
			"PATCH",
			view,
			{ filters: [{ field: "label", values: Array(51).fill("x") }] },
		],
		[
			"PATCH",
			view,
			{ filters: [{ field: "label", values: ["x".repeat(201)] }] },
		],
		["POST", tickets, "{"],
		["GET", `${tickets}?cursor=%27`, undefined],
		["GET", "acme/v1/tickets/a%00b", undefined],
	];
	for (const [method, path, body] of bad) {
		const {
			status,
			body: said,
			headers,
		} = await call("ann", method, path, body);
		const what = `${path} ${JSON.stringify(body)?.slice(0, 80)}`;
		expect(status, what).toBe(400);
		expect(Object.keys(said), what).toEqual(["_tag", "message"]);
		expect(said._tag).toBe("BadRequest");
		expect(said.message.length).toBeLessThanOrEqual(500);
		expect(headers.get("cache-control")).toBe("no-store");
	}
	const huge = await call("ann", "POST", tickets, {
		...fresh,
		description: "x".repeat(600_000),
	});
	expect([huge.status, huge.body._tag]).toEqual([413, "TooLarge"]);
	const form = await call("ann", "POST", tickets, "title=x", {
		"content-type": "text/plain",
	});
	expect([form.status, form.body._tag]).toEqual([400, "BadRequest"]);
	expect((await held("acme")) === before, "a refusal wrote something").toBe(
		true,
	);
	// Only one of the two dates is sent: it must fit the other.
	await ok("ann", "PATCH", ticket, { startDate: "2026-02-02" });
	const early = await call("ann", "PATCH", ticket, { dueDate: "2026-02-01" });
	expect(early.status).toBe(400);
	await ok("ann", "PATCH", ticket, { startDate: null });
	// Another board's status, in one's own org.
	const { statuses } = await newBoard("ann", "acme");
	const elsewhere = { statusId: statuses[0].id, position: 0 };
	const moved = await call("ann", "POST", `${ticket}/move`, elsewhere);
	expect(moved.status).toBe(400);
	// The longest there may be, in the widest script.
	const long = `${"漢".repeat(49_998)}😀`;
	const { ticket: wide } = await ok("ann", "PATCH", ticket, {
		description: long,
	});
	expect(wide.description).toBe(long);
});

test("boards, statuses, labels and comments do what they are for", async () => {
	const { board, statuses } = await newBoard("ann", "acme");
	expect(
		statuses.map(({ name, position, finished }) => [name, position, finished]),
	).toEqual([
		["Backlog", 0, false],
		["To do", 1, false],
		["In progress", 2, false],
		["In review", 3, false],
		["Done", 4, true],
	]);
	expect(board).toMatchObject({ createdBy: "ann", archivedAt: null });

	const second = await newBoard("ann", "acme");
	const path = `acme/v1/boards/${second.board.id}`;
	await ok("ben", "PATCH", path, { position: 0, name: "First of all" });
	const shown = async () =>
		(await ok("rea", "GET", "acme/v1/boards")).boards.filter(
			(b: typeof Board.Type) => !b.archivedAt,
		);
	expect((await shown())[0]).toMatchObject({
		name: "First of all",
		position: 0,
		description: "",
	});
	const { board: gone } = await ok("ann", "PATCH", path, { archived: true });
	expect(gone.archivedAt).toBeString();
	const again = await ok("ann", "PATCH", path, { archived: true });
	expect(again.board.archivedAt).toBe(gone.archivedAt);
	expect((await shown())[0].id).not.toBe(second.board.id);
	// Meanwhile another board gets its place.
	await ok("ann", "PATCH", `acme/v1/boards/${board.id}`, { position: 0 });
	await ok("ann", "PATCH", path, { archived: false });
	expect((await shown())[0].id).toBe(second.board.id);
	const places = (await shown()).map((b: typeof Board.Type) => b.position);
	expect(new Set(places).size).toBe(places.length);

	const of = `acme/v1/boards/${board.id}/statuses`;
	const { status } = await ok("ann", "POST", of, { name: "Blocked" });
	expect(status).toMatchObject({ position: 5, color: null, finished: false });
	const { status: shipped } = await ok("ann", "POST", of, {
		name: "Shipped",
		finished: true,
	});
	expect(shipped.finished).toBe(true);
	const set = async (fields: object) =>
		(await ok("ann", "PATCH", `acme/v1/statuses/${shipped.id}`, fields)).status
			.finished;
	// It changes only when it is named.
	expect(await set({ name: "Sent" })).toBe(true);
	expect(await set({ finished: false })).toBe(false);
	expect(await set({ finished: true })).toBe(true);
	const listed = (await ok("rea", "GET", of)).statuses;
	expect(listed.at(-1)).toMatchObject({ name: "Sent", finished: true });
	await ok("ann", "DELETE", `acme/v1/statuses/${shipped.id}`);
	await ok("ann", "PATCH", `acme/v1/statuses/${status.id}`, { position: 1 });
	await ok("ann", "DELETE", `acme/v1/statuses/${statuses[4].id}`);
	const left = (await ok("rea", "GET", of)).statuses;
	expect(left.map((s: typeof Status.Type) => s.name)).toEqual([
		"Backlog",
		"Blocked",
		"To do",
		"In progress",
		"In review",
	]);

	const ticket = await newTicket("ann", "acme", statuses[1].id);
	const at = `acme/v1/tickets/${ticket.id}`;
	const { label } = await ok("ann", "POST", "acme/v1/labels", {
		name: "Bug",
		color: "#ff0000",
	});
	const put = `${at}/labels/${label.id}`;
	await ok("ann", "PUT", put);
	expect((await ok("ann", "PUT", put)).ticket.labelIds).toEqual([label.id]);
	expect((await ok("ann", "DELETE", put)).ticket.labelIds).toEqual([]);
	await ok("ann", "PUT", put);
	await ok("ann", "DELETE", `acme/v1/labels/${label.id}`);
	expect((await ok("rea", "GET", at)).ticket.labelIds).toEqual([]);

	const changed = await ok("ben", "PATCH", at, {
		assigneeId: "ann",
		priority: "high",
		startDate: "2026-02-01",
		dueDate: "2026-02-28",
	});
	expect(changed.ticket).toMatchObject({
		title: "A ticket",
		assigneeId: "ann",
		priority: "high",
		startDate: "2026-02-01",
		dueDate: "2026-02-28",
		createdBy: "ann",
	});
	const cleared = await ok("ben", "PATCH", at, { assigneeId: null });
	expect(cleared.ticket).toMatchObject({ assigneeId: null, priority: "high" });

	const { comment } = await ok("ann", "POST", `${at}/comments`, { body: "Hm" });
	const mine = `acme/v1/comments/${comment.id}`;
	for (const [method, body] of [["PATCH", { body: "Ha" }], ["DELETE"]] as const)
		expect((await call("ben", method, mine, body)).status).toBe(403);
	await ok("ann", "PATCH", mine, { body: "Better" });
	const { comments, next } = await ok("rea", "GET", `${at}/comments`);
	expect(next).toBeNull();
	expect(comments).toMatchObject([{ body: "Better", createdBy: "ann" }]);
	await ok("ann", "DELETE", mine);
	expect((await ok("rea", "GET", `${at}/comments`)).comments).toEqual([]);
});

test("a saved view is everybody's who may read the tickets, and outlives what it names", async () => {
	const { board, statuses } = await newBoard("ann", "acme");
	const { label } = await ok("ann", "POST", "acme/v1/labels", { name: "Old" });
	const of = `acme/v1/boards/${board.id}/views`;
	const filters = [
		{ field: "status", values: [statuses[0].id, statuses[1].id] },
		{ field: "label", values: [label.id] },
		// Me, whoever looks. Nobody's id, and one that an import left.
		{ field: "assignee", values: ["@me", "gone", "kaneo:unknown"] },
	];
	const display = { order: "priority", hideFinished: true };
	const { view } = await ok("ann", "POST", of, {
		name: "Mine",
		kind: "list",
		filters,
		display,
	});
	expect(view).toMatchObject({
		boardId: board.id,
		name: "Mine",
		kind: "list",
		filters,
		display,
		createdBy: "ann",
	});
	const at = `acme/v1/views/${view.id}`;
	const listed = async () =>
		(await ok("rea", "GET", "acme/v1/views")).views.filter(
			(v: { boardId: string }) => v.boardId === board.id,
		);
	expect(await listed()).toEqual([view]);

	// What it names goes, and it stays as it was.
	await ok("ann", "DELETE", `acme/v1/statuses/${statuses[0].id}`);
	await ok("ann", "DELETE", `acme/v1/labels/${label.id}`);
	expect(await listed()).toEqual([view]);
	// Somebody else changes one thing of it, and the rest is not touched.
	const { view: renamed } = await ok("ben", "PATCH", at, { name: "Ours" });
	expect(renamed).toMatchObject({ name: "Ours", kind: "list", filters });
	expect(renamed.createdBy).toBe("ann");
	// One outdated value is taken out while another is still in it.
	const fewer = filters.slice(0, 2);
	const { view: changed } = await ok("ben", "PATCH", at, {
		kind: "calendar",
		filters: fewer,
		display: {},
	});
	expect(changed).toMatchObject({
		name: "Ours",
		kind: "calendar",
		filters: fewer,
		display: {},
	});
	const { view: bare } = await ok("ben", "PATCH", at, { filters: [] });
	expect(bare.filters).toEqual([]);

	// A name once per board, and another board has its own.
	const same = { name: "Ours", kind: "board", filters: [], display: {} };
	const taken = await call("ann", "POST", of, same);
	expect([taken.status, taken.body.message]).toEqual([
		409,
		"That name is taken",
	]);
	const other = await newBoard("ann", "acme");
	await ok("ann", "POST", `acme/v1/boards/${other.board.id}/views`, same);

	// The newest last. One that a later version left here is no trouble.
	const { view: second } = await ok("ann", "POST", of, { ...same, name: "B" });
	expect((await listed()).map((v: { id: string }) => v.id)).toEqual([
		view.id,
		second.id,
	]);
	await db.sql`UPDATE board_view SET kind = 'galaxy',
		filters = '[{"field": "mood", "values": ["good"]}]', display = '{"order": "mood"}'
		WHERE id = ${view.id}`;
	expect((await listed())[0]).toMatchObject({
		kind: "galaxy",
		filters: [{ field: "mood", values: ["good"] }],
		display: { order: "mood" },
	});
	await ok("ann", "DELETE", at);
	expect(await listed()).toHaveLength(1);
});

test("a saved view that was changed meanwhile is not replaced, if the request asks for that", async () => {
	const own = await seed("ann", "acme");
	const at = `acme/v1/views/${own.view}`;
	const patch = (person: string, body: object, path = at) =>
		call(person, "PATCH", path, body);
	const version = async () =>
		(
			(await ok("ann", "GET", "acme/v1/views")).views as {
				id: string;
				updatedAt: string;
			}[]
		).find(({ id }) => id === own.view)?.updatedAt as string;
	const first = await version();
	const ours = await patch("ann", { name: "Ours", ifVersion: first });
	expect([ours.status, ours.body.view.name]).toEqual([200, "Ours"]);
	const second = await version();
	expect(ours.body.view.updatedAt).toBe(second);

	// Made from the one before, or from one that never was.
	const before = await held("acme");
	const later = new Date(Date.parse(second) + 1).toISOString();
	for (const ifVersion of [first, later]) {
		const { status, body } = await patch("ben", { kind: "board", ifVersion });
		expect([status, body]).toEqual([
			409,
			{ _tag: "Changed", message: "It was changed meanwhile" },
		]);
	}
	// The version alone is nothing to change, and nonsense is no version.
	for (const body of [
		{ ifVersion: second },
		{ name: "x", ifVersion: "soon" },
		{ name: "x", ifVersion: null },
	])
		expect((await patch("ann", body)).status).toBe(400);
	expect(await held("acme")).toBe(before);
	// Another org learns nothing by it: not even that there is such a view.
	for (const ifVersion of [first, second]) {
		const { status, body } = await patch(
			"bob",
			{ name: "x", ifVersion },
			`globex/v1/views/${own.view}`,
		);
		expect([status, body._tag]).toEqual([404, "NotFound"]);
	}
	expect(await held("acme")).toBe(before);

	// Who doesn't ask for it replaces what is there.
	expect((await patch("ben", { kind: "board" })).status).toBe(200);
	// Of two at once from the same version, one is refused.
	const same = await version();
	const both = await Promise.all(
		["A", "B"].map((name) => patch("ann", { name, ifVersion: same })),
	);
	expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
});

test("the text of a ticket or a comment that was changed meanwhile is not replaced, if the request asks for that", async () => {
	const own = await seed("ann", "acme");
	for (const [kind, id, field, others] of [
		["ticket", own.ticket, "title", "ben"],
		["ticket", own.ticket, "description", "ben"],
		// Only its author may change it, so from two windows.
		["comment", own.comment, "body", "ann"],
	] as const) {
		const patch = (person: string, body: object, org = "acme") =>
			call(person, "PATCH", `${org}/v1/${kind}s/${id}`, body);
		const version = async () =>
			(
				await db.sql`SELECT updated_at AS at FROM ${db.sql(kind)} WHERE id = ${id}`
			)[0].at as Date;
		const first = await version();
		const ours = await patch("ann", { [field]: "Ours", ifVersion: first });
		expect([ours.status, ours.body[kind][field]]).toEqual([200, "Ours"]);
		const second = ours.body[kind].updatedAt as string;
		expect(second).toBe((await version()).toISOString());

		const before = await held("acme");
		const later = new Date(Date.parse(second) + 1);
		for (const ifVersion of [first, later]) {
			const { status, body } = await patch(others, { [field]: "x", ifVersion });
			expect([status, body]).toEqual([
				409,
				{ _tag: "Changed", message: "It was changed meanwhile" },
			]);
		}
		for (const body of [
			{ ifVersion: second },
			{ [field]: "x", ifVersion: "soon" },
			{ [field]: "x", ifVersion: null },
		])
			expect((await patch("ann", body)).status).toBe(400);
		// Who may not change it learns nothing of its version.
		for (const ifVersion of [first, second]) {
			const other = await patch("bob", { [field]: "x", ifVersion }, "globex");
			expect([other.status, other.body._tag]).toEqual([404, "NotFound"]);
			if (kind !== "comment") continue;
			const reader = await patch("ben", { body: "x", ifVersion });
			expect([reader.status, reader.body._tag]).toEqual([403, "Forbidden"]);
		}
		expect(await held("acme")).toBe(before);

		// Who doesn't ask for it replaces what is there.
		expect((await patch("ann", { [field]: "Any" })).status).toBe(200);
		const same = await version();
		const both = await Promise.all(
			["A", "B"].map((text) =>
				patch("ann", { [field]: text, ifVersion: same }),
			),
		);
		expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
	}
});

test("every change of a ticket, a comment or a view is another version, however fast they come", async () => {
	const own = await seed("ann", "acme");
	const ticket = `acme/v1/tickets/${own.ticket}`;
	const label = `${ticket}/labels/${own.label}`;
	// Also when the clock was put back, or the last change is from this moment.
	for (const [kind, table, id, writes] of [
		[
			"ticket",
			"ticket",
			own.ticket,
			[
				["PATCH", ticket, { title: "Same" }],
				["POST", `${ticket}/move`, { statusId: own.status, position: 0 }],
				["PUT", label],
				["DELETE", label],
			],
		],
		[
			"comment",
			"comment",
			own.comment,
			[["PATCH", `acme/v1/comments/${own.comment}`, { body: "Same" }]],
		],
		[
			"view",
			"board_view",
			own.view,
			[["PATCH", `acme/v1/views/${own.view}`, { name: "Same" }]],
		],
	] as const)
		for (const last of ["1 hour", "0"]) {
			await db.sql`UPDATE ${db.sql(table)} SET updated_at = now() + ${last}::interval WHERE id = ${id}`;
			const [{ at }] =
				await db.sql`SELECT updated_at AS at FROM ${db.sql(table)} WHERE id = ${id}`;
			const versions = [at.getTime()];
			for (let n = 0; n < 20; n++)
				for (const [method, path, body] of writes)
					versions.push(
						Date.parse((await ok("ann", method, path, body))[kind].updatedAt),
					);
			expect(versions).toEqual([...new Set(versions)].sort((a, b) => a - b));
		}
});

test("an archived ticket is in no list and in no order, and still there by its id", async () => {
	const { board, statuses } = await newBoard("ann", "acme");
	const [{ id: first }, { id: second }] = statuses;
	const [a, old, b, c] = [
		await newTicket("ann", "acme", first),
		await newTicket("ann", "acme", first),
		await newTicket("ann", "acme", first),
		await newTicket("ann", "acme", first),
	].map(({ id }) => id);
	await db.sql`UPDATE ticket SET archived_at = now(), position = 50 WHERE id = ${old}`;
	const of = `acme/v1/boards/${board.id}/tickets`;
	const path = `acme/v1/tickets/${old}`;
	const shown = async (status: string) =>
		((await ok("ann", "GET", of)).tickets as (typeof Ticket.Type)[])
			.filter(({ statusId }) => statusId === status)
			.sort((one, other) => one.position - other.position)
			.map(({ id, position }) => [id, position]);
	const itself = async () =>
		(await ok("ann", "GET", path)).ticket as typeof Ticket.Type;
	expect(await shown(first)).toEqual([
		[a, 0],
		[b, 2],
		[c, 3],
	]);
	expect((await itself()).archivedAt).toBeTruthy();

	// An index counts what is shown, and a new ticket goes behind that.
	await ok("ann", "POST", `acme/v1/tickets/${c}/move`, {
		statusId: first,
		position: 1,
	});
	const { id: d } = await newTicket("ann", "acme", first);
	expect(await shown(first)).toEqual([
		[a, 0],
		[c, 1],
		[b, 2],
		[d, 3],
	]);

	// It is edited and talked about like any other, and stays archived.
	await ok("ann", "PATCH", path, { title: "Still here" });
	await ok("ann", "POST", `${path}/comments`, { body: "Still here" });
	expect((await ok("ann", "GET", `${path}/comments`)).comments).toHaveLength(1);
	const { id: other } = await newTicket("ann", "acme", second);
	await ok("ann", "POST", `${path}/move`, { statusId: second, position: 0 });
	expect(await itself()).toMatchObject({
		title: "Still here",
		statusId: second,
		position: 50,
		archivedAt: expect.any(String),
	});
	expect(await shown(second)).toEqual([[other, 0]]);

	// Its status cannot go, and the refusal says why the column looks empty.
	await ok("ann", "DELETE", `acme/v1/tickets/${other}`);
	const refused = await call("ann", "DELETE", `acme/v1/statuses/${second}`);
	expect(refused.status).toBe(409);
	expect(refused.text).toContain("Archived tickets are in that status");
	await ok("ann", "POST", `${path}/move`, { statusId: first, position: 0 });
	await ok("ann", "DELETE", `acme/v1/statuses/${second}`);
});

test("a long list comes in bounded pages that a move in between does not upset", async () => {
	const { board, statuses } = await newBoard("ann", "acme");
	await db.sql`
		INSERT INTO ticket(id, org_id, board_id, status_id, key, number, title, position, created_by)
		SELECT gen_random_uuid()::text, 'acme', ${board.id}, ${statuses[0].id}, 'LONG', n, 'Many', n, 'ann'
		FROM generate_series(1, 250) n`;
	const seen: string[] = [];
	const sizes: number[] = [];
	let cursor: string | null = "";
	while (cursor !== null) {
		const page: { tickets: (typeof Ticket.Type)[]; next: string | null } =
			await ok(
				"rea",
				"GET",
				`acme/v1/boards/${board.id}/tickets${cursor && `?cursor=${cursor}`}`,
			);
		sizes.push(page.tickets.length);
		seen.push(...page.tickets.map(({ id }) => id));
		cursor = page.next;
		await ok("ann", "POST", `acme/v1/tickets/${seen[0]}/move`, {
			statusId: statuses[0].id,
			position: 249,
		});
	}
	expect(sizes).toEqual([PAGE, PAGE, 50]);
	expect(new Set(seen).size).toBe(250);

	const ticket = `acme/v1/tickets/${seen[0]}/comments`;
	await db.sql`
		INSERT INTO comment(id, org_id, ticket_id, body, created_by)
		SELECT gen_random_uuid()::text, 'acme', ${seen[0]}, 'Many', 'ann'
		FROM generate_series(1, ${PAGE + 1})`;
	const first = await ok("rea", "GET", ticket);
	expect(first.comments).toHaveLength(PAGE);
	const rest = await ok("rea", "GET", `${ticket}?cursor=${first.next}`);
	expect([rest.comments.length, rest.next]).toEqual([1, null]);
});

test("any member learns who is in the org, once asked, and nothing more about them", async () => {
	issuer.resetCaches();
	const before = await held("acme");
	const who = (person: string, body: unknown, org = "acme") =>
		call(person, "POST", `${org}/v1/principals`, body);
	const ann = {
		id: "ann",
		name: "Ann Archer",
		picture: "https://pictures.test/ann.png",
		active: true,
	};
	const cy = { id: "cy", name: "Cy Gone", picture: null, active: false };
	const bot = { id: "agent:bot", name: "Bot", picture: null, active: true };
	// One question, with no live decision before it: he may do nothing here.
	asked.length = 0;
	const first = await who("gus", { ids: ["cy", "ann", "agent:bot", "ann"] });
	expect(first.status, first.text).toBe(200);
	expect(first.body).toEqual({ principals: [bot, ann, cy], next: null });
	expect(asked.map(({ path }) => path)).toEqual(["/v1/decisions/principals"]);
	expect(asked[0].body.ids).toEqual(["agent:bot", "user:ann", "user:cy"]);
	expect(first.headers.get("cache-control")).toBe("no-store");
	expect(first.headers.get("x-stellarc-principal")).toBe("gus");
	// What tickets hold besides people's ids is nobody's, and takes nobody along.
	const others = [
		"kaneo:unknown",
		"kaneo:ann",
		"github:some one",
		"user:ann",
		"service:x",
		"agent:",
		"",
		"x".repeat(128),
		"bob",
	];
	expect((await who("gus", { ids: [...others, "ann"] })).body).toEqual({
		principals: [ann],
		next: null,
	});
	expect(asked.at(-1)?.body.ids).toEqual(["user:ann", "user:bob"]);
	// With none left, Stellarc Auth still says whether he may ask.
	const none = { ids: ["kaneo:unknown"] };
	expect((await who("gus", none)).body).toEqual({ principals: [], next: null });
	expect((await who("gus", none, "globex")).status).toBe(403);
	expect((await who("nobody", none)).status).toBe(401);

	const page = (await who("gus", {})).body;
	expect(page).toEqual({ principals: [bot, ann], next: "page-2" });
	expect((await who("gus", { cursor: page.next })).body).toEqual({
		principals: [cy],
		next: null,
	});
	// By token, without a browser.
	const script = {
		authorization: await bearer("gus"),
		cookie: undefined,
		origin: undefined,
		"sec-fetch-site": undefined,
	};
	const path = "acme/v1/principals";
	const byToken = await ok("", "POST", path, { ids: ["ann"] }, script);
	expect(byToken.principals).toEqual([ann]);

	const many = Array.from({ length: 101 }, (_, i) => `p${i}`);
	expect((await who("gus", { ids: many.slice(1) })).status).toBe(200);
	for (const wrong of [
		{ ids: many },
		{ ids: [] },
		{ ids: [7] },
		{ ids: "ann" },
		{ ids: ["ann"], cursor: "page-2" },
		{ cursor: "no cursor" },
		{ cursor: "" },
		"{",
	])
		expect((await who("gus", wrong)).status, JSON.stringify(wrong)).toBe(400);
	expect((await held("acme")) === before, "acme changed").toBe(true);
});

test("when Stellarc Auth can't say who somebody is, no name gets out and none is logged", async () => {
	const logs = (["log", "warn", "error", "group"] as const).map((to) =>
		spyOn(console, to),
	);
	try {
		for (const [answer, status, tag] of [
			[Response.json({}, { status: 503 }), 503, "Unavailable"],
			[
				Response.json({ error: "capacity" }, { status: 429 }),
				503,
				"Unavailable",
			],
			[Response.json({ principals: NAMED }), 503, "Unavailable"],
			[
				Response.json({ error: "session_not_live" }, { status: 401 }),
				401,
				"Unauthenticated",
			],
			[
				Response.json({ error: "user_banned" }, { status: 403 }),
				401,
				"Unauthenticated",
			],
			[
				Response.json({ error: "not_a_member" }, { status: 403 }),
				403,
				"Forbidden",
			],
			[
				Response.json({ error: "invalid_cursor" }, { status: 400 }),
				400,
				"BadRequest",
			],
		] as const) {
			issuer.resetCaches();
			trouble = answer;
			const said = await call("gus", "POST", "acme/v1/principals", {
				cursor: "old",
			});
			expect([said.status, said.body._tag]).toEqual([status, tag]);
			expect(said.text).not.toContain("Archer");
			expect(said.headers.get("x-stellarc-principal")).toBeNull();
			expect(said.headers.get("cache-control")).toBe("no-store");
		}
		trouble = undefined;
		issuer.resetCaches();
		const telemetry = TelemetryTest();
		const traced = serve(db.sql, authz, telemetry.layer);
		try {
			const path = "acme/v1/principals";
			const { text } = await call("gus", "POST", path, {}, {}, traced.handler);
			expect(text).toContain("Ann Archer");
			const spans = telemetry.spans.getFinishedSpans();
			const kept = JSON.stringify([
				logs.map(({ mock }) => mock.calls),
				spans.map((s) => [s.name, s.attributes, s.events, s.status]),
				telemetry.logs
					.getFinishedLogRecords()
					.map((l) => [l.body, l.attributes]),
			]);
			expect(kept).toContain("/orgs/:org/v1/principals");
			expect(kept).not.toMatch(/Archer|Cy Gone|pictures\.test/);
		} finally {
			await traced.dispose();
		}
	} finally {
		trouble = undefined;
		issuer.resetCaches();
		for (const log of logs) log.mockRestore();
	}
});

test("the client derived from the contract creates, moves and lists", async () => {
	/** What a browser adds by itself. */
	const fetchAs = (person: string) =>
		(async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			headers.set("host", "kernel.test");
			headers.set("sec-fetch-site", "same-origin");
			headers.set("cookie", cookies.get(person) ?? "");
			if (init?.method !== "GET") headers.set("origin", ORIGIN);
			return web.handler(new Request(input, { ...init, headers }));
		}) as typeof fetch;
	const make = HttpApiClient.make(TrackerApi, { baseUrl: ORIGIN });
	const params = { org: "acme" };
	const made = await Effect.runPromise(
		Effect.gen(function* () {
			const client = yield* make;
			const { board, statuses } = yield* client.boards.create({
				params,
				payload: { name: "By the client", prefix: "CLI" },
			});
			const at = { ...params, board: board.id };
			for (const title of ["One", "Two"])
				yield* client.tickets.create({
					params: at,
					payload: { title, statusId: statuses[0].id },
				});
			const before = yield* client.tickets.list({ params: at, query: {} });
			const two = before.tickets.find(({ title }) => title === "Two");
			const moved = yield* client.tickets.move({
				params: { ...params, ticket: two?.id ?? "" },
				payload: { statusId: statuses[2].id, position: 0 },
			});
			const after = yield* client.tickets.list({ params: at, query: {} });
			const missing = yield* Effect.flip(
				client.tickets.get({ params: { ...params, ticket: "none" } }),
			);
			return { statuses, moved, after, missing };
		}).pipe(
			Effect.provide(FetchHttpClient.layer),
			Effect.provideService(FetchHttpClient.Fetch, fetchAs("ann")),
		),
	);
	expect(made.moved.txid).toBeGreaterThan(0);
	expect(made.moved.ticket.createdAt).toBeInstanceOf(Date);
	expect(
		made.after.tickets
			.map((t) => [t.title, t.prefix, t.number, t.statusId])
			.sort(),
	).toEqual([
		["One", "CLI", 1, made.statuses[0].id],
		["Two", "CLI", 2, made.statuses[2].id],
	]);
	expect(made.missing).toMatchObject({ _tag: "NotFound" });
	const refused = await Effect.runPromise(
		Effect.flatMap(make, (client) =>
			Effect.flip(
				client.labels.create({ params, payload: { name: "Not by her" } }),
			),
		).pipe(
			Effect.provide(FetchHttpClient.layer),
			Effect.provideService(FetchHttpClient.Fetch, fetchAs("rea")),
		),
	);
	expect(refused).toMatchObject({ _tag: "Forbidden" });
	expect(Schema.isSchemaError(refused)).toBe(false);
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
/** A file as a browser gets it. */
const fetched = async (id: string, headers: Headers_ = {}) => {
	const got = await call(
		"rea",
		"GET",
		`acme/v1/files/${id}`,
		undefined,
		headers,
	);
	return { ...got, get: (name: string) => got.headers.get(name) ?? "" };
};

test("only what is a picture by its bytes is shown, and nothing in a file can run", async () => {
	const { ticket } = await seed("ann", "acme");
	const hex = (start: string) => Buffer.from(start.padEnd(40, "0"), "hex");
	const html = "<!doctype html><script>alert(1)</script>";
	for (const [bytes, name, type] of [
		[PNG, "a.png", "image/png"],
		[PNG, "a.html", "image/png"],
		[hex("ffd8ffe0"), "a.jpg", "image/jpeg"],
		[Buffer.from("GIF89a......"), "a.gif", "image/gif"],
		[Buffer.from("RIFF....WEBPVP8 "), "a.webp", "image/webp"],
		[hex("0000001c6674797061766966"), "a.avif", "image/avif"],
		// Each calls itself a picture that is shown.
		[html, "a.png", undefined],
		[
			'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
			"b.png",
			undefined,
		],
		[`\n${PNG.toString("latin1")}`, "c.png", undefined],
		[`GIF88a${html}`, "a.gif", undefined],
		[`RIFF....WAVE${html}`, "a.webp", undefined],
		["%PDF-1.7", "a.pdf", undefined],
		["x", "a.png", undefined],
	] as const) {
		const id = await newFile("acme", ticket, bytes, name);
		const { status, get } = await fetched(id);
		const what = `${name} ${String(bytes).slice(0, 20)}`;
		expect(status, what).toBe(200);
		expect(get("content-type"), what).toBe(type ?? "application/octet-stream");
		expect(get("content-disposition").split(";")[0], what).toBe(
			type ? "inline" : "attachment",
		);
		expect(get("x-content-type-options")).toBe("nosniff");
		expect(get("content-security-policy")).toBe(
			"default-src 'none'; frame-ancestors 'none'; sandbox",
		);
		expect(get("content-length")).toBe(String(Buffer.from(bytes).length));
	}
});

test("a file's name cannot break out of its header", async () => {
	const { ticket } = await seed("ann", "acme");
	for (const [name, plain, coded] of [
		["a b.pdf", "a b.pdf", "a%20b.pdf"],
		[
			'a"; filename="x.exe',
			"a_; filename=_x.exe",
			"a%22%3B%20filename%3D%22x.exe",
		],
		[
			"a\r\nset-cookie: x=1\r\n\r\n<b>",
			"a__set-cookie: x=1____<b>",
			"a__set-cookie%3A%20x%3D1____%3Cb%3E",
		],
		['a\\"b', "a__b", "a_%22b"],
		["../../etc/passwd", ".._.._etc_passwd", ".._.._etc_passwd"],
		["it's (1)*.txt", "it's (1)*.txt", "it%27s%20%281%29%2a.txt"],
		["100%41.txt", "100_41.txt", "100%2541.txt"],
		["漢字😀.png", "____.png", "%E6%BC%A2%E5%AD%97%F0%9F%98%80.png"],
		// Shown as txe.pdf, if the writing could turn round.
		["a\u202efdp.exe", "a_fdp.exe", "a_fdp.exe"],
		["", "file", "file"],
		["\u0001", "_", "_"],
		[
			`${"x".repeat(5_000)}.pdf`,
			`${"x".repeat(196)}.pdf`,
			`${"x".repeat(196)}.pdf`,
		],
		// Cut in the middle of a character.
		[
			`😀${"x".repeat(199)}`,
			`_${"x".repeat(199)}`,
			`%EF%BF%BD${"x".repeat(199)}`,
		],
	] as const) {
		const id = await newFile("acme", ticket, "text", name);
		const { status, get } = await fetched(id);
		expect(status, name).toBe(200);
		expect(get("content-disposition"), name).toBe(
			`attachment; filename="${plain}"; filename*=UTF-8''${coded}`,
		);
		expect(get("set-cookie")).toBe("");
	}
});

test("a browser keeps a file for one person, and asks each time", async () => {
	const { ticket } = await seed("ann", "acme");
	const id = await newFile("acme", ticket, PNG, "a.png");
	const { get } = await fetched(id);
	expect(get("cache-control")).toBe("private, no-cache");
	const etag = get("etag");
	expect(etag).toMatch(/^"[\w-]{43}"$/);
	for (const known of [etag, `W/${etag}`, `"x", ${etag}`, "*"]) {
		const again = await fetched(id, { "if-none-match": known });
		expect([again.status, again.text]).toEqual([304, ""]);
		for (const name of [
			"cache-control",
			"etag",
			"content-disposition",
			"x-content-type-options",
			"content-security-policy",
		])
			expect(again.get(name) || name).toBe(get(name));
	}
	expect((await fetched(id, { "if-none-match": '"x"' })).status).toBe(200);
	// All else is kept by nobody.
	const list = await call("rea", "GET", "acme/v1/boards");
	expect([list.status, list.headers.get("cache-control")]).toEqual([
		200,
		"no-store",
	]);
	// Knowing it opens nothing.
	const path = `acme/v1/files/${id}`;
	for (const [person, status] of [
		["sam", 403],
		["bob", 403],
		["nobody", 401],
	] as const) {
		const headers = { "if-none-match": etag };
		const refused = await call(person, "GET", path, undefined, headers);
		expect(refused.status, person).toBe(status);
		expect(refused.headers.get("cache-control")).toBe("no-store");
		expect(refused.headers.get("etag")).toBeNull();
	}
	// The same id with other bytes, as after another import.
	await db.sql`UPDATE file SET bytes = ${Buffer.concat([PNG, PNG])} WHERE id = ${id}`;
	expect((await fetched(id, { "if-none-match": etag })).status).toBe(200);
});
