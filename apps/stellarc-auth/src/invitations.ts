import { createHash, randomBytes } from "node:crypto";
import { Effect } from "effect";
import {
	type Area,
	displayName,
	existingOrg,
	json,
	ownsPlatform,
	Refused,
	ROLE,
	requireOrgReader,
	roles,
	rolesIn,
	type Who,
} from "./area";
import { audit } from "./audit";
import { known, page } from "./conventions";
import { assertIndex, managed, SNAPSHOT, type Sql, transaction } from "./db";
import { instanceId } from "./instance";
import { hasOwner, mayChangeRoles, nameList } from "./members";
import { ownerOrAdmin, ownersLocks } from "./orgs";
import { checkNewPassword, MAX_PASSWORD, passwordAlert } from "./password-rule";
import { credentialOf } from "./password-store";
import { undefinedRoles } from "./roles";
import { emailTag, escapeHtml, htmlPage, signInEmail } from "./sign-in";
import { deviceOf } from "./signin-throttle";

/** How long a link works. */
const DAYS = 7;
/** The most open ones that an org has. */
const MAX_OPEN = 100;

/** How somebody comes into an organization: a link, and the password of the
 * account with the address it was made for. */
export const area: Area = {
	// The tables are Better Auth's (`issuer.ts`).
	restore: {},
	// No `UPDATE`: nothing here changes a person or a password that is there, and
	// whoever is added is neither an admin of Better Auth's nor banned.
	grants: {
		invitation: "SELECT, INSERT, DELETE",
		member: "INSERT",
		'"user"':
			'INSERT (id, name, email, "emailVerified", "createdAt", "updatedAt")',
		account:
			'INSERT (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")',
	},
	events: {
		"invitation.create": { says: "Someone was invited into an organization" },
		"invitation.revoke": { says: "An invitation was taken back" },
		"invitation.accept": {
			says: "Someone accepted an invitation and is a member now",
		},
		// Whether an address has an account is not for an organization to know.
		"user.create": {
			says: "An account was made for the first owner of an organization",
			to: "platform",
		},
		"invitation.deny": {
			says: "Someone could not accept an invitation",
			to: "platform",
		},
	},
	// With two, whoever may add a row could sign in as anybody.
	assertReady: (sql) =>
		assertIndex(
			sql,
			"invitations-one-password",
			`CREATE UNIQUE INDEX account_one_password ON public.account USING btree ("userId") WHERE ("providerId" = 'credential'::text)`,
		),
	routes({ apps, issuer, origin, passwords, secrets, sql }) {
		const store = invitationStore(sql, origin);
		const shortest = async () => (await apps.settings()).password_min_length;
		return [
			{
				method: "POST",
				path: "/v1/orgs/:org/invitations",
				deny: "manage.deny",
				about: ({ org }) => ({ org }),
				caller: "person",
				answer: async ({ who, params, body }) =>
					json(await store.invite(who, params.org, await body()), 201),
			},
			{
				method: "GET",
				path: "/v1/orgs/:org/invitations",
				deny: "manage.deny",
				about: ({ org }) => ({ org }),
				caller: "person",
				answer: async ({ who, params, query }) =>
					json(await store.list(who, params.org, query)),
			},
			{
				method: "DELETE",
				path: "/v1/orgs/:org/invitations/:hash",
				deny: "manage.deny",
				about: ({ org }) => ({ org }),
				caller: "person",
				answer: async ({ who, params }) =>
					json(await store.revoke(who, params.org, params.hash)),
			},
			{
				// Opened from a mail or a chat, by a scanner too: it changes nothing.
				method: "GET",
				path: "/v1/invitation",
				deny: "invitation.deny",
				caller: "browser",
				async answer({ context, query }) {
					context.page = goneOnly;
					const token = query.get("token") ?? "";
					const found = await store.look(token);
					return invitationPage(
						token,
						found,
						found.account ? undefined : await shortest(),
					);
				},
			},
			{
				method: "POST",
				path: "/v1/invitation",
				deny: "invitation.deny",
				caller: "browser",
				async answer({ context, form, request }) {
					const fields = await form();
					const token = fields.get("token") ?? "";
					const password = fields.get("password") ?? "";
					const name = fields.get("name") ?? "";
					context.page = goneOnly;
					// An unknown token costs no hash and counts for nobody.
					const found = await store.look(token);
					const { account, email, first, org } = found;
					context.org = org;
					context.subject = account
						? `user:${account.id}`
						: `email:${emailTag(secrets, email)}`;
					const set = await apps.settings();
					context.page = (error) => {
						// Always the page that asks for the password of an account: the same
						// with one and without, or whoever made the link learns which.
						if (error.reason === "invalid_credentials")
							return invitationPage(token, found, undefined, {
								status: 401,
								alert:
									"That is not the password of the account with this address.",
							});
						const alert =
							error.reason === "invalid_name"
								? "Your name has 1 to 64 characters, and no space before or after it."
								: passwordAlert(error);
						return alert
							? invitationPage(token, found, set.password_min_length, {
									status: error.status,
									alert,
									name,
								})
							: goneOnly(error);
					};

					const making = first && !account;
					if (making) {
						displayName(name);
						await checkNewPassword(password, email, set);
					}
					// Choosing a first password is no guess at one: it is hashed, not counted, or a
					// stranger would shut an invited person out before they have an account to unlock.
					// Somebody with an account is counted, as at the sign-in page. Before the transaction,
					// which holds locks.
					const hash = await (making
						? passwords.hashed(async () =>
								(await issuer.auth.$context).password.hash(password),
							)
						: passwords.tried(
								{
									subject: `email:${emailTag(secrets, email)}`,
									device: deviceOf(
										request,
										secrets,
										email,
										account?.changed_at,
									),
								},
								context,
								async (right) => {
									const { password: hasher } = await issuer.auth.$context;
									// Hashed all the same, so that the answer is as slow without an account.
									if (!account?.hash) {
										await hasher.hash(password);
										return undefined;
									}
									if (!(await hasher.verify({ hash: account.hash, password })))
										return undefined;
									right();
									return account?.hash;
								},
							));
					// Here, and not only below: a stranger never waits for an org.
					if (!hash || !(making || account?.hash))
						throw new Refused(401, "invalid_credentials");
					await store.accept(token, org, hash, making ? name : undefined);
					return linkPage(
						"You are in",
						`<h1>You are in ${escapeHtml(found.org_name)}</h1>
<p>${escapeHtml(email)} is a member of ${escapeHtml(found.org_name)} (${escapeHtml(org)}) now. Sign in through the app you want to use, with the same address and password.</p>`,
						200,
					);
				},
			},
		];
	},
};

/** A page whose address has the token: whatever it asks for says only where from,
 * and whoever opened it can't send its window elsewhere. */
const linkPage = (title: string, main: string, status: number) =>
	htmlPage(title, main, status, {
		"referrer-policy": "strict-origin",
		"cross-origin-opener-policy": "same-origin",
	});
const gone = () => new Refused(410, "invitation_gone");
/** One page for a link that does not work, whyever that is. */
const goneOnly = (error: Refused) =>
	error.reason === "invitation_gone"
		? linkPage(
				"No invitation",
				`<h1>This invitation does not work</h1>
<p>It was used, taken back or replaced, or it is older than ${DAYS} days. Ask whoever sent it for a new one.</p>`,
				410,
			)
		: undefined;

/** What a link leads to. `min`: whoever has it may choose a password, of so many
 * characters at least, if it is one that makes an account. */
function invitationPage(
	token: string,
	{ email, first, given, inviter_name, org, org_name }: Found,
	min: number | undefined,
	{
		status = 200,
		alert = "",
		name = "",
	}: { status?: number; alert?: string; name?: string } = {},
) {
	const address = escapeHtml(email);
	const fields =
		first && min !== undefined
			? `<p>There is no account with this address yet. Choose a password and you have one.</p>
<p><label>Your name <input type="text" name="name" autocomplete="name" maxlength="64" value="${escapeHtml(name)}" required></label></p>
<p><label>New password, at least ${min} characters <input type="password" name="password" autocomplete="new-password" minlength="${min}" maxlength="${MAX_PASSWORD}" required></label></p>`
			: `<p>To accept, you need an account with this address. Without one, tell whoever sent you the link.</p>
<p><label>Password of that account <input type="password" name="password" autocomplete="current-password" required></label></p>`;
	return linkPage(
		"Invitation",
		`<h1>Join ${escapeHtml(org_name)}</h1>
<p>${escapeHtml(inviter_name)} invites ${address} to ${escapeHtml(org_name)} (${escapeHtml(org)}) as ${escapeHtml(given.join(", "))}.</p>
${alert ? `<p role="alert">${escapeHtml(alert)}</p>\n` : ""}<form method="post" action="/v1/invitation">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<p><label>Email <input type="email" autocomplete="username" value="${address}" readonly></label></p>
${fields}
<p><button type="submit">Accept</button></p>
</form>`,
		status,
	);
}

/** Whoever invites, and the org they invite to, as they are now. */
type Standing = {
	banned: boolean;
	/** They are a platform owner, and that org's lock is held. */
	platform: boolean;
	/** What they hold in the org. */
	held: readonly string[];
	/** The org has an owner who can sign in, or is the platform's. */
	owned: boolean;
	/** What is given and is no role of the org. */
	unknown: readonly string[];
};
const standing = Effect.fnUntraced(function* (
	sql: Sql,
	inviter: string,
	org: string,
	given: readonly string[],
	platformLocked: boolean,
) {
	const [row] = yield* sql<{
		banned: boolean | null;
		role: string | null;
		platform_role: string | null;
		is_platform: boolean | null;
	}>`
		SELECT u.banned, m.role, p.role AS platform_role, a.org_id = ${org} AS is_platform FROM "user" u
			LEFT JOIN auth_platform a ON true
			LEFT JOIN member m ON m."userId" = u.id AND m."organizationId" = ${org}
			LEFT JOIN member p ON p."userId" = u.id AND p."organizationId" = a.org_id
		WHERE u.id = ${inviter}`;
	const now: Standing = {
		// Also when the ban has ended, as at sign-in.
		banned: !row || row.banned === true,
		platform: platformLocked && roles(row?.platform_role).includes("owner"),
		held: roles(row?.role),
		// The platform org's comes from the owner CLI: no link makes an account that
		// owns the platform, whatever became of its owners.
		owned: row?.is_platform === true || (yield* hasOwner(sql, org)),
		unknown: yield* undefinedRoles(sql, org, given),
	};
	return now;
});

/** Whether somebody may invite a person with these roles, who holds none yet.
 * Asked when the invitation is made and when it is accepted: by itself it is no
 * authority. The answer is whether it is the platform's for a first owner, which
 * alone may make an account. */
function mayInvite(
	{ banned, platform, held, owned, unknown }: Standing,
	given: readonly string[],
	self: boolean,
) {
	if (banned) throw new Refused(403, "user_banned");
	const onlyOwner = given.join() === "owner";
	if (platform && onlyOwner && !owned && !self) return true;
	if (platform && !held.some((role) => role === "owner" || role === "admin")) {
		// A platform owner gives an org they do not run a first owner, no more.
		if (!onlyOwner) throw new Refused(400, "invalid_roles");
		if (self) throw new Refused(403, "own_role");
		throw new Refused(409, "org_has_owner");
	}
	mayChangeRoles({
		actor: held,
		self,
		held: [],
		banned: false,
		anotherOwner: true,
		add: given,
		remove: [],
		unknown,
	});
	return false;
}

/** The token is in the link and nowhere else. */
const idOf = (token: string) =>
	createHash("sha256").update(token).digest("hex");

/** The open invitation that a link is for, if whoever made it may still make it. */
const invited = Effect.fnUntraced(function* (sql: Sql, id: string) {
	// A restored database is closed to the invitation page too.
	yield* instanceId(sql);
	const [row] = yield* sql<{
		id: string;
		org: string;
		org_name: string;
		email: string;
		role: string;
		inviter: string;
		inviter_name: string;
	}>`
		SELECT i.id, o.id AS org, o.name AS org_name, i.email, i.role, u.id AS inviter, u.name AS inviter_name
		FROM invitation i JOIN organization o ON o.id = i."organizationId" JOIN "user" u ON u.id = i."inviterId"
		WHERE i.id = ${id} AND i."expiresAt" > clock_timestamp()`;
	if (!row) throw gone();
	const given = roles(row.role);
	const now = yield* standing(sql, row.inviter, row.org, given, true);
	try {
		return { ...row, given, first: mayInvite(now, given, false) };
	} catch (error) {
		throw error instanceof Refused ? gone() : error;
	}
});

/** The account that signs in with this address, and its password's hash. A temporary
 * password is none here: all it opens is the page that asks for another. */
const accountOf = Effect.fnUntraced(function* (sql: Sql, email: string) {
	const found = yield* credentialOf(sql, { email });
	return found && { ...found, hash: found.must_change ? null : found.hash };
});
type Found = Effect.Success<ReturnType<typeof invited>>;

/** The password of somebody who has none. */
export const addPassword = (sql: Sql, user: string, hash: string) => sql`
	INSERT INTO account(id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
	VALUES (${crypto.randomUUID()}, ${user}, 'credential', ${user}, ${hash}, now(), now())`;
/** A new account, with a password if there is a `hash`. Its id, or nothing when the
 * address has one already, also one that somebody else is making just now: that is
 * waited for. */
export const addPerson = Effect.fnUntraced(function* (
	sql: Sql,
	person: {
		/** One that is free. Without it a new one is made. */
		id?: string;
		name: string;
		email: string;
		verified: boolean;
		hash?: string;
	},
) {
	const { id = crypto.randomUUID(), name, email, verified, hash } = person;
	const [made] = yield* sql<{ id: string }>`
		INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt")
		SELECT ${id}, ${name}, ${email}, ${verified}::boolean, now(), now()
		WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE lower(email) = ${email})
		ON CONFLICT (email) DO NOTHING RETURNING id`;
	if (!made) return undefined;
	if (hash !== undefined) yield* addPassword(sql, made.id, hash);
	return made.id;
});
/** Whoever is no member of the org yet. */
export const addMember = (
	sql: Sql,
	org: string,
	user: string,
	held: readonly string[],
) => sql`
	INSERT INTO member(id, "organizationId", "userId", role, "createdAt")
	VALUES (${crypto.randomUUID()}, ${org}, ${user}, ${held.join(",")}, now())`;

/** In seconds, as in a token. */
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** Whoever could take the roles from a member who holds them may take an
 * invitation back that gives them, and a platform owner any. Replacing one is
 * taking it back too. */
const mayTakeBack = Effect.fnUntraced(function* (
	sql: Sql,
	who: Who,
	org: string,
	given: readonly string[],
	platformLocked: boolean,
) {
	if (platformLocked && (yield* ownsPlatform(sql, who))) return;
	mayChangeRoles({
		actor: (yield* rolesIn(sql, who, org)) ?? [],
		self: false,
		held: given,
		banned: false,
		anotherOwner: true,
		add: [],
		remove: given,
		unknown: [],
	});
});

const invitationStore = (sql: Sql, origin: string) => ({
	/** For the org's owners and admins, and for a platform owner who gives it its
	 * first owner. It never says whether the address has an account. */
	invite: (who: Who, org: string, body: Record<string, unknown>) =>
		managed(
			sql,
			Effect.gen(function* () {
				const platform = yield* ownerOrAdmin(sql, who, org);
				const input = known(body, ["email", "roles"]);
				const email =
					typeof input.email === "string" ? signInEmail(input.email) : null;
				if (!email) throw new Refused(400, "invalid_email");
				const given = nameList(input.roles, (name) => ROLE.test(name)).sort();
				if (!given.length) throw new Refused(400, "invalid_roles");
				yield* existingOrg(sql, org);
				const [me] = yield* sql<{ email: string }>`
					SELECT lower(email) AS email FROM "user" WHERE id = ${who.sub}`;
				mayInvite(
					yield* standing(sql, who.sub, org, given, platform),
					given,
					me?.email === email,
				);
				const [member] = yield* sql`
					SELECT 1 FROM member m JOIN "user" u ON u.id = m."userId"
					WHERE m."organizationId" = ${org} AND lower(u.email) = ${email}`;
				if (member) throw new Refused(409, "already_member");

				const [current] = yield* sql<{ role: string }>`
					SELECT role FROM invitation WHERE "organizationId" = ${org}
						AND email = ${email} AND "expiresAt" > clock_timestamp()`;
				if (current)
					yield* mayTakeBack(sql, who, org, roles(current.role), platform);

				const token = randomBytes(32).toString("base64url");
				const id = idOf(token);
				// The one for the same address is replaced, and those that are over go.
				const old = yield* sql<{ id: string; email: string }>`
					DELETE FROM invitation WHERE "organizationId" = ${org}
						AND (email = ${email} OR "expiresAt" <= clock_timestamp())
					RETURNING id, email`;
				const [open] = yield* sql<{ n: number }>`
					SELECT count(*)::int AS n FROM invitation WHERE "organizationId" = ${org}`;
				if (open.n >= MAX_OPEN)
					throw new Refused(409, "too_many_invitations", { max: MAX_OPEN });
				const [made] = yield* sql<{ until: Date }>`
					INSERT INTO invitation(id, "organizationId", email, role, status, "expiresAt", "createdAt", "inviterId")
					VALUES (${id}, ${org}, ${email}, ${given.join(",")}, 'pending', now() + make_interval(days => ${DAYS}), now(), ${who.sub})
					RETURNING "expiresAt" AS until`;
				const previous = old.find((row) => row.email === email)?.id;
				yield* audit(
					sql,
					`user:${who.sub}`,
					"invitation.create",
					`org:${org}`,
					{
						org,
						invitation: id,
						roles: given,
						...(previous ? { previous } : {}),
					},
				);
				return {
					id,
					email,
					roles: given,
					expires_at: seconds(made.until),
					/** Said here and never again. */
					link: `${origin}/v1/invitation?token=${token}`,
				};
			}),
		),

	/** For the same people. One page of the open ones, by id. */
	list: (who: Who, org: string, query: URLSearchParams) =>
		managed(
			sql,
			Effect.gen(function* () {
				yield* requireOrgReader(sql, who, org);
				const { after, rows, cut } = page(query);
				yield* existingOrg(sql, org);
				const found = yield* sql<{
					id: string;
					email: string;
					role: string;
					invited_by: string;
					until: Date;
				}>`
					SELECT id, email, role, "inviterId" AS invited_by, "expiresAt" AS until FROM invitation
					WHERE "organizationId" = ${org} AND "expiresAt" > clock_timestamp() AND id COLLATE "C" > ${after}
					ORDER BY id COLLATE "C" LIMIT ${rows}`;
				const { shown, next } = cut(found, ({ id }) => id);
				return {
					invitations: shown.map(({ id, email, role, invited_by, until }) => ({
						id,
						email,
						roles: roles(role),
						invited_by,
						expires_at: seconds(until),
					})),
					next,
				};
			}),
			SNAPSHOT,
		),

	revoke: (who: Who, org: string, id: string) =>
		managed(
			sql,
			Effect.gen(function* () {
				const platform = yield* ownerOrAdmin(sql, who, org);
				yield* existingOrg(sql, org);
				const [found] = yield* sql<{ role: string; inviter: string }>`
					SELECT role, "inviterId" AS inviter FROM invitation
					WHERE id = ${id} AND "organizationId" = ${org} AND "expiresAt" > clock_timestamp()`;
				if (!found) throw new Refused(404, "unknown_invitation");
				const given = roles(found.role);
				yield* mayTakeBack(sql, who, org, given, platform);
				yield* sql`DELETE FROM invitation WHERE id = ${id}`;
				yield* audit(
					sql,
					`user:${who.sub}`,
					"invitation.revoke",
					`org:${org}`,
					{
						org,
						invitation: id,
						roles: given,
						invited_by: found.inviter,
					},
				);
				return { revoked: id };
			}),
		),

	/** What a link is for, of one moment and without a lock: enough to show it, and
	 * to know which password to ask for. */
	look: (token: string) =>
		transaction(
			sql,
			Effect.gen(function* () {
				const found = yield* invited(sql, idOf(token));
				return { ...found, account: yield* accountOf(sql, found.email) };
			}),
			SNAPSHOT,
		),

	/** Makes somebody a member who has the link and has shown the password. `hash` is
	 * the account's, that it was checked against, or the one of a new account, which
	 * has a `name`. All that was read before the locks is read again.
	 *
	 * A `managed` one, though nobody is signed in: it can wait for an org as long as
	 * any other change, and must not hold more than half of the connections. A
	 * stranger never gets here to take a turn from somebody. */
	accept: (token: string, org: string, hash: string, name?: string) =>
		managed(
			sql,
			Effect.gen(function* () {
				yield* ownersLocks(sql, org);
				const found = yield* invited(sql, idOf(token));
				const { id, email, first, given, inviter } = found;
				const account = yield* accountOf(sql, email);
				let user: string | undefined;
				if (name === undefined) {
					if (account?.hash === hash) user = account.id;
				} else if (first && !account)
					// Somebody else may be making it, by a link to another org.
					user = yield* addPerson(sql, { name, email, verified: false, hash });
				if (!user) throw new Refused(401, "invalid_credentials");
				// Also when the ban has ended, as at sign-in.
				if (account?.banned) throw new Refused(403, "sign_in_refused");
				if (user === inviter) throw new Refused(403, "own_role");
				const [member] = yield* sql`
					SELECT 1 FROM member WHERE "organizationId" = ${org} AND "userId" = ${user}`;
				if (member) throw new Refused(409, "already_member");
				yield* addMember(sql, org, user, given);
				yield* sql`DELETE FROM invitation WHERE id = ${id}`;
				const detail = { org, invitation: id, invited_by: inviter };
				const who = `user:${user}`;
				if (name !== undefined)
					yield* audit(sql, who, "user.create", who, detail);
				yield* audit(sql, who, "invitation.accept", who, {
					...detail,
					roles: given,
				});
			}),
		),
});
