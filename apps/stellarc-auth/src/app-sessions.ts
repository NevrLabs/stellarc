import { createHash, randomBytes } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { type Area, json, Refused, unready } from "./area";

/** App sessions one App may hold on one browser session. */
const MAX_PER_SESSION = 10;

/** App sessions. A row goes away in only two ways: with its browser session
 * (the cascade), or alone if it is a "this app only" one. Ending an unknown
 * key relies on that (ADR 0021 §4). A used token id is kept as long as the
 * session it could open. */
export const area: Area = {
	schemaAfterAuth: `
CREATE TABLE IF NOT EXISTS auth_app_session(key_hash text PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'), client_id text NOT NULL REFERENCES auth_app(client_id), session_id text NOT NULL REFERENCES session(id) ON DELETE CASCADE, user_id text NOT NULL, sign_out text NOT NULL CHECK (sign_out IN ('all', 'app')), created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE INDEX IF NOT EXISTS auth_app_session_by_session ON auth_app_session(session_id);
CREATE TABLE IF NOT EXISTS auth_app_session_token(jti text PRIMARY KEY, session_id text NOT NULL REFERENCES session(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS auth_app_session_token_by_session ON auth_app_session_token(session_id);
`,
	grants: {
		// Opened and ended, never changed.
		auth_app_session: "SELECT, INSERT, DELETE",
		auth_app_session_token: "SELECT, INSERT",
	},
	// Never rewritten, a used token never forgotten, and both gone with their
	// browser session.
	async assertReady(sql) {
		const [sessions] = await sql`
			SELECT CASE WHEN to_regclass('auth_app_session') IS NULL OR to_regclass('auth_app_session_token') IS NULL THEN false ELSE
				has_table_privilege('auth_app_session', 'SELECT')
				AND has_table_privilege('auth_app_session', 'INSERT')
				AND has_table_privilege('auth_app_session', 'DELETE')
				AND NOT has_any_column_privilege('auth_app_session', 'UPDATE,REFERENCES')
				AND NOT has_table_privilege('auth_app_session', 'TRUNCATE,TRIGGER')
				AND has_table_privilege('auth_app_session_token', 'SELECT')
				AND has_table_privilege('auth_app_session_token', 'INSERT')
				AND NOT has_any_column_privilege('auth_app_session_token', 'UPDATE,REFERENCES')
				AND NOT has_table_privilege('auth_app_session_token', 'DELETE,TRUNCATE,TRIGGER')
				AND NOT EXISTS (
					SELECT 1 FROM unnest(ARRAY[to_regclass('auth_app_session'), to_regclass('auth_app_session_token')]) t(of)
					WHERE NOT EXISTS (
						SELECT 1 FROM pg_constraint c
						WHERE c.conrelid = t.of AND pg_get_constraintdef(c.oid) = 'FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE'
					)
				)
			END AS ready`;
		if (!sessions?.ready) throw unready("session");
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
					const { token } = await body();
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
					const key = sessionKey((await body()).session);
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
export async function liveSession(
	tx: TransactionSql,
	{ sid, sub }: { sid: string; sub: string },
): Promise<number> {
	const [current] = await tx`
		SELECT "userId", "expiresAt" FROM session WHERE id = ${sid}`;
	const ends = current ? new Date(current.expiresAt).getTime() : 0;
	if (current?.userId !== sub || ends <= Date.now())
		throw new Refused(403, "session_not_live");
	const [user] = await tx`
		SELECT banned, "banExpires" FROM "user" WHERE id = ${sub}`;
	const banned =
		user?.banned === true &&
		(!user.banExpires || new Date(user.banExpires).getTime() > Date.now());
	if (!user || banned) throw new Refused(403, "user_banned");
	return Math.floor(ends / 1000);
}

/** Whose app session a key is. It must be the calling App's, and the App
 * must still be allowed to hold any, in the caller's snapshot. */
export async function appSession(
	tx: TransactionSql,
	clientId: string,
	keyHash: string,
) {
	const [row] = await tx`
		SELECT a.app_sessions, s.client_id, s.session_id, s.user_id
		FROM auth_app a LEFT JOIN auth_app_session s ON s.key_hash = ${keyHash}
		WHERE a.client_id = ${clientId}`;
	if (!row?.app_sessions) throw new Refused(403, "app_sessions_off");
	if (!row.session_id) throw new Refused(403, "session_not_live");
	if (row.client_id !== clientId)
		throw new Refused(403, "session_client_mismatch");
	return { sid: String(row.session_id), sub: String(row.user_id) };
}

function appSessions(sql: Sql) {
	const audit = (
		tx: TransactionSql,
		clientId: string,
		kind: string,
		userId: string,
		detail: Record<string, unknown>,
	) =>
		tx`INSERT INTO auth_audit(actor, kind, subject, detail) VALUES (${`client:${clientId}`}, ${kind}, ${`user:${userId}`}, ${tx.json(detail as never)})`;

	return {
		/** One key for a verified user token, which works here once. The
		 * browser session's row is locked, so opens on it run one by one. */
		async open(
			clientId: string,
			token: { sid: string; sub: string; jti: string },
		) {
			const key = randomBytes(32).toString("base64url");
			const opened = await sql.begin(async (tx) => {
				await tx`SELECT 1 FROM session WHERE id = ${token.sid} FOR UPDATE`;
				const expires = await liveSession(tx, token);
				const [app] = await tx`
					SELECT sign_out FROM auth_app WHERE client_id = ${clientId} AND app_sessions`;
				if (!app) throw new Refused(403, "app_sessions_off");
				const [first] = await tx`
					INSERT INTO auth_app_session_token(jti, session_id) VALUES (${token.jti}, ${token.sid})
					ON CONFLICT (jti) DO NOTHING RETURNING jti`;
				if (!first) throw new Refused(401, "token_already_used");
				const [held] = await tx`
					SELECT count(*)::int AS n FROM auth_app_session
					WHERE session_id = ${token.sid} AND client_id = ${clientId}`;
				if (held.n >= MAX_PER_SESSION) {
					// The oldest "this app only" key may go: signing it out
					// claims no more than that. Without one, the whole session
					// ends: a dropped "all" key would be unknown while its
					// session lives, and signing out would claim too much.
					const [dropped] = await tx`
						DELETE FROM auth_app_session WHERE key_hash = (
							SELECT key_hash FROM auth_app_session
							WHERE session_id = ${token.sid} AND client_id = ${clientId} AND sign_out = 'app'
							ORDER BY created_at LIMIT 1
						) RETURNING 1`;
					// Nor may an App that is now "this app only" end it.
					if (!dropped && app.sign_out === "app")
						throw new Refused(403, "session_limit");
					if (!dropped) await tx`DELETE FROM session WHERE id = ${token.sid}`;
					await audit(tx, clientId, "session.limit", token.sub, {
						ended: dropped ? "app" : "all",
					});
					if (!dropped) return null;
				}
				await tx`
					INSERT INTO auth_app_session(key_hash, client_id, session_id, user_id, sign_out)
					VALUES (${sessionKey(key)}, ${clientId}, ${token.sid}, ${token.sub}, ${app.sign_out})`;
				await audit(tx, clientId, "session.open", token.sub, {
					sign_out: app.sign_out,
				});
				return {
					session: key,
					subject: token.sub,
					expires_at: expires,
					sign_out: String(app.sign_out),
				};
			});
			// After the commit: the session stays ended.
			if (!opened) throw new Refused(403, "session_limit");
			return opened;
		},

		/** What it ends was fixed when the app session was opened. An unknown
		 * key has already ended, so a retry after a lost answer succeeds. No
		 * liveness or ban check: anyone may sign out. */
		end: (clientId: string, keyHash: string) =>
			sql.begin(async (tx) => {
				const [row] = await tx`
					SELECT client_id, session_id, user_id, sign_out FROM auth_app_session WHERE key_hash = ${keyHash}`;
				if (!row) return { ended: "already" };
				if (row.client_id !== clientId)
					throw new Refused(403, "session_client_mismatch");
				// As open does, so it never counts a key that is going away.
				await tx`SELECT 1 FROM session WHERE id = ${row.session_id} FOR UPDATE`;
				const gone =
					row.sign_out === "app"
						? await tx`DELETE FROM auth_app_session WHERE key_hash = ${keyHash} RETURNING 1`
						: await tx`DELETE FROM session WHERE id = ${row.session_id} RETURNING 1`;
				if (!gone.length) return { ended: "already" };
				await audit(tx, clientId, "session.end", String(row.user_id), {
					sign_out: row.sign_out,
				});
				return { ended: String(row.sign_out) };
			}),
	};
}
