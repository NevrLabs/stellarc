import { parseArgs } from "node:util";
import { Effect } from "effect";
import type { Pool } from "pg";
import { Refused, roles, typedReason } from "./area";
import { audit } from "./audit";
import { type Sql, transaction } from "./db";
import { assertInstance } from "./instance";
import {
	lockOwners,
	makeOwner,
	ownerIssuer,
	ownerLogin,
	ownerPasswordRule,
} from "./migrate";
import { assertMigrated } from "./migrations";
import { lockOrg } from "./orgs";
import {
	asOwner,
	assertOwnerLogin,
	command,
	operator,
	setting,
} from "./owner-command";
import { OWNER } from "./roles";
import { loadSecrets } from "./secrets";
import { endSessions } from "./sessions";
import { emailTag, signInEmail } from "./sign-in";

/** Refuses another database than the one that is meant, before anything else is read. */
const assertMeant = Effect.fnUntraced(function* (
	sql: Sql,
	instance: string,
	origin: string,
) {
	const [row] = yield* sql<{ id: string }>`SELECT id FROM auth_instance`;
	if (row?.id !== instance) throw new Refused(409, "wrong_instance");
	yield* assertInstance(sql, origin);
});

/** The person with this address and the platform org's owners, as they are now. */
const standing = Effect.fnUntraced(function* (
	sql: Sql,
	org: string,
	email: string,
) {
	const [pin] = yield* sql<{
		org_id: string;
	}>`SELECT org_id FROM auth_platform`;
	if (pin?.org_id !== org) throw new Refused(409, "platform_org_pinned");
	const [person] = yield* sql<{
		id: string;
		banned: boolean | null;
		role: string | null;
	}>`
		SELECT u.id, u.banned, m.role FROM "user" u
			LEFT JOIN member m ON m."userId" = u.id AND m."organizationId" = ${org}
		WHERE lower(u.email) = ${email}`;
	const others = (yield* sql<{ role: string }>`
		SELECT role FROM member WHERE "organizationId" = ${org} AND "userId" <> ${person?.id ?? ""}`).filter(
		({ role }) => roles(role).includes(OWNER),
	).length;
	const held = person && person.role !== null ? roles(person.role) : undefined;
	// An owner who is banned is locked out, and this is their way back. Anybody else who is
	// was deactivated by an owner, who took the role from them first if they had it.
	if (person?.banned && !held?.includes(OWNER))
		throw new Refused(409, "user_deactivated");
	return {
		person: person && { id: person.id },
		held,
		others,
		/** What will be another than it is, and the same words in the audit row. */
		changes: {
			created: !person,
			// Also one that has ended: the sign-in can't lift it.
			unbanned: person?.banned === true,
			password: true,
			owner: !held?.includes(OWNER),
		},
	};
});

type Meant = {
	origin: string;
	sql: Sql;
	/** The id of the installation that is meant. */
	instance: string;
	org: string;
	email: string;
};

/** What `recoverOwner` would change. Asks for no password. */
export async function showOwner(meant: Meant) {
	const { sql, origin, instance, org } = meant;
	const email = signInEmail(meant.email);
	if (!email)
		throw new Error("STELLARC_AUTH_OWNER_EMAIL: not an email sign-in accepts");
	await assertOwnerLogin(sql);
	await assertMigrated(sql);
	return transaction(
		sql,
		Effect.gen(function* () {
			yield* assertMeant(sql, instance, origin);
			const { person, others, changes } = yield* standing(sql, org, email);
			const [open] = yield* sql<{ sessions: number; renewals: number }>`
				SELECT (SELECT count(*)::int FROM session WHERE "userId" = ${person?.id ?? ""} AND "expiresAt" > clock_timestamp()) AS sessions,
					(SELECT count(*)::int FROM "oauthRefreshToken" WHERE "userId" = ${person?.id ?? ""}) AS renewals`;
			return {
				user: person?.id ?? null,
				...changes,
				...open,
				other_owners: others,
			};
		}),
	);
}

/** Owner-only, while the service runs. Makes one person a platform owner who can sign
 * in, whatever is in the way: banned, without a password or without the role, or not
 * there. All of their sessions end. Other owners are counted and left alone: a database
 * can't see that somebody lost a phone. All of it or nothing. */
export async function recoverOwner({
	secret,
	database,
	password,
	by,
	reason,
	seams,
	...meant
}: Meant & {
	secret: string;
	database: Pool;
	password: string;
	/** The name of whoever runs it. */
	by: string;
	reason: string;
	seams?: { locked?: () => Promise<void> };
}) {
	const { sql, origin, instance, org } = meant;
	const who = operator(by);
	const why = typedReason(reason);
	const secrets = await loadSecrets(sql, secret);
	const owner = await ownerLogin(ownerIssuer({ origin, secrets, database }), {
		email: meant.email,
		password,
	});
	await assertOwnerLogin(sql);
	await assertMigrated(sql);
	// Right database first, then the rule: a wrong one is said as that, not as
	// a password the list refuses.
	await transaction(
		sql,
		Effect.gen(function* () {
			yield* assertMeant(sql, instance, origin);
		}),
	);
	// The password typed here is a new one, whoever it is for: the rule holds.
	await ownerPasswordRule(sql, owner.email, password);
	return transaction(
		sql,
		Effect.gen(function* () {
			yield* assertMeant(sql, instance, origin);
			yield* lockOwners(sql);
			// As for whoever gives a role there: nobody else changes its members now.
			yield* lockOrg(sql, org);
			const { person, held, others, changes } = yield* standing(
				sql,
				org,
				owner.email,
			);
			const user = yield* makeOwner(
				sql,
				org,
				owner,
				person && {
					...person,
					held,
					tag: `email:${emailTag(secrets, owner.email)}`,
				},
			);
			// A check holds the recovery here, between the password and the end of
			// the sessions, to see a sign-in wait.
			if (seams?.locked) yield* Effect.promise(seams.locked);
			const actor = "system:owner-command";
			const { sessions, renewals } = yield* endSessions(sql, user, {
				actor,
				by: "system",
				why: "owner_recover",
				renewals: true,
			});
			const done = {
				...changes,
				sessions,
				renewals,
				other_owners: others,
				roles_before: held ?? [],
			};
			yield* audit(sql, actor, "owner.recover", `user:${user}`, {
				org,
				by: who,
				...done,
				private: { reason: why },
			});
			return { user, ...done };
		}),
	);
}

/** `bun src/recover-owner.ts --instance <id> (--show | --by <name> --reason <text>)`.
 * The password comes on stdin, never as an argument, and is printed nowhere. */
if (import.meta.main)
	await command(async () => {
		const usage =
			"Usage: bun src/recover-owner.ts --instance <id> --by <your name> --reason <text> < password-file, or --instance <id> --show";
		const { values } = (() => {
			try {
				return parseArgs({
					options: {
						instance: { type: "string" },
						by: { type: "string" },
						reason: { type: "string" },
						show: { type: "boolean" },
					},
				});
			} catch {
				// Its own words repeat what was typed, a password too.
				throw new Error(usage);
			}
		})();
		const { instance, by, reason, show } = values;
		if (!instance || (!show && (!by || !reason))) throw new Error(usage);
		return asOwner(async ({ sql, database }) => {
			const meant = {
				sql,
				instance,
				origin: setting("STELLARC_AUTH_ORIGIN"),
				org: setting("STELLARC_AUTH_PLATFORM_ORG"),
				email: setting("STELLARC_AUTH_OWNER_EMAIL"),
			};
			const answer = show
				? await showOwner(meant)
				: await recoverOwner({
						...meant,
						database,
						secret: setting("STELLARC_AUTH_SECRET"),
						password: (await Bun.stdin.text()).replace(/\r?\n$/, ""),
						by: by ?? "",
						reason: reason ?? "",
					});
			return JSON.stringify(answer, null, 2);
		});
	});
