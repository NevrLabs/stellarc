import { createHash, randomBytes } from "node:crypto";
import { Effect } from "effect";
import {
	type Area,
	callingApp,
	isBanned,
	json,
	Refused,
	unready,
	type Who,
} from "./area";
import { audit } from "./audit";
import { known } from "./conventions";
import { assertConstraint, run, type Sql, transaction } from "./db";
import { instanceId } from "./instance";

/** App sessions one App may hold on one browser session. */
const MAX_PER_SESSION = 10;

/** App sessions. A row goes away in only two ways: with its browser session
 * (the cascade), or alone if it is a "this app only" one. Ending an unknown
 * key relies on that (ADR 0021 §4). A used token id is kept as long as the
 * session it could open. */
export const area: Area = {
	// Gone with their browser session.
	restore: { auth_app_session: "clear", auth_app_session_token: "clear" },
	grants: {
		// Opened and ended, never changed: when an app gets another client, PostgreSQL
		// itself moves them to it.
		auth_app_session: "SELECT, INSERT, DELETE",
		// A used one is never forgotten.
		auth_app_session_token: "SELECT, INSERT",
	},
	events: {
		"session.open": { says: "An app opened a session", to: "platform" },
		"session.end": {
			says: "Someone was signed out: of an app by the app, or of some or all browsers",
			to: "platform",
		},
		"session.limit": {
			says: "An app had too many sessions, so the oldest or all of them ended",
			to: "platform",
		},
		"session.deny": { says: "An app was refused a session", to: "platform" },
	},
	// Both gone with their browser session.
	async assertReady(sql) {
		const [sessions] = await run(sql`
			SELECT NOT EXISTS (
				SELECT 1 FROM unnest(ARRAY[to_regclass('auth_app_session'), to_regclass('auth_app_session_token')]) t(of)
				WHERE NOT EXISTS (
					SELECT 1 FROM pg_constraint c
					WHERE c.conrelid = t.of AND pg_get_constraintdef(c.oid) = 'FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE'
				)
			) AS ready`);
		if (!sessions?.ready) throw unready("session");
		// Or a key would be unknown once its app has another client.
		await assertConstraint(
			sql,
			"apps-off",
			"auth_app_session",
			"auth_app_session_client_id_fkey",
			"FOREIGN KEY (client_id) REFERENCES auth_app(client_id) ON UPDATE CASCADE",
		);
	},
	routes({ sql, userToken }) {
		const sessions = appSessions(sql);
		return [
			{
				method: "POST",
				path: "/v1/sessions",
				deny: "session.deny",
				caller: "app",
				async answer({ client, context, body }) {
					const { token } = known(await body(), ["token"]);
					return json(
						await sessions.open(
							client.clientId,
							await userToken(client, token, context),
						),
						201,
					);
				},
			},
			{
				method: "POST",
				path: "/v1/sessions/end",
				deny: "session.deny",
				caller: "app",
				async answer({ client, body }) {
					// Also with app sessions off: signing out must always work.
					const key = sessionKey(known(await body(), ["session"]).session);
					return json(await sessions.end(client.clientId, key));
				},
			},
		];
	},
};

/** A session key as sent, or a refusal. Only its hash is ever stored. */
export function sessionKey(value: unknown): string {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value))
		throw new Refused(401, "invalid_session");
	return createHash("sha256").update(value).digest("hex");
}

/** The live browser session of this user, and a user who is not banned.
 * Returns when it ends, in whole seconds. */
export const liveSession = Effect.fnUntraced(function* (
	sql: Sql,
	{ sid, sub }: Who,
) {
	const [current] = yield* sql<{ userId: string; expiresAt: Date }>`
		SELECT "userId", "expiresAt" FROM session WHERE id = ${sid}`;
	const ends = current ? current.expiresAt.getTime() : 0;
	// This way round, a date that is none is refused.
	if (current?.userId !== sub || !(ends > Date.now()))
		throw new Refused(403, "session_not_live");
	const [user] = yield* sql<{
		banned: boolean | null;
		banExpires: Date | null;
	}>`
		SELECT banned, "banExpires" FROM "user" WHERE id = ${sub}`;
	if (!user || isBanned(user)) throw new Refused(403, "user_banned");
	return Math.floor(ends / 1000);
});

/** Whose app session a key is. It must be the calling App's, and the App
 * must still be allowed to hold any: `app` is `callingApp`'s, in the same snapshot. */
export const appSession = Effect.fnUntraced(function* (
	sql: Sql,
	app: { client_id: string; app_sessions: boolean },
	keyHash: string,
) {
	if (!app.app_sessions) throw new Refused(403, "app_sessions_off");
	const [row] = yield* sql`
		SELECT client_id, session_id, user_id FROM auth_app_session WHERE key_hash = ${keyHash}`;
	if (!row) throw new Refused(403, "session_not_live");
	if (row.client_id !== app.client_id)
		throw new Refused(403, "session_client_mismatch");
	return { sid: String(row.session_id), sub: String(row.user_id) };
});

function appSessions(sql: Sql) {
	const record = (
		clientId: string,
		kind: string,
		userId: string,
		detail: Record<string, unknown>,
	) => audit(sql, `client:${clientId}`, kind, `user:${userId}`, detail);

	return {
		/** One key for a verified user token, which works here once. The
		 * browser session's row is locked, so opens on it run one by one. */
		async open(
			clientId: string,
			token: { sid: string; sub: string; jti: string },
		) {
			const key = randomBytes(32).toString("base64url");
			const opened = await transaction(
				sql,
				Effect.gen(function* () {
					yield* sql`SELECT 1 FROM session WHERE id = ${token.sid} FOR UPDATE`;
					// Locked, as its foreign key would later: a key for a client that is being
					// replaced goes along, or finds that it is no app's any more.
					const app = yield* callingApp(sql, clientId, "KEY SHARE");
					const expires = yield* liveSession(sql, token);
					if (!app.app_sessions) throw new Refused(403, "app_sessions_off");
					const instance = yield* instanceId(sql);
					const [first] = yield* sql`
						INSERT INTO auth_app_session_token(jti, session_id) VALUES (${token.jti}, ${token.sid})
						ON CONFLICT (jti) DO NOTHING RETURNING jti`;
					if (!first) throw new Refused(401, "token_already_used");
					const [held] = yield* sql<{ n: number }>`
						SELECT count(*)::int AS n FROM auth_app_session
						WHERE session_id = ${token.sid} AND client_id = ${clientId}`;
					let ended: "app" | "all" | undefined;
					if (held.n >= MAX_PER_SESSION) {
						// The oldest "this app only" key may go: signing it out
						// claims no more than that. Without one, the whole session
						// ends: a dropped "all" key would be unknown while its
						// session lives, and signing out would claim too much.
						const [dropped] = yield* sql`
							DELETE FROM auth_app_session WHERE key_hash = (
								SELECT key_hash FROM auth_app_session
								WHERE session_id = ${token.sid} AND client_id = ${clientId} AND sign_out = 'app'
								ORDER BY created_at LIMIT 1
							) RETURNING 1`;
						// Nor may an App that is now "this app only" end it.
						if (!dropped && app.sign_out === "app")
							throw new Refused(403, "session_limit");
						ended = dropped ? "app" : "all";
					}
					// Its own limit. Whoever else ends a session: `endSessions` (`sessions.ts`).
					yield* ended === "all"
						? sql`DELETE FROM session WHERE id = ${token.sid}`
						: sql`
							INSERT INTO auth_app_session(key_hash, client_id, session_id, user_id, sign_out)
							VALUES (${sessionKey(key)}, ${clientId}, ${token.sid}, ${token.sub}, ${app.sign_out})`;
					if (ended)
						yield* record(clientId, "session.limit", token.sub, { ended });
					if (ended === "all") return null;
					yield* record(clientId, "session.open", token.sub, {
						sign_out: app.sign_out,
					});
					return {
						session: key,
						subject: token.sub,
						expires_at: expires,
						sign_out: String(app.sign_out),
						instance,
					};
				}),
			);
			// After the commit: the session stays ended.
			if (!opened) throw new Refused(403, "session_limit");
			return opened;
		},

		/** What it ends was fixed when the app session was opened. An unknown
		 * key has already ended, so a retry after a lost answer succeeds. No
		 * liveness or ban check, nor whether the App is switched off: anyone may sign out. */
		end: (clientId: string, keyHash: string) =>
			transaction(
				sql,
				Effect.gen(function* () {
					const [row] = yield* sql`
						SELECT client_id, session_id, user_id, sign_out FROM auth_app_session WHERE key_hash = ${keyHash}`;
					if (!row) return { ended: "already" };
					if (row.client_id !== clientId)
						throw new Refused(403, "session_client_mismatch");
					// As open does, so it never counts a key that is going away.
					yield* sql`SELECT 1 FROM session WHERE id = ${row.session_id} FOR UPDATE`;
					// An app's own sign-out. Whoever else ends a session: `endSessions`
					// (`sessions.ts`).
					const gone =
						row.sign_out === "app"
							? yield* sql`DELETE FROM auth_app_session WHERE key_hash = ${keyHash} RETURNING 1`
							: yield* sql`DELETE FROM session WHERE id = ${row.session_id} RETURNING 1`;
					if (!gone.length) return { ended: "already" };
					yield* record(clientId, "session.end", String(row.user_id), {
						sign_out: row.sign_out,
					});
					return { ended: String(row.sign_out) };
				}),
			),
	};
}
