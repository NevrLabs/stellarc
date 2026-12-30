import { Effect } from "effect";
import {
	type Area,
	json,
	Refused,
	requirePlatformOwner,
	unready,
	type Who,
} from "./area";
import { audit } from "./audit";
import { known, parameters } from "./conventions";
import { managed, run, SNAPSHOT, type Sql } from "./db";
import { ownerWithLocks } from "./orgs";

/** Lifetimes in seconds, until a platform owner sets others. */
export const DEFAULTS = { session: 8 * 60 * 60, accessToken: 300 } as const;
/** The longest an app's user tokens may be set to last. */
export const MAX_ACCESS_TOKEN_SECONDS = 3600;
const DAY = 24 * 60 * 60;
/** The numbers beside the two lengths of a sign-in, with the least and the most of each,
 * as the step `passwords` holds them too. */
const RANGES = {
	/** Tries of one browser in one window, and how long that is. */
	signin_max_failures: [3, 100],
	signin_window_seconds: [60, DAY],
	/** Wrong ones in a row from unknown browsers, and how long they are shut out then. */
	signin_max_streak: [10, 100],
	signin_lock_seconds: [900, 7 * DAY],
	password_min_length: [12, 64],
	temporary_password_seconds: [600, 7 * DAY],
} as const;
const FIELDS = [
	"session_seconds",
	"stay_signed_in_seconds",
	"password_breach_check",
	...(Object.keys(RANGES) as (keyof typeof RANGES)[]),
];
/** A whole number in range, or a refusal naming the field. */
function within(
	from: Record<string, unknown>,
	field: string,
	min: number,
	max: number,
) {
	const value = from[field];
	if (!Number.isInteger(value) || Number(value) < min || Number(value) > max)
		throw new Refused(400, "invalid_settings", { field, min, max });
	return Number(value);
}
/** Refuses a change that an app's settings cannot take, whatever they are now. */
function checkAppSettings(change: Record<string, unknown>) {
	known(change, ["app_sessions", "sign_out", "access_token_seconds"]);
	const { app_sessions = true, sign_out = "all" } = change;
	if (typeof app_sessions !== "boolean")
		throw new Refused(400, "invalid_settings", { field: "app_sessions" });
	if (sign_out !== "all" && sign_out !== "app")
		throw new Refused(400, "invalid_settings", { field: "sign_out" });
	if (change.access_token_seconds !== undefined)
		within(change, "access_token_seconds", 60, MAX_ACCESS_TOKEN_SECONDS);
}
/** What applies to the whole installation (ADR 0021 §6). `null`: no "Stay
 * signed in" box. */
export const settings = Effect.fnUntraced(function* (sql: Sql) {
	const [row] = yield* sql<
		{
			session_seconds: number;
			stay_signed_in_seconds: number | null;
			password_breach_check: boolean;
		} & Record<keyof typeof RANGES, number>
	>`
		SELECT session_seconds, stay_signed_in_seconds, signin_max_failures, signin_window_seconds, signin_max_streak,
			signin_lock_seconds, password_min_length, password_breach_check, temporary_password_seconds
		FROM auth_settings`;
	if (!row) throw new Error("auth_settings has lost its row");
	return { ...row };
});

/** How long sign-ins and tokens last, and what a password is held to. Every audience has its own token
 * lifetime: without one, the provider's limit of an hour would apply instead. */
export const area: Area = {
	restore: { auth_settings: "keep" },
	grants: {
		auth_settings: "SELECT, UPDATE",
		// All that the runtime may change about an audience.
		'"oauthResource"': 'UPDATE ("accessTokenTtl", "updatedAt")',
	},
	events: {
		"platform.settings": {
			says: "How long sign-ins last, or what a password is held to, was changed",
			to: "platform",
		},
		"app.settings": {
			says: "An app's token lifetime or app sessions were changed",
			to: "platform",
		},
	},
	async assertReady(sql) {
		const [settings] = await run(sql`
			-- An audience's token lifetime: always set, and in range.
			SELECT (SELECT a.attnotnull FROM pg_attribute a WHERE a.attrelid = to_regclass('"oauthResource"') AND a.attname = 'accessTokenTtl')
				AND EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass('"oauthResource"') AND c.conname = 'auth_token_lifetime' AND c.convalidated)
			AS ready`);
		if (!settings?.ready) throw unready("session");
	},
	routes: ({ apps }) => [
		{
			method: "GET",
			path: "/v1/settings",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, query }) =>
				json(await apps.readSettings(who, query)),
		},
		{
			method: "PATCH",
			path: "/v1/settings",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, body }) =>
				json(await apps.setSettings(who, await body())),
		},
		{
			method: "PATCH",
			path: "/v1/apps/:app/settings",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ who, params, body }) =>
				json(await apps.setAppSettings(who, params.app, await body())),
		},
	],
};

export const settingsStore = (sql: Sql) => ({
	/** For the issuer itself: it asks nobody who they are. */
	settings: () => run(settings(sql)),

	/** Platform owner only. */
	readSettings: (who: Who, query: URLSearchParams) =>
		managed(
			sql,
			Effect.gen(function* () {
				yield* requirePlatformOwner(sql, who);
				parameters(query, []);
				return yield* settings(sql);
			}),
			SNAPSHOT,
		),

	/** Platform owner only. Changes only what it is given, so a stale form
	 * cannot undo another owner's change. Counts for the next sign-in. */
	setSettings: (who: Who, change: Record<string, unknown>) =>
		managed(
			sql,
			Effect.gen(function* () {
				const owner = yield* ownerWithLocks(sql, who);
				known(change, FIELDS);
				yield* sql`SELECT 1 FROM auth_settings FOR UPDATE`;
				const previous = yield* settings(sql);
				const next = { ...previous, ...change };
				const session = within(next, "session_seconds", 300, 30 * DAY);
				const stay =
					next.stay_signed_in_seconds === null
						? null
						: within(next, "stay_signed_in_seconds", session, 90 * DAY);
				for (const [field, [min, max]] of Object.entries(RANGES))
					within(next, field, min, max);
				if (typeof next.password_breach_check !== "boolean")
					throw new Refused(400, "invalid_settings", {
						field: "password_breach_check",
					});
				yield* sql`
					UPDATE auth_settings SET session_seconds = ${session}, stay_signed_in_seconds = ${stay},
						signin_max_failures = ${next.signin_max_failures}, signin_window_seconds = ${next.signin_window_seconds},
						signin_max_streak = ${next.signin_max_streak}, signin_lock_seconds = ${next.signin_lock_seconds},
						password_min_length = ${next.password_min_length}, password_breach_check = ${next.password_breach_check},
						temporary_password_seconds = ${next.temporary_password_seconds}`;
				yield* audit(sql, `user:${owner}`, "platform.settings", "platform", {
					...next,
					previous,
				});
				return next;
			}),
		),

	/** Platform owner only. Changes only what it is given; counts for the
	 * app's next tokens and app sessions. Turning app sessions off refuses
	 * the ones it holds at once, but still lets people sign out. */
	setAppSettings: (who: Who, app: string, change: Record<string, unknown>) =>
		managed(
			sql,
			Effect.gen(function* () {
				const owner = yield* ownerWithLocks(sql, who);
				checkAppSettings(change);
				// Alone first: a join would keep the lifetime from before the wait.
				yield* sql`SELECT 1 FROM auth_app WHERE app = ${app} FOR UPDATE`;
				const [row] = yield* sql`
					SELECT a.audience, a.app_sessions, a.sign_out, r."accessTokenTtl" AS access_token_seconds
					FROM auth_app a JOIN "oauthResource" r ON r.identifier = a.audience
					WHERE a.app = ${app}`;
				if (!row) throw new Refused(404, "unknown_app");
				const { audience, ...previous } = row;
				const next = { ...previous, ...change };
				yield* sql`UPDATE auth_app SET app_sessions = ${next.app_sessions}, sign_out = ${next.sign_out} WHERE app = ${app}`;
				// The provider reads it from here at every issuance.
				yield* sql`
					UPDATE "oauthResource" SET "accessTokenTtl" = ${next.access_token_seconds}, "updatedAt" = now()
					WHERE identifier = ${audience}`;
				yield* audit(sql, `user:${owner}`, "app.settings", `app:${app}`, {
					...next,
					previous,
				});
				return { app, ...next };
			}),
		),
});
