import { Effect } from "effect";
import { parseActorRef } from "../../../packages/core-auth/src/identity";
import { appSession, liveSession, sessionKey } from "./app-sessions";
import {
	type Area,
	type Ask,
	type Client,
	callingApp,
	json,
	ORG,
	Refused,
	type Server,
} from "./area";
import { known, page } from "./conventions";
import { named, SNAPSHOT, type Sql, transaction } from "./db";
import { instanceId } from "./instance";

/** What a person may do now, and who else is in their org, asked by the app that
 * holds their user token or session key. */
export const area: Area = {
	restore: {},
	events: {
		"decision.deny": {
			says: "An app asked what someone may do or see, and was refused",
		},
	},
	routes: (server) => [
		{
			method: "POST",
			path: "/v1/decisions/authorization",
			deny: "decision.deny",
			caller: "app",
			answer: async (ask) => json(await decide(server, ask)),
		},
		{
			method: "POST",
			path: "/v1/decisions/orgs",
			deny: "decision.deny",
			caller: "app",
			answer: async (ask) => json(await orgs(server, ask)),
		},
		{
			method: "POST",
			path: "/v1/decisions/principals",
			share: "names",
			deny: "decision.deny",
			caller: "app",
			answer: async (ask) => json(await principals(server, ask)),
		},
	],
};

type Asked = Ask & { client: Client };

/** What an app is told for a person in an org, by the user token or the session key
 * it holds: a live session, and a user who is a member of the org and not banned.
 * What else a route is sent is for `tell` to check: before that, an answer about it is
 * one for a stranger. */
async function forMember<A, E>(
	{ sql, userToken, afterEligibilityRead }: Server,
	{ client, context }: Asked,
	data: Record<string, unknown>,
	tell: (sub: string, org: string) => Effect.Effect<A, E>,
	within = transaction,
) {
	const org =
		typeof data.org === "string" && ORG.test(data.org) ? data.org : "";
	context.org = org;
	if (data.session !== undefined && data.token !== undefined)
		throw new Refused(400, "token_or_session");
	const key = data.session === undefined ? null : sessionKey(data.session);
	const token = key ? null : await userToken(client, data.token, context);
	if (!org) throw new Refused(400, "invalid_org");
	// The app, session, ban, membership and what is told: one snapshot.
	return within(
		sql,
		Effect.gen(function* () {
			const app = yield* callingApp(sql, client.clientId);
			const who = token ?? (yield* appSession(sql, app, key ?? ""));
			context.subject = `user:${who.sub}`;
			const ends = yield* liveSession(sql, who);
			const [member] = yield* sql`
				SELECT 1 FROM member WHERE "organizationId" = ${org} AND "userId" = ${who.sub}`;
			if (!member) throw new Refused(403, "not_a_member");
			yield* Effect.promise(async () => afterEligibilityRead?.());
			return {
				subject: who.sub,
				org,
				...(yield* tell(who.sub, org)),
				expires_at: token ? Math.min(token.exp, ends) : ends,
				instance: yield* instanceId(sql),
			};
		}),
		SNAPSHOT,
	);
}

/** Live authorization: the permissions in force now. */
async function decide(server: Server, ask: Asked) {
	const { sql, apps } = server;
	const data = known(await ask.body(), ["token", "session", "org"]);
	return forMember(server, ask, data, (sub, org) =>
		Effect.map(
			apps.heldPermissions(sql, sub, ask.client.audience),
			(granted) => ({
				permissions: granted.find(({ id }) => id === org)?.permissions ?? [],
			}),
		),
	);
}

const MAX_IDS = 100;
/** The refs that an app wants names for, or a refusal. One of a kind that is never in an
 * org, such as `node:`, is one that is not there. */
function refs(ids: unknown): string[] {
	if (
		!Array.isArray(ids) ||
		ids.length < 1 ||
		ids.length > MAX_IDS ||
		!ids.every((ref) => typeof ref === "string" && parseActorRef(ref))
	)
		throw new Refused(400, "invalid_ids", { max: MAX_IDS });
	return ids;
}

/** A name as others in the org may see it, no longer than one may be. Without an
 * address: the first owner's name is theirs, and people type them. What is before the
 * `@` stays, so that they can be told apart. Only what is written as one word is found:
 * `ann @example.com` stays as it is. The pattern takes the square of a name's length, so
 * the query cuts a very long one. */
const shownName = (name: string) =>
	[...name.replace(/([^\s@<>()]+)(?:@[^\s@<>()]+)+/g, "$1")]
		.slice(0, 64)
		.join("");
/** Nothing but the address of a picture, and so short that 100 people fit in the 64 KiB
 * that an app reads. */
const shownImage = (image: string | null) =>
	image && image.length <= 256 && /^https:\/\/[!#-[\]-~]+$/.test(image)
		? image
		: null;

/** The members and agents of an org, by the ref that every store writes down. A deleted
 * person is in no org. An id that no ref can hold is left out, or it would spoil the
 * list for everybody: the rule of `ORG`, in the form that PostgreSQL is quick at. */
const inOrg = (sql: Sql, org: string) => sql`(
	SELECT 'user:' || u.id AS id, u.name, u.image, u.banned IS NOT TRUE AS active
	FROM member m JOIN "user" u ON u.id = m."userId"
	WHERE m."organizationId" = ${org} AND u."deletedAt" IS NULL AND u.id ~ '^[A-Za-z0-9_-]+$' AND length(u.id) <= 64
	UNION ALL
	SELECT 'agent:' || id, name, NULL, status = 'active' FROM auth_agent WHERE org_id = ${org}
) p`;

/** Who the given ids are, or everybody page by page: for any member to see, whatever
 * they may do. Names and pictures, and nothing else about anybody. Who is not in the
 * org is left out, and nothing says whether they exist. */
async function principals(server: Server, ask: Asked) {
	const { sql } = server;
	const body = await ask.body();
	const { token, session, org, ids, ...paging } = known(body, [
		"token",
		"session",
		"org",
		...(body.ids === undefined ? ["limit", "after"] : ["ids"]),
	]);
	return forMember(
		server,
		ask,
		{ token, session, org },
		(_, org) =>
			Effect.gen(function* () {
				const asked = ids === undefined ? undefined : refs(ids);
				const { after, rows, cut } = page(
					new URLSearchParams(
						Object.entries(asked ? { limit: MAX_IDS } : paging).map(
							([name, value]) => [name, String(value)],
						),
					),
				);
				const found = yield* sql<{
					id: string;
					name: string;
					image: string | null;
					active: boolean;
				}>`
				SELECT id, left(name, 256) AS name, image, active FROM ${inOrg(sql, org)}
				WHERE id COLLATE "C" > ${after} AND ${asked ? sql`id = ANY(${asked}::text[])` : sql`true`}
				ORDER BY id COLLATE "C" LIMIT ${rows}`;
				const { shown, next } = cut(found, ({ id }) => id);
				return {
					principals: shown.map(({ id, name, image, active }) => ({
						id,
						name: shownName(name),
						image: shownImage(image),
						active,
					})),
					next,
				};
			}),
		named,
	);
}

/** Who a session key belongs to, and the orgs where they may do anything
 * through the calling app. */
async function orgs({ sql, apps }: Server, { client, context, body }: Asked) {
	const key = sessionKey(known(await body(), ["session"]).session);
	return transaction(
		sql,
		Effect.gen(function* () {
			const app = yield* callingApp(sql, client.clientId);
			const who = yield* appSession(sql, app, key);
			context.subject = `user:${who.sub}`;
			const ends = yield* liveSession(sql, who);
			const held = (yield* apps.heldPermissions(
				sql,
				who.sub,
				client.audience,
			)).map((entry) => entry.id);
			const [user] = yield* sql<{ name: string; email: string }>`
				SELECT name, email FROM "user" WHERE id = ${who.sub}`;
			return {
				subject: who.sub,
				name: user.name,
				email: user.email,
				orgs: yield* sql`
					SELECT id, name FROM organization WHERE id = ANY(${held}::text[]) ORDER BY name, id`,
				expires_at: ends,
				instance: yield* instanceId(sql),
			};
		}),
		SNAPSHOT,
	);
}
