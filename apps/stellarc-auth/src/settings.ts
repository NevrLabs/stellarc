import { Effect } from "effect";
import {
	type Area,
	json,
	Refused,
	requirePlatformOwner,
	unready,
} from "./area";
import { audit } from "./audit";
import { known, parameters } from "./conventions";
import { run, SNAPSHOT, type Sql, transaction } from "./db";

/** Lifetimes in seconds, until a platform owner sets others. */
export const DEFAULTS = { session: 8 * 60 * 60, accessToken: 300 } as const;
/** The longest an app's user tokens may be set to last. */
export const MAX_ACCESS_TOKEN_SECONDS = 3600;
const DAY = 24 * 60 * 60;
/** A whole number of seconds in range, or a refusal naming the field. */
function seconds(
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
		seconds(change, "access_token_seconds", 60, MAX_ACCESS_TOKEN_SECONDS);
}
/** What applies to the whole installation (ADR 0021 §6). `null`: no "Stay
 * signed in" box. */
const settings = Effect.fnUntraced(function* (sql: Sql) {
	const [row] = yield* sql`
		SELECT session_seconds, stay_signed_in_seconds FROM auth_settings`;
	if (!row) throw new Error("auth_settings has lost its row");
	return {
		session_seconds: Number(row.session_seconds),
		stay_signed_in_seconds:
			row.stay_signed_in_seconds === null
				? null
				: Number(row.stay_signed_in_seconds),
	};
});

/** How long sign-ins and tokens last. Every audience has its own token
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
			says: "How long sign-ins last was changed",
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
			answer: async ({ userId, query }) =>
				json(await apps.readSettings(userId, query)),
		},
		{
			method: "PATCH",
			path: "/v1/settings",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ userId, body }) =>
				json(await apps.setSettings(userId, await body())),
		},
		{
			method: "PATCH",
			path: "/v1/apps/:app/settings",
			deny: "manage.deny",
			caller: "person",
			answer: async ({ userId, params, body }) =>
				json(await apps.setAppSettings(userId, params.app, await body())),
		},
	],
};

export const settingsStore = (sql: Sql) => ({
	/** For the issuer itself: it asks nobody who they are. */
	settings: () => run(settings(sql)),

	/** Platform owner only. */
	readSettings: (actor: unknown, query: URLSearchParams) =>
		transaction(
			sql,
			Effect.gen(function* () {
				yield* requirePlatformOwner(sql, actor);
				parameters(query, []);
				return yield* settings(sql);
			}),
			SNAPSHOT,
		),

	/** Platform owner only. Changes only what it is given, so a stale form
	 * cannot undo another owner's change. Counts for the next sign-in. */
	setSettings: (actor: unknown, change: Record<string, unknown>) =>
		transaction(
			sql,
			Effect.gen(function* () {
				const owner = yield* requirePlatformOwner(sql, actor);
				known(change, ["session_seconds", "stay_signed_in_seconds"]);
				yield* sql`SELECT 1 FROM auth_settings FOR UPDATE`;
				const previous = yield* settings(sql);
				const next = { ...previous, ...change };
				const session = seconds(next, "session_seconds", 300, 30 * DAY);
				const stay =
					next.stay_signed_in_seconds === null
						? null
						: seconds(next, "stay_signed_in_seconds", session, 90 * DAY);
				yield* sql`UPDATE auth_settings SET session_seconds = ${session}, stay_signed_in_seconds = ${stay}`;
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
	setAppSettings: (
		actor: unknown,
		app: string,
		change: Record<string, unknown>,
	) =>
		transaction(
			sql,
			Effect.gen(function* () {
				const owner = yield* requirePlatformOwner(sql, actor);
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
