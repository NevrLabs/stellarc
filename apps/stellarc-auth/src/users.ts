import { Effect } from "effect";
import {
	type Area,
	json,
	Refused,
	requirePlatformOwner,
	typedReason,
	unready,
	type Who,
} from "./area";
import { audit, auditAll } from "./audit";
import { known, matches, page, parameters, searched } from "./conventions";
import { assertConstraint, managed, run, SNAPSHOT, type Sql } from "./db";
import { hasOwner, names, written } from "./members";
import { lockOrg, ownerWithLocks } from "./orgs";
import { triesOf } from "./password-admin";
import { ownsIt } from "./platform";
import { OWNER } from "./roles";
import type { Secrets } from "./secrets";
import { endSessions, endSessionsOf } from "./sessions";
import { forgetTries } from "./signin-throttle";

/** The bodies of the triggers, as `migrations/users.sql` has them. */
const finalBody = `
BEGIN
	IF OLD."deletedAt" IS NOT NULL THEN
		RAISE EXCEPTION 'user_deleted: % is deleted for good', OLD.id USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END `;
const notBannedBody = `
DECLARE
	stopped boolean;
BEGIN
	SELECT banned INTO stopped FROM public."user" WHERE id = NEW."userId" FOR SHARE;
	IF stopped THEN
		RAISE EXCEPTION 'user_banned' USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END `;

const ERASED = `CHECK ((("deletedAt" IS NULL) OR ((banned IS TRUE) AND ("banReason" IS NULL) AND ("banExpires" IS NULL) AND (name = 'Deleted user'::text) AND (email = ('deleted:'::text || id)) AND ("emailVerified" IS FALSE) AND (image IS NULL))))`;

/** People, for platform owners: finding one, stopping one, and deleting one while the
 * history stays. An account is for all of a person's orgs, so none of it is an org's. */
export const area: Area = {
	// The table is Better Auth's (`issuer.ts`).
	restore: {},
	grants: {
		// Never `banExpires`: with it Better Auth would lift a ban that has ended, at a
		// sign-in and without an audit row. The name and the address are only ever blanked.
		'"user"':
			'UPDATE (name, email, "emailVerified", image, "updatedAt", banned, "banReason", "deletedAt")',
	},
	events: {
		"user.deactivate": {
			says: "Someone was deactivated: they can't sign in, and no app lets them do anything",
			to: "platform",
		},
		"user.reactivate": {
			says: "Someone who was deactivated may sign in again",
			to: "platform",
		},
		"user.delete": {
			says: "Someone was deleted, and only their id is left",
			to: "platform",
		},
	},
	// pg_trigger.tgtype 19 = row (1) + before (2) + update (16), 7 = row + before + insert (4).
	async assertReady(sql) {
		const [people] = await run(sql`
			SELECT count(*) = 2 AS ready FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
				JOIN (VALUES ('"user"', 'user_final', 19, ${finalBody}), ('session', 'session_not_banned', 7, ${notBannedBody})) made(of, name, type, body)
					ON t.tgrelid = to_regclass(made.of) AND t.tgname = made.name AND t.tgtype = made.type
						AND t.tgfoid = to_regprocedure(made.name || '()') AND p.prosrc = made.body
			WHERE t.tgenabled = 'A' AND t.tgattr = ''::int2vector AND t.tgqual IS NULL
				AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
				AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog']`);
		if (!people?.ready) throw unready("user");
		// A deleted person has nothing left that says who they were.
		await assertConstraint(sql, "users", '"user"', "user_erased", ERASED);
	},
	// No route says in `about` which person, as in `sessions.ts`.
	routes({ secrets, sql }) {
		const people = userStore(sql, secrets);
		return [
			{
				method: "GET",
				path: "/v1/users",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, query }) => json(await people.list(who, query)),
			},
			{
				method: "GET",
				path: "/v1/users/:user",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params, query }) =>
					json(await people.get(who, params.user, query)),
			},
			{
				method: "POST",
				path: "/v1/users/:user/deactivate",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params, body }) =>
					json(await people.deactivate(who, params.user, await body())),
			},
			{
				method: "POST",
				path: "/v1/users/:user/reactivate",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params }) =>
					json(await people.reactivate(who, params.user)),
			},
			{
				method: "POST",
				path: "/v1/users/:user/delete",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params }) =>
					json(await people.erase(who, params.user)),
			},
		];
	},
};

const STATES = ["active", "deactivated", "deleted"] as const;
type State = (typeof STATES)[number];

type Row = {
	id: string;
	name: string;
	email: string;
	email_verified: boolean;
	state: State;
	created_at: Date;
};
/** As a person is answered. A ban that has ended still keeps them out (`sign-in.ts`). */
const stateOf = (sql: Sql) => sql`
	CASE WHEN u."deletedAt" IS NOT NULL THEN 'deleted' WHEN u.banned THEN 'deactivated' ELSE 'active' END`;
const shownOf = (sql: Sql) => sql`
	u.id, u.name, u.email, u."emailVerified" AS email_verified, ${stateOf(sql)} AS state, u."createdAt" AS created_at`;

/** Where somebody is a member, by org id. */
const membershipsOf = (sql: Sql, user: string) =>
	sql<{ id: string; name: string; role: string }>`
		SELECT o.id, o.name, m.role FROM member m JOIN organization o ON o.id = m."organizationId"
		WHERE m."userId" = ${user} ORDER BY o.id COLLATE "C"`;

/** Whoever is changed here, under every lock that a change to what they hold takes. The
 * platform org's is held alone, not shared: so nobody joins an org by a link, is imported,
 * made an owner, given a password or signed out by an owner meanwhile. Then those of their
 * orgs, and of the ones that have a link for them or by them, against whoever runs those.
 * All of it is read after them. */
const locked = Effect.fnUntraced(function* (sql: Sql, user: string) {
	const orgs = yield* sql<{ org: string }>`
		SELECT "organizationId" AS org FROM member WHERE "userId" = ${user}
		UNION SELECT "organizationId" FROM invitation
			WHERE "inviterId" = ${user} OR email = (SELECT lower(email) FROM "user" WHERE id = ${user})`;
	for (const org of orgs.map(({ org }) => org).sort()) yield* lockOrg(sql, org);
	const [person] = yield* sql<{
		id: string;
		/** As it is typed to sign in. */
		email: string;
		state: State;
		expiring: boolean;
	}>`
		SELECT u.id, lower(u.email) AS email, ${stateOf(sql)} AS state, u."banExpires" IS NOT NULL AS expiring
		FROM "user" u WHERE u.id = ${user}`;
	if (!person) throw new Refused(404, "unknown_user");
	return person;
});
type Person = Effect.Success<ReturnType<typeof locked>>;

/** Whom nobody changes here, the caller themselves among them. */
const requireChangeable = Effect.fnUntraced(function* (
	sql: Sql,
	{ id, expiring }: Person,
) {
	if (yield* ownsIt(sql, id))
		throw new Refused(403, "protected_user", {
			message:
				"They are a platform owner. Take the role `owner` in the platform's organization from them first.",
		});
	// Only the tables' owner writes an end, and only they can take it away.
	if (expiring) throw new Refused(409, "expiring_ban");
});

/** The orgs that have no other owner who can sign in. */
const soleOwnerOf = Effect.fnUntraced(function* (sql: Sql, user: string) {
	const alone: string[] = [];
	for (const { id, role } of yield* membershipsOf(sql, user))
		if (names(role).includes(OWNER) && !(yield* hasOwner(sql, id, user)))
			alone.push(id);
	return alone;
});

const userStore = (sql: Sql, secrets: Pick<Secrets, "stableKey">) => {
	/** A platform owner who changes a person, alone (`locked`). */
	const ownerAlone = Effect.fnUntraced(function* (who: Who) {
		// Written once, so no wait makes it old.
		const [platform] = yield* sql<{
			org_id: string;
		}>`SELECT org_id FROM auth_platform`;
		return yield* ownerWithLocks(sql, who, platform.org_id);
	});
	return {
		/** One page of everybody, by address and then id, both as PostgreSQL's bytes. The
		 * cursor is the last one's id: an address must not end up in a log. */
		list: (who: Who, query: URLSearchParams) =>
			managed(
				sql,
				Effect.gen(function* () {
					yield* requirePlatformOwner(sql, who);
					const { after, rows, cut, asked } = page(query, ["q", "state"]);
					const q = searched(asked.q);
					const { state } = asked;
					if (state !== undefined && !STATES.some((one) => one === state))
						throw new Refused(400, "invalid_state", { states: STATES });
					const deleted = state === "deleted";
					let from = { email: "", id: "" };
					if (after) {
						// Somebody deleted since has lost their place: going on from where they
						// are now would leave people out.
						const [last] = yield* sql<typeof from>`
							SELECT lower(email) AS email, id FROM "user"
							WHERE id = ${after} AND ("deletedAt" IS NOT NULL) = ${deleted}::boolean`;
						if (!last) throw new Refused(400, "invalid_cursor");
						from = last;
					}
					// ponytail: reads everybody. A trigram index when there are 10,000.
					const found = yield* sql<Row>`
						SELECT ${shownOf(sql)} FROM "user" u
						WHERE (lower(u.email) COLLATE "C", u.id COLLATE "C") > (${from.email}, ${from.id})
							AND (u."deletedAt" IS NOT NULL) = ${deleted}::boolean
							AND ${state === undefined ? sql`true` : sql`${stateOf(sql)} = ${state}`}
							AND ${matches(sql, q)}
						ORDER BY lower(u.email) COLLATE "C", u.id COLLATE "C" LIMIT ${rows}`;
					const { shown, next } = cut(found, ({ id }) => id);
					return { users: shown, next };
				}),
				SNAPSHOT,
			),

		get: (who: Who, user: string, query: URLSearchParams) =>
			managed(
				sql,
				Effect.gen(function* () {
					yield* requirePlatformOwner(sql, who);
					parameters(query, []);
					const [found] = yield* sql<Row>`
						SELECT ${shownOf(sql)} FROM "user" u WHERE u.id = ${user}`;
					if (!found) throw new Refused(404, "unknown_user");
					return {
						...found,
						orgs: (yield* membershipsOf(sql, user)).map(
							({ id, name, role }) => ({ id, name, roles: names(role) }),
						),
					};
				}),
				SNAPSHOT,
			),

		/** Stopping somebody never waits for an org to have another owner: the answer says
		 * which ones have none now, and a platform owner can invite one there. */
		deactivate: (who: Who, user: string, body: Record<string, unknown>) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerAlone(who);
					const reason = typedReason(known(body, ["reason"]).reason);
					const person = yield* locked(sql, user);
					if (person.state === "deleted")
						throw new Refused(409, "user_deleted");
					yield* requireChangeable(sql, person);
					if (person.state !== "active")
						throw new Refused(409, "already_deactivated");
					// Before the sessions: a sign-in under way is waited for here, and its session
					// is then one of those that end.
					yield* sql`
						UPDATE "user" SET banned = true, "banReason" = ${reason}, "updatedAt" = now() WHERE id = ${user}`;
					const orgs = yield* soleOwnerOf(sql, user);
					const actor = `user:${owner}`;
					const { sessions, renewals } = yield* endSessions(sql, user, {
						actor,
						by: "admin",
						why: "user_deactivate",
						renewals: true,
					});
					yield* audit(sql, actor, "user.deactivate", `user:${user}`, {
						sessions,
						renewals,
						orgs_without_owner: orgs,
						private: { reason },
					});
					return {
						id: user,
						state: "deactivated",
						sessions,
						renewals,
						orgs_without_owner: orgs,
					};
				}),
			),

		reactivate: (who: Who, user: string) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerAlone(who);
					const person = yield* locked(sql, user);
					if (person.state === "deleted")
						throw new Refused(409, "user_deleted");
					yield* requireChangeable(sql, person);
					if (person.state !== "deactivated")
						throw new Refused(409, "not_deactivated");
					yield* sql`
						UPDATE "user" SET banned = false, "banReason" = NULL, "updatedAt" = now() WHERE id = ${user}`;
					// Nothing they made comes back with them: a link made during a takeover would
					// open again, and so would a "choose a new password" page.
					yield* sql`DELETE FROM invitation WHERE "inviterId" = ${user}`;
					yield* sql`DELETE FROM auth_password_token WHERE user_id = ${user}`;
					// Whoever was banned by hand still has theirs, and must not get them back.
					const actor = `user:${owner}`;
					const { sessions, renewals } = yield* endSessions(sql, user, {
						actor,
						by: "admin",
						why: "user_reactivate",
						renewals: true,
					});
					yield* audit(sql, actor, "user.reactivate", `user:${user}`, {
						sessions,
						renewals,
					});
					return { id: user, state: "active" };
				}),
			),

		/** Everything that says who somebody was, but for the row of `"user"`, which keeps the
		 * id. A new table that keeps something of a person has to be named here. In the order
		 * of the lock rules (README, *Conventions*). */
		erase: (who: Who, user: string) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerAlone(who);
					const person = yield* locked(sql, user);
					if (person.state === "deleted")
						throw new Refused(409, "already_deleted");
					yield* requireChangeable(sql, person);
					if (person.state !== "deactivated")
						throw new Refused(409, "not_deactivated");
					const alone = yield* soleOwnerOf(sql, user);
					if (alone.length)
						throw new Refused(409, "sole_org_owner", { orgs: alone });
					const orgs = (yield* membershipsOf(sql, user)).map(
						({ id, role }) => ({ org: id, ...written("roles", names(role)) }),
					);
					yield* sql`DELETE FROM member WHERE "userId" = ${user}`;
					// The links for their address, or the next one who has it would get what was
					// meant for them; and the ones they made, which open nothing any more.
					yield* sql`DELETE FROM invitation WHERE email = ${person.email} OR "inviterId" = ${user}`;
					yield* sql`DELETE FROM account WHERE "userId" = ${user}`;
					yield* forgetTries(sql, triesOf(secrets, person));
					yield* sql`DELETE FROM auth_password_token WHERE user_id = ${user}`;
					yield* sql`DELETE FROM auth_password_state WHERE user_id = ${user}`;
					// The rows about it come back, and are written last with ours.
					const ended = yield* endSessionsOf(sql, [user], {
						by: "admin",
						why: "user_delete",
					});
					// The ones that were over, which say what browser they had. None is live now,
					// and a person who is banned gets no new one.
					yield* sql`DELETE FROM session WHERE "userId" = ${user}`;
					// A code that was not exchanged says in its JSON whose it is.
					yield* sql`DELETE FROM verification WHERE strpos(value, ${`"userId":${JSON.stringify(user)}`}) > 0`;
					yield* sql`DELETE FROM "oauthAccessToken" WHERE "userId" = ${user}`;
					yield* sql`DELETE FROM "oauthConsent" WHERE "userId" = ${user}`;
					// The row stays, so that no file brings them back. This is made from the hash
					// of their password.
					yield* sql`UPDATE auth_import_link SET written = NULL WHERE kind = 'user' AND local_id = ${user}`;
					// The row of `"user"` stays, so no cascade takes these.
					yield* sql`DELETE FROM auth_audit_private WHERE user_id = ${user}`;
					yield* sql`
						UPDATE "user" SET name = 'Deleted user', email = 'deleted:' || id, "emailVerified" = false, image = NULL,
							"banReason" = NULL, "deletedAt" = now(), "updatedAt" = now()
						WHERE id = ${user}`;
					yield* auditAll(sql, `user:${owner}`, [
						...ended,
						{ kind: "user.delete", subject: `user:${user}`, detail: { orgs } },
					]);
					return { id: user, state: "deleted" };
				}),
			),
	};
};
