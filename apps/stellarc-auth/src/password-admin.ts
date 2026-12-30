import { randomInt } from "node:crypto";
import { Effect } from "effect";
import {
	type Area,
	json,
	Refused,
	requirePlatformOwner,
	roles,
	type Who,
} from "./area";
import { audit } from "./audit";
import { managed, SNAPSHOT, type Sql } from "./db";
import { ownerWithLocks } from "./orgs";
import { hashPassword } from "./password-rule";
import { credentialOf, setPassword } from "./password-store";
import type { Secrets } from "./secrets";
import { endSessions } from "./sessions";
import { settings } from "./settings";
import { emailTag } from "./sign-in";
import { forgetTries, type passwordTries } from "./signin-throttle";

/** A way back in for somebody else. */
export const area: Area = {
	restore: {},
	events: {
		"password.temporary": {
			says: "A platform owner gave someone a temporary password",
			to: "platform",
		},
		"password.unlock": {
			says: "A platform owner let someone try their password again",
			to: "platform",
		},
	},
	// No route says in `about` which person, as in `sessions.ts`.
	routes({ passwords, secrets, sql }) {
		const admin = passwordAdmin(sql, secrets, passwords);
		return [
			{
				method: "POST",
				path: "/v1/users/:user/temporary-password",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params }) =>
					json(await admin.temporary(who, params.user), 201),
			},
			{
				method: "POST",
				path: "/v1/users/:user/unlock",
				deny: "manage.deny",
				caller: "person",
				answer: async ({ who, params }) =>
					json(await admin.unlock(who, params.user)),
			},
		];
	},
};

/** Read out and typed: nothing that looks like something else. */
const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const generated = () =>
	Array.from({ length: 20 }, () => LETTERS[randomInt(LETTERS.length)]).join("");

const personOf = Effect.fnUntraced(function* (sql: Sql, user: string) {
	const person = yield* credentialOf(sql, { id: user });
	if (!person) throw new Refused(404, "unknown_user");
	return person;
});

/** For platform owners alone: somebody's password is for all of their orgs. */
const passwordAdmin = (
	sql: Sql,
	secrets: Pick<Secrets, "stableKey">,
	passwords: ReturnType<typeof passwordTries>,
) => {
	/** All that is counted of somebody's tries. */
	const triesOf = ({ id, email }: { id: string; email: string }) => [
		`email:${emailTag(secrets, email)}`,
		`user:${id}`,
	];
	return {
		/** Nobody chooses it, and it is said here and never again. It opens nothing but the
		 * page that asks for another. */
		async temporary(who: Who, user: string) {
			// Before the hash too: whoever may not must not use up the places for one.
			await managed(sql, requirePlatformOwner(sql, who), SNAPSHOT);
			const password = generated();
			const hash = await passwords.hashed(() => hashPassword(password));
			return managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithLocks(sql, who);
					if (user === owner) throw new Refused(400, "use_change_password");
					const person = yield* personOf(sql, user);
					// Else any of them could become any other. The platform's lock is held.
					const [theirs] = yield* sql<{ role: string }>`
						SELECT m.role FROM auth_platform p JOIN member m ON m."organizationId" = p.org_id
						WHERE m."userId" = ${user}`;
					if (roles(theirs?.role).includes("owner"))
						throw new Refused(403, "protected_user");
					// Also when the ban has ended, as at sign-in.
					if (person.banned) throw new Refused(409, "user_banned");
					const [accounts] = yield* sql<{ own: boolean; other: boolean }>`
						SELECT coalesce(bool_or("providerId" = 'credential'), false) AS own,
							coalesce(bool_or("providerId" <> 'credential'), false) AS other
						FROM account WHERE "userId" = ${user}`;
					if (accounts.other && !accounts.own)
						throw new Refused(409, "external_sign_in");
					const { temporary_password_seconds } = yield* settings(sql);
					const until = yield* setPassword(sql, user, hash, {
						temporary: temporary_password_seconds,
					});
					yield* forgetTries(sql, triesOf(person));
					const actor = `user:${owner}`;
					const { sessions, renewals } = yield* endSessions(sql, user, {
						actor,
						by: "admin",
						why: "password_temporary",
						renewals: true,
					});
					const expires_at = Math.floor(Number(until) / 1000);
					yield* audit(sql, actor, "password.temporary", `user:${user}`, {
						expires_at,
						...(person.hash === null && { first: true }),
						sessions,
						renewals,
					});
					return { password, expires_at };
				}),
			);
		},

		unlock: (who: Who, user: string) =>
			managed(
				sql,
				Effect.gen(function* () {
					const owner = yield* ownerWithLocks(sql, who);
					const person = yield* personOf(sql, user);
					const unlocked = (yield* forgetTries(sql, triesOf(person))) > 0;
					if (unlocked)
						yield* audit(
							sql,
							`user:${owner}`,
							"password.unlock",
							`user:${user}`,
							{},
						);
					return { unlocked };
				}),
			),
	};
};
