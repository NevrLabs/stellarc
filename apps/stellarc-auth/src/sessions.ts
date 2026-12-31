import { Effect } from "effect";
import {
	type Area,
	json,
	Refused,
	requirePlatformOwner,
	typedReason,
	type Who,
} from "./area";
import { audit } from "./audit";
import { known, page } from "./conventions";
import { managed, SNAPSHOT, type Sql } from "./db";
import { ownerWithLocks } from "./orgs";

/** Why sessions end, in the audit row as `why`. Never renamed or reused:
 * - `platform_owner`: a platform owner ended them, at the routes below.
 * - `import`: a file brought a new password, or closed the account (`imports.ts`).
 * - `owner_recover`: they were made a platform owner again (`recover-owner.ts`).
 * - `restored`: their sign-in completed on a database that was restored meanwhile
 *   (`sign-in.ts`).
 * - `password_change`: they changed their own password (`passwords.ts`), or it was changed
 *   while somebody signed in with the one before (`sign-in.ts`).
 * - `password_temporary`: a platform owner gave them a temporary one (`password-admin.ts`).
 * - `password_new`: they chose another one in its place (`passwords.ts`).
 * - `user_deactivate`, `user_reactivate`, `user_delete`: a platform owner did that to them
 *   (`users.ts`). At the second there are only some when the ban was written by hand. */
type Why =
	| "platform_owner"
	| "import"
	| "owner_recover"
	| "restored"
	| "password_change"
	| "password_temporary"
	| "password_new"
	| "user_deactivate"
	| "user_reactivate"
	| "user_delete";

/** Where a person is signed in, and ending that. */
export const area: Area = {
	// The table is Better Auth's (`issuer.ts`), and `app-sessions.ts` declares
	// `session.end`.
	restore: {},
	// The tokens first: a session that goes writes in those that name it.
	expires: {
		'"oauthAccessToken"': ["expiresAt"],
		// One that was renewed and is not over yet stays: it shows that somebody uses a copy.
		// ponytail: it goes even while an access row of its own is not yet due (they go with it,
		// by the cascade); 07-5 adds that guard with the linked-row case, before any refresh
		// token is issued.
		'"oauthRefreshToken"': ["expiresAt", "rotationReplayExpiresAt"],
		// Its app sessions and the ids of used tokens go with it, so such an id is there for
		// as long as the session that it could open.
		session: ["expiresAt"],
	},
	// No route says in `about` which person: whoever is refused must not write what
	// they typed in a path into the trail.
	routes({ sql }) {
		const sessions = sessionStore(sql);
		return [
			{
				method: "GET",
				path: "/v1/users/:user/sessions",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params, query }) =>
					json(await sessions.list(who, params.user, query)),
			},
			{
				method: "POST",
				path: "/v1/users/:user/sessions/:session/end",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params, body }) =>
					json(
						await sessions.end(who, params.user, await body(), params.session),
					),
			},
			{
				method: "POST",
				path: "/v1/users/:user/sessions/end",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params, body }) =>
					json(await sessions.end(who, params.user, await body())),
			},
		];
	},
};

/** One page of the sessions a person has now, by id. Never the `token`: whoever has
 * that is signed in as them. */
export const listSessions = Effect.fnUntraced(function* (
	sql: Sql,
	userId: string,
	{ after, rows, cut }: ReturnType<typeof page>,
) {
	const found = yield* sql<{
		id: string;
		created_at: Date;
		until: Date;
		device: string | null;
		apps: string[];
	}>`
		SELECT s.id, s."createdAt" AS created_at, s."expiresAt" AS until, nullif(s."userAgent", '') AS device,
			ARRAY(
				SELECT DISTINCT a.app FROM auth_app_session h JOIN auth_app a USING (client_id)
				WHERE h.session_id = s.id ORDER BY a.app
			) AS apps
		FROM session s
		WHERE s."userId" = ${userId} AND s."expiresAt" > clock_timestamp() AND s.id COLLATE "C" > ${after}
		ORDER BY s.id COLLATE "C" LIMIT ${rows}`;
	const { shown, next } = cut(found, ({ id }) => id);
	return {
		sessions: shown.map(({ until, ...session }) => ({
			...session,
			expires_at: Math.floor(until.getTime() / 1000),
		})),
		next,
	};
});

/** Ends sessions of one person, in the caller's transaction: all of them, all but
 * the ones to `keep`, or `only` one. **The one way to do it**, but for an app's own
 * sign-out and its limit (`app-sessions.ts`), and for a restored backup, where everybody's
 * go with the whole table (`instance-command.ts`). The caller has asked whether they may.
 *
 * It writes the audit row, so it comes last. Nothing ended is no row, and
 * `sessions: 0`: with `only`, that one is not there or is somebody else's.
 *
 * What hangs on a session goes with it (`ON DELETE CASCADE`). `renewals` takes the
 * refresh tokens of outside apps too. They outlive an ordinary sign-out (ADR 0021
 * §6), so only these pass it: ending all of somebody's sessions by a platform owner,
 * another password, whoever sets it, "sign out everywhere else", deactivating or deleting
 * a person, and a second factor that somebody else resets. Never the end of one session.
 *
 * **Not closed yet.** The provider renews a refresh token in statements of its own, and a
 * renewal that is under way for a session that is gone or expired can leave its new row
 * after all were ended. Nothing issues a refresh token today; 07-5 closes it before
 * anything does. A replayed, already used token beside an end can deadlock: one of the two
 * is undone, and may answer 503. A retry works. */
export const endSessions = Effect.fnUntraced(function* (
	sql: Sql,
	userId: string,
	{
		actor,
		by,
		why,
		only,
		keep = [],
		renewals,
		reason,
	}: {
		/** As `audit()` takes it. */
		actor: string;
		by: "self" | "admin" | "app" | "system";
		why: Why;
		/** What somebody typed: under `private`. The database keeps it apart from the
		 * audit row. */
		reason?: string;
	} & (
		| { only: string; keep?: undefined; renewals: false }
		| { only?: undefined; keep?: readonly string[]; renewals: boolean }
	),
) {
	// The lock that opening an app session takes too, so none is opened on a session
	// that is going away. In one order, or two ends could wait for each other.
	const held = (yield* sql<{ id: string }>`
		SELECT id FROM session
		WHERE "userId" = ${userId} AND "expiresAt" > clock_timestamp()
			AND id <> ALL(${keep}::text[]) AND id = coalesce(${only ?? null}::text, id)
		ORDER BY id FOR UPDATE`).map(({ id }) => id);
	// After the wait: one may have been opened meanwhile.
	const apps = (yield* sql<{ app: string }>`
		SELECT DISTINCT a.app FROM auth_app_session s JOIN auth_app a USING (client_id)
		WHERE s.session_id = ANY(${held}::text[]) ORDER BY a.app`).map(
		({ app }) => app,
	);
	yield* sql`DELETE FROM session WHERE id = ANY(${held}::text[])`;
	// By person: one whose session went away before no longer names any.
	const renewed = renewals
		? yield* sql`
			DELETE FROM "oauthRefreshToken"
			WHERE "userId" = ${userId} AND ("sessionId" IS NULL OR "sessionId" <> ALL(${keep}::text[]))
			RETURNING 1`
		: [];
	const ended = { sessions: held.length, renewals: renewed.length, apps };
	if (ended.sessions || ended.renewals)
		yield* audit(sql, actor, "session.end", `user:${userId}`, {
			by,
			why,
			...ended,
			...(reason !== undefined && { private: { reason } }),
		});
	return ended;
});

/** For many people at once, as an import needs it, or for whoever has more to write before
 * the audit rows, as a person's deletion does. The rows `endSessions` would write,
 * **returned and not written**: the caller writes them last, with its own and in one
 * statement, so the audit head is not held while hundreds are signed out. The renewals
 * go too: whoever ends the sessions of many people at once means them. Nothing ended is
 * no row. */
export const endSessionsOf = Effect.fnUntraced(function* (
	sql: Sql,
	users: readonly string[],
	{ by, why }: { by: "admin" | "system"; why: Why },
) {
	// In one order, as above.
	const held = yield* sql<{ id: string; user: string }>`
		SELECT s.id, s."userId" AS "user" FROM session s
			WHERE s."userId" = ANY(${[...users]}::text[]) AND s."expiresAt" > clock_timestamp()
			ORDER BY s.id FOR UPDATE`;
	// Per person, in one go: at the cap this is thousands of sessions, and their rows
	// are locked meanwhile.
	const apps = new Map(
		(yield* sql<{ user: string; apps: string[] }>`
			SELECT s."userId" AS "user", array_agg(DISTINCT a.app ORDER BY a.app) AS apps
				FROM session s JOIN auth_app_session x ON x.session_id = s.id JOIN auth_app a USING (client_id)
				WHERE s.id = ANY(${held.map(({ id }) => id)}::text[]) GROUP BY s."userId"`).map(
			({ user, apps }) => [user, apps],
		),
	);
	yield* sql`DELETE FROM session WHERE id = ANY(${held.map(({ id }) => id)}::text[])`;
	// By person: one whose session went away before no longer names any.
	const renewed = yield* sql<{ user: string }>`
		DELETE FROM "oauthRefreshToken" WHERE "userId" = ANY(${[...users]}::text[]) RETURNING "userId" AS "user"`;
	const ended = new Map<
		string,
		{ sessions: number; renewals: number; apps: Set<string> }
	>();
	const one = (user: string) => {
		const found = ended.get(user);
		if (found) return found;
		const made = { sessions: 0, renewals: 0, apps: new Set<string>() };
		ended.set(user, made);
		return made;
	};
	for (const { user } of held) one(user).sessions++;
	for (const { user } of renewed) one(user).renewals++;
	for (const [user, list] of apps) one(user).apps = new Set(list);
	return [...ended].flatMap(([user, { sessions, renewals, apps }]) =>
		sessions || renewals
			? [
					{
						kind: "session.end",
						subject: `user:${user}`,
						detail: { by, why, sessions, renewals, apps: [...apps] },
					},
				]
			: [],
	);
});

const existingUser = Effect.fnUntraced(function* (sql: Sql, user: string) {
	const [row] = yield* sql`SELECT 1 FROM "user" WHERE id = ${user}`;
	if (!row) throw new Refused(404, "unknown_user");
	return user;
});

/** For platform owners alone: one sign-in is for all of a person's orgs, so an org's
 * admins remove the member instead. */
const sessionStore = (sql: Sql) => ({
	list: (who: Who, user: string, query: URLSearchParams) =>
		managed(
			sql,
			Effect.gen(function* () {
				yield* requirePlatformOwner(sql, who);
				const asked = page(query);
				return yield* listSessions(sql, yield* existingUser(sql, user), asked);
			}),
			SNAPSHOT,
		),

	/** All of them, or the one that is named. */
	end: (who: Who, user: string, body: Record<string, unknown>, only?: string) =>
		managed(
			sql,
			Effect.gen(function* () {
				const owner = yield* ownerWithLocks(sql, who);
				const reason = typedReason(known(body, ["reason"]).reason);
				// Their own sign-out is another thing, on a page of their own.
				if (user === owner) throw new Refused(409, "use_account");
				const userId = yield* existingUser(sql, user);
				const { sessions, renewals } = yield* endSessions(sql, userId, {
					actor: `user:${owner}`,
					by: "admin",
					why: "platform_owner",
					reason,
					...(only === undefined
						? { renewals: true }
						: { only, renewals: false }),
				});
				if (only !== undefined && !sessions)
					throw new Refused(404, "unknown_session");
				return { sessions, renewals };
			}),
		),
});
