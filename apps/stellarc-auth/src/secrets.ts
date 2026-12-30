import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { Effect } from "effect";
import { type Area, Refused } from "./area";
import { audit } from "./audit";
import { run, type Sql } from "./db";

/** The instance secret, in two layers. The outer one is `STELLARC_AUTH_SECRET`, and
 * nothing but this file reads it. It opens the inner one, which is in the database
 * and which everything else uses. So the outer one can be changed, and nothing that
 * was signed, hashed or encrypted before notices. */
export const area: Area = {
	// Everything else that is kept was made with it.
	restore: { auth_secret: "keep" },
	grants: { auth_secret: "SELECT" },
	events: {
		"secret.add": {
			says: "A second secret can start this installation",
			to: "platform",
		},
		"secret.drop": {
			says: "Only one secret can start this installation",
			to: "platform",
		},
	},
};

const NAME = "STELLARC_AUTH_SECRET";
/** Exactly as it is given: one that is trimmed anywhere is another one. */
export function checkSecret(secret: string, name: string = NAME) {
	if (secret.length < 32)
		throw new Error(`${name} must be at least 32 characters`);
	return secret;
}
/** The outer secret, or the one that is to follow it. */
export function outerSecret(
	env: Record<string, string | undefined>,
	name: typeof NAME | `${typeof NAME}_NEW` = NAME,
) {
	const value = env[name];
	if (typeof value !== "string" || !value) throw new Error(`Missing ${name}`);
	return checkSecret(value, name);
}

/** A key made from a secret for one use, equal to no other's. */
const derive = (secret: string, use: "" | "seal" | "wrap", purpose: string) =>
	Buffer.from(hkdfSync("sha256", secret, use, `stellarc-auth ${purpose}`, 32));

type Version = { version: number; value: string };
export type Secrets = ReturnType<typeof secretsOf>;

/** What the rest of the issuer has instead of a secret. */
export function secretsOf(all: readonly Version[]) {
	const versions = [...all].sort((a, b) => b.version - a.version);
	const [newest] = versions;
	const first = versions.find(({ version }) => version === 1);
	if (!newest || !first) throw new Error("No first version of the secret");
	/** One key for each version, and none for a value that names none. */
	const keys = (purpose: string) => {
		if (!/^[a-z][a-z-]*:./.test(purpose))
			throw new Error("What is sealed is sealed for one row: `<what>:<id>`");
		return {
			keys: new Map(
				versions.map(({ version, value }) => [
					version,
					derive(value, "seal", purpose).toString("hex"),
				]),
			),
			currentVersion: newest.version,
		};
	};
	return {
		/** Better Auth's options. `secret` reads what has no version on it, from
		 * before there were any. */
		library: { secrets: versions, secret: first.value },
		/** Session cookies and authorize requests are signed with this one, by Better
		 * Auth, which takes no older one. */
		signing: newest.value,
		/** Client secrets are stored as this. The first version for good: a new one
		 * leaves every app its secret. Knowing the key helps nobody guess one. */
		hashClientSecret: (clientSecret: string) =>
			createHmac("sha256", first.value)
				.update("stellarc-auth client secret: ")
				.update(clientSecret)
				.digest("base64url"),
		/** A key that never changes, for a purpose of your own: for what is compared
		 * with what was made before, as a tag or a cookie of ours is. */
		stableKey: (purpose: string) => derive(first.value, "", purpose),
		/** Encrypts a value for one row, named in `purpose`: `connection:<id>`. */
		seal: async (purpose: string, text: string) =>
			symmetricEncrypt({ key: keys(purpose), data: text }),
		/** Throws for any other purpose or row than it was sealed for. The value says
		 * which version sealed it, and no other one is tried. */
		open: async (purpose: string, sealed: string) =>
			symmetricDecrypt({ key: keys(purpose), data: sealed }),
	};
}

/** Names the outer secret that opens a row, and does not help to find it. */
export const slotOf = (outer: string) =>
	createHmac("sha256", outer)
		.update("stellarc-auth slot")
		.digest("hex")
		.slice(0, 16);

const wrapKey = (outer: string, version: number) =>
	derive(outer, "wrap", `version ${version}`).toString("hex");
export const wrap = (outer: string, { version, value }: Version) =>
	symmetricEncrypt({ key: wrapKey(outer, version), data: value });

type Row = { version: number; slot: string; wrapped: string };
const stored = (sql: Sql) =>
	sql<Row>`SELECT version, slot, wrapped FROM auth_secret ORDER BY version, slot`;

/** Every version, or an error: with one missing, something in the database could
 * not be read later. */
async function unwrap(rows: readonly Row[], outer: string): Promise<Version[]> {
	const slot = slotOf(outer);
	const mine = rows.filter((row) => row.slot === slot);
	if (new Set(rows.map((row) => row.version)).size !== mine.length)
		throw new Error(
			`${NAME} does not open this database: it is not the one that the last migration or \`secret add\` ran with`,
		);
	return Promise.all(
		mine.map(async ({ version, wrapped }) => ({
			version,
			// The cause is left out: nothing of a secret may be in an error.
			value: await symmetricDecrypt({
				key: wrapKey(outer, version),
				data: wrapped,
			}).catch(() => {
				throw new Error(
					"The instance secret in auth_secret is damaged: restore it from a backup",
				);
			}),
		})),
	);
}
const unwrapped = Effect.fnUntraced(function* (sql: Sql, outer: string) {
	// A database from before the step `instance-secret`, which the previous build
	// makes, has no table yet, and its key is plain: any secret would open it, so
	// nothing here could prove the one given. It is refused by name, with the way
	// round (README, Backup and restore).
	const [{ there }] = yield* sql<{ there: boolean }>`
		SELECT to_regclass('public.auth_secret') IS NOT NULL AS there`;
	if (!there)
		throw new Error(
			"This database is from before the step instance-secret: open it with the build that made the backup, then run the owner migration with this one (README, Backup and restore)",
		);
	const rows = yield* stored(sql);
	if (!rows.length)
		throw new Error(
			"This database has no instance secret: run the owner migration",
		);
	return yield* Effect.promise(() => unwrap(rows, outer));
});

/** At a start, and for the owner's commands. */
export const loadSecrets = (sql: Sql, outer: string): Promise<Secrets> =>
	run(Effect.map(unwrapped(sql, outer), secretsOf));

/** The owner migration's half, in its transaction, after the steps and under their
 * lock: makes the first version, or refuses a secret that does not open what is
 * there. A database that is in use without one was made with the outer secret
 * itself, so that is its first version, and nothing in it changes. */
export const createSecret = Effect.fnUntraced(function* (
	sql: Sql,
	outer: string,
) {
	const rows = yield* stored(sql);
	if (rows.length) return yield* Effect.promise(() => unwrap(rows, outer));
	const keys = yield* sql<{
		privateKey: string;
	}>`
		SELECT "privateKey" FROM jwks ORDER BY "createdAt" DESC, id DESC`;
	const [client] = yield* sql`SELECT 1 FROM "oauthClient" LIMIT 1`;
	// Written down now, a wrong one would lock the right one out.
	const key = {
		keys: new Map([[1, outer]]),
		currentVersion: 1,
		legacySecret: outer,
	};
	// Every key has to open, the one that signs (the newest) first of all. One
	// that opens while an older one does not was made with another secret, and
	// an app's secret may have been made with that one: which is right cannot be
	// said here, so nothing is written. A damaged key is told apart from a wrong
	// secret only by the operator: both are said.
	const opens = yield* Effect.promise(async () => {
		const closed: number[] = [];
		for (const [index, { privateKey }] of keys.entries())
			try {
				await symmetricDecrypt({ key, data: JSON.parse(privateKey) });
			} catch {
				closed.push(index);
			}
		if (!keys.length) return undefined;
		if (!closed.length) return true;
		return closed.includes(0) ? false : "older";
	});
	if (opens === false)
		throw new Error(
			`${NAME} does not open the signing key: it is not the one that the signing key was made with, or that key is damaged`,
		);
	if (opens === "older")
		throw new Error(
			`${NAME} opens the key that signs but not an older one: two secrets made these keys, so which is right cannot be said here`,
		);
	if (opens === undefined && client)
		throw new Error(
			`${NAME} cannot be checked: this database has a client but no signing key. Put jwks back from a backup from before, then run the owner migration; with no such backup the instance is lost: restore one from before, or start anew`,
		);
	const first = {
		version: 1,
		value: keys.length || client ? outer : randomBytes(32).toString("hex"),
	};
	const wrapped = yield* Effect.promise(() => wrap(outer, first));
	yield* sql`INSERT INTO auth_secret(version, slot, wrapped) VALUES (1, ${slotOf(outer)}, ${wrapped})`;
	return [first];
});

/** Two that change the slots at once would each count without the other. */
const lock = (sql: Sql) =>
	sql`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:secret'))`;

/** Owner only, in the caller's transaction. From then on `next` opens the database
 * too. `by` is the operator, as `user:<id>`. */
export const addSecret = Effect.fnUntraced(function* (
	sql: Sql,
	outer: string,
	next: string,
	by: string,
) {
	yield* lock(sql);
	const versions = yield* unwrapped(sql, outer);
	const slot = slotOf(next);
	const beside = [
		...new Set((yield* stored(sql)).map((row) => row.slot)),
	].sort();
	if (beside.includes(slot))
		throw new Refused(409, next === outer ? "same_secret" : "already_added");
	// Two during a change, the old one and the new: a third would make `drop`
	// take away more than one secret.
	if (beside.length >= 2) throw new Refused(409, "two_already", { beside });
	for (const one of versions) {
		const wrapped = yield* Effect.promise(() => wrap(next, one));
		yield* sql`INSERT INTO auth_secret(version, slot, wrapped) VALUES (${one.version}, ${slot}, ${wrapped})`;
	}
	yield* audit(sql, "system:owner-command", "secret.add", "platform", {
		by,
		slot,
		beside,
	});
	return { added: slot, beside };
});

/** Owner only, in the caller's transaction. From then on nothing but `outer` opens
 * the database. */
export const dropSecrets = Effect.fnUntraced(function* (
	sql: Sql,
	outer: string,
	by: string,
) {
	yield* lock(sql);
	// Refuses one that does not open every version, or a version would be lost.
	yield* unwrapped(sql, outer);
	const kept = slotOf(outer);
	const gone = yield* sql<{
		slot: string;
	}>`DELETE FROM auth_secret WHERE slot <> ${kept} RETURNING slot`;
	if (!gone.length) throw new Refused(409, "nothing_to_drop");
	const dropped = [...new Set(gone.map((row) => row.slot))].sort();
	yield* audit(sql, "system:owner-command", "secret.drop", "platform", {
		by,
		kept,
		dropped,
	});
	return { kept, dropped };
});
