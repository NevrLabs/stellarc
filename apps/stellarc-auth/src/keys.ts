import type { JwtOptions } from "better-auth/plugins";
import { createJwk } from "better-auth/plugins";
import { Effect } from "effect";
import { compactVerify, createLocalJWKSet, type JSONWebKeySet } from "jose";
import {
	type Area,
	id,
	json,
	Refused,
	requirePlatformOwner,
	type Who,
} from "./area";
import { audit } from "./audit";
import { parameters } from "./conventions";
import { managed, run, SNAPSHOT, type Sql } from "./db";
import type { stellarcIssuer } from "./issuer";

const HOUR = 60 * 60 * 1000;
/** How long a key is published after its end. No token lasts longer than an hour. */
const GRACE = 30 * 24 * HOUR;
/** The one kind of key there is. Never with a `rotationInterval`: the service
 * would try to make keys, and it may not. */
export const JWKS = {
	keyPairConfig: { alg: "EdDSA", crv: "Ed25519" },
	gracePeriod: GRACE / 1000,
} as const;

/** The signing keys. Only the owner makes one: the migration the first, `rotate`
 * and `replace` the next. `"createdAt"` says since when a key signs and
 * `"expiresAt"` until when; either may still be ahead. */
export const area: Area = {
	// A key replaced after a leak stays dead: the restore makes a new one.
	restore: { jwks: "clear" },
	// An old key still verifies old tokens.
	expires: { jwks: "keep" },
	grants: { jwks: "SELECT" },
	events: {
		"key.rotate": {
			says: "A new signing key was made, to follow the present one",
			to: "platform",
		},
		"key.replace": {
			says: "Every signing key was thrown away for a new one",
			to: "platform",
		},
	},
	routes: ({ sql }) => [
		{
			method: "GET",
			path: "/v1/keys",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, query }) => json(await readKeys(sql, who, query)),
		},
	],
};

type Dates = { createdAt: Date; expiresAt?: Date | null };
const waits = (key: Dates, now: number) => key.createdAt.getTime() > now;
/** The one that signs now: of those that have begun and not ended, the newest.
 * When there is none, one that waits signs early, rather than nobody. */
function signer<K extends Dates>(keys: readonly K[], now: number) {
	const live = keys
		.filter((key) => !(key.expiresAt && key.expiresAt.getTime() <= now))
		.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
	return live.find((key) => !waits(key, now)) ?? live.at(-1);
}

type Read = NonNullable<NonNullable<JwtOptions["adapter"]>["getJwks"]>;
/** How Better Auth reads the keys, at every signature and for every time they are
 * published. It publishes them all, and signs with the live one of the latest date.
 * So one that waits gets the earliest date there is. The one that signs gets no
 * end: Better Auth looks at that once more after it chose, and would make a key of
 * its own if the end came in between.
 *
 * Because this is here, Better Auth keeps no keys for userinfo either. Without it a
 * replaced one would be good there for five more minutes. */
export const getJwks: Read = async (ctx) => {
	// All of them, said so: a page of the set may not hold the key that signs,
	// and after a hundred turns the service would stop, and make a key of its own.
	const keys = await ctx.context.adapter.findMany<
		NonNullable<Awaited<ReturnType<Read>>>[number]
	>({ model: "jwks", limit: 1_000_000 });
	const now = Date.now();
	const signs = signer(keys, now);
	return keys.map((key) =>
		key === signs
			? { ...key, expiresAt: undefined }
			: waits(key, now)
				? { ...key, createdAt: new Date(0) }
				: key,
	);
};

/** What an operator may know of the keys: never the private half. */
const states = Effect.fnUntraced(function* (sql: Sql) {
	const keys = yield* sql<{
		id: string;
		alg: string | null;
		createdAt: Date;
		expiresAt: Date | null;
	}>`SELECT id, alg, "createdAt", "expiresAt" FROM jwks ORDER BY "createdAt" DESC, id`;
	const now = Date.now();
	const signs = signer(keys, now);
	return keys.map((key) => ({
		id: key.id,
		algorithm: key.alg,
		state:
			key === signs
				? "signing"
				: waits(key, now)
					? "next"
					: ("retired" as const),
		signs_from: key.createdAt,
		signs_until: key.expiresAt,
		published_until: key.expiresAt && new Date(key.expiresAt.getTime() + GRACE),
	}));
});
export const listKeys = (sql: Sql) => run(states(sql));

/** Platform owner only. */
const readKeys = (sql: Sql, who: Who, query: URLSearchParams) =>
	managed(
		sql,
		Effect.gen(function* () {
			yield* requirePlatformOwner(sql, who);
			parameters(query, []);
			return { keys: yield* states(sql) };
		}),
		SNAPSHOT,
	);

/** A key as Better Auth makes and encrypts it, for `rotate` or `replace` to store.
 * Before their transaction: nobody waits for a lock meanwhile. */
export async function newKey({ auth }: ReturnType<typeof stellarcIssuer>) {
	const context = await auth.$context;
	return createJwk({ context } as unknown as Parameters<typeof createJwk>[0], {
		jwks: JWKS,
		adapter: { createJwk: async (key) => ({ ...key, id: id() }) },
	});
}
type NewKey = Awaited<ReturnType<typeof newKey>>;
const insert = (sql: Sql, key: NewKey, from: Date) => sql`
	INSERT INTO jwks(id, "publicKey", "privateKey", alg, crv, "createdAt")
	VALUES (${key.id}, ${key.publicKey}, ${key.privateKey}, ${key.alg ?? null}, ${key.crv ?? null}, ${from})`;
const lock = (sql: Sql) =>
	sql`SELECT pg_advisory_xact_lock(hashtext('stellarc-auth:keys'))`;

/** Owner only, in the caller's transaction. `key` is published from now on and
 * signs in `after` hours, when the present one ends. `by` is the operator, as
 * `user:<id>`. */
export const rotate = Effect.fnUntraced(function* (
	sql: Sql,
	key: NewKey,
	after: number,
	by: string,
) {
	yield* lock(sql);
	const keys = yield* states(sql);
	const next = keys.find(({ state }) => state === "next");
	if (next)
		throw new Refused(409, "rotation_pending", {
			id: next.id,
			signs_from: next.signs_from,
		});
	const previous = keys.find(({ state }) => state === "signing")?.id;
	if (!previous) throw new Refused(409, "no_signing_key");
	const now = Date.now();
	const from = new Date(now + after * HOUR);
	yield* sql`DELETE FROM jwks WHERE "expiresAt" <= ${new Date(now - GRACE)}`;
	yield* sql`UPDATE jwks SET "expiresAt" = ${from} WHERE "expiresAt" IS NULL OR "expiresAt" > ${new Date(now)}`;
	yield* insert(sql, key, from);
	yield* audit(sql, "system:owner-command", "key.rotate", "platform", {
		by,
		id: key.id,
		previous,
		signs_from: from,
	});
	return { id: key.id, previous, signs_from: from };
});

/** Owner only, in the caller's transaction. Deletes every signing key and stores
 * `key`, which signs at once. For a leak, and for a restored backup: with none left
 * it stores the first. `by` as above. */
export const replace = Effect.fnUntraced(function* (
	sql: Sql,
	key: NewKey,
	by: string,
) {
	yield* lock(sql);
	const gone = yield* sql<{ id: string }>`DELETE FROM jwks RETURNING id`;
	const deleted = gone.map((one) => one.id).sort();
	yield* insert(sql, key, new Date());
	yield* audit(sql, "system:owner-command", "key.replace", "platform", {
		by,
		deleted,
		created: key.id,
	});
	return { created: key.id, deleted };
});

/** What the startup proof signs. It ran out in 1970 and names no client, no
 * user and no session, so nothing that reads a token takes it. */
export const PROBE = { aud: "stellarc-auth:startup", exp: 1 };

/** Throws unless a signature of this issuer verifies against the keys that its
 * own key route publishes. Everything is read anew and thrown away. The database pool's limits end it when the database hangs.
 *
 * The errors behind a refusal are left out on purpose: a parser quotes what it
 * could not read, which here can be a private key. */
export async function assertSigns(
	{ auth, handler }: ReturnType<typeof stellarcIssuer>,
	origin: string,
) {
	const signed = await auth.api
		.signJWT({ body: { payload: PROBE } })
		.catch(() => undefined);
	// Second, so that a database that is gone is not taken for a damaged key.
	const published = await handler(new Request(`${origin}/api/auth/jwks`))
		.then((answer) =>
			answer.ok ? (answer.json() as Promise<JSONWebKeySet>) : undefined,
		)
		.catch(() => undefined);
	if (!published)
		throw new Error(
			"Cannot publish the signing keys: the database did not answer, or a public key in jwks is damaged",
		);
	if (!signed)
		throw new Error(
			"Cannot sign: the private key in jwks is damaged, past its end or of another database, or the database was too slow to read it",
		);
	try {
		// The signature alone: the probe has run out.
		await compactVerify(signed.token, createLocalJWKSet(published), {
			algorithms: ["EdDSA"],
		});
	} catch {
		throw new Error(
			"Signatures do not verify: the private and the public half of the signing key in jwks do not belong together, or it is not an EdDSA key",
		);
	}
}
