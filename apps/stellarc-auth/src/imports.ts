import { createHash } from "node:crypto";
import { Effect } from "effect";
import { z } from "zod";
import { type Area, displayName, ORG, ROLE, roles } from "./area";
import { auditAll } from "./audit";
import { assertConstraint, type Sql, transaction } from "./db";
import { instanceId } from "./instance";
import { addMember, addPassword, addPerson } from "./invitations";
import { nameList } from "./members";
import { lockOrg, ownersLocks } from "./orgs";
import { isOwnHash } from "./password-rule";
import { BUILTIN, MAX_ROLES, undefinedRoles } from "./roles";
import { endSessionsOf } from "./sessions";
import { signInEmail } from "./sign-in";

/** People, organizations and memberships from a file, by the owner's command
 * (`import.ts`). No route. */
export const area: Area = {
	restore: { auth_import_link: "keep" },
	// Of a person who is deleted, what was made from their password goes (`users.ts`).
	grants: { auth_import_link: "SELECT (kind, local_id), UPDATE (written)" },
	events: {
		"import.run": { says: "A file of people was imported", to: "platform" },
		"import.org": { says: "An import made an organization, or changed it" },
		// Whether an address has an account is not for an organization to know.
		"import.user": {
			says: "An import made an account, or changed it",
			to: "platform",
		},
		"import.member": { says: "An import gave somebody roles" },
	},
	/** The import's `ON CONFLICT` needs the key, and one thing of a source with two ids
	 * here would be two answers. */
	async assertReady(sql) {
		for (const [name, made] of [
			["auth_import_link_pkey", "PRIMARY KEY (source, kind, ext)"],
			[
				"auth_import_link_source_kind_local_id_key",
				"UNIQUE (source, kind, local_id)",
			],
			[
				"auth_import_link_kind_check",
				"CHECK ((kind = ANY (ARRAY['org'::text, 'user'::text, 'member'::text])))",
			],
		])
			await assertConstraint(
				sql,
				"import-links",
				"auth_import_link",
				name,
				made,
			);
	},
};

export const MAX_BYTES = 8 * 1024 * 1024;
/** ponytail: one transaction, so what it changes waits for all of it. More is
 * several runs. */
const MAX_RECORDS = 5000;

/** The source's own id of something. It is in the answer, so it can't be an
 * address. */
const ext = z.string().regex(/^[A-Za-z0-9._:|-]{1,128}$/);
const local = z.string().optional();
const RECORDS = {
	orgs: z.strictObject({ ext, name: z.string(), id: local, link: local }),
	users: z.strictObject({
		ext,
		id: local,
		link: local,
		email: z.string(),
		email_verified: z.boolean(),
		name: z.string(),
		disabled: z.boolean().optional(),
		had_mfa: z.boolean().optional(),
		must_change: z.boolean().optional(),
		password: z.string().optional(),
		identities: z
			.array(
				z.strictObject({
					issuer: z.string(),
					client_id: z.string(),
					subject: z.string(),
				}),
			)
			.optional(),
	}),
	members: z.strictObject({ org: ext, user: ext, roles: z.array(z.string()) }),
};
const FILE = z.strictObject({
	source: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
	orgs: z.array(z.unknown()),
	users: z.array(z.unknown()),
	members: z.array(z.unknown()),
});

/** Something about one record. `at` is its place in the file, and `ext` and `id` are
 * ids: never an address, a name, a hash or anything else that somebody typed. */
type Note = { at?: string; ext?: string; id?: string } & Record<
	string,
	unknown
>;
export type Reply = {
	/** Of the file. Nothing for one that was not read. */
	sha256: string | null;
	apply: boolean;
	counts: Record<string, number>;
	errors: Note[];
	warnings: Note[];
	/** Every org and person of the file, and who they are here. */
	map: { kind: "org" | "user"; ext: string; id: string }[];
};
const nothing = () => ({
	orgs_made: 0,
	orgs_linked: 0,
	roles_made: 0,
	users_made: 0,
	users_linked: 0,
	passwords_replaced: 0,
	passwords_cleared: 0,
	users_banned: 0,
	members_made: 0,
	members_linked: 0,
	members_changed: 0,
	members_released: 0,
	without_password: 0,
});
/** Takes the transaction back, and has the answer. */
class Undone extends Error {
	constructor(readonly reply: Reply) {
		super("undone");
	}
}
/** Nothing was written, and this is why. */
export const refusal = (
	sha256: string | null,
	apply: boolean,
	errors: Note[],
	warnings: Note[] = [],
): Reply => ({ sha256, apply, counts: nothing(), errors, warnings, map: [] });

const digest = (text: string | Uint8Array) =>
	createHash("sha256").update(text).digest("hex");
const passes = (check: () => unknown) => {
	try {
		check();
		return true;
	} catch {
		return false;
	}
};

/** Of a hash in another format: a name we know, and nothing else. What stands between
 * two `$` may be somebody's password. */
const formatOf = (hash: string) =>
	/^\$(2[abxy]?|argon2(?:id|i|d)|bcrypt(?:_sha256)?|scrypt|md5|[156]|P|H|S)\$/.exec(
		hash,
	)?.[1] ??
	/^(?:django_)?pbkdf2[-_]sha(?:1|256|512)\$/.exec(hash)?.[0].slice(0, -1) ??
	"unknown";

type Placed<T> = T & { at: string };
type Org = Placed<z.infer<typeof RECORDS.orgs>>;
type Person = Placed<z.infer<typeof RECORDS.users>>;

/** The file, with all that is wrong with it by itself. A record that is wrong is
 * left out, and known by its `ext`: who is in it is not unknown. */
function read(bytes: Uint8Array) {
	const errors: Note[] = [];
	let sent: unknown;
	try {
		sent = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return { errors: [{ error: "invalid_file" }] };
	}
	const file = FILE.safeParse(sent);
	if (!file.success)
		return {
			errors: file.error.issues.map(({ path }) => ({
				error: "invalid_file",
				...(path.length ? { at: path.join(".") } : {}),
			})),
		};
	const { source, orgs, users, members } = file.data;
	const total = orgs.length + users.length + members.length;
	if (total > MAX_RECORDS)
		return { errors: [{ error: "file_too_large", max: MAX_RECORDS }] };

	const broken = { orgs: new Set<string>(), users: new Set<string>() };
	/** The records of one list that have the right fields. */
	const listed = <T>(
		kind: keyof typeof RECORDS,
		list: unknown[],
		schema: z.ZodType<T>,
		wrong: (record: Placed<T>, fail: (error: string) => void) => void,
	) =>
		list.flatMap((sent, i) => {
			const at = `${kind}[${i}]`;
			const known = ext.safeParse((sent as { ext?: unknown } | null)?.ext);
			const who = known.success && kind !== "members" ? known.data : undefined;
			const before = errors.length;
			const fail = (error: string, field = "") =>
				void errors.push({ error, at: at + field, ...(who && { ext: who }) });
			const record = schema.safeParse(sent);
			if (record.success) wrong({ ...record.data, at }, fail);
			else
				for (const { path } of record.error.issues)
					fail("invalid_file", path.map((name) => `.${String(name)}`).join(""));
			if (errors.length === before && record.success)
				return [{ ...record.data, at }];
			if (who && kind !== "members") broken[kind].add(who);
			return [];
		});
	const once = () => {
		const seen = new Set<string>();
		return (key: string) => seen.size === seen.add(key).size;
	};
	/** What an org and a person have in common. */
	const named = () => {
		const twice = once();
		return (
			{ ext, id, link, name }: Org | Person,
			fail: (error: string) => void,
		) => {
			// Two of one `ext`, or one that is both new and here already.
			if (twice(ext) || (id !== undefined && link !== undefined))
				fail("invalid_file");
			if ([id, link].some((one) => one !== undefined && !ORG.test(one)))
				fail("bad_id");
			if (!passes(() => displayName(name))) fail("bad_name");
		};
	};
	const [nameOrg, nameUser, emailTwice, memberTwice] = [
		named(),
		named(),
		once(),
		once(),
	];
	const all = {
		source,
		orgs: listed<z.infer<typeof RECORDS.orgs>>(
			"orgs",
			orgs,
			RECORDS.orgs,
			nameOrg,
		),
		users: listed<z.infer<typeof RECORDS.users>>(
			"users",
			users,
			RECORDS.users,
			(person, fail) => {
				nameUser(person, fail);
				// A live agent's id is nobody's.
				if ([person.id, person.link].some((one) => one?.startsWith("agent_")))
					fail("bad_id");
				const email = signInEmail(person.email);
				if (!email) fail("bad_email");
				else if (emailTwice(email)) fail("duplicate_email");
			},
		),
		members: listed<z.infer<typeof RECORDS.members>>(
			"members",
			members,
			RECORDS.members,
			({ org, user, roles }, fail) => {
				if (memberTwice(`${org}/${user}`)) fail("invalid_file");
				if (!passes(() => nameList(roles, (name) => ROLE.test(name))))
					fail("bad_role");
			},
		),
		broken,
	};
	return { file: all, errors };
}
type File = NonNullable<ReturnType<typeof read>["file"]>;

type Link = {
	kind: "org" | "user" | "member";
	ext: string;
	local_id: string;
	made: boolean;
	written: string | null;
};

/** The platform owner with this address, who is not banned. */
export const platformOwner = Effect.fnUntraced(function* (
	sql: Sql,
	by: string,
) {
	const found = yield* sql<{ id: string; role: string }>`
		SELECT u.id, m.role FROM auth_platform p
			JOIN member m ON m."organizationId" = p.org_id JOIN "user" u ON u.id = m."userId"
		WHERE lower(u.email) = ${signInEmail(by) ?? ""} AND u.banned IS NOT TRUE`;
	return found.find(({ role }) => roles(role).includes("owner"))?.id;
});

/** All of an import, in the caller's transaction: checks everything, then writes.
 * Throws `Undone` when anything is wrong. */
const importAll = Effect.fnUntraced(function* (
	sql: Sql,
	{ file, sha256, by, apply }: Ask & { file: File },
	/** What was wrong with the file already. */
	errors: Note[],
	seams: Seams = {},
) {
	const { source, broken } = file;
	const warnings: Note[] = [];
	const undo: (all?: Note[]) => never = (all = errors) => {
		throw new Undone(refusal(sha256, apply, all, warnings));
	};
	const [lock] = yield* sql<{ free: boolean }>`
		SELECT pg_try_advisory_xact_lock(hashtext('stellarc-auth:import')) AS free`;
	if (!lock.free) undo([{ error: "import_running" }]);

	// As for every change by a platform owner: asked before the wait and after it. Every
	// org that members are added to is locked, the platform's first.
	const strangers = [{ error: "platform_owner_required" }];
	if (!(yield* platformOwner(sql, by))) undo(strangers);
	const [platform] = yield* sql<{
		org_id: string;
	}>`SELECT org_id FROM auth_platform`;
	const known = yield* sql<{ id: string }>`
		SELECT local_id AS id FROM auth_import_link
		WHERE source = ${source} AND kind = 'org' AND ext = ANY(${file.orgs.map(({ ext }) => ext)}::text[])`;
	const held = new Set([
		...known.map(({ id }) => id),
		...file.orgs.flatMap(({ link }) => link ?? []),
	]);
	yield* ownersLocks(
		sql,
		held.delete(platform.org_id) ? platform.org_id : undefined,
	);
	// ponytail: one advisory lock for every org of the file, so thousands of orgs can use
	// up PostgreSQL's lock table (53200); such a file comes in parts (README, *Import*).
	for (const org of [...held].sort()) yield* lockOrg(sql, org);
	const owner = (yield* platformOwner(sql, by)) ?? undo(strangers);

	// 1. What is here.
	const instance = yield* instanceId(sql);
	/** The same every time, so that a dry run says what will be there. */
	const newId = (kind: string, ext: string) =>
		digest(JSON.stringify([instance, source, kind, ext])).slice(0, 32);
	const links = new Map(
		(yield* sql<Link & { here: boolean }>`
			SELECT kind, ext, local_id, made, written, CASE kind
				WHEN 'org' THEN EXISTS (SELECT 1 FROM organization WHERE id = l.local_id)
				WHEN 'user' THEN EXISTS (SELECT 1 FROM "user" WHERE id = l.local_id AND "deletedAt" IS NULL)
				ELSE EXISTS (SELECT 1 FROM member WHERE id = l.local_id) END AS here
			FROM auth_import_link l WHERE source = ${source} ORDER BY kind, ext COLLATE "C"`).map(
			(link) => [`${link.kind} ${link.ext}`, link],
		),
	);
	const idsOf = (kind: "org" | "user", list: readonly (Org | Person)[]) => {
		const ids = list.map(
			({ ext, id, link }) =>
				links.get(`${kind} ${ext}`)?.local_id ?? link ?? id ?? newId(kind, ext),
		);
		return sql`${ids}::text[]`;
	};
	const orgIds = idsOf("org", file.orgs);
	const orgsHere = new Map(
		(yield* sql<{ id: string; name: string }>`
			SELECT id, name FROM organization WHERE id = ANY(${orgIds})`).map(
			(org) => [org.id, org],
		),
	);
	// Also what was filed under the id of an org that is gone: a new one with that id
	// would have its roles, and what they grant.
	const orgsTaken = new Set(
		(yield* sql<{ id: string }>`
			SELECT id FROM organization WHERE id = ANY(${orgIds})
			UNION SELECT slug FROM organization WHERE slug = ANY(${orgIds})
			UNION SELECT org_id FROM auth_role WHERE org_id = ANY(${orgIds})
			UNION SELECT org_id FROM auth_org_ceiling WHERE org_id = ANY(${orgIds})
			UNION SELECT org_id FROM auth_agent WHERE org_id = ANY(${orgIds})
			UNION SELECT local_id FROM auth_import_link WHERE kind = 'org' AND local_id = ANY(${orgIds})`).map(
			({ id }) => id,
		),
	);
	const emailOf = ({ email }: Person) => signInEmail(email) ?? "";
	const usersHere = yield* sql<{
		id: string;
		name: string;
		email: string;
		/** Closed, without an end. */
		closed: boolean;
		banned: boolean;
		/** Their row in `account`, with a hash or without. */
		account: string | null;
		hash: string | null;
		/** What a sign-in has stored the same password anew from (`password-store.ts`). */
		upgraded_from: string | null;
	}>`
		SELECT u.id, u.name, lower(u.email) AS email, u.banned IS TRUE AS banned,
			u.banned IS TRUE AND u."banExpires" IS NULL AS closed,
			a.id AS account, a.password AS hash, s.upgraded_from
		FROM "user" u LEFT JOIN account a ON a."userId" = u.id AND a."providerId" = 'credential'
			LEFT JOIN auth_password_state s ON s.user_id = u.id
		WHERE u."deletedAt" IS NULL
			AND (u.id = ANY(${idsOf("user", file.users)}) OR lower(u.email) = ANY(${file.users.map(emailOf)}::text[]))`;
	const userHere = new Map(usersHere.map((user) => [user.id, user]));
	// Deleted since, whoever made it: its id stays taken too. The row of whoever was
	// deleted by a platform owner is still there (`users.ts`), and gets nothing.
	const goneUsers = new Set(
		(yield* sql<{ id: string }>`
			SELECT local_id AS id FROM auth_import_link WHERE kind = 'user' AND local_id = ANY(${idsOf("user", file.users)})
			UNION SELECT id FROM "user" WHERE "deletedAt" IS NOT NULL AND id = ANY(${idsOf("user", file.users)})`).map(
			({ id }) => id,
		),
	);
	const emailsHere = new Set(usersHere.map(({ email }) => email));
	const membersHere = new Map(
		(yield* sql<{ id: string; org: string; user: string; role: string }>`
			SELECT id, "organizationId" AS org, "userId" AS "user", role FROM member
			WHERE "organizationId" = ANY(${orgIds}) AND "userId" = ANY(${idsOf("user", file.users)})`).map(
			(member) => [`${member.org}/${member.user}`, member],
		),
	);

	// 2. What is to be done, and all that is wrong.
	const counts = nothing();
	const map: Reply["map"] = [];
	const written: Link[] = [];
	/** Whoever an id is for already. Two of the source's can't be one here. */
	const used = new Set(
		[...links.values()].map(({ kind, local_id }) => `${kind} ${local_id}`),
	);
	/** Who a record is here. Nothing when that is wrong. */
	const settle = (
		kind: "org" | "user",
		record: Org | Person,
		here: (id: string) => boolean,
		taken: (id: string) => boolean,
	) => {
		const { at, ext, id: asked, link: linked } = record;
		const fail = (error: string, id?: string): undefined =>
			void errors.push({ error, at, ext, ...(id && { id }) });
		const before = links.get(`${kind} ${ext}`);
		if (before) {
			const { local_id: id, made } = before;
			if (!before.here) return fail("link_dangling", id);
			if ((linked ?? asked ?? id) !== id) return fail("link_differs", id);
			// Made by an import, and the file now says `link`: a link changes nothing,
			// and this one's password and roles are an import's to replace.
			if (linked !== undefined && made) return fail("link_differs", id);
			map.push({ kind, ext, id });
			return { id, made, before };
		}
		const id = linked ?? asked ?? newId(kind, ext);
		if (used.has(`${kind} ${id}`)) return fail("id_taken");
		used.add(`${kind} ${id}`);
		if (linked !== undefined && !here(id)) return fail(`unknown_${kind}`);
		if (linked === undefined && taken(id)) return fail("id_taken");
		map.push({ kind, ext, id });
		return { id, made: linked === undefined, before };
	};
	const differs = (
		{ at, ext }: Org | Person,
		field: "name" | "email",
		here: string | undefined,
		there: string,
	) => {
		if (here !== undefined && here !== there)
			warnings.push({ warning: `${field}_differs`, at, ext });
	};

	type Settled = {
		id: string;
		made: boolean;
		at: string;
		isNew: boolean;
		/** Closed here, or by this file. */
		closed?: boolean;
		/** Banned here for good or for now, or closed by this file. */
		banned?: boolean;
	};
	const orgs = new Map<string, Settled>();
	for (const org of file.orgs) {
		const is = settle(
			"org",
			org,
			(id) => orgsHere.has(id),
			(id) => orgsTaken.has(id),
		);
		if (!is) {
			broken.orgs.add(org.ext);
			continue;
		}
		const { id, made, before } = is;
		differs(org, "name", orgsHere.get(id)?.name, org.name);
		orgs.set(org.ext, { id, made, at: org.at, isNew: made && !before });
		if (!before)
			written.push({
				kind: "org",
				ext: org.ext,
				local_id: id,
				made,
				written: null,
			});
	}

	const users = new Map<string, Settled>();
	const newPeople: { person: Person; id: string; hash?: string }[] = [];
	const newPasswords: { link: Link; hash: string; at: string }[] = [];
	/** The password an earlier file brought, that this one drops or no longer has. */
	const cleared: { link: Link; at: string; gone: boolean }[] = [];
	const bans = new Set<string>();
	for (const person of file.users) {
		const { at, ext, password, disabled, had_mfa, must_change } = person;
		const warn = (warning: string, more: Note = {}) =>
			void warnings.push({ warning, at, ext, ...more });
		const is = settle(
			"user",
			person,
			// A link names somebody here: not somebody a file made and is gone since.
			(id) => userHere.has(id),
			(id) => userHere.has(id) || goneUsers.has(id),
		);
		const isNew = is?.made === true && !is.before;
		// Said of its own, whether the id is here or not.
		if (
			person.link === undefined &&
			!links.has(`user ${ext}`) &&
			emailsHere.has(emailOf(person))
		)
			errors.push({ error: "email_taken", at, ext });
		if (!is) {
			broken.users.add(ext);
			continue;
		}
		const { id, made, before } = is;
		const here = userHere.get(id);
		users.set(ext, {
			id,
			made,
			at,
			isNew,
			closed: here?.closed === true || (made && disabled === true),
			banned: here?.banned === true || (made && disabled === true),
		});
		if (!isNew) {
			differs(person, "email", here?.email, emailOf(person));
			differs(person, "name", here?.name, person.name);
		}
		if (person.identities?.length)
			warn("identity_dropped", { n: person.identities.length });
		if (!made) {
			// Somebody's own account from before: it only gets memberships.
			const fields = [
				...(password === undefined ? [] : ["password"]),
				...(disabled ? ["disabled"] : []),
			];
			if (fields.length) warn("link_unchanged", { fields });
			if (!before)
				written.push({ kind: "user", ext, local_id: id, made, written: null });
			continue;
		}

		const own = password !== undefined && isOwnHash(password);
		const hash = own && !had_mfa && !must_change ? password : undefined;
		if (password !== undefined && hash === undefined)
			warn("password_dropped", {
				format: own ? "scrypt" : formatOf(password),
				...(had_mfa && { had_mfa }),
				...(must_change && { must_change }),
			});
		const link: Link = {
			kind: "user",
			ext,
			local_id: id,
			made,
			written: hash === undefined ? null : digest(hash),
		};
		// As it was written: a sign-in may have stored the same password anew.
		const now = here?.hash ? (here.upgraded_from ?? digest(here.hash)) : null;
		if (!before) {
			newPeople.push({ person, id, hash });
			written.push(link);
		} else if (
			hash !== undefined &&
			hash !== here?.hash &&
			digest(hash) !== here?.upgraded_from
		) {
			// Only what an import wrote is an import's to replace.
			if (now === before.written) newPasswords.push({ link, hash, at });
			else warn("password_kept");
		} else if (hash === undefined && here?.hash) {
			// The source drops it or no longer has it: while it is the import's, it goes.
			if (now === before.written)
				cleared.push({ link, at, gone: password === undefined });
			// Changed here since: not the import's to take away.
			else warn("password_kept");
		}
		// One that ends is made one that does not: the source has closed the account.
		if (disabled && !here?.closed) bans.add(id);
		// Closed here, and the file no longer says so: it stays closed.
		if (!disabled && here?.closed) warn("still_closed");
	}

	if (bans.has(owner)) warnings.push({ warning: "closes_runner" });

	type Change = {
		org: string;
		user: string;
		held: string[];
		/** What they held until now, if they are a member. */
		previous?: string[];
	};
	const memberships: Change[] = [];
	const linkedMembers: Change[] = [];
	/** Memberships an import made and lets go, because what is here was changed here. */
	const released: { org: string; user: string }[] = [];
	const given = new Map<string, Set<string>>();
	const namesOf = (role: string) => roles(role).filter((name) => name !== "");
	/** As the members route does: a banned person is given no `admin` and no `owner`.
	 * What they hold already is not given. */
	const givesPower = (
		person: Settled | undefined,
		held: readonly string[],
		heldHere = "",
	) =>
		person?.banned &&
		held.some(
			(role) =>
				(role === "admin" || role === "owner") &&
				!namesOf(heldHere).includes(role),
		);
	for (const { at, org, user, roles: list } of file.members) {
		const fail = (error: string, id?: string) =>
			void errors.push({ error, at, ...(id && { id }) });
		const [inOrg, person] = [orgs.get(org), users.get(user)];
		if (!inOrg && !broken.orgs.has(org)) fail("unknown_org");
		if (!person && !broken.users.has(user)) fail("unknown_user");
		// Whoever owns the platform's org owns the platform.
		if (
			inOrg &&
			list.includes("owner") &&
			(!inOrg.made || inOrg.id === platform.org_id)
		)
			fail("owner_refused");
		if (!inOrg || !person) continue;
		const ext = `${org}/${user}`;
		const held = [...new Set(list)].sort();
		const role = held.join(",");
		const change = { org: inOrg.id, user: person.id, held };
		const here = membersHere.get(`${inOrg.id}/${person.id}`);
		const before = links.get(`member ${ext}`);
		const kept = () => warnings.push({ warning: "roles_kept", at });
		const link = (id: string, made: boolean): Link => ({
			kind: "member",
			ext,
			local_id: id,
			made,
			written: made ? role : null,
		});
		if (before) {
			// Also when they are a member again: somebody let them in, not the file.
			if (!before.here || !here) {
				fail("link_dangling", person.id);
				continue;
			}
			if (here.role === role) {
				// The file agrees with what is here, but an import wrote something else:
				// what is here was changed here. The import lets the membership go, and
				// no file changes its roles again.
				// No roles at all is a value an import wrote too: only a released membership is null.
				if (before.made && before.written !== null && before.written !== role) {
					written.push({ ...link(here.id, true), written: null });
					released.push({ org: inOrg.id, user: person.id });
				}
				continue;
			}
			if (here.role !== before.written) {
				kept();
				continue;
			}
			// As the members route does: a banned person is given no `admin` or `owner`.
			if (givesPower(person, held, here.role)) fail("banned_admin", person.id);
			memberships.push({ ...change, previous: namesOf(here.role) });
			written.push(link(here.id, true));
		} else if (here) {
			if (here.role !== role) kept();
			linkedMembers.push(change);
			written.push(link(here.id, false));
			continue;
		} else {
			if (givesPower(person, held)) fail("banned_admin", person.id);
			memberships.push(change);
			// Its row's id is known once it is there.
			written.push(link("", true));
		}
		given.set(inOrg.id, new Set([...(given.get(inOrg.id) ?? []), ...held]));
	}

	const newRoles = new Map<string, string[]>();
	for (const { id, at } of orgs.values()) {
		const names = given.get(id);
		if (!names) continue;
		const missing = yield* undefinedRoles(sql, id, [...names]);
		if (!missing.length) continue;
		newRoles.set(id, missing.sort());
		const [own] = yield* sql<{ n: number }>`
			SELECT count(*)::int AS n FROM auth_role WHERE org_id = ${id} AND role <> ALL(${BUILTIN}::text[])`;
		if (own.n + missing.length > MAX_ROLES)
			errors.push({ error: "role_limit", at, id, max: MAX_ROLES });
	}
	if (errors.length) undo();

	const inFile = new Set([
		...file.orgs.map(({ ext }) => `org ${ext}`),
		...file.users.map(({ ext }) => `user ${ext}`),
		...file.members.map(({ org, user }) => `member ${org}/${user}`),
	]);
	for (const [key, { kind, ext, here }] of links)
		if (here && !inFile.has(key))
			warnings.push({ warning: "not_in_file", kind, ext });

	// 3. Write. The audit rows are kept for the end.
	const run = crypto.randomUUID();
	const trail: [kind: string, subject: string, detail: object][] = [];
	for (const { ext, name } of file.orgs) {
		const org = orgs.get(ext);
		if (!org) continue;
		const { id, made, isNew } = org;
		const linked = !made && !links.has(`org ${ext}`);
		const added = newRoles.get(id) ?? [];
		if (isNew)
			yield* sql`INSERT INTO organization(id, name, slug, "createdAt") VALUES (${id}, ${name}, ${id}, now())`;
		if (added.length)
			yield* sql`
				INSERT INTO auth_role(org_id, role, name, created_by)
				SELECT ${id}, role, role, ${owner} FROM unnest(${added}::text[]) AS role`;
		counts.orgs_made += Number(isNew);
		counts.orgs_linked += Number(linked);
		counts.roles_made += added.length;
		if (isNew || linked || added.length)
			trail.push([
				"import.org",
				`org:${id}`,
				{
					org: id,
					...(isNew && { created: true }),
					...(linked && { linked }),
					...(added.length && { roles: added }),
				},
			]);
	}
	const changed = new Map<string, Record<string, true>>();
	const note = (id: string, what: string) =>
		changed.set(id, { ...changed.get(id), [what]: true });
	for (const { person, id, hash } of newPeople) {
		const { at, ext, name, email_verified: verified } = person;
		const made = yield* addPerson(sql, {
			id,
			name,
			email: emailOf(person),
			verified,
			hash,
		});
		// Somebody else made one since we looked.
		if (!made) undo([{ error: "email_taken", at, ext }]);
		note(id, "created");
		if (hash !== undefined) note(id, "password");
		counts.users_made++;
	}
	for (const { ext, local_id: id, kind, made } of written)
		if (kind === "user" && !made && !links.has(`user ${ext}`)) {
			note(id, "linked");
			counts.users_linked++;
		}
	const out = new Set(bans);
	/** Whose password is another one now, or gone. */
	const replaced: string[] = [];
	for (const { link, hash, at } of newPasswords) {
		const id = link.local_id;
		const here = userHere.get(id);
		if (here?.account) {
			// They may have changed it since we looked.
			const [set] = yield* sql`
				UPDATE account SET password = ${hash}, "updatedAt" = now()
				WHERE id = ${here.account} AND password IS NOT DISTINCT FROM ${here.hash} RETURNING 1`;
			if (!set) {
				warnings.push({ warning: "password_kept", at, ext: link.ext });
				continue;
			}
			// As the one setter does: a browser known under the old password is
			// not known under this one (*Passwords*).
			yield* sql`
				INSERT INTO auth_password_state(user_id, changed_at) VALUES (${id}, now())
				ON CONFLICT (user_id) DO UPDATE SET changed_at = now(), upgraded_from = NULL`;
		} else yield* addPassword(sql, id, hash);
		written.push(link);
		out.add(id);
		replaced.push(id);
		note(id, "password");
		counts.passwords_replaced++;
	}
	for (const { link, at, gone } of cleared) {
		const here = userHere.get(link.local_id);
		const [set] = yield* sql`
			UPDATE account SET password = NULL, "updatedAt" = now()
			WHERE id = ${here?.account} AND password IS NOT DISTINCT FROM ${here?.hash} RETURNING 1`;
		if (!set) {
			warnings.push({ warning: "password_kept", at, ext: link.ext });
			continue;
		}
		// A browser known under the old password is not known under none.
		yield* sql`
				INSERT INTO auth_password_state(user_id, changed_at) VALUES (${link.local_id}, now())
				ON CONFLICT (user_id) DO UPDATE SET changed_at = now(), upgraded_from = NULL`;
		written.push(link);
		out.add(link.local_id);
		replaced.push(link.local_id);
		note(link.local_id, "password");
		counts.passwords_cleared++;
		if (gone) warnings.push({ warning: "password_gone", at, ext: link.ext });
		// Said here, once the password is really gone: kept, it would be untrue.
		if (link.local_id === owner) warnings.push({ warning: "closes_runner" });
	}
	// That was about the one before.
	yield* sql`
		UPDATE auth_password_state SET upgraded_from = NULL
		WHERE upgraded_from IS NOT NULL AND user_id = ANY(${replaced}::text[])`;
	for (const id of bans) note(id, "banned");
	counts.users_banned = bans.size;
	yield* sql`
		UPDATE "user" SET banned = true, "banReason" = 'import', "banExpires" = NULL, "updatedAt" = now()
		WHERE id = ANY(${[...bans]}::text[])`;
	for (const [id, what] of changed)
		trail.push(["import.user", `user:${id}`, what]);

	for (const { org, user, held, previous } of memberships) {
		if (previous)
			yield* sql`
				UPDATE member SET role = ${held.join(",")} WHERE "organizationId" = ${org} AND "userId" = ${user}`;
		else yield* addMember(sql, org, user, held);
		if (previous) counts.members_changed++;
		else counts.members_made++;
		trail.push([
			"import.member",
			`user:${user}`,
			{ org, roles: held, ...(previous && { previous }) },
		]);
	}
	counts.members_linked = linkedMembers.length;
	counts.members_released = released.length;
	for (const { org, user } of released)
		trail.push(["import.member", `user:${user}`, { org, released: true }]);
	for (const { org, user } of linkedMembers)
		trail.push(["import.member", `user:${user}`, { org, linked: true }]);
	const placeOf = (ext: string) => {
		const [org, user] = ext.split("/");
		return { org: orgs.get(org)?.id, user: users.get(user)?.id };
	};
	yield* sql`
		INSERT INTO auth_import_link(source, kind, ext, local_id, made, written, run)
		SELECT ${source}, l.kind, l.ext, coalesce(m.id, l.local_id), l.made, l.written, ${run}::uuid
		FROM jsonb_to_recordset(${sql.json(
			written.map((link) => ({
				...link,
				...(link.kind === "member" && placeOf(link.ext)),
			})),
		)}::jsonb) AS l(kind text, ext text, local_id text, made boolean, written text, org text, "user" text)
			LEFT JOIN member m ON m."organizationId" = l.org AND m."userId" = l."user"
		ON CONFLICT (source, kind, ext) DO UPDATE SET written = excluded.written, run = excluded.run`;

	// Who ends without a usable password here: the operator's list of who can't sign in yet.
	counts.without_password = (yield* sql<{ without: number }>`
			SELECT count(*)::int AS without FROM "user" u
				LEFT JOIN account a ON a."userId" = u.id AND a."providerId" = 'credential' AND a.password IS NOT NULL
				WHERE u.id = ANY(${[...users.values()].map(({ id }) => id)}::text[]) AND a.id IS NULL`)[0].without;
	// 4. Whoever has another password, or is closed, is signed out, all in one go and
	// before the first audit row: the rows come back and are written with ours. So the
	// audit head is not held while hundreds are signed out.
	const actor = "system:owner-command";
	const ended = out.size
		? yield* endSessionsOf(sql, [...out], { by: "system", why: "import" })
		: [];
	if (seams.signedOut) yield* Effect.promise(seams.signedOut);

	// 5. The audit trail, last. Nothing changed is no row.
	const who = { by: `user:${owner}`, run };
	if (trail.length)
		yield* auditAll(sql, actor, [
			...ended,
			{
				kind: "import.run",
				subject: "platform",
				detail: { source, sha256, counts, ...who },
			},
			...trail.map(([kind, subject, detail]) => ({
				kind,
				subject,
				detail: { ...detail, ...who },
			})),
		]);

	const reply: Reply = { sha256, apply, counts, errors: [], warnings, map };
	if (!apply) throw new Undone(reply);
	return reply;
});

type Ask = {
	sha256: string;
	/** The address of the platform owner who runs it. */
	by: string;
	/** Without it all is done and then taken back. */
	apply: boolean;
};

/** For a check: what is between two steps of a run. */
export type Seams = {
	/** After everybody is signed out and before the first audit row. */
	signedOut?: () => Promise<void>;
};

/** Owner-only. Imports a file, all of it or nothing. The answer has no errors, or
 * nothing was written. */
export async function importFile(
	sql: Sql,
	bytes: Uint8Array,
	{ by, apply }: Omit<Ask, "sha256">,
	seams: Seams = {},
): Promise<Reply> {
	const sha256 = digest(bytes);
	const { file, errors } = read(bytes);
	if (!file) return refusal(sha256, apply, errors);
	// The import's `ON CONFLICT` needs the key: said plainly, not as a database error.
	await area.assertReady?.(sql);
	try {
		return await transaction(
			sql,
			importAll(sql, { file, sha256, by, apply }, errors, seams),
		);
	} catch (error) {
		if (error instanceof Undone) return error.reply;
		throw error;
	}
}
