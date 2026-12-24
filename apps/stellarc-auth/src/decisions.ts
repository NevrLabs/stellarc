import { appSession, liveSession, sessionKey } from "./app-sessions";
import {
	type Area,
	type Ask,
	type Client,
	json,
	ORG,
	Refused,
	type Server,
} from "./area";

/** What a person may do now, asked by the app that holds their user token or
 * session key. */
export const area: Area = {
	restore: {},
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
	],
};

/** Live authorization for a person in an org, by the user token or the
 * session key the calling app holds: a live session, a user who is a
 * member of the org and not banned, and the permissions in force now. */
async function decide(
	{ sql, apps, userToken, afterEligibilityRead }: Server,
	{ client, context, body }: Ask & { client: Client },
) {
	const data = await body();
	const org =
		typeof data.org === "string" && ORG.test(data.org) ? data.org : "";
	context.org = org;
	if (data.session !== undefined && data.token !== undefined)
		throw new Refused(400, "token_or_session");
	const key = data.session === undefined ? null : sessionKey(data.session);
	const token = key ? null : await userToken(client, data.token, context);
	if (!org) throw new Refused(400, "invalid_org");
	// Session, ban, membership and permissions: one snapshot.
	return sql.begin("isolation level repeatable read read only", async (tx) => {
		const who = token ?? (await appSession(tx, client.clientId, key ?? ""));
		context.subject = `user:${who.sub}`;
		const ends = await liveSession(tx, who);
		const [member] = await tx`
			SELECT 1 FROM member WHERE "organizationId" = ${org} AND "userId" = ${who.sub}`;
		if (!member) throw new Refused(403, "not_a_member");
		await afterEligibilityRead?.();
		const granted = await apps.effectivePermissions(
			who.sub,
			client.audience,
			tx,
		);
		return {
			subject: who.sub,
			org,
			permissions: granted.find((entry) => entry.id === org)?.permissions ?? [],
			expires_at: token ? Math.min(token.exp, ends) : ends,
		};
	});
}

/** Who a session key belongs to, and the orgs where they may do anything
 * through the calling app. */
async function orgs(
	{ sql, apps }: Server,
	{ client, context, body }: Ask & { client: Client },
) {
	const key = sessionKey((await body()).session);
	return sql.begin("isolation level repeatable read read only", async (tx) => {
		const who = await appSession(tx, client.clientId, key);
		context.subject = `user:${who.sub}`;
		const ends = await liveSession(tx, who);
		const held = (
			await apps.effectivePermissions(who.sub, client.audience, tx)
		).map((entry) => entry.id);
		const [user] = await tx`
			SELECT name, email FROM "user" WHERE id = ${who.sub}`;
		return {
			subject: who.sub,
			name: user.name,
			email: user.email,
			orgs: await tx`
				SELECT id, name FROM organization WHERE id = ANY(${held}::text[]) ORDER BY name, id`,
			expires_at: ends,
		};
	});
}
