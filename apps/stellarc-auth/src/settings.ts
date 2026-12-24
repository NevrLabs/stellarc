import type { Sql } from "postgres";
import {
	type Area,
	audit,
	json,
	Refused,
	requirePlatformOwner,
	type Tx,
	unready,
} from "./area";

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
/** The settings as they would be. A name that is not one is refused. */
function merged(
	current: Record<string, unknown>,
	change: Record<string, unknown>,
) {
	for (const field of Object.keys(change))
		if (!Object.hasOwn(current, field))
			throw new Refused(400, "invalid_settings", { field });
	return { ...current, ...change };
}
/** What applies to the whole installation (ADR 0021 §6). `null`: no "Stay
 * signed in" box. */
async function settings(tx: Tx) {
	const [row] = await tx`
		SELECT session_seconds, stay_signed_in_seconds FROM auth_settings`;
	if (!row) throw new Error("No settings row: run the owner migration");
	return {
		session_seconds: Number(row.session_seconds),
		stay_signed_in_seconds:
			row.stay_signed_in_seconds === null
				? null
				: Number(row.stay_signed_in_seconds),
	};
}

/** How long sign-ins and tokens last. Every audience has its own token
 * lifetime: without one, the provider's limit of an hour would apply instead. */
export const area: Area = {
	schema: `
CREATE TABLE IF NOT EXISTS auth_settings(one boolean PRIMARY KEY CHECK (one), session_seconds integer NOT NULL DEFAULT ${DEFAULTS.session} CHECK (session_seconds BETWEEN 300 AND 2592000), stay_signed_in_seconds integer CHECK (stay_signed_in_seconds BETWEEN session_seconds AND 7776000));
INSERT INTO auth_settings(one) VALUES (true) ON CONFLICT (one) DO NOTHING;
`,
	schemaAfterAuth: `
UPDATE "oauthResource" SET "accessTokenTtl" = ${DEFAULTS.accessToken} WHERE "accessTokenTtl" IS NULL;
ALTER TABLE "oauthResource" ALTER COLUMN "accessTokenTtl" SET DEFAULT ${DEFAULTS.accessToken}, ALTER COLUMN "accessTokenTtl" SET NOT NULL;
ALTER TABLE "oauthResource" DROP CONSTRAINT IF EXISTS auth_token_lifetime, ADD CONSTRAINT auth_token_lifetime CHECK ("accessTokenTtl" BETWEEN 60 AND ${MAX_ACCESS_TOKEN_SECONDS});
`,
	grants: {
		auth_settings: "SELECT, UPDATE",
		'"oauthResource"': 'UPDATE ("accessTokenTtl", "updatedAt")',
	},
	async assertReady(sql) {
		const [settings] = await sql`
			SELECT CASE WHEN to_regclass('auth_settings') IS NULL THEN false ELSE
				has_table_privilege('auth_settings', 'SELECT')
				AND has_table_privilege('auth_settings', 'UPDATE')
				AND NOT has_table_privilege('auth_settings', 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER')
				-- An audience's token lifetime: always set, in range, and all the
				-- runtime may change about an audience.
				AND (SELECT a.attnotnull FROM pg_attribute a WHERE a.attrelid = to_regclass('"oauthResource"') AND a.attname = 'accessTokenTtl')
				AND EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass('"oauthResource"') AND c.conname = 'auth_token_lifetime' AND c.convalidated)
				AND NOT has_table_privilege('"oauthResource"', 'DELETE,TRUNCATE,TRIGGER')
				AND NOT EXISTS (
					SELECT 1 FROM pg_attribute a
					WHERE a.attrelid = to_regclass('"oauthResource"') AND a.attnum > 0 AND NOT a.attisdropped
						AND a.attname NOT IN ('accessTokenTtl', 'updatedAt') AND has_column_privilege(a.attrelid, a.attnum, 'UPDATE')
				)
			END AS ready`;
		if (!settings?.ready) throw unready("session");
	},
	routes: ({ apps }) => [
		{
			method: "GET",
			path: "/v1/settings",
			deny: "manage.deny",
			caller: "person",
			async answer({ userId }) {
				await apps.requirePlatformOwner(userId);
				return json(await apps.settings());
			},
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
	settings: () => settings(sql),

	/** Platform owner only. Changes only what it is given, so a stale form
	 * cannot undo another owner's change. Counts for the next sign-in. */
	setSettings: (actor: unknown, change: Record<string, unknown>) =>
		sql.begin(async (tx) => {
			const owner = await requirePlatformOwner(tx, actor);
			await tx`SELECT 1 FROM auth_settings FOR UPDATE`;
			const previous = await settings(tx);
			const next = merged(previous, change);
			const session = seconds(next, "session_seconds", 300, 30 * DAY);
			const stay =
				next.stay_signed_in_seconds === null
					? null
					: seconds(next, "stay_signed_in_seconds", session, 90 * DAY);
			await tx`UPDATE auth_settings SET session_seconds = ${session}, stay_signed_in_seconds = ${stay}`;
			await audit(tx, owner, "platform.settings", "platform", {
				...next,
				previous,
			});
			return next;
		}),

	/** Platform owner only. Changes only what it is given; counts for the
	 * app's next tokens and app sessions. Turning app sessions off refuses
	 * the ones it holds at once, but still lets people sign out. */
	setAppSettings: (
		actor: unknown,
		app: string,
		change: Record<string, unknown>,
	) =>
		sql.begin(async (tx) => {
			const owner = await requirePlatformOwner(tx, actor);
			// Alone first: a join would keep the lifetime from before the wait.
			await tx`SELECT 1 FROM auth_app WHERE app = ${app} FOR UPDATE`;
			const [row] = await tx`
				SELECT a.audience, a.app_sessions, a.sign_out, r."accessTokenTtl" AS access_token_seconds
				FROM auth_app a JOIN "oauthResource" r ON r.identifier = a.audience
				WHERE a.app = ${app}`;
			if (!row) throw new Refused(404, "unknown_app");
			const { audience, ...previous } = row;
			const next = merged(previous, change);
			const { app_sessions, sign_out } = next;
			if (typeof app_sessions !== "boolean")
				throw new Refused(400, "invalid_settings", { field: "app_sessions" });
			if (sign_out !== "all" && sign_out !== "app")
				throw new Refused(400, "invalid_settings", { field: "sign_out" });
			const lifetime = seconds(
				next,
				"access_token_seconds",
				60,
				MAX_ACCESS_TOKEN_SECONDS,
			);
			await tx`UPDATE auth_app SET app_sessions = ${app_sessions}, sign_out = ${sign_out} WHERE app = ${app}`;
			// The provider reads it from here at every issuance.
			await tx`
				UPDATE "oauthResource" SET "accessTokenTtl" = ${lifetime}, "updatedAt" = now()
				WHERE identifier = ${audience}`;
			await audit(tx, owner, "app.settings", app, { ...next, previous });
			return { app, ...next };
		}),
});
