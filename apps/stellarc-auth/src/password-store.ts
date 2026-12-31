import { createHash, randomBytes } from "node:crypto";
import { Effect } from "effect";
import { type Area, Refused } from "./area";
import { assertConstraint, type Sql } from "./db";

/** How long a page that asks for another password works. */
const TOKEN_MINUTES = 15;

/** What is kept of a password, and the only ways to change it, but for an import. */
export const area: Area = {
	restore: { auth_password_state: "keep", auth_password_token: "clear" },
	expires: { auth_password_token: ["expires_at"] },
	grants: {
		// Whoever has none gets a row by `invitations.ts`'s right to add one.
		account: 'UPDATE (password, "updatedAt")',
		// Deleted with the person (`users.ts`).
		auth_password_state: "SELECT, INSERT, UPDATE, DELETE",
		// Never changed: without a right to change something no row can be locked, and whoever
		// deletes the expired ones passes by what is locked.
		auth_password_token: "SELECT, INSERT, UPDATE (created_at), DELETE",
	},
	// Nothing of these outlives the person, and a page is one row.
	async assertReady(sql) {
		const person =
			'FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE';
		for (const [table, name, made] of [
			[
				"auth_password_state",
				"auth_password_state_pkey",
				"PRIMARY KEY (user_id)",
			],
			["auth_password_state", "auth_password_state_user_id_fkey", person],
			[
				"auth_password_token",
				"auth_password_token_pkey",
				"PRIMARY KEY (token_hash)",
			],
			["auth_password_token", "auth_password_token_user_id_fkey", person],
		])
			await assertConstraint(sql, "passwords", table, name, made);
	},
};

/** The token is in the page and nowhere else. */
export const tokenHash = (token: string) =>
	createHash("sha256").update(token).digest("hex");

export type Credential = {
	id: string;
	/** As it is typed to sign in. */
	email: string;
	banned: boolean;
	hash: string | null;
	/** A temporary one: it only opens the page that asks for another. */
	must_change: boolean;
	/** A temporary one whose time is over: as good as a wrong one. */
	over: boolean;
	/** When the password last changed: the device cookie is signed for it. */
	changed_at: Date | null;
};
/** Who that is and their password's hash, by whichever of the three is known. */
export const credentialOf = Effect.fnUntraced(function* (
	sql: Sql,
	by: { id: string } | { email: string } | { token: string },
) {
	const [found] = yield* sql<Credential>`
		SELECT u.id, lower(u.email) AS email, u.banned IS TRUE AS banned, a.password AS hash,
			s.must_change IS TRUE AS must_change,
			coalesce(s.must_change AND s.temporary_until <= clock_timestamp(), false) AS over,
			s.changed_at
		FROM "user" u
			LEFT JOIN account a ON a."userId" = u.id AND a."providerId" = 'credential' AND a."accountId" = u.id
			LEFT JOIN auth_password_state s ON s.user_id = u.id
		WHERE ${
			"id" in by
				? sql`u.id = ${by.id}`
				: "email" in by
					? sql`u.email = ${by.email}`
					: sql`u.id = (SELECT user_id FROM auth_password_token
						WHERE token_hash = ${tokenHash(by.token)} AND expires_at > clock_timestamp())`
		}`;
	return found;
});

/** Another password, in the caller's transaction, which has asked whether it may and ends
 * the sessions after this. Without `from` it takes the place of any, or of none; with it,
 * only of that hash. It is no temporary one any more, unless `temporary` says for how many
 * seconds, and no page from before works. The end of a temporary one is returned.
 *
 * The row in `account` comes before the person's sessions: a sign-in that was checked
 * against the hash before this holds it (`keptPassword`), or finds another one. */
export const setPassword = Effect.fnUntraced(function* (
	sql: Sql,
	user: string,
	hash: string,
	{ from, temporary }: { from?: string; temporary?: number } = {},
) {
	const [set] = yield* from === undefined
		? sql`
			INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
			VALUES (${crypto.randomUUID()}, ${user}, 'credential', ${user}, ${hash}, now(), now())
			ON CONFLICT ("userId") WHERE "providerId" = 'credential' DO UPDATE
				SET password = excluded.password, "updatedAt" = excluded."updatedAt" RETURNING 1`
		: sql`
			UPDATE account SET password = ${hash}, "updatedAt" = now()
			WHERE "userId" = ${user} AND "providerId" = 'credential' AND password = ${from} RETURNING 1`;
	if (!set) throw new Refused(409, "password_changed");
	const [{ until }] = yield* sql<{ until: Date | null }>`
		INSERT INTO auth_password_state(user_id, must_change, temporary_until, changed_at)
		VALUES (${user}, ${temporary !== undefined}, now() + make_interval(secs => ${temporary ?? null}::integer), now())
		ON CONFLICT (user_id) DO UPDATE SET must_change = excluded.must_change,
			temporary_until = excluded.temporary_until, changed_at = excluded.changed_at, upgraded_from = NULL
		RETURNING temporary_until AS until`;
	yield* sql`DELETE FROM auth_password_token WHERE user_id = ${user}`;
	return until;
});

/** The hash that somebody has now, held until the commit: whoever changes it waits, and
 * then ends the session that a sign-in made meanwhile. When it is still `hash`, and there
 * is an `upgrade`, the same password in the newer format, that is stored. */
export const keptPassword = Effect.fnUntraced(function* (
	sql: Sql,
	user: string,
	hash: string,
	upgrade?: string,
) {
	if (upgrade !== undefined) {
		const [set] = yield* sql`
			UPDATE account SET password = ${upgrade}, "updatedAt" = now()
			WHERE "userId" = ${user} AND "providerId" = 'credential' AND password = ${hash} RETURNING 1`;
		if (set) {
			yield* sql`
				INSERT INTO auth_password_state(user_id, upgraded_from) VALUES (${user}, ${tokenHash(hash)})
				ON CONFLICT (user_id) DO UPDATE SET upgraded_from = excluded.upgraded_from`;
			return upgrade;
		}
	}
	const [row] = yield* sql<{ password: string | null }>`
		SELECT password FROM account WHERE "userId" = ${user} AND "providerId" = 'credential' FOR SHARE`;
	return row?.password ?? undefined;
});

/** The token of one page that asks for another password, for whoever has shown the
 * temporary one that `hash` is of. */
export const newToken = Effect.fnUntraced(function* (
	sql: Sql,
	user: string,
	hash: string,
) {
	// Not for somebody banned since Better Auth asked: no session is written for a
	// temporary password, so the trigger that refuses one never sees them. Shared with
	// a ban under way, so one of the two waits.
	const [person] =
		yield* sql`SELECT banned FROM "user" WHERE id = ${user} FOR SHARE`;
	if (person?.banned) throw new Refused(403, "sign_in_refused");
	// It may be another password by now, whose pages are its own.
	if ((yield* keptPassword(sql, user, hash)) !== hash)
		throw new Refused(409, "password_changed");
	const token = randomBytes(32).toString("base64url");
	yield* sql`DELETE FROM auth_password_token WHERE user_id = ${user} AND expires_at <= clock_timestamp()`;
	yield* sql`
		INSERT INTO auth_password_token(token_hash, user_id, expires_at)
		VALUES (${tokenHash(token)}, ${user}, now() + make_interval(mins => ${TOKEN_MINUTES}::integer))`;
	return token;
});
