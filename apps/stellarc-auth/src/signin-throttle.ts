import {
	createHmac,
	hkdfSync,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import { Effect } from "effect";
import { type Area, type Context, Refused } from "./area";
import { audit } from "./audit";
import { assertConstraint, run, type Sql, transaction } from "./db";
import { COOKIES } from "./issuer";
import type { Secrets } from "./secrets";
import { settings } from "./settings";

/** Hashed at once, on every page that takes a password. A hash holds one of the four
 * threads that signatures are checked in too: with all four taken, every live decision
 * waits for a hash to end. */
const MAX_HASHING = 3;

/** How often a password may be tried. */
export const area: Area = {
	// What was counted before the backup must keep nobody out.
	restore: { auth_signin_throttle: "clear" },
	grants: { auth_signin_throttle: "SELECT, INSERT, UPDATE, DELETE" },
	events: {
		"signin.lock": {
			says: "Unknown browsers were shut out of an address after too many wrong passwords in a row",
			to: "platform",
		},
	},
	assertReady: (sql) =>
		assertConstraint(
			sql,
			"passwords",
			"auth_signin_throttle",
			"auth_signin_throttle_pkey",
			"PRIMARY KEY (subject, device)",
		),
};

/** Who is tried, and from where. A stranger must not use up the tries of whoever they
 * guess at, so a browser that has signed in as them counts by itself. */
export type Bucket = {
	/** `email:<tag>`, whether it has an account or not, or `user:<id>`. */
	subject: string;
	/** Empty for every browser that is not known. */
	device: string;
};

const DEVICE_COOKIE = `${COOKIES}.device`;
const YEAR = 365 * 24 * 60 * 60;
/** The moment the password last changed, as the cookie is signed for it: one from before a
 * change is worth nothing after it, so whoever had the old password collects none that last. */
export const stamp = (changed?: Date | null) =>
	changed ? String(changed.getTime()) : "";
/** `keys.ts` has the signing keys alone, so this one comes from the issuer's secrets by a
 * purpose of their own (`stableKey`), as `emailTag` does: it never changes while the
 * installation's first secret stands, and it is made for this alone. */
const deviceMac = (
	secrets: Pick<Secrets, "stableKey">,
	email: string,
	id: string,
	changed?: Date | null,
) =>
	createHmac("sha256", Buffer.from(secrets.stableKey("device cookie")))
		.update(`${id}.${email}.${stamp(changed)}`)
		.digest();
/** The browser that asks, if somebody signed in with it as this address. It chooses whose
 * tries are counted and nothing else: it is no factor and opens nothing. */
export function deviceOf(
	request: Request,
	secrets: Pick<Secrets, "stableKey">,
	email: string,
	changed?: Date | null,
) {
	const [, id, mac] =
		/^([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/.exec(
			request.headers
				.get("cookie")
				?.split("; ")
				.find((cookie) => cookie.startsWith(`${DEVICE_COOKIE}=`))
				?.slice(DEVICE_COOKIE.length + 1) ?? "",
		) ?? [];
	return id &&
		timingSafeEqual(
			Buffer.from(mac, "base64url"),
			deviceMac(secrets, email, id, changed),
		)
		? id
		: "";
}
/** Another one at each sign-in and at each change of the password: whoever copied the
 * last one has no part in the tries of the next. */
export function deviceCookie(
	secrets: Pick<Secrets, "stableKey">,
	email: string,
	changed?: Date | null,
) {
	const id = randomBytes(16).toString("hex");
	const mac = deviceMac(secrets, email, id, changed).toString("base64url");
	return `${DEVICE_COOKIE}=${id}.${mac}; Max-Age=${YEAR}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

/** Counts one try, or refuses it, in one statement: of many at once no more pass than may.
 * Says whether it is the last one before unknown browsers are shut out. */
const count = Effect.fnUntraced(function* (
	sql: Sql,
	{ subject, device }: Bucket,
) {
	const set = yield* settings(sql);
	const after = (seconds: number) =>
		sql`make_interval(secs => ${seconds}::integer)`;
	const capped = sql`(t.device = '' AND t.streak >= ${set.signin_max_streak}::integer)`;
	// Nothing refused writes here, so it is over that long after the try that tripped it.
	const lockOver = sql`(${capped} AND t.updated_at + ${after(set.signin_lock_seconds)} <= clock_timestamp())`;
	const fresh = sql`(${lockOver} OR t.window_start + ${after(set.signin_window_seconds)} <= clock_timestamp())`;
	const [counted] = yield* sql<{ streak: number; made: boolean }>`
		INSERT INTO auth_signin_throttle AS t (subject, device, failures, window_start, streak, updated_at)
		VALUES (${subject}, ${device}, 1, clock_timestamp(), 1, clock_timestamp())
		ON CONFLICT (subject, device) DO UPDATE SET
			failures = CASE WHEN ${fresh} THEN 1 ELSE t.failures + 1 END,
			window_start = CASE WHEN ${fresh} THEN clock_timestamp() ELSE t.window_start END,
			streak = CASE WHEN ${lockOver} THEN 1 ELSE t.streak + 1 END,
			updated_at = clock_timestamp()
		WHERE (NOT ${capped} OR ${lockOver}) AND (${fresh} OR t.failures < ${set.signin_max_failures}::integer)
		RETURNING t.streak, t.xmax = 0 AS made`;
	if (counted)
		return {
			made: counted.made,
			trips: device === "" && counted.streak >= set.signin_max_streak,
		};
	// The row is locked by now, so this is what was refused.
	const [{ locked, wait }] = yield* sql<{ locked: boolean; wait: number }>`
		SELECT ${capped} AS locked, ceil(extract(epoch FROM CASE WHEN ${capped}
			THEN t.updated_at + ${after(set.signin_lock_seconds)}
			ELSE t.window_start + ${after(set.signin_window_seconds)} END - clock_timestamp()))::integer AS wait
		FROM auth_signin_throttle t WHERE t.subject = ${subject} AND t.device = ${device}`;
	throw new Refused(429, locked ? "sign_in_locked" : "sign_in_rate_limited", {
		retry_after: Math.max(1, wait),
		message:
			"Too many tries. Use a browser that you have signed in with before, or wait. An administrator can let you in sooner.",
	});
});

/** The last try was wrong too. Not when a right one came meanwhile: then the row is gone. */
const tripped = Effect.fnUntraced(function* (
	sql: Sql,
	{ subject, device }: Bucket,
) {
	const { signin_max_streak, signin_lock_seconds } = yield* settings(sql);
	const [row] = yield* sql<{ failures: number; until: number }>`
		SELECT streak AS failures, (extract(epoch FROM updated_at) + ${signin_lock_seconds}::integer)::float8 AS until
		FROM auth_signin_throttle
		WHERE subject = ${subject} AND device = ${device} AND streak >= ${signin_max_streak}::integer FOR UPDATE`;
	if (row)
		yield* audit(sql, "anonymous", "signin.lock", subject, {
			failures: row.failures,
			until: Math.floor(row.until),
		});
});

/** Whoever these are may try again, from any browser. How many counts there were. */
export const forgetTries = Effect.fnUntraced(function* (
	sql: Sql,
	subjects: readonly string[],
) {
	const gone = yield* sql`
		DELETE FROM auth_signin_throttle WHERE subject = ANY(${[...subjects]}::text[]) RETURNING 1`;
	return gone.length;
});

/** What holds back whoever tries passwords. One for a started issuer, so that every page
 * that takes one shares the three places; the counts are the database's, for every process
 * there is. What is refused after the count is known as a try (`refusals.ts`). */
export function passwordTries(sql: Sql) {
	let hashing = 0;
	/** For a hash of a password that nobody is guessing at. */
	async function hashed<T>(work: () => Promise<T>): Promise<T> {
		if (hashing >= MAX_HASHING)
			throw new Refused(429, "sign_in_busy", { retry_after: 1 });
		hashing++;
		try {
			return await work();
		} finally {
			hashing--;
		}
	}
	/** Counted before the hash. `work` calls `right` when the password was: that alone
	 * forgets the wrong ones before it. */
	const tried = <T>(
		bucket: Bucket,
		context: Context,
		work: (right: () => void) => Promise<T>,
	) =>
		hashed(async () => {
			const { made, trips } = await transaction(sql, count(sql, bucket));
			context.tried = true;
			// By itself, and passing by what somebody holds: it never waits. A few more than
			// one try can add, so the table does not grow for ever.
			if (made)
				await run(sql`
					DELETE FROM auth_signin_throttle WHERE (subject, device) IN (
						SELECT subject, device FROM auth_signin_throttle
						WHERE updated_at < now() - interval '30 days' LIMIT 100 FOR UPDATE SKIP LOCKED)`);
			let proven = false;
			try {
				return await work(() => {
					proven = true;
				});
			} finally {
				if (proven)
					await run(sql`
						DELETE FROM auth_signin_throttle WHERE subject = ${bucket.subject} AND device = ${bucket.device}`);
				else if (trips) await transaction(sql, tripped(sql, bucket));
			}
		});
	return { hashed, tried };
}
